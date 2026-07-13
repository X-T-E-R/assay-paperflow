import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { evaluateRunState, evaluatorMutationAuthority, type ReceiptAuthorityView } from "../src/runtime/run-evaluator.js";
import { loadExactWorkflowPack } from "../src/runtime/pack.js";
import { createRun, loadRun, mutateRun } from "../src/runtime/run-state.js";
import { withWorkspace } from "./helpers.js";
import { testEnvironment } from "./test-environment.js";

const PACK_ROOT = testEnvironment.workflowPackRoot();

describe("current authority evaluator", () => {
  it("derives stale from exact SHA-256 inputs and keeps rejected completion byte-identical", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const created = await createRun(root, pack, {
        goal: "freshness", deliverable: "report", venue: null, language: null, format: null,
        context_profile_id: "compact-v1", initial_stage_id: "S0",
      });
      const entered = await mutateRun(root, created.run_id, created.history.revision, {
        kind: "stage.entered", actor: "user", data: { stage_id: "S0", capability_ids: [], route: { kind: "initial" } },
      });
      const ref = { path: "evidence/validator-receipts/S0-G0.json", sha256: "a".repeat(64) };
      const receipt: ReceiptAuthorityView = {
        ref, schema: "paperflow.gate-receipt/v1", run_id: created.run_id, stage_id: "S0", round: 1,
        gate_id: "G0", pack: pack.pinned, result: "pass", failed_check_ids: [],
        inputs: [{ identity: "role:idea_brief", sha256: "b".repeat(64) }],
      };
      const journal = (await loadRun(root, created.run_id)).journalFile;
      const before = await readFile(journal);
      await expect(mutateRun(root, created.run_id, entered.history.revision, {
        kind: "stage.completed", actor: "runtime", data: { receipt: ref },
      }, { authority: evaluatorMutationAuthority(pack, { receipts: [receipt], currentFingerprints: { "role:idea_brief": "c".repeat(64) } }) })).rejects.toMatchObject({ code: "EVIDENCE_STALE" });
      expect(await readFile(journal)).toEqual(before);
      const completed = await mutateRun(root, created.run_id, entered.history.revision, {
        kind: "stage.completed", actor: "runtime", data: { receipt: ref },
      }, { authority: evaluatorMutationAuthority(pack, { receipts: [receipt], currentFingerprints: { "role:idea_brief": "b".repeat(64) } }) });
      const stale = evaluateRunState(completed.history, pack, { receipts: [receipt], currentFingerprints: { "role:idea_brief": "c".repeat(64) } });
      expect(stale.gates.find((gate) => gate.gate_id === "G0")?.status).toBe("stale");
    });
  });

  it("requires current exact PASS G6 with its complete upstream dependency closure before S8 entry", async () => {
    await withWorkspace(async (root) => {
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const created = await createRun(root, pack, {
        goal: "package", deliverable: "report", venue: null, language: null, format: null,
        context_profile_id: "compact-v1", initial_stage_id: "S6",
      });
      const ref = { path: "evidence/validator-receipts/S6-G6.json", sha256: "d".repeat(64) };
      const receipt: ReceiptAuthorityView = {
        ref, schema: "paperflow.gate-receipt/v1", run_id: created.run_id, stage_id: "S6", round: 1,
        gate_id: "G6", pack: pack.pinned, result: "pass", failed_check_ids: [], inputs: [], claim_provenance_current: true,
      };
      const entered = await mutateRun(root, created.run_id, created.history.revision, {
        kind: "stage.entered", actor: "user", data: { stage_id: "S6", capability_ids: [], route: { kind: "initial" } },
      });
      const degradedReceipt: ReceiptAuthorityView = { ...receipt, result: "pass-degraded" };
      await expect(mutateRun(root, created.run_id, entered.history.revision, {
        kind: "stage.completed", actor: "runtime", data: { receipt: ref },
      }, { authority: evaluatorMutationAuthority(pack, {
        receipts: [degradedReceipt],
        declaredInputIdentities: { G6: [] },
      }) })).rejects.toMatchObject({ code: "EVIDENCE_STALE" });
      const completed = await mutateRun(root, created.run_id, entered.history.revision, {
        kind: "stage.completed", actor: "runtime", data: { receipt: ref },
      }, { authority: evaluatorMutationAuthority(pack, {
        receipts: [receipt],
        declaredInputIdentities: { G6: [] },
      }) });
      const review = await mutateRun(root, created.run_id, completed.history.revision, {
        kind: "stage.entered", actor: "user", data: { stage_id: "S7", capability_ids: [], route: { kind: "forward" } },
      });
      const skipped = await mutateRun(root, created.run_id, review.history.revision, {
        kind: "stage.skipped", actor: "user", data: { reason: "not applicable" },
      });
      const command = { kind: "stage.entered" as const, actor: "user" as const, data: { stage_id: "S8" as const, capability_ids: [] as const, route: { kind: "forward" as const } } };
      await expect(mutateRun(root, created.run_id, skipped.history.revision, command, { authority: evaluatorMutationAuthority(pack, {}) })).rejects.toMatchObject({ code: "EVIDENCE_STALE" });
      await expect(mutateRun(root, created.run_id, skipped.history.revision, command, {
        authority: evaluatorMutationAuthority(pack, { receipts: [receipt] }),
      })).rejects.toMatchObject({ code: "EVIDENCE_STALE" });
      await expect(mutateRun(root, created.run_id, skipped.history.revision, command, {
        authority: evaluatorMutationAuthority(pack, {
          receipts: [receipt],
          declaredInputIdentities: { G6: [] },
        }),
      })).rejects.toMatchObject({ code: "EVIDENCE_STALE" });

      const full = await createRun(root, pack, {
        goal: "full integrity closure", deliverable: "report", venue: null, language: null, format: null,
        context_profile_id: "compact-v1", initial_stage_id: "S0",
      });
      let history = full.history;
      const receipts: ReceiptAuthorityView[] = [];
      const predicates = {
        always: true,
        "project.has-own-results": false,
        "project.has-figures": false,
        "project.packaging-requested": false,
      };
      for (let index = 0; index <= 6; index += 1) {
        const stageId = `S${index}` as `S${number}`;
        history = (await mutateRun(root, full.run_id, history.revision, {
          kind: "stage.entered", actor: "user", data: {
            stage_id: stageId,
            capability_ids: [],
            route: { kind: index === 0 ? "initial" : "forward" },
          },
        })).history;
        if (index >= 2 && index <= 4) {
          history = (await mutateRun(root, full.run_id, history.revision, {
            kind: "stage.skipped", actor: "user", data: { reason: "not applicable" },
          })).history;
          continue;
        }
        const gateId = `G${index}`;
        const gateRef = { path: `evidence/validator-receipts/${stageId}-${gateId}.json`, sha256: index.toString(16).repeat(64) };
        const gateReceipt: ReceiptAuthorityView = {
          ref: gateRef,
          schema: "paperflow.gate-receipt/v1",
          run_id: full.run_id,
          stage_id: stageId,
          round: 1,
          gate_id: gateId,
          pack: pack.pinned,
          result: "pass",
          failed_check_ids: [],
          inputs: [],
          ...(gateId === "G6" ? { claim_provenance_current: true } : {}),
        };
        receipts.push(gateReceipt);
        history = (await mutateRun(root, full.run_id, history.revision, {
          kind: "stage.completed", actor: "runtime", data: { receipt: gateRef },
        }, { authority: evaluatorMutationAuthority(pack, {
          receipts,
          predicates,
          declaredInputIdentities: { G6: [] },
        }) })).history;
      }
      history = (await mutateRun(root, full.run_id, history.revision, {
        kind: "stage.entered", actor: "user", data: {
          stage_id: "S7", capability_ids: [], route: { kind: "forward" },
        },
      })).history;
      history = (await mutateRun(root, full.run_id, history.revision, {
        kind: "stage.skipped", actor: "user", data: { reason: "not applicable" },
      })).history;
      await expect(mutateRun(root, full.run_id, history.revision, command, {
        authority: evaluatorMutationAuthority(pack, {
          receipts,
          predicates,
          declaredInputIdentities: { G6: [] },
        }),
      })).resolves.toMatchObject({ history: { current: { stage_id: "S8", round: 1 } } });
    });
  }, 10_000);
});
