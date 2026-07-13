import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PaperflowError } from "../src/errors.js";
import { loadExactWorkflowPack } from "../src/runtime/pack.js";
import { createEvidenceRunAuthorityAdapter, loadGateReceipts, runPackGate } from "../src/runtime/receipts.js";
import { evaluateRunState, evaluatorMutationAuthority } from "../src/runtime/run-evaluator.js";
import { createRun, mutateRun } from "../src/runtime/run-state.js";
import { invokeValidatorProcess } from "../src/runtime/validator.js";
import { withWorkspace } from "./helpers.js";
import { fixturePath, testEnvironment } from "./test-environment.js";

const PACK_ROOT = testEnvironment.workflowPackRoot();
const FIXTURE = fixturePath("fake-validator.mjs");
const HASH = `sha256:${"a".repeat(64)}`;
const POLICY = { autonomy: "standard", evidence: "publication", observability: "compact" } as const;

async function prepare(root: string): Promise<void> {
  const config = path.join(root, "paperflow.yaml");
  await writeFile(config, `${await readFile(config, "utf8")}  idea_brief: notes/idea.md\n`, "utf8");
  await writeFile(path.join(root, "notes", "idea.md"), "testable question and novelty record\n", "utf8").catch(async () => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.join(root, "notes"), { recursive: true });
    await writeFile(path.join(root, "notes", "idea.md"), "testable question and novelty record\n", "utf8");
  });
}

function processProvider(mode = "pass") {
  return {
    provider: { id: "fake-validator", fingerprint: HASH, degraded: false },
    validator: { id: "ai4s.gate.g0/v1", version: "1.0.0", fingerprint: HASH },
    invoke: (request: Parameters<typeof invokeValidatorProcess>[1]) => invokeValidatorProcess({ command: process.execPath, argv: [FIXTURE, mode], timeoutMs: 5_000 }, request),
  } as const;
}

describe("validator receipts and failure domains", () => {
  it("invokes a versioned fake validator and publishes one self-hashed immutable receipt", async () => {
    await withWorkspace(async (root) => {
      await prepare(root);
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const input = {
        root, pack, gateId: "G0", policy: POLICY,
        run: { id: "run-receipt-1", stage_id: "S0" as const, round: 1, attempt: 1 },
        providers: [processProvider()],
        now: new Date("2026-07-13T00:00:00.000Z"),
      };
      const first = await runPackGate(input);
      expect(first.receipt.result).toBe("pass");
      expect(first.receipt.receipt_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(first.receipt.bundle.members).toHaveLength(1);
      expect(await loadGateReceipts(root)).toHaveLength(1);
      await expect(runPackGate(input)).rejects.toMatchObject({ code: "RECEIPT_COLLISION" });
      expect(await loadGateReceipts(root)).toHaveLength(1);
    });
  });

  it("never invokes fallback after a completed gate failure", async () => {
    await withWorkspace(async (root) => {
      await prepare(root);
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const fallback = vi.fn(processProvider().invoke);
      const result = await runPackGate({
        root, pack, gateId: "G0", policy: POLICY,
        run: { id: "run-gate-fail", stage_id: "S0", round: 1, attempt: 1 },
        providers: [processProvider("fail"), { ...processProvider(), invoke: fallback }],
      });
      expect(result.receipt.result).toBe("fail");
      expect(result.receipt.repair_stage_id).toBe("S0");
      expect(result.provider_attempts).toBe(1);
      expect(fallback).not.toHaveBeenCalled();
    });
  });

  it("uses fallback only for provider transport failure and preserves a fallback gate failure", async () => {
    await withWorkspace(async (root) => {
      await prepare(root);
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const unavailable = vi.fn(async () => { throw new PaperflowError("PROVIDER_TRANSPORT_FAILED", "missing fixture provider"); });
      const fallback = vi.fn(processProvider("fail").invoke);
      const result = await runPackGate({
        root, pack, gateId: "G0", policy: POLICY,
        run: { id: "run-provider-fallback", stage_id: "S0", round: 1, attempt: 1 },
        providers: [{ ...processProvider(), invoke: unavailable }, { ...processProvider(), invoke: fallback }],
      });
      expect(unavailable).toHaveBeenCalledOnce();
      expect(fallback).toHaveBeenCalledOnce();
      expect(result.provider_attempts).toBe(2);
      expect(result.receipt.result).toBe("fail");
    });
  });

  it("treats a non-envelope JSON response as provider output failure eligible for fallback", async () => {
    await withWorkspace(async (root) => {
      await prepare(root);
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const malformed = vi.fn(async () => ({ message: "not the invocation contract" }));
      const fallback = vi.fn(processProvider("fail").invoke);
      const result = await runPackGate({
        root, pack, gateId: "G0", policy: POLICY,
        run: { id: "run-provider-output-fallback", stage_id: "S0", round: 1, attempt: 1 },
        providers: [{ ...processProvider(), invoke: malformed }, { ...processProvider(), invoke: fallback }],
      });
      expect(result.provider_attempts).toBe(2);
      expect(result.receipt.result).toBe("fail");
      expect(fallback).toHaveBeenCalledOnce();
    });
  });

  it("rejects forged consumed hashes without provider fallback", async () => {
    await withWorkspace(async (root) => {
      await prepare(root);
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const fallback = vi.fn(processProvider().invoke);
      await expect(runPackGate({
        root, pack, gateId: "G0", policy: POLICY,
        run: { id: "run-forged-result", stage_id: "S0", round: 1, attempt: 1 },
        providers: [processProvider("forged"), { ...processProvider(), invoke: fallback }],
      })).rejects.toMatchObject({ code: "VALIDATOR_RESULT_INVALID" });
      expect(fallback).not.toHaveBeenCalled();
      expect(await loadGateReceipts(root)).toHaveLength(0);
    });
  });

  it("refuses to finalize when validator input bytes mutate during execution", async () => {
    await withWorkspace(async (root) => {
      await prepare(root);
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const base = processProvider();
      await expect(runPackGate({
        root, pack, gateId: "G0", policy: POLICY,
        run: { id: "run-mutating-validator", stage_id: "S0", round: 1, attempt: 1 },
        providers: [{ ...base, invoke: async (request) => {
          const result = await base.invoke(request);
          await writeFile(path.join(root, "notes", "idea.md"), "mutated after validator read\n", "utf8");
          return result;
        } }],
      })).rejects.toMatchObject({ code: "VALIDATOR_FAILED" });
      expect(await loadGateReceipts(root)).toHaveLength(0);
    });
  });

  it("projects receipt-backed completion and detects out-of-band byte drift", async () => {
    await withWorkspace(async (root) => {
      await prepare(root);
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const created = await createRun(root, pack, {
        goal: "evidence projection", deliverable: "report", venue: null, language: null, format: null,
        context_profile_id: "compact-v1", initial_stage_id: "S0",
      });
      const entered = await mutateRun(root, created.run_id, created.history.revision, {
        kind: "stage.entered", actor: "user", data: { stage_id: "S0", capability_ids: [], route: { kind: "initial" } },
      });
      const gate = await runPackGate({
        root, pack, gateId: "G0", policy: POLICY,
        run: { id: created.run_id, stage_id: "S0", round: 1, attempt: 1 },
        providers: [processProvider()],
      });
      const runtimeConfig = (autonomy: "standard" | "high", evidence: "publication" | "exploratory", observability: "compact" | "full") => [
        "schema: 1",
        `pack: {id: ${pack.pinned.id}, version: ${pack.pinned.version}}`,
        `policy: {autonomy: ${autonomy}, evidence: ${evidence}, observability: ${observability}}`,
        "bindings: {}",
        "",
      ].join("\n");
      await writeFile(path.join(root, "ai4s.yaml"), runtimeConfig("standard", "publication", "compact"), "utf8");
      const adapter = createEvidenceRunAuthorityAdapter();
      const current = await adapter.loadRunAuthority({ root, run_id: created.run_id, revision: entered.history.revision, purpose: "mutation" });
      const completed = await mutateRun(root, created.run_id, entered.history.revision, {
        kind: "stage.completed", actor: "runtime", data: { receipt: gate.ref },
      }, { authority: evaluatorMutationAuthority(pack, current) });
      expect(evaluateRunState(completed.history, pack, current).gates.find((item) => item.gate_id === "G0")?.status).toBe("pass");

      await writeFile(path.join(root, "ai4s.yaml"), runtimeConfig("high", "publication", "full"), "utf8");
      const presentationOnly = await adapter.loadRunAuthority({ root, run_id: created.run_id, revision: completed.history.revision, purpose: "status" });
      expect(evaluateRunState(completed.history, pack, presentationOnly).gates.find((item) => item.gate_id === "G0")?.status).toBe("pass");
      await writeFile(path.join(root, "ai4s.yaml"), runtimeConfig("high", "exploratory", "full"), "utf8");
      const policyStale = await adapter.loadRunAuthority({ root, run_id: created.run_id, revision: completed.history.revision, purpose: "status" });
      expect(evaluateRunState(completed.history, pack, policyStale).gates.find((item) => item.gate_id === "G0")?.status).toBe("stale");
      await writeFile(path.join(root, "ai4s.yaml"), runtimeConfig("standard", "publication", "compact"), "utf8");

      await writeFile(path.join(root, "notes", "idea.md"), "changed outside Paperflow\n", "utf8");
      const staleAuthority = await adapter.loadRunAuthority({ root, run_id: created.run_id, revision: completed.history.revision, purpose: "status" });
      expect(evaluateRunState(completed.history, pack, staleAuthority).gates.find((item) => item.gate_id === "G0")?.status).toBe("stale");
      await rm(path.join(root, "notes", "idea.md"));
      const missingAuthority = await adapter.loadRunAuthority({ root, run_id: created.run_id, revision: completed.history.revision, purpose: "status" });
      expect(evaluateRunState(completed.history, pack, missingAuthority).gates.find((item) => item.gate_id === "G0")?.status).toBe("stale");
    });
  });
});
