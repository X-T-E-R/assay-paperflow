import { describe, expect, it } from "vitest";

import {
  addClaim,
  applyClaimVerificationBatch,
  claimSemanticFingerprint,
  claimsLedgerFingerprint,
  loadClaims,
  updateClaim,
  verifyClaim,
  type ClaimWritebackAuthorization,
} from "../src/claims.js";
import { withWorkspace } from "./helpers.js";

const HASH = `sha256:${"b".repeat(64)}`;

function authorization(auditId = "audit-1"): ClaimWritebackAuthorization {
  return {
    schema: "paperflow.claim-writeback-authorization/v1",
    gate_id: "G6",
    result: "pass",
    bundle_current: true,
    audit_id: auditId,
    validator: { id: "integrity.audit/v1", version: "1.0.0", fingerprint: HASH },
    report: { path: "evidence/audit/integrity-report.json", sha256: HASH },
  };
}

describe("claims ledger G6 writeback", () => {
  it("applies a locked atomic CAS batch and recovers idempotently after notes-only drift", async () => {
    await withWorkspace(async (root) => {
      const first = await addClaim(root, { claim: "Accuracy is 90%.", artifacts: ["data/result.json"], meta: { claim_id: "C1" } });
      const second = await addClaim(root, { claim: "Recall is unresolved.", artifacts: ["data/result.json"], meta: { claim_id: "C2" } });
      const expected = await claimsLedgerFingerprint(root);
      const outcomes = [
        { ledger_id: first.id, claim_id: "C1", outcome: "exact_match", claim_fingerprint: claimSemanticFingerprint(first), evidence_fingerprint: HASH },
        { ledger_id: second.id, claim_id: "C2", outcome: "config_mismatch", claim_fingerprint: claimSemanticFingerprint(second), evidence_fingerprint: HASH },
      ];
      const applied = await applyClaimVerificationBatch(root, {
        expected_ledger_sha256: expected,
        authorization: authorization(),
        outcomes,
        now: new Date("2026-07-13T01:00:00.000Z"),
      });
      expect(applied.idempotent).toBe(false);
      const claims = await loadClaims(root);
      expect(claims.map((claim) => claim.status)).toEqual(["verified", "unverified"]);
      expect(claims[0]?.verification).toMatchObject({ audit_id: "audit-1", outcome: "exact_match" });

      await updateClaim(root, first.id, { note: "reader-only note" });
      const recovered = await applyClaimVerificationBatch(root, {
        expected_ledger_sha256: expected,
        authorization: authorization(),
        outcomes,
      });
      expect(recovered.idempotent).toBe(true);
      expect((await loadClaims(root))[0]?.notes).toContain("reader-only note");
    });
  });

  it("fails the whole batch on semantic/CAS conflict and manual verify never retains G6 provenance", async () => {
    await withWorkspace(async (root) => {
      const claim = await addClaim(root, { claim: "A result.", artifacts: ["data/result.json"], meta: { claim_id: "C1" } });
      const expected = await claimsLedgerFingerprint(root);
      await expect(applyClaimVerificationBatch(root, {
        expected_ledger_sha256: expected,
        authorization: authorization(),
        outcomes: [{ ledger_id: claim.id, claim_id: "C1", outcome: "exact_match", claim_fingerprint: HASH, evidence_fingerprint: HASH }],
      })).rejects.toMatchObject({ code: "CLAIM_WRITEBACK_CONFLICT" });
      expect((await loadClaims(root))[0]?.status).toBe("unverified");

      const current = (await loadClaims(root))[0]!;
      await applyClaimVerificationBatch(root, {
        expected_ledger_sha256: await claimsLedgerFingerprint(root),
        authorization: authorization(),
        outcomes: [{ ledger_id: current.id, claim_id: "C1", outcome: "exact_match", claim_fingerprint: claimSemanticFingerprint(current), evidence_fingerprint: HASH }],
      });
      await verifyClaim(root, current.id, { status: "verified" });
      expect((await loadClaims(root))[0]?.verification).toBeUndefined();
    });
  });
});
