import { copyFile, mkdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";

import { Ajv } from "ajv";
import { parse } from "yaml";

import { PaperflowError } from "../errors.js";
import { sha256 } from "../util.js";
import { resolveRole } from "../workspace.js";
import { isPortableRelativePath, isRecord, pathInside } from "./internal.js";
import type {
  ExactWorkflowPackView,
  ExactRunTopology,
  PackProviderPlan,
  SlotProviderRequirement,
} from "./types.js";

export interface PinnedPackRef {
  readonly id: string;
  readonly version: string;
  readonly closure_fingerprint: string;
}

export interface ExactPackRepository {
  loadExact(ref: PinnedPackRef): Promise<ExactWorkflowPackView>;
  retain(view: ExactWorkflowPackView): Promise<void>;
}

export const PAPERFLOW_PACK_API = 1;
export const SUPPORTED_DESCRIPTOR_SCHEMA = "ai4s.workflow-pack/v1";
export const SUPPORTED_PROVIDER_REGISTRY_VERSION = 4;

async function confinedFile(root: string, relative: unknown, label: string): Promise<string> {
  if (typeof relative !== "string" || !isPortableRelativePath(relative)) {
    throw new PaperflowError("PACK_REFERENCE_UNSAFE", `${label} must be a portable pack-relative path`);
  }
  const candidate = path.resolve(root, relative);
  if (!pathInside(root, candidate)) {
    throw new PaperflowError("PACK_REFERENCE_UNSAFE", `${label} escapes the pack root`);
  }
  let resolved: string;
  try {
    resolved = await realpath(candidate);
  } catch (error) {
    throw new PaperflowError("PACK_INVALID", `Cannot read ${label}`, { cause: String(error) });
  }
  if (!pathInside(root, resolved)) {
    throw new PaperflowError("PACK_REFERENCE_UNSAFE", `${label} resolves outside the pack root`);
  }
  return resolved;
}

async function readYaml(file: string): Promise<unknown> {
  try {
    return parse(await readFile(file, "utf8")) as unknown;
  } catch (error) {
    throw new PaperflowError("PACK_INVALID", `Cannot parse ${file}`, { cause: String(error) });
  }
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as unknown;
  } catch (error) {
    throw new PaperflowError("PACK_INVALID", `Cannot parse schema ${file}`, { cause: String(error) });
  }
}

function schemaRef(value: unknown, location: string): { path: string; id: string } {
  if (!isRecord(value) || typeof value.path !== "string" || typeof value.id !== "string") {
    throw new PaperflowError("PACK_INVALID", `${location} must contain path and id`);
  }
  return { path: value.path, id: value.id };
}

function validationError(label: string, errors: unknown): PaperflowError {
  return new PaperflowError("PACK_SCHEMA_INVALID", `${label} does not satisfy its declared schema`, {
    errors,
  });
}

function referencedPaths(descriptor: Record<string, unknown>): readonly string[] {
  const registries = descriptor.registries as { slots: { path: string; schema: { path: string } } };
  const schemas = descriptor.schemas as Record<string, { path: string }>;
  const contracts = descriptor.contracts as Record<string, { path: string }>;
  return [...new Set([
    "workflow-pack.yaml",
    registries.slots.path,
    registries.slots.schema.path,
    ...Object.values(schemas).map((entry) => entry.path),
    ...Object.values(contracts).map((entry) => entry.path),
  ])].sort();
}

async function closureFingerprint(
  root: string,
  descriptor: Record<string, unknown>,
): Promise<{
  fingerprint: string;
  manifest: ExactWorkflowPackView["closureManifest"];
}> {
  const frames: Buffer[] = [];
  const manifest: Array<{ path: string; bytes: number; sha256: string }> = [];
  for (const relative of referencedPaths(descriptor)) {
    const file = await confinedFile(root, relative, `descriptor reference '${relative}'`);
    const relativeBytes = Buffer.from(relative, "utf8");
    const content = await readFile(file);
    const pathLength = Buffer.alloc(4);
    pathLength.writeUInt32BE(relativeBytes.length);
    const contentLength = Buffer.alloc(8);
    contentLength.writeBigUInt64BE(BigInt(content.length));
    frames.push(pathLength, relativeBytes, contentLength, content);
    manifest.push({ path: relative, bytes: content.length, sha256: sha256(content) });
  }
  return { fingerprint: sha256(Buffer.concat(frames)), manifest };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

function projectRunTopology(
  descriptor: Record<string, unknown>,
  slots: { version: number; slots: Array<Record<string, unknown>> },
): ExactRunTopology {
  const stages = descriptor.stages as Array<{
    id: ExactRunTopology["stages"][number]["id"];
    exit_gate: string | null;
    skippable: boolean;
    contract: { document: string };
  }>;
  const gates = descriptor.gates as Array<{
    id: string;
    allow_degraded: boolean;
    contract: { document: string };
    required_roles: string[];
    upstream_dependencies: Array<{
      gate: string;
      applicable_when: string;
      required_status: "pass" | "pass-or-degraded";
    }>;
    checks: Array<{ id: string; applicable_when: string; repair_stages: ExactRunTopology["stages"][number]["id"][] }>;
  }>;
  const routes = (descriptor.routes as {
    reentry: Array<{ id: string; from: ExactRunTopology["stages"][number]["id"]; to: ExactRunTopology["stages"][number]["id"] }>;
  }).reentry;
  const invalidation = descriptor.invalidation as Array<{
    id: string;
    artifact_roles: string[];
    stale_gates: string[];
    required_reentry: ExactRunTopology["stages"][number]["id"][];
    conditional_reentry: Array<{
      stage: ExactRunTopology["stages"][number]["id"];
      applicable_when: string;
    }>;
  }>;
  const profiles = (descriptor.context as {
    profiles: Array<{ id: string; required: string[]; default_excluded: string[] }>;
  }).profiles;
  return {
    stages: stages.map((stage) => ({
      id: stage.id,
      exitGate: stage.exit_gate,
      skippable: stage.skippable,
      contractRef: stage.contract.document,
    })),
    gates: gates.map((gate) => ({
      id: gate.id,
      allowDegraded: gate.allow_degraded,
      contractRef: gate.contract.document,
      requiredRoles: [...gate.required_roles],
      upstreamDependencies: gate.upstream_dependencies.map((dependency) => ({
        gateId: dependency.gate,
        predicateId: dependency.applicable_when,
        requiredStatus: dependency.required_status,
      })),
      checks: gate.checks.map((check) => ({
        id: check.id,
        predicateId: check.applicable_when,
        repairStages: [...check.repair_stages],
      })),
    })),
    reentryRoutes: routes.map((route) => ({ id: route.id, from: route.from, to: route.to })),
    invalidationRules: invalidation.map((rule) => ({
      id: rule.id,
      artifactRoles: [...rule.artifact_roles],
      staleGates: [...rule.stale_gates],
      requiredReentry: [...rule.required_reentry],
      conditionalReentry: rule.conditional_reentry.map((entry) => ({
        stageId: entry.stage,
        predicateId: entry.applicable_when,
      })),
    })),
    contextProfiles: profiles.map((profile) => ({
      id: profile.id,
      required: [...profile.required],
      defaultExcluded: [...profile.default_excluded],
    })),
    predicates: (descriptor.predicates as Array<{ id: string }>).map((predicate) => predicate.id),
    capabilities: slots.slots.map((slot) => ({
      id: slot.capability as string,
      stageId: slot.stage as ExactRunTopology["capabilities"][number]["stageId"],
      fallback: slot.fallback as ExactRunTopology["capabilities"][number]["fallback"],
      providerIds: [
        ...(slot.providers as { preferred: string[]; alternatives: string[] }).preferred,
        ...(slot.providers as { preferred: string[]; alternatives: string[] }).alternatives,
      ],
    })),
  };
}

function validateProviderCrossContract(
  descriptor: Record<string, unknown>,
  slots: { version: number; slots: Array<Record<string, unknown>> },
): void {
  const descriptorStages = descriptor.stages as Array<{
    id: string;
    exit_gate: string | null;
    contract: { document: string };
  }>;
  const stageIds = new Set(descriptorStages.map((stage) => stage.id));
  if (stageIds.size !== descriptorStages.length) {
    throw new PaperflowError("PACK_CONTRACT_INVALID", "Descriptor contains duplicate stage ids");
  }
  const contracts = new Set(Object.keys(descriptor.contracts as Record<string, unknown>));
  const predicates = new Set(
    (descriptor.predicates as Array<{ id: string }>).map((predicate) => predicate.id),
  );
  const gates = descriptor.gates as Array<{
    id: string;
    contract: { document: string };
    validators: Array<{ id: string }>;
    upstream_dependencies: Array<{ gate: string; applicable_when: string }>;
    checks: Array<{
      id: string;
      contract: { document: string };
      applicable_when: string;
      validator: string;
      dependencies: string[];
      repair_stages: string[];
    }>;
  }>;
  const gateIds = new Set(gates.map((gate) => gate.id));
  if (gateIds.size !== gates.length) {
    throw new PaperflowError("PACK_CONTRACT_INVALID", "Descriptor contains duplicate gate ids");
  }
  for (const stage of descriptorStages) {
    if ((stage.exit_gate !== null && !gateIds.has(stage.exit_gate)) || !contracts.has(stage.contract.document)) {
      throw new PaperflowError(
        "PACK_CONTRACT_INVALID",
        `Stage ${stage.id} contains a dangling gate or contract reference`,
      );
    }
  }
  const checkIds = new Set<string>();
  for (const gate of gates) {
    const validatorIds = new Set(gate.validators.map((validator) => validator.id));
    const localCheckIds = new Set(gate.checks.map((check) => check.id));
    if (
      validatorIds.size !== gate.validators.length ||
      localCheckIds.size !== gate.checks.length ||
      !contracts.has(gate.contract.document)
    ) {
      throw new PaperflowError("PACK_CONTRACT_INVALID", `Gate ${gate.id} contains duplicate ids or a dangling contract`);
    }
    for (const dependency of gate.upstream_dependencies) {
      if (!gateIds.has(dependency.gate) || !predicates.has(dependency.applicable_when)) {
        throw new PaperflowError("PACK_CONTRACT_INVALID", `Gate ${gate.id} has a dangling upstream dependency`);
      }
    }
    for (const check of gate.checks) {
      if (checkIds.has(check.id)) {
        throw new PaperflowError("PACK_CONTRACT_INVALID", `Descriptor contains duplicate check id ${check.id}`);
      }
      checkIds.add(check.id);
      if (
        !validatorIds.has(check.validator) ||
        !predicates.has(check.applicable_when) ||
        !contracts.has(check.contract.document) ||
        check.dependencies.some((dependency) => !localCheckIds.has(dependency)) ||
        check.repair_stages.some((stage) => !stageIds.has(stage))
      ) {
        throw new PaperflowError("PACK_CONTRACT_INVALID", `Check ${check.id} contains a dangling reference`);
      }
    }
  }
  const routes = (descriptor.routes as { reentry: Array<{ id: string; from: string; to: string }> }).reentry;
  if (
    new Set(routes.map((route) => route.id)).size !== routes.length ||
    routes.some((route) => !stageIds.has(route.from) || !stageIds.has(route.to))
  ) {
    throw new PaperflowError("PACK_CONTRACT_INVALID", "Descriptor contains an invalid re-entry route");
  }
  const invalidations = descriptor.invalidation as Array<{
    id: string;
    stale_gates: string[];
    required_reentry: string[];
    conditional_reentry: Array<{ stage: string; applicable_when: string }>;
  }>;
  if (new Set(invalidations.map((rule) => rule.id)).size !== invalidations.length) {
    throw new PaperflowError("PACK_CONTRACT_INVALID", "Descriptor contains duplicate invalidation ids");
  }
  for (const rule of invalidations) {
    if (
      rule.stale_gates.some((gate) => !gateIds.has(gate)) ||
      rule.required_reentry.some((stage) => !stageIds.has(stage)) ||
      rule.conditional_reentry.some(
        (entry) => !stageIds.has(entry.stage) || !predicates.has(entry.applicable_when),
      )
    ) {
      throw new PaperflowError("PACK_CONTRACT_INVALID", `Invalidation ${rule.id} contains a dangling reference`);
    }
  }
  const slotIds = slots.slots.map((slot) => slot.id as string);
  const capabilities = slots.slots.map((slot) => slot.capability as string);
  if (new Set(slotIds).size !== slotIds.length) {
    throw new PaperflowError("PACK_CONTRACT_INVALID", "Provider registry contains duplicate slot ids");
  }
  if (new Set(capabilities).size !== capabilities.length) {
    throw new PaperflowError("PACK_CONTRACT_INVALID", "Provider registry contains duplicate capability ids");
  }
  for (const slot of slots.slots) {
    const scope = slot.stage as string;
    if (scope !== "cross" && !stageIds.has(scope)) {
      throw new PaperflowError(
        "PACK_CONTRACT_INVALID",
        `Provider slot ${String(slot.id)} references unknown stage scope ${scope}`,
      );
    }
    const providers = slot.providers as { preferred: string[]; alternatives: string[] };
    const candidates = [...providers.preferred, ...providers.alternatives];
    if (new Set(candidates).size !== candidates.length) {
      throw new PaperflowError(
        "PACK_CONTRACT_INVALID",
        `Provider slot ${String(slot.id)} contains duplicate candidates`,
      );
    }
    if (slot.status === "bound" && candidates.length === 0) {
      throw new PaperflowError(
        "PACK_CONTRACT_INVALID",
        `Bound provider slot ${String(slot.id)} has no candidate`,
      );
    }
  }
}

/** Load the exact validated pack once for all runtime consumers. */
export async function loadExactWorkflowPack(packRoot: string): Promise<ExactWorkflowPackView> {
  let root: string;
  try {
    root = await realpath(path.resolve(packRoot));
  } catch (error) {
    throw new PaperflowError("PACK_NOT_FOUND", `Pack root not found: ${packRoot}`, {
      cause: String(error),
    });
  }
  const descriptorFile = await confinedFile(root, "workflow-pack.yaml", "workflow descriptor");
  const descriptorUnknown = await readYaml(descriptorFile);
  if (!isRecord(descriptorUnknown)) {
    throw new PaperflowError("PACK_INVALID", "workflow-pack.yaml must be an object");
  }
  const descriptorSchemaName = descriptorUnknown.schema;
  if (descriptorSchemaName !== SUPPORTED_DESCRIPTOR_SCHEMA) {
    throw new PaperflowError(
      "PACK_SCHEMA_UNSUPPORTED",
      `Unsupported workflow descriptor schema: ${String(descriptorSchemaName)}`,
    );
  }

  if (!isRecord(descriptorUnknown.schemas) || !isRecord(descriptorUnknown.registries)) {
    throw new PaperflowError("PACK_INVALID", "workflow descriptor is missing schemas or registries");
  }
  const descriptorSchemaRef = schemaRef(descriptorUnknown.schemas.descriptor, "schemas.descriptor");
  const locatorSchemaRef = schemaRef(descriptorUnknown.schemas.locator, "schemas.locator");
  const slotsRegistry = descriptorUnknown.registries.slots;
  if (!isRecord(slotsRegistry)) {
    throw new PaperflowError("PACK_INVALID", "registries.slots must be an object");
  }
  const slotsSchemaRef = schemaRef(slotsRegistry.schema, "registries.slots.schema");
  const descriptorSchemaFile = await confinedFile(
    root,
    descriptorSchemaRef.path,
    "descriptor schema",
  );
  const slotsSchemaFile = await confinedFile(root, slotsSchemaRef.path, "slot registry schema");
  const locatorSchemaFile = await confinedFile(root, locatorSchemaRef.path, "locator schema");
  const slotsFile = await confinedFile(root, slotsRegistry.path, "slot registry");

  const descriptorSchema = await readJson(descriptorSchemaFile);
  const slotsSchema = await readJson(slotsSchemaFile);
  const locatorSchema = await readJson(locatorSchemaFile);
  const slotsUnknown = await readYaml(slotsFile);
  if (!isRecord(slotsUnknown)) {
    throw new PaperflowError("PACK_INVALID", "skill-map.yaml must be an object");
  }
  if (!isRecord(descriptorSchema) || descriptorSchema.$id !== descriptorSchemaRef.id) {
    throw new PaperflowError("PACK_SCHEMA_INVALID", "Descriptor schema id does not match descriptor");
  }
  if (!isRecord(slotsSchema) || slotsSchema.$id !== slotsSchemaRef.id) {
    throw new PaperflowError("PACK_SCHEMA_INVALID", "Slot schema id does not match descriptor");
  }
  if (!isRecord(locatorSchema) || locatorSchema.$id !== locatorSchemaRef.id) {
    throw new PaperflowError("PACK_SCHEMA_INVALID", "Locator schema id does not match descriptor");
  }

  const ajv = new Ajv({ allErrors: true, strict: false });
  const validateDescriptor = ajv.compile(descriptorSchema);
  if (!validateDescriptor(descriptorUnknown)) {
    throw validationError("workflow-pack.yaml", validateDescriptor.errors);
  }
  const validateSlots = ajv.compile(slotsSchema);
  if (!validateSlots(slotsUnknown)) {
    throw validationError("skill-map.yaml", validateSlots.errors);
  }
  ajv.compile(locatorSchema);

  const descriptor = descriptorUnknown as {
    pack: { id: string; version: string };
    compatibility: { paperflow_pack_api: { min: number; max: number } };
  };
  const api = descriptor.compatibility.paperflow_pack_api;
  if (api.min > api.max) {
    throw new PaperflowError("PACK_CONTRACT_INVALID", "Pack API range is reversed");
  }
  if (PAPERFLOW_PACK_API < api.min || PAPERFLOW_PACK_API > api.max) {
    throw new PaperflowError(
      "PACK_API_UNSUPPORTED",
      `Pack supports Paperflow API ${api.min}-${api.max}; runtime provides ${PAPERFLOW_PACK_API}`,
    );
  }
  const slots = slotsUnknown as { version: number; slots: Array<Record<string, unknown>> };
  if (slots.version !== SUPPORTED_PROVIDER_REGISTRY_VERSION) {
    throw new PaperflowError(
      "PACK_SCHEMA_UNSUPPORTED",
      `Unsupported provider registry version: ${slots.version}`,
    );
  }
  validateProviderCrossContract(descriptorUnknown, slots);

  const requirements: SlotProviderRequirement[] = slots.slots.map((raw) => {
    const providers = raw.providers as { preferred: string[]; alternatives: string[] };
    const dispatch = raw.dispatch as {
      order: number;
      requirement: "required" | "conditional";
      when: { id: string; description: string };
      mode: { id: SlotProviderRequirement["dispatch"]["mode"]["id"]; requirement: "required" | "preferred" };
      runtime: { required: SlotProviderRequirement["dispatch"]["runtime"]["required"]; preferred: SlotProviderRequirement["dispatch"]["runtime"]["preferred"] };
    };
    return {
      slotId: raw.id as string,
      slotScope: raw.stage as SlotProviderRequirement["slotScope"],
      capabilityId: raw.capability as string,
      declarationStatus: raw.status as SlotProviderRequirement["declarationStatus"],
      providers: { preferred: [...providers.preferred], alternatives: [...providers.alternatives] },
      fallback: raw.fallback as SlotProviderRequirement["fallback"],
      dispatch: {
        order: dispatch.order,
        requirement: dispatch.requirement,
        when: { ...dispatch.when },
        mode: { ...dispatch.mode },
        runtime: { required: [...dispatch.runtime.required], preferred: [...dispatch.runtime.preferred] },
      },
    };
  });
  requirements.sort((a, b) => a.slotId.localeCompare(b.slotId));
  const closure = await closureFingerprint(root, descriptorUnknown);
  const providerPlan: PackProviderPlan = {
    normalizedSchemaVersion: 1,
    pack: {
      id: descriptor.pack.id,
      version: descriptor.pack.version,
      fingerprint: closure.fingerprint,
      descriptorSchema: SUPPORTED_DESCRIPTOR_SCHEMA,
      providerRegistrySchemaVersion: slots.version,
      paperflowPackApi: { ...api },
    },
    requirements,
  };
  return deepFreeze({
    schema: "paperflow.exact-workflow-pack/v1" as const,
    sourceRoot: root,
    pinned: {
      id: descriptor.pack.id,
      version: descriptor.pack.version,
      closure_fingerprint: closure.fingerprint,
    },
    descriptor: descriptorUnknown,
    slotRegistry: slotsUnknown,
    schemas: {
      descriptor: descriptorSchema,
      slots: slotsSchema,
      locator: locatorSchema,
    },
    providerPlan,
    runTopology: projectRunTopology(descriptorUnknown, slots),
    closureManifest: closure.manifest,
  });
}

/** Narrow provider projection of the shared exact-pack loader. */
export async function loadPackProviderPlan(packRoot: string): Promise<PackProviderPlan> {
  return (await loadExactWorkflowPack(packRoot)).providerPlan;
}

function safePackSegment(value: string, label: string): string {
  if (!/^[a-z0-9][a-z0-9._-]*$/u.test(value)) {
    throw new PaperflowError("PACK_MISMATCH", `${label} is not a portable pack identity`);
  }
  return value;
}

function repositoryPath(runtimeRoot: string, ref: PinnedPackRef): string {
  return path.join(
    runtimeRoot,
    "packs",
    safePackSegment(ref.id, "pack id"),
    safePackSegment(ref.version, "pack version"),
    safePackSegment(ref.closure_fingerprint, "pack fingerprint"),
  );
}

async function directoryExists(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Workspace-scoped immutable closure repository using the configured runtime role. */
export function createExactPackRepository(workspaceRoot: string): ExactPackRepository {
  const runtime = async (): Promise<string> => resolveRole(workspaceRoot, "runtime");
  return {
    async loadExact(ref): Promise<ExactWorkflowPackView> {
      const target = repositoryPath(await runtime(), ref);
      if (!(await directoryExists(target))) {
        throw new PaperflowError("PACK_UNAVAILABLE", "Pinned workflow-pack closure is unavailable", {
          pack: ref,
        });
      }
      const loaded = await loadExactWorkflowPack(target);
      if (
        loaded.pinned.id !== ref.id ||
        loaded.pinned.version !== ref.version ||
        loaded.pinned.closure_fingerprint !== ref.closure_fingerprint
      ) {
        throw new PaperflowError("PACK_MISMATCH", "Retained workflow-pack closure does not match its pinned identity", {
          expected: ref,
          observed: loaded.pinned,
        });
      }
      return loaded;
    },
    async retain(view): Promise<void> {
      const runtimeRoot = await runtime();
      const target = repositoryPath(runtimeRoot, view.pinned);
      if (await directoryExists(target)) {
        await this.loadExact(view.pinned);
        return;
      }
      const parent = path.dirname(target);
      await mkdir(parent, { recursive: true });
      const staging = path.join(parent, `.pack.${randomUUID()}.tmp`);
      try {
        await mkdir(staging, { recursive: false });
        for (const entry of view.closureManifest) {
          const source = await confinedFile(view.sourceRoot, entry.path, `closure file '${entry.path}'`);
          const destination = path.join(staging, ...entry.path.split("/"));
          await mkdir(path.dirname(destination), { recursive: true });
          await copyFile(source, destination);
        }
        const replay = await loadExactWorkflowPack(staging);
        if (
          replay.pinned.id !== view.pinned.id ||
          replay.pinned.version !== view.pinned.version ||
          replay.pinned.closure_fingerprint !== view.pinned.closure_fingerprint
        ) {
          throw new PaperflowError("PACK_MISMATCH", "Retained closure verification changed exact pack identity");
        }
        await rename(staging, target);
      } catch (error) {
        await rm(staging, { recursive: true, force: true }).catch(() => undefined);
        if (await directoryExists(target)) {
          await this.loadExact(view.pinned);
          return;
        }
        if (error instanceof PaperflowError) throw error;
        throw new PaperflowError("PACK_UNAVAILABLE", "Cannot retain exact workflow-pack closure", {
          cause: String(error),
        });
      }
    },
  };
}
