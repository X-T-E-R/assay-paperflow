import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { PaperflowError } from "../errors.js";
import {
  fingerprint as valueFingerprint,
  atomicReplaceFile,
  isPortableRelativePath,
  isRecord,
  stableJson,
  stableValue,
} from "./internal.js";
import type {
  DiscoveryEvidence,
  ProviderLockSlot,
  ProviderLockV1,
  PostStartReboundRequest,
  ReboundGrantV1,
  ResolutionInputFingerprints,
  ResolutionPlan,
} from "./types.js";

export const PROVIDER_LOCK_RELATIVE = path.join(".paperflow", "local", "providers.lock.json");

export interface LockValidation {
  readonly current: boolean;
  readonly reasons: readonly string[];
}

const PROVIDER_REASON_CODES = new Set([
  "PROVIDER_AVAILABLE",
  "PROVIDER_NOT_FOUND",
  "PROVIDER_LINK_BROKEN",
  "PROVIDER_METADATA_INVALID",
  "PROVIDER_IDENTITY_MISMATCH",
  "PROVIDER_IDENTITY_AMBIGUOUS",
  "PROVIDER_AVAILABILITY_UNKNOWN",
  "PROVIDER_CAPABILITY_MISMATCH",
  "PROVIDER_VERSION_MISMATCH",
  "PROVIDER_PROBE_FAILED",
  "PROVIDER_PROBE_TIMEOUT",
  "PROVIDER_PROBE_OUTPUT_LIMIT",
  "DISPATCH_MODE_REQUIRED_MISSING",
  "DISPATCH_MODE_REQUIRED_UNKNOWN",
  "DISPATCH_MODE_PREFERRED_MISSING",
  "DISPATCH_MODE_PREFERRED_UNKNOWN",
  "RUNTIME_REQUIRED_MISSING",
  "RUNTIME_REQUIRED_UNKNOWN",
  "RUNTIME_PREFERRED_MISSING",
  "RUNTIME_PREFERRED_UNKNOWN",
  "PROVIDER_DECLARED_GAP",
  "PROVIDER_BLOCKED",
]);

function invalidLock(message: string): never {
  throw new PaperflowError("PROVIDER_LOCK_INVALID", message);
}

function assertLockKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  location: string,
): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) invalidLock(`${location} contains unknown fields: ${unknown.sort().join(", ")}`);
}

function validIdentity(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(value);
}

function validCapability(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$/u.test(value);
}

function validFingerprint(value: unknown): value is string {
  return typeof value === "string" && /^(?:sha256:)?[0-9a-f]{64}$/u.test(value);
}

function validateEvidence(value: unknown, location: string): void {
  if (!isRecord(value)) invalidLock(`${location} must be an object`);
  assertLockKeys(value, ["id", "state", "source", "detail"], location);
  if (
    typeof value.id !== "string" ||
    value.id === "" ||
    (value.state !== "available" && value.state !== "missing" && value.state !== "unknown") ||
    typeof value.source !== "string" ||
    value.source === "" ||
    !isRecord(value.detail)
  ) {
    invalidLock(`${location} contains invalid requirement evidence`);
  }
}

function validateEvidenceList(value: unknown, location: string): void {
  if (!Array.isArray(value)) invalidLock(`${location} must be an array`);
  value.forEach((entry, index) => validateEvidence(entry, `${location}[${index}]`));
}

function validateLocator(value: unknown, adapter: unknown, location: string): void {
  if (!isRecord(value)) invalidLock(`${location} must be an object`);
  if (value.kind === "realpath") {
    assertLockKeys(value, ["kind", "value"], location);
    if (adapter !== "agent-skill" || typeof value.value !== "string" || !path.isAbsolute(value.value)) {
      invalidLock(`${location} is not a valid Agent Skill locator`);
    }
    return;
  }
  if (value.kind === "executable") {
    assertLockKeys(value, ["kind", "executable", "argvPrefix"], location);
    if (
      adapter !== "cli" ||
      typeof value.executable !== "string" ||
      !path.isAbsolute(value.executable) ||
      !Array.isArray(value.argvPrefix) ||
      value.argvPrefix.some((entry) => typeof entry !== "string" || entry.includes("\0"))
    ) {
      invalidLock(`${location} is not a valid CLI locator`);
    }
    return;
  }
  invalidLock(`${location} has an unsupported locator kind`);
}

function validateSelected(value: unknown, slotId: string): void {
  if (!isRecord(value)) invalidLock(`Provider lock selection ${slotId} is invalid`);
  assertLockKeys(
    value,
    [
      "providerId",
      "adapter",
      "source",
      "locator",
      "version",
      "fingerprint",
      "runtimeAssessment",
      "preferredProblems",
    ],
    `Provider lock selection ${slotId}`,
  );
  if (
    !validIdentity(value.providerId) ||
    value.providerId === "agent-direct" ||
    (value.adapter !== "agent-skill" && value.adapter !== "cli") ||
    typeof value.source !== "string" ||
    value.source === "" ||
    !validFingerprint(value.fingerprint) ||
    (value.version !== undefined && (typeof value.version !== "string" || value.version === "")) ||
    (value.runtimeAssessment !== "ready" && value.runtimeAssessment !== "degraded")
  ) {
    invalidLock(`Provider lock selection ${slotId} contains invalid provider evidence`);
  }
  validateLocator(value.locator, value.adapter, `Provider lock selection ${slotId}.locator`);
  validateEvidenceList(value.preferredProblems, `Provider lock selection ${slotId}.preferredProblems`);
}

function validateAttempt(value: unknown, slotId: string, index: number): void {
  const location = `Provider lock attempt ${slotId}[${index}]`;
  if (!isRecord(value)) invalidLock(`${location} is invalid`);
  assertLockKeys(
    value,
    [
      "providerId",
      "adapter",
      "accepted",
      "reasonCode",
      "source",
      "availability",
      "requiredProblems",
      "preferredProblems",
      "version",
      "fingerprint",
      "locator",
    ],
    location,
  );
  const declaredGap = value.providerId === "" && value.reasonCode === "PROVIDER_DECLARED_GAP";
  if (
    (!declaredGap && (!validIdentity(value.providerId) || value.providerId === "agent-direct")) ||
    (value.adapter !== "agent-skill" && value.adapter !== "cli") ||
    typeof value.accepted !== "boolean" ||
    !PROVIDER_REASON_CODES.has(String(value.reasonCode)) ||
    typeof value.source !== "string" ||
    value.source === "" ||
    !["available", "missing", "unknown", "ambiguous"].includes(String(value.availability)) ||
    (value.version !== undefined && (typeof value.version !== "string" || value.version === "")) ||
    (value.fingerprint !== undefined && !validFingerprint(value.fingerprint))
  ) {
    invalidLock(`${location} contains invalid provider evidence`);
  }
  validateEvidenceList(value.requiredProblems, `${location}.requiredProblems`);
  validateEvidenceList(value.preferredProblems, `${location}.preferredProblems`);
  if (value.locator !== undefined) validateLocator(value.locator, value.adapter, `${location}.locator`);
}

function decodeLock(value: unknown): ProviderLockV1 {
  if (!isRecord(value) || value.schema_version !== 1) {
    throw new PaperflowError("PROVIDER_LOCK_INVALID", "Provider lock schema must be version 1");
  }
  assertLockKeys(value, ["schema_version", "resolver_version", "resolved_at", "inputs", "slots"], "Provider lock");
  if (
    typeof value.resolver_version !== "string" ||
    !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/u.test(value.resolver_version) ||
    typeof value.resolved_at !== "string" ||
    Number.isNaN(Date.parse(value.resolved_at)) ||
    !isRecord(value.inputs) ||
    !isRecord(value.slots)
  ) {
    throw new PaperflowError("PROVIDER_LOCK_INVALID", "Provider lock is missing required fields");
  }
  const inputs = value.inputs;
  assertLockKeys(
    inputs,
    [
      "pack_id",
      "pack_version",
      "pack_fingerprint",
      "config_fingerprint",
      "host_profile",
      "host_fingerprint",
    ],
    "Provider lock inputs",
  );
  for (const key of [
    "pack_id",
    "pack_version",
    "pack_fingerprint",
    "config_fingerprint",
    "host_profile",
    "host_fingerprint",
  ]) {
    if (typeof inputs[key] !== "string") {
      throw new PaperflowError("PROVIDER_LOCK_INVALID", `Provider lock input ${key} is invalid`);
    }
  }
  if (
    !validIdentity(inputs.pack_id) ||
    !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(inputs.pack_version as string) ||
    !validFingerprint(inputs.pack_fingerprint) ||
    !validFingerprint(inputs.config_fingerprint) ||
    !validIdentity(inputs.host_profile) ||
    !validFingerprint(inputs.host_fingerprint)
  ) {
    invalidLock("Provider lock inputs contain invalid identities or fingerprints");
  }
  for (const [slotId, raw] of Object.entries(value.slots)) {
    if (!validIdentity(slotId) || !isRecord(raw)) {
      throw new PaperflowError("PROVIDER_LOCK_INVALID", `Provider lock slot ${slotId} is invalid`);
    }
    assertLockKeys(
      raw,
      [
        "capability_id",
        "slot_scope",
        "declaration_status",
        "status",
        "selected",
        "selection_reason",
        "attempts",
        "blocking_code",
      ],
      `Provider lock slot ${slotId}`,
    );
    if (
      !validCapability(raw.capability_id) ||
      (raw.slot_scope !== "cross" &&
        (typeof raw.slot_scope !== "string" || !/^S[0-9]+$/u.test(raw.slot_scope))) ||
      !["bound", "planned", "gap"].includes(String(raw.declaration_status)) ||
      !["resolved", "degraded", "unresolved"].includes(String(raw.status)) ||
      !Array.isArray(raw.attempts) ||
      (raw.selection_reason !== undefined &&
        !["PROJECT_PREFERRED", "PACK_PREFERRED", "PROJECT_ALTERNATIVE", "PACK_ALTERNATIVE"].includes(
          String(raw.selection_reason),
        )) ||
      (raw.blocking_code !== undefined &&
        (typeof raw.blocking_code !== "string" || raw.blocking_code === ""))
    ) {
      invalidLock(`Provider lock slot ${slotId} contains invalid resolution evidence`);
    }
    if (raw.selected !== undefined) {
      validateSelected(raw.selected, slotId);
    }
    if (
      (raw.status === "unresolved" && raw.selected !== undefined) ||
      (raw.status !== "unresolved" && raw.selected === undefined) ||
      (raw.selected === undefined && raw.selection_reason !== undefined)
    ) {
      invalidLock(`Provider lock slot ${slotId} has inconsistent status/selection fields`);
    }
    raw.attempts.forEach((attempt, index) => validateAttempt(attempt, slotId, index));
    const acceptedAttempts = raw.attempts.filter(
      (attempt): attempt is Record<string, unknown> => isRecord(attempt) && attempt.accepted === true,
    );
    if (raw.selected === undefined && acceptedAttempts.length !== 0) {
      invalidLock(`Provider lock slot ${slotId} cannot accept an attempt without a selection`);
    }
    if (isRecord(raw.selected)) {
      if (
        acceptedAttempts.length !== 1 ||
        acceptedAttempts[0]?.providerId !== raw.selected.providerId ||
        acceptedAttempts[0]?.adapter !== raw.selected.adapter ||
        acceptedAttempts[0]?.fingerprint !== raw.selected.fingerprint ||
        stableJson(acceptedAttempts[0]?.locator) !== stableJson(raw.selected.locator)
      ) {
        invalidLock(`Provider lock slot ${slotId} selection does not match its accepted attempt`);
      }
    }
  }
  return value as unknown as ProviderLockV1;
}

export async function readProviderLock(root: string): Promise<ProviderLockV1 | null> {
  const file = path.join(root, PROVIDER_LOCK_RELATIVE);
  await assertNotLink(root, "workspace root");
  await assertNotLink(path.join(root, ".paperflow"), ".paperflow directory");
  await assertNotLink(path.dirname(file), "provider local-state directory");
  await assertNotLink(file, "provider lock");
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw new PaperflowError("PROVIDER_LOCK_INVALID", `Cannot read provider lock`, {
      cause: String(error),
    });
  }
  try {
    return decodeLock(JSON.parse(raw) as unknown);
  } catch (error) {
    if (error instanceof PaperflowError) throw error;
    throw new PaperflowError("PROVIDER_LOCK_INVALID", "Provider lock is not valid JSON");
  }
}

function lockFromPlan(plan: ResolutionPlan, resolvedAt: string): ProviderLockV1 {
  const slots: Record<string, ProviderLockSlot> = {};
  for (const requirement of [...plan.requirements].sort((a, b) => a.slotId.localeCompare(b.slotId))) {
    const selected = requirement.selected
      ? {
          ...requirement.selected,
          preferredProblems: requirement.selected.preferredProblems.map(stripEvidenceDetail),
        }
      : undefined;
    slots[requirement.slotId] = {
      capability_id: requirement.capabilityId,
      slot_scope: requirement.slotScope,
      declaration_status: requirement.declarationStatus,
      status:
        requirement.status === "resolved" || requirement.status === "degraded"
          ? requirement.status
          : "unresolved",
      ...(selected === undefined ? {} : { selected }),
      ...(requirement.selectionReason === undefined
        ? {}
        : { selection_reason: requirement.selectionReason }),
      attempts: requirement.attempts.map((attempt) => ({
        ...attempt,
        requiredProblems: attempt.requiredProblems.map(stripEvidenceDetail),
        preferredProblems: attempt.preferredProblems.map(stripEvidenceDetail),
      })),
      ...(requirement.blockingCode === undefined ? {} : { blocking_code: requirement.blockingCode }),
    };
  }
  const inputs = plan.inputFingerprints;
  return {
    schema_version: 1,
    resolver_version: inputs.resolverVersion,
    resolved_at: resolvedAt,
    inputs: {
      pack_id: inputs.packId,
      pack_version: inputs.packVersion,
      pack_fingerprint: inputs.packFingerprint,
      config_fingerprint: inputs.configFingerprint,
      host_profile: inputs.hostProfile,
      host_fingerprint: inputs.hostFingerprint,
    },
    slots,
  };
}

function stripEvidenceDetail<T extends { readonly detail: Readonly<Record<string, unknown>> }>(
  evidence: T,
): T {
  return { ...evidence, detail: {} };
}

function semanticLock(lock: ProviderLockV1): unknown {
  const { resolved_at: _resolvedAt, ...semantic } = lock;
  return stableValue(semantic);
}

async function assertNotLink(target: string, label: string): Promise<void> {
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink()) {
      throw new PaperflowError("PROVIDER_LOCK_UNSAFE", `${label} must not be a link or junction`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

export interface WriteProviderLockOptions {
  readonly mode: "pre-start" | "post-start";
  readonly refresh?: boolean;
  readonly now?: Date;
  readonly reboundGrant?: ReboundGrantV1;
  /** @internal Deterministic crash-boundary seam used only by hermetic tests. */
  readonly faultInjection?: (point: LockWriteFaultPoint) => void | Promise<void>;
}

export type LockWriteFaultPoint = "after-open" | "after-write" | "after-sync" | "after-rename";

export interface WriteProviderLockResult {
  readonly changed: boolean;
  readonly file: string;
  readonly lock: ProviderLockV1;
}

export function resolutionPlanFingerprint(plan: ResolutionPlan): string {
  return valueFingerprint(plan);
}

function sameLockInputs(a: ProviderLockV1, b: ProviderLockV1): boolean {
  return (
    a.schema_version === b.schema_version &&
    a.resolver_version === b.resolver_version &&
    stableJson(a.inputs) === stableJson(b.inputs)
  );
}

function mergeCompatibleSlots(
  existing: ProviderLockV1,
  candidate: ProviderLockV1,
): ProviderLockV1 {
  if (!sameLockInputs(existing, candidate)) return candidate;
  return {
    ...candidate,
    slots: Object.fromEntries(
      Object.entries({ ...existing.slots, ...candidate.slots }).sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
}

function changesExistingSlots(
  existing: ProviderLockV1,
  planCandidate: ProviderLockV1,
): boolean {
  return Object.entries(planCandidate.slots).some(([slotId, slot]) => {
    const previous = existing.slots[slotId];
    return previous !== undefined && stableJson(previous) !== stableJson(slot);
  });
}

/** Request only; run-state must turn this into an independently authorized ReboundGrantV1. */
export function createPostStartReboundRequest(
  plan: ResolutionPlan,
  capabilityId: string,
  oldProviderId: string,
): PostStartReboundRequest {
  const matches = plan.requirements.filter(
    (item) => item.capabilityId === capabilityId && item.selected !== undefined,
  );
  if (matches.length !== 1 || !matches[0]?.selected) {
    throw new PaperflowError(
      "PROVIDER_SELECTION_INVALID",
      "Post-start rebound request must name exactly one newly resolved capability binding",
    );
  }
  const resolution = matches[0];
  const selected = resolution.selected;
  if (!selected) {
    throw new PaperflowError("PROVIDER_SELECTION_INVALID", "Resolved provider is missing");
  }
  if (selected.providerId === oldProviderId) {
    throw new PaperflowError(
      "PROVIDER_SELECTION_INVALID",
      "Post-start rebound request requires a changed provider identity",
    );
  }
  return {
    kind: "post-start-rebound-request",
    slotId: resolution.slotId,
    capabilityId,
    oldProviderId,
    newProviderId: selected.providerId,
    resolutionFingerprint: resolutionPlanFingerprint(plan),
  };
}

/**
 * Read-only pre-authorization check for the exact candidate that run-state may
 * record. It proves that the candidate changes one provider binding and no
 * collateral slot evidence before any durable rebound event is appended.
 */
export async function validatePostStartReboundCandidate(
  root: string,
  plan: ResolutionPlan,
  capabilityId: string,
  oldProviderId: string,
): Promise<PostStartReboundRequest> {
  const request = createPostStartReboundRequest(plan, capabilityId, oldProviderId);
  const existing = await readProviderLock(root);
  if (!existing) {
    throw new PaperflowError(
      "PROVIDER_SELECTION_INVALID",
      "Post-start rebound requires existing provider lock evidence",
    );
  }
  const planCandidate = lockFromPlan(plan, existing.resolved_at);
  const candidate = mergeCompatibleSlots(existing, planCandidate);
  decodeLock(candidate);
  const matches = Object.entries(candidate.slots).filter(
    ([, entry]) =>
      entry.capability_id === capabilityId &&
      entry.selected?.providerId === request.newProviderId,
  );
  if (matches.length !== 1) {
    throw new PaperflowError(
      "PROVIDER_SELECTION_INVALID",
      "Post-start rebound candidate must bind exactly one requested capability",
    );
  }
  const [slotId] = matches[0] as [string, ProviderLockSlot];
  if (existing.slots[slotId]?.selected?.providerId !== oldProviderId) {
    throw new PaperflowError(
      "PROVIDER_SELECTION_INVALID",
      "Post-start rebound old provider does not match existing local evidence",
    );
  }
  const allSlots = new Set([...Object.keys(existing.slots), ...Object.keys(candidate.slots)]);
  const semanticChanges = [...allSlots].filter(
    (slot) => stableJson(existing.slots[slot]) !== stableJson(candidate.slots[slot]),
  );
  if (semanticChanges.length !== 1 || semanticChanges[0] !== slotId) {
    throw new PaperflowError(
      "PROVIDER_SELECTION_INVALID",
      "Post-start rebound candidate may change exactly one capability binding and no collateral slot evidence",
    );
  }
  return request;
}

/** Same-directory temp + rename. A semantic no-op never changes bytes or mtime. */
export async function writeProviderLockAtomic(
  root: string,
  plan: ResolutionPlan,
  options: WriteProviderLockOptions,
): Promise<WriteProviderLockResult> {
  const local = path.join(root, ".paperflow", "local");
  const file = path.join(local, "providers.lock.json");
  await assertNotLink(root, "workspace root");
  await assertNotLink(path.join(root, ".paperflow"), ".paperflow directory");
  await assertNotLink(local, "provider local-state directory");
  await assertNotLink(file, "provider lock");

  let existing: ProviderLockV1 | null = null;
  try {
    existing = await readProviderLock(root);
  } catch (error) {
    if (!options.refresh) throw error;
  }
  const planCandidate = lockFromPlan(plan, (options.now ?? new Date()).toISOString());
  const candidate = existing ? mergeCompatibleSlots(existing, planCandidate) : planCandidate;
  decodeLock(candidate);
  if (options.mode === "pre-start" && options.reboundGrant) {
    throw new PaperflowError(
      "PROVIDER_REBOUND_GRANT_INVALID",
      "A rebound grant is valid only for post-start lock replacement",
    );
  }
  const semanticNoOp =
    existing !== null && stableJson(semanticLock(existing)) === stableJson(semanticLock(candidate));
  if (options.mode === "post-start") {
    const grant = options.reboundGrant;
    if (!grant) {
      throw new PaperflowError(
        "PROVIDER_REBOUND_REQUIRED",
        "Post-start provider lock replacement requires an external rebound grant",
      );
    }
    validateReboundGrant(grant, plan, candidate, existing, semanticNoOp);
  }
  if (semanticNoOp && existing) {
    return { changed: false, file, lock: existing };
  }
  const additiveWithCurrentInputs =
    existing !== null && sameLockInputs(existing, planCandidate) && !changesExistingSlots(existing, planCandidate);
  if (existing && !options.refresh && !additiveWithCurrentInputs) {
    throw new PaperflowError(
      "PROVIDER_LOCK_STALE",
      "Changing existing provider lock evidence requires an explicit refresh",
    );
  }

  const content = stableJson(candidate, true);
  let replacementVisible = false;
  try {
    await atomicReplaceFile(file, content, {
      temporaryPrefix: ".providers.lock",
      faultInjection: async (point) => {
        if (point === "after-open" || point === "after-write" || point === "after-sync") {
          await options.faultInjection?.(point);
        } else if (point === "after-replace") {
          replacementVisible = true;
          await options.faultInjection?.("after-rename");
        }
      },
    });
  } catch (error) {
    if (!replacementVisible) {
      try {
        const concurrent = await readProviderLock(root);
        if (
          concurrent &&
          stableJson(semanticLock(concurrent)) === stableJson(semanticLock(candidate))
        ) {
          return { changed: false, file, lock: concurrent };
        }
      } catch {
        // Preserve the original atomic-write failure below.
      }
    }
    throw new PaperflowError("PROVIDER_LOCK_WRITE_FAILED", "Cannot atomically write provider lock", {
      cause: String(error),
    });
  }
  return { changed: true, file, lock: candidate };
}

function validateReboundGrant(
  grant: ReboundGrantV1,
  plan: ResolutionPlan,
  candidate: ProviderLockV1,
  existing: ProviderLockV1 | null,
  alreadyApplied: boolean,
): void {
  const invalid = (message: string): never => {
    throw new PaperflowError("PROVIDER_REBOUND_GRANT_INVALID", message);
  };
  if (
    Object.keys(grant).some(
      (key) =>
        ![
          "schema",
          "run_id",
          "stage_id",
          "round",
          "capability_id",
          "started_work_receipt",
          "old_provider_id",
          "new_provider_id",
          "candidate_resolution_fingerprint",
          "rebound_revision",
        ].includes(key),
    )
  ) {
    invalid("Rebound grant contains unknown authority fields");
  }
  if (
    grant.schema !== "paperflow.provider-rebound-grant/v1" ||
    !/^S[0-9]+$/u.test(grant.stage_id) ||
    !Number.isInteger(grant.round) ||
    grant.round < 1 ||
    !/^(?:run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|legacy-[0-9a-f]{24})$/u.test(grant.run_id) ||
    !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$/u.test(grant.capability_id) ||
    !isRecord(grant.started_work_receipt) ||
    Object.keys(grant.started_work_receipt).some((key) => !["path", "sha256"].includes(key)) ||
    typeof grant.started_work_receipt.path !== "string" ||
    !isPortableRelativePath(grant.started_work_receipt.path) ||
    !validFingerprint(grant.started_work_receipt.sha256) ||
    !isRecord(grant.rebound_revision) ||
    Object.keys(grant.rebound_revision).some((key) => !["seq", "event_id"].includes(key)) ||
    !Number.isInteger(grant.rebound_revision.seq) ||
    grant.rebound_revision.seq < 1 ||
    !/^evt-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(grant.rebound_revision.event_id)
  ) {
    invalid("Rebound grant is incomplete or malformed");
  }
  if (
    !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(grant.old_provider_id) ||
    !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(grant.new_provider_id) ||
    grant.old_provider_id === "agent-direct" ||
    grant.new_provider_id === "agent-direct" ||
    !/^sha256:[0-9a-f]{64}$/u.test(grant.candidate_resolution_fingerprint)
  ) {
    invalid("Rebound grant provider identities or resolution fingerprint are invalid");
  }
  if (grant.old_provider_id === grant.new_provider_id) {
    invalid("Rebound grant old/new provider identities must differ");
  }
  if (grant.candidate_resolution_fingerprint !== resolutionPlanFingerprint(plan)) {
    invalid("Rebound grant does not match the proposed resolution fingerprint");
  }
  const matches = Object.entries(candidate.slots).filter(
    ([, entry]) =>
      entry.capability_id === grant.capability_id &&
      entry.selected?.providerId === grant.new_provider_id,
  );
  if (matches.length !== 1) {
    invalid("Rebound grant must match exactly one proposed capability binding");
  }
  if (matches[0]?.[1].slot_scope !== "cross" && matches[0]?.[1].slot_scope !== grant.stage_id) {
    invalid("Rebound grant stage does not match the proposed capability binding");
  }
  if (alreadyApplied) return;
  if (!existing) {
    return invalid("Post-start rebound requires existing provider lock evidence");
  }
  const [slotId] = matches[0] as [string, ProviderLockSlot];
  const previousProvider = existing?.slots[slotId]?.selected?.providerId;
  if (previousProvider !== grant.old_provider_id) {
    invalid("Rebound grant old provider does not match existing local evidence");
  }
  const allSlots = new Set([...Object.keys(existing.slots), ...Object.keys(candidate.slots)]);
  const semanticChanges = [...allSlots].filter(
    (slot) => stableJson(existing.slots[slot]) !== stableJson(candidate.slots[slot]),
  );
  if (semanticChanges.length !== 1 || semanticChanges[0] !== slotId) {
    invalid("Rebound grant may authorize exactly one changed provider binding and no collateral slot evidence");
  }
}

export async function validateProviderLock(
  lock: ProviderLockV1,
  inputs: ResolutionInputFingerprints,
  requestedSlots: readonly string[],
  discovery: readonly DiscoveryEvidence[] = [],
): Promise<LockValidation> {
  const reasons: string[] = [];
  if (lock.resolver_version.split(".")[0] !== inputs.resolverVersion.split(".")[0]) reasons.push("resolver-major");
  if (lock.inputs.pack_id !== inputs.packId) reasons.push("pack-id");
  if (lock.inputs.pack_version !== inputs.packVersion) reasons.push("pack-version");
  if (lock.inputs.pack_fingerprint !== inputs.packFingerprint) reasons.push("pack-fingerprint");
  if (lock.inputs.config_fingerprint !== inputs.configFingerprint) reasons.push("config-fingerprint");
  if (lock.inputs.host_profile !== inputs.hostProfile) reasons.push("host-profile");
  if (lock.inputs.host_fingerprint !== inputs.hostFingerprint) reasons.push("host-fingerprint");
  for (const slot of requestedSlots) {
    if (!lock.slots[slot]) reasons.push(`slot:${slot}`);
  }
  for (const [slot, entry] of Object.entries(lock.slots)) {
    const selected = entry.selected;
    if (!selected) continue;
    if (selected.adapter !== "agent-skill" && selected.adapter !== "cli") reasons.push(`adapter:${slot}`);
    const current = discovery.find(
      (item) => item.providerId === selected.providerId && item.adapter === selected.adapter,
    );
    if (!current) {
      reasons.push(`evidence:${slot}`);
    } else {
      if (current.fingerprint !== selected.fingerprint) reasons.push(`fingerprint:${slot}`);
      if ((current.version ?? null) !== (selected.version ?? null)) reasons.push(`version:${slot}`);
      if (stableJson(current.locator ?? null) !== stableJson(selected.locator)) reasons.push(`locator:${slot}`);
    }
    if (selected.locator.kind === "realpath") {
      try {
        if ((await realpath(selected.locator.value)) !== selected.locator.value) reasons.push(`target:${slot}`);
      } catch {
        reasons.push(`target:${slot}`);
      }
    } else {
      try {
        if ((await realpath(selected.locator.executable)) !== selected.locator.executable) reasons.push(`target:${slot}`);
      } catch {
        reasons.push(`target:${slot}`);
      }
    }
  }
  return { current: reasons.length === 0, reasons: [...new Set(reasons)].sort() };
}
