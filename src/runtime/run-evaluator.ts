import { PaperflowError } from "../errors.js";
import { isPortableRelativePath, isRecord } from "./internal.js";
import type { HashedRef, Revision } from "./run-events.js";
import type {
  HistoricalRunState,
  MutationAuthority,
  RunMutationCommand,
  StageRoundState,
  WorkStartedView,
} from "./run-state.js";
import type { CapabilityId, ExactWorkflowPackView, ProviderId, StageId } from "./types.js";

export interface ReceiptAuthorityView {
  readonly ref: HashedRef;
  readonly schema: "paperflow.gate-receipt/v1";
  readonly run_id: string;
  readonly stage_id: StageId;
  readonly round: number;
  readonly gate_id: string;
  readonly pack: { readonly id: string; readonly version: string; readonly closure_fingerprint: string };
  readonly result: "pass" | "pass-degraded" | "fail" | "blocked";
  readonly failed_check_ids: readonly string[];
  readonly repair_stage_id?: StageId;
  readonly inputs: readonly { readonly identity: string; readonly sha256: string; readonly freshness_sha256?: string }[];
  readonly claim_provenance_current?: boolean;
  /** Production evidence adapter comparison against the current evidence profile. */
  readonly evidence_policy_current?: boolean;
}

export interface InvalidationEvidenceView {
  readonly ref: HashedRef;
  readonly rule_id: string;
  readonly artifact_roles: readonly string[];
}

export interface PortableProviderProjection {
  readonly capability_id: CapabilityId;
  readonly execution: "provider" | "agent-direct" | "unresolved";
  readonly provider_id?: ProviderId;
  readonly fallback_event_ids?: readonly string[];
  readonly status: "ready" | "degraded" | "blocked";
  readonly reason_codes: readonly string[];
}

export interface RequiredInputProjection {
  readonly role: string;
  readonly ref: string;
  readonly sha256: string;
}

export interface RunAuthorityView {
  readonly receipts?: readonly ReceiptAuthorityView[];
  readonly currentFingerprints?: Readonly<Record<string, string>>;
  /** Exact evidence-owned declared input closure for a gate, when available. */
  readonly declaredInputIdentities?: Readonly<Record<string, readonly string[]>>;
  readonly invalidationEvidence?: readonly InvalidationEvidenceView[];
  readonly predicates?: Readonly<Record<string, boolean>>;
  readonly providers?: readonly PortableProviderProjection[];
  readonly requiredInputs?: readonly RequiredInputProjection[];
}

export interface RunAuthorityRequest {
  readonly root: string;
  readonly run_id: string;
  readonly revision: Revision;
  readonly purpose: "status" | "resume" | "context" | "manifest" | "mutation";
}

export interface WorkStartAuthorityRequest {
  readonly root: string;
  readonly run_id: string;
  readonly revision: Revision;
  readonly stage_id: StageId;
  readonly round: number;
  readonly capability_id?: CapabilityId;
  readonly purpose: "provider-resolve" | "provider-rebound";
}

export type WorkStartAuthorityState =
  | { readonly status: "not-started" }
  | { readonly status: "started"; readonly view: WorkStartedView };

export interface LegacyImportAuthorityRequest {
  readonly root: string;
  readonly source_file: string;
  readonly pack: ExactWorkflowPackView;
}

export interface LegacyImportAuthority {
  readonly receipts: readonly ReceiptAuthorityView[];
  readonly current: Omit<RunAuthorityView, "receipts">;
}

/** Trusted injection seam owned by the evidence-gates integration milestone. */
export interface RunAuthorityAdapter {
  readonly loadRunAuthority: (request: RunAuthorityRequest) => Promise<RunAuthorityView>;
  readonly loadWorkStartAuthority: (request: WorkStartAuthorityRequest) => Promise<WorkStartAuthorityState>;
  readonly loadLegacyImportAuthority?: (request: LegacyImportAuthorityRequest) => Promise<LegacyImportAuthority>;
}

export function requireRunAuthorityAdapter(
  adapter: RunAuthorityAdapter | undefined,
  purpose: RunAuthorityRequest["purpose"],
): RunAuthorityAdapter {
  if (!adapter) {
    throw new PaperflowError(
      "EVIDENCE_STALE",
      `${purpose} requires the injected evidence-owned run authority adapter`,
    );
  }
  return adapter;
}

export async function loadInjectedRunAuthority(
  adapter: RunAuthorityAdapter | undefined,
  request: RunAuthorityRequest,
): Promise<RunAuthorityView> {
  const value = await requireRunAuthorityAdapter(adapter, request.purpose).loadRunAuthority(request);
  if (!isRecord(value)) throw new PaperflowError("EVIDENCE_STALE", "Injected run authority adapter returned no authority view");
  return value as RunAuthorityView;
}

export async function loadInjectedWorkStartAuthority(
  adapter: RunAuthorityAdapter | undefined,
  request: WorkStartAuthorityRequest,
): Promise<WorkStartAuthorityState> {
  const value = await requireRunAuthorityAdapter(adapter, "mutation").loadWorkStartAuthority(request);
  if (!isRecord(value) || (value.status !== "not-started" && value.status !== "started")) {
    throw new PaperflowError("WORK_START_INVALID", "Injected work-start adapter returned no authenticated state");
  }
  if (value.status === "not-started") {
    if (Object.keys(value).sort().join(",") !== "status") throw new PaperflowError("WORK_START_INVALID", "Not-started authority contains unknown fields");
    return { status: "not-started" };
  }
  if (Object.keys(value).sort().join(",") !== "status,view" || !isRecord(value.view)) {
    throw new PaperflowError("WORK_START_INVALID", "Started-work authority contains missing or unknown fields");
  }
  return { status: "started", view: value.view as unknown as WorkStartedView };
}

export interface GateProjection {
  readonly gate_id: string;
  readonly status: "pass" | "pass-degraded" | "fail" | "blocked" | "stale" | "missing";
  readonly receipt?: HashedRef;
  readonly reason_codes: readonly string[];
}

export interface EvaluatedRunState {
  readonly run_id: string;
  readonly revision: Revision;
  readonly history: HistoricalRunState;
  readonly lifecycle: HistoricalRunState["lifecycle"];
  readonly current?: StageRoundState;
  readonly blocker?: { readonly code: string; readonly event_id?: string; readonly reason_codes: readonly string[] };
  readonly gates: readonly GateProjection[];
  readonly required_inputs: readonly RequiredInputProjection[];
  readonly providers: readonly PortableProviderProjection[];
  readonly next_hard_gate?: { readonly gate_id: string; readonly status: GateProjection["status"]; readonly contract_ref: string };
  readonly diagnostics: readonly { readonly code: string; readonly ref?: string }[];
}

function refEqual(a: HashedRef, b: HashedRef): boolean {
  return a.path === b.path && a.sha256 === b.sha256;
}

function receiptCurrent(
  receipt: ReceiptAuthorityView,
  pack: ExactWorkflowPackView,
  fingerprints: Readonly<Record<string, string>>,
  declaredInputIdentities?: readonly string[],
): { current: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (
    receipt.pack.id !== pack.pinned.id ||
    receipt.pack.version !== pack.pinned.version ||
    receipt.pack.closure_fingerprint !== pack.pinned.closure_fingerprint
  ) reasons.push("foreign-pack");
  const identities = new Set<string>();
  for (const input of receipt.inputs) {
    if (identities.has(input.identity)) reasons.push("duplicate-input");
    identities.add(input.identity);
    if (fingerprints[input.identity] !== (input.freshness_sha256 ?? input.sha256)) reasons.push(`input:${input.identity}`);
  }
  if (declaredInputIdentities) {
    const declared = [...declaredInputIdentities].sort();
    if (
      new Set(declared).size !== declared.length ||
      declared.length !== identities.size ||
      declared.some((identity) => !identities.has(identity))
    ) reasons.push("declared-input-closure");
  } else if (receipt.gate_id === "G6") {
    // G6 is the hard scientific-integrity guard. It cannot be current when the
    // evidence owner has not supplied the complete declared-input closure.
    reasons.push("declared-input-closure");
  }
  if (receipt.gate_id === "G6" && receipt.claim_provenance_current !== true) reasons.push("claim-provenance");
  if (receipt.evidence_policy_current === false) reasons.push("policy:evidence");
  return { current: reasons.length === 0, reasons: [...new Set(reasons)].sort() };
}

function gateProjection(
  history: HistoricalRunState,
  pack: ExactWorkflowPackView,
  gateId: string,
  authority: RunAuthorityView,
): GateProjection {
  const stageIds = new Set(pack.runTopology.stages.filter((stage) => stage.exitGate === gateId).map((stage) => stage.id));
  const terminal = [...history.events].reverse().find(
    (event) =>
      (event.kind === "stage.completed" || event.kind === "stage.blocked") &&
      stageIds.has(event.data.stage_id) &&
      event.data.receipt !== undefined,
  );
  if (!terminal || (terminal.kind !== "stage.completed" && terminal.kind !== "stage.blocked") || !terminal.data.receipt) {
    return { gate_id: gateId, status: "missing", reason_codes: ["RECEIPT_NOT_REFERENCED"] };
  }
  const receipt = (authority.receipts ?? []).find(
    (candidate) =>
      refEqual(candidate.ref, terminal.data.receipt as HashedRef) &&
      candidate.run_id === history.run_id &&
      candidate.stage_id === terminal.data.stage_id &&
      candidate.round === terminal.data.round &&
      candidate.gate_id === gateId,
  );
  if (!receipt) return { gate_id: gateId, status: "missing", reason_codes: ["RECEIPT_MISSING"] };
  const freshness = receiptCurrent(
    receipt,
    pack,
    authority.currentFingerprints ?? {},
    authority.declaredInputIdentities?.[gateId],
  );
  if (!freshness.current) return { gate_id: gateId, status: "stale", receipt: receipt.ref, reason_codes: freshness.reasons };
  return { gate_id: gateId, status: receipt.result, receipt: receipt.ref, reason_codes: [] };
}

function validateProviderProjection(
  values: readonly PortableProviderProjection[],
  history: HistoricalRunState,
  pack: ExactWorkflowPackView,
): readonly PortableProviderProjection[] {
  const result: PortableProviderProjection[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const allowed = new Set(["capability_id", "execution", "provider_id", "fallback_event_ids", "status", "reason_codes"]);
    if (Object.keys(value).some((key) => !allowed.has(key)) || !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$/u.test(value.capability_id) || value.reason_codes.length > 32 || value.reason_codes.some((code) => !/^[A-Z][A-Z0-9_]*$/u.test(code))) {
      throw new PaperflowError("INVALID_RUN_STATE", "Portable provider projection contains unsafe or unknown fields");
    }
    if (seen.has(value.capability_id)) {
      throw new PaperflowError("INVALID_RUN_STATE", "Portable provider projection contains duplicate capabilities");
    }
    seen.add(value.capability_id);
    const current = history.current;
    const binding = pack.runTopology.capabilities.find((entry) => entry.id === value.capability_id);
    if (!current || !current.capability_ids.includes(value.capability_id) || !binding) {
      throw new PaperflowError("INVALID_RUN_STATE", "Portable provider projection is not bound to the active round");
    }
    if (value.execution === "agent-direct") {
      if (value.provider_id || !value.fallback_event_ids || value.fallback_event_ids.length !== 2) {
        throw new PaperflowError("INVALID_RUN_STATE", "Agent-direct provider projection requires only explicit authorization/use refs");
      }
      const [authorizationId, useId] = value.fallback_event_ids;
      const authorization = history.fallback_decisions.find(
        (event) => event.kind === "fallback.authorized" && event.event_id === authorizationId,
      );
      const use = history.fallback_decisions.find(
        (event) => event.kind === "fallback.used" && event.event_id === useId,
      );
      if (
        !authorization || authorization.kind !== "fallback.authorized" ||
        !use || use.kind !== "fallback.used" ||
        use.data.authorization_event_id !== authorization.event_id ||
        authorization.data.stage_id !== current.stage_id ||
        authorization.data.round !== current.round ||
        authorization.data.capability_id !== value.capability_id ||
        use.data.stage_id !== current.stage_id ||
        use.data.round !== current.round ||
        use.data.capability_id !== value.capability_id
      ) {
        throw new PaperflowError("INVALID_RUN_STATE", "Agent-direct projection is not backed by this round's authorize/use events");
      }
    } else if (value.execution === "provider") {
      if (!value.provider_id || value.fallback_event_ids || !binding.providerIds.includes(value.provider_id)) {
        throw new PaperflowError("INVALID_RUN_STATE", "Normal provider projection requires one pack-declared provider id");
      }
    } else if (value.provider_id || value.fallback_event_ids) {
      throw new PaperflowError("INVALID_RUN_STATE", "Unresolved provider projection cannot carry provider or fallback authority");
    }
    if (value.provider_id && !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(value.provider_id)) throw new PaperflowError("INVALID_RUN_STATE", "Portable provider id is invalid");
    result.push({
      capability_id: value.capability_id,
      execution: value.execution,
      ...(value.provider_id ? { provider_id: value.provider_id } : {}),
      ...(value.fallback_event_ids ? { fallback_event_ids: [...value.fallback_event_ids] } : {}),
      status: value.status,
      reason_codes: [...value.reason_codes],
    });
  }
  return result;
}

/** Overlay current receipts/fingerprints/provider facts without mutating historical state. */
export function evaluateRunState(
  history: HistoricalRunState,
  pack: ExactWorkflowPackView,
  authority: RunAuthorityView = {},
): EvaluatedRunState {
  const gates = pack.runTopology.gates.map((gate) => gateProjection(history, pack, gate.id, authority));
  for (let pass = 0; pass < gates.length; pass += 1) {
    let changed = false;
    for (const gateContract of pack.runTopology.gates) {
      const gate = gates.find((entry) => entry.gate_id === gateContract.id);
      if (!gate || (gate.status !== "pass" && gate.status !== "pass-degraded")) continue;
      const reasons: string[] = [];
      for (const dependency of gateContract.upstreamDependencies) {
        const applicable = dependency.predicateId === "always"
          ? true
          : authority.predicates?.[dependency.predicateId];
        if (applicable === undefined) {
          reasons.push(`predicate:${dependency.predicateId}`);
          continue;
        }
        if (!applicable) continue;
        const upstream = gates.find((entry) => entry.gate_id === dependency.gateId);
        const accepted = dependency.requiredStatus === "pass"
          ? upstream?.status === "pass"
          : upstream?.status === "pass" || upstream?.status === "pass-degraded";
        if (!accepted) reasons.push(`upstream:${dependency.gateId}`);
      }
      if (reasons.length > 0) {
        const index = gates.indexOf(gate);
        gates[index] = {
          ...gate,
          status: "stale",
          reason_codes: [...new Set([...gate.reason_codes, ...reasons])].sort(),
        };
        changed = true;
      }
    }
    if (!changed) break;
  }
  const diagnostics: Array<{ code: string; ref?: string }> = [];
  for (const gate of gates) {
    if (gate.status === "stale" || gate.status === "missing") diagnostics.push({ code: `GATE_${gate.status.toUpperCase()}`, ...(gate.receipt ? { ref: gate.receipt.path } : {}) });
  }
  const providers = validateProviderProjection(authority.providers ?? [], history, pack);
  const requiredInputs = (authority.requiredInputs ?? []).map((input) => {
    if (Object.keys(input).sort().join(",") !== "ref,role,sha256" || !/^[a-z][a-z0-9_]*$/u.test(input.role) || !isPortableRelativePath(input.ref) || !/^(?:sha256:)?[0-9a-f]{64}$/u.test(input.sha256)) {
      throw new PaperflowError("INVALID_RUN_STATE", "Required-input projection contains unsafe or unknown fields");
    }
    return { role: input.role, ref: input.ref, sha256: input.sha256 };
  });
  const currentStage = history.current
    ? pack.runTopology.stages.find((stage) => stage.id === history.current?.stage_id)
    : undefined;
  const nextGate = currentStage?.exitGate
    ? pack.runTopology.gates.find((gate) => gate.id === currentStage.exitGate)
    : undefined;
  const nextProjection = nextGate ? gates.find((gate) => gate.gate_id === nextGate.id) : undefined;
  let blocker: EvaluatedRunState["blocker"] = history.blocker
    ? { code: history.blocker.code, event_id: history.blocker.event_id, reason_codes: [] as string[] }
    : undefined;
  if (history.current) {
    const blockedProvider = providers.find(
      (provider) => history.current?.capability_ids.includes(provider.capability_id) && provider.status === "blocked",
    );
    if (blockedProvider) blocker = { code: "PROVIDER_BLOCKED", reason_codes: [...blockedProvider.reason_codes] };
  }
  return {
    run_id: history.run_id,
    revision: history.revision,
    history,
    lifecycle: history.lifecycle,
    ...(history.current ? { current: history.current } : {}),
    ...(blocker ? { blocker } : {}),
    gates,
    required_inputs: requiredInputs,
    providers,
    ...(nextGate && nextProjection ? { next_hard_gate: { gate_id: nextGate.id, status: nextProjection.status, contract_ref: nextGate.contractRef } } : {}),
    diagnostics,
  };
}

function receiptForRef(authority: RunAuthorityView, ref: HashedRef): ReceiptAuthorityView | undefined {
  return authority.receipts?.find((receipt) => refEqual(receipt.ref, ref));
}

/** Narrow mutation guard; it never invokes validators or writes evidence. */
export function evaluatorMutationAuthority(
  pack: ExactWorkflowPackView,
  authority: RunAuthorityView,
  workStarted?: MutationAuthority["workStarted"],
): MutationAuthority {
  return {
    ...(workStarted ? { workStarted } : {}),
    validate(history: HistoricalRunState, command: RunMutationCommand): void {
      if (command.kind === "stage.entered" && command.data.route.kind === "repair") {
        const route = command.data.route;
        const receipt = receiptForRef(authority, route.receipt);
        const blocked = history.events.find(
          (event) => event.event_id === route.blocked_event_id && event.kind === "stage.blocked",
        );
        const blockedStage = blocked?.kind === "stage.blocked"
          ? pack.runTopology.stages.find((stage) => stage.id === blocked.data.stage_id)
          : undefined;
        if (
          !receipt || receipt.schema !== "paperflow.gate-receipt/v1" || receipt.result !== "fail" ||
          !blocked || blocked.kind !== "stage.blocked" ||
          receipt.run_id !== history.run_id ||
          receipt.stage_id !== blocked.data.stage_id ||
          receipt.round !== blocked.data.round ||
          receipt.gate_id !== blockedStage?.exitGate ||
          receipt.pack.id !== pack.pinned.id ||
          receipt.pack.version !== pack.pinned.version ||
          receipt.pack.closure_fingerprint !== pack.pinned.closure_fingerprint
        ) throw new PaperflowError("RECEIPT_INVALID", "Repair route requires the exact bound immutable failing receipt");
        const freshness = receiptCurrent(
          receipt,
          pack,
          authority.currentFingerprints ?? {},
          authority.declaredInputIdentities?.[receipt.gate_id],
        );
        if (!freshness.current) {
          throw new PaperflowError("EVIDENCE_STALE", "Repair receipt is not current for its declared input closure");
        }
        if (receipt.repair_stage_id !== command.data.stage_id || receipt.failed_check_ids.length !== route.failed_check_ids.length || receipt.failed_check_ids.some((id) => !route.failed_check_ids.includes(id))) {
          throw new PaperflowError("RECEIPT_INVALID", "Repair receipt failed-check identity or selected target does not match route");
        }
      }
      if (command.kind === "stage.entered" && command.data.route.kind === "invalidation") {
        const route = command.data.route;
        const evidence = authority.invalidationEvidence?.find((entry) => refEqual(entry.ref, route.evidence));
        const rule = pack.runTopology.invalidationRules.find((entry) => entry.id === route.rule_id);
        if (!evidence || !rule || evidence.rule_id !== route.rule_id || rule.artifactRoles.some((role) => !evidence.artifact_roles.includes(role))) {
          throw new PaperflowError("EVIDENCE_STALE", "Invalidation evidence is missing or does not match the exact pack rule");
        }
        const conditional = rule.conditionalReentry.find((entry) => entry.stageId === command.data.stage_id);
        if (conditional && authority.predicates?.[conditional.predicateId] !== true) throw new PaperflowError("EVIDENCE_STALE", "Invalidation conditional predicate is not currently true");
      }
      if (command.kind === "stage.completed" && command.data.receipt) {
        const receipt = receiptForRef(authority, command.data.receipt);
        const current = history.current;
        const stage = pack.runTopology.stages.find((entry) => entry.id === current?.stage_id);
        const gate = pack.runTopology.gates.find((entry) => entry.id === stage?.exitGate);
        if (!receipt || !current || receipt.run_id !== history.run_id || receipt.stage_id !== current.stage_id || receipt.round !== current.round || receipt.gate_id !== gate?.id) {
          throw new PaperflowError("RECEIPT_INVALID", "Completion receipt does not bind to the active run/stage/round/gate");
        }
        const freshness = receiptCurrent(
          receipt,
          pack,
          authority.currentFingerprints ?? {},
          authority.declaredInputIdentities?.[receipt.gate_id],
        );
        const accepted = receipt.result === "pass" ||
          (receipt.result === "pass-degraded" && gate?.allowDegraded === true && receipt.gate_id !== "G6");
        if (!freshness.current || !accepted) throw new PaperflowError("EVIDENCE_STALE", "Completion receipt is stale or not accepted by the exact gate");
      }
      if (command.kind === "stage.blocked" && command.data.receipt) {
        const receipt = receiptForRef(authority, command.data.receipt);
        const current = history.current;
        const stage = pack.runTopology.stages.find((entry) => entry.id === current?.stage_id);
        if (
          !receipt || receipt.schema !== "paperflow.gate-receipt/v1" || !current ||
          receipt.run_id !== history.run_id || receipt.stage_id !== current.stage_id ||
          receipt.round !== current.round || receipt.gate_id !== stage?.exitGate ||
          receipt.pack.id !== pack.pinned.id || receipt.pack.version !== pack.pinned.version ||
          receipt.pack.closure_fingerprint !== pack.pinned.closure_fingerprint ||
          (receipt.result !== "fail" && receipt.result !== "blocked")
        ) {
          throw new PaperflowError("RECEIPT_INVALID", "Blocked receipt does not bind to a failing active run/stage/round/gate");
        }
        const freshness = receiptCurrent(
          receipt,
          pack,
          authority.currentFingerprints ?? {},
          authority.declaredInputIdentities?.[receipt.gate_id],
        );
        if (!freshness.current) {
          throw new PaperflowError("EVIDENCE_STALE", "Blocked receipt is stale for its declared input closure");
        }
      }
      if (command.kind === "stage.entered" && command.data.stage_id === "S8") {
        const evaluated = evaluateRunState(history, pack, authority);
        if (evaluated.gates.find((gate) => gate.gate_id === "G6")?.status !== "pass") {
          throw new PaperflowError("EVIDENCE_STALE", "S8 requires an exact current PASS G6 receipt");
        }
      }
    },
  };
}
