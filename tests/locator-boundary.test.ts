import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { sha256 } from "../src/util.js";
import { invokeLocatorValidatorProcess, type LocatorInputBundleV1 } from "../src/runtime/validator.js";
import { withWorkspace } from "./helpers.js";
import { testEnvironment } from "./test-environment.js";

const ENTRY = path.join(testEnvironment.integrityAuditRoot(), "locator_validator.py");
const SCHEMA = testEnvironment.locatorSchemaPath();

describe("integrity-audit locator process boundary", () => {
  it("invokes the real versioned entry point and validates its exact identity/consumption echo", async () => {
    await withWorkspace(async (root) => {
      await mkdir(path.join(root, "data"), { recursive: true });
      const content = Buffer.from('{"metrics":{"accuracy":0.9}}\n', "utf8");
      await writeFile(path.join(root, "data", "result.json"), content);
      const request: LocatorInputBundleV1 = {
        schema: "paperflow.locator-input-bundle/v1",
        ledger_id: "CLM-0001",
        claim_id: "C1",
        locator_id: "accuracy",
        locator: {
          schema: "locator-v1",
          direct: [{ id: "accuracy", artifact_index: 0, selector: { kind: "json-pointer", pointer: "/metrics/accuracy" } }],
        },
        artifacts: [{ path: "data/result.json", sha256: sha256(content) }],
      };
      const result = await invokeLocatorValidatorProcess({
        command: "python",
        argv: [ENTRY, "--schema", SCHEMA, "--bundle-root", root],
        timeoutMs: 10_000,
      }, request, sha256(await readFile(ENTRY)), sha256(await readFile(SCHEMA)));
      expect(result).toMatchObject({
        ok: true,
        ledger_id: "CLM-0001",
        claim_id: "C1",
        locator_id: "accuracy",
        consumed_artifacts: request.artifacts,
      });
    });
  });

  it("returns a scientific locator failure as a typed validator result, not provider failure", async () => {
    await withWorkspace(async (root) => {
      await mkdir(path.join(root, "data"), { recursive: true });
      const content = Buffer.from('{"metrics":{"accuracy":0.9}}\n', "utf8");
      await writeFile(path.join(root, "data", "result.json"), content);
      const result = await invokeLocatorValidatorProcess({
        command: "python",
        argv: [ENTRY, "--schema", SCHEMA, "--bundle-root", root],
      }, {
        schema: "paperflow.locator-input-bundle/v1",
        ledger_id: "CLM-0001", claim_id: "C1", locator_id: "missing",
        locator: { schema: "locator-v1", direct: [{ id: "accuracy", artifact_index: 0, selector: { kind: "json-pointer", pointer: "/metrics/accuracy" } }] },
        artifacts: [{ path: "data/result.json", sha256: sha256(content) }],
      }, sha256(await readFile(ENTRY)), sha256(await readFile(SCHEMA)));
      expect(result).toMatchObject({ ok: false, error: { code: "LOCATOR_ID_NOT_FOUND" } });
    });
  });
});
