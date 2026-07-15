import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { PaperflowError } from "../src/errors.js";
import { findWorkspaceRoot, loadConfig, resolveRole } from "../src/workspace.js";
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

describe("workspace discovery and roles", () => {
  it("finds the workspace root from a nested directory", async () => {
    const root = await workspace();
    const nested = path.join(root, "notes", "deep");
    await mkdir(nested, { recursive: true });

    expect(await findWorkspaceRoot(nested)).toBe(root);
  });

  it("loads config with project name and roles", async () => {
    const root = await workspace();
    const config = await loadConfig(root);

    expect(config.project).toBe("Test");
    expect(config.roles.bibliography).toBe("sources/references.bib");
  });

  it("resolves roles to absolute paths and rejects unknown roles", async () => {
    const root = await workspace();

    expect(await resolveRole(root, "manuscript")).toBe(path.resolve(root, "manuscript"));
    expect(await resolveRole(root, "claims_view")).toBe(path.resolve(root, "evidence", "claims.md"));
    expect(await resolveRole(root, "source_ledger")).toBe(
      path.resolve(root, "sources", "literature", "source-ledger.jsonl"),
    );
    expect(await resolveRole(root, "search_runs")).toBe(
      path.resolve(root, "sources", "search", "runs"),
    );
    expect(await resolveRole(root, "plan_snapshot")).toBe(
      path.resolve(root, "evidence", "experiment-plan.freeze.json"),
    );
    expect(await resolveRole(root, "narrative_arc")).toBe(
      path.resolve(root, "notes", "narrative-arc.md"),
    );
    await expect(resolveRole(root, "nonexistent")).rejects.toThrow(PaperflowError);
    await expect(resolveRole(root, "nonexistent")).rejects.toThrow(/Known roles/);
  });

  it("enforces normalized portable workspace-relative role paths without requiring targets to exist", async () => {
    const root = await workspace();
    const writeRole = async (value: string): Promise<void> => {
      await writeFile(path.join(root, "paperflow.yaml"), `project: Test\nroles:\n  candidate: ${value}\n`, "utf8");
    };
    await writeRole("future/deep/artifact.json");
    expect(await resolveRole(root, "candidate")).toBe(path.join(root, "future", "deep", "artifact.json"));

    for (const invalid of [
      "/absolute",
      "C:/drive/path",
      "//server/share",
      String.raw`\\server\share`,
      String.raw`folder\file`,
      ".",
      "..",
      "../outside",
      "folder/../outside",
      "folder/./file",
      "folder//file",
    ]) {
      await writeRole(invalid);
      await expect(resolveRole(root, "candidate"), invalid).rejects.toMatchObject({ code: "INVALID_CONFIG" });
    }
  });

  it("rejects empty role values", async () => {
    const root = await workspace();
    await writeFile(path.join(root, "paperflow.yaml"), "project: Test\nroles:\n  candidate: ''\n", "utf8");
    await expect(resolveRole(root, "candidate")).rejects.toMatchObject({ code: "INVALID_CONFIG" });
  });
});
