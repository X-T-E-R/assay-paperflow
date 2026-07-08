import { rm } from "node:fs/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import { addClaim, importClaims, linkClaim, loadClaims, traceClaims, verifyClaim } from "../src/claims.js";
import { main } from "../src/cli.js";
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

  it("stores meta extension fields and preserves them across link/verify", async () => {
    const root = await workspace();
    const claim = await addClaim(root, {
      claim: "X beats baseline on dataset D",
      meta: { verdict: "partial", confidence: "medium", integrity: "pass" },
    });
    expect(claim.verdict).toBe("partial");

    await linkClaim(root, claim.id, { artifacts: ["figures/fig1.png"] });
    await verifyClaim(root, claim.id, { note: "checked" });

    const [stored] = await loadClaims(root);
    expect(stored?.verdict).toBe("partial");
    expect(stored?.confidence).toBe("medium");
    expect(stored?.integrity).toBe("pass");
    expect(stored?.status).toBe("verified");
  });

  it("rejects meta keys that collide with ledger fields", async () => {
    const root = await workspace();
    await expect(
      addClaim(root, { claim: "Sneaky", meta: { id: "CLM-9999" } }),
    ).rejects.toThrow(/reserved by the ledger/);
  });

  it("imports JSONL claims with ledger-assigned ids and skips duplicates", async () => {
    const root = await workspace();
    await addClaim(root, { claim: "Already here" });

    const jsonl = [
      JSON.stringify({
        claim: "New claim from schema",
        id: "C1",
        verdict: "yes",
        confidence: "high",
        artifacts: ["results/metrics.csv"],
      }),
      JSON.stringify({ claim: "Already here" }),
      JSON.stringify({ claim: "Second new claim", status: "verified", sources: ["sources/a.pdf"] }),
    ].join("\n");

    const result = await importClaims(root, jsonl);
    expect(result.added.map((record) => record.id)).toEqual(["CLM-0002", "CLM-0003"]);
    expect(result.added[0]?.imported_id).toBe("C1");
    expect(result.added[0]?.verdict).toBe("yes");
    expect(result.added[0]?.artifacts).toEqual(["results/metrics.csv"]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.duplicateOf).toBe("CLM-0001");

    const claims = await loadClaims(root);
    expect(claims).toHaveLength(3);
  });

  it("rejects malformed import lines", async () => {
    const root = await workspace();
    await expect(importClaims(root, "not json")).rejects.toThrow(/line 1 is not JSON/);
    await expect(importClaims(root, JSON.stringify({ note: "no claim" }))).rejects.toThrow(
      /missing 'claim'/,
    );
  });

  it("renders claim list --format table via the CLI", async () => {
    const root = await workspace();
    await addClaim(root, {
      claim: "Table view survives a fairly long claim statement without breaking",
      meta: { verdict: "yes", confidence: "high" },
      artifacts: ["results/metrics.csv"],
    });

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const code = await main(["node", "paperflow", "claim", "list", "--format", "table", "--root", root]);
      expect(code).toBe(0);
      const output = log.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(output).toMatch(/id\s+claim\s+status\s+verdict\s+confidence\s+evidence/);
      expect(output).toContain("CLM-0001");
      expect(output).toContain("yes");
      expect(output).toContain("high");
    } finally {
      log.mockRestore();
    }
  });
});
