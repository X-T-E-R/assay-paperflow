import { spawn } from "node:child_process";
import { cp, lstat, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";
import { testEnvironment } from "./test-environment.js";

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLI = path.join(REPO_ROOT, "dist", "cli.js");
const ASSAY_CLI = testEnvironment.assayCli();
const PACK_ROOT = testEnvironment.workflowPackRoot();
const INTEGRITY_AUDIT_ROOT = testEnvironment.integrityAuditRoot();
const roots: string[] = [];

afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

interface ProcessResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

async function runCli(args: readonly string[], env: NodeJS.ProcessEnv): Promise<ProcessResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.once("error", reject);
    child.once("exit", (code) => resolvePromise({ code, stdout, stderr }));
  });
}

describe.sequential("fresh built-CLI vertical", () => {
  it("uses public Assay init, read-only doctor, a named run, and compact cross-process resume", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "paperflow-built-cli-"));
    roots.push(parent);
    const home = path.join(parent, "home");
    const archetypes = path.join(home, ".assay", "archetypes");
    await mkdir(archetypes, { recursive: true });
    await cp(path.join(REPO_ROOT, "archetypes", "paperflow.yaml"), path.join(archetypes, "paperflow.yaml"));
    await cp(path.join(REPO_ROOT, "archetypes", "paperflow"), path.join(archetypes, "paperflow"), { recursive: true });
    const env = { USERPROFILE: home, HOME: home };
    const project = path.join(parent, "project");
    const installedSkills = path.join(parent, "installed", "skills");
    await mkdir(installedSkills, { recursive: true });
    await cp(INTEGRITY_AUDIT_ROOT, path.join(installedSkills, "integrity-audit"), { recursive: true });

    const help = await runCli(["--help"], env);
    expect(help, help.stderr).toMatchObject({ code: 0, stderr: "" });
    expect(help.stdout).not.toMatch(/^\s+(?:migrate|manifest)\b/mu);

    const initialized = await runCli([
      "init", project, "--name", "Fresh Vertical", "--pack-root", PACK_ROOT, "--assay-cli", ASSAY_CLI,
      "--skill-root", installedSkills,
    ], env);
    expect(initialized, initialized.stderr).toMatchObject({ code: 0, stderr: "" });
    const portable = await readFile(path.join(project, "ai4s.yaml"), "utf8");
    expect(portable).not.toMatch(/[A-Za-z]:\\/u);
    const wiredSkill = path.join(project, ".agents", "skills", "integrity-audit");
    expect((await lstat(wiredSkill)).isSymbolicLink()).toBe(true);
    await expect(lstat(path.join(project, ".paperflow", "local", "providers.lock.json"))).rejects.toMatchObject({ code: "ENOENT" });

    const wiringRegistry = path.join(project, ".paperflow", "local", "skill-wiring", "registry.json");
    const registryBeforeDoctor = await readFile(wiringRegistry);
    const skillDoctor = await runCli([
      "skills", "doctor", "--root", project, "--pack-root", PACK_ROOT,
      "--skill-root", installedSkills, "--json",
    ], env);
    expect(skillDoctor, skillDoctor.stderr).toMatchObject({ code: 0, stderr: "" });
    const skillDoctorView = JSON.parse(skillDoctor.stdout) as {
      providers: Array<{ providerId: string; adapter: string; availability: string; locator?: { value: string } }>;
    };
    expect(skillDoctorView.providers).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: "integrity-audit", adapter: "agent-skill", availability: "available" }),
    ]));
    expect(await readFile(wiringRegistry)).toEqual(registryBeforeDoctor);

    const doctor = await runCli(["doctor", "--root", project, "--pack-root", PACK_ROOT, "--skill-root", installedSkills, "--skip-install", "--json"], env);
    expect(doctor, doctor.stderr).toMatchObject({ code: 0, stderr: "" });
    const doctorView = JSON.parse(doctor.stdout) as { diagnostics: Array<{ code: string; severity: string }> };
    expect(doctorView.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "WORKSPACE_CONFIG_READY", severity: "info" }),
      expect.objectContaining({ code: "ASSAY_WORKSPACE_READY", severity: "info" }),
      expect.objectContaining({ code: "RUNTIME_CONFIG_READY", severity: "info" }),
    ]));
    expect(await readFile(wiringRegistry)).toEqual(registryBeforeDoctor);

    const created = await runCli([
      "run", "create", "--root", project, "--pack-root", PACK_ROOT,
      "--goal", "cross-process authority", "--deliverable", "report", "--initial-stage", "S0", "--activate",
    ], env);
    expect(created, created.stderr).toMatchObject({ code: 0, stderr: "" });
    const createdView = JSON.parse(created.stdout) as { run_id: string; revision: { seq: number; event_id: string } };

    const enterArgs = [
      "run", "enter", "--root", project, "--run", createdView.run_id,
      "--expected-revision", JSON.stringify(createdView.revision), "--stage", "S0", "--route", "initial",
    ];
    const entered = await runCli(enterArgs, env);
    expect(entered, entered.stderr).toMatchObject({ code: 0, stderr: "" });
    const enteredView = JSON.parse(entered.stdout) as { event: { event_id: string }; revision: { seq: number; event_id: string }; idempotent: boolean };

    // Model a lost first response at the public process boundary: the exact
    // command is retried from a new process with the original revision.
    const retried = await runCli(enterArgs, env);
    expect(retried, retried.stderr).toMatchObject({ code: 0, stderr: "" });
    const retriedView = JSON.parse(retried.stdout) as { event: { event_id: string }; revision: { seq: number; event_id: string }; idempotent: boolean };
    expect(retriedView).toMatchObject({
      event: { event_id: enteredView.event.event_id },
      revision: enteredView.revision,
      idempotent: true,
    });

    const resumed = await runCli(["resume", "--root", project, "--run", createdView.run_id, "--json"], env);
    expect(resumed, resumed.stderr).toMatchObject({ code: 0, stderr: "" });
    const resumeView = JSON.parse(resumed.stdout) as Record<string, unknown> & { revision: unknown; stage: { id: string; round: number } };
    expect(resumeView).toMatchObject({ run_id: createdView.run_id, revision: enteredView.revision, stage: { id: "S0", round: 1 } });

    const context = await runCli(["context", "--root", project, "--run", createdView.run_id, "--max-bytes", "4096", "--json"], env);
    expect(context, context.stderr).toMatchObject({ code: 0, stderr: "" });
    expect(Buffer.byteLength(context.stdout.trim(), "utf8")).toBeLessThanOrEqual(4096);
    const compact = JSON.parse(context.stdout) as Record<string, unknown>;
    expect(compact).toMatchObject({ schema: "paperflow.run-context/v1", run_id: createdView.run_id, revision: enteredView.revision });
    for (const excluded of ["events", "history", "locator", "argv", "providers.lock", "fingerprint_history"]) {
      expect(context.stdout).not.toContain(excluded);
    }
  }, 60_000);
});
