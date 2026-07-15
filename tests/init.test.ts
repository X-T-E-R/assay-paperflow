import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { freshInit, LOCAL_STATE_IGNORE, paperSearchContextId } from "../src/bootstrap.js";
import { loadRuntimeConfig } from "../src/runtime/config.js";
import { standaloneHostSnapshot } from "../src/runtime/discovery.js";
import { doctorExitCode, runDoctor } from "../src/runtime/doctor.js";
import { loadExactWorkflowPack } from "../src/runtime/pack.js";
import { loadConfig } from "../src/workspace.js";
import { testEnvironment } from "./test-environment.js";

const roots: string[] = [];
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const assayCli = testEnvironment.assayCli();
const packRoot = testEnvironment.workflowPackRoot();
const integrityAuditRoot = testEnvironment.integrityAuditRoot();

afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

async function fixture(): Promise<{ root: string; home: string; destination: string; skillRoot: string; env: NodeJS.ProcessEnv }> {
  const root = await mkdtemp(path.join(tmpdir(), "paperflow-init-"));
  roots.push(root);
  const home = path.join(root, "home");
  const target = path.join(home, ".assay", "archetypes");
  await mkdir(target, { recursive: true });
  await cp(path.join(repoRoot, "archetypes", "paperflow.yaml"), path.join(target, "paperflow.yaml"));
  await cp(path.join(repoRoot, "archetypes", "paperflow"), path.join(target, "paperflow"), { recursive: true });
  const skillRoot = path.join(root, "installed", "skills");
  await mkdir(skillRoot, { recursive: true });
  await cp(integrityAuditRoot, path.join(skillRoot, "integrity-audit"), { recursive: true });
  return {
    root,
    home,
    destination: path.join(root, "project"),
    skillRoot,
    env: { USERPROFILE: home, HOME: home },
  };
}

describe("fresh init", () => {
  it("derives deterministic portable Paper Search context ids from arbitrary project names", () => {
    const first = paperSearchContextId("论文方向 / 2026");
    expect(first).toBe(paperSearchContextId("论文方向 / 2026"));
    expect(first).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u);
    expect(first).not.toBe("global");
    expect(first).not.toBe(paperSearchContextId("论文方向 / 2027"));
  });

  it("uses real Assay in a staging sibling and publishes portable runtime config", async () => {
    const value = await fixture();
    const preview = await freshInit({ destination: value.destination, name: "Fresh Project", packRoot, assayCli, dryRun: true, assayEnv: value.env, skillRoots: [{ path: value.skillRoot, source: "fixture-installed" }] });
    expect(preview.state).toBe("planned");
    expect(preview.skillWiring.artifacts).toEqual([
      expect.objectContaining({ providerId: "integrity-audit", action: "create" }),
    ]);
    await expect(lstat(value.destination)).rejects.toMatchObject({ code: "ENOENT" });

    const created = await freshInit({ destination: value.destination, name: "Fresh Project", packRoot, assayCli, assayEnv: value.env, skillRoots: [{ path: value.skillRoot, source: "fixture-installed" }] });
    expect(created.state).toBe("created");
    expect(await readFile(path.join(value.destination, ".assay", "manifest.json"), "utf8")).toContain("paperflow");
    const config = await loadConfig(value.destination);
    expect(config.roles.runtime).toBe("evidence/runtime");
    expect(config.roles.validator_receipts).toBe("evidence/audit/receipts");
    expect(config.roles.search_runs).toBe("sources/search/runs");
    expect((await lstat(path.join(value.destination, "sources", "search", "runs"))).isDirectory()).toBe(true);
    const searchConfig = await readFile(path.join(value.destination, "paper-search.toml"), "utf8");
    expect(searchConfig).toContain(`id = "${paperSearchContextId("Fresh Project")}"`);
    expect(searchConfig).toContain('kind = "paperflow"');
    expect(searchConfig).toContain('root = "sources/search/runs"');
    expect(searchConfig).toContain("recordByDefault = true");
    const pack = await loadExactWorkflowPack(packRoot);
    const runtime = await loadRuntimeConfig(value.destination, pack.providerPlan);
    expect(runtime.pack).toEqual({ id: "ai4s-workflow", version: "1.0.0" });
    const portable = await readFile(path.join(value.destination, "ai4s.yaml"), "utf8");
    expect(portable).not.toMatch(/[A-Za-z]:\\/u);
    expect(portable).not.toContain(value.skillRoot);
    expect(await readFile(path.join(value.destination, ".gitignore"), "utf8")).toContain(LOCAL_STATE_IGNORE);
    const link = path.join(value.destination, ".agents", "skills", "integrity-audit");
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(pathKey(await realpath(link))).toBe(pathKey(path.join(value.skillRoot, "integrity-audit")));
    const check = await run(process.execPath, [assayCli, "check", "--root", value.destination], value.env);
    expect(check.code).toBe(0);
    expect(check.output).toContain("Framework check: ok");
    expect(check.output).not.toContain("[warning]");
    const doctor = await runDoctor(value.destination, {
      packRoot,
      discoveryContext: { host: standaloneHostSnapshot(), skillRoots: [], pathValue: "" },
      install: false,
    });
    expect(doctor.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "WORKSPACE_CONFIG_READY", severity: "info" }),
      expect.objectContaining({ code: "ASSAY_WORKSPACE_READY", severity: "info" }),
      expect.objectContaining({ code: "RUNTIME_CONFIG_READY", severity: "info" }),
    ]));
    expect(doctorExitCode(doctor)).toBe(0);
    const registry = path.join(value.destination, ".paperflow", "local", "skill-wiring", "registry.json");
    const registryBeforeDoctor = await readFile(registry);
    await runDoctor(value.destination, {
      packRoot,
      discoveryContext: { host: standaloneHostSnapshot(), skillRoots: [], pathValue: "" },
      install: false,
    });
    expect(await readFile(registry)).toEqual(registryBeforeDoctor);
  }, 30_000);

  it("leaves the destination absent on pre-publish failure and retries cleanly", async () => {
    const value = await fixture();
    await expect(freshInit({
      destination: value.destination,
      name: "Retry Project",
      packRoot,
      assayCli,
      assayEnv: value.env,
      skillRoots: [{ path: value.skillRoot, source: "fixture-installed" }],
      faultInjection: () => { throw new Error("injected before publish"); },
    })).rejects.toThrow("injected before publish");
    await expect(lstat(value.destination)).rejects.toMatchObject({ code: "ENOENT" });
    await freshInit({ destination: value.destination, name: "Retry Project", packRoot, assayCli, assayEnv: value.env, skillRoots: [{ path: value.skillRoot, source: "fixture-installed" }] });
    expect(await readFile(path.join(value.destination, "paperflow.yaml"), "utf8")).toContain("runtime: evidence/runtime");
  }, 30_000);

  it("classifies an existing destination without mutation", async () => {
    const value = await fixture();
    await mkdir(value.destination);
    await writeFile(path.join(value.destination, "user.txt"), "protected bytes");
    await expect(freshInit({ destination: value.destination, name: "No", packRoot, assayCli, assayEnv: value.env, skillRoots: [{ path: value.skillRoot, source: "fixture-installed" }] })).rejects.toMatchObject({ code: "INIT_DESTINATION_EXISTS" });
    expect(await readFile(path.join(value.destination, "user.txt"), "utf8")).toBe("protected bytes");
  });

  it("removes the synchronously init-owned destination when wiring fails", async () => {
    const value = await fixture();
    await expect(freshInit({
      destination: value.destination,
      name: "Wiring Failure",
      packRoot,
      assayCli,
      assayEnv: value.env,
      skillRoots: [{ path: value.skillRoot, source: "fixture-installed" }],
      wiringFaultInjection: (point) => {
        if (point === "after:workspace-agent-skill:integrity-audit") throw new Error("injected wiring failure");
      },
    })).rejects.toThrow("injected wiring failure");
    await expect(lstat(value.destination)).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);

  it("supports an explicit no-wire escape without creating local Paperflow state", async () => {
    const value = await fixture();
    const created = await freshInit({
      destination: value.destination,
      name: "No Wiring",
      packRoot,
      assayCli,
      assayEnv: value.env,
      skillRoots: [{ path: value.skillRoot, source: "fixture-installed" }],
      wireSkills: false,
    });
    expect(created.skillWiring).toEqual({ enabled: false, artifacts: [] });
    await expect(lstat(path.join(value.destination, ".paperflow"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(path.join(value.destination, ".agents"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);
});

function pathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

async function run(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; output: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { env: { ...process.env, ...env }, windowsHide: true });
    let output = "";
    child.stdout.on("data", (chunk) => { output += String(chunk); });
    child.stderr.on("data", (chunk) => { output += String(chunk); });
    child.once("error", reject);
    child.once("exit", (code) => resolvePromise({ code, output }));
  });
}
