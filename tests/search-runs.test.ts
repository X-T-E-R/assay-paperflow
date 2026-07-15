import { access, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  backfillPaperSearchRun,
  inspectPaperSearchRun,
  inspectPaperSearchValue,
  listMountedPaperSearchRuns,
  readMountedPaperSearchRun,
  type PaperSearchRunRecord,
} from "../src/search-runs.js";
import { createWorkspace } from "./helpers.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function workspace(): Promise<string> {
  const root = await createWorkspace();
  roots.push(root);
  return root;
}

function runRecord(runId = "run-one", title = "Mounted candidate", updatedAt = "2026-07-15T00:00:02.000Z"): PaperSearchRunRecord {
  return {
    schemaVersion: 1,
    runId,
    kind: "tool",
    status: "completed",
    startedAt: "2026-07-15T00:00:00.000Z",
    updatedAt,
    finishedAt: "2026-07-15T00:00:01.000Z",
    pinned: false,
    request: { tool: "academic_search", args: { query: "mounted search" } },
    build: { cliVersion: "2.0.0", sourceCommit: "abc123" },
    provenance: [{ providerIds: ["openalex"] }],
    attempts: [],
    diagnostics: [],
    result: {
      ok: true,
      capability: "discover",
      tool: "academic_search",
      data: {
        platform: "openalex",
        query: "mounted search",
        totalResults: 1,
        page: 1,
        items: [{
          itemType: "journalArticle",
          title,
          creators: [{ firstName: "Ada", lastName: "Lovelace", creatorType: "author" }],
          sourceId: "W1",
          citationCount: 17,
        }],
      },
    },
  };
}

async function mount(root: string, run: PaperSearchRunRecord): Promise<string> {
  const directory = path.join(root, "sources", "search", "runs");
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, `${run.runId}.json`);
  await writeFile(file, `${JSON.stringify(run, null, 2)}\n`, "utf8");
  return file;
}

describe("mounted Paper Search runs", () => {
  it("lists compact project history newest-first and reads the full mounted run", async () => {
    const root = await workspace();
    await mount(root, runRecord("older", "Older", "2026-07-15T00:00:02.000Z"));
    await mount(root, runRecord("newer", "Newer", "2026-07-15T00:00:03.000Z"));

    await expect(listMountedPaperSearchRuns(root)).resolves.toEqual([
      expect.objectContaining({
        run_id: "newer",
        status: "completed",
        tool: "academic_search",
        query: "mounted search",
        candidate_count: 1,
      }),
      expect.objectContaining({ run_id: "older", candidate_count: 1 }),
    ]);
    await expect(readMountedPaperSearchRun(root, "newer")).resolves.toMatchObject({
      runId: "newer",
      build: { cliVersion: "2.0.0" },
    });
  });

  it("flattens mounted candidates while retaining run/build/provider provenance", () => {
    const inspection = inspectPaperSearchRun(runRecord());

    expect(inspection).toMatchObject({
      source: {
        adapter: "paper-search",
        tool: "academic_search",
        run_id: "run-one",
        build: { cliVersion: "2.0.0", sourceCommit: "abc123" },
      },
      count: 1,
      candidates: [{
        index: 1,
        provider: "openalex",
        provider_item_index: 1,
        query: "mounted search",
        item: {
          item_type: "journalArticle",
          title: "Mounted candidate",
          authors: ["Ada Lovelace"],
          source_id: "W1",
          citation_count: 17,
        },
      }],
    });
  });

  it("keeps direct ResultEnvelope decoding only as a bounded legacy/manual boundary", () => {
    const run = runRecord();
    expect(inspectPaperSearchValue(run.result)).toMatchObject({ count: 1, source: { tool: "academic_search" } });
    expect(() => inspectPaperSearchValue({ ok: false, capability: "discover", tool: "academic_search", data: null, errors: ["offline"] }))
      .toThrow(/not a successful ResultEnvelope: offline/u);
  });

  it("fails closed for missing, mismatched, malformed, and oversized mounted runs", async () => {
    const root = await workspace();
    await expect(readMountedPaperSearchRun(root, "missing")).rejects.toMatchObject({ code: "SEARCH_RUN_NOT_FOUND" });

    const directory = path.join(root, "sources", "search", "runs");
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "expected.json"), JSON.stringify(runRecord("different")), "utf8");
    await expect(readMountedPaperSearchRun(root, "expected")).rejects.toMatchObject({ code: "SEARCH_RUN_INVALID" });

    await writeFile(path.join(directory, "broken.json"), "not-json", "utf8");
    await expect(readMountedPaperSearchRun(root, "broken")).rejects.toMatchObject({ code: "SEARCH_RUN_INVALID" });

    await writeFile(path.join(directory, "large.json"), Buffer.alloc(8 * 1024 * 1024 + 1, 0x20));
    await expect(readMountedPaperSearchRun(root, "large")).rejects.toMatchObject({ code: "SEARCH_RUN_TOO_LARGE" });
  });

  it("rejects records that are missing request data or are not canonically redacted", async () => {
    const { request: _request, ...missingRequest } = runRecord();
    await expect(backfillPaperSearchRun(await workspace(), missingRequest))
      .rejects.toMatchObject({ code: "SEARCH_RUN_INVALID" });

    const secret = {
      ...runRecord("secret-run"),
      request: { tool: "academic_search", args: { query: "test", apiKey: "sensitive" } },
    };
    await expect(backfillPaperSearchRun(await workspace(), secret))
      .rejects.toThrow(/unredacted or non-canonical/u);

    const redacted = {
      ...secret,
      request: { tool: "academic_search", args: { query: "test", apiKey: "[redacted]" } },
    };
    await expect(backfillPaperSearchRun(await workspace(), redacted, { dryRun: true }))
      .resolves.toMatchObject({ dry_run: true, run: { runId: "secret-run" } });
  });

  it("backfills one legacy exported run atomically and idempotently", async () => {
    const root = await workspace();
    const run = runRecord("legacy-run");
    const destination = path.join(root, "sources", "search", "runs", "legacy-run.json");

    const first = await backfillPaperSearchRun(root, run);
    expect(first).toMatchObject({ path: destination, changed: true, idempotent: false, dry_run: false });
    expect(JSON.parse(await readFile(destination, "utf8"))).toMatchObject({ runId: "legacy-run" });

    await expect(backfillPaperSearchRun(root, run)).resolves.toMatchObject({ changed: false, idempotent: true });
    await expect(backfillPaperSearchRun(root, runRecord("legacy-run", "Changed")))
      .rejects.toMatchObject({ code: "SEARCH_BACKFILL_CONFLICT" });
  });

  it("keeps backfill dry-run write-free and rejects ordinary result envelopes", async () => {
    const root = await workspace();
    const destination = path.join(root, "sources", "search", "runs", "legacy-dry.json");
    await expect(backfillPaperSearchRun(root, runRecord("legacy-dry"), { dryRun: true }))
      .resolves.toMatchObject({ path: destination, changed: false, idempotent: false, dry_run: true });
    await expect(access(destination)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(backfillPaperSearchRun(root, runRecord().result))
      .rejects.toThrow(/requires a run-show envelope or exported durable-run JSON/u);
  });

  it("rejects an unsafe mounted destination during dry-run", async () => {
    const root = await workspace();
    const outside = await workspace();
    const searchRoot = path.join(root, "sources", "search");
    await mkdir(searchRoot, { recursive: true });
    await symlink(outside, path.join(searchRoot, "runs"), process.platform === "win32" ? "junction" : "dir");

    await expect(backfillPaperSearchRun(root, runRecord("unsafe-dry"), { dryRun: true }))
      .rejects.toMatchObject({ code: "SEARCH_RUN_UNSAFE" });
  });
});
