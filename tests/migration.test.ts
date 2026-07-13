import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { workspaceDoctorDiagnostics } from "../src/lifecycle-doctor.js";
import { applyMigration, findIncompleteMigrations, planMigration, resumeIncompleteMigration } from "../src/migration.js";
import { sha256 } from "../src/util.js";
import { testEnvironment } from "./test-environment.js";

const packRoot = testEnvironment.workflowPackRoot();
const roots: string[] = [];

afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

async function snapshot(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const walk = async (directory: string): Promise<void> => {
    for (const name of (await readdir(directory)).sort()) {
      const absolute = path.join(directory, name);
      const relative = path.relative(root, absolute).replace(/\\/gu, "/");
      const stat = await lstat(absolute);
      if (stat.isDirectory()) await walk(absolute);
      else result[relative] = sha256(await readFile(absolute));
    }
  };
  await walk(root);
  return result;
}

function skippedLegacyManifest(): string {
  return [
    "# Run Manifest — Legacy",
    "",
    "- Goal: migrate skipped stage",
    "- Deliverable: report",
    "- Venue: internal",
    "- Language: English",
    "- Format: Markdown",
    "- Entry stage: S0",
    "- Status: active",
    "",
    "## Stages",
    "",
    "| round | stage | status | selected/skipped slots | executor | artifacts | artifact hashes ref | gate | failed checks / notes |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    "| 1 | S0 ideation | skipped | - | - | - | - | - | not applicable |",
    "",
  ].join("\n");
}

async function fixture(options: { malformedManifest?: boolean; readyManifest?: boolean; underEvidencedManifest?: boolean } = {}): Promise<{ root: string; protectedFiles: string[] }> {
  const root = await mkdtemp(path.join(tmpdir(), "paperflow-migrate-"));
  roots.push(root);
  await writeFile(path.join(root, "paperflow.yaml"), [
    "# user comment retained in preimage",
    "project: Legacy",
    "roles:",
    "  claims_ledger: evidence/claims.jsonl",
    "  claims_view: evidence/claims.md",
    "  ai_packages: inbox/ai-packages",
    "  sources: sources",
    "  data_raw: data/raw",
    "  data_processed: data/processed",
    "  figures: figures",
    "  manuscript: manuscript",
    "  audit: evidence/audit",
    "  notes: notes",
    ...(options.malformedManifest || options.readyManifest || options.underEvidencedManifest ? ["  run_manifest: run-manifest.md"] : []),
    "",
  ].join("\n"));
  const protectedValues: Record<string, string> = {
    "evidence/claims.jsonl": '{"id":"claim-1","claim":"protected"}\n',
    "evidence/claims.md": "# Claims\n",
    "inbox/ai-packages/package/source.txt": "quarantined bytes\n",
    "sources/paper.md": "source bytes\n",
    "data/raw/results.bin": "raw\u0000bytes",
    "data/processed/table.csv": "x,y\n1,2\n",
    "figures/figure.svg": "<svg/>\n",
    "manuscript/paper.md": "manuscript bytes\n",
    "evidence/audit/g6.json": '{"status":"pass"}\n',
    "notes/note.md": "research note\n",
    ...(options.malformedManifest
      ? { "run-manifest.md": "not a canonical manifest\n" }
      : options.readyManifest
      ? { "run-manifest.md": skippedLegacyManifest() }
      : options.underEvidencedManifest
      ? { "run-manifest.md": skippedLegacyManifest().replace("| 1 | S0 ideation | skipped | - | - | - | - | - | not applicable |", "| 1 | S0 ideation | done | - | - | - | - | pass | old receipt shape only |").replace(/\n/gu, "\r\n") }
      : {}),
  };
  for (const [relative, content] of Object.entries(protectedValues)) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), content);
  }
  await mkdir(path.join(root, ".assay"));
  await writeFile(path.join(root, ".assay", "manifest.json"), '{"ownedBy":"assay"}\n');
  return { root, protectedFiles: Object.keys(protectedValues) };
}

describe("workspace migration", () => {
  it("previews without writes and applies only bounded config/runtime outputs", async () => {
    const value = await fixture();
    const before = await snapshot(value.root);
    const plan = await planMigration(value.root, packRoot);
    expect(plan.conflicts).toEqual([]);
    expect(plan.writes.map((write) => write.path)).toEqual(["paperflow.yaml", "ai4s.yaml", ".gitignore"]);
    expect(await snapshot(value.root)).toEqual(before);
    expect(plan.consumed.map((entry) => entry.path).sort()).toEqual(["paperflow.yaml"]);

    const protectedBefore = new Map(await Promise.all(value.protectedFiles.map(async (file) => [file, await readFile(path.join(value.root, file))] as const)));
    const applied = await applyMigration(plan);
    expect(applied.idempotent).toBe(false);
    await expect(applyMigration(plan)).resolves.toMatchObject({ migrationId: plan.migrationId, idempotent: true });
    for (const [file, bytes] of protectedBefore) expect(await readFile(path.join(value.root, file))).toEqual(bytes);
    expect(await readFile(path.join(value.root, "paperflow.yaml"), "utf8")).toContain("runtime: evidence/runtime");
    expect(await readFile(path.join(value.root, "ai4s.yaml"), "utf8")).not.toMatch(/[A-Za-z]:\\/u);
    expect(JSON.stringify(plan)).not.toContain(packRoot);
    const journal = await readFile(path.join(value.root, "evidence", "runtime", "migrations", plan.migrationId, "journal.json"), "utf8");
    expect(journal).not.toContain(packRoot);
    expect(journal).not.toContain(value.root);
    expect(JSON.parse(journal)).not.toHaveProperty("packRoot");
    expect(JSON.parse(journal)).not.toHaveProperty("root");
    const repeatPlan = await planMigration(value.root, packRoot);
    expect(repeatPlan.writes).toEqual([]);
    expect((await applyMigration(repeatPlan)).idempotent).toBe(true);
  }, 30_000);

  it("retains an incomplete journal and resumes from exact staged outputs", async () => {
    const value = await fixture();
    const protectedBefore = new Map(await Promise.all(value.protectedFiles.map(async (file) => [file, await readFile(path.join(value.root, file))] as const)));
    const plan = await planMigration(value.root, packRoot);
    await expect(applyMigration(plan, {
      faultInjection: (point) => { if (point === "after-write:paperflow.yaml") throw new Error("injected migration failure"); },
    })).rejects.toThrow("injected migration failure");
    const incomplete = await findIncompleteMigrations(value.root);
    expect(incomplete).toHaveLength(1);
    const beforeDoctor = await snapshot(value.root);
    expect(await workspaceDoctorDiagnostics(value.root)).toEqual(expect.arrayContaining([expect.objectContaining({ code: "MIGRATION_INCOMPLETE" })]));
    expect(await snapshot(value.root)).toEqual(beforeDoctor);
    expect(await resumeIncompleteMigration(value.root, packRoot)).toMatchObject({ migrationId: plan.migrationId });
    expect(await findIncompleteMigrations(value.root)).toEqual([]);
    for (const [file, bytes] of protectedBefore) expect(await readFile(path.join(value.root, file))).toEqual(bytes);
  }, 30_000);

  it("publishes a complete retry journal atomically and leaves no blocking partial directory", async () => {
    const value = await fixture();
    const plan = await planMigration(value.root, packRoot);
    await expect(applyMigration(plan, {
      faultInjection: (point) => { if (point === "before-journal-publish") throw new Error("injected prepare failure"); },
    })).rejects.toThrow("injected prepare failure");
    expect(await findIncompleteMigrations(value.root)).toEqual([]);
    await expect(applyMigration(plan)).resolves.toMatchObject({ migrationId: plan.migrationId, idempotent: false });
  }, 30_000);

  it("rejects a changed consumed legacy source before applying config writes", async () => {
    const value = await fixture({ readyManifest: true });
    const plan = await planMigration(value.root, packRoot);
    expect(plan.legacyImport.status).toBe("ready");
    const paperflowBefore = await readFile(path.join(value.root, "paperflow.yaml"));
    await writeFile(path.join(value.root, "run-manifest.md"), `${skippedLegacyManifest()}changed after preview\n`);

    await expect(applyMigration(plan)).rejects.toThrow("Migration input changed: run-manifest.md");
    expect(await readFile(path.join(value.root, "paperflow.yaml"))).toEqual(paperflowBefore);
  }, 30_000);

  it("does not call a completed stale plan idempotent after its consumed config changes", async () => {
    const value = await fixture();
    const plan = await planMigration(value.root, packRoot);
    await applyMigration(plan);
    await writeFile(path.join(value.root, "paperflow.yaml"), `${await readFile(path.join(value.root, "paperflow.yaml"), "utf8")}# user change\n`);

    await expect(applyMigration(plan)).rejects.toThrow("Migration input changed: paperflow.yaml");
  }, 30_000);

  it("serializes concurrent application of the same exact migration plan", async () => {
    const value = await fixture();
    const plan = await planMigration(value.root, packRoot);
    const results = await Promise.all([applyMigration(plan), applyMigration(plan)]);
    expect(results.map((result) => result.idempotent).sort()).toEqual([false, true]);
  }, 30_000);

  it("refuses to write migration state through a linked runtime directory", async () => {
    const value = await fixture();
    const outside = await mkdtemp(path.join(tmpdir(), "paperflow-migrate-outside-"));
    roots.push(outside);
    const runtime = path.join(value.root, "evidence", "runtime");
    await symlink(outside, runtime, process.platform === "win32" ? "junction" : "dir");
    const plan = await planMigration(value.root, packRoot);

    expect(await workspaceDoctorDiagnostics(value.root)).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "MIGRATION_JOURNAL_INVALID", severity: "error" }),
    ]));
    await expect(applyMigration(plan)).rejects.toThrow("Migration runtime path is not a contained directory");
    expect(await readdir(outside)).toEqual([]);
  }, 30_000);

  it("rejects an escaping legacy manifest role before reading external bytes", async () => {
    const value = await fixture();
    await writeFile(
      path.join(value.root, "paperflow.yaml"),
      "project: Legacy\nroles:\n  run_manifest: ../outside-manifest.md\n",
    );
    await expect(planMigration(value.root, packRoot)).rejects.toMatchObject({ code: "INVALID_CONFIG" });
  }, 30_000);

  it("blocks malformed legacy history without guessing or changing its bytes", async () => {
    const value = await fixture({ malformedManifest: true });
    const before = await snapshot(value.root);
    const plan = await planMigration(value.root, packRoot);
    expect(plan.legacyImport.status).toBe("blocked");
    expect(plan.conflicts.some((conflict) => conflict.includes("legacy run import blocked"))).toBe(true);
    await expect(applyMigration(plan)).rejects.toMatchObject({ code: "MIGRATION_CONFLICT" });
    expect(await snapshot(value.root)).toEqual(before);
  }, 30_000);

  it("requires explicit retained-history authorization and records observation-only adoption without run events", async () => {
    const value = await fixture({ underEvidencedManifest: true });
    const source = path.join(value.root, "run-manifest.md");
    const legacyBefore = await readFile(source);
    const before = await snapshot(value.root);

    const blocked = await planMigration(value.root, packRoot);
    expect(blocked.legacyImport).toMatchObject({ status: "blocked" });
    expect(blocked.conflicts.some((conflict) => conflict.includes("legacy run import blocked"))).toBe(true);
    expect(await snapshot(value.root)).toEqual(before);
    await expect(applyMigration(blocked)).rejects.toMatchObject({ code: "MIGRATION_CONFLICT" });

    const retained = await planMigration(value.root, packRoot, { retainLegacyHistory: true });
    expect(retained.conflicts).toEqual([]);
    expect(retained.legacyImport).toMatchObject({
      status: "retained-not-imported",
      source: { path: "run-manifest.md", sha256: sha256(legacyBefore) },
    });
    expect(await snapshot(value.root)).toEqual(before);

    await expect(applyMigration(retained)).resolves.toMatchObject({ idempotent: false });
    await expect(applyMigration(retained)).resolves.toMatchObject({ idempotent: true });
    expect(await readFile(source)).toEqual(legacyBefore);
    const receipt = JSON.parse(await readFile(path.join(value.root, "evidence", "runtime", "migrations", retained.migrationId, "receipt.json"), "utf8")) as { legacyImport: { status: string } };
    expect(receipt.legacyImport.status).toBe("retained-not-imported");
    await expect(readdir(path.join(value.root, "evidence", "runtime", "runs"))).rejects.toMatchObject({ code: "ENOENT" });
    for (const file of [
      "evidence/validator-receipts/S2-G2-round1-fail.json",
      "evidence/validator-receipts/S3-G3.json",
    ]) {
      await expect(readFile(path.join(value.root, file))).rejects.toMatchObject({ code: "ENOENT" });
    }
  }, 30_000);
});
