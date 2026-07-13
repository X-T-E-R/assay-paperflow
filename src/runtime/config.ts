import { readFile } from "node:fs/promises";
import path from "node:path";

import { parse } from "yaml";

import { PaperflowError } from "../errors.js";
import {
  assertKeys,
  capability,
  enumValue,
  fingerprint,
  identity,
  isRecord,
  uniqueStrings,
} from "./internal.js";
import type {
  AdapterKind,
  PackProviderPlan,
  PortableBindingOverride,
  RuntimeConfig,
} from "./types.js";

export const RUNTIME_CONFIG_FILE = "ai4s.yaml";

const identityArray = (value: unknown, location: string): readonly string[] =>
  uniqueStrings(value, location).map((entry, index) => identity(entry, `${location}[${index}]`));

function decodeBinding(value: unknown, location: string): PortableBindingOverride {
  if (!isRecord(value)) {
    throw new PaperflowError("RUNTIME_CONFIG_INVALID", `${location} must be an object`);
  }
  assertKeys(
    value,
    ["prefer", "adapter", "alternatives", "disable", "on_unavailable", "agent_direct"],
    location,
  );
  const prefer = value.prefer === undefined ? undefined : identity(value.prefer, `${location}.prefer`);
  const adapter =
    value.adapter === undefined
      ? undefined
      : enumValue(value.adapter, ["agent-skill", "cli"] as const, `${location}.adapter`);
  const alternatives =
    value.alternatives === undefined
      ? undefined
      : identityArray(value.alternatives, `${location}.alternatives`);
  const disable =
    value.disable === undefined ? [] : identityArray(value.disable, `${location}.disable`);
  const onUnavailable =
    value.on_unavailable === undefined
      ? "inherit"
      : enumValue(value.on_unavailable, ["inherit", "block"] as const, `${location}.on_unavailable`);
  const agentDirect =
    value.agent_direct === undefined
      ? "deny"
      : enumValue(value.agent_direct, ["allow", "deny"] as const, `${location}.agent_direct`);
  return {
    ...(prefer === undefined ? {} : { prefer }),
    ...(adapter === undefined ? {} : { adapter: adapter as AdapterKind }),
    ...(alternatives === undefined ? {} : { alternatives }),
    disable,
    onUnavailable,
    agentDirect,
  };
}

/** Decode the one closed portable ai4s.yaml contract. */
export function decodeRuntimeConfig(value: unknown, plan?: PackProviderPlan): RuntimeConfig {
  if (!isRecord(value)) {
    throw new PaperflowError("RUNTIME_CONFIG_INVALID", `${RUNTIME_CONFIG_FILE} must be an object`);
  }
  assertKeys(value, ["schema", "pack", "context_profile", "policy", "bindings"], RUNTIME_CONFIG_FILE);
  if (value.schema !== 1) {
    throw new PaperflowError("RUNTIME_CONFIG_UNSUPPORTED", "ai4s.yaml schema must be 1");
  }
  if (!isRecord(value.pack)) {
    throw new PaperflowError("RUNTIME_CONFIG_INVALID", "ai4s.yaml.pack must be an object");
  }
  assertKeys(value.pack, ["id", "version"], "ai4s.yaml.pack");
  const packId = identity(value.pack.id, "ai4s.yaml.pack.id");
  if (typeof value.pack.version !== "string" || !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(value.pack.version)) {
    throw new PaperflowError("RUNTIME_CONFIG_INVALID", "ai4s.yaml.pack.version must be semver");
  }
  const packVersion = value.pack.version;

  const contextProfile =
    value.context_profile === undefined
      ? undefined
      : identity(value.context_profile, "ai4s.yaml.context_profile");
  if (!isRecord(value.policy)) {
    throw new PaperflowError("RUNTIME_CONFIG_INVALID", "ai4s.yaml.policy must be an object");
  }
  assertKeys(value.policy, ["autonomy", "evidence", "observability"], "ai4s.yaml.policy");
  const policy = {
    autonomy: enumValue(value.policy.autonomy, ["standard", "high"] as const, "ai4s.yaml.policy.autonomy"),
    evidence: enumValue(
      value.policy.evidence,
      ["exploratory", "publication"] as const,
      "ai4s.yaml.policy.evidence",
    ),
    observability: enumValue(
      value.policy.observability,
      ["compact", "full"] as const,
      "ai4s.yaml.policy.observability",
    ),
  };

  if (value.bindings !== undefined && !isRecord(value.bindings)) {
    throw new PaperflowError("RUNTIME_CONFIG_INVALID", "ai4s.yaml.bindings must be an object");
  }
  const bindings: Record<string, PortableBindingOverride> = {};
  for (const [key, binding] of Object.entries(value.bindings ?? {})) {
    const id = capability(key, `ai4s.yaml.bindings key '${key}'`);
    bindings[id] = decodeBinding(binding, `ai4s.yaml.bindings.${id}`);
  }

  if (plan) {
    if (packId !== plan.pack.id || packVersion !== plan.pack.version) {
      throw new PaperflowError(
        "RUNTIME_CONFIG_PACK_MISMATCH",
        `ai4s.yaml selects ${packId}@${packVersion}, loaded pack is ${plan.pack.id}@${plan.pack.version}`,
      );
    }
    validateBindingsAgainstPlan(bindings, plan);
  }

  const normalized = {
    schema: 1 as const,
    pack: { id: packId, version: packVersion },
    ...(contextProfile === undefined ? {} : { contextProfile }),
    policy,
    bindings,
  };
  return { ...normalized, fingerprint: fingerprint(normalized) };
}

function validateBindingsAgainstPlan(
  bindings: Readonly<Record<string, PortableBindingOverride>>,
  plan: PackProviderPlan,
): void {
  const byCapability = new Map<string, Set<string>>();
  const fallbacks = new Map<string, Set<string>>();
  for (const requirement of plan.requirements) {
    const candidates = byCapability.get(requirement.capabilityId) ?? new Set<string>();
    for (const provider of [...requirement.providers.preferred, ...requirement.providers.alternatives]) {
      candidates.add(provider);
    }
    byCapability.set(requirement.capabilityId, candidates);
    const values = fallbacks.get(requirement.capabilityId) ?? new Set<string>();
    values.add(requirement.fallback);
    fallbacks.set(requirement.capabilityId, values);
  }
  for (const [capabilityId, binding] of Object.entries(bindings)) {
    const declared = byCapability.get(capabilityId);
    if (!declared) {
      throw new PaperflowError(
        "RUNTIME_CONFIG_INVALID",
        `Binding capability is not declared by the pack: ${capabilityId}`,
      );
    }
    const referenced = [
      ...(binding.prefer === undefined ? [] : [binding.prefer]),
      ...(binding.alternatives ?? []),
      ...binding.disable,
    ];
    for (const provider of referenced) {
      if (!declared.has(provider)) {
        throw new PaperflowError(
          "RUNTIME_CONFIG_PROVIDER_UNDECLARED",
          `${provider} is not declared for capability ${capabilityId}`,
        );
      }
    }
    if (binding.agentDirect === "allow" && !fallbacks.get(capabilityId)?.has("agent-direct")) {
      throw new PaperflowError(
        "RUNTIME_CONFIG_FALLBACK_WEAKENED",
        `agent_direct cannot be allowed for pack-blocked capability ${capabilityId}`,
      );
    }
  }
}

export async function loadRuntimeConfig(root: string, plan?: PackProviderPlan): Promise<RuntimeConfig> {
  const file = path.join(root, RUNTIME_CONFIG_FILE);
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    throw new PaperflowError("RUNTIME_CONFIG_NOT_FOUND", `Cannot read ${file}`, {
      cause: String(error),
    });
  }
  let parsed: unknown;
  try {
    parsed = parse(raw) as unknown;
  } catch (error) {
    throw new PaperflowError("RUNTIME_CONFIG_INVALID", `Cannot parse ${file}`, {
      cause: String(error),
    });
  }
  return decodeRuntimeConfig(parsed, plan);
}
