import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  addClaim,
  applyClaimVerificationBatch,
  claimSemanticFingerprint,
  updateClaim,
  verifyClaim,
} from "../src/claims.js";
import { sha256 } from "../src/util.js";
import { buildArtifactBundle, selectGateContract } from "../src/runtime/evidence.js";
import { loadExactWorkflowPack } from "../src/runtime/pack.js";
import { createEvidenceRunAuthorityAdapter, ingestValidatorResult } from "../src/runtime/receipts.js";
import { createRun } from "../src/runtime/run-state.js";
import { withWorkspace } from "./helpers.js";
import { testEnvironment } from "./test-environment.js";

const PACK_ROOT = testEnvironment.workflowPackRoot();
const HASH = `sha256:${"c".repeat(64)}`;
const POLICY = { autonomy: "standard", evidence: "publication", observability: "compact" } as const;

describe("G6 receipt-last claim provenance", () => {
  it("binds atomic writeback to a receipt and rejects later manual verification as current G6 provenance", async () => {
    await withWorkspace(async (root) => {
      const config = path.join(root, "paperflow.yaml");
      await writeFile(config, `${await readFile(config, "utf8")}  audit: evidence/audit\n`, "utf8");
      await mkdir(path.join(root, "manuscript"), { recursive: true });
      await mkdir(path.join(root, "sources"), { recursive: true });
      await mkdir(path.join(root, "evidence", "audit"), { recursive: true });
      await mkdir(path.join(root, "data"), { recursive: true });
      await writeFile(path.join(root, "manuscript", "paper.md"), "Accuracy is 90%.\n", "utf8");
      await writeFile(path.join(root, "sources", "references.bib"), "", "utf8");
      const reportBytes = Buffer.from('{"verdict":"PASS"}\n', "utf8");
      await writeFile(path.join(root, "evidence", "audit", "integrity-report.json"), reportBytes);
      await writeFile(path.join(root, "data", "result.json"), '{"accuracy":0.9}\n', "utf8");
      const claim = await addClaim(root, {
        claim: "Accuracy is 90%.", artifacts: ["data/result.json"], meta: {
          claim_id: "C1",
          locator: { schema: "locator-v1", direct: [{ id: "accuracy", artifact_index: 0, selector: { kind: "json-pointer", pointer: "/accuracy" } }] },
        },
      });
      const pack = await loadExactWorkflowPack(PACK_ROOT);
      const created = await createRun(root, pack, {
        goal: "G6 provenance", deliverable: "paper", venue: null, language: null, format: null,
        context_profile_id: "compact-v1", initial_stage_id: "S6",
      });
      const predicates = { "project.has-own-results": true };
      const reportPath = "evidence/audit/integrity-report.json";
      const bundle = await buildArtifactBundle({ root, pack, gateId: "G6", predicates, reportDeclaredPaths: [reportPath] });
      const validator = { id: "integrity.audit/v1", version: "1.0.0", fingerprint: HASH };
      const provider = { id: "integrity-audit", fingerprint: HASH, degraded: false };
      const outcome = {
        ledger_id: claim.id, claim_id: "C1", outcome: "exact_match",
        claim_fingerprint: claimSemanticFingerprint(claim), evidence_fingerprint: HASH,
      };
      const ledger = bundle.members.find((member) => member.authority_ref === "claims_ledger")!;
      const writeback = await applyClaimVerificationBatch(root, {
        expected_ledger_sha256: ledger.sha256,
        authorization: {
          schema: "paperflow.claim-writeback-authorization/v1", gate_id: "G6", result: "pass", bundle_current: true,
          audit_id: "audit-g6-1", validator, report: { path: reportPath, sha256: sha256(reportBytes) },
        },
        outcomes: [outcome],
      });
      const gate = selectGateContract(pack, "G6", predicates);
      const result = {
        schema: "ai4s.gate-result/v1" as const,
        validator, provider, bundle_digest: bundle.digest,
        consumed_inputs: bundle.members.map((member) => ({ identity: member.identity, sha256: member.sha256 })),
        checks: gate.checks.map((check) => ({ id: check.id, applicability: "applicable" as const, result: "pass" as const, reason_codes: [], evidence: [] })),
        aggregate: "pass" as const, action: { kind: "complete" as const },
        report: { path: reportPath, sha256: sha256(reportBytes) }, audit_id: "audit-g6-1", claim_outcomes: [outcome],
      };
      const degradedProvider = { ...provider, degraded: true };
      await expect(ingestValidatorResult({
        root, pack, run: { id: created.run_id, stage_id: "S6", round: 1, attempt: 99 }, gate,
        policy: POLICY,
        inputSpec: { predicates, stage_outputs: {}, report_declared_paths: [reportPath], upstream_receipts: [] },
        bundle, expectedValidator: validator, expectedProvider: degradedProvider,
        result: { ...result, provider: degradedProvider, aggregate: "pass-degraded" },
      })).rejects.toMatchObject({ code: "VALIDATOR_RESULT_INVALID" });
      await ingestValidatorResult({
        root, pack, run: { id: created.run_id, stage_id: "S6", round: 1, attempt: 1 }, gate,
        policy: POLICY,
        inputSpec: { predicates, stage_outputs: {}, report_declared_paths: [reportPath], upstream_receipts: [] },
        bundle, expectedValidator: validator, expectedProvider: provider, result, claimWriteback: writeback,
      });
      const adapter = createEvidenceRunAuthorityAdapter();
      const current = await adapter.loadRunAuthority({ root, run_id: created.run_id, revision: created.history.revision, purpose: "status" });
      expect(current.receipts?.[0]?.claim_provenance_current).toBe(true);

      await updateClaim(root, claim.id, { note: "note-only audit annotation" });
      const noteOnly = await adapter.loadRunAuthority({ root, run_id: created.run_id, revision: created.history.revision, purpose: "status" });
      expect(noteOnly.receipts?.[0]?.claim_provenance_current).toBe(true);

      await verifyClaim(root, claim.id, { status: "verified" });
      const manual = await adapter.loadRunAuthority({ root, run_id: created.run_id, revision: created.history.revision, purpose: "status" });
      expect(manual.receipts?.[0]?.claim_provenance_current).toBe(false);
    });
  });
});
