import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { addClaim, loadClaims } from "../src/claims.js";
import { runG6EvidenceGate } from "../src/runtime/evidence-runner.js";
import { runG3EvidenceGate } from "../src/runtime/evidence-runner.js";
import { assertGateReceiptCurrent, createEvidenceRunAuthorityAdapter } from "../src/runtime/receipts.js";
import { evaluatorMutationAuthority } from "../src/runtime/run-evaluator.js";
import { createRun, mutateRun } from "../src/runtime/run-state.js";
import { sha256 } from "../src/util.js";
import { loadExactWorkflowPack } from "../src/runtime/pack.js";
import type { ExactWorkflowPackView } from "../src/runtime/types.js";
import { withWorkspace } from "./helpers.js";
import { testEnvironment } from "./test-environment.js";

const PACK_ROOT = testEnvironment.workflowPackRoot();
const INTEGRITY_ROOT = testEnvironment.integrityAuditRoot();

function withoutUpstream(pack: ExactWorkflowPackView): ExactWorkflowPackView {
  const descriptor = structuredClone(pack.descriptor);
  const gates = (descriptor as unknown as { gates: Array<{ id: string; upstream_dependencies: unknown[] }> }).gates;
  const g6 = gates.find((gate) => gate.id === "G6");
  if (!g6) throw new Error("fixture pack lacks G6");
  g6.upstream_dependencies = [];
  return { ...pack, descriptor };
}

function gateWithoutUpstream(pack: ExactWorkflowPackView, gateId: string): ExactWorkflowPackView {
  const descriptor = structuredClone(pack.descriptor);
  const gates = (descriptor as unknown as { gates: Array<{ id: string; upstream_dependencies: unknown[] }> }).gates;
  const gate = gates.find((item) => item.id === gateId);
  if (!gate) throw new Error(`fixture pack lacks ${gateId}`);
  gate.upstream_dependencies = [];
  return { ...pack, descriptor };
}

describe("real G3 evidence runner", () => {
  it("derives exact role/tracker/changed-claim context and records fail then repaired pass", async () => {
    await withWorkspace(async (root) => {
      await writeFile(path.join(root, "paperflow.yaml"), `${await readFile(path.join(root, "paperflow.yaml"), "utf8")}  experiment_plan: plans/experiment.md\n`, "utf8");
      await mkdir(path.join(root, "plans"), { recursive: true });
      await mkdir(path.join(root, "results"), { recursive: true });
      const plan = Buffer.from("# frozen plan\n"); const frozen = Buffer.from("# frozen plan\n"); const review = Buffer.from("ready_to_freeze: yes\n"); const result = Buffer.from('{"score":7}\n');
      await writeFile(path.join(root, "plans", "experiment.md"), plan);
      await writeFile(path.join(root, "evidence", "experiment-plan.frozen.md"), frozen);
      await writeFile(path.join(root, "evidence", "design-review.md"), review);
      await writeFile(path.join(root, "results", "result.json"), result);
      await writeFile(path.join(root, "evidence", "experiment-plan.freeze.json"), JSON.stringify({ schema: 1, plan_path: "plans/experiment.md", plan_sha256: sha256(plan), frozen_copy_path: "evidence/experiment-plan.frozen.md", frozen_copy_sha256: sha256(frozen), design_review_path: "evidence/design-review.md", design_review_sha256: sha256(review), review_mode: "fresh-context", frozen_at: "2026-01-01T00:00:00Z", approved_by: "fresh-reviewer", approval_evidence: "manifest:freeze" }), "utf8");
      await writeFile(path.join(root, "evidence", "plan-amendments.jsonl"), "", "utf8");
      await writeFile(path.join(root, "evidence", "run-tracker.md"), `| run_id | exp_id | milestone | status | planned_at | started_at | completed_at | results_path | result_sha256 | executor |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n| R1 | E1 | M2 | done | 2026-01-01T12:00:00Z | 2026-01-02T00:00:00Z | 2026-01-02T01:00:00Z | results/result.json | ${sha256(result)} | fixture-runner |\n`, "utf8");
      await addClaim(root, { claim: "The score is 7.", artifacts: ["results/result.json"], meta: { claim_id: "C1", run_ids: ["R1"], predeclaration: "exploratory", excluded_data_note: "-", locator: { schema: "locator-v1", direct: [{ id: "score", artifact_index: 0, selector: { kind: "json-pointer", pointer: "/score" } }] } } });
      const common = { root, pack: gateWithoutUpstream(await loadExactWorkflowPack(PACK_ROOT), "G3"), policy: { autonomy: "high", evidence: "publication", observability: "compact" } as const, predicates: { "project.has-own-results": true }, python: "python", validatorPath: path.join(PACK_ROOT, "validators", "g3_validator.py"), packRoot: PACK_ROOT, locatorValidatorPath: path.join(INTEGRITY_ROOT, "locator_validator.py"), trackerPath: "evidence/run-tracker.md", provider: { id: "paperflow.gate-adapter", fingerprint: `sha256:${"1".repeat(64)}`, degraded: false }, now: new Date("2026-07-13T00:00:00.000Z") };
      const failed = await runG3EvidenceGate({ ...common, run: { id: "run-real-g3", stage_id: "S3", round: 1, attempt: 1 } });
      expect(failed.receipt.result).toBe("fail");
      const claims = await loadClaims(root); const repairedClaim = { ...claims[0]!, predeclaration: "frozen" };
      await writeFile(path.join(root, "evidence", "claims.jsonl"), `${JSON.stringify(repairedClaim)}\n`, "utf8");
      const passed = await runG3EvidenceGate({ ...common, run: { id: "run-real-g3", stage_id: "S3", round: 1, attempt: 2 }, now: new Date("2026-07-13T00:01:00.000Z") });
      expect(passed.receipt.result).toBe("pass");

      const created = await createRun(root, common.pack, {
        run_id: "run-11111111-1111-4111-8111-111111111111",
        goal: "review-only G3",
        deliverable: "review",
        venue: null,
        language: null,
        format: null,
        context_profile_id: "compact-v1",
        initial_stage_id: "S3",
        now: new Date("2026-07-13T00:02:00.000Z"),
      });
      const entered = await mutateRun(root, created.run_id, created.history.revision, {
        kind: "stage.entered",
        actor: "user",
        data: { stage_id: "S3", capability_ids: [], route: { kind: "initial" } },
      }, { now: new Date("2026-07-13T00:03:00.000Z") });
      const notApplicable = await runG3EvidenceGate({
        ...common,
        run: { id: created.run_id, stage_id: "S3", round: 1, attempt: 1 },
        predicates: { "project.has-own-results": false },
        now: new Date("2026-07-13T00:04:00.000Z"),
      });
      expect(notApplicable.receipt.result).toBe("pass");
      expect(notApplicable.receipt.checks.every((check) =>
        check.applicability === "not-applicable" && check.result === "not-applicable")).toBe(true);
      expect(notApplicable.receipt.bundle.members.some((member) => member.path === "results/result.json")).toBe(false);
      expect(notApplicable.receipt.bundle.members.some((member) => member.path.startsWith("evidence/runtime/"))).toBe(false);
      expect(new Set(notApplicable.receipt.bundle.members.map((member) => member.path)).size)
        .toBe(notApplicable.receipt.bundle.members.length);

      const adapter = createEvidenceRunAuthorityAdapter();
      const authority = await adapter.loadRunAuthority({
        root,
        run_id: created.run_id,
        revision: entered.history.revision,
        purpose: "mutation",
      });
      const completed = await mutateRun(root, created.run_id, entered.history.revision, {
        kind: "stage.completed",
        actor: "runtime",
        data: { receipt: notApplicable.ref },
      }, {
        authority: evaluatorMutationAuthority(common.pack, authority),
        now: new Date("2026-07-13T00:05:00.000Z"),
      });
      await expect(assertGateReceiptCurrent(root, common.pack, notApplicable.receipt)).resolves.toBeUndefined();

      await writeFile(path.join(root, "evidence", "design-review.md"), "changed research evidence\n", "utf8");
      await expect(assertGateReceiptCurrent(root, common.pack, notApplicable.receipt))
        .rejects.toMatchObject({ code: "EVIDENCE_STALE" });
      expect(completed.history.revision.seq).toBe(3);
    });
  }, 30_000);
});

describe("real G6 evidence runner", () => {
  it("runs candidate/CAS/finalize/emit receipt-last, resumes exactly, and re-audits changed evidence", async () => {
    await withWorkspace(async (root) => {
      await writeFile(path.join(root, "paperflow.yaml"), `${await readFile(path.join(root, "paperflow.yaml"), "utf8")}  audit: evidence/audit\n`, "utf8");
      await mkdir(path.join(root, "manuscript"), { recursive: true });
      await mkdir(path.join(root, "sources"), { recursive: true });
      await mkdir(path.join(root, "evidence", "audit"), { recursive: true });
      await mkdir(path.join(root, "results"), { recursive: true });
      await writeFile(path.join(root, "manuscript", "main.md"), "The score is 7 [@source].\n", "utf8");
      await writeFile(path.join(root, "sources", "references.bib"), "@article{source,title={Source}}\n", "utf8");
      await writeFile(path.join(root, "results", "score.csv"), "system,split,score\nright,test,7\nwrong,test,7\n", "utf8");
      const claim = await addClaim(root, { claim: "The score is 7.", artifacts: ["results/score.csv"], meta: { claim_id: "C1", locator: { schema: "locator-v1", direct: [{ id: "score", artifact_index: 0, selector: { kind: "csv-key", key: { system: "right", split: "test" }, value_column: "score" } }] } } });
      const pack = withoutUpstream(await loadExactWorkflowPack(PACK_ROOT));
      const semantic = {
        statements: [{ id: "B1", text: "The score is 7", track: "B" }],
        track_a: { verdict: "PASS", reason_codes: [], coverage_ids: ["source"], judgments: [{ id: "source", verdict: "KEEP" }] },
        track_c: { verdict: "NOT_APPLICABLE", reason_codes: [], coverage_ids: [], judgments: [] },
        track_b_bindings: [{ statement_id: "B1", ledger_id: claim.id, claim_id: "C1", locator_id: "score", reported_value: "7", expectation: { artifact_index: 0, selector: { kind: "csv-key", key: { system: "right", split: "test" }, value_column: "score" } } }],
        venue_policy: { result: "pass", reason_codes: [], venue: "ExampleConf", source: "https://example.invalid/policy" },
      };
      const base = { root, pack, policy: { autonomy: "high", evidence: "publication", observability: "compact" } as const, run: { id: "run-real-g6", stage_id: "S6" as const, round: 1, attempt: 1 }, predicates: { "project.has-own-results": true }, python: "python", validatorPath: path.join(INTEGRITY_ROOT, "g6_validator.py"), packRoot: PACK_ROOT, locatorSchemaPath: path.join(PACK_ROOT, "schemas", "locator-v1.schema.json"), provider: { id: "strong-model", fingerprint: `sha256:${"2".repeat(64)}`, degraded: false }, semantic, now: new Date("2026-07-13T00:00:00.000Z") };
      const first = await runG6EvidenceGate(base);
      expect(first.receipt.result).toBe("pass");
      expect((await loadClaims(root))[0]?.status).toBe("verified");
      expect((await runG6EvidenceGate(base)).ref).toEqual(first.ref);

      const wrongRow = structuredClone(semantic);
      wrongRow.track_b_bindings[0]!.expectation.selector.key.system = "wrong";
      const failed = await runG6EvidenceGate({ ...base, run: { ...base.run, attempt: 2 }, semantic: wrongRow, now: new Date("2026-07-13T00:01:00.000Z") });
      expect(failed.receipt.result).toBe("fail");
      expect((await loadClaims(root))[0]?.status).toBe("unverified");
      const repaired = await runG6EvidenceGate({ ...base, run: { ...base.run, attempt: 3 }, now: new Date("2026-07-13T00:02:00.000Z") });
      expect(repaired.receipt.result).toBe("pass");
      expect((await loadClaims(root))[0]?.status).toBe("verified");

      await writeFile(path.join(root, "results", "score.csv"), "system,split,score\nright,test,8\nwrong,test,7\n", "utf8");
      await expect(runG6EvidenceGate(base)).rejects.toMatchObject({ code: "EVIDENCE_STALE" });
      await writeFile(path.join(root, "results", "score.csv"), "system,split,score\nright,test,7\nwrong,test,7\n", "utf8");
      expect((await runG6EvidenceGate({ ...base, run: { ...base.run, attempt: 4 }, now: new Date("2026-07-13T00:03:00.000Z") })).receipt.result).toBe("pass");

      const reviewOnly = structuredClone(semantic);
      reviewOnly.track_b_bindings = [];
      const nonEmpirical = await runG6EvidenceGate({
        ...base,
        run: { id: "run-review-only-g6", stage_id: "S6", round: 1, attempt: 1 },
        predicates: { "project.has-own-results": false },
        semantic: reviewOnly,
        now: new Date("2026-07-13T00:04:00.000Z"),
      });
      expect(nonEmpirical.receipt.result).toBe("pass");
      expect(nonEmpirical.receipt.claim_writeback).toBeUndefined();
    });
  }, 30_000);
});
