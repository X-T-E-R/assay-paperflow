import { cp, lstat, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { applyMigration, planMigration } from "../src/migration.js";
import { sha256 } from "../src/util.js";
import { testEnvironment } from "./test-environment.js";

const DOGFOOD = testEnvironment.dogfoodRoot();
const PACK_ROOT = testEnvironment.workflowPackRoot();
const roots: string[] = [];

afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

async function snapshotFiles(root: string): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const walk = async (directory: string): Promise<void> => {
    for (const name of (await readdir(directory)).sort()) {
      const absolute = path.join(directory, name);
      const relative = path.relative(root, absolute).replace(/\\/gu, "/");
      const value = await lstat(absolute);
      if (value.isDirectory()) await walk(absolute);
      else result.set(relative, sha256(await readFile(absolute)));
    }
  };
  await walk(root);
  return result;
}

describe.sequential("complete dogfood retained-history adoption", () => {
  it("copies the complete CRLF corpus, previews without writes, and adopts observations without legacy events", async () => {
    const sourceBefore = await snapshotFiles(DOGFOOD);
    const parent = await mkdtemp(path.join(tmpdir(), "paperflow-dogfood-e2e-"));
    roots.push(parent);
    const copy = path.join(parent, "project");
    await cp(DOGFOOD, copy, { recursive: true });
    const copyBefore = await snapshotFiles(copy);
    expect(copyBefore).toEqual(sourceBefore);

    const manifest = path.join(copy, "run-manifest.md");
    const manifestBefore = await readFile(manifest);
    expect(manifestBefore.includes(Buffer.from("\r\n"))).toBe(true);

    const plan = await planMigration(copy, PACK_ROOT, { retainLegacyHistory: true });
    expect(plan.conflicts).toEqual([]);
    expect(plan.legacyImport).toMatchObject({
      status: "retained-not-imported",
      source: { path: "run-manifest.md", sha256: sha256(manifestBefore) },
      reason: expect.stringMatching(/canonical receipt/u),
    });
    expect(await snapshotFiles(copy)).toEqual(copyBefore);

    await expect(applyMigration(plan)).resolves.toMatchObject({ idempotent: false });
    const afterApply = await snapshotFiles(copy);
    await expect(applyMigration(plan)).resolves.toMatchObject({ idempotent: true });
    expect(await snapshotFiles(copy)).toEqual(afterApply);

    const changedOriginals = [...copyBefore].filter(([relative, fingerprint]) => afterApply.get(relative) !== fingerprint).map(([relative]) => relative).sort();
    expect(changedOriginals).toEqual(plan.writes.filter((write) => write.beforeSha256 !== null).map((write) => write.path).sort());
    expect(await readFile(manifest)).toEqual(manifestBefore);

    const receipt = JSON.parse(await readFile(path.join(copy, "evidence", "runtime", "migrations", plan.migrationId, "receipt.json"), "utf8")) as {
      legacyImport: { status: string };
    };
    expect(receipt.legacyImport.status).toBe("retained-not-imported");
    await expect(readdir(path.join(copy, "evidence", "runtime", "runs"))).rejects.toMatchObject({ code: "ENOENT" });

    const s2Failure = JSON.parse(await readFile(path.join(copy, "evidence", "validator-receipts", "S2-G2-round1-fail.json"), "utf8")) as Record<string, unknown>;
    const s3Repair = JSON.parse(await readFile(path.join(copy, "evidence", "validator-receipts", "S3-G3.json"), "utf8")) as Record<string, unknown>;
    const wrongRow = JSON.parse(await readFile(path.join(copy, "evidence", "gate-tests", "wrong-row-block.json"), "utf8")) as Record<string, unknown>;
    expect(s2Failure).toMatchObject({ action: "block", exit_code: 1 });
    expect(s3Repair).toMatchObject({ action: "continue", exit_code: 0 });
    expect(wrongRow).toMatchObject({ action: "block", exit_code: 1 });
    for (const observation of [s2Failure, s3Repair]) expect(observation.schema).not.toBe("paperflow.gate-receipt/v1");

    expect(await snapshotFiles(DOGFOOD)).toEqual(sourceBefore);
  }, 60_000);
});
