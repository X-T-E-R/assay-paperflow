import { mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { addClaim, updateClaim } from "../src/claims.js";
import { buildArtifactBundle, compareArtifactBundles } from "../src/runtime/evidence.js";
import { loadExactWorkflowPack } from "../src/runtime/pack.js";
import { sha256 } from "../src/util.js";
import { withWorkspace } from "./helpers.js";
import { testEnvironment } from "./test-environment.js";

const PACK_ROOT = testEnvironment.workflowPackRoot();

async function addRole(root: string, role: string, relative: string): Promise<void> {
  await writeFile(path.join(root, "paperflow.yaml"), `${await readFile(path.join(root, "paperflow.yaml"), "utf8")}  ${role}: ${relative}\n`, "utf8");
}

describe("role-aware artifact bundles", () => {
  it("keeps the exact G3 required-role closure when every check is not applicable", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      await addRole(root, "experiment_plan", "plans/experiment.md");
      await mkdir(path.join(root, "plans"), { recursive: true });
      await mkdir(path.join(root, "data"), { recursive: true });
      await writeFile(path.join(root, "plans", "experiment.md"), "plan\n", "utf8");
      await writeFile(path.join(root, "evidence", "experiment-plan.freeze.json"), "{}\n", "utf8");
      await writeFile(path.join(root, "evidence", "plan-amendments.jsonl"), "", "utf8");
      await writeFile(path.join(root, "data", "result.json"), '{"value":1}\n', "utf8");
      await addClaim(root, { claim: "Value is one.", artifacts: ["data/result.json"], meta: { claim_id: "C1" } });

      const notApplicable = await buildArtifactBundle({
        root,
        pack,
        gateId: "G3",
        predicates: { "project.has-own-results": false },
      });
      expect(notApplicable.members.map((member) => member.path).sort()).toEqual([
        "evidence/claims.jsonl",
        "evidence/experiment-plan.freeze.json",
        "evidence/plan-amendments.jsonl",
        "plans/experiment.md",
      ]);

      const applicable = await buildArtifactBundle({
        root,
        pack,
        gateId: "G3",
        predicates: { "project.has-own-results": true },
      });
      expect(applicable.members.map((member) => member.path).sort()).toEqual([
        "data/result.json",
        "evidence/claims.jsonl",
        "evidence/experiment-plan.freeze.json",
        "evidence/plan-amendments.jsonl",
        "plans/experiment.md",
      ]);
      expect(new Set(applicable.members.map((member) => member.path)).size).toBe(applicable.members.length);
    });
  });

  it("fails closed when a required role is unconfigured or its target is absent", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      await writeFile(path.join(root, "evidence", "claims.jsonl"), "", "utf8");
      await writeFile(path.join(root, "evidence", "experiment-plan.freeze.json"), "{}\n", "utf8");
      await writeFile(path.join(root, "evidence", "plan-amendments.jsonl"), "", "utf8");
      const input = {
        root,
        pack,
        gateId: "G3",
        predicates: { "project.has-own-results": false },
      } as const;

      await expect(buildArtifactBundle(input)).rejects.toMatchObject({ code: "ARTIFACT_ROLE_MISSING" });
      await addRole(root, "experiment_plan", "plans/missing.md");
      await expect(buildArtifactBundle(input)).rejects.toMatchObject({ code: "ARTIFACT_MISSING" });
    });
  });

  it("deduplicates overlapping required roles and applicable G6 check inputs by physical path", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      await addRole(root, "audit", "evidence/audit");
      await mkdir(path.join(root, "manuscript"), { recursive: true });
      await mkdir(path.join(root, "sources"), { recursive: true });
      await mkdir(path.join(root, "evidence", "audit"), { recursive: true });
      await mkdir(path.join(root, "data"), { recursive: true });
      await writeFile(path.join(root, "manuscript", "main.md"), "Result.\n", "utf8");
      await writeFile(path.join(root, "sources", "references.bib"), "", "utf8");
      await writeFile(path.join(root, "evidence", "audit", "report.json"), "{}\n", "utf8");
      await writeFile(path.join(root, "data", "result.json"), '{"value":1}\n', "utf8");
      await addClaim(root, { claim: "Value is one.", artifacts: ["data/result.json"], meta: { claim_id: "C1" } });

      const bundle = await buildArtifactBundle({
        root,
        pack,
        gateId: "G6",
        predicates: { "project.has-own-results": true },
        reportDeclaredPaths: ["evidence/audit/report.json"],
      });
      expect(bundle.members.map((member) => member.path).sort()).toEqual([
        "data/result.json",
        "evidence/audit/report.json",
        "evidence/claims.jsonl",
        "manuscript/main.md",
        "sources/references.bib",
      ]);
      expect(new Set(bundle.members.map((member) => member.path)).size).toBe(bundle.members.length);
    });
  });

  it("rejects an unvalidated synthetic gate with no role or check inputs", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const descriptor = structuredClone(pack.descriptor);
      const gates = (descriptor as { gates: Array<{ id: string; required_roles: string[]; checks: unknown[] }> }).gates;
      const gate = gates.find((candidate) => candidate.id === "G0");
      if (!gate) throw new Error("fixture pack lacks G0");
      gate.required_roles = [];
      gate.checks = [];
      const upstream = Buffer.from("{}\n", "utf8");
      await writeFile(path.join(root, "evidence", "upstream.json"), upstream);

      await expect(buildArtifactBundle({
        root,
        pack: { ...pack, descriptor },
        gateId: "G0",
        upstreamReceipts: [{ gate_id: "synthetic-upstream", path: "evidence/upstream.json", sha256: sha256(upstream) }],
      }))
        .rejects.toMatchObject({ code: "GATE_CONTRACT_INVALID" });
    });
  });

  it("detects bytes, membership, rename and role retarget but ignores mtime", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      await addRole(root, "idea_brief", "notes/idea");
      await mkdir(path.join(root, "notes", "idea"), { recursive: true });
      const first = path.join(root, "notes", "idea", "a.md");
      await writeFile(first, "alpha\n", "utf8");
      const initial = await buildArtifactBundle({ root, pack, gateId: "G0" });

      const time = new Date(Date.now() + 60_000);
      await utimes(first, time, time);
      const mtimeOnly = await buildArtifactBundle({ root, pack, gateId: "G0" });
      expect(compareArtifactBundles(initial, mtimeOnly)).toEqual({ current: true, reasons: [] });

      await writeFile(first, "beta\n", "utf8");
      const changed = await buildArtifactBundle({ root, pack, gateId: "G0" });
      expect(compareArtifactBundles(initial, changed).reasons.some((reason) => reason.startsWith("changed:"))).toBe(true);

      await writeFile(path.join(root, "notes", "idea", "b.md"), "bravo\n", "utf8");
      const added = await buildArtifactBundle({ root, pack, gateId: "G0" });
      expect(compareArtifactBundles(changed, added).reasons.some((reason) => reason.startsWith("added:"))).toBe(true);
      await rm(path.join(root, "notes", "idea", "b.md"));

      const configFile = path.join(root, "paperflow.yaml");
      await writeFile(configFile, (await readFile(configFile, "utf8")).replace("  idea_brief: notes/idea", "  idea_brief: notes/retargeted"), "utf8");
      await mkdir(path.join(root, "notes", "retargeted"), { recursive: true });
      await writeFile(path.join(root, "notes", "retargeted", "a.md"), "beta\n", "utf8");
      const retargeted = await buildArtifactBundle({ root, pack, gateId: "G0" });
      expect(compareArtifactBundles(changed, retargeted).current).toBe(false);
      expect(retargeted.members[0]?.identity).toContain("notes/retargeted/a.md");
    });
  });

  it("excludes configured runtime and immutable receipt subtrees from a selected scientific parent role", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      await addRole(root, "idea_brief", "evidence");
      await writeFile(path.join(root, "evidence", "input.md"), "input\n", "utf8");
      await writeFile(path.join(root, "evidence", "claims.jsonl.lock"), "local advisory lock\n", "utf8");
      await mkdir(path.join(root, "evidence", "runtime", "runs", "run-1"), { recursive: true });
      await writeFile(path.join(root, "evidence", "runtime", "runs", "run-1", "events.jsonl"), "runtime journal\n", "utf8");
      await mkdir(path.join(root, "evidence", "validator-receipts"), { recursive: true });
      await writeFile(path.join(root, "evidence", "validator-receipts", "old.json"), "{}\n", "utf8");
      const bundle = await buildArtifactBundle({ root, pack, gateId: "G0" });
      expect(bundle.members.map((member) => member.path)).toEqual(["evidence/input.md"]);

      const descriptor = structuredClone(pack.descriptor);
      const gates = (descriptor as {
        gates: Array<{ id: string; checks: Array<{ artifact_inputs: Array<{ kind: "stage_output"; stage: "S0" }> }> }>;
      }).gates;
      const gate = gates.find((candidate) => candidate.id === "G0");
      if (!gate) throw new Error("fixture pack lacks G0");
      for (const check of gate.checks) check.artifact_inputs = [{ kind: "stage_output", stage: "S0" }];
      const explicitStageOutput = await buildArtifactBundle({
        root,
        pack: { ...pack, descriptor },
        gateId: "G0",
        stageOutputs: { S0: ["evidence/runtime/runs/run-1/events.jsonl"] },
      });
      expect(explicitStageOutput.members.map((member) => member.path).sort()).toEqual([
        "evidence/input.md",
        "evidence/runtime/runs/run-1/events.jsonl",
      ]);
    });
  });

  it("allows an explicit runtime selector but rejects scientific roles nested inside runtime ownership", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const configFile = path.join(root, "paperflow.yaml");
      await writeFile(configFile, (await readFile(configFile, "utf8")).replace(
        "  validator_receipts: evidence/validator-receipts",
        "  validator_receipts: evidence/runtime/receipts",
      ), "utf8");
      await mkdir(path.join(root, "evidence", "runtime", "runs", "run-1"), { recursive: true });
      await mkdir(path.join(root, "evidence", "runtime", "receipts"), { recursive: true });
      await writeFile(path.join(root, "evidence", "runtime", "runs", "run-1", "events.jsonl"), "runtime journal\n", "utf8");
      await writeFile(path.join(root, "evidence", "runtime", "receipts", "old.json"), "{}\n", "utf8");
      const descriptor = structuredClone(pack.descriptor);
      const gates = (descriptor as {
        gates: Array<{
          id: string;
          required_roles: string[];
          checks: Array<{ artifact_inputs: Array<{ kind: "role"; role: string }> }>;
        }>;
      }).gates;
      const gate = gates.find((candidate) => candidate.id === "G0");
      if (!gate) throw new Error("fixture pack lacks G0");
      gate.required_roles = ["runtime"];
      for (const check of gate.checks) check.artifact_inputs = [{ kind: "role", role: "runtime" }];

      const runtimeBundle = await buildArtifactBundle({ root, pack: { ...pack, descriptor }, gateId: "G0" });
      expect(runtimeBundle.members.map((member) => member.path)).toEqual([
        "evidence/runtime/runs/run-1/events.jsonl",
      ]);

      await addRole(root, "idea_brief", "evidence/runtime/scientific.md");
      await writeFile(path.join(root, "evidence", "runtime", "scientific.md"), "research input\n", "utf8");
      await expect(buildArtifactBundle({ root, pack, gateId: "G0" }))
        .rejects.toMatchObject({ code: "ARTIFACT_UNSAFE" });
    });
  });

  it("tracks claim-linked artifact bytes while excluding notes/timestamps from ledger freshness", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      await addRole(root, "experiment_plan", "plans/experiment.md");
      await mkdir(path.join(root, "plans"), { recursive: true });
      await mkdir(path.join(root, "data"), { recursive: true });
      await writeFile(path.join(root, "plans", "experiment.md"), "plan\n", "utf8");
      await writeFile(path.join(root, "evidence", "experiment-plan.freeze.json"), "{}\n", "utf8");
      await writeFile(path.join(root, "evidence", "plan-amendments.jsonl"), "", "utf8");
      await writeFile(path.join(root, "data", "result.json"), '{"value":1}\n', "utf8");
      const claim = await addClaim(root, { claim: "Value is one.", artifacts: ["data/result.json"], meta: { claim_id: "C1" } });
      const initial = await buildArtifactBundle({ root, pack, gateId: "G3", predicates: { "project.has-own-results": true } });
      expect(new Set(initial.members.map((member) => member.path)).size).toBe(initial.members.length);
      expect(initial.members.filter((member) => member.path === "evidence/claims.jsonl")).toHaveLength(1);
      await updateClaim(root, claim.id, { note: "reader note only", now: new Date("2026-07-13T02:00:00.000Z") });
      const noteOnly = await buildArtifactBundle({ root, pack, gateId: "G3", predicates: { "project.has-own-results": true } });
      expect(compareArtifactBundles(initial, noteOnly)).toEqual({ current: true, reasons: [] });
      await writeFile(path.join(root, "data", "result.json"), '{"value":2}\n', "utf8");
      const changed = await buildArtifactBundle({ root, pack, gateId: "G3", predicates: { "project.has-own-results": true } });
      expect(compareArtifactBundles(noteOnly, changed).reasons.some((reason) => reason.includes("claim-artifact"))).toBe(true);
    });
  });
});
