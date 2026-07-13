import { createHash } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { hostSnapshotFingerprint, type HostCapabilitySnapshot } from "../src/index.js";
import { runBuiltCli } from "./helpers.js";
import { testEnvironment } from "./test-environment.js";

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ASSAY_CLI = testEnvironment.assayCli();
const PACK_ROOT = testEnvironment.workflowPackRoot();
const INTEGRITY_AUDIT_ROOT = testEnvironment.integrityAuditRoot();
const roots: string[] = [];

afterEach(async () => Promise.all(
  roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
));

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function expectNoMachinePaths(text: string, candidates: readonly string[]): void {
  for (const candidate of candidates) {
    expect(text).not.toContain(candidate);
    expect(text).not.toContain(candidate.replaceAll("\\", "\\\\"));
    expect(text).not.toContain(candidate.replaceAll("\\", "/"));
  }
}

interface ProviderResolutionView {
  readonly resolution: {
    readonly inputFingerprints: {
      readonly packId: string;
      readonly packVersion: string;
      readonly packFingerprint: string;
    };
    readonly requirements: readonly {
      readonly slotId: string;
      readonly status: string;
      readonly selected?: {
        readonly providerId: string;
        readonly adapter: string;
        readonly fingerprint: string;
        readonly runtimeAssessment: string;
      };
    }[];
  };
  readonly write: { readonly changed: boolean };
}

interface G3ReceiptView {
  readonly receipt: {
    readonly schema: string;
    readonly run_id: string;
    readonly stage_id: string;
    readonly round: number;
    readonly attempt: number;
    readonly gate_id: string;
    readonly pack: { readonly id: string; readonly version: string; readonly closure_fingerprint: string };
    readonly validator: { readonly id: string; readonly version: string; readonly fingerprint: string };
    readonly provider: { readonly id: string; readonly fingerprint: string; readonly degraded: boolean };
    readonly input_spec: {
      readonly predicates: Readonly<Record<string, boolean>>;
      readonly upstream_receipts: readonly unknown[];
    };
    readonly bundle: {
      readonly pack: { readonly id: string; readonly version: string; readonly closure_fingerprint: string };
      readonly gate_id: string;
      readonly members: readonly { readonly identity: string; readonly path: string; readonly sha256: string }[];
    };
    readonly consumed_inputs: readonly { readonly identity: string; readonly sha256: string }[];
    readonly checks: readonly {
      readonly id: string;
      readonly applicability: string;
      readonly result: string;
      readonly reason_codes: readonly string[];
      readonly evidence: readonly unknown[];
    }[];
    readonly result: string;
    readonly action: { readonly kind: string };
    readonly failed_check_ids: readonly string[];
  };
  readonly ref: { readonly path: string; readonly sha256: string };
}

describe.sequential("final isolated built-CLI G3 vertical", () => {
  it("binds a current non-empirical G3 receipt and fails closed when own results lack G2", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "paperflow-final-g3-"));
    roots.push(parent);
    const relocatedPackage = path.join(parent, "runtime-zone", "paperflow-package");
    const relocatedPack = path.join(parent, "pack-zone", "ai4s-workflow");
    await mkdir(relocatedPackage, { recursive: true });
    await cp(path.join(REPO_ROOT, "dist"), path.join(relocatedPackage, "dist"), { recursive: true });
    await cp(path.join(REPO_ROOT, "scripts"), path.join(relocatedPackage, "scripts"), { recursive: true });
    await cp(path.join(REPO_ROOT, "archetypes"), path.join(relocatedPackage, "archetypes"), { recursive: true });
    await cp(path.join(REPO_ROOT, "package.json"), path.join(relocatedPackage, "package.json"));
    await symlink(
      path.join(REPO_ROOT, "node_modules"),
      path.join(relocatedPackage, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await cp(PACK_ROOT, relocatedPack, { recursive: true });
    const cli = path.join(relocatedPackage, "dist", "cli.js");
    const home = path.join(parent, "home");
    const archetypes = path.join(home, ".assay", "archetypes");
    const installedSkills = path.join(parent, "installed", "skills");
    const installedIntegrityAudit = path.join(installedSkills, "integrity-audit");
    const project = path.join(parent, "research-project");
    const hostSnapshotFile = path.join(parent, "machine", "host-snapshot.json");
    await mkdir(archetypes, { recursive: true });
    await mkdir(installedSkills, { recursive: true });
    await mkdir(path.dirname(hostSnapshotFile), { recursive: true });
    await cp(path.join(relocatedPackage, "archetypes", "paperflow.yaml"), path.join(archetypes, "paperflow.yaml"));
    await cp(path.join(relocatedPackage, "archetypes", "paperflow"), path.join(archetypes, "paperflow"), { recursive: true });
    await cp(INTEGRITY_AUDIT_ROOT, installedIntegrityAudit, { recursive: true });
    expect(await readdir(installedSkills)).toEqual(["integrity-audit"]);

    const hostContent: Omit<HostCapabilitySnapshot, "fingerprint"> = {
      schemaVersion: 1,
      hostId: "final-isolated-e2e",
      profileId: "final-isolated-v1",
      adapters: ["agent-skill"],
      agentDirect: { id: "agent-direct", state: "missing", source: "final-isolated-e2e", detail: {} },
      dispatchModeEvidence: [
        { id: "fresh-context", state: "available", source: "final-isolated-e2e", detail: {} },
      ],
      runtimeEvidence: [
        { id: "runtime.filesystem", state: "available", source: "final-isolated-e2e", detail: {} },
        { id: "runtime.academic-search", state: "available", source: "final-isolated-e2e", detail: {} },
        { id: "runtime.fresh-context", state: "available", source: "final-isolated-e2e", detail: {} },
      ],
    };
    await writeFile(
      hostSnapshotFile,
      `${JSON.stringify({ ...hostContent, fingerprint: hostSnapshotFingerprint(hostContent) }, null, 2)}\n`,
      "utf8",
    );

    const env = { USERPROFILE: home, HOME: home };
    const initialized = await runBuiltCli(cli, [
      "init", project,
      "--name", "Final Isolated G3",
      "--pack-root", relocatedPack,
      "--assay-cli", ASSAY_CLI,
      "--skill-root", installedSkills,
    ], env);
    expect(initialized, initialized.stderr).toMatchObject({ code: 0, stderr: "" });
    const portableConfig = await readFile(path.join(project, "ai4s.yaml"), "utf8");
    expectNoMachinePaths(portableConfig, [parent, PACK_ROOT, INTEGRITY_AUDIT_ROOT, ASSAY_CLI]);

    const wiredSkill = path.join(project, ".agents", "skills", "integrity-audit");
    expect((await lstat(wiredSkill)).isSymbolicLink()).toBe(true);
    expect(await realpath(wiredSkill)).toBe(await realpath(installedIntegrityAudit));

    const providerLockFile = path.join(project, ".paperflow", "local", "providers.lock.json");
    await expect(lstat(providerLockFile)).rejects.toMatchObject({ code: "ENOENT" });
    const wiringRegistry = path.join(project, ".paperflow", "local", "skill-wiring", "registry.json");
    const registryBeforeDoctor = await readFile(wiringRegistry);
    const doctor = await runBuiltCli(cli, [
      "skills", "doctor",
      "--root", project,
      "--pack-root", relocatedPack,
      "--skill-root", installedSkills,
      "--json",
    ], env);
    expect(doctor, doctor.stderr).toMatchObject({ code: 0, stderr: "" });
    const doctorView = JSON.parse(doctor.stdout) as {
      readonly providers: readonly { readonly providerId: string; readonly adapter: string; readonly availability: string }[];
    };
    expect(doctorView.providers).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: "integrity-audit", adapter: "agent-skill", availability: "available" }),
    ]));
    expect(await readFile(wiringRegistry)).toEqual(registryBeforeDoctor);
    await expect(lstat(providerLockFile)).rejects.toMatchObject({ code: "ENOENT" });

    const resolved = await runBuiltCli(cli, [
      "providers", "resolve",
      "--root", project,
      "--pack-root", relocatedPack,
      "--slot", "integrity-audit",
      "--host-snapshot", hostSnapshotFile,
      "--skill-root", path.join(project, ".agents", "skills"),
      "--json",
    ], env);
    expect(resolved, resolved.stderr).toMatchObject({ code: 0, stderr: "" });
    const resolution = JSON.parse(resolved.stdout) as ProviderResolutionView;
    const integrityResolution = resolution.resolution.requirements.find((item) => item.slotId === "integrity-audit");
    expect(integrityResolution).toMatchObject({
      status: "resolved",
      selected: {
        providerId: "integrity-audit",
        adapter: "agent-skill",
        runtimeAssessment: "ready",
      },
    });
    expect(integrityResolution?.selected?.fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(resolution.write.changed).toBe(true);
    const providerLock = JSON.parse(await readFile(providerLockFile, "utf8")) as {
      readonly slots: Readonly<Record<string, { readonly status: string; readonly selected?: { readonly providerId: string; readonly fingerprint: string } }>>;
    };
    expect(providerLock.slots["integrity-audit"]).toMatchObject({
      status: "resolved",
      selected: {
        providerId: "integrity-audit",
        fingerprint: integrityResolution?.selected?.fingerprint,
      },
    });

    const created = await runBuiltCli(cli, [
      "run", "create",
      "--root", project,
      "--pack-root", relocatedPack,
      "--goal", "validate the non-empirical S3 evidence boundary",
      "--deliverable", "G3 receipt",
      "--initial-stage", "S3",
      "--activate",
    ], env);
    expect(created, created.stderr).toMatchObject({ code: 0, stderr: "" });
    const createdView = JSON.parse(created.stdout) as {
      readonly run_id: string;
      readonly revision: { readonly seq: number; readonly event_id: string };
    };
    const entered = await runBuiltCli(cli, [
      "run", "enter",
      "--root", project,
      "--run", createdView.run_id,
      "--expected-revision", JSON.stringify(createdView.revision),
      "--stage", "S3",
      "--route", "initial",
    ], env);
    expect(entered, entered.stderr).toMatchObject({ code: 0, stderr: "" });
    const enteredView = JSON.parse(entered.stdout) as {
      readonly revision: { readonly seq: number; readonly event_id: string };
    };

    const plan = Buffer.from([
      "# Experiment plan",
      "",
      "This review-only project introduces no new empirical results.",
      "The tracker records the declared non-empirical execution boundary.",
      "",
    ].join("\n"), "utf8");
    const review = Buffer.from("ready_to_freeze: yes\nreview_mode: fresh-context\n", "utf8");
    await writeFile(path.join(project, "notes", "experiment-plan.md"), plan);
    await writeFile(path.join(project, "evidence", "experiment-plan.frozen.md"), plan);
    await writeFile(path.join(project, "evidence", "design-review.md"), review);
    await writeFile(path.join(project, "evidence", "experiment-plan.freeze.json"), `${JSON.stringify({
      schema: 1,
      plan_path: "notes/experiment-plan.md",
      plan_sha256: sha256(plan),
      frozen_copy_path: "evidence/experiment-plan.frozen.md",
      frozen_copy_sha256: sha256(plan),
      design_review_path: "evidence/design-review.md",
      design_review_sha256: sha256(review),
      review_mode: "fresh-context",
      frozen_at: "2026-07-14T00:00:00Z",
      approved_by: "final-isolated-fixture",
      approval_evidence: "fresh-context review fixture",
    }, null, 2)}\n`, "utf8");
    await writeFile(path.join(project, "evidence", "plan-amendments.jsonl"), "", "utf8");
    await writeFile(path.join(project, "evidence", "claims.jsonl"), "", "utf8");
    await writeFile(path.join(project, "evidence", "run-tracker.md"), [
      "| run_id | exp_id | milestone | status | planned_at | started_at | completed_at | results_path | result_sha256 | executor |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      "| REVIEW-1 | NONEMPIRICAL | G3 | planned | 2026-07-14T00:00:00Z |  |  |  |  | not-applicable |",
      "",
    ].join("\n"), "utf8");
    const positiveInput = path.join(project, "g3-input.json");
    const negativeInput = path.join(project, "g3-own-results-input.json");
    await writeFile(positiveInput, `${JSON.stringify({
      predicates: { "project.has-own-results": false },
      tracker_path: "evidence/run-tracker.md",
    }, null, 2)}\n`, "utf8");
    await writeFile(negativeInput, `${JSON.stringify({
      predicates: { "project.has-own-results": true },
      tracker_path: "evidence/run-tracker.md",
    }, null, 2)}\n`, "utf8");

    const providerFingerprint = integrityResolution?.selected?.fingerprint as string;
    const positive = await runBuiltCli(cli, [
      "evidence", "g3",
      "--root", project,
      "--run", createdView.run_id,
      "--round", "1",
      "--attempt", "1",
      "--pack-root", relocatedPack,
      "--validator", path.join(relocatedPack, "validators", "g3_validator.py"),
      "--locator-validator", path.join(installedIntegrityAudit, "locator_validator.py"),
      "--python", "python",
      "--provider-id", "integrity-audit",
      "--provider-fingerprint", providerFingerprint,
      "--input", positiveInput,
    ], env);
    expect(positive, positive.stderr).toMatchObject({ code: 0, stderr: "" });
    const evidence = JSON.parse(positive.stdout) as G3ReceiptView;
    expect(evidence.receipt).toMatchObject({
      schema: "paperflow.gate-receipt/v1",
      run_id: createdView.run_id,
      stage_id: "S3",
      round: 1,
      attempt: 1,
      gate_id: "G3",
      validator: { id: "ai4s.gate.g3/v1", version: "1.0.0" },
      provider: { id: "integrity-audit", fingerprint: providerFingerprint, degraded: false },
      input_spec: {
        predicates: { "project.has-own-results": false },
        upstream_receipts: [],
      },
      result: "pass",
      action: { kind: "complete" },
      failed_check_ids: [],
    });
    expect(evidence.receipt.pack).toEqual({
      id: resolution.resolution.inputFingerprints.packId,
      version: resolution.resolution.inputFingerprints.packVersion,
      closure_fingerprint: resolution.resolution.inputFingerprints.packFingerprint,
    });
    expect(evidence.receipt.bundle.pack).toEqual(evidence.receipt.pack);
    expect(evidence.receipt.bundle.gate_id).toBe("G3");
    expect(evidence.receipt.checks.length).toBeGreaterThan(0);
    expect(evidence.receipt.checks.every((check) =>
      check.applicability === "not-applicable" &&
      check.result === "not-applicable" &&
      check.reason_codes.length === 0 &&
      check.evidence.length === 0
    )).toBe(true);
    expect(evidence.receipt.bundle.members.map((member) => member.path)).toEqual(expect.arrayContaining([
      "notes/experiment-plan.md",
      "evidence/experiment-plan.freeze.json",
      "evidence/plan-amendments.jsonl",
      "evidence/claims.jsonl",
      "evidence/run-tracker.md",
    ]));
    expect(evidence.receipt.consumed_inputs).toEqual(
      evidence.receipt.bundle.members.map(({ identity, sha256: hash }) => ({ identity, sha256: hash })),
    );
    const storedReceiptFile = path.resolve(project, ...evidence.ref.path.split("/"));
    const receiptBeforeNegative = await readFile(storedReceiptFile);
    expect(JSON.parse(receiptBeforeNegative.toString("utf8"))).toEqual(evidence.receipt);

    const negative = await runBuiltCli(cli, [
      "evidence", "g3",
      "--root", project,
      "--run", createdView.run_id,
      "--round", "1",
      "--attempt", "2",
      "--pack-root", relocatedPack,
      "--validator", path.join(relocatedPack, "validators", "g3_validator.py"),
      "--locator-validator", path.join(installedIntegrityAudit, "locator_validator.py"),
      "--python", "python",
      "--provider-id", "integrity-audit",
      "--provider-fingerprint", providerFingerprint,
      "--input", negativeInput,
    ], env);
    expect(negative.code).toBe(1);
    expect(negative.stderr).toContain("RECEIPT_INVALID");
    expect(negative.stderr).toContain("exact applicable upstream receipt set");
    expect(await readFile(storedReceiptFile)).toEqual(receiptBeforeNegative);

    const completed = await runBuiltCli(cli, [
      "run", "complete",
      "--root", project,
      "--run", createdView.run_id,
      "--expected-revision", JSON.stringify(enteredView.revision),
      "--receipt", evidence.ref.path,
      "--receipt-sha", evidence.ref.sha256,
    ], env);
    expect(completed, completed.stderr).toMatchObject({ code: 0, stderr: "" });
    const completedView = JSON.parse(completed.stdout) as {
      readonly revision: { readonly seq: number; readonly event_id: string };
    };

    const resumed = await runBuiltCli(cli, [
      "resume", "--root", project, "--run", createdView.run_id, "--json",
    ], env);
    expect(resumed, resumed.stderr).toMatchObject({ code: 0, stderr: "" });
    const resumeView = JSON.parse(resumed.stdout) as Record<string, unknown>;
    expect(resumeView).toMatchObject({
      schema: "paperflow.run-resume/v1",
      run_id: createdView.run_id,
      revision: completedView.revision,
      lifecycle: "active",
    });
    expect(resumeView).not.toHaveProperty("stage");

    const manifest = await runBuiltCli(cli, [
      "manifest", "render", "--root", project, "--run", createdView.run_id,
    ], env);
    expect(manifest, manifest.stderr).toMatchObject({ code: 0, stderr: "" });
    expect(manifest.stdout).toContain(`- Run ID: ${createdView.run_id}`);
    expect(manifest.stdout).toContain(`- Revision: ${completedView.revision.seq}/${completedView.revision.event_id}`);
    expect(manifest.stdout).toContain(`| S3 | 1 | done | pass | ${evidence.ref.path} |`);

    const context = await runBuiltCli(cli, [
      "context", "--root", project, "--run", createdView.run_id, "--max-bytes", "4096", "--json",
    ], env);
    expect(context, context.stderr).toMatchObject({ code: 0, stderr: "" });
    expect(Buffer.byteLength(context.stdout.trim(), "utf8")).toBeLessThanOrEqual(4096);
    const compact = JSON.parse(context.stdout) as Record<string, unknown>;
    expect(compact).toMatchObject({
      schema: "paperflow.run-context/v1",
      run_id: createdView.run_id,
      revision: completedView.revision,
      lifecycle: "active",
    });
    expect(compact).not.toHaveProperty("current");
    expect(context.stdout).not.toContain('"history"');
    expect(context.stdout).not.toContain('"events"');
    expectNoMachinePaths(context.stdout, [parent, PACK_ROOT, INTEGRITY_AUDIT_ROOT, ASSAY_CLI]);
  }, 120_000);
});
