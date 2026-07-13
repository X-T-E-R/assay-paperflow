import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export const INSTALL_REGISTRY_SCHEMA = "paperflow.install-registry/v1";
export const WORKSPACE_SKILL_REGISTRY_SCHEMA = "paperflow.workspace-skill-wiring/v1";

const LINK_KINDS = new Set(["skill-link", "workspace-skill-link"]);
const COPY_KINDS = new Set(["archetype-file", "archetype-tree"]);

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function lexicalPath(value) {
  return resolve(value);
}

export function pathKey(value) {
  const absolute = lexicalPath(value);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

export function sameCanonicalPath(left, right) {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function safeLstat(target) {
  try { return lstatSync(target); } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

export function safeRealpath(target) {
  try { return realpathSync(target); } catch (error) {
    if (["ENOENT", "EACCES", "EINVAL", "UNKNOWN"].includes(error?.code)) return null;
    throw error;
  }
}

/** Exact deterministic content identity for installer-owned copied assets. */
export function fingerprintPath(target) {
  const stat = safeLstat(target);
  if (!stat) return null;
  if (stat.isSymbolicLink()) {
    const resolved = safeRealpath(target);
    return resolved ? sha256(`link\0${resolved}`) : sha256("broken-link");
  }
  if (stat.isFile()) return sha256(Buffer.concat([Buffer.from("file\0"), readFileSync(target)]));
  if (!stat.isDirectory()) throw new Error(`unsupported managed artifact: ${target}`);
  const chunks = [Buffer.from("tree\0")];
  const walk = (directory, prefix) => {
    for (const name of readdirSync(directory).sort()) {
      const absolute = join(directory, name);
      const rel = join(prefix, name).replace(/\\/gu, "/");
      const entry = lstatSync(absolute);
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        chunks.push(Buffer.from(`d\0${rel}\0`));
        walk(absolute, rel);
      } else if (entry.isFile()) {
        chunks.push(Buffer.from(`f\0${rel}\0`), readFileSync(absolute), Buffer.from("\0"));
      } else {
        throw new Error(`copied artifact contains unsupported entry: ${absolute}`);
      }
    }
  };
  walk(target, "");
  return sha256(Buffer.concat(chunks));
}

function exactKeys(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join("\0") === [...keys].sort().join("\0");
}

function validOperation(value) {
  return value && typeof value.id === "string" && typeof value.committedAt === "string";
}

function validateUniqueRecords(value, registryFile, validateRecord) {
  const ids = new Set();
  const destinations = new Set();
  for (const artifact of value.artifacts) {
    const destination = typeof artifact?.destination === "string" ? artifact.destination : "";
    if (
      !validateRecord(artifact) ||
      !isAbsolute(destination) ||
      ids.has(artifact.id) ||
      destinations.has(pathKey(destination))
    ) {
      throw new Error(`unsupported managed registry: ${registryFile}`);
    }
    ids.add(artifact.id);
    destinations.add(pathKey(destination));
  }
}

function decodeInstallRegistry(value, registryFile) {
  if (
    value?.schema !== INSTALL_REGISTRY_SCHEMA ||
    !Number.isSafeInteger(value.installerVersion) ||
    value.installerVersion < 1 ||
    !value.source ||
    typeof value.source.repo !== "string" ||
    !isAbsolute(value.source.repo) ||
    typeof value.source.version !== "string" ||
    !validOperation(value.operation) ||
    !Array.isArray(value.artifacts)
  ) {
    throw new Error(`unsupported install registry: ${registryFile}`);
  }
  const expectedKinds = new Map([
    ["skill", "skill-link"],
    ["archetype-yaml", "archetype-file"],
    ["archetype-tree", "archetype-tree"],
  ]);
  try {
    validateUniqueRecords(value, registryFile, (artifact) => {
      const validLink = artifact?.kind === "skill-link" && typeof artifact.expectedTarget === "string" && isAbsolute(artifact.expectedTarget);
      const validCopy = COPY_KINDS.has(artifact?.kind) && /^[0-9a-f]{64}$/u.test(artifact?.fingerprint ?? "");
      return typeof artifact?.id === "string" && expectedKinds.get(artifact.id) === artifact.kind && (validLink || validCopy);
    });
  } catch {
    throw new Error(`unsupported install registry: ${registryFile}`);
  }
  return value;
}

function decodeWorkspaceRegistry(value, registryFile) {
  const fail = () => { throw new Error(`unsupported workspace skill registry: ${registryFile}`); };
  if (
    !exactKeys(value, ["schema", "registryVersion", "pack", "operation", "artifacts"]) ||
    value.schema !== WORKSPACE_SKILL_REGISTRY_SCHEMA ||
    value.registryVersion !== 1 ||
    !exactKeys(value.pack, ["id", "version"]) ||
    typeof value.pack.id !== "string" ||
    typeof value.pack.version !== "string" ||
    !exactKeys(value.operation, ["id", "committedAt"]) ||
    !validOperation(value.operation) ||
    !Array.isArray(value.artifacts)
  ) fail();
  try {
    validateUniqueRecords(value, registryFile, (artifact) =>
      exactKeys(artifact, ["id", "kind", "providerId", "destination", "expectedTarget"]) &&
      typeof artifact.id === "string" &&
      artifact.kind === "workspace-skill-link" &&
      typeof artifact.providerId === "string" &&
      /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(artifact.providerId) &&
      typeof artifact.expectedTarget === "string" &&
      isAbsolute(artifact.expectedTarget),
    );
  } catch { fail(); }
  return value;
}

function decodeRegistry(value, registryFile, profile) {
  if (profile === "machine-install") return decodeInstallRegistry(value, registryFile);
  if (profile === "workspace-skill-wiring") return decodeWorkspaceRegistry(value, registryFile);
  throw new Error(`unsupported managed registry profile: ${profile}`);
}

export function readManagedRegistry(registryFile, profile) {
  if (!existsSync(registryFile)) return { registry: null, raw: null };
  const raw = readFileSync(registryFile, "utf8");
  let value;
  try { value = JSON.parse(raw); } catch {
    const label = profile === "machine-install" ? "install" : "workspace skill";
    throw new Error(`unsupported ${label} registry: ${registryFile}`);
  }
  return { registry: decodeRegistry(value, registryFile, profile), raw };
}

function registryRecord(registry, destination) {
  const expected = pathKey(destination);
  return registry?.artifacts.find((item) => pathKey(item.destination) === expected) ?? null;
}

export function inspectManagedTarget(artifact, record) {
  const stat = safeLstat(artifact.destination);
  if (!stat) return { classification: "absent", canonicalTarget: null, observedFingerprint: null };
  const canonicalTarget = safeRealpath(artifact.destination);
  const broken = stat.isSymbolicLink() && canonicalTarget === null;
  if (!record) {
    return {
      classification: broken ? "broken-unmanaged" : "unmanaged-existing",
      canonicalTarget,
      observedFingerprint: null,
    };
  }
  if (LINK_KINDS.has(artifact.kind)) {
    if (broken) return { classification: "broken-managed", canonicalTarget: null, observedFingerprint: null };
    const expectedTarget = record.expectedTarget ? safeRealpath(record.expectedTarget) ?? lexicalPath(record.expectedTarget) : null;
    const clean = stat.isSymbolicLink() && canonicalTarget && expectedTarget && sameCanonicalPath(canonicalTarget, expectedTarget);
    return {
      classification: clean ? "clean-managed" : "modified-managed",
      canonicalTarget,
      observedFingerprint: null,
    };
  }
  const observedFingerprint = fingerprintPath(artifact.destination);
  return {
    classification: observedFingerprint === record.fingerprint ? "clean-managed" : "modified-managed",
    canonicalTarget,
    observedFingerprint,
  };
}

function desiredAction(artifact, prior, observed, options) {
  if (observed.classification === "absent") return "create";
  if (observed.classification === "clean-managed") {
    if (LINK_KINDS.has(artifact.kind)) {
      const priorTarget = prior?.expectedTarget ? safeRealpath(prior.expectedTarget) ?? lexicalPath(prior.expectedTarget) : null;
      return priorTarget && sameCanonicalPath(priorTarget, artifact.expectedTarget) ? "keep" : "update";
    }
    return prior?.fingerprint === artifact.fingerprint ? "keep" : "update";
  }
  if (observed.classification === "broken-managed" && options.repairManaged) return "repair";
  if (observed.classification === "modified-managed" && options.replaceModifiedManaged) return "replace";
  return "skip";
}

export function planManagedArtifacts(options) {
  const { registry, raw } = readManagedRegistry(options.registryFile, options.profile);
  const ids = new Set();
  const destinations = new Set();
  const artifacts = [...options.artifacts]
    .map((artifact) => ({
      ...artifact,
      destination: lexicalPath(artifact.destination),
      ...(LINK_KINDS.has(artifact.kind)
        ? { expectedTarget: lexicalPath(artifact.expectedTarget) }
        : {}),
    }));
  for (const artifact of artifacts) {
    if (
      typeof artifact.id !== "string" ||
      (!LINK_KINDS.has(artifact.kind) && !COPY_KINDS.has(artifact.kind)) ||
      ids.has(artifact.id) ||
      destinations.has(pathKey(artifact.destination))
    ) throw new Error(`invalid or duplicate managed artifact: ${artifact.id}`);
    ids.add(artifact.id);
    destinations.add(pathKey(artifact.destination));
  }
  const priorById = new Map((registry?.artifacts ?? []).map((artifact) => [artifact.id, artifact]));
  for (const artifact of artifacts) {
    const prior = priorById.get(artifact.id);
    if (prior && pathKey(prior.destination) !== pathKey(artifact.destination)) {
      throw new Error(
        `managed artifact identity ${artifact.id} is already bound to a different destination: ${prior.destination}`,
      );
    }
  }
  const planned = artifacts.map((artifact) => {
    const prior = registryRecord(registry, artifact.destination);
    const observed = inspectManagedTarget(artifact, prior);
    return {
      ...artifact,
      ...observed,
      prior,
      action: desiredAction(artifact, prior, observed, options),
    };
  });
  return {
    profile: options.profile,
    registryFile: lexicalPath(options.registryFile),
    registry,
    registryPreimage: raw,
    artifacts: planned,
    owner: options.owner,
  };
}

export function planManagedRemoval(options) {
  const { registry, raw } = readManagedRegistry(options.registryFile, options.profile);
  const artifacts = [...(registry?.artifacts ?? [])]
    .map((record) => {
      const artifact = {
        ...record,
        source: record.expectedTarget,
        destination: lexicalPath(record.destination),
      };
      const observed = inspectManagedTarget(artifact, record);
      return { ...artifact, ...observed, prior: record, action: observed.classification === "clean-managed" ? "remove" : "skip" };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  return {
    profile: options.profile,
    registryFile: lexicalPath(options.registryFile),
    registry,
    registryPreimage: raw,
    artifacts,
    owner: options.owner ?? registry?.pack ?? null,
    operation: "remove",
  };
}

function copyTo(source, destination) {
  const sourceStat = lstatSync(source);
  cpSync(source, destination, { recursive: sourceStat.isDirectory(), force: false, errorOnExist: true });
}

function removePath(target, force = true) {
  const existing = safeLstat(target);
  if (!existing) {
    if (!force) throw Object.assign(new Error(`managed target is absent: ${target}`), { code: "ENOENT" });
    return;
  }
  if (existing.isSymbolicLink()) unlinkSync(target);
  else rmSync(target, { recursive: true, force });
}

function backupExisting(item, operationId, stateRoot) {
  const existing = safeLstat(item.destination);
  if (!existing) return { item, backup: null, backupLinkTarget: null, existed: false };
  const backup = join(stateRoot, "backups", operationId, item.id.replace(/[^a-zA-Z0-9._-]/gu, "_"));
  mkdirSync(dirname(backup), { recursive: true });
  if (existing.isSymbolicLink()) {
    const backupLinkTarget = readlinkSync(item.destination);
    writeFileSync(`${backup}.link.json`, `${JSON.stringify({ target: backupLinkTarget })}\n`);
    return { item, backup: null, backupLinkTarget, existed: true };
  }
  copyTo(item.destination, backup);
  return { item, backup, backupLinkTarget: null, existed: true };
}

function restoreReplacement(replacement) {
  removePath(replacement.item.destination, true);
  if (!replacement.existed) return;
  mkdirSync(dirname(replacement.item.destination), { recursive: true });
  if (replacement.backupLinkTarget) {
    symlinkSync(replacement.backupLinkTarget, replacement.item.destination, process.platform === "win32" ? "junction" : "dir");
  } else if (replacement.backup) {
    copyTo(replacement.backup, replacement.item.destination);
  }
}

function replaceArtifact(item, operationId, stateRoot) {
  const parent = dirname(item.destination);
  mkdirSync(parent, { recursive: true });
  const stage = join(parent, `.paperflow-managed.${operationId}.${basename(item.destination)}.tmp`);
  removePath(stage, true);
  if (LINK_KINDS.has(item.kind)) symlinkSync(item.source, stage, process.platform === "win32" ? "junction" : "dir");
  else copyTo(item.source, stage);
  const replacement = backupExisting(item, operationId, stateRoot);
  try {
    if (replacement.existed) removePath(item.destination, true);
    renameSync(stage, item.destination);
    return replacement;
  } catch (error) {
    removePath(stage, true);
    if (!safeLstat(item.destination) && replacement.existed) restoreReplacement(replacement);
    throw error;
  }
}

function removeArtifact(item, operationId, stateRoot) {
  const replacement = backupExisting(item, operationId, stateRoot);
  removePath(item.destination, false);
  return replacement;
}

function verifyArtifact(item) {
  const observed = inspectManagedTarget(item, {
    kind: item.kind,
    destination: item.destination,
    ...(LINK_KINDS.has(item.kind) ? { expectedTarget: item.expectedTarget } : { fingerprint: item.fingerprint }),
  });
  if (observed.classification !== "clean-managed") {
    throw new Error(`verification failed for ${item.destination}: ${observed.classification}`);
  }
}

function verifyLauncher(item, buildEnabled) {
  if (item.kind !== "skill-link" || !buildEnabled) return;
  const launcher = join(item.destination, "scripts", "paperflow.mjs");
  const result = spawnSync(process.execPath, [launcher, "--help"], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`launcher verification failed: ${result.stderr || result.stdout}`);
}

function writeRegistryAtomic(registryFile, value) {
  mkdirSync(dirname(registryFile), { recursive: true });
  const temporary = `${registryFile}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
  try { renameSync(temporary, registryFile); } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function registryRecordFromItem(item, profile) {
  return {
    id: item.id,
    kind: item.kind,
    destination: lexicalPath(item.destination),
    ...(profile === "machine-install" ? { canonicalDestination: safeRealpath(item.destination) } : {}),
    ...(LINK_KINDS.has(item.kind)
      ? { expectedTarget: item.expectedTarget }
      : { fingerprint: item.fingerprint }),
    ...(item.kind === "workspace-skill-link" ? { providerId: item.providerId } : {}),
  };
}

function buildRegistry(plan, options, operationId, records) {
  if (plan.profile === "machine-install") {
    return {
      schema: INSTALL_REGISTRY_SCHEMA,
      installerVersion: options.installerVersion,
      source: { repo: lexicalPath(options.repoRoot), version: options.sourceVersion },
      operation: { id: operationId, committedAt: new Date().toISOString() },
      artifacts: records,
    };
  }
  if (plan.profile === "workspace-skill-wiring") {
    return {
      schema: WORKSPACE_SKILL_REGISTRY_SCHEMA,
      registryVersion: 1,
      pack: { id: plan.owner.id, version: plan.owner.version },
      operation: { id: operationId, committedAt: new Date().toISOString() },
      artifacts: records,
    };
  }
  throw new Error(`unsupported managed registry profile: ${plan.profile}`);
}

function assertPlanPreimage(plan) {
  const current = readManagedRegistry(plan.registryFile, plan.profile);
  if (current.raw !== plan.registryPreimage) {
    throw new Error(`managed registry changed after planning: ${plan.registryFile}`);
  }
  for (const item of plan.artifacts) {
    const observed = inspectManagedTarget(item, item.prior);
    if (
      observed.classification !== item.classification ||
      observed.canonicalTarget !== item.canonicalTarget ||
      observed.observedFingerprint !== item.observedFingerprint
    ) {
      const label = plan.profile === "machine-install" ? "install" : "managed";
      throw new Error(`${label} target changed after planning: ${item.destination} was ${item.classification}, now ${observed.classification}`);
    }
  }
}

export function applyManagedPlan(plan, options) {
  assertPlanPreimage(plan);
  const operationId = `${new Date().toISOString().replace(/[:.]/gu, "-")}-${randomUUID()}`;
  const changed = [];
  const replacements = [];
  const actionable = plan.artifacts.some((item) => ["create", "update", "repair", "replace", "remove"].includes(item.action));
  if (!actionable && (plan.registry || plan.profile === "workspace-skill-wiring")) {
    return { changed, registryFile: plan.registryFile, operationId: plan.registry?.operation?.id ?? null };
  }

  const priorByDestination = new Map((plan.registry?.artifacts ?? []).map((item) => [pathKey(item.destination), item]));
  if (plan.operation === "remove") {
    for (const item of plan.artifacts) if (item.action === "remove") priorByDestination.delete(pathKey(item.destination));
  } else {
    for (const item of plan.artifacts) {
      if (item.action !== "skip") priorByDestination.set(pathKey(item.destination), registryRecordFromItem(item, plan.profile));
    }
  }
  const records = [...priorByDestination.values()].sort((a, b) => a.id.localeCompare(b.id));
  const registry = buildRegistry(plan, options, operationId, records);
  // Validate the exact next registry before touching any target. This is a
  // second fail-closed boundary for callers that retain or mutate a plan.
  decodeRegistry(registry, plan.registryFile, plan.profile);

  try {
    for (const item of plan.artifacts) {
      if (item.action === "remove") {
        replacements.push(removeArtifact(item, operationId, options.stateRoot));
      } else if (["create", "update", "repair", "replace"].includes(item.action)) {
        replacements.push(replaceArtifact(item, operationId, options.stateRoot));
        verifyArtifact(item);
        verifyLauncher(item, options.build);
      } else {
        continue;
      }
      changed.push(item.id);
      options.faultInjection?.(`after:${item.id}`);
    }
    options.faultInjection?.("before:registry");
    writeRegistryAtomic(plan.registryFile, registry);
    return { changed, registryFile: plan.registryFile, operationId };
  } catch (error) {
    const rollbackErrors = [];
    for (const replacement of replacements.reverse()) {
      try { restoreReplacement(replacement); } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length > 0) {
      throw new AggregateError(
        [error, ...rollbackErrors],
        `managed transaction failed and ${rollbackErrors.length} rollback restoration(s) failed; backups remain for diagnosis`,
      );
    }
    throw error;
  }
}

export function inspectManagedArtifacts(options) {
  const plan = planManagedArtifacts({ ...options, repairManaged: false, replaceModifiedManaged: false });
  return {
    registryFile: plan.registryFile,
    registryPresent: plan.registry !== null,
    artifacts: plan.artifacts.map((item) => ({
      id: item.id,
      kind: item.kind,
      destination: item.destination,
      classification: item.classification,
      canonicalTarget: item.canonicalTarget,
      expectedTarget: item.expectedTarget ?? null,
      expectedFingerprint: item.fingerprint ?? null,
      observedFingerprint: item.observedFingerprint,
    })),
  };
}
