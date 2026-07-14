import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { stringify } from "yaml";

import { PaperflowError } from "./errors.js";
import { loadRuntimeConfig } from "./runtime/config.js";
import { standardSkillRoots } from "./runtime/discovery.js";
import { atomicReplaceFile } from "./runtime/internal.js";
import { loadExactWorkflowPack } from "./runtime/pack.js";
import type { ExactWorkflowPackView } from "./runtime/types.js";
import {
  applyWorkspaceSkillWiring,
  planWorkspaceSkillWiring,
  type InstalledSkillRoot,
  type WorkspaceSkillApplyOptions,
  type WorkspaceSkillWiringPlan,
} from "./workspace-skill-wiring.js";
import { loadConfig } from "./workspace.js";

export const LOCAL_STATE_IGNORE = ".paperflow/local/";
export const DEFAULT_RUNTIME_ROLE = "evidence/runtime";
export const DEFAULT_RECEIPTS_ROLE = "evidence/audit/receipts";

async function pathState(target: string): Promise<"absent" | "empty" | "non-empty"> {
  try {
    const value = await lstat(target);
    if (!value.isDirectory()) return "non-empty";
    const { readdir } = await import("node:fs/promises");
    return (await readdir(target)).length === 0 ? "empty" : "non-empty";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw error;
  }
}

export function runtimeConfigDocument(pack: ExactWorkflowPackView): string {
  return stringify({
    schema: 1,
    pack: { id: pack.pinned.id, version: pack.pinned.version },
    context_profile: pack.runTopology.contextProfiles[0]?.id ?? "compact-v1",
    policy: { autonomy: "standard", evidence: "publication", observability: "compact" },
    bindings: {},
  }, { lineWidth: 0 });
}

async function bootstrapFresh(root: string, pack: ExactWorkflowPackView): Promise<void> {
  const config = await loadConfig(root);
  if (config.roles.runtime !== DEFAULT_RUNTIME_ROLE || config.roles.validator_receipts !== DEFAULT_RECEIPTS_ROLE) {
    throw new PaperflowError(
      "BOOTSTRAP_INVALID",
      `Installed paperflow archetype must declare runtime=${DEFAULT_RUNTIME_ROLE} and validator_receipts=${DEFAULT_RECEIPTS_ROLE}`,
    );
  }
  const ai4sFile = path.join(root, "ai4s.yaml");
  await writeFile(ai4sFile, runtimeConfigDocument(pack), { encoding: "utf8", flag: "wx" });
  const ignoreFile = path.join(root, ".gitignore");
  let existing = "";
  try { existing = await readFile(ignoreFile, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const lines = existing.split(/\r?\n/u).filter(Boolean);
  if (!lines.includes(LOCAL_STATE_IGNORE)) {
    const next = `${existing}${existing && !existing.endsWith("\n") ? "\n" : ""}${LOCAL_STATE_IGNORE}\n`;
    await atomicReplaceFile(ignoreFile, next, { temporaryPrefix: ".paperflow-ignore" });
  }
  await loadRuntimeConfig(root, pack.providerPlan);
  if ((await pathState(path.join(root, ".assay", "manifest.json"))) === "absent") {
    throw new PaperflowError("ASSAY_INIT_FAILED", "Assay did not publish its workspace manifest in staging");
  }
}

function assayInvocation(assayCli: string, args: readonly string[]): { command: string; args: string[] } {
  return assayCli.endsWith(".mjs") || assayCli.endsWith(".js")
    ? { command: process.execPath, args: [assayCli, ...args] }
    : { command: assayCli, args: [...args] };
}

async function runAssay(assayCli: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const invocation = assayInvocation(assayCli, args);
  return new Promise<string>((resolvePromise, reject) => {
    const child = spawn(invocation.command, invocation.args, {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.once("error", (error) => reject(new PaperflowError("ASSAY_UNAVAILABLE", `Cannot invoke Assay: ${error.message}`)));
    child.once("exit", (code) => {
      if (code === 0) resolvePromise(stdout);
      else reject(new PaperflowError("ASSAY_INIT_FAILED", `Assay init failed (${code ?? "signal"})`, { stdout, stderr }));
    });
  });
}

async function validateAssayArchetype(assayCli: string, root: string, env?: NodeJS.ProcessEnv): Promise<void> {
  const output = await runAssay(assayCli, ["archetype", "list", "--root", root, "--json"], env);
  let values: unknown;
  try { values = JSON.parse(output) as unknown; } catch {
    throw new PaperflowError("ASSAY_UNAVAILABLE", "Assay archetype list did not return JSON");
  }
  if (!Array.isArray(values) || !values.some((entry) => entry && typeof entry === "object" && (entry as { name?: unknown }).name === "paperflow")) {
    throw new PaperflowError("BOOTSTRAP_INVALID", "Installed Assay archetypes do not include 'paperflow'");
  }
}

export interface FreshInitOptions {
  readonly destination: string;
  readonly name: string;
  readonly packRoot: string;
  readonly assayCli: string;
  readonly dryRun?: boolean;
  /** Explicit machine-local Agent Skill roots. Production defaults to user roots only. */
  readonly skillRoots?: readonly InstalledSkillRoot[];
  readonly wireSkills?: boolean;
  readonly assayEnv?: NodeJS.ProcessEnv;
  readonly faultInjection?: (point: "before-publish") => void | Promise<void>;
  /** Bounded integration-test seam forwarded to the shared wiring transaction. */
  readonly wiringFaultInjection?: WorkspaceSkillApplyOptions["faultInjection"];
}

export interface FreshInitResult {
  readonly destination: string;
  readonly state: "planned" | "created";
  readonly assayCommand: readonly string[];
  readonly pack: { readonly id: string; readonly version: string };
  readonly skillWiring: {
    readonly enabled: boolean;
    readonly artifacts: readonly {
      readonly providerId: string;
      readonly destination: string;
      readonly action: string;
    }[];
  };
}

function userSkillRoots(workspaceRoot: string): readonly InstalledSkillRoot[] {
  return standardSkillRoots(workspaceRoot).filter((root) => root.source.startsWith("user-"));
}

async function initWiringPlan(
  destination: string,
  pack: ExactWorkflowPackView,
  options: FreshInitOptions,
): Promise<WorkspaceSkillWiringPlan | null> {
  if (options.wireSkills === false) return null;
  return planWorkspaceSkillWiring({
    workspaceRoot: destination,
    packPlan: pack.providerPlan,
    installedSkillRoots: options.skillRoots ?? userSkillRoots(destination),
  });
}

async function removeInitOwnedDestination(
  destination: string,
  markerFile: string,
  nonce: string,
): Promise<boolean> {
  try {
    if ((await readFile(markerFile, "utf8")) !== nonce) return false;
    await rm(destination, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/** Assay-aware same-volume fresh initialization. The requested path is published once. */
export async function freshInit(options: FreshInitOptions): Promise<FreshInitResult> {
  const destination = path.resolve(options.destination);
  const state = await pathState(destination);
  if (state !== "absent") {
    const paperflow = await pathState(path.join(destination, "paperflow.yaml"));
    const guidance = paperflow !== "absent"
      ? "Existing Paperflow directories are not adopted or modified; create a current-schema workspace at an absent destination with 'paperflow init'."
      : "Choose an absent destination; Paperflow never adopts or overwrites an existing path.";
    throw new PaperflowError("INIT_DESTINATION_EXISTS", `${destination} is ${state}. ${guidance}`);
  }
  const pack = await loadExactWorkflowPack(options.packRoot);
  const wiringPlan = await initWiringPlan(destination, pack, options);
  const assayArgs = ["init", destination, "--name", options.name, "--archetype", "paperflow", "--no-track"];
  const result: FreshInitResult = {
    destination,
    state: options.dryRun ? "planned" : "created",
    assayCommand: [options.assayCli, ...assayArgs],
    pack: { id: pack.pinned.id, version: pack.pinned.version },
    skillWiring: {
      enabled: wiringPlan !== null,
      artifacts: wiringPlan?.artifacts.map((artifact) => ({
        providerId: artifact.providerId,
        destination: artifact.destination,
        action: artifact.action,
      })) ?? [],
    },
  };
  await validateAssayArchetype(options.assayCli, path.dirname(destination), options.assayEnv);
  if (options.dryRun) return result;

  await mkdir(path.dirname(destination), { recursive: true });
  const nonce = randomUUID();
  const staging = path.join(path.dirname(destination), `.${path.basename(destination)}.paperflow-init.${nonce}.tmp`);
  const markerName = `.paperflow-init-ownership.${nonce}`;
  const stagingMarker = path.join(staging, markerName);
  const destinationMarker = path.join(destination, markerName);
  try {
    const stagingArgs = ["init", staging, "--name", options.name, "--archetype", "paperflow", "--no-track"];
    await runAssay(options.assayCli, stagingArgs, options.assayEnv);
    await bootstrapFresh(staging, pack);
    if (wiringPlan) await writeFile(stagingMarker, nonce, { encoding: "utf8", flag: "wx" });
    await options.faultInjection?.("before-publish");
    if ((await pathState(destination)) !== "absent") {
      throw new PaperflowError("INIT_DESTINATION_EXISTS", "Destination appeared before atomic publish");
    }
    await rename(staging, destination);
    if (wiringPlan) {
      try {
        await applyWorkspaceSkillWiring(wiringPlan, {
          ...(options.wiringFaultInjection ? { faultInjection: options.wiringFaultInjection } : {}),
        });
        await rm(destinationMarker, { force: true });
      } catch (error) {
        const removed = await removeInitOwnedDestination(destination, destinationMarker, nonce);
        if (!removed) {
          throw new PaperflowError(
            "INIT_ROLLBACK_UNPROVEN",
            "Workspace skill wiring failed and init ownership could not be proven for destination cleanup",
            { destination, cause: error instanceof Error ? error.message : String(error) },
          );
        }
        throw error;
      }
    }
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return result;
}
