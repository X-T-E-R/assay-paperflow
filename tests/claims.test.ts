import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  addClaim,
  importClaims,
  linkClaim,
  loadClaims,
  traceClaims,
  updateClaim,
  verifyClaim,
} from "../src/claims.js";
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
    expect(status.runtime.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "WORKSPACE_RUNTIME_UNSUPPORTED",
        message: expect.stringContaining("paperflow init"),
      }),
    ]));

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

  it("updates statement and extension fields without losing ledger links", async () => {
    const root = await workspace();
    const claim = await addClaim(root, {
      claim: "X beats baseline",
      artifacts: ["results/metrics.csv"],
      meta: { claim_id: "C1", verdict: "yes", confidence: "medium" },
    });

    const updated = await updateClaim(root, claim.id, {
      claim: "X beats baseline on dataset D",
      note: "narrowed after re-analysis",
      meta: { verdict: "partial", confidence: "low", integrity: "warn" },
    });

    expect(updated.claim).toBe("X beats baseline on dataset D");
    expect(updated.claim_id).toBe("C1");
    expect(updated.verdict).toBe("partial");
    expect(updated.confidence).toBe("low");
    expect(updated.integrity).toBe("warn");
    expect(updated.artifacts).toEqual(["results/metrics.csv"]);
    expect(updated.notes).toContain("narrowed after re-analysis");
  });

  it("rejects reserved update meta, empty updates, and duplicate statements", async () => {
    const root = await workspace();
    const first = await addClaim(root, { claim: "First claim" });
    await addClaim(root, { claim: "Second claim" });

    await expect(updateClaim(root, first.id, {})).rejects.toThrow(/requires --text/);
    await expect(updateClaim(root, first.id, { meta: { status: "verified" } })).rejects.toThrow(
      /reserved by the ledger/,
    );
    await expect(updateClaim(root, first.id, { claim: "Second claim" })).rejects.toThrow(
      /duplicates CLM-0002/,
    );
  });

  it("resets stale verification to unverified", async () => {
    const root = await workspace();
    const claim = await addClaim(root, {
      claim: "Linked claim",
      artifacts: ["results/metrics.csv"],
    });
    await verifyClaim(root, claim.id, { status: "verified", note: "S6 pass" });
    const reset = await verifyClaim(root, claim.id, {
      status: "unverified",
      note: "S3 evidence changed; re-audit required",
    });
    expect(reset.status).toBe("unverified");
    expect(reset.notes).toContain("S3 evidence changed; re-audit required");
  });

  it("automatically invalidates verification after semantic or evidence changes", async () => {
    const root = await workspace();
    const claim = await addClaim(root, {
      claim: "Stable statement",
      artifacts: ["results/metrics.csv"],
      meta: { confidence: "high" },
    });
    await verifyClaim(root, claim.id, { status: "verified" });

    const noteOnly = await updateClaim(root, claim.id, { note: "audit trail only" });
    expect(noteOnly.status).toBe("verified");
    const sameMeta = await updateClaim(root, claim.id, { meta: { confidence: "high" } });
    expect(sameMeta.status).toBe("verified");

    const changedMeta = await updateClaim(root, claim.id, { meta: { confidence: "medium" } });
    expect(changedMeta.status).toBe("unverified");
    await verifyClaim(root, claim.id, { status: "verified" });

    const repeatedLink = await linkClaim(root, claim.id, { artifacts: ["results/metrics.csv"] });
    expect(repeatedLink.status).toBe("verified");
    const changedLink = await linkClaim(root, claim.id, { artifacts: ["results/new.csv"] });
    expect(changedLink.status).toBe("unverified");
  });

  it("rejects meta keys that collide with ledger fields", async () => {
    const root = await workspace();
    await expect(
      addClaim(root, { claim: "Sneaky", meta: { id: "CLM-9999" } }),
    ).rejects.toThrow(/reserved by the ledger/);
  });

  it("rejects non-current locator values before publishing claim mutations", async () => {
    const root = await workspace();
    await expect(addClaim(root, {
      claim: "Old locator",
      meta: { locator: { schema: "locator-v0", row: 12 } },
    })).rejects.toThrow(/current locator requires locator-v1/);
    expect(await loadClaims(root)).toEqual([]);

    const current = await addClaim(root, {
      claim: "Current locator",
      meta: { locator: { schema: "locator-v1", direct: [{ id: "value" }], derived: [] } },
    });
    await expect(updateClaim(root, current.id, {
      meta: { locator: { schema: "locator-v0", row: 13 } },
    })).rejects.toThrow(/current locator requires locator-v1/);
    expect((await loadClaims(root))[0]?.locator).toMatchObject({ schema: "locator-v1" });
  });

  it("projects status read-only for an incomplete non-current workspace", async () => {
    const root = await workspace();
    await writeFile(path.join(root, "paperflow.yaml"), "project: NonCurrent\nroles: {}\n", "utf8");
    const before = await readFile(path.join(root, "paperflow.yaml"));

    const status = await collectStatus(root);

    expect(status.claims).toEqual({ total: 0, unverified: 0, verified: 0, rejected: 0 });
    expect(status.runtime.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "CLAIMS_UNAVAILABLE" }),
      expect.objectContaining({ code: "WORKSPACE_RUNTIME_UNSUPPORTED", message: expect.stringContaining("paperflow init") }),
    ]));
    expect(await readFile(path.join(root, "paperflow.yaml"))).toEqual(before);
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
        locator: { schema: "locator-v1", direct: [{ id: "direct-1" }], derived: [] },
      }),
      JSON.stringify({ claim: "Already here" }),
      JSON.stringify({
        claim: "Second new claim",
        status: "verified",
        sources: ["sources/a.pdf"],
        verification: { validator: "external", outcome: "pass" },
        locator: { schema: "locator-v0", row: 12 },
      }),
    ].join("\n");

    const result = await importClaims(root, jsonl);
    expect(result.added.map((record) => record.id)).toEqual(["CLM-0002", "CLM-0003"]);
    expect(result.added[0]?.imported_id).toBe("C1");
    expect(result.added[0]?.verdict).toBe("yes");
    expect(result.added[0]?.artifacts).toEqual(["results/metrics.csv"]);
    expect(result.added[0]?.locator).toMatchObject({ schema: "locator-v1" });
    expect(result.added[1]).toMatchObject({
      status: "unverified",
      imported_status: "verified",
      imported_verification: { validator: "external", outcome: "pass" },
      imported_locator: { schema: "locator-v0", row: 12 },
    });
    expect(result.added[1]).not.toHaveProperty("verification");
    expect(result.added[1]).not.toHaveProperty("locator");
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
    await expect(importClaims(root, JSON.stringify({
      claim: "Invalid current locator",
      locator: {
        schema: "locator-v1",
        direct: [{ id: "duplicate" }],
        derived: [{ id: "duplicate" }],
      },
    }))).rejects.toThrow(/duplicate locator ids/);
    expect(await loadClaims(root)).toEqual([]);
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

  it("updates and resets a claim through the CLI", async () => {
    const root = await workspace();
    await addClaim(root, {
      claim: "Original statement",
      artifacts: ["results/metrics.csv"],
      meta: { claim_id: "C1", verdict: "yes" },
    });

    expect(
      await main([
        "node",
        "paperflow",
        "claim",
        "update",
        "CLM-0001",
        "--text",
        "Narrowed statement",
        "--meta",
        "verdict=partial",
        "confidence=medium",
        "--root",
        root,
      ]),
    ).toBe(0);
    expect(
      await main([
        "node",
        "paperflow",
        "claim",
        "verify",
        "CLM-0001",
        "--status",
        "unverified",
        "--root",
        root,
      ]),
    ).toBe(0);

    const [stored] = await loadClaims(root);
    expect(stored?.claim).toBe("Narrowed statement");
    expect(stored?.verdict).toBe("partial");
    expect(stored?.confidence).toBe("medium");
    expect(stored?.status).toBe("unverified");
  });
});
