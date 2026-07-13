import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  fixturePath,
  resolvePaperflowTestEnvironment,
  resolveTestDependency,
} from "./test-environment.js";

const roots: string[] = [];
const packageRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function write(root: string, relative: string, content = "fixture\n"): Promise<string> {
  const target = path.join(root, ...relative.split("/"));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
  return target;
}

async function unrelatedTopology(): Promise<{
  anchorUrl: string;
  assayCli: string;
  dogfoodRoot: string;
  integrityAuditRoot: string;
  workflowPackRoot: string;
}> {
  const root = await mkdtemp(path.join(tmpdir(), `paperflow-topology-${randomUUID()}-`));
  roots.push(root);
  const packageFixture = path.join(root, "checkout-zone", randomUUID(), "paperflow-package");
  await write(packageFixture, "package.json", JSON.stringify({ name: "paperflow" }));
  const anchor = await write(packageFixture, "tests/random-anchor.ts");

  const workflowPackRoot = path.join(root, "external-inputs", randomUUID(), "workflow");
  await write(workflowPackRoot, "workflow-pack.yaml", "schema: ai4s.workflow-pack/v1\npack:\n  id: ai4s-workflow\n");
  await write(workflowPackRoot, "schemas/locator-v1.schema.json", "{}\n");

  const integrityAuditRoot = path.join(root, "validators", randomUUID(), "integrity");
  await write(integrityAuditRoot, "locator_validator.py");
  await write(integrityAuditRoot, "g6_validator.py");
  await write(integrityAuditRoot, "SKILL.md");

  const assayRoot = path.join(root, "toolchains", randomUUID(), "assay-source");
  await write(assayRoot, "package.json", JSON.stringify({ name: "assay" }));
  await write(assayRoot, "packages/assay-cli/package.json", JSON.stringify({ name: "assay-cli" }));
  await write(assayRoot, "packages/assay-cli/dist/cli.js");
  const assayCli = await write(assayRoot, "skills/assay-builder/scripts/assay.mjs");

  const dogfoodRoot = path.join(root, "retained-corpus", randomUUID(), "project");
  for (const sentinel of [
    "paperflow.yaml",
    "run-manifest.md",
    ".assay/manifest.json",
    "evidence/gate-tests/wrong-row-block.json",
    "evidence/validator-receipts/S3-G3.json",
  ]) await write(dogfoodRoot, sentinel);

  return {
    anchorUrl: pathToFileURL(anchor).href,
    assayCli,
    dogfoodRoot,
    integrityAuditRoot,
    workflowPackRoot,
  };
}

describe("centralized Paperflow test environment", () => {
  it("discovers sentinels from a random unrelated development topology", async () => {
    const expected = await unrelatedTopology();
    const resolved = resolvePaperflowTestEnvironment({ anchorUrl: expected.anchorUrl, env: {} });
    expect(resolved).toEqual({
      assayCli: expected.assayCli,
      dogfoodRoot: expected.dogfoodRoot,
      integrityAuditRoot: expected.integrityAuditRoot,
      locatorSchemaPath: path.join(expected.workflowPackRoot, "schemas", "locator-v1.schema.json"),
      workflowPackRoot: expected.workflowPackRoot,
    });
  });

  it("uses explicit overrides before discovery and fails closed on an invalid override", async () => {
    const topology = await unrelatedTopology();
    const invalid = await write(path.dirname(fileURLToPath(topology.anchorUrl)), "not-a-pack.txt");
    expect(() => resolveTestDependency("workflowPackRoot", {
      anchorUrl: topology.anchorUrl,
      env: { PAPERFLOW_TEST_WORKFLOW_PACK_ROOT: invalid },
    })).toThrow(/invalid PAPERFLOW_TEST_WORKFLOW_PACK_ROOT.*expected a directory/u);
  });

  it("anchors executable fixtures to import.meta.url and rejects traversal", () => {
    expect(fixturePath("run-reader.mjs")).toMatch(/fixtures[\\/]run-reader\.mjs$/u);
    expect(() => fixturePath("..", "package.json")).toThrow(/rejects unsafe segment/u);
    expect(() => fixturePath("nested/escape.mjs")).toThrow(/rejects unsafe segment/u);
  });

  it("resolves real explicit external inputs after copying the package into a relocated checkout", async () => {
    const real = resolvePaperflowTestEnvironment();
    const root = await mkdtemp(path.join(tmpdir(), `paperflow-relocated-${randomUUID()}-`));
    roots.push(root);
    const relocated = path.join(root, "checkout", randomUUID(), "paperflow");
    await mkdir(path.join(relocated, "tests"), { recursive: true });
    await cp(path.join(packageRoot, "package.json"), path.join(relocated, "package.json"));
    await cp(path.join(packageRoot, "archetypes"), path.join(relocated, "archetypes"), { recursive: true });
    await cp(fileURLToPath(new URL("./test-environment.ts", import.meta.url)), path.join(relocated, "tests", "test-environment.ts"));
    const relocatedAnchor = pathToFileURL(path.join(relocated, "tests", "test-environment.ts")).href;
    const resolved = resolvePaperflowTestEnvironment({
      anchorUrl: relocatedAnchor,
      env: {
        PAPERFLOW_TEST_ASSAY_CLI: real.assayCli,
        PAPERFLOW_TEST_DOGFOOD_ROOT: real.dogfoodRoot,
        PAPERFLOW_TEST_INTEGRITY_AUDIT_ROOT: real.integrityAuditRoot,
        PAPERFLOW_TEST_WORKFLOW_PACK_ROOT: real.workflowPackRoot,
      },
    });
    expect(resolved).toEqual(real);
    expect(path.dirname(path.dirname(fileURLToPath(relocatedAnchor)))).toBe(relocated);
  }, 30_000);
});
