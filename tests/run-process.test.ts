import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";

import { loadExactWorkflowPack } from "../src/runtime/pack.js";
import { createRun, loadRun, mutateRun } from "../src/runtime/run-state.js";
import { withWorkspace } from "./helpers.js";
import { fixturePath, testEnvironment } from "./test-environment.js";

const PACK_ROOT = testEnvironment.workflowPackRoot();

function writer(args: readonly string[]): Promise<{ code: number | null; value: { ok: boolean; code?: string } }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fixturePath("run-writer.mjs"), ...args], {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      try { resolve({ code, value: JSON.parse(stdout) as { ok: boolean; code?: string } }); }
      catch { reject(new Error(`writer returned invalid JSON: ${stdout}\n${stderr}`)); }
    });
  });
}

describe("Windows multi-process journal writers", () => {
  it.skipIf(process.platform !== "win32")("serializes two real Node processes at one run revision", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const created = await createRun(root, pack, {
        goal: "process concurrency", deliverable: "report", venue: null, language: null, format: null,
        context_profile_id: "compact-v1", initial_stage_id: "S0",
      });
      const entered = await mutateRun(root, created.run_id, created.history.revision, {
        kind: "stage.entered", actor: "user", data: { stage_id: "S0", capability_ids: [], route: { kind: "initial" } },
      });
      const expected = JSON.stringify(entered.history.revision);
      const outcomes = await Promise.all([
        writer([root, created.run_id, expected, "PROCESS_ONE"]),
        writer([root, created.run_id, expected, "PROCESS_TWO"]),
      ]);
      expect(outcomes.filter((outcome) => outcome.value.ok)).toHaveLength(1);
      expect(outcomes.find((outcome) => !outcome.value.ok)?.value.code).toBe("STATE_CONFLICT");
      expect((await loadRun(root, created.run_id)).events.map((event) => event.seq)).toEqual([1, 2, 3]);
    });
  }, 15_000);
});
