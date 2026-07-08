import { rm } from "node:fs/promises";

import { afterEach, describe, expect, it } from "vitest";

import { addClaim, linkClaim, loadClaims, traceClaims, verifyClaim } from "../src/claims.js";
import { PaperflowError } from "../src/errors.js";
import { collectStatus } from "../src/status.js";
import { createWorkspace } from "./helpers.js";

const roots: string[] = [];

async function workspace(): Promise<string> {
  const root = await createWorkspace();
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("claims ledger", () => {
  it("adds claims with sequential ids and persists them", async () => {
    const root = await workspace();

    const first = await addClaim(root, { claim: "Method X beats baseline" });
    const second = await addClaim(root, {
      claim: "Dataset covers 2020-2024",
      sources: ["sources/smith2026/paper.pdf"],
    });

    expect(first.id).toBe("CLM-0001");
    expect(second.id).toBe("CLM-0002");
    expect(second.sources).toEqual(["sources/smith2026/paper.pdf"]);

    const claims = await loadClaims(root);
    expect(claims).toHaveLength(2);
    expect(claims[0]?.status).toBe("unverified");
  });

  it("links and traces claims by source or artifact fragment", async () => {
    const root = await workspace();
    const claim = await addClaim(root, { claim: "Figure 2 shows the effect" });
    await linkClaim(root, claim.id, {
      sources: ["sources/lee2025"],
      artifacts: ["figures\\fig2.png"],
    });

    const bySource = await traceClaims(root, "lee2025");
    const byArtifact = await traceClaims(root, "figures/fig2.png");
    const byId = await traceClaims(root, "clm-0001");

    expect(bySource.map((record) => record.id)).toEqual([claim.id]);
    expect(byArtifact.map((record) => record.id)).toEqual([claim.id]);
    expect(byId.map((record) => record.id)).toEqual([claim.id]);
    expect(byArtifact[0]?.artifacts).toEqual(["figures/fig2.png"]);
  });

  it("refuses to verify a claim without any links", async () => {
    const root = await workspace();
    const claim = await addClaim(root, { claim: "Unlinked claim" });

    await expect(verifyClaim(root, claim.id)).rejects.toThrow(PaperflowError);
    await expect(verifyClaim(root, claim.id)).rejects.toThrow(/link at least one source/);
  });

  it("verifies linked claims and reflects counts in status", async () => {
    const root = await workspace();
    const claim = await addClaim(root, {
      claim: "Linked claim",
      artifacts: ["figures/fig1.png"],
    });
    await verifyClaim(root, claim.id, { note: "checked against raw data" });
    await addClaim(root, { claim: "Still open" });

    const status = await collectStatus(root);
    expect(status.claims).toEqual({ total: 2, unverified: 1, verified: 1, rejected: 0 });

    const claims = await loadClaims(root);
    expect(claims[0]?.notes).toContain("checked against raw data");
  });

  it("allows rejecting a claim without links", async () => {
    const root = await workspace();
    const claim = await addClaim(root, { claim: "Bogus claim" });
    const rejected = await verifyClaim(root, claim.id, { status: "rejected", note: "no evidence" });
    expect(rejected.status).toBe("rejected");
  });
});
