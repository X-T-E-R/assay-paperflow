import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const engineUrl = new URL("../scripts/managed-install.mjs", import.meta.url).href;

interface PlannedArtifact { readonly id: string; readonly classification: string; readonly action: string; readonly destination: string }
interface Engine {
  planInstall(options: Record<string, unknown>): { readonly registryFile: string; readonly registry: unknown; readonly artifacts: readonly PlannedArtifact[] };
  applyInstall(plan: unknown, options: Record<string, unknown>): { readonly changed: readonly string[] };
}

async function engine(): Promise<Engine> { return import(engineUrl) as Promise<Engine>; }

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(): Promise<Record<string, unknown> & { root: string; skillSource: string; stateRoot: string; skillsTarget: string; archetypesTarget: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "paperflow-install-"));
  roots.push(root);
  const skillSource = path.join(root, "source", "skills", "paperflow");
  const archetypeYamlSource = path.join(root, "source", "archetypes", "paperflow.yaml");
  const archetypeTreeSource = path.join(root, "source", "archetypes", "paperflow");
  await mkdir(skillSource, { recursive: true });
  await mkdir(archetypeTreeSource, { recursive: true });
  await writeFile(path.join(skillSource, "SKILL.md"), "managed skill\n");
  await writeFile(archetypeYamlSource, "extends: base\n");
  await writeFile(path.join(archetypeTreeSource, "template.md"), "managed template\n");
  return {
    root,
    repoRoot: path.join(root, "source"),
    skillSource,
    archetypeYamlSource,
    archetypeTreeSource,
    skillsTarget: path.join(root, "machine", "skills"),
    archetypesTarget: path.join(root, "machine", "archetypes"),
    stateRoot: path.join(root, "machine", "state"),
    repairManaged: false,
    conflict: "skip",
    build: false,
    installerVersion: 1,
    sourceVersion: "test",
  };
}

describe("managed installer", () => {
  it("keeps build, targets, registry, and timestamps untouched in script dry-run", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paperflow-install-dry-"));
    roots.push(root);
    const built = path.join(repoRoot, "dist", "cli.js");
    const before = await stat(built);
    const args = [
      path.join(repoRoot, "scripts", "install.mjs"),
      "--skills-target", path.join(root, "skills"),
      "--archetypes-target", path.join(root, "archetypes"),
      "--state-root", path.join(root, "state"),
      "--dry-run",
    ];
    const result = await new Promise<{ code: number | null; output: string }>((resolvePromise, reject) => {
      const child = spawn(process.execPath, args, { windowsHide: true });
      let output = "";
      child.stdout.on("data", (chunk) => { output += String(chunk); });
      child.stderr.on("data", (chunk) => { output += String(chunk); });
      child.once("error", reject);
      child.once("exit", (code) => resolvePromise({ code, output }));
    });
    expect(result.code).toBe(0);
    expect(result.output).toContain("nothing changed");
    expect((await stat(built)).mtimeMs).toBe(before.mtimeMs);
    expect(await readdirOrEmpty(root)).toEqual([]);
  });

  it("rejects the removed compatibility alias", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paperflow-install-removed-alias-"));
    roots.push(root);
    const result = await new Promise<{ code: number | null; output: string }>((resolvePromise, reject) => {
      const child = spawn(process.execPath, [
        path.join(repoRoot, "scripts", "install.mjs"),
        "--force",
        "--dry-run",
        "--no-build",
      ], { windowsHide: true });
      let output = "";
      child.stdout.on("data", (chunk) => { output += String(chunk); });
      child.stderr.on("data", (chunk) => { output += String(chunk); });
      child.once("error", reject);
      child.once("exit", (code) => resolvePromise({ code, output }));
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain("unknown argument");
  });

  it("plans without writes and applies idempotently with registry committed last", async () => {
    const options = await fixture();
    const managed = await engine();
    const dryPlan = managed.planInstall(options);
    expect(dryPlan.artifacts.map((item) => item.classification)).toEqual(["absent", "absent", "absent"]);
    await expect(lstat(options.stateRoot)).rejects.toMatchObject({ code: "ENOENT" });

    const applied = managed.applyInstall(dryPlan, options);
    expect(applied.changed).toEqual(["skill", "archetype-yaml", "archetype-tree"]);
    const registryBefore = await readFile(path.join(options.stateRoot, "registry.json"));
    const repeat = managed.applyInstall(managed.planInstall(options), options);
    expect(repeat.changed).toEqual([]);
    expect(await readFile(path.join(options.stateRoot, "registry.json"))).toEqual(registryBefore);
  });

  it("fails closed when a stable artifact identity is rebound to another destination", async () => {
    const options = await fixture();
    const managed = await engine();
    managed.applyInstall(managed.planInstall(options), options);
    const registryBefore = await readFile(path.join(options.stateRoot, "registry.json"));
    const movedTargets = {
      ...options,
      skillsTarget: path.join(options.root, "other-machine", "skills"),
      archetypesTarget: path.join(options.root, "other-machine", "archetypes"),
    };

    expect(() => managed.planInstall(movedTargets)).toThrow(
      "managed artifact identity skill is already bound to a different destination",
    );
    await expect(lstat(path.join(movedTargets.skillsTarget, "paperflow"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(options.stateRoot, "registry.json"))).toEqual(registryBefore);
  });

  it("upgrades a clean managed copy and retains its exact backup", async () => {
    const options = await fixture();
    const managed = await engine();
    managed.applyInstall(managed.planInstall(options), options);
    const target = path.join(options.archetypesTarget, "paperflow", "template.md");
    const prior = await readFile(target);
    await writeFile(path.join(options.root, "source", "archetypes", "paperflow", "template.md"), "upgraded template\n");
    const plan = managed.planInstall(options);
    expect(plan.artifacts.find((item) => item.id === "archetype-tree")).toMatchObject({ classification: "clean-managed", action: "update" });
    managed.applyInstall(plan, options);
    expect(await readFile(target, "utf8")).toBe("upgraded template\n");
    const backups = await findFiles(path.join(options.stateRoot, "backups"));
    const treeBackup = backups.find((file) => file.endsWith("archetype-tree/template.md"));
    expect(treeBackup).toBeDefined();
    expect(await readFile(treeBackup as string)).toEqual(prior);
  });

  it("never replaces unmanaged or modified targets during explicit managed repair", async () => {
    const options = await fixture();
    const managed = await engine();
    await mkdir(path.join(options.skillsTarget, "paperflow"), { recursive: true });
    await writeFile(path.join(options.skillsTarget, "paperflow", "user.txt"), "user bytes");
    const unmanaged = managed.planInstall({ ...options, repairManaged: true });
    expect(unmanaged.artifacts[0]).toMatchObject({ classification: "unmanaged-existing", action: "skip" });
    managed.applyInstall(unmanaged, options);
    expect(await readFile(path.join(options.skillsTarget, "paperflow", "user.txt"), "utf8")).toBe("user bytes");

    await rm(options.skillsTarget, { recursive: true, force: true });
    managed.applyInstall(managed.planInstall(options), options);
    const copied = path.join(options.archetypesTarget, "paperflow", "template.md");
    await writeFile(copied, "user modification\n");
    const modified = managed.planInstall({ ...options, repairManaged: true, conflict: "skip" });
    expect(modified.artifacts.find((item) => item.id === "archetype-tree")).toMatchObject({ classification: "modified-managed", action: "skip" });
    managed.applyInstall(modified, options);
    expect(await readFile(copied, "utf8")).toBe("user modification\n");
  });

  it("fails closed when an absent target becomes unmanaged after planning", async () => {
    const options = await fixture();
    const managed = await engine();
    const plan = managed.planInstall(options);
    const target = path.join(options.skillsTarget, "paperflow");
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, "user.txt"), "appeared after plan\n");

    expect(() => managed.applyInstall(plan, options)).toThrow("install target changed after planning");
    expect(await readFile(path.join(target, "user.txt"), "utf8")).toBe("appeared after plan\n");
    await expect(lstat(path.join(options.stateRoot, "registry.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("restores the observed modified target when explicit replacement later fails", async () => {
    const options = await fixture();
    const managed = await engine();
    managed.applyInstall(managed.planInstall(options), options);
    const target = path.join(options.skillsTarget, "paperflow");
    await rm(target, { recursive: true, force: true });
    await mkdir(target);
    await writeFile(path.join(target, "user.txt"), "modified managed bytes\n");
    const plan = managed.planInstall({ ...options, conflict: "replace-managed" });
    expect(plan.artifacts[0]).toMatchObject({ classification: "modified-managed", action: "replace" });

    expect(() => managed.applyInstall(plan, {
      ...options,
      conflict: "replace-managed",
      faultInjection: (point: string) => { if (point === "after:skill") throw new Error("injected after replacement"); },
    })).toThrow("injected after replacement");
    expect(await readFile(path.join(target, "user.txt"), "utf8")).toBe("modified managed bytes\n");
  });

  it("does not accept a malformed registry record as ownership proof", async () => {
    const options = await fixture();
    const managed = await engine();
    managed.applyInstall(managed.planInstall(options), options);
    const registryFile = path.join(options.stateRoot, "registry.json");
    const registry = JSON.parse(await readFile(registryFile, "utf8")) as { artifacts: Array<Record<string, unknown>> };
    const skill = registry.artifacts.find((item) => item.id === "skill") as Record<string, unknown>;
    delete skill.expectedTarget;
    await writeFile(registryFile, `${JSON.stringify(registry)}\n`);
    const target = path.join(options.skillsTarget, "paperflow");

    expect(() => managed.planInstall({ ...options, conflict: "replace-managed" })).toThrow("unsupported install registry");
    expect((await lstat(target)).isSymbolicLink()).toBe(true);
  });

  it("rolls back artifacts when apply fails before registry commit", async () => {
    const options = await fixture();
    const managed = await engine();
    expect(() => managed.applyInstall(managed.planInstall(options), {
      ...options,
      faultInjection: (point: string) => { if (point === "after:archetype-yaml") throw new Error("injected install failure"); },
    })).toThrow("injected install failure");
    await expect(lstat(path.join(options.skillsTarget, "paperflow"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(path.join(options.archetypesTarget, "paperflow.yaml"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(path.join(options.stateRoot, "registry.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.runIf(process.platform === "win32")("classifies a real healthy and broken Windows junction", async () => {
    const options = await fixture();
    const managed = await engine();
    managed.applyInstall(managed.planInstall(options), options);
    const junction = path.join(options.skillsTarget, "paperflow");
    expect((await lstat(junction)).isSymbolicLink()).toBe(true);
    expect((await realpath(junction)).toLowerCase()).toBe((await realpath(options.skillSource)).toLowerCase());
    await rm(options.skillSource, { recursive: true, force: true });
    expect(managed.planInstall(options).artifacts[0]).toMatchObject({ classification: "broken-managed", action: "skip" });
    expect(managed.planInstall({ ...options, repairManaged: true }).artifacts[0]).toMatchObject({ classification: "broken-managed", action: "repair" });
    await mkdir(options.skillSource, { recursive: true });
    await writeFile(path.join(options.skillSource, "SKILL.md"), "managed skill\n");
    expect(managed.planInstall({ ...options, repairManaged: true }).artifacts[0]).toMatchObject({ classification: "clean-managed", action: "keep" });
  });

  it.runIf(process.platform === "win32")("discovers the built launcher through a real junction", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paperflow-launcher-"));
    roots.push(root);
    const junction = path.join(root, "paperflow");
    await symlink(path.join(repoRoot, "skills", "paperflow"), junction, "junction");
    const result = await new Promise<{ code: number | null; output: string }>((resolvePromise, reject) => {
      const child = spawn(process.execPath, [path.join(junction, "scripts", "paperflow.mjs"), "--help"], { windowsHide: true });
      let output = "";
      child.stdout.on("data", (chunk) => { output += String(chunk); });
      child.stderr.on("data", (chunk) => { output += String(chunk); });
      child.once("error", reject);
      child.once("exit", (code) => resolvePromise({ code, output }));
    });
    expect(result.code).toBe(0);
    expect(result.output).toContain("Usage: paperflow");
  });
});

async function readdirOrEmpty(root: string): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  return readdir(root);
}

async function findFiles(root: string): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  const files: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(absolute);
      else files.push(absolute.replace(/\\/gu, "/"));
    }
  };
  await walk(root);
  return files;
}
