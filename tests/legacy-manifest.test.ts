import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { applyLegacyManifest, previewLegacyManifest, renderManifestProjection, writeManifestProjection } from "../src/runtime/legacy-manifest.js";
import { loadExactWorkflowPack } from "../src/runtime/pack.js";
import { createRun, loadRun } from "../src/runtime/run-state.js";
import type { ReceiptAuthorityView } from "../src/runtime/run-evaluator.js";
import { sha256 } from "../src/util.js";
import { historicalOnlyAuthorityAdapter, withWorkspace } from "./helpers.js";
import { testEnvironment } from "./test-environment.js";

const PACK_ROOT = testEnvironment.workflowPackRoot();

function legacyBody(): string {
  return [
    "# Run Manifest — Legacy",
    "",
    "- Goal: migrate audited run",
    "- Deliverable: report",
    "- Venue: internal",
    "- Language: English",
    "- Format: Markdown",
    "- Entry stage: S6",
    "- Status: done",
    "",
    "## Stages",
    "",
    "| round | stage | status | selected/skipped slots | executor | artifacts | artifact hashes ref | gate | failed checks / notes |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    "| 1 | S6 integrity | done | opaque | opaque | opaque | opaque | pass | prose is opaque |",
    "",
    "## Log",
    "",
    "This prose says pass but must never create authority.",
    "",
  ].join("\n");
}

describe("legacy manifest boundary and generated projection", () => {
  it("previews canonical rows but refuses to promote prose/table pass without immutable receipts", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const source = path.join(root, "run-manifest.md");
      await writeFile(source, legacyBody(), "utf8");
      const before = await readFile(source);
      const preview = await previewLegacyManifest(root, source, pack, []);
      expect(preview).toMatchObject({ initial_stage_id: "S6", rows: [{ reported_status: "done", reported_gate: "pass" }], first_blocker: { code: "LEGACY_RECONSTRUCTION_REQUIRED" } });
      await expect(applyLegacyManifest(root, source, pack, [])).rejects.toMatchObject({ code: "LEGACY_RECEIPT_REQUIRED" });
      await expect(loadRun(root, preview.run_id)).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
      expect(await readFile(source)).toEqual(before);
    });
  });

  it("parses LF and CRLF through the same in-memory view while retaining raw-byte source identity", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const source = path.join(root, "run-manifest.md");
      const lf = Buffer.from(legacyBody(), "utf8");
      await writeFile(source, lf);
      const lfPreview = await previewLegacyManifest(root, source, pack, []);

      const crlf = Buffer.from(legacyBody().replace(/\n/gu, "\r\n"), "utf8");
      await writeFile(source, crlf);
      const crlfPreview = await previewLegacyManifest(root, source, pack, []);

      expect(crlfPreview.rows).toEqual(lfPreview.rows);
      expect(crlfPreview.goal).toBe(lfPreview.goal);
      expect(lfPreview.source.sha256).toBe(sha256(lf));
      expect(crlfPreview.source.sha256).toBe(sha256(crlf));
      expect(crlfPreview.source.sha256).not.toBe(lfPreview.source.sha256);
      expect(crlfPreview.run_id).not.toBe(lfPreview.run_id);
      expect(await readFile(source)).toEqual(crlf);
    });
  });

  it("rejects invalid UTF-8, bare CR, and every unsupported Unicode line separator", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const source = path.join(root, "run-manifest.md");
      const invalidValues = [
        Buffer.from(legacyBody().replace("migrate audited run\n", "migrate audited run\r"), "utf8"),
        Buffer.from(legacyBody().replace("\n", "\u0085"), "utf8"),
        Buffer.from(legacyBody().replace("\n", "\u2028"), "utf8"),
        Buffer.from(legacyBody().replace("\n", "\u2029"), "utf8"),
        Buffer.concat([Buffer.from(legacyBody(), "utf8"), Buffer.from([0xc3, 0x28])]),
      ];
      for (const bytes of invalidValues) {
        await writeFile(source, bytes);
        await expect(previewLegacyManifest(root, source, pack, [])).rejects.toMatchObject({ code: "LEGACY_MANIFEST_INVALID" });
        expect(await readFile(source)).toEqual(bytes);
      }
    });
  });

  it("renders from evaluated state and refuses to overwrite an unowned file", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const created = await createRun(root, pack, {
        goal: "projection", deliverable: "report", venue: null, language: null, format: null,
        context_profile_id: "compact-v1", initial_stage_id: "S0",
      });
      await expect(renderManifestProjection(root, created.run_id)).rejects.toMatchObject({ code: "EVIDENCE_STALE" });
      const rendered = await renderManifestProjection(root, created.run_id, historicalOnlyAuthorityAdapter);
      expect(rendered).toContain(created.run_id);
      expect(rendered).not.toContain("selected/skipped slots");
      const target = path.join(root, "projection.md");
      await writeFile(target, "user-owned\n", "utf8");
      await expect(writeManifestProjection(root, target, created.run_id)).rejects.toMatchObject({ code: "MIGRATION_CONFLICT" });

      const managed = path.join(root, "managed-projection.md");
      await writeManifestProjection(root, managed, created.run_id, historicalOnlyAuthorityAdapter);
      await writeFile(managed, `${await readFile(managed, "utf8")}user edit\n`, "utf8");
      await expect(writeManifestProjection(root, managed, created.run_id, historicalOnlyAuthorityAdapter)).rejects.toMatchObject({ code: "MIGRATION_CONFLICT" });
    });
  });

  it("publishes one complete deterministic journal atomically and compares the whole plan on retry", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const source = path.join(root, "run-manifest.md");
      await writeFile(source, legacyBody(), "utf8");
      const preflight = await previewLegacyManifest(root, source, pack, []);
      const receiptBody = {
        schema: "paperflow.gate-receipt/v1" as const,
        run_id: preflight.run_id,
        stage_id: "S6" as const,
        round: 1,
        gate_id: "G6",
        pack: pack.pinned,
        result: "pass" as const,
        failed_check_ids: [] as string[],
        inputs: [] as Array<{ identity: string; sha256: string }>,
        claim_provenance_current: true,
      };
      const receiptDir = path.join(root, "evidence", "validator-receipts");
      await mkdir(receiptDir, { recursive: true });
      const receiptFile = path.join(receiptDir, "S6-G6-pass.json");
      const bytes = Buffer.from(`${JSON.stringify(receiptBody)}\n`, "utf8");
      await writeFile(receiptFile, bytes);
      const receipt: ReceiptAuthorityView = {
        ref: { path: "evidence/validator-receipts/S6-G6-pass.json", sha256: sha256(bytes) },
        ...receiptBody,
      };
      const current = { currentFingerprints: {}, declaredInputIdentities: { G6: [] } };
      const applied = await applyLegacyManifest(root, source, pack, [receipt], current);
      expect(applied.run_id).toBe(preflight.run_id);
      const loaded = await loadRun(root, applied.run_id);
      expect(loaded.events.map((event) => event.kind)).toEqual([
        "run.created", "stage.entered", "stage.completed", "run.closed",
      ]);
      const original = await readFile(loaded.journalFile);
      await expect(applyLegacyManifest(root, source, pack, [receipt], current)).resolves.toMatchObject({ run_id: applied.run_id });
      expect(await readFile(loaded.journalFile)).toEqual(original);

      const alternateFile = path.join(receiptDir, "S6-G6-pass-copy.json");
      await writeFile(alternateFile, bytes);
      const alternate: ReceiptAuthorityView = {
        ...receipt,
        ref: { path: "evidence/validator-receipts/S6-G6-pass-copy.json", sha256: sha256(bytes) },
      };
      await expect(applyLegacyManifest(root, source, pack, [alternate], current)).rejects.toMatchObject({ code: "MIGRATION_CONFLICT" });
      expect(await readFile(loaded.journalFile)).toEqual(original);
    });
  });
});
