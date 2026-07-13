import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { installDoctorDiagnostics, workspaceDoctorDiagnostics } from "../src/lifecycle-doctor.js";

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

describe("lifecycle doctor", () => {
  it("reports missing build, registry and unmanaged targets without writing", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paperflow-doctor-install-"));
    roots.push(root);
    await mkdir(path.join(root, "repo", "skills", "paperflow"), { recursive: true });
    await mkdir(path.join(root, "repo", "archetypes", "paperflow"), { recursive: true });
    await writeFile(path.join(root, "repo", "skills", "paperflow", "SKILL.md"), "fixture\n");
    await writeFile(path.join(root, "repo", "archetypes", "paperflow.yaml"), "extends: base\n");
    await writeFile(path.join(root, "repo", "archetypes", "paperflow", "template.md"), "fixture\n");
    await mkdir(path.join(root, "targets", "skills", "paperflow"), { recursive: true });
    await writeFile(path.join(root, "targets", "skills", "paperflow", "user.txt"), "user bytes");
    const diagnostics = await installDoctorDiagnostics({
      repoRoot: path.join(root, "repo"),
      stateRoot: path.join(root, "state"),
      skillsTarget: path.join(root, "targets", "skills"),
      archetypesTarget: path.join(root, "targets", "archetypes"),
    });
    expect(diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "BUILD_MISSING", severity: "error" }),
      expect.objectContaining({ code: "INSTALL_REGISTRY_MISSING" }),
      expect.objectContaining({ code: "INSTALL_UNMANAGED_EXISTING", severity: "error" }),
    ]));
    expect(await readFile(path.join(root, "targets", "skills", "paperflow", "user.txt"), "utf8")).toBe("user bytes");
  });

  it("classifies a legacy workspace read-only", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paperflow-doctor-workspace-"));
    roots.push(root);
    await writeFile(path.join(root, "paperflow.yaml"), "project: Legacy\nroles:\n  claims_ledger: evidence/claims.jsonl\n");
    const before = await readFile(path.join(root, "paperflow.yaml"));
    const diagnostics = await workspaceDoctorDiagnostics(root);
    expect(diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "WORKSPACE_LEGACY_CANDIDATE", scope: "migration" }),
      expect.objectContaining({ code: "ASSAY_WORKSPACE_MISSING" }),
    ]));
    expect(await readFile(path.join(root, "paperflow.yaml"))).toEqual(before);
  });

  it("routes a workspace with runtime roles but no ai4s config to migration", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paperflow-doctor-runtime-config-"));
    roots.push(root);
    await writeFile(
      path.join(root, "paperflow.yaml"),
      "project: Legacy\nroles:\n  runtime: evidence/runtime\n  validator_receipts: evidence/audit/receipts\n",
    );
    const diagnostics = await workspaceDoctorDiagnostics(root);
    expect(diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "WORKSPACE_LEGACY_CANDIDATE",
        summary: "Portable AI4S runtime config is missing",
      }),
    ]));
  });
});
