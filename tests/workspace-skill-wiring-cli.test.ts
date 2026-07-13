import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { main } from "../src/cli.js";
import { testEnvironment } from "./test-environment.js";

const roots: string[] = [];
const packRoot = testEnvironment.workflowPackRoot();
const integrityAuditRoot = testEnvironment.integrityAuditRoot();

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function invoke(args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...values: unknown[]) => {
    stdout.push(values.map(String).join(" "));
  });
  const error = vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => {
    stderr.push(values.map(String).join(" "));
  });
  try {
    const code = await main(["node", "paperflow", ...args]);
    return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

async function installedRoot(parent: string, name: string): Promise<string> {
  const root = path.join(parent, name, "skills");
  await mkdir(root, { recursive: true });
  await cp(integrityAuditRoot, path.join(root, "integrity-audit"), { recursive: true });
  return root;
}

describe.sequential("workspace skill wiring CLI", () => {
  it("plans, applies, reapplies, repairs, diagnoses, and unwires through the shared API", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paperflow-wiring-cli-"));
    roots.push(root);
    const workspace = path.join(root, "project");
    await mkdir(workspace);
    const firstRoot = await installedRoot(root, "installed-one");
    const common = ["--root", workspace, "--pack-root", packRoot, "--skill-root", firstRoot, "--json"];

    const initialDoctor = await invoke(["skills", "doctor", ...common]);
    expect(initialDoctor, initialDoctor.stderr).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(initialDoctor.stdout)).toMatchObject({
      wiring: {
        registryPresent: false,
        artifacts: [expect.objectContaining({ providerId: "integrity-audit", classification: "absent" })],
      },
    });
    await expect(lstat(path.join(workspace, ".paperflow"))).rejects.toMatchObject({ code: "ENOENT" });

    const preview = await invoke(["skills", "wire", ...common]);
    expect(preview, preview.stderr).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(preview.stdout)).toMatchObject({
      plan: { artifacts: [expect.objectContaining({ providerId: "integrity-audit", action: "create" })] },
      apply: null,
    });
    await expect(lstat(path.join(workspace, ".paperflow"))).rejects.toMatchObject({ code: "ENOENT" });

    const applied = await invoke(["skills", "wire", ...common, "--apply"]);
    expect(applied, applied.stderr).toMatchObject({ code: 0, stderr: "" });
    const link = path.join(workspace, ".agents", "skills", "integrity-audit");
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(pathKey(await realpath(link))).toBe(pathKey(path.join(firstRoot, "integrity-audit")));

    const repeated = await invoke(["skills", "wire", ...common, "--apply"]);
    expect(repeated, repeated.stderr).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(repeated.stdout)).toMatchObject({ apply: { changed: [] } });

    const replacementRoot = await installedRoot(root, "installed-two");
    const repairCommon = ["--root", workspace, "--pack-root", packRoot, "--skill-root", replacementRoot, "--json"];
    const mismatchedDoctor = await invoke(["skills", "doctor", ...repairCommon]);
    expect(mismatchedDoctor.code).toBe(1);
    expect(JSON.parse(mismatchedDoctor.stdout)).toMatchObject({
      diagnostics: expect.arrayContaining([
        expect.objectContaining({ code: "WORKSPACE_SKILL_CANONICAL_TARGET_MISMATCH", providerId: "integrity-audit" }),
      ]),
    });

    await rm(firstRoot, { recursive: true, force: true });
    const refused = await invoke(["skills", "wire", ...repairCommon, "--apply"]);
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.stdout)).toMatchObject({
      plan: { conflicts: [expect.objectContaining({ code: "BROKEN_MANAGED_REQUIRES_REPAIR" })] },
      apply: null,
    });
    const repaired = await invoke(["skills", "wire", ...repairCommon, "--repair-managed", "--apply"]);
    expect(repaired, repaired.stderr).toMatchObject({ code: 0, stderr: "" });
    expect(pathKey(await realpath(link))).toBe(pathKey(path.join(replacementRoot, "integrity-audit")));

    const registry = path.join(workspace, ".paperflow", "local", "skill-wiring", "registry.json");
    const registryBeforeDoctor = await readFile(registry);
    const doctor = await invoke(["skills", "doctor", ...repairCommon]);
    expect(doctor, doctor.stderr).toMatchObject({ code: 0, stderr: "" });
    const doctorView = JSON.parse(doctor.stdout) as {
      wiring: { artifacts: Array<{ providerId: string; classification: string }> };
      providers: Array<{ providerId: string; adapter: string; availability: string; locator?: { value: string } }>;
    };
    expect(doctorView.wiring.artifacts).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: "integrity-audit", classification: "clean-managed" }),
    ]));
    expect(doctorView.providers).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: "integrity-audit", adapter: "agent-skill", availability: "available" }),
    ]));
    expect(await readFile(registry)).toEqual(registryBeforeDoctor);

    const unwirePreview = await invoke(["skills", "unwire", "--root", workspace, "--json"]);
    expect(unwirePreview, unwirePreview.stderr).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(unwirePreview.stdout)).toMatchObject({
      plan: { artifacts: [expect.objectContaining({ providerId: "integrity-audit", action: "remove" })] },
      apply: null,
    });
    const unwired = await invoke(["skills", "unwire", "--root", workspace, "--apply", "--json"]);
    expect(unwired, unwired.stderr).toMatchObject({ code: 0, stderr: "" });
    await expect(lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);
});

function pathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
