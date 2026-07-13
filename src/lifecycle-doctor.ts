import { access, readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { agentsCodexHostSnapshot, discoverProviders } from "./runtime/discovery.js";
import type { DiscoveryEvidence, DoctorDiagnostic, PackProviderPlan } from "./runtime/types.js";
import { findIncompleteMigrations } from "./migration.js";
import {
  inspectWorkspaceSkillWiring,
  type InstalledSkillRoot,
  type WorkspaceSkillWiringInspection,
} from "./workspace-skill-wiring.js";
import { loadConfig } from "./workspace.js";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function exists(target: string): Promise<boolean> {
  try { await access(target); return true; } catch { return false; }
}

async function launcherWorks(file: string): Promise<{ readonly ok: boolean; readonly detail: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [file, "--help"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let detail = "";
    child.stdout.on("data", (chunk) => { detail += String(chunk); });
    child.stderr.on("data", (chunk) => { detail += String(chunk); });
    child.once("error", (error) => resolvePromise({ ok: false, detail: error.message }));
    child.once("exit", (code) => resolvePromise({ ok: code === 0, detail: detail.slice(0, 1024) }));
  });
}

export interface InstallDoctorOptions {
  /** Test/embedding source checkout override; the CLI uses its own checkout. */
  readonly repoRoot?: string;
  readonly stateRoot?: string;
  readonly skillsTarget?: string;
  readonly archetypesTarget?: string;
}

export async function installDoctorDiagnostics(options: InstallDoctorOptions = {}): Promise<readonly DoctorDiagnostic[]> {
  const sourceRoot = path.resolve(options.repoRoot ?? repoRoot);
  const stateRoot = path.resolve(options.stateRoot ?? path.join(homedir(), ".paperflow", "install"));
  const skillsTarget = path.resolve(options.skillsTarget ?? path.join(homedir(), ".agents", "skills"));
  const archetypesTarget = path.resolve(options.archetypesTarget ?? path.join(homedir(), ".assay", "archetypes"));
  const moduleUrl = new URL("../scripts/managed-install.mjs", import.meta.url).href;
  const engine = await import(moduleUrl) as {
    inspectInstall(options: Record<string, unknown>): {
      registryPresent: boolean;
      registryFile: string;
      artifacts: readonly { id: string; destination: string; classification: string }[];
    };
  };
  const report = engine.inspectInstall({
    stateRoot,
    skillsTarget,
    archetypesTarget,
    skillSource: path.join(sourceRoot, "skills", "paperflow"),
    archetypeYamlSource: path.join(sourceRoot, "archetypes", "paperflow.yaml"),
    archetypeTreeSource: path.join(sourceRoot, "archetypes", "paperflow"),
  });
  const diagnostics: DoctorDiagnostic[] = [];
  const buildReady = await exists(path.join(sourceRoot, "dist", "cli.js"));
  diagnostics.push({
    code: buildReady ? "BUILD_READY" : "BUILD_MISSING",
    severity: buildReady ? "info" : "error",
    scope: "install",
    summary: buildReady ? "Built Paperflow CLI is present" : "Built Paperflow CLI is missing",
    evidence: { repoRoot: sourceRoot },
    ...(buildReady ? {} : { remediation: "Run pnpm build in the Paperflow checkout." }),
  });
  if (!report.registryPresent) {
    diagnostics.push({
      code: "INSTALL_REGISTRY_MISSING",
      severity: "warning",
      scope: "install",
      summary: "Managed install registry is absent",
      evidence: { registryFile: report.registryFile },
      remediation: "Preview scripts/install.mjs with temporary or intended machine targets before applying.",
    });
  }
  for (const artifact of report.artifacts) {
    const healthy = artifact.classification === "clean-managed";
    const code = `INSTALL_${artifact.classification.replace(/-/gu, "_").toUpperCase()}`;
    diagnostics.push({
      code,
      severity: healthy ? "info" : artifact.classification === "absent" ? "warning" : "error",
      scope: "install",
      summary: `${artifact.id} is ${artifact.classification}`,
      evidence: { destination: artifact.destination },
      ...(healthy ? {} : { remediation: artifact.classification.includes("managed") ? "Use the managed installer plan; unknown targets will remain untouched." : "Install this artifact into an absent target." }),
    });
  }
  const skill = report.artifacts.find((artifact) => artifact.id === "skill");
  if (skill?.classification === "clean-managed" && buildReady) {
    const launcher = await launcherWorks(path.join(skill.destination, "scripts", "paperflow.mjs"));
    diagnostics.push({
      code: launcher.ok ? "LAUNCHER_READY" : "LAUNCHER_FAILED",
      severity: launcher.ok ? "info" : "error",
      scope: "install",
      summary: launcher.ok ? "Installed realpath launcher reaches the built CLI" : "Installed launcher failed",
      evidence: { destination: skill.destination, detail: launcher.detail },
      ...(launcher.ok ? {} : { remediation: "Repair the managed skill link or build output without replacing an unknown target." }),
    });
  }
  return diagnostics;
}

export async function workspaceDoctorDiagnostics(rootInput: string): Promise<readonly DoctorDiagnostic[]> {
  const root = path.resolve(rootInput);
  const diagnostics: DoctorDiagnostic[] = [];
  if (!(await exists(path.join(root, "paperflow.yaml")))) {
    return [{
      code: "WORKSPACE_NOT_PAPERFLOW",
      severity: "error",
      scope: "workspace",
      summary: "paperflow.yaml is missing",
      evidence: { root },
      remediation: "Use 'paperflow init' for an absent destination; do not adopt this directory implicitly.",
    }];
  }
  try {
    const config = await loadConfig(root);
    const runtimeConfigPresent = await exists(path.join(root, "ai4s.yaml"));
    diagnostics.push({
      code: "WORKSPACE_CONFIG_READY",
      severity: "info",
      scope: "workspace",
      summary: "paperflow.yaml is valid",
      evidence: { project: config.project },
    });
    if (!config.roles.runtime || !config.roles.validator_receipts || !runtimeConfigPresent) {
      diagnostics.push({
        code: "WORKSPACE_LEGACY_CANDIDATE",
        severity: "warning",
        scope: "migration",
        summary: runtimeConfigPresent ? "Paperflow runtime roles are missing" : "Portable AI4S runtime config is missing",
        evidence: {
          runtime: config.roles.runtime ?? null,
          validatorReceipts: config.roles.validator_receipts ?? null,
          ai4sConfig: runtimeConfigPresent ? "present" : "missing",
        },
        remediation: "Run 'paperflow migrate --dry-run --pack-root <pack>' before applying.",
      });
    }
  } catch (error) {
    diagnostics.push({
      code: "WORKSPACE_CONFIG_INVALID",
      severity: "error",
      scope: "workspace",
      summary: error instanceof Error ? error.message : String(error),
      evidence: { file: path.join(root, "paperflow.yaml") },
    });
  }
  diagnostics.push({
    code: (await exists(path.join(root, ".assay", "manifest.json"))) ? "ASSAY_WORKSPACE_READY" : "ASSAY_WORKSPACE_MISSING",
    severity: (await exists(path.join(root, ".assay", "manifest.json"))) ? "info" : "warning",
    scope: "workspace",
    summary: (await exists(path.join(root, ".assay", "manifest.json"))) ? "Assay workspace manifest is present" : "Assay workspace manifest is missing",
    evidence: { root },
    ...((await exists(path.join(root, ".assay", "manifest.json"))) ? {} : { remediation: "Use Assay's public lifecycle command; Paperflow will not author .assay state." }),
  });
  try {
    const raw = await readFile(path.join(root, "ai4s.yaml"), "utf8");
    if (/(?:[A-Za-z]:\\|\\\\[^\s]+\\|\/(?:Users|home)\/)/u.test(raw)) {
      diagnostics.push({
        code: "PORTABLE_CONFIG_LOCAL_PATH",
        severity: "error",
        scope: "config",
        summary: "ai4s.yaml appears to contain a machine-local absolute path",
        evidence: { file: "ai4s.yaml" },
        remediation: "Keep provider/runtime paths only in machine-local registry or lock state.",
      });
    }
  } catch { /* The runtime config check reports missing/invalid ai4s.yaml. */ }
  try {
    for (const migration of await findIncompleteMigrations(root)) {
      diagnostics.push({
        code: "MIGRATION_INCOMPLETE",
        severity: "error",
        scope: "migration",
        summary: `Migration ${migration.migrationId} is incomplete`,
        evidence: { journalFile: migration.journalFile, lastError: migration.lastError ?? null },
        remediation: "Retry the same migration apply; Paperflow will recheck exact preimages and staged outputs.",
      });
    }
  } catch (error) {
    diagnostics.push({
      code: "MIGRATION_JOURNAL_INVALID",
      severity: "error",
      scope: "migration",
      summary: error instanceof Error ? error.message : String(error),
      evidence: {},
    });
  }
  return diagnostics;
}

export interface WorkspaceSkillDoctorOptions {
  readonly workspaceRoot: string;
  readonly packPlan: PackProviderPlan;
  readonly installedSkillRoots: readonly InstalledSkillRoot[];
  readonly pathValue?: string;
}

export interface WorkspaceSkillDoctorReport {
  readonly schema: "paperflow.workspace-skill-doctor/v1";
  readonly workspaceRoot: string;
  readonly wiring: WorkspaceSkillWiringInspection;
  readonly providers: readonly DiscoveryEvidence[];
  readonly diagnostics: readonly DoctorDiagnostic[];
}

/** Read-only workspace exposure inspection. It never creates the local wiring registry. */
export async function workspaceSkillDoctor(
  options: WorkspaceSkillDoctorOptions,
): Promise<WorkspaceSkillDoctorReport> {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const wiring = await inspectWorkspaceSkillWiring({
    workspaceRoot,
    packPlan: options.packPlan,
    installedSkillRoots: options.installedSkillRoots,
  });
  const providers = await discoverProviders(options.packPlan, {
    host: agentsCodexHostSnapshot(),
    skillRoots: [
      { path: path.join(workspaceRoot, ".agents", "skills"), source: "workspace-agents-skills" },
      { path: path.join(workspaceRoot, ".codex", "skills"), source: "workspace-codex-skills" },
    ],
    pathValue: options.pathValue ?? process.env.PATH ?? "",
  });
  const diagnostics: DoctorDiagnostic[] = [];
  diagnostics.push({
    code: wiring.registryPresent ? "WORKSPACE_SKILL_REGISTRY_PRESENT" : "WORKSPACE_SKILL_REGISTRY_MISSING",
    severity: wiring.registryPresent ? "info" : "warning",
    scope: "workspace",
    summary: wiring.registryPresent
      ? "Workspace skill wiring registry is present"
      : "Workspace skill wiring registry is absent",
    evidence: { registryFile: wiring.registryFile },
  });
  for (const artifact of wiring.artifacts) {
    const healthy = artifact.classification === "clean-managed";
    diagnostics.push({
      code: `WORKSPACE_SKILL_${artifact.classification.replace(/-/gu, "_").toUpperCase()}`,
      severity: healthy ? "info" : artifact.classification === "absent" ? "warning" : "error",
      scope: "workspace",
      providerId: artifact.providerId,
      summary: `${artifact.providerId} workspace projection is ${artifact.classification}`,
      evidence: { destination: artifact.destination, expectedTarget: artifact.expectedTarget },
      ...(healthy ? {} : { remediation: "Preview 'paperflow skills wire' and apply only a conflict-free managed plan." }),
    });
    if (artifact.registryDrift) {
      diagnostics.push({
        code: "WORKSPACE_SKILL_REGISTRY_DRIFT",
        severity: "warning",
        scope: "workspace",
        providerId: artifact.providerId,
        summary: `${artifact.providerId} remains registry-owned but is no longer in the current wiring plan`,
        evidence: { destination: artifact.destination, expectedTarget: artifact.expectedTarget },
        remediation: "Restore the installed provider source or preview 'paperflow skills unwire'; only clean registry-proven links can be removed.",
      });
    }
    if (artifact.canonicalTargetMismatch) {
      diagnostics.push({
        code: "WORKSPACE_SKILL_CANONICAL_TARGET_MISMATCH",
        severity: "error",
        scope: "workspace",
        providerId: artifact.providerId,
        summary: `${artifact.providerId} resolves to a different canonical target`,
        evidence: { destination: artifact.destination, expectedTarget: artifact.expectedTarget },
        remediation: "Do not replace the target generically; preview managed wiring and repair only registry-proven broken links.",
      });
    }
  }
  for (const provider of providers) {
    diagnostics.push({
      code: provider.reasonCode,
      severity: provider.availability === "available"
        ? "info"
        : provider.availability === "ambiguous"
          ? "error"
          : "warning",
      scope: "discovery",
      providerId: provider.providerId,
      summary: `${provider.providerId} (${provider.adapter}) is ${provider.availability}`,
      evidence: {
        adapter: provider.adapter,
        source: provider.source,
        availability: provider.availability,
        ...(provider.locator ? { locator: provider.locator } : {}),
      },
    });
  }
  return {
    schema: "paperflow.workspace-skill-doctor/v1",
    workspaceRoot,
    wiring,
    providers,
    diagnostics,
  };
}
