import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { main } from "../src/cli.js";
import { resolvePaperSearchEntrypoint, type PaperSearchRunRecord } from "../src/search-runs.js";
import { createWorkspace } from "./helpers.js";

const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function runRecord(runId = "cli-run"): PaperSearchRunRecord {
  return {
    schemaVersion: 1,
    runId,
    kind: "tool",
    status: "completed",
    startedAt: "2026-07-15T00:00:00.000Z",
    updatedAt: "2026-07-15T00:00:02.000Z",
    finishedAt: "2026-07-15T00:00:01.000Z",
    pinned: false,
    request: { tool: "academic_search", args: { query: "nested mounted" } },
    build: { cliVersion: "3.0.0" },
    provenance: [], attempts: [], diagnostics: [],
    result: {
      ok: true,
      capability: "discover",
      tool: "academic_search",
      data: {
        platform: "openalex", query: "nested mounted", totalResults: 1, page: 1,
        items: [{ itemType: "journalArticle", title: "Nested candidate", sourceId: "W1" }],
      },
    },
  };
}

async function workspace(): Promise<string> {
  const root = await createWorkspace();
  roots.push(root);
  return root;
}

describe("paperflow search mounted-run CLI", () => {
  it("discovers the Paperflow root from a nested --root and serves history/show/candidates", async () => {
    const root = await workspace();
    const nested = path.join(root, "notes", "deep");
    await mkdir(nested, { recursive: true });
    const runs = path.join(root, "sources", "search", "runs");
    await mkdir(runs, { recursive: true });
    await writeFile(path.join(runs, "cli-run.json"), JSON.stringify(runRecord()), "utf8");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    expect(await main(["node", "paperflow", "search", "history", "--root", nested, "--json"])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ count: 1, runs: [{ run_id: "cli-run" }] });

    expect(await main(["node", "paperflow", "search", "show", "cli-run", "--root", nested, "--json"])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ run: { runId: "cli-run", build: { cliVersion: "3.0.0" } } });

    expect(await main(["node", "paperflow", "search", "candidates", "cli-run", "--root", nested, "--json"])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ count: 1, candidates: [{ item: { title: "Nested candidate" } }] });
  });

  it("backfills a legacy run file and reports conflicts without overwriting", async () => {
    const root = await workspace();
    const input = path.join(root, "legacy.json");
    await writeFile(input, JSON.stringify(runRecord("legacy-cli")), "utf8");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    expect(await main(["node", "paperflow", "search", "backfill", "--input", input, "--root", root, "--json"])).toBe(0);
    const result = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    expect(result).toMatchObject({ changed: true, run_id: "legacy-cli" });
    expect(result).not.toHaveProperty("run");

    await writeFile(input, JSON.stringify({ ...runRecord("legacy-cli"), pinned: true }), "utf8");
    expect(await main(["node", "paperflow", "search", "backfill", "--input", input, "--root", root])).toBe(1);
    expect(String(error.mock.calls.at(-1)?.[0])).toContain("SEARCH_BACKFILL_CONFLICT");
    expect(JSON.parse(await readFile(path.join(root, "sources", "search", "runs", "legacy-cli.json"), "utf8"))).toMatchObject({ pinned: false });
  });

  it("loads legacy --run through a shell-free JavaScript entrypoint", async () => {
    const root = await workspace();
    const fixture = await mkdtemp(path.join(tmpdir(), "paperflow-search-backfill-"));
    roots.push(fixture);
    const entrypoint = path.join(fixture, "paper-search.mjs");
    const shown = { ok: true, capability: "operate", tool: "run_show", data: { run: runRecord("external-run") } };
    await writeFile(entrypoint, `process.stdout.write(${JSON.stringify(JSON.stringify(shown))});\n`, "utf8");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    expect(await main([
      "node", "paperflow", "search", "backfill", "--run", "external-run",
      "--paper-search", entrypoint, "--root", root, "--json",
    ])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ changed: true, run_id: "external-run" });
  });

  it("prefers an adjacent mjs entrypoint over a Windows batch wrapper", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paperflow-paper-search-wrapper-"));
    roots.push(root);
    const wrapper = path.join(root, "paper-search.cmd");
    const script = path.join(root, "paper-search.mjs");
    await writeFile(wrapper, "@echo unsafe\n", "utf8");
    await writeFile(script, "", "utf8");
    await expect(resolvePaperSearchEntrypoint(wrapper)).resolves.toEqual({
      executable: process.execPath,
      argvPrefix: [script],
      source: "explicit",
    });
  });

  it("does not create mounted history during read-only commands", async () => {
    const root = await workspace();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(await main(["node", "paperflow", "search", "history", "--root", root, "--json"])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({ count: 0, runs: [] });
    await expect(access(path.join(root, "sources", "search", "runs"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
