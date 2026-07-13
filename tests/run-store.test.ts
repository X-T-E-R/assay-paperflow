import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { loadExactWorkflowPack } from "../src/runtime/pack.js";
import { createRun, loadRun, mutateRun } from "../src/runtime/run-state.js";
import type { AtomicReplaceFaultPoint } from "../src/runtime/internal.js";
import { withWorkspace } from "./helpers.js";
import { fixturePath, testEnvironment } from "./test-environment.js";

const PACK_ROOT = testEnvironment.workflowPackRoot();

async function activeRun(root: string) {
  const pack = await loadExactWorkflowPack(PACK_ROOT);
  const created = await createRun(root, pack, {
    goal: "atomic", deliverable: "report", venue: null, language: null, format: null,
    context_profile_id: "compact-v1", initial_stage_id: "S0",
  });
  const entered = await mutateRun(root, created.run_id, created.history.revision, {
    kind: "stage.entered", actor: "user", data: { stage_id: "S0", capability_ids: [], route: { kind: "initial" } },
  });
  return { created, entered };
}

function readInChild(file: string): Promise<{ ok: boolean; count?: number; last?: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fixturePath("run-reader.mjs"), file], {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", () => {
      try { resolve(JSON.parse(stdout) as { ok: boolean; count?: number; last?: string }); }
      catch { reject(new Error(`reader returned invalid JSON: ${stdout}\n${stderr}`)); }
    });
  });
}

describe("logical journal replacement and per-run lock", () => {
  it("keeps target at exact old bytes at every pre-replace fault boundary", async () => {
    await withWorkspace(async (root) => {
      for (const point of ["after-open", "after-write", "after-sync", "after-close", "before-replace"] as AtomicReplaceFaultPoint[]) {
        const { created, entered } = await activeRun(root);
        const file = (await loadRun(root, created.run_id)).journalFile;
        const before = await readFile(file);
        await expect(mutateRun(root, created.run_id, entered.history.revision, {
          kind: "stage.skipped", actor: "user", data: { reason: "not applicable" },
        }, { faultInjection(observed) { if (observed === point) throw new Error(`fault-${point}`); } })).rejects.toThrow(`fault-${point}`);
        expect(await readFile(file)).toEqual(before);
        expect((await loadRun(root, created.run_id)).history.revision).toEqual(entered.history.revision);
      }
    });
  }, 15_000);

  it("exposes only the complete old or complete new journal to a separate reader process at every replace fault point", async () => {
    await withWorkspace(async (root) => {
      for (const point of ["after-open", "after-write", "after-sync", "after-close", "before-replace", "after-replace"] as AtomicReplaceFaultPoint[]) {
        const { created, entered } = await activeRun(root);
        const file = (await loadRun(root, created.run_id)).journalFile;
        let observed: Awaited<ReturnType<typeof readInChild>> | undefined;
        await expect(mutateRun(root, created.run_id, entered.history.revision, {
          kind: "stage.skipped", actor: "user", data: { reason: "reader fault fixture" },
        }, {
          async faultInjection(current) {
            if (current !== point) return;
            observed = await readInChild(file);
            throw new Error(`fault-${point}`);
          },
        })).rejects.toThrow(`fault-${point}`);
        expect(observed, point).toEqual(point === "after-replace"
          ? { ok: true, count: 3, last: "stage.skipped" }
          : { ok: true, count: 2, last: "stage.entered" });
        expect((await readInChild(file)).ok).toBe(true);
      }
    });
  }, 30_000);

  it("serializes same-run writers and leaves one contiguous winning sequence", async () => {
    await withWorkspace(async (root) => {
      const { created, entered } = await activeRun(root);
      const results = await Promise.allSettled([
        mutateRun(root, created.run_id, entered.history.revision, { kind: "stage.blocked", actor: "user", data: { blocker_code: "FIRST" } }),
        mutateRun(root, created.run_id, entered.history.revision, { kind: "stage.blocked", actor: "user", data: { blocker_code: "SECOND" } }),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const rejected = results.find((result) => result.status === "rejected");
      expect(rejected).toMatchObject({ reason: { code: "STATE_CONFLICT" } });
      const loaded = await loadRun(root, created.run_id);
      expect(loaded.events.map((event) => event.seq)).toEqual([1, 2, 3]);
      expect(loaded.history.current).toBeUndefined();
    });
  });

  it("fails closed on a live or unverifiable lock owner without changing journal bytes", async () => {
    await withWorkspace(async (root) => {
      const { created, entered } = await activeRun(root);
      const file = (await loadRun(root, created.run_id)).journalFile;
      const before = await readFile(file);
      const lock = path.join(root, ".paperflow", "local", "locks", `${created.run_id}.lock`);
      await mkdir(lock, { recursive: true });
      await writeFile(path.join(lock, "owner.json"), `${JSON.stringify({ schema: "paperflow.run-lock/v1", pid: process.pid, nonce: "external-owner", acquired_at: new Date().toISOString() })}\n`);
      await expect(mutateRun(root, created.run_id, entered.history.revision, {
        kind: "stage.skipped", actor: "user", data: { reason: "not applicable" },
      }, { lock: { timeoutMs: 30, retryMs: 5 } })).rejects.toMatchObject({ code: "RUN_LOCKED" });
      expect(await readFile(file)).toEqual(before);
    });
  });

  it("cleans a stale lock only after the recorded process is observably dead", async () => {
    await withWorkspace(async (root) => {
      const { created, entered } = await activeRun(root);
      const child = spawn(process.execPath, ["-e", "process.exit(0)"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
      const deadPid = child.pid;
      expect(deadPid).toBeTypeOf("number");
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", () => resolve());
      });
      const lock = path.join(root, ".paperflow", "local", "locks", `${created.run_id}.lock`);
      await mkdir(lock, { recursive: true });
      await writeFile(path.join(lock, "owner.json"), `${JSON.stringify({
        schema: "paperflow.run-lock/v1",
        pid: deadPid,
        nonce: "stale-owner",
        acquired_at: new Date().toISOString(),
      })}\n`);
      const result = await mutateRun(root, created.run_id, entered.history.revision, {
        kind: "stage.skipped", actor: "user", data: { reason: "not applicable" },
      });
      expect(result.history.current).toBeUndefined();
    });
  });
});
