import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  applyWorkspaceSkillUnwire,
  applyWorkspaceSkillWiring,
  inspectWorkspaceSkillWiring,
  planWorkspaceSkillUnwire,
  planWorkspaceSkillWiring,
} from "../src/workspace-skill-wiring.js";
import type { PackProviderPlan } from "../src/runtime/types.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function pack(...providers: string[]): PackProviderPlan {
  return {
    normalizedSchemaVersion: 1,
    pack: {
      id: "fixture-pack",
      version: "1.0.0",
      fingerprint: "sha256:fixture",
      descriptorSchema: "ai4s.workflow-pack/v1",
      providerRegistrySchemaVersion: 4,
      paperflowPackApi: { min: 1, max: 1 },
    },
    requirements: providers.map((providerId, index) => ({
      slotId: `slot-${index}`,
      slotScope: "S0" as const,
      capabilityId: `fixture.capability.${index}`,
      declarationStatus: "bound" as const,
      providers: { preferred: [providerId], alternatives: [] },
      fallback: "block" as const,
      dispatch: {
        order: index,
        requirement: "required" as const,
        when: { id: "always", description: "fixture" },
        mode: { id: "worker" as const, requirement: "required" as const },
        runtime: { required: [], preferred: [] },
      },
    })),
  };
}

interface Fixture {
  readonly root: string;
  readonly workspace: string;
  readonly installedRoot: string;
}

async function fixture(providers = ["alpha-provider"]): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), "paperflow-wiring-"));
  roots.push(root);
  const workspace = path.join(root, "research", "project");
  const installedRoot = path.join(root, "installed", "skills");
  await mkdir(workspace, { recursive: true });
  for (const providerId of providers) await writeSkill(installedRoot, providerId, `source ${providerId}\n`);
  return { root, workspace, installedRoot };
}

async function writeSkill(root: string, providerId: string, body: string): Promise<string> {
  const skill = path.join(root, providerId);
  await mkdir(skill, { recursive: true });
  await writeFile(path.join(skill, "SKILL.md"), `---\nname: ${providerId}\n---\n${body}`, "utf8");
  return skill;
}

function options(value: Fixture, providerIds = ["alpha-provider"]) {
  return {
    workspaceRoot: value.workspace,
    packPlan: pack(...providerIds),
    installedSkillRoots: [{ path: value.installedRoot, source: "fixture-installed" }],
  };
}

describe("workspace Agent Skill wiring", () => {
  it("plans deterministically without writes, creates a real link, and reapplies idempotently", async () => {
    const value = await fixture();
    const first = await planWorkspaceSkillWiring(options(value));
    const second = await planWorkspaceSkillWiring(options(value));
    expect(first).toEqual(second);
    expect(first.artifacts).toEqual([
      expect.objectContaining({ providerId: "alpha-provider", classification: "absent", action: "create" }),
    ]);
    await expect(lstat(path.join(value.workspace, ".paperflow"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(path.join(value.workspace, ".agents"))).rejects.toMatchObject({ code: "ENOENT" });

    const applied = await applyWorkspaceSkillWiring(first);
    expect(applied.changed).toEqual(["workspace-agent-skill:alpha-provider"]);
    const link = path.join(value.workspace, ".agents", "skills", "alpha-provider");
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(pathKey(await realpath(link))).toBe(pathKey(path.join(value.installedRoot, "alpha-provider")));

    const repeatPlan = await planWorkspaceSkillWiring(options(value));
    expect(repeatPlan.artifacts[0]).toMatchObject({ classification: "clean-managed", action: "keep" });
    const registryBefore = await readFile(repeatPlan.registryFile);
    expect((await applyWorkspaceSkillWiring(repeatPlan)).changed).toEqual([]);
    expect(await readFile(repeatPlan.registryFile)).toEqual(registryBefore);
  });

  it("updates a clean managed link when the validated installed source retargets", async () => {
    const value = await fixture();
    await applyWorkspaceSkillWiring(await planWorkspaceSkillWiring(options(value)));
    const replacementRoot = path.join(value.root, "replacement", "skills");
    const replacement = await writeSkill(replacementRoot, "alpha-provider", "replacement\n");
    const next = await planWorkspaceSkillWiring({
      ...options(value),
      installedSkillRoots: [{ path: replacementRoot, source: "replacement" }],
    });
    expect(next.artifacts[0]).toMatchObject({ classification: "clean-managed", action: "update" });
    const inspection = await inspectWorkspaceSkillWiring({
      ...options(value),
      installedSkillRoots: [{ path: replacementRoot, source: "replacement" }],
    });
    expect(inspection.artifacts[0]).toMatchObject({
      registryDrift: false,
      canonicalTargetMismatch: true,
    });
    await applyWorkspaceSkillWiring(next);
    expect(pathKey(await realpath(next.artifacts[0]?.destination as string))).toBe(pathKey(replacement));
  });

  it("repairs a broken managed junction only with explicit repair-managed", async () => {
    const value = await fixture();
    await applyWorkspaceSkillWiring(await planWorkspaceSkillWiring(options(value)));
    await rm(value.installedRoot, { recursive: true, force: true });
    const replacementRoot = path.join(value.root, "replacement", "skills");
    const replacement = await writeSkill(replacementRoot, "alpha-provider", "replacement\n");

    const refused = await planWorkspaceSkillWiring({
      ...options(value),
      installedSkillRoots: [{ path: replacementRoot, source: "replacement" }],
    });
    expect(refused.artifacts[0]).toMatchObject({ classification: "broken-managed", action: "skip" });
    expect(refused.conflicts[0]).toMatchObject({ code: "BROKEN_MANAGED_REQUIRES_REPAIR" });
    await expect(applyWorkspaceSkillWiring(refused)).rejects.toThrow("refused 1 conflict");

    const repair = await planWorkspaceSkillWiring({
      ...options(value),
      installedSkillRoots: [{ path: replacementRoot, source: "replacement" }],
      repairManaged: true,
    });
    expect(repair.artifacts[0]).toMatchObject({ classification: "broken-managed", action: "repair" });
    await applyWorkspaceSkillWiring(repair);
    expect(pathKey(await realpath(repair.artifacts[0]?.destination as string))).toBe(pathKey(replacement));
  });

  it("refuses unmanaged and modified destinations without claiming user content", async () => {
    const unmanaged = await fixture();
    const destination = path.join(unmanaged.workspace, ".agents", "skills", "alpha-provider");
    await mkdir(destination, { recursive: true });
    await writeFile(path.join(destination, "user.txt"), "unmanaged\n");
    const unmanagedPlan = await planWorkspaceSkillWiring(options(unmanaged));
    expect(unmanagedPlan.conflicts[0]).toMatchObject({ code: "UNMANAGED_TARGET_REFUSED" });
    await expect(applyWorkspaceSkillWiring(unmanagedPlan)).rejects.toThrow("refused 1 conflict");
    expect(await readFile(path.join(destination, "user.txt"), "utf8")).toBe("unmanaged\n");

    const modified = await fixture();
    await applyWorkspaceSkillWiring(await planWorkspaceSkillWiring(options(modified)));
    const managedDestination = path.join(modified.workspace, ".agents", "skills", "alpha-provider");
    await rm(managedDestination, { recursive: true, force: true });
    await mkdir(managedDestination);
    await writeFile(path.join(managedDestination, "user.txt"), "modified\n");
    const modifiedPlan = await planWorkspaceSkillWiring(options(modified));
    expect(modifiedPlan.conflicts[0]).toMatchObject({ code: "MODIFIED_MANAGED_REFUSED" });
    await expect(applyWorkspaceSkillWiring(modifiedPlan)).rejects.toThrow("refused 1 conflict");
    expect(await readFile(path.join(managedDestination, "user.txt"), "utf8")).toBe("modified\n");
  });

  it("unwires only clean registry-proven links and keeps modified targets", async () => {
    const clean = await fixture();
    await applyWorkspaceSkillWiring(await planWorkspaceSkillWiring(options(clean)));
    const unwire = await planWorkspaceSkillUnwire(clean.workspace);
    expect(unwire.artifacts[0]).toMatchObject({ classification: "clean-managed", action: "remove" });
    expect((await applyWorkspaceSkillUnwire(unwire)).changed).toEqual(["workspace-agent-skill:alpha-provider"]);
    await expect(lstat(path.join(clean.workspace, ".agents", "skills", "alpha-provider"))).rejects.toMatchObject({ code: "ENOENT" });

    const modified = await fixture();
    await applyWorkspaceSkillWiring(await planWorkspaceSkillWiring(options(modified)));
    const destination = path.join(modified.workspace, ".agents", "skills", "alpha-provider");
    await rm(destination, { recursive: true, force: true });
    await mkdir(destination);
    await writeFile(path.join(destination, "user.txt"), "preserve\n");
    const refused = await planWorkspaceSkillUnwire(modified.workspace);
    expect(refused.artifacts[0]).toMatchObject({ classification: "modified-managed", action: "skip" });
    expect((await applyWorkspaceSkillUnwire(refused)).conflicts[0]).toMatchObject({ code: "REGISTRY_TARGET_NOT_CLEAN" });
    expect(await readFile(path.join(destination, "user.txt"), "utf8")).toBe("preserve\n");
  });

  it("rejects malformed closed registries without mutating the destination", async () => {
    const value = await fixture();
    const applied = await planWorkspaceSkillWiring(options(value));
    await applyWorkspaceSkillWiring(applied);
    const registry = JSON.parse(await readFile(applied.registryFile, "utf8")) as Record<string, unknown>;
    registry.unexpected = true;
    await writeFile(applied.registryFile, `${JSON.stringify(registry)}\n`, "utf8");
    await expect(planWorkspaceSkillWiring(options(value))).rejects.toThrow("unsupported workspace skill registry");
    expect((await lstat(applied.artifacts[0]?.destination as string)).isSymbolicLink()).toBe(true);
  });

  it("fails closed on target or registry TOCTOU changes after planning", async () => {
    const targetChanged = await fixture();
    const plan = await planWorkspaceSkillWiring(options(targetChanged));
    const destination = plan.artifacts[0]?.destination as string;
    await mkdir(destination, { recursive: true });
    await writeFile(path.join(destination, "user.txt"), "appeared\n");
    await expect(applyWorkspaceSkillWiring(plan)).rejects.toThrow("managed target changed after planning");
    expect(await readFile(path.join(destination, "user.txt"), "utf8")).toBe("appeared\n");

    const registryChanged = await fixture();
    const initial = await planWorkspaceSkillWiring(options(registryChanged));
    await applyWorkspaceSkillWiring(initial);
    const repeat = await planWorkspaceSkillWiring(options(registryChanged));
    await writeFile(repeat.registryFile, `${await readFile(repeat.registryFile, "utf8")} `, "utf8");
    await expect(applyWorkspaceSkillWiring(repeat)).rejects.toThrow("registry changed after planning");
  });

  it("rolls back a multi-provider batch fault and commits no registry", async () => {
    const value = await fixture(["alpha-provider", "beta-provider"]);
    const plan = await planWorkspaceSkillWiring(options(value, ["alpha-provider", "beta-provider"]));
    await expect(applyWorkspaceSkillWiring(plan, {
      faultInjection: (point) => { if (point === "after:workspace-agent-skill:beta-provider") throw new Error("injected wiring fault"); },
    })).rejects.toThrow("injected wiring fault");
    for (const item of plan.artifacts) await expect(lstat(item.destination)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(plan.registryFile)).rejects.toMatchObject({ code: "ENOENT" });

    const successful = await planWorkspaceSkillWiring(options(value, ["alpha-provider", "beta-provider"]));
    await applyWorkspaceSkillWiring(successful);
    const registryBefore = await readFile(successful.registryFile);
    const unwire = await planWorkspaceSkillUnwire(value.workspace);
    await expect(applyWorkspaceSkillUnwire(unwire, {
      faultInjection: (point) => { if (point === "after:workspace-agent-skill:beta-provider") throw new Error("injected unwire fault"); },
    })).rejects.toThrow("injected unwire fault");
    for (const item of successful.artifacts) expect((await lstat(item.destination)).isSymbolicLink()).toBe(true);
    expect(await readFile(successful.registryFile)).toEqual(registryBefore);
  });

  it("fails ambiguity and ignores workspace-local source roots", async () => {
    const value = await fixture();
    const secondRoot = path.join(value.root, "second", "skills");
    await writeSkill(secondRoot, "alpha-provider", "different bytes\n");
    await expect(planWorkspaceSkillWiring({
      ...options(value),
      installedSkillRoots: [
        { path: value.installedRoot, source: "one" },
        { path: secondRoot, source: "two" },
      ],
    })).rejects.toThrow("ambiguous installed Agent Skill provider");

    const localRoot = path.join(value.workspace, ".agents", "skills");
    await writeSkill(localRoot, "alpha-provider", "local\n");
    const excluded = await planWorkspaceSkillWiring({
      ...options(value),
      installedSkillRoots: [{ path: localRoot, source: "workspace-local" }],
    });
    expect(excluded.artifacts).toEqual([]);
    await applyWorkspaceSkillWiring(excluded);
    await expect(lstat(excluded.registryFile)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("inspection is read-only and reports registry-only broken links", async () => {
    const value = await fixture();
    const plan = await planWorkspaceSkillWiring(options(value));
    await applyWorkspaceSkillWiring(plan);
    await rm(value.installedRoot, { recursive: true, force: true });
    const inspection = await inspectWorkspaceSkillWiring(options(value));
    expect(inspection.artifacts[0]).toMatchObject({
      providerId: "alpha-provider",
      classification: "broken-managed",
      registryDrift: true,
      canonicalTargetMismatch: false,
    });
    expect(inspection.registryPresent).toBe(true);
  });
});

function pathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
