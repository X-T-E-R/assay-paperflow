import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { main } from "../src/cli.js";
import { collectStatus } from "../src/status.js";
import { compactRunContext, resumeRun, writeActiveRunPointer } from "../src/runtime/run-context.js";
import { evaluateRunState } from "../src/runtime/run-evaluator.js";
import { loadExactWorkflowPack } from "../src/runtime/pack.js";
import { createRun, mutateRun } from "../src/runtime/run-state.js";
import { historicalOnlyAuthorityAdapter, withWorkspace } from "./helpers.js";
import { testEnvironment } from "./test-environment.js";

const PACK_ROOT = testEnvironment.workflowPackRoot();

describe("run selection, resume and compact context", () => {
  it("keeps status pointer-optional while run-specific reads require selection", async () => {
    await withWorkspace(async (root) => {
      const initial = await collectStatus(root);
      expect(initial.runtime).toMatchObject({ selection: "none", runs: { total: 0, resumable: 0 } });
      await expect(resumeRun(root)).rejects.toMatchObject({ code: "RUN_REQUIRED" });

      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const created = await createRun(root, pack, {
        goal: "portable context", deliverable: "report", venue: null, language: "English", format: "Markdown",
        context_profile_id: "compact-v1", initial_stage_id: "S0",
      });
      const entered = await mutateRun(root, created.run_id, created.history.revision, {
        kind: "stage.entered", actor: "user", data: { stage_id: "S0", capability_ids: [], route: { kind: "initial" } },
      });
      const noPointer = await collectStatus(root);
      expect(noPointer.runtime).toMatchObject({ selection: "none", runs: { total: 1, resumable: 1 } });
      expect(noPointer.runtime.diagnostics).toContainEqual(expect.objectContaining({ code: "RUN_AUTHORITY_UNAVAILABLE" }));
      await writeActiveRunPointer(root, created.run_id);
      await expect(resumeRun(root)).rejects.toMatchObject({ code: "EVIDENCE_STALE" });
      await expect(compactRunContext(root)).rejects.toMatchObject({ code: "EVIDENCE_STALE" });
      const resumed = await resumeRun(root, undefined, historicalOnlyAuthorityAdapter);
      expect(resumed).toMatchObject({ run_id: created.run_id, revision: entered.history.revision, stage: { id: "S0", round: 1 } });
      const context = await compactRunContext(root, undefined, historicalOnlyAuthorityAdapter);
      const encoded = JSON.stringify(context);
      expect(Buffer.byteLength(encoded, "utf8")).toBeLessThanOrEqual(12 * 1024);
      for (const sentinel of ["locator", "argv", "attempt", "providers.lock", "C:\\Users", "provider_fingerprint"]) expect(encoded).not.toContain(sentinel);
    });
  });

  it("does not fall back from a bad pointer and applies a UTF-8 byte budget", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const created = await createRun(root, pack, {
        goal: "研究目标".repeat(300), deliverable: "报告", venue: null, language: "Chinese", format: "Markdown",
        context_profile_id: "compact-v1", initial_stage_id: "S0",
      });
      await mkdir(path.join(root, ".paperflow", "local"), { recursive: true });
      await writeFile(path.join(root, ".paperflow", "local", "active-run.json"), "not-json\n", "utf8");
      const status = await collectStatus(root);
      expect(status.runtime.selection).toBe("invalid-pointer");
      await expect(resumeRun(root)).rejects.toMatchObject({ code: "RUN_REQUIRED" });
      expect((await resumeRun(root, created.run_id, historicalOnlyAuthorityAdapter)).run_id).toBe(created.run_id);
      await expect(compactRunContext(root, created.run_id, historicalOnlyAuthorityAdapter, 512)).rejects.toMatchObject({ code: "CONTEXT_BUDGET_EXCEEDED" });
    });
  });

  it("requires agent-direct context authority to name this round's exact authorize/use events", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const binding = pack.runTopology.capabilities.find((item) => item.fallback === "agent-direct");
      expect(binding).toBeTruthy();
      const stageId = binding?.stageId === "cross" ? "S0" : binding?.stageId as `S${number}`;
      const created = await createRun(root, pack, {
        goal: "direct fallback", deliverable: "report", venue: null, language: null, format: null,
        context_profile_id: "compact-v1", initial_stage_id: stageId,
      });
      const entered = await mutateRun(root, created.run_id, created.history.revision, {
        kind: "stage.entered", actor: "user", data: {
          stage_id: stageId,
          capability_ids: [binding?.id as string],
          route: { kind: "initial" },
        },
      });
      const authorized = await mutateRun(root, created.run_id, entered.history.revision, {
        kind: "fallback.authorized", actor: "user", data: {
          capability_id: binding?.id as string,
          authorized_by: "user",
          reason: "provider unavailable",
        },
      });
      const used = await mutateRun(root, created.run_id, authorized.history.revision, {
        kind: "fallback.used", actor: "agent", data: {
          capability_id: binding?.id as string,
          authorization_event_id: authorized.event.event_id,
        },
      });
      const projection = {
        capability_id: binding?.id as string,
        execution: "agent-direct" as const,
        fallback_event_ids: [authorized.event.event_id, used.event.event_id],
        status: "degraded" as const,
        reason_codes: ["AGENT_DIRECT_USED"],
      };
      expect(evaluateRunState(used.history, pack, { providers: [projection] }).providers).toEqual([projection]);
      expect(() => evaluateRunState(used.history, pack, {
        providers: [{ ...projection, fallback_event_ids: [used.event.event_id, authorized.event.event_id] }],
      })).toThrowError(/authorize\/use events/u);
    });
  });

  it("projects an unavailable required capability as a provider block, not a gate failure", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const binding = pack.runTopology.capabilities.find((item) => item.stageId !== "cross");
      expect(binding).toBeTruthy();
      const stageId = binding?.stageId as `S${number}`;
      const created = await createRun(root, pack, {
        goal: "provider block", deliverable: "report", venue: null, language: null, format: null,
        context_profile_id: "compact-v1", initial_stage_id: stageId,
      });
      const entered = await mutateRun(root, created.run_id, created.history.revision, {
        kind: "stage.entered", actor: "user", data: {
          stage_id: stageId,
          capability_ids: [binding?.id as string],
          route: { kind: "initial" },
        },
      });
      const evaluated = evaluateRunState(entered.history, pack, { providers: [{
        capability_id: binding?.id as string,
        execution: "unresolved",
        status: "blocked",
        reason_codes: ["NO_PROVIDER_AVAILABLE"],
      }] });
      expect(evaluated.blocker).toEqual({ code: "PROVIDER_BLOCKED", reason_codes: ["NO_PROVIDER_AVAILABLE"] });
      expect(evaluated.next_hard_gate?.status).toBe("missing");
      expect(evaluated.history.blocker).toBeUndefined();
    });
  });

  it("refuses providers resolve --for-run before any pre-start lock write when work-start authority is not injected", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const created = await createRun(root, pack, {
        goal: "provider authority boundary", deliverable: "report", venue: null, language: null, format: null,
        context_profile_id: "compact-v1", initial_stage_id: "S0",
      });
      await mutateRun(root, created.run_id, created.history.revision, {
        kind: "stage.entered", actor: "user", data: { stage_id: "S0", capability_ids: [], route: { kind: "initial" } },
      });
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        expect(await main([
          "node", "paperflow", "providers", "resolve",
          "--pack-root", PACK_ROOT,
          "--for-run", created.run_id,
          "--root", root,
        ])).toBe(1);
      } finally {
        error.mockRestore();
      }
      await expect(access(path.join(root, ".paperflow", "local", "providers.lock.json"))).rejects.toMatchObject({ code: "ENOENT" });
    });
  });
});
