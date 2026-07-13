import { PaperflowError } from "../errors.js";
import { loadRuntimeConfig } from "./config.js";
import { discoverProviders } from "./discovery.js";
import { readProviderLock, validateProviderLock } from "./lock.js";
import { loadPackProviderPlan } from "./pack.js";
import { resolveProviders } from "./resolve.js";
import type {
  DiscoveryContext,
  DoctorCheck,
  DoctorContext,
  DoctorDiagnostic,
  DoctorReportV1,
} from "./types.js";
import { installDoctorDiagnostics, type InstallDoctorOptions, workspaceDoctorDiagnostics } from "../lifecycle-doctor.js";

const extensionChecks = new Map<string, DoctorCheck>();

/** Extension seam for installer/init checks. Registration itself performs no I/O. */
export function registerDoctorCheck(id: string, check: DoctorCheck): () => void {
  if (extensionChecks.has(id)) throw new Error(`Doctor check already registered: ${id}`);
  extensionChecks.set(id, check);
  return () => extensionChecks.delete(id);
}

function diagnosticFromError(scope: DoctorDiagnostic["scope"], error: unknown): DoctorDiagnostic {
  if (error instanceof PaperflowError) {
    return {
      code: error.code,
      severity: "error",
      scope,
      summary: error.message,
      evidence: {},
      remediation: scope === "pack" ? "Supply a compatible installed workflow pack root." : "Correct the portable project configuration.",
    };
  }
  return {
    code: "DOCTOR_CHECK_FAILED",
    severity: "error",
    scope,
    summary: error instanceof Error ? error.message : String(error),
    evidence: {},
  };
}

function compareDiagnostic(a: DoctorDiagnostic, b: DoctorDiagnostic): number {
  return (
    a.scope.localeCompare(b.scope) ||
    a.code.localeCompare(b.code) ||
    (a.capabilityId ?? "").localeCompare(b.capabilityId ?? "") ||
    (a.providerId ?? "").localeCompare(b.providerId ?? "") ||
    (a.slotId ?? "").localeCompare(b.slotId ?? "")
  );
}

function report(diagnostics: readonly DoctorDiagnostic[]): DoctorReportV1 {
  const sorted = [...diagnostics].sort(compareDiagnostic);
  return {
    schema: "paperflow.doctor/v1",
    summary: {
      info: sorted.filter((item) => item.severity === "info").length,
      warning: sorted.filter((item) => item.severity === "warning").length,
      error: sorted.filter((item) => item.severity === "error").length,
    },
    diagnostics: sorted,
  };
}

export interface RunDoctorOptions {
  readonly packRoot: string;
  readonly discoveryContext: DiscoveryContext;
  readonly selectedSlots?: readonly string[];
  readonly selectedCapabilities?: readonly string[];
  readonly install?: InstallDoctorOptions | false;
}

/** Read-only and offline doctor. It never creates .paperflow/local. */
export async function runDoctor(root: string, options: RunDoctorOptions): Promise<DoctorReportV1> {
  const diagnostics: DoctorDiagnostic[] = [];
  diagnostics.push(...await workspaceDoctorDiagnostics(root));
  if (options.install) {
    try { diagnostics.push(...await installDoctorDiagnostics(options.install)); }
    catch (error) { diagnostics.push(diagnosticFromError("install", error)); }
  }
  let plan;
  try {
    plan = await loadPackProviderPlan(options.packRoot);
    diagnostics.push({
      code: "PACK_READY",
      severity: "info",
      scope: "pack",
      summary: `${plan.pack.id}@${plan.pack.version} is compatible`,
      evidence: { schema: plan.pack.descriptorSchema, providerRegistryVersion: plan.pack.providerRegistrySchemaVersion },
    });
  } catch (error) {
    diagnostics.push(diagnosticFromError("pack", error));
  }

  let config;
  try {
    config = await loadRuntimeConfig(root, plan);
    diagnostics.push({
      code: "RUNTIME_CONFIG_READY",
      severity: "info",
      scope: "config",
      summary: "Portable ai4s.yaml is valid",
      evidence: { packId: config.pack.id, packVersion: config.pack.version },
    });
  } catch (error) {
    diagnostics.push(diagnosticFromError("config", error));
  }
  if (plan) {
    for (const requirement of plan.requirements) {
      const selected =
        options.selectedSlots?.includes(requirement.slotId) ||
        options.selectedCapabilities?.includes(requirement.capabilityId);
      if (requirement.declarationStatus === "gap" && !selected) {
        diagnostics.push({
          code: "PROVIDER_DECLARED_GAP",
          severity: "info",
          scope: "provider",
          slotId: requirement.slotId,
          capabilityId: requirement.capabilityId,
          summary: `Unselected slot ${requirement.slotId} is a pack-declared provider gap`,
          evidence: { selected: false, fallback: requirement.fallback },
        });
      }
    }
  }

  let discovery;
  if (plan) {
    try {
      discovery = await discoverProviders(plan, options.discoveryContext);
      const selectedProviders = new Set(
        plan.requirements
          .filter(
            (item) =>
              options.selectedSlots?.includes(item.slotId) ||
              options.selectedCapabilities?.includes(item.capabilityId),
          )
          .flatMap((item) => [...item.providers.preferred, ...item.providers.alternatives]),
      );
      for (const item of discovery) {
        if (item.availability === "available") continue;
        const selected = selectedProviders.has(item.providerId);
        diagnostics.push({
          code: item.reasonCode,
          severity:
            selected && item.availability === "ambiguous"
              ? "error"
              : item.availability === "ambiguous"
                ? "warning"
                : "info",
          scope: "discovery",
          providerId: item.providerId,
          summary: `${item.providerId} (${item.adapter}) is ${item.availability}`,
          evidence: { adapter: item.adapter, source: item.source, availability: item.availability },
          ...(selected
            ? { remediation: `Install or repair provider '${item.providerId}', or choose a declared alternative.` }
            : {}),
        });
      }
    } catch (error) {
      diagnostics.push(diagnosticFromError("discovery", error));
    }
  }

  let resolution;
  const hasSelection =
    (options.selectedSlots?.length ?? 0) > 0 || (options.selectedCapabilities?.length ?? 0) > 0;
  if (plan && config && discovery && hasSelection) {
    try {
      resolution = resolveProviders(plan, config, discovery, {
        host: options.discoveryContext.host,
        ...(options.selectedSlots === undefined ? {} : { selectedSlots: options.selectedSlots }),
        ...(options.selectedCapabilities === undefined
          ? {}
          : { selectedCapabilities: options.selectedCapabilities }),
      });
      for (const item of resolution.requirements) {
        if (item.declarationStatus === "gap") {
          diagnostics.push({
            code: "PROVIDER_DECLARED_GAP",
            severity: item.status === "fallback-authorized" ? "warning" : "error",
            scope: "provider",
            slotId: item.slotId,
            capabilityId: item.capabilityId,
            summary: `Selected slot ${item.slotId} is a pack-declared provider gap`,
            evidence: { fallbackStatus: item.fallback?.status ?? "blocked" },
            remediation: "Authorize the declared agent-direct fallback or install a future pack-declared provider.",
          });
        }
        if (item.status === "blocked") {
          diagnostics.push({
            code: item.blockingCode ?? "PROVIDER_BLOCKED",
            severity: "error",
            scope: "provider",
            slotId: item.slotId,
            capabilityId: item.capabilityId,
            summary: `No usable provider for ${item.slotId} (${item.capabilityId})`,
            evidence: { attempts: item.attempts.map((attempt) => ({ providerId: attempt.providerId, adapter: attempt.adapter, reason: attempt.reasonCode })) },
            remediation: "Repair a declared provider or make an explicitly permitted capability-scoped fallback decision.",
          });
        } else if (item.status === "fallback-authorized") {
          diagnostics.push({
            code: "AUTHORIZED_AGENT_DIRECT_FALLBACK",
            severity: "warning",
            scope: "runtime",
            slotId: item.slotId,
            capabilityId: item.capabilityId,
            summary: `Agent-direct fallback is authorized for ${item.capabilityId}`,
            evidence: { degraded: true },
          });
        } else if (item.status === "degraded") {
          const preferred = item.selected?.preferredProblems[0];
          const degradationCode = preferred?.id.startsWith("runtime.")
            ? preferred.state === "missing"
              ? "RUNTIME_PREFERRED_MISSING"
              : "RUNTIME_PREFERRED_UNKNOWN"
            : preferred?.state === "missing"
              ? "DISPATCH_MODE_PREFERRED_MISSING"
              : "DISPATCH_MODE_PREFERRED_UNKNOWN";
          diagnostics.push({
            code: degradationCode,
            severity: "warning",
            scope: "runtime",
            slotId: item.slotId,
            capabilityId: item.capabilityId,
            ...(item.selected === undefined ? {} : { providerId: item.selected.providerId }),
            summary: `Provider ${item.selected?.providerId ?? "selection"} is usable with preferred runtime degradation`,
            evidence: { preferredProblems: item.selected?.preferredProblems.map((problem) => ({ id: problem.id, state: problem.state })) ?? [] },
          });
        } else {
          diagnostics.push({
            code: "PROVIDER_RESOLVED",
            severity: "info",
            scope: "provider",
            slotId: item.slotId,
            capabilityId: item.capabilityId,
            ...(item.selected === undefined ? {} : { providerId: item.selected.providerId }),
            summary: `Resolved ${item.slotId} to ${item.selected?.providerId ?? "provider"}`,
            evidence: { adapter: item.selected?.adapter },
          });
        }
      }
    } catch (error) {
      diagnostics.push(diagnosticFromError("provider", error));
    }
  }

  let lock = null;
  try {
    lock = await readProviderLock(root);
    if (!lock) {
      diagnostics.push({
        code: "PROVIDER_LOCK_MISSING",
        severity: hasSelection ? "warning" : "info",
        scope: "lock",
        summary: "No local provider lock exists",
        evidence: {},
        remediation: "Run 'paperflow providers resolve' to write the reconstructible local lock.",
      });
    } else if (resolution) {
      const validation = await validateProviderLock(
        lock,
        resolution.inputFingerprints,
        resolution.requirements.map((item) => item.slotId),
        discovery ?? [],
      );
      diagnostics.push({
        code: validation.current ? "PROVIDER_LOCK_CURRENT" : "PROVIDER_LOCK_STALE",
        severity: validation.current ? "info" : "error",
        scope: "lock",
        summary: validation.current ? "Local provider lock is current" : "Local provider lock is stale",
        evidence: { reasons: validation.reasons },
        ...(validation.current ? {} : { remediation: "Run an explicit provider refresh before work starts." }),
      });
    }
  } catch (error) {
    diagnostics.push(diagnosticFromError("lock", error));
  }

  const context: DoctorContext = {
    root,
    ...(plan === undefined ? {} : { plan }),
    ...(config === undefined ? {} : { config }),
    ...(discovery === undefined ? {} : { discovery }),
    ...(resolution === undefined ? {} : { resolution }),
    lock,
  };
  for (const [, check] of [...extensionChecks.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    try {
      diagnostics.push(...(await check(context)));
    } catch (error) {
      diagnostics.push(diagnosticFromError("install", error));
    }
  }
  return report(diagnostics);
}

export function doctorExitCode(value: DoctorReportV1): 0 | 1 {
  return value.summary.error > 0 ? 1 : 0;
}

export function renderDoctorHuman(value: DoctorReportV1): string {
  const lines = value.diagnostics.map((item) => {
    const subject = [item.slotId, item.capabilityId, item.providerId].filter(Boolean).join(" / ");
    const prefix = `${item.severity.toUpperCase()} ${item.code}`;
    return `${prefix}${subject ? ` [${subject}]` : ""}: ${item.summary}${item.remediation ? `\n  fix: ${item.remediation}` : ""}`;
  });
  lines.push(
    `doctor: ${value.summary.error} error(s), ${value.summary.warning} warning(s), ${value.summary.info} info`,
  );
  return lines.join("\n");
}
