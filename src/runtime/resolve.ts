import { PaperflowError } from "../errors.js";
import { discoveryEvidenceForRequirement, validateHostSnapshot } from "./discovery.js";
import type {
  AdapterKind,
  AgentDirectUseHandoff,
  AgentDirectFallbackDecision,
  DiscoveryEvidence,
  HostCapabilitySnapshot,
  PackProviderPlan,
  PortableBindingOverride,
  ProviderFailureCode,
  ProviderFailureDisposition,
  ProviderReasonCode,
  RequirementEvidence,
  ResolutionAttempt,
  ResolutionPlan,
  RuntimeConfig,
  SelectionReasonCode,
  SlotCapabilityResolution,
  SlotProviderRequirement,
} from "./types.js";

export const RESOLVER_VERSION = "1.0.0";

export interface ResolveOptions {
  readonly selectedSlots?: readonly string[];
  readonly selectedCapabilities?: readonly string[];
  readonly host: HostCapabilitySnapshot;
  readonly adapterOrder?: readonly AdapterKind[];
}

interface EffectiveCandidates {
  order: readonly string[];
  head?: string;
  pin?: AdapterKind;
  fallback: "block" | "agent-direct";
  authorization: "allow" | "deny";
  override?: PortableBindingOverride;
}

function effectiveCandidates(
  requirement: SlotProviderRequirement,
  override: PortableBindingOverride | undefined,
): EffectiveCandidates {
  const declared = [...requirement.providers.preferred, ...requirement.providers.alternatives];
  if (new Set(declared).size !== declared.length) {
    throw new PaperflowError("PACK_INVALID", `Duplicate provider in slot ${requirement.slotId}`);
  }
  const disabled = new Set(override?.disable ?? []);
  let order = declared.filter((provider) => !disabled.has(provider));
  let head = order[0];
  if (override?.prefer !== undefined) {
    if (!declared.includes(override.prefer) || disabled.has(override.prefer)) {
      throw new PaperflowError(
        "RUNTIME_CONFIG_INVALID",
        `Preferred provider is unavailable in slot ${requirement.slotId}: ${override.prefer}`,
      );
    }
    head = override.prefer;
    order = [head, ...order.filter((provider) => provider !== head)];
  }
  if (override?.alternatives !== undefined) {
    const tail = override.alternatives;
    for (const provider of tail) {
      if (!declared.includes(provider) || disabled.has(provider) || provider === head) {
        throw new PaperflowError(
          "RUNTIME_CONFIG_INVALID",
          `Invalid alternative ${provider} for slot ${requirement.slotId}`,
        );
      }
    }
    order = head === undefined ? [] : [head, ...tail];
  }
  if (override?.adapter !== undefined && head === undefined) {
    throw new PaperflowError(
      "RUNTIME_CONFIG_INVALID",
      `Adapter pin for ${requirement.capabilityId} has no surviving provider`,
    );
  }
  return {
    order,
    ...(head === undefined ? {} : { head }),
    ...(override?.adapter === undefined ? {} : { pin: override.adapter }),
    fallback: override?.onUnavailable === "block" ? "block" : requirement.fallback,
    authorization: override?.agentDirect ?? "deny",
    ...(override === undefined ? {} : { override }),
  };
}

function selectionReason(
  providerId: string,
  requirement: SlotProviderRequirement,
  effective: EffectiveCandidates,
): SelectionReasonCode {
  if (effective.override?.prefer === providerId) return "PROJECT_PREFERRED";
  if (requirement.providers.preferred.includes(providerId)) return "PACK_PREFERRED";
  if (effective.override?.alternatives?.includes(providerId)) return "PROJECT_ALTERNATIVE";
  return "PACK_ALTERNATIVE";
}

function findEvidence<T extends string>(
  values: readonly RequirementEvidence<T>[],
  id: T,
  source: string,
): RequirementEvidence<T> {
  return values.find((item) => item.id === id) ?? { id, state: "unknown", source, detail: {} };
}

function reasonForProblem(problem: RequirementEvidence, preferred: boolean): ProviderReasonCode {
  const isMode = !problem.id.startsWith("runtime.");
  if (isMode) {
    if (preferred) {
      return problem.state === "missing"
        ? "DISPATCH_MODE_PREFERRED_MISSING"
        : "DISPATCH_MODE_PREFERRED_UNKNOWN";
    }
    return problem.state === "missing"
      ? "DISPATCH_MODE_REQUIRED_MISSING"
      : "DISPATCH_MODE_REQUIRED_UNKNOWN";
  }
  if (preferred) {
    return problem.state === "missing" ? "RUNTIME_PREFERRED_MISSING" : "RUNTIME_PREFERRED_UNKNOWN";
  }
  return problem.state === "missing" ? "RUNTIME_REQUIRED_MISSING" : "RUNTIME_REQUIRED_UNKNOWN";
}

function assess(
  requirement: SlotProviderRequirement,
  rawEvidence: DiscoveryEvidence,
): ResolutionAttempt {
  const evidence = discoveryEvidenceForRequirement(rawEvidence, requirement.capabilityId);
  const requiredProblems: RequirementEvidence[] = [];
  const preferredProblems: RequirementEvidence[] = [];
  if (evidence.availability !== "available") {
    return {
      providerId: evidence.providerId,
      adapter: evidence.adapter,
      accepted: false,
      reasonCode: evidence.reasonCode,
      source: evidence.source,
      availability: evidence.availability,
      requiredProblems,
      preferredProblems,
      ...(evidence.version === undefined ? {} : { version: evidence.version }),
      ...(evidence.fingerprint === undefined ? {} : { fingerprint: evidence.fingerprint }),
      ...(evidence.locator === undefined ? {} : { locator: evidence.locator }),
    };
  }
  const mode = findEvidence(
    evidence.dispatchModeEvidence,
    requirement.dispatch.mode.id,
    evidence.source,
  );
  if (mode.state !== "available") {
    (requirement.dispatch.mode.requirement === "required" ? requiredProblems : preferredProblems).push(mode);
  }
  for (const token of requirement.dispatch.runtime.required) {
    const fact = findEvidence(evidence.runtimeEvidence, token, evidence.source);
    if (fact.state !== "available") requiredProblems.push(fact);
  }
  for (const token of requirement.dispatch.runtime.preferred) {
    const fact = findEvidence(evidence.runtimeEvidence, token, evidence.source);
    if (fact.state !== "available") preferredProblems.push(fact);
  }
  const accepted = requiredProblems.length === 0;
  return {
    providerId: evidence.providerId,
    adapter: evidence.adapter,
    accepted,
    reasonCode: accepted
      ? preferredProblems.length > 0
        ? reasonForProblem(preferredProblems[0] as RequirementEvidence, true)
        : "PROVIDER_AVAILABLE"
      : reasonForProblem(requiredProblems[0] as RequirementEvidence, false),
    source: evidence.source,
    availability: evidence.availability,
    requiredProblems,
    preferredProblems,
    ...(evidence.version === undefined ? {} : { version: evidence.version }),
    ...(evidence.fingerprint === undefined ? {} : { fingerprint: evidence.fingerprint }),
    ...(evidence.locator === undefined ? {} : { locator: evidence.locator }),
  };
}

function evaluateAgentDirect(
  requirement: SlotProviderRequirement,
  effective: EffectiveCandidates,
  host: HostCapabilitySnapshot,
): AgentDirectFallbackDecision {
  if (effective.authorization !== "allow") {
    return { kind: "agent-direct", status: "authorization-required", reasonCode: "AGENT_DIRECT_NOT_AUTHORIZED", requiredProblems: [], preferredProblems: [] };
  }
  const requiredProblems: RequirementEvidence[] = [];
  const preferredProblems: RequirementEvidence[] = [];
  if (host.agentDirect.state !== "available") requiredProblems.push(host.agentDirect);
  const mode = findEvidence(host.dispatchModeEvidence, requirement.dispatch.mode.id, `host:${host.profileId}`);
  if (mode.state !== "available") {
    (requirement.dispatch.mode.requirement === "required" ? requiredProblems : preferredProblems).push(mode);
  }
  for (const token of requirement.dispatch.runtime.required) {
    const fact = findEvidence(host.runtimeEvidence, token, `host:${host.profileId}`);
    if (fact.state !== "available") requiredProblems.push(fact);
  }
  for (const token of requirement.dispatch.runtime.preferred) {
    const fact = findEvidence(host.runtimeEvidence, token, `host:${host.profileId}`);
    if (fact.state !== "available") preferredProblems.push(fact);
  }
  if (requiredProblems.length > 0) {
    return {
      kind: "agent-direct",
      status: "blocked",
      reasonCode: requiredProblems.some((problem) => problem.state === "unknown")
        ? "HOST_CAPABILITY_UNKNOWN"
        : "HOST_CAPABILITY_MISSING",
      requiredProblems,
      preferredProblems,
    };
  }
  return {
    kind: "agent-direct",
    status: "authorized",
    reasonCode: "AUTHORIZED_AGENT_DIRECT_FALLBACK",
    requiredProblems,
    preferredProblems,
  };
}

function isSelected(requirement: SlotProviderRequirement, options: ResolveOptions): boolean {
  return (
    (options.selectedSlots?.includes(requirement.slotId) ?? false) ||
    (options.selectedCapabilities?.includes(requirement.capabilityId) ?? false)
  );
}

/** Pure deterministic resolution. It never evaluates dispatch.when. */
export function resolveProviders(
  plan: PackProviderPlan,
  config: RuntimeConfig,
  discovery: readonly DiscoveryEvidence[],
  options: ResolveOptions,
): ResolutionPlan {
  validateHostSnapshot(options.host);
  if (
    plan.normalizedSchemaVersion !== 1 ||
    plan.pack.descriptorSchema !== "ai4s.workflow-pack/v1" ||
    plan.pack.providerRegistrySchemaVersion !== 4 ||
    plan.pack.paperflowPackApi.min > 1 ||
    plan.pack.paperflowPackApi.max < 1
  ) {
    throw new PaperflowError("PACK_SCHEMA_UNSUPPORTED", "Provider plan is not compatible with this runtime");
  }
  const slotIds = plan.requirements.map((requirement) => requirement.slotId);
  const capabilityIds = plan.requirements.map((requirement) => requirement.capabilityId);
  if (new Set(slotIds).size !== slotIds.length || new Set(capabilityIds).size !== capabilityIds.length) {
    throw new PaperflowError("PACK_CONTRACT_INVALID", "Provider plan contains duplicate slot/capability ids");
  }
  if (config.pack.id !== plan.pack.id || config.pack.version !== plan.pack.version) {
    throw new PaperflowError(
      "RUNTIME_CONFIG_PACK_MISMATCH",
      `Runtime config selects ${config.pack.id}@${config.pack.version}, loaded pack is ${plan.pack.id}@${plan.pack.version}`,
    );
  }
  if ((options.selectedSlots?.length ?? 0) === 0 && (options.selectedCapabilities?.length ?? 0) === 0) {
    throw new PaperflowError(
      "PROVIDER_SELECTION_REQUIRED",
      "Provider resolution requires explicit slot or capability selection",
    );
  }
  const selected = plan.requirements.filter((requirement) => isSelected(requirement, options));
  const requestedSlots = new Set(options.selectedSlots ?? []);
  const requestedCapabilities = new Set(options.selectedCapabilities ?? []);
  for (const slot of requestedSlots) {
    if (!plan.requirements.some((requirement) => requirement.slotId === slot)) {
      throw new PaperflowError("PROVIDER_SELECTION_INVALID", `Unknown slot: ${slot}`);
    }
  }
  for (const capability of requestedCapabilities) {
    if (!plan.requirements.some((requirement) => requirement.capabilityId === capability)) {
      throw new PaperflowError("PROVIDER_SELECTION_INVALID", `Unknown capability: ${capability}`);
    }
  }
  const adapterOrder = options.adapterOrder ?? options.host.adapters;
  if (
    new Set(adapterOrder).size !== adapterOrder.length ||
    adapterOrder.some(
      (adapter) =>
        (adapter !== "agent-skill" && adapter !== "cli") || !options.host.adapters.includes(adapter),
    )
  ) {
    throw new PaperflowError(
      "HOST_SNAPSHOT_INVALID",
      "Adapter order must contain unique adapters advertised by the active host",
    );
  }
  const discoveryKeys = new Set<string>();
  for (const item of discovery) {
    const key = `${item.providerId}\0${item.adapter}`;
    if (discoveryKeys.has(key)) {
      throw new PaperflowError(
        "PROVIDER_SELECTION_INVALID",
        `Duplicate discovery evidence for ${item.providerId}/${item.adapter}`,
      );
    }
    discoveryKeys.add(key);
  }
  const requirements: SlotCapabilityResolution[] = [];
  for (const requirement of selected.sort((a, b) => a.slotId.localeCompare(b.slotId))) {
    const effective = effectiveCandidates(requirement, config.bindings[requirement.capabilityId]);
    const attempts: ResolutionAttempt[] = [];
    let accepted: ResolutionAttempt | undefined;
    for (const providerId of effective.order) {
      const order = providerId === effective.head && effective.pin ? [effective.pin] : adapterOrder;
      for (const adapter of order) {
        const evidence = discovery.find(
          (item) => item.providerId === providerId && item.adapter === adapter,
        ) ?? {
          providerId,
          adapter,
          availability: "missing" as const,
          source: "discovery",
          dispatchModeEvidence: [],
          runtimeEvidence: [],
          reasonCode: "PROVIDER_NOT_FOUND" as const,
          detail: {},
        };
        const attempt = assess(requirement, evidence);
        attempts.push(attempt);
        if (attempt.accepted) {
          accepted = attempt;
          break;
        }
      }
      if (accepted) break;
    }
    if (accepted?.locator && accepted.fingerprint) {
      const degraded = accepted.preferredProblems.length > 0;
      requirements.push({
        slotId: requirement.slotId,
        slotScope: requirement.slotScope,
        capabilityId: requirement.capabilityId,
        declarationStatus: requirement.declarationStatus,
        status: degraded ? "degraded" : "resolved",
        selected: {
          providerId: accepted.providerId,
          adapter: accepted.adapter,
          source: accepted.source,
          locator: accepted.locator,
          ...(accepted.version === undefined ? {} : { version: accepted.version }),
          fingerprint: accepted.fingerprint,
          runtimeAssessment: degraded ? "degraded" : "ready",
          preferredProblems: accepted.preferredProblems,
        },
        attempts,
        selectionReason: selectionReason(accepted.providerId, requirement, effective),
      });
      continue;
    }
    if (requirement.declarationStatus === "gap" && attempts.length === 0) {
      attempts.push({
        providerId: "",
        adapter: "agent-skill",
        accepted: false,
        reasonCode: "PROVIDER_DECLARED_GAP",
        source: "pack",
        availability: "missing",
        requiredProblems: [],
        preferredProblems: [],
      });
    }
    const fallback =
      effective.fallback === "agent-direct"
        ? evaluateAgentDirect(requirement, effective, options.host)
        : undefined;
    const blockingCode =
      fallback?.status === "authorized"
        ? undefined
        : fallback === undefined
          ? "PROVIDER_BLOCKED"
          : fallback.reasonCode;
    requirements.push({
      slotId: requirement.slotId,
      slotScope: requirement.slotScope,
      capabilityId: requirement.capabilityId,
      declarationStatus: requirement.declarationStatus,
      status: fallback?.status === "authorized" ? "fallback-authorized" : "blocked",
      ...(fallback === undefined ? {} : { fallback }),
      attempts,
      ...(blockingCode === undefined ? {} : { blockingCode }),
    });
  }
  return {
    schemaVersion: 1,
    inputFingerprints: {
      packId: plan.pack.id,
      packVersion: plan.pack.version,
      packFingerprint: plan.pack.fingerprint,
      configFingerprint: config.fingerprint,
      hostProfile: options.host.profileId,
      hostFingerprint: options.host.fingerprint,
      resolverVersion: RESOLVER_VERSION,
    },
    requirements,
  };
}

export function classifyProviderFailure(code: ProviderFailureCode): ProviderFailureDisposition {
  switch (code) {
    case "PROVIDER_UNAVAILABLE":
    case "PROVIDER_PREFLIGHT_FAILED":
    case "PROVIDER_START_FAILED":
      return { code, automaticAlternativeAllowed: true, agentDirectAllowed: true, eventEligible: "none" };
    case "PROVIDER_EXECUTION_FAILED":
      return { code, automaticAlternativeAllowed: false, agentDirectAllowed: false, eventEligible: "post-start-rebound" };
    case "GATE_FAILED":
      return { code, automaticAlternativeAllowed: false, agentDirectAllowed: false, eventEligible: "none" };
  }
}

export function createAgentDirectUseHandoff(
  resolution: SlotCapabilityResolution,
  authorizedBy: string,
  reason: string,
): AgentDirectUseHandoff {
  if (resolution.status !== "fallback-authorized" || resolution.fallback?.status !== "authorized") {
    throw new PaperflowError(
      "PROVIDER_SELECTION_INVALID",
      `Agent-direct is not authorized for ${resolution.slotId}`,
    );
  }
  if (authorizedBy.trim() === "" || reason.trim() === "") {
    throw new PaperflowError(
      "PROVIDER_SELECTION_INVALID",
      "Agent-direct use requires an authorizer and reason",
    );
  }
  return {
    kind: "agent-direct-use",
    slotId: resolution.slotId,
    capabilityId: resolution.capabilityId,
    authorizedBy: authorizedBy.trim(),
    reason: reason.trim(),
  };
}
