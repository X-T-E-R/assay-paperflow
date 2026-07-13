import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { evaluatorMutationAuthority, type ReceiptAuthorityView } from "../src/runtime/run-evaluator.js";
import type { RunEventV1 } from "../src/runtime/run-events.js";
import { createExactPackRepository, loadExactWorkflowPack } from "../src/runtime/pack.js";
import { createRun, decodeWorkStartedView, loadRun, mutateRun, planRunCreation, planRunMutation, reduceRun } from "../src/runtime/run-state.js";
import { withWorkspace } from "./helpers.js";
import { testEnvironment } from "./test-environment.js";

const PACK_ROOT = testEnvironment.workflowPackRoot();

function identity() {
  return { event_id: `evt-${randomUUID()}`, at: "2026-07-13T00:00:00.000Z" };
}

describe("run journal mutation and reducer", () => {
  it("retains one exact pack and preserves full-revision retry semantics across a lost response", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const created = await createRun(root, pack, {
        goal: "验证可恢复状态",
        deliverable: "report",
        venue: null,
        language: "Chinese",
        format: "Markdown",
        context_profile_id: "compact-v1",
        initial_stage_id: "S0",
      });
      const command = {
        kind: "stage.entered" as const,
        actor: "user" as const,
        data: { stage_id: "S0" as const, capability_ids: [] as const, route: { kind: "initial" as const } },
      };
      const journal = (await loadRun(root, created.run_id)).journalFile;
      const before = await readFile(journal);
      await expect(mutateRun(root, created.run_id, created.history.revision, command, {
        faultInjection(point) { if (point === "before-replace") throw new Error("fault-before-replace"); },
      })).rejects.toThrow("fault-before-replace");
      expect(await readFile(journal)).toEqual(before);

      await expect(mutateRun(root, created.run_id, created.history.revision, command, {
        faultInjection(point) { if (point === "after-replace") throw new Error("lost-response"); },
      })).rejects.toThrow("lost-response");
      const retry = await mutateRun(root, created.run_id, created.history.revision, command);
      expect(retry.idempotent).toBe(true);
      expect(retry.history.current).toMatchObject({ stage_id: "S0", round: 1, status: "active" });

      await expect(mutateRun(root, created.run_id, created.history.revision, {
        ...command,
        data: { ...command.data, stage_id: "S1" as const },
      })).rejects.toMatchObject({ code: "STATE_CONFLICT" });
    });
  });

  it("validates receipt-backed repair against exact check repair_stages", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const created = await createRun(root, pack, {
        goal: "repair",
        deliverable: "report",
        venue: null,
        language: "English",
        format: "Markdown",
        context_profile_id: "compact-v1",
        initial_stage_id: "S6",
      });
      const entered = await mutateRun(root, created.run_id, created.history.revision, {
        kind: "stage.entered", actor: "migration", data: { stage_id: "S6", capability_ids: [], route: { kind: "initial" } },
      });
      const receiptRef = { path: "evidence/validator-receipts/S6-G6-fail.json", sha256: "a".repeat(64) };
      const receipt: ReceiptAuthorityView = {
        ref: receiptRef,
        schema: "paperflow.gate-receipt/v1",
        run_id: created.run_id,
        stage_id: "S6",
        round: 1,
        gate_id: "G6",
        pack: pack.pinned,
        result: "fail",
        failed_check_ids: ["g6.venue-ai-policy"],
        repair_stage_id: "S5",
        inputs: [],
        claim_provenance_current: true,
      };
      const blocked = await mutateRun(root, created.run_id, entered.history.revision, {
        kind: "stage.blocked", actor: "runtime", data: { blocker_code: "GATE_FAILED", receipt: receiptRef },
      }, { authority: evaluatorMutationAuthority(pack, {
        receipts: [receipt],
        declaredInputIdentities: { G6: [] },
      }) });
      const repaired = await mutateRun(root, created.run_id, blocked.history.revision, {
        kind: "stage.entered",
        actor: "user",
        data: { stage_id: "S5", capability_ids: [], route: { kind: "repair", blocked_event_id: blocked.event.event_id, receipt: receiptRef, failed_check_ids: ["g6.venue-ai-policy"] } },
      }, { authority: evaluatorMutationAuthority(pack, {
        receipts: [receipt],
        declaredInputIdentities: { G6: [] },
      }) });
      expect(repaired.history.current).toMatchObject({ stage_id: "S5", round: 1 });

      const before = await readFile((await loadRun(root, created.run_id)).journalFile);
      const skipped = await mutateRun(root, created.run_id, repaired.history.revision, {
        kind: "stage.skipped", actor: "user", data: { reason: "not applicable" },
      });
      expect(skipped.history.current).toBeUndefined();
      expect((await readFile((await loadRun(root, created.run_id)).journalFile)).length).toBeGreaterThan(before.length);
    });
  });

  it("derives the frozen provider rebound grant only after the event commits", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const binding = pack.runTopology.capabilities.find((item) => item.providerIds.length >= 2);
      const capability = binding?.id;
      expect(binding).toBeTruthy();
      const stageId = binding?.stageId === "cross" ? "S0" : binding?.stageId as `S${number}`;
      const created = await createRun(root, pack, {
        goal: "rebound", deliverable: "report", venue: null, language: null, format: null,
        context_profile_id: "compact-v1", initial_stage_id: stageId,
      });
      const entered = await mutateRun(root, created.run_id, created.history.revision, {
        kind: "stage.entered", actor: "user", data: { stage_id: stageId, capability_ids: [capability as string], route: { kind: "initial" } },
      });
      const started = { path: "evidence/receipts/work-started.json", sha256: "b".repeat(64) };
      const reboundCommand = {
        kind: "provider.rebound", actor: "user", data: {
          capability_id: capability as string,
          started_work_receipt: started,
          old_provider_id: binding?.providerIds[0] as string,
          new_provider_id: binding?.providerIds[1] as string,
          candidate_resolution_fingerprint: `sha256:${"c".repeat(64)}`,
          authorized_by: "user",
          reason: "execution provider failed",
        },
      } as const;
      const journal = (await loadRun(root, created.run_id)).journalFile;
      const before = await readFile(journal);
      await expect(mutateRun(root, created.run_id, entered.history.revision, reboundCommand)).rejects.toMatchObject({ code: "WORK_START_INVALID" });
      expect(await readFile(journal)).toEqual(before);
      const result = await mutateRun(root, created.run_id, entered.history.revision, reboundCommand, { authority: { workStarted: {
        schema: "paperflow.work-started-view/v1", run_id: created.run_id, stage_id: stageId, round: 1,
        capability_id: capability as string, receipt: started,
        execution: { kind: "provider", provider_id: binding?.providerIds[0] as string, provider_fingerprint: "d".repeat(64) },
      } } });
      expect(result.reboundGrant).toMatchObject({
        schema: "paperflow.provider-rebound-grant/v1",
        capability_id: capability,
        rebound_revision: result.history.revision,
      });
      const reboundBack = await mutateRun(root, created.run_id, result.history.revision, {
        kind: "provider.rebound", actor: "user", data: {
          capability_id: capability as string,
          started_work_receipt: started,
          old_provider_id: binding?.providerIds[1] as string,
          new_provider_id: binding?.providerIds[0] as string,
          candidate_resolution_fingerprint: `sha256:${"e".repeat(64)}`,
          authorized_by: "user",
          reason: "second execution provider failed",
        },
      }, { authority: { workStarted: {
        schema: "paperflow.work-started-view/v1", run_id: created.run_id, stage_id: stageId, round: 1,
        capability_id: capability as string, receipt: started,
        execution: { kind: "provider", provider_id: binding?.providerIds[0] as string, provider_fingerprint: "d".repeat(64) },
      } } });
      expect(reboundBack.reboundGrant).toMatchObject({
        old_provider_id: binding?.providerIds[1],
        new_provider_id: binding?.providerIds[0],
      });
      expect(() => decodeWorkStartedView({
        schema: "paperflow.work-started-view/v1",
        run_id: created.run_id,
        stage_id: stageId,
        round: 1,
        capability_id: capability,
        receipt: started,
        execution: {
          kind: "provider",
          provider_id: binding?.providerIds[0],
          provider_fingerprint: "d".repeat(64),
          locator: "C:/forbidden/provider.exe",
        },
      })).toThrowError(/malformed/u);
    });
  });

  it("replays from retained closure after the installed same-id/version pack bytes change", async () => {
    await withWorkspace(async (root) => {
      const installed = await mkdtemp(path.join(tmpdir(), "paperflow-pack-upgrade-"));
      try {
        await cp(PACK_ROOT, installed, { recursive: true });
        const original = await loadExactWorkflowPack(installed);
        const created = await createRun(root, original, {
          goal: "pinned", deliverable: "report", venue: null, language: null, format: null,
          context_profile_id: "compact-v1", initial_stage_id: "S0",
        });
        const descriptor = path.join(installed, "workflow-pack.yaml");
        await writeFile(descriptor, `${await readFile(descriptor, "utf8")}\n# upgraded bytes\n`, "utf8");
        const upgraded = await loadExactWorkflowPack(installed);
        expect(upgraded.pinned.closure_fingerprint).not.toBe(original.pinned.closure_fingerprint);
        const replay = await loadRun(root, created.run_id);
        expect(replay.pack.pinned).toEqual(original.pinned);
        await expect(createExactPackRepository(root).loadExact(upgraded.pinned)).rejects.toMatchObject({ code: "PACK_UNAVAILABLE" });
      } finally {
        await rm(installed, { recursive: true, force: true });
      }
    });
  });

  it("accepts every exact declared re-entry route and preserves reducer prefix invariants", async () => {
    const pack = await loadExactWorkflowPack(PACK_ROOT);
    expect(pack.runTopology.reentryRoutes).toEqual([
      { id: "rewrite-needs-figure", from: "S5", to: "S4" },
      { id: "review-needs-experiment", from: "S7", to: "S3" },
      { id: "review-needs-rewrite", from: "S7", to: "S5" },
    ]);
    for (const route of pack.runTopology.reentryRoutes) {
      const runId = `run-${randomUUID()}`;
      const events: RunEventV1[] = [planRunCreation(pack, {
        run_id: runId,
        actor: "user",
        goal: route.id,
        deliverable: "route fixture",
        venue: null,
        language: null,
        format: null,
        context_profile_id: "compact-v1",
        initial_stage_id: route.from,
      }, runId, identity())];
      for (const command of [
        { kind: "stage.entered" as const, actor: "user" as const, data: { stage_id: route.from, capability_ids: [] as string[], route: { kind: "initial" as const } } },
        { kind: "stage.skipped" as const, actor: "user" as const, data: { reason: "route fixture terminal" } },
        { kind: "stage.entered" as const, actor: "user" as const, data: { stage_id: route.to, capability_ids: [] as string[], route: { kind: "declared-reentry" as const, route_id: route.id } } },
      ]) {
        const planned = await planRunMutation(events, pack, command, identity());
        events.push(planned.event);
      }
      const full = reduceRun(events, pack);
      expect(full.current, route.id).toMatchObject({ stage_id: route.to, round: 1 });
      for (let length = 1; length <= events.length; length += 1) {
        const prefix = reduceRun(events.slice(0, length), pack);
        expect(prefix.revision, `${route.id} prefix ${length}`).toEqual({
          seq: length,
          event_id: events[length - 1]?.event_id,
        });
        const active = [...prefix.rounds.values()].flat().filter((round) => round.status === "active");
        expect(active.length, `${route.id} prefix ${length}`).toBeLessThanOrEqual(1);
      }
    }
  });

  it("accepts every required and conditional invalidation target only with current injected authority", async () => {
    const pack = await loadExactWorkflowPack(PACK_ROOT);
    for (const rule of pack.runTopology.invalidationRules) {
      const targets = [
        ...rule.requiredReentry.map((stageId) => ({ stageId, predicateId: undefined })),
        ...rule.conditionalReentry.map((entry) => ({ stageId: entry.stageId, predicateId: entry.predicateId })),
      ];
      for (const target of targets) {
        const runId = `run-${randomUUID()}`;
        const events: RunEventV1[] = [planRunCreation(pack, {
          run_id: runId,
          actor: "user",
          goal: `${rule.id}:${target.stageId}`,
          deliverable: "invalidation fixture",
          venue: null,
          language: null,
          format: null,
          context_profile_id: "compact-v1",
          initial_stage_id: "S0",
        }, runId, identity())];
        for (const command of [
          { kind: "stage.entered" as const, actor: "user" as const, data: { stage_id: "S0" as const, capability_ids: [] as string[], route: { kind: "initial" as const } } },
          { kind: "stage.skipped" as const, actor: "user" as const, data: { reason: "invalidation fixture terminal" } },
        ]) {
          events.push((await planRunMutation(events, pack, command, identity())).event);
        }
        const evidence = { path: `evidence/invalidation/${rule.id}.json`, sha256: "f".repeat(64) };
        const authority = evaluatorMutationAuthority(pack, {
          invalidationEvidence: [{ ref: evidence, rule_id: rule.id, artifact_roles: rule.artifactRoles }],
          ...(target.predicateId ? { predicates: { [target.predicateId]: true } } : {}),
        });
        const planned = await planRunMutation(events, pack, {
          kind: "stage.entered",
          actor: "user",
          data: {
            stage_id: target.stageId,
            capability_ids: [],
            route: { kind: "invalidation", rule_id: rule.id, evidence },
          },
        }, identity(), { authority });
        expect(planned.history.current, `${rule.id}:${target.stageId}`).toMatchObject({
          stage_id: target.stageId,
          round: 1,
        });
      }
    }
  });
});
import { randomUUID } from "node:crypto";
