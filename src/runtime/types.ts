export type SlotId = string;
export type CapabilityId = string;
export type ProviderId = string;
export type StageId = `S${number}`;
export type SlotScope = StageId | "cross";
export type AdapterKind = "agent-skill" | "cli";
export type EvidenceState = "available" | "missing" | "unknown";
export type ProviderAvailability = EvidenceState | "ambiguous";
export type DispatchModeId =
  | "inline"
  | "worker"
  | "fresh-context"
  | "fresh-panel"
  | "user-session"
  | "backend-defined";
export type RuntimeToken = `runtime.${string}`;

export interface RequirementEvidence<TId extends string = string> {
  readonly id: TId;
  readonly state: EvidenceState;
  readonly source: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface SlotProviderRequirement {
  readonly slotId: SlotId;
  readonly slotScope: SlotScope;
  readonly capabilityId: CapabilityId;
  readonly declarationStatus: "bound" | "planned" | "gap";
  readonly providers: {
    readonly preferred: readonly ProviderId[];
    readonly alternatives: readonly ProviderId[];
  };
  readonly fallback: "block" | "agent-direct";
  readonly dispatch: {
    readonly order: number;
    readonly requirement: "required" | "conditional";
    readonly when: { readonly id: string; readonly description: string };
    readonly mode: {
      readonly id: DispatchModeId;
      readonly requirement: "required" | "preferred";
    };
    readonly runtime: {
      readonly required: readonly RuntimeToken[];
      readonly preferred: readonly RuntimeToken[];
    };
  };
}

export interface PackProviderPlan {
  readonly normalizedSchemaVersion: 1;
  readonly pack: {
    readonly id: string;
    readonly version: string;
    readonly fingerprint: string;
    readonly descriptorSchema: string;
    readonly providerRegistrySchemaVersion: number;
    readonly paperflowPackApi: { readonly min: number; readonly max: number };
  };
  readonly requirements: readonly SlotProviderRequirement[];
}

/** One validated exact-pack view shared by provider, run-state, and evidence consumers. */
export interface ExactWorkflowPackView {
  readonly schema: "paperflow.exact-workflow-pack/v1";
  /** Machine-local source used only by the exact-pack repository retention boundary. */
  readonly sourceRoot: string;
  readonly pinned: {
    readonly id: string;
    readonly version: string;
    readonly closure_fingerprint: string;
  };
  readonly descriptor: Readonly<Record<string, unknown>>;
  readonly slotRegistry: Readonly<Record<string, unknown>>;
  readonly schemas: {
    readonly descriptor: Readonly<Record<string, unknown>>;
    readonly slots: Readonly<Record<string, unknown>>;
    readonly locator: Readonly<Record<string, unknown>>;
  };
  readonly providerPlan: PackProviderPlan;
  /** Runtime-safe topology projected once by the shared exact-pack loader. */
  readonly runTopology: ExactRunTopology;
  readonly closureManifest: readonly {
    readonly path: string;
    readonly bytes: number;
    readonly sha256: string;
  }[];
}

export interface ExactRunTopology {
  readonly stages: readonly {
    readonly id: StageId;
    readonly exitGate: string | null;
    readonly skippable: boolean;
    readonly contractRef: string;
  }[];
  readonly gates: readonly {
    readonly id: string;
    readonly allowDegraded: boolean;
    readonly contractRef: string;
    readonly requiredRoles: readonly string[];
    readonly upstreamDependencies: readonly {
      readonly gateId: string;
      readonly predicateId: string;
      readonly requiredStatus: "pass" | "pass-or-degraded";
    }[];
    readonly checks: readonly {
      readonly id: string;
      readonly predicateId: string;
      readonly repairStages: readonly StageId[];
    }[];
  }[];
  readonly reentryRoutes: readonly {
    readonly id: string;
    readonly from: StageId;
    readonly to: StageId;
  }[];
  readonly invalidationRules: readonly {
    readonly id: string;
    readonly artifactRoles: readonly string[];
    readonly staleGates: readonly string[];
    readonly requiredReentry: readonly StageId[];
    readonly conditionalReentry: readonly {
      readonly stageId: StageId;
      readonly predicateId: string;
    }[];
  }[];
  readonly contextProfiles: readonly {
    readonly id: string;
    readonly required: readonly string[];
    readonly defaultExcluded: readonly string[];
  }[];
  readonly predicates: readonly string[];
  readonly capabilities: readonly {
    readonly id: CapabilityId;
    readonly stageId: StageId | "cross";
    readonly fallback: "block" | "agent-direct";
    readonly providerIds: readonly ProviderId[];
  }[];
}

export interface PortableBindingOverride {
  readonly prefer?: ProviderId;
  readonly adapter?: AdapterKind;
  readonly alternatives?: readonly ProviderId[];
  readonly disable: readonly ProviderId[];
  readonly onUnavailable: "inherit" | "block";
  readonly agentDirect: "allow" | "deny";
}

export interface RuntimeConfig {
  readonly schema: 1;
  readonly pack: { readonly id: string; readonly version: string };
  readonly contextProfile?: string;
  readonly policy: {
    readonly autonomy: "standard" | "high";
    readonly evidence: "exploratory" | "publication";
    readonly observability: "compact" | "full";
  };
  readonly bindings: Readonly<Record<CapabilityId, PortableBindingOverride>>;
  readonly fingerprint: string;
}

export type LocalLocator =
  | { readonly kind: "realpath"; readonly value: string }
  | {
      readonly kind: "executable";
      readonly executable: string;
      readonly argvPrefix: readonly string[];
    };

export type ProviderReasonCode =
  | "PROVIDER_AVAILABLE"
  | "PROVIDER_NOT_FOUND"
  | "PROVIDER_LINK_BROKEN"
  | "PROVIDER_METADATA_INVALID"
  | "PROVIDER_IDENTITY_MISMATCH"
  | "PROVIDER_IDENTITY_AMBIGUOUS"
  | "PROVIDER_AVAILABILITY_UNKNOWN"
  | "PROVIDER_CAPABILITY_MISMATCH"
  | "PROVIDER_VERSION_MISMATCH"
  | "PROVIDER_PROBE_FAILED"
  | "PROVIDER_PROBE_TIMEOUT"
  | "PROVIDER_PROBE_OUTPUT_LIMIT"
  | "DISPATCH_MODE_REQUIRED_MISSING"
  | "DISPATCH_MODE_REQUIRED_UNKNOWN"
  | "DISPATCH_MODE_PREFERRED_MISSING"
  | "DISPATCH_MODE_PREFERRED_UNKNOWN"
  | "RUNTIME_REQUIRED_MISSING"
  | "RUNTIME_REQUIRED_UNKNOWN"
  | "RUNTIME_PREFERRED_MISSING"
  | "RUNTIME_PREFERRED_UNKNOWN"
  | "PROVIDER_DECLARED_GAP"
  | "PROVIDER_BLOCKED";

export interface DiscoveryEvidence {
  readonly providerId: ProviderId;
  readonly adapter: AdapterKind;
  readonly availability: ProviderAvailability;
  readonly source: string;
  readonly locator?: LocalLocator;
  readonly version?: string;
  readonly fingerprint?: string;
  readonly dispatchModeEvidence: readonly RequirementEvidence<DispatchModeId>[];
  readonly runtimeEvidence: readonly RequirementEvidence<RuntimeToken>[];
  readonly reasonCode: ProviderReasonCode;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface HostCapabilitySnapshot {
  readonly schemaVersion: 1;
  readonly hostId: string;
  readonly hostVersion?: string;
  readonly profileId: string;
  readonly adapters: readonly AdapterKind[];
  readonly agentDirect: RequirementEvidence<"agent-direct">;
  readonly dispatchModeEvidence: readonly RequirementEvidence<DispatchModeId>[];
  readonly runtimeEvidence: readonly RequirementEvidence<RuntimeToken>[];
  readonly fingerprint: string;
}

export interface AdvertisedSkillRoot {
  readonly path: string;
  readonly source: string;
}

export interface HostProviderAdvertisement {
  readonly providerId: ProviderId;
  readonly adapter: AdapterKind;
  readonly capabilityIds?: readonly CapabilityId[];
  readonly command?: string;
  readonly argvPrefix?: readonly string[];
  readonly entrypoint?: {
    readonly root: string;
    readonly relativePath: string;
  };
  readonly probe?: {
    readonly args: readonly string[];
    readonly timeoutMs?: number;
    readonly versionPattern?: string;
  };
  readonly fingerprintFiles?: readonly string[];
}

export interface DiscoveryContext {
  readonly host: HostCapabilitySnapshot;
  readonly skillRoots: readonly AdvertisedSkillRoot[];
  readonly advertisements?: readonly HostProviderAdvertisement[];
  readonly pathValue?: string;
  readonly pathExt?: string;
  readonly platform?: NodeJS.Platform;
}

export interface ResolvedProvider {
  readonly providerId: ProviderId;
  readonly adapter: AdapterKind;
  readonly source: string;
  readonly locator: LocalLocator;
  readonly version?: string;
  readonly fingerprint: string;
  readonly runtimeAssessment: "ready" | "degraded";
  readonly preferredProblems: readonly RequirementEvidence[];
}

export interface ResolutionAttempt {
  readonly providerId: ProviderId;
  readonly adapter: AdapterKind;
  readonly accepted: boolean;
  readonly reasonCode: ProviderReasonCode;
  readonly source: string;
  readonly availability: ProviderAvailability;
  readonly requiredProblems: readonly RequirementEvidence[];
  readonly preferredProblems: readonly RequirementEvidence[];
  readonly version?: string;
  readonly fingerprint?: string;
  readonly locator?: LocalLocator;
}

export type FallbackReasonCode =
  | "AUTHORIZED_AGENT_DIRECT_FALLBACK"
  | "AGENT_DIRECT_NOT_AUTHORIZED"
  | "AGENT_DIRECT_NOT_PERMITTED"
  | "HOST_CAPABILITY_UNKNOWN"
  | "HOST_CAPABILITY_MISSING"
  | "PROVIDER_BLOCKED";

export interface AgentDirectFallbackDecision {
  readonly kind: "agent-direct";
  readonly status: "authorized" | "authorization-required" | "blocked";
  readonly reasonCode: FallbackReasonCode;
  readonly requiredProblems: readonly RequirementEvidence[];
  readonly preferredProblems: readonly RequirementEvidence[];
}

export type SelectionReasonCode =
  | "PROJECT_PREFERRED"
  | "PACK_PREFERRED"
  | "PROJECT_ALTERNATIVE"
  | "PACK_ALTERNATIVE";

export interface SlotCapabilityResolution {
  readonly slotId: SlotId;
  readonly slotScope: SlotScope;
  readonly capabilityId: CapabilityId;
  readonly declarationStatus: "bound" | "planned" | "gap";
  readonly status: "resolved" | "degraded" | "blocked" | "fallback-authorized";
  readonly selected?: ResolvedProvider;
  readonly fallback?: AgentDirectFallbackDecision;
  readonly attempts: readonly ResolutionAttempt[];
  readonly selectionReason?: SelectionReasonCode;
  readonly blockingCode?: string;
}

export interface ResolutionInputFingerprints {
  readonly packId: string;
  readonly packVersion: string;
  readonly packFingerprint: string;
  readonly configFingerprint: string;
  readonly hostProfile: string;
  readonly hostFingerprint: string;
  readonly resolverVersion: string;
}

export interface ResolutionPlan {
  readonly schemaVersion: 1;
  readonly inputFingerprints: ResolutionInputFingerprints;
  readonly requirements: readonly SlotCapabilityResolution[];
}

export interface ProviderLockV1 {
  readonly schema_version: 1;
  readonly resolver_version: string;
  readonly resolved_at: string;
  readonly inputs: {
    readonly pack_id: string;
    readonly pack_version: string;
    readonly pack_fingerprint: string;
    readonly config_fingerprint: string;
    readonly host_profile: string;
    readonly host_fingerprint: string;
  };
  readonly slots: Readonly<Record<string, ProviderLockSlot>>;
}

export interface ProviderLockSlot {
  readonly capability_id: CapabilityId;
  readonly slot_scope: SlotScope;
  readonly declaration_status: "bound" | "planned" | "gap";
  readonly status: "resolved" | "degraded" | "unresolved";
  readonly selected?: ResolvedProvider;
  readonly selection_reason?: SelectionReasonCode;
  readonly attempts: readonly ResolutionAttempt[];
  readonly blocking_code?: string;
}

export interface DoctorDiagnostic {
  readonly code: string;
  readonly severity: "info" | "warning" | "error";
  readonly scope: "pack" | "config" | "discovery" | "provider" | "runtime" | "lock" | "install" | "workspace" | "migration";
  readonly slotId?: SlotId;
  readonly capabilityId?: CapabilityId;
  readonly providerId?: ProviderId;
  readonly summary: string;
  readonly evidence: Readonly<Record<string, unknown>>;
  readonly remediation?: string;
}

export interface DoctorReportV1 {
  readonly schema: "paperflow.doctor/v1";
  readonly summary: { readonly info: number; readonly warning: number; readonly error: number };
  readonly diagnostics: readonly DoctorDiagnostic[];
}

export type DoctorCheck = (context: DoctorContext) =>
  | readonly DoctorDiagnostic[]
  | Promise<readonly DoctorDiagnostic[]>;

export interface DoctorContext {
  readonly root: string;
  readonly plan?: PackProviderPlan;
  readonly config?: RuntimeConfig;
  readonly discovery?: readonly DiscoveryEvidence[];
  readonly resolution?: ResolutionPlan;
  readonly lock?: ProviderLockV1 | null;
}

export type ProviderFailureCode =
  | "PROVIDER_UNAVAILABLE"
  | "PROVIDER_PREFLIGHT_FAILED"
  | "PROVIDER_START_FAILED"
  | "PROVIDER_EXECUTION_FAILED"
  | "GATE_FAILED";

export interface ProviderFailureDisposition {
  readonly code: ProviderFailureCode;
  readonly automaticAlternativeAllowed: boolean;
  readonly agentDirectAllowed: boolean;
  readonly eventEligible: "none" | "agent-direct-use" | "post-start-rebound";
}

export interface AgentDirectUseHandoff {
  readonly kind: "agent-direct-use";
  readonly slotId: SlotId;
  readonly capabilityId: CapabilityId;
  readonly authorizedBy: string;
  readonly reason: string;
}

export interface ReboundGrantV1 {
  readonly schema: "paperflow.provider-rebound-grant/v1";
  readonly run_id: string;
  readonly stage_id: StageId;
  readonly round: number;
  readonly capability_id: CapabilityId;
  readonly started_work_receipt: {
    readonly path: string;
    readonly sha256: string;
  };
  readonly old_provider_id: ProviderId;
  readonly new_provider_id: ProviderId;
  readonly candidate_resolution_fingerprint: string;
  readonly rebound_revision: {
    readonly seq: number;
    readonly event_id: string;
  };
}

export interface PostStartReboundRequest {
  readonly kind: "post-start-rebound-request";
  readonly slotId: SlotId;
  readonly capabilityId: CapabilityId;
  readonly oldProviderId: ProviderId;
  readonly newProviderId: ProviderId;
  readonly resolutionFingerprint: string;
}

/** The only provider-runtime results eligible for a run-state decision boundary. */
export type ProviderRunStateHandoff = AgentDirectUseHandoff | PostStartReboundRequest;
