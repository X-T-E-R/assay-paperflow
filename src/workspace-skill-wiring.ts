import { realpath, stat } from "node:fs/promises";
import path from "node:path";

import {
  agentsCodexHostSnapshot,
  discoverProviders,
} from "./runtime/discovery.js";
import type {
  HostProviderAdvertisement,
  PackProviderPlan,
} from "./runtime/types.js";

const PLAN_SCHEMA = "paperflow.workspace-skill-wiring-plan/v1" as const;
const INSPECTION_SCHEMA = "paperflow.workspace-skill-wiring-inspection/v1" as const;
const PROVIDER_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;

export interface InstalledSkillRoot {
  readonly path: string;
  readonly source: string;
}

export interface WorkspaceSkillWiringOptions {
  readonly workspaceRoot: string;
  readonly packPlan: PackProviderPlan;
  /** Explicit machine-local roots. Workspace-local roots are always excluded. */
  readonly installedSkillRoots: readonly InstalledSkillRoot[];
  readonly advertisements?: readonly HostProviderAdvertisement[];
  readonly repairManaged?: boolean;
}

export type WorkspaceSkillClassification =
  | "absent"
  | "clean-managed"
  | "broken-managed"
  | "modified-managed"
  | "broken-unmanaged"
  | "unmanaged-existing";

export type WorkspaceSkillAction = "create" | "keep" | "update" | "repair" | "remove" | "skip";

export interface WorkspaceSkillArtifactPlan {
  readonly providerId: string;
  readonly destination: string;
  readonly expectedTarget: string;
  readonly classification: WorkspaceSkillClassification;
  readonly action: WorkspaceSkillAction;
}

export interface WorkspaceSkillConflict {
  readonly providerId: string;
  readonly destination: string;
  readonly classification: Exclude<WorkspaceSkillClassification, "absent" | "clean-managed">;
  readonly code:
    | "BROKEN_MANAGED_REQUIRES_REPAIR"
    | "MODIFIED_MANAGED_REFUSED"
    | "UNMANAGED_TARGET_REFUSED"
    | "REGISTRY_TARGET_NOT_CLEAN";
}

export interface WorkspaceSkillWiringPlan {
  readonly schema: typeof PLAN_SCHEMA;
  readonly operation: "wire" | "unwire";
  readonly workspaceRoot: string;
  readonly pack: { readonly id: string; readonly version: string } | null;
  readonly registryFile: string;
  readonly artifacts: readonly WorkspaceSkillArtifactPlan[];
  readonly conflicts: readonly WorkspaceSkillConflict[];
}

export interface WorkspaceSkillWiringInspection {
  readonly schema: typeof INSPECTION_SCHEMA;
  readonly workspaceRoot: string;
  readonly registryFile: string;
  readonly registryPresent: boolean;
  readonly artifacts: readonly (Omit<WorkspaceSkillArtifactPlan, "action"> & {
    /** Registry ownership exists for an artifact that is no longer desired/discoverable. */
    readonly registryDrift: boolean;
    /** The observed target does not resolve to the currently intended target. */
    readonly canonicalTargetMismatch: boolean;
  })[];
}

export interface WorkspaceSkillApplyOptions {
  /** A bounded test seam; production callers should omit it. */
  readonly faultInjection?: (point: string) => void;
}

export interface WorkspaceSkillApplyResult {
  readonly changed: readonly string[];
  readonly registryFile: string;
  readonly operationId: string | null;
  readonly conflicts: readonly WorkspaceSkillConflict[];
}

interface EngineArtifact {
  readonly id: string;
  readonly kind: "workspace-skill-link";
  readonly providerId: string;
  readonly source: string;
  readonly destination: string;
  readonly expectedTarget: string;
  readonly canonicalTarget: string | null;
  readonly classification: WorkspaceSkillClassification;
  readonly action: WorkspaceSkillAction;
}

interface EngineRegistry {
  readonly operation?: { readonly id?: string };
  readonly pack?: { readonly id: string; readonly version: string };
}

interface EnginePlan {
  readonly profile: "workspace-skill-wiring";
  readonly registryFile: string;
  readonly registry: EngineRegistry | null;
  readonly artifacts: readonly EngineArtifact[];
}

interface ManagedEngine {
  planManagedArtifacts(options: Record<string, unknown>): EnginePlan;
  planManagedRemoval(options: Record<string, unknown>): EnginePlan;
  applyManagedPlan(
    plan: EnginePlan,
    options: Record<string, unknown>,
  ): { readonly changed: readonly string[]; readonly registryFile: string; readonly operationId: string | null };
}

const enginePlans = new WeakMap<WorkspaceSkillWiringPlan, { plan: EnginePlan; stateRoot: string }>();

async function managedEngine(): Promise<ManagedEngine> {
  const url = new URL("../scripts/managed-artifacts.mjs", import.meta.url).href;
  return import(url) as Promise<ManagedEngine>;
}

function absolute(value: string): string {
  return path.resolve(value);
}

async function canonicalRoot(value: string): Promise<string> {
  const lexical = absolute(value);
  try { return await realpath(lexical); } catch { return lexical; }
}

function pathKey(value: string): string {
  const resolved = absolute(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function pathInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function validatePackPlan(plan: PackProviderPlan): void {
  if (
    plan.normalizedSchemaVersion !== 1 ||
    typeof plan.pack?.id !== "string" ||
    plan.pack.id === "" ||
    typeof plan.pack.version !== "string" ||
    plan.pack.version === "" ||
    !Array.isArray(plan.requirements)
  ) throw new Error("workspace wiring requires a validated exact pack provider plan");
  for (const requirement of plan.requirements) {
    for (const providerId of [...requirement.providers.preferred, ...requirement.providers.alternatives]) {
      if (!PROVIDER_ID.test(providerId)) throw new Error(`pack declares invalid provider id: ${providerId}`);
    }
  }
}

async function canonicalSkillRoots(
  workspaceRoot: string,
  roots: readonly InstalledSkillRoot[],
): Promise<InstalledSkillRoot[]> {
  const protectedRoots = [
    path.join(workspaceRoot, ".agents"),
    path.join(workspaceRoot, ".codex"),
  ].map(absolute);
  const result = new Map<string, InstalledSkillRoot>();
  for (const root of roots) {
    if (typeof root.path !== "string" || typeof root.source !== "string" || root.source === "") {
      throw new Error("installed skill roots require path and source");
    }
    const lexical = absolute(root.path);
    let canonical = lexical;
    try { canonical = await realpath(lexical); } catch { /* Discovery reports missing roots by omission. */ }
    if (protectedRoots.some((protectedRoot) => pathInside(protectedRoot, lexical) || pathInside(protectedRoot, canonical))) {
      continue;
    }
    result.set(pathKey(canonical), { path: canonical, source: root.source });
  }
  return [...result.values()].sort((left, right) =>
    left.source.localeCompare(right.source) || left.path.localeCompare(right.path),
  );
}

function providerIds(plan: PackProviderPlan): string[] {
  return [...new Set(plan.requirements.flatMap((requirement) => [
    ...requirement.providers.preferred,
    ...requirement.providers.alternatives,
  ]))].sort();
}

async function workspaceArtifacts(options: WorkspaceSkillWiringOptions): Promise<readonly Record<string, unknown>[]> {
  validatePackPlan(options.packPlan);
  const workspaceRoot = await canonicalRoot(options.workspaceRoot);
  const roots = await canonicalSkillRoots(workspaceRoot, options.installedSkillRoots);
  const evidence = await discoverProviders(options.packPlan, {
    host: agentsCodexHostSnapshot(),
    skillRoots: roots,
    advertisements: options.advertisements ?? [],
    pathValue: "",
  });
  const declared = new Set(providerIds(options.packPlan));
  const destinationRoot = path.join(workspaceRoot, ".agents", "skills");
  const artifacts: Record<string, unknown>[] = [];
  for (const item of evidence) {
    if (item.adapter !== "agent-skill") continue;
    if (!declared.has(item.providerId)) throw new Error(`discovery returned undeclared provider: ${item.providerId}`);
    if (item.availability === "ambiguous") throw new Error(`ambiguous installed Agent Skill provider: ${item.providerId}`);
    if (item.availability !== "available" || item.locator?.kind !== "realpath") continue;
    const target = await realpath(item.locator.value);
    const targetInfo = await stat(target);
    if (!targetInfo.isDirectory()) throw new Error(`Agent Skill provider is not a directory: ${item.providerId}`);
    if ([path.join(workspaceRoot, ".agents"), path.join(workspaceRoot, ".codex")]
      .some((protectedRoot) => pathInside(protectedRoot, target))) {
      throw new Error(`workspace-local Agent Skill cannot be used as wiring source: ${item.providerId}`);
    }
    artifacts.push({
      id: `workspace-agent-skill:${item.providerId}`,
      kind: "workspace-skill-link",
      providerId: item.providerId,
      source: target,
      destination: path.join(destinationRoot, item.providerId),
      expectedTarget: target,
    });
  }
  return artifacts.sort((left, right) => String(left.providerId).localeCompare(String(right.providerId)));
}

function conflictFor(item: EngineArtifact, unwire = false): WorkspaceSkillConflict | null {
  if (item.action !== "skip") return null;
  if (item.classification === "broken-managed") {
    return {
      providerId: item.providerId,
      destination: item.destination,
      classification: item.classification,
      code: unwire ? "REGISTRY_TARGET_NOT_CLEAN" : "BROKEN_MANAGED_REQUIRES_REPAIR",
    };
  }
  if (item.classification === "modified-managed") {
    return {
      providerId: item.providerId,
      destination: item.destination,
      classification: item.classification,
      code: unwire ? "REGISTRY_TARGET_NOT_CLEAN" : "MODIFIED_MANAGED_REFUSED",
    };
  }
  if (item.classification === "broken-unmanaged" || item.classification === "unmanaged-existing") {
    return {
      providerId: item.providerId,
      destination: item.destination,
      classification: item.classification,
      code: unwire ? "REGISTRY_TARGET_NOT_CLEAN" : "UNMANAGED_TARGET_REFUSED",
    };
  }
  return null;
}

function publicArtifacts(plan: EnginePlan): WorkspaceSkillArtifactPlan[] {
  return plan.artifacts.map((item) => ({
    providerId: item.providerId,
    destination: item.destination,
    expectedTarget: item.expectedTarget,
    classification: item.classification,
    action: item.action,
  }));
}

function publicPlan(
  operation: "wire" | "unwire",
  workspaceRoot: string,
  pack: WorkspaceSkillWiringPlan["pack"],
  enginePlan: EnginePlan,
): WorkspaceSkillWiringPlan {
  const plan: WorkspaceSkillWiringPlan = {
    schema: PLAN_SCHEMA,
    operation,
    workspaceRoot,
    pack,
    registryFile: enginePlan.registryFile,
    artifacts: publicArtifacts(enginePlan),
    conflicts: enginePlan.artifacts
      .map((item) => conflictFor(item, operation === "unwire"))
      .filter((item): item is WorkspaceSkillConflict => item !== null),
  };
  enginePlans.set(plan, { plan: enginePlan, stateRoot: path.dirname(enginePlan.registryFile) });
  return plan;
}

export async function planWorkspaceSkillWiring(
  options: WorkspaceSkillWiringOptions,
): Promise<WorkspaceSkillWiringPlan> {
  const workspaceRoot = await canonicalRoot(options.workspaceRoot);
  const registryFile = path.join(
    workspaceRoot,
    ".paperflow",
    "local",
    "skill-wiring",
    "registry.json",
  );
  const engine = await managedEngine();
  const plan = engine.planManagedArtifacts({
    profile: "workspace-skill-wiring",
    registryFile,
    owner: { id: options.packPlan.pack.id, version: options.packPlan.pack.version },
    artifacts: await workspaceArtifacts({ ...options, workspaceRoot }),
    repairManaged: options.repairManaged ?? false,
    replaceModifiedManaged: false,
  });
  return publicPlan(
    "wire",
    workspaceRoot,
    { id: options.packPlan.pack.id, version: options.packPlan.pack.version },
    plan,
  );
}

export async function applyWorkspaceSkillWiring(
  plan: WorkspaceSkillWiringPlan,
  options: WorkspaceSkillApplyOptions = {},
): Promise<WorkspaceSkillApplyResult> {
  if (plan.schema !== PLAN_SCHEMA || plan.operation !== "wire") throw new Error("invalid workspace wiring plan");
  if (plan.conflicts.length > 0) throw new Error(`workspace skill wiring refused ${plan.conflicts.length} conflict(s)`);
  const captured = enginePlans.get(plan);
  if (!captured) throw new Error("workspace wiring plan was not created by this process");
  const engine = await managedEngine();
  const result = engine.applyManagedPlan(captured.plan, {
    stateRoot: captured.stateRoot,
    build: false,
    faultInjection: options.faultInjection,
  });
  return { ...result, conflicts: plan.conflicts };
}

export async function planWorkspaceSkillUnwire(workspaceRootInput: string): Promise<WorkspaceSkillWiringPlan> {
  const workspaceRoot = await canonicalRoot(workspaceRootInput);
  const registryFile = path.join(workspaceRoot, ".paperflow", "local", "skill-wiring", "registry.json");
  const engine = await managedEngine();
  const plan = engine.planManagedRemoval({ profile: "workspace-skill-wiring", registryFile });
  return publicPlan("unwire", workspaceRoot, plan.registry?.pack ?? null, plan);
}

export async function applyWorkspaceSkillUnwire(
  plan: WorkspaceSkillWiringPlan,
  options: WorkspaceSkillApplyOptions = {},
): Promise<WorkspaceSkillApplyResult> {
  if (plan.schema !== PLAN_SCHEMA || plan.operation !== "unwire") throw new Error("invalid workspace unwire plan");
  const captured = enginePlans.get(plan);
  if (!captured) throw new Error("workspace unwire plan was not created by this process");
  const engine = await managedEngine();
  const result = engine.applyManagedPlan(captured.plan, {
    stateRoot: captured.stateRoot,
    build: false,
    faultInjection: options.faultInjection,
  });
  return { ...result, conflicts: plan.conflicts };
}

export async function inspectWorkspaceSkillWiring(
  options: WorkspaceSkillWiringOptions,
): Promise<WorkspaceSkillWiringInspection> {
  const planned = await planWorkspaceSkillWiring({ ...options, repairManaged: false });
  const captured = enginePlans.get(planned);
  if (!captured) throw new Error("workspace inspection plan was not retained");
  const engine = await managedEngine();
  const registryPlan = engine.planManagedRemoval({
    profile: "workspace-skill-wiring",
    registryFile: planned.registryFile,
  });
  const desiredByDestination = new Map(captured.plan.artifacts.map((item) => [pathKey(item.destination), { item, desired: true }]));
  for (const item of registryPlan.artifacts) {
    if (!desiredByDestination.has(pathKey(item.destination))) {
      desiredByDestination.set(pathKey(item.destination), { item, desired: false });
    }
  }
  const artifacts = [...desiredByDestination.values()]
    .sort((left, right) => left.item.providerId.localeCompare(right.item.providerId))
    .map(({ item, desired }) => ({
      providerId: item.providerId,
      destination: item.destination,
      expectedTarget: item.expectedTarget,
      classification: item.classification,
      registryDrift: !desired,
      canonicalTargetMismatch: item.canonicalTarget !== null && pathKey(item.canonicalTarget) !== pathKey(item.expectedTarget),
    }));
  return {
    schema: INSPECTION_SCHEMA,
    workspaceRoot: planned.workspaceRoot,
    registryFile: planned.registryFile,
    registryPresent: captured.plan.registry !== null,
    artifacts,
  };
}
