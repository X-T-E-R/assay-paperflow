import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

import { PaperflowError } from "../errors.js";
import { resolveRole } from "../workspace.js";
import {
  atomicReplaceFile,
  isPortableRelativePath,
  isRecord,
  stableJson,
  type AtomicReplaceFaultPoint,
} from "./internal.js";
import { createExactPackRepository, type ExactPackRepository } from "./pack.js";
import {
  encodeRunEvent,
  RUN_JOURNAL_LIMITS,
  assertEventId,
  assertRunId,
  readRunJournal,
  revisionOf,
  type HashedRef,
  type Revision,
  type RunActor,
  type RunCreatedData,
  type RunEventDataMap,
  type RunEventKind,
  type RunEventV1,
  type StageEntryRoute,
} from "./run-events.js";
import { withRunLock, type RunLockOptions } from "./run-lock.js";
import type { CapabilityId, ExactWorkflowPackView, ReboundGrantV1, StageId } from "./types.js";

export type RoundStatus = "active" | "done" | "skipped" | "blocked";

export interface StageRoundState {
  readonly stage_id: StageId;
  readonly round: number;
  readonly capability_ids: readonly CapabilityId[];
  readonly route: StageEntryRoute;
  readonly entered_event_id: string;
  readonly status: RoundStatus;
  readonly terminal_event_id?: string;
  readonly blocker_code?: string;
  readonly receipt?: HashedRef;
}

export interface HistoricalRunState {
  readonly run_id: string;
  readonly revision: Revision;
  readonly lifecycle: "active" | "completed" | "abandoned";
  readonly pack: RunCreatedData["pack"];
  readonly run: Omit<RunCreatedData, "pack">;
  readonly current?: StageRoundState;
  readonly rounds: ReadonlyMap<StageId, readonly StageRoundState[]>;
  readonly blocker?: { readonly code: string; readonly event_id: string };
  readonly fallback_decisions: readonly RunEventV1<"fallback.authorized" | "fallback.used">[];
  readonly provider_rebounds: readonly RunEventV1<"provider.rebound">[];
  readonly events: readonly RunEventV1[];
}

function stateError(message: string, details: Record<string, unknown> = {}): never {
  throw new PaperflowError("INVALID_RUN_STATE", message, details);
}

function transitionError(message: string, details: Record<string, unknown> = {}): never {
  throw new PaperflowError("INVALID_TRANSITION", message, details);
}

function refEqual(a: HashedRef | undefined, b: HashedRef | undefined): boolean {
  return a?.path === b?.path && a?.sha256 === b?.sha256;
}

function activeRound(
  rounds: Map<StageId, StageRoundState[]>,
): StageRoundState | undefined {
  for (const values of rounds.values()) {
    const active = values.find((value) => value.status === "active");
    if (active) return active;
  }
  return undefined;
}

function replaceRound(
  rounds: Map<StageId, StageRoundState[]>,
  replacement: StageRoundState,
): void {
  const values = rounds.get(replacement.stage_id) ?? [];
  const index = values.findIndex((value) => value.round === replacement.round);
  if (index < 0) stateError("Terminal event references an unknown stage round");
  values[index] = replacement;
  rounds.set(replacement.stage_id, values);
}

function validateCapabilities(
  pack: ExactWorkflowPackView,
  stageId: StageId,
  capabilities: readonly CapabilityId[],
): void {
  for (const capability of capabilities) {
    const binding = pack.runTopology.capabilities.find((item) => item.id === capability);
    if (!binding || (binding.stageId !== "cross" && binding.stageId !== stageId)) {
      transitionError(`Capability ${capability} is not applicable to ${stageId}`);
    }
  }
}

function validateEntryRoute(
  pack: ExactWorkflowPackView,
  event: RunEventV1<"stage.entered">,
  created: RunEventV1<"run.created">,
  rounds: Map<StageId, StageRoundState[]>,
  events: readonly RunEventV1[],
): void {
  const data = event.data;
  const preceding = events.filter((item) => item.kind === "stage.entered").at(-1) as RunEventV1<"stage.entered"> | undefined;
  const priorRound = preceding
    ? (rounds.get(preceding.data.stage_id) ?? []).find((item) => item.round === preceding.data.round)
    : undefined;
  const selectedRoute = data.route;
  switch (selectedRoute.kind) {
    case "initial":
      if (preceding || data.stage_id !== created.data.initial_stage_id) {
        transitionError("Initial entry must be the first entry at the frozen initial stage");
      }
      return;
    case "forward": {
      if (!priorRound || priorRound.status === "active") transitionError("Forward entry requires a terminal previous round");
      const from = pack.runTopology.stages.findIndex((stage) => stage.id === priorRound.stage_id);
      if (from < 0 || pack.runTopology.stages[from + 1]?.id !== data.stage_id) {
        transitionError("Forward entry must target the adjacent stage");
      }
      return;
    }
    case "declared-reentry": {
      if (!priorRound || priorRound.status === "active") transitionError("Re-entry requires a terminal previous round");
      const route = pack.runTopology.reentryRoutes.find((candidate) => candidate.id === selectedRoute.route_id);
      if (!route || route.from !== priorRound.stage_id || route.to !== data.stage_id) {
        transitionError("Declared re-entry id/from/to does not match exact pack authority");
      }
      return;
    }
    case "repair": {
      const blockedEvent = events.find((item) => item.event_id === selectedRoute.blocked_event_id);
      if (!blockedEvent || blockedEvent.kind !== "stage.blocked") {
        transitionError("Repair route must reference an earlier stage.blocked event");
      }
      if (blockedEvent.data.receipt && !refEqual(blockedEvent.data.receipt, selectedRoute.receipt)) {
        transitionError("Repair route receipt does not match the blocked event receipt");
      }
      const blockedStage = pack.runTopology.stages.find((stage) => stage.id === blockedEvent.data.stage_id);
      const gate = pack.runTopology.gates.find((item) => item.id === blockedStage?.exitGate);
      if (!gate) transitionError("Repair route references a stage without a repair gate");
      for (const checkId of selectedRoute.failed_check_ids) {
        const check = gate.checks.find((item) => item.id === checkId);
        if (!check || !check.repairStages.includes(data.stage_id)) {
          transitionError(`Repair target ${data.stage_id} is not allowed by ${checkId}`);
        }
      }
      return;
    }
    case "invalidation": {
      if (!priorRound || priorRound.status === "active") {
        transitionError("Invalidation re-entry requires a terminal previous round");
      }
      const rule = pack.runTopology.invalidationRules.find((item) => item.id === selectedRoute.rule_id);
      const allowed = rule && (
        rule.requiredReentry.includes(data.stage_id) ||
        rule.conditionalReentry.some((item) => item.stageId === data.stage_id)
      );
      if (!allowed) transitionError("Invalidation rule does not authorize the selected target");
      return;
    }
  }
}

/** Exhaustive pure replay of historical structure against the one exact pinned pack. */
export function reduceRun(
  events: readonly RunEventV1[],
  pack: ExactWorkflowPackView,
): HistoricalRunState {
  if (events.length === 0 || events[0]?.kind !== "run.created") stateError("Run history must start with run.created");
  const created = events[0] as RunEventV1<"run.created">;
  if (
    created.data.pack.id !== pack.pinned.id ||
    created.data.pack.version !== pack.pinned.version ||
    created.data.pack.closure_fingerprint !== pack.pinned.closure_fingerprint
  ) stateError("Exact pack does not match the run.created pinned triple");
  if (!pack.runTopology.stages.some((stage) => stage.id === created.data.initial_stage_id)) stateError("Initial stage is absent from exact pack");
  if (!pack.runTopology.contextProfiles.some((profile) => profile.id === created.data.context_profile_id)) stateError("Context profile is absent from exact pack");

  const rounds = new Map<StageId, StageRoundState[]>();
  const processed: RunEventV1[] = [];
  const fallback: RunEventV1<"fallback.authorized" | "fallback.used">[] = [];
  const rebounds: RunEventV1<"provider.rebound">[] = [];
  let lifecycle: HistoricalRunState["lifecycle"] = "active";
  let blocker: HistoricalRunState["blocker"];
  for (const event of events) {
    if (event.run_id !== created.run_id) stateError("Run history contains another run id");
    if (lifecycle !== "active") stateError("No event may follow run.closed");
    switch (event.kind) {
      case "run.created":
        if (processed.length !== 0) stateError("run.created may appear only at seq 1");
        break;
      case "stage.entered": {
        if (activeRound(rounds)) transitionError("Only one stage round may be active");
        const stage = pack.runTopology.stages.find((item) => item.id === event.data.stage_id);
        if (!stage) transitionError(`Unknown stage ${event.data.stage_id}`);
        const prior = rounds.get(event.data.stage_id) ?? [];
        const expectedRound = (prior.at(-1)?.round ?? 0) + 1;
        if (event.data.round !== expectedRound) transitionError("Stage round is not the next per-stage round");
        validateCapabilities(pack, event.data.stage_id, event.data.capability_ids);
        validateEntryRoute(pack, event, created, rounds, processed);
        const round: StageRoundState = {
          stage_id: event.data.stage_id,
          round: event.data.round,
          capability_ids: event.data.capability_ids,
          route: event.data.route,
          entered_event_id: event.event_id,
          status: "active",
        };
        rounds.set(event.data.stage_id, [...prior, round]);
        blocker = undefined;
        break;
      }
      case "stage.skipped":
      case "stage.blocked":
      case "stage.completed": {
        const active = activeRound(rounds);
        if (!active || active.stage_id !== event.data.stage_id || active.round !== event.data.round) {
          transitionError(`${event.kind} must target the active stage round`);
        }
        const stage = pack.runTopology.stages.find((item) => item.id === active.stage_id);
        if (event.kind === "stage.skipped" && !stage?.skippable) transitionError(`${active.stage_id} is not skippable`);
        if (event.kind === "stage.completed") {
          if (stage?.exitGate && !event.data.receipt) transitionError(`${active.stage_id} completion requires an immutable gate receipt`);
          if (!stage?.exitGate && !event.data.output_authority) transitionError(`${active.stage_id} completion requires output authority`);
        }
        const status: RoundStatus = event.kind === "stage.completed" ? "done" : event.kind === "stage.skipped" ? "skipped" : "blocked";
        replaceRound(rounds, {
          ...active,
          status,
          terminal_event_id: event.event_id,
          ...(event.kind === "stage.blocked" ? { blocker_code: event.data.blocker_code } : {}),
          ...(event.kind !== "stage.skipped" && event.data.receipt ? { receipt: event.data.receipt } : {}),
        });
        blocker = event.kind === "stage.blocked" ? { code: event.data.blocker_code, event_id: event.event_id } : undefined;
        break;
      }
      case "fallback.authorized": {
        const active = activeRound(rounds);
        const binding = pack.runTopology.capabilities.find((item) => item.id === event.data.capability_id);
        if (!active || active.stage_id !== event.data.stage_id || active.round !== event.data.round || !active.capability_ids.includes(event.data.capability_id) || binding?.fallback !== "agent-direct") {
          transitionError("Fallback authorization must target a capability in the active round");
        }
        fallback.push(event);
        break;
      }
      case "fallback.used": {
        const active = activeRound(rounds);
        const authorization = fallback.find((item) => item.kind === "fallback.authorized" && item.event_id === event.data.authorization_event_id) as RunEventV1<"fallback.authorized"> | undefined;
        const alreadyUsed = fallback.some((item) => item.kind === "fallback.used" && item.data.authorization_event_id === event.data.authorization_event_id);
        if (!active || !authorization || alreadyUsed || authorization.data.stage_id !== event.data.stage_id || authorization.data.round !== event.data.round || authorization.data.capability_id !== event.data.capability_id) {
          transitionError("Fallback use must consume one matching unused authorization in the active round");
        }
        fallback.push(event);
        break;
      }
      case "provider.rebound": {
        const active = activeRound(rounds);
        const binding = pack.runTopology.capabilities.find((item) => item.id === event.data.capability_id);
        if (!active || active.stage_id !== event.data.stage_id || active.round !== event.data.round || !active.capability_ids.includes(event.data.capability_id) || !binding?.providerIds.includes(event.data.old_provider_id) || !binding.providerIds.includes(event.data.new_provider_id)) {
          transitionError("Provider rebound must target a capability in the active round");
        }
        rebounds.push(event);
        break;
      }
      case "run.closed":
        if (activeRound(rounds)) transitionError("A run cannot close with an active round");
        lifecycle = event.data.status;
        break;
    }
    processed.push(event);
  }
  const current = activeRound(rounds);
  const result: HistoricalRunState = {
    run_id: created.run_id,
    revision: revisionOf(events.at(-1) as RunEventV1),
    lifecycle,
    pack: created.data.pack,
    run: {
      goal: created.data.goal,
      deliverable: created.data.deliverable,
      venue: created.data.venue,
      language: created.data.language,
      format: created.data.format,
      context_profile_id: created.data.context_profile_id,
      initial_stage_id: created.data.initial_stage_id,
      ...(created.data.source ? { source: created.data.source } : {}),
      ...(created.data.predecessor_run_id ? { predecessor_run_id: created.data.predecessor_run_id } : {}),
    },
    ...(current ? { current } : {}),
    rounds,
    ...(blocker ? { blocker } : {}),
    fallback_decisions: fallback,
    provider_rebounds: rebounds,
    events,
  };
  return result;
}

export type RunMutationCommand =
  | { readonly kind: "stage.entered"; readonly actor: RunActor; readonly data: Omit<RunEventDataMap["stage.entered"], "round"> }
  | { readonly kind: "stage.skipped"; readonly actor: RunActor; readonly data: Omit<RunEventDataMap["stage.skipped"], "stage_id" | "round"> }
  | { readonly kind: "stage.blocked"; readonly actor: RunActor; readonly data: Omit<RunEventDataMap["stage.blocked"], "stage_id" | "round"> }
  | { readonly kind: "stage.completed"; readonly actor: RunActor; readonly data: Omit<RunEventDataMap["stage.completed"], "stage_id" | "round"> }
  | { readonly kind: "fallback.authorized"; readonly actor: RunActor; readonly data: Omit<RunEventDataMap["fallback.authorized"], "stage_id" | "round" | "mode"> }
  | { readonly kind: "fallback.used"; readonly actor: RunActor; readonly data: Omit<RunEventDataMap["fallback.used"], "stage_id" | "round" | "mode"> }
  | { readonly kind: "provider.rebound"; readonly actor: RunActor; readonly data: Omit<RunEventDataMap["provider.rebound"], "stage_id" | "round"> }
  | { readonly kind: "run.closed"; readonly actor: RunActor; readonly data: RunEventDataMap["run.closed"] };

export interface WorkStartedView {
  readonly schema: "paperflow.work-started-view/v1";
  readonly run_id: string;
  readonly stage_id: StageId;
  readonly round: number;
  readonly capability_id: CapabilityId;
  readonly receipt: HashedRef;
  readonly execution:
    | { readonly kind: "provider"; readonly provider_id: string; readonly provider_fingerprint: string }
    | { readonly kind: "agent-direct"; readonly authorization_event_id: string; readonly use_event_id: string };
}

export interface MutationAuthority {
  readonly validate?: (history: HistoricalRunState, command: RunMutationCommand) => void | Promise<void>;
  readonly workStarted?: WorkStartedView;
}

export interface RunLoadResult {
  readonly events: readonly RunEventV1[];
  readonly pack: ExactWorkflowPackView;
  readonly history: HistoricalRunState;
  readonly journalFile: string;
}

async function journalFile(root: string, runId: string): Promise<string> {
  assertRunId(runId);
  const runtime = await resolveRole(root, "runtime");
  return path.join(runtime, "runs", runId, "events.jsonl");
}

async function exists(target: string): Promise<boolean> {
  try { await stat(target); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function loadRun(
  root: string,
  runId: string,
  repository: ExactPackRepository = createExactPackRepository(root),
): Promise<RunLoadResult> {
  const file = await journalFile(root, runId);
  if (!(await exists(file))) throw new PaperflowError("RUN_NOT_FOUND", `Run not found: ${runId}`);
  const events = await readRunJournal(file, runId);
  const created = events[0];
  if (created?.kind !== "run.created") stateError("Run journal has no creation event");
  const pack = await repository.loadExact(created.data.pack);
  return { events, pack, history: reduceRun(events, pack), journalFile: file };
}

export interface CreateRunInput extends Omit<RunCreatedData, "pack"> {
  readonly actor?: RunActor;
  readonly run_id?: string;
  readonly activate?: boolean;
  readonly now?: Date;
}

export interface CreateRunResult {
  readonly run_id: string;
  readonly event: RunEventV1<"run.created">;
  readonly history: HistoricalRunState;
}

export interface PlannedEventIdentity {
  readonly event_id: string;
  readonly at: string;
}

export interface PublishRunJournalOptions {
  readonly repository?: ExactPackRepository;
  /** Exact-byte equality is the only accepted retry of a deterministic import. */
  readonly idempotent?: boolean;
}

function createEvent(
  pack: ExactWorkflowPackView,
  input: CreateRunInput,
  runId: string,
  identity: PlannedEventIdentity,
): RunEventV1<"run.created"> {
  const stage = pack.runTopology.stages.find((item) => item.id === input.initial_stage_id);
  if (!stage) transitionError(`Unknown initial stage ${input.initial_stage_id}`);
  if (!pack.runTopology.contextProfiles.some((profile) => profile.id === input.context_profile_id)) {
    transitionError(`Unknown context profile ${input.context_profile_id}`);
  }
  const event: RunEventV1<"run.created"> = {
    schema: "paperflow.run-event/v1",
    run_id: runId,
    event_id: identity.event_id,
    seq: 1,
    at: identity.at,
    kind: "run.created",
    actor: input.actor ?? "user",
    data: {
      goal: input.goal,
      deliverable: input.deliverable,
      venue: input.venue,
      language: input.language,
      format: input.format,
      context_profile_id: input.context_profile_id,
      initial_stage_id: input.initial_stage_id,
      pack: pack.pinned,
      ...(input.source ? { source: input.source } : {}),
      ...(input.predecessor_run_id ? { predecessor_run_id: input.predecessor_run_id } : {}),
    },
  };
  encodeRunEvent(event);
  reduceRun([event], pack);
  return event;
}

export function planRunCreation(
  pack: ExactWorkflowPackView,
  input: CreateRunInput,
  runId: string,
  identity: PlannedEventIdentity,
): RunEventV1<"run.created"> {
  assertRunId(runId);
  assertEventId(identity.event_id);
  return createEvent(pack, input, runId, identity);
}

/** Validate a complete journal in staging and publish its run directory once. */
export async function publishRunJournal(
  root: string,
  pack: ExactWorkflowPackView,
  events: readonly RunEventV1[],
  options: PublishRunJournalOptions = {},
): Promise<{ readonly history: HistoricalRunState; readonly idempotent: boolean }> {
  const created = events[0];
  if (!created || created.kind !== "run.created") stateError("Published journal must start with run.created");
  const runId = created.run_id;
  const repository = options.repository ?? createExactPackRepository(root);
  const bytes = Buffer.concat(events.map((event) => encodeRunEvent(event)));
  if (events.length > RUN_JOURNAL_LIMITS.maxEvents || bytes.length > RUN_JOURNAL_LIMITS.maxBytes) {
    throw new PaperflowError("INVALID_RUN_EVENT", "Run journal exceeds publication limits");
  }
  const history = reduceRun(events, pack);
  await repository.retain(pack);
  await repository.loadExact(pack.pinned);
  const file = await journalFile(root, runId);
  const targetDirectory = path.dirname(file);
  if (await exists(targetDirectory)) {
    if (options.idempotent && (await readFile(file)).equals(bytes)) return { history, idempotent: true };
    throw new PaperflowError("MIGRATION_CONFLICT", `Run already exists with a different journal: ${runId}`);
  }
  await mkdir(path.dirname(targetDirectory), { recursive: true });
  const staging = path.join(path.dirname(targetDirectory), `.run.${randomUUID()}.tmp`);
  try {
    await mkdir(staging);
    const stagingFile = path.join(staging, "events.jsonl");
    const handle = await open(stagingFile, "wx", 0o600);
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
    const replay = await readRunJournal(stagingFile, runId);
    reduceRun(replay, pack);
    await rename(staging, targetDirectory);
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    if (options.idempotent && await exists(file)) {
      if ((await readFile(file)).equals(bytes)) return { history, idempotent: true };
      throw new PaperflowError("MIGRATION_CONFLICT", `Run already exists with a different journal: ${runId}`);
    }
    throw error;
  }
  return { history, idempotent: false };
}

export async function createRun(
  root: string,
  pack: ExactWorkflowPackView,
  input: CreateRunInput,
  repository: ExactPackRepository = createExactPackRepository(root),
): Promise<CreateRunResult> {
  const runId = input.run_id ?? `run-${randomUUID()}`;
  const event = createEvent(pack, input, runId, {
    event_id: `evt-${randomUUID()}`,
    at: (input.now ?? new Date()).toISOString(),
  });
  const { history } = await publishRunJournal(root, pack, [event], { repository });
  if (input.activate) {
    const { writeActiveRunPointer } = await import("./run-context.js");
    await writeActiveRunPointer(root, runId, input.now);
  }
  return { run_id: runId, event, history };
}

function commandData(command: RunMutationCommand, history: HistoricalRunState): RunEventDataMap[RunEventKind] {
  if (command.kind === "stage.entered") {
    const rounds = history.rounds.get(command.data.stage_id) ?? [];
    return { ...command.data, round: (rounds.at(-1)?.round ?? 0) + 1 };
  }
  if (command.kind === "run.closed") return command.data;
  const current = history.current;
  if (!current) transitionError(`${command.kind} requires an active stage round`);
  if (command.kind === "fallback.authorized" || command.kind === "fallback.used") {
    return { ...command.data, stage_id: current.stage_id, round: current.round, mode: "agent-direct" };
  }
  return { ...command.data, stage_id: current.stage_id, round: current.round } as RunEventDataMap[RunEventKind];
}

function commandIntent(kind: RunEventKind, actor: RunActor, data: RunEventDataMap[RunEventKind]): string {
  return stableJson({ kind, actor, data });
}

function eventIntent(event: RunEventV1): string {
  return commandIntent(event.kind, event.actor, event.data);
}

function validateExpected(events: readonly RunEventV1[], expected: Revision): void {
  const atSeq = events[expected.seq - 1];
  if (!atSeq || atSeq.event_id !== expected.event_id) {
    throw new PaperflowError("STATE_CONFLICT", "Expected revision does not identify the current journal prefix", {
      expected,
      observed: revisionOf(events.at(-1) as RunEventV1),
    });
  }
}

function validateWorkStarted(
  history: HistoricalRunState,
  command: Extract<RunMutationCommand, { kind: "provider.rebound" }>,
  view: WorkStartedView | undefined,
): void {
  const current = history.current;
  const decoded = decodeWorkStartedView(view);
  if (!current) throw new PaperflowError("WORK_START_INVALID", "Provider rebound requires immutable work-start authority");
  if (decoded.execution.kind === "agent-direct") throw new PaperflowError("ROUND_RESTART_REQUIRED", "Agent-direct to normal provider rebound requires a new round");
  const priorRebounds = history.provider_rebounds.filter(
    (event) =>
      event.data.stage_id === current.stage_id &&
      event.data.round === current.round &&
      event.data.capability_id === command.data.capability_id,
  );
  const currentProviderId = priorRebounds.at(-1)?.data.new_provider_id ?? decoded.execution.provider_id;
  if (
    decoded.run_id !== history.run_id || decoded.stage_id !== current.stage_id || decoded.round !== current.round ||
    decoded.capability_id !== command.data.capability_id ||
    currentProviderId !== command.data.old_provider_id ||
    !refEqual(decoded.receipt, command.data.started_work_receipt)
  ) throw new PaperflowError("WORK_START_INVALID", "Work-start authority does not match the rebound command");
  if (command.data.old_provider_id === command.data.new_provider_id) throw new PaperflowError("ROUND_RESTART_REQUIRED", "Same-provider fingerprint refresh requires a new round");
}

export function decodeWorkStartedView(value: unknown): WorkStartedView {
  const invalid = (message: string): never => {
    throw new PaperflowError("WORK_START_INVALID", message);
  };
  if (!isRecord(value) || Object.keys(value).sort().join(",") !== "capability_id,execution,receipt,round,run_id,schema,stage_id") {
    return invalid("Work-start authority contains missing or unknown fields");
  }
  if (value.schema !== "paperflow.work-started-view/v1") return invalid("Unsupported work-start authority schema");
  try { assertRunId(value.run_id); } catch { return invalid("Work-start authority has an invalid run id"); }
  if (typeof value.stage_id !== "string" || !/^S[0-9]+$/u.test(value.stage_id)) return invalid("Work-start authority has an invalid stage id");
  if (!Number.isSafeInteger(value.round) || (value.round as number) < 1) return invalid("Work-start authority has an invalid round");
  if (typeof value.capability_id !== "string" || !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$/u.test(value.capability_id)) return invalid("Work-start authority has an invalid capability id");
  if (
    !isRecord(value.receipt) ||
    Object.keys(value.receipt).sort().join(",") !== "path,sha256" ||
    typeof value.receipt.path !== "string" ||
    !isPortableRelativePath(value.receipt.path) ||
    typeof value.receipt.sha256 !== "string" ||
    !/^(?:sha256:)?[0-9a-f]{64}$/u.test(value.receipt.sha256)
  ) return invalid("Work-start authority has an invalid immutable receipt ref");
  if (!isRecord(value.execution) || typeof value.execution.kind !== "string") return invalid("Work-start execution is malformed");
  let execution: WorkStartedView["execution"];
  if (value.execution.kind === "provider") {
    if (
      Object.keys(value.execution).sort().join(",") !== "kind,provider_fingerprint,provider_id" ||
      typeof value.execution.provider_id !== "string" ||
      !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(value.execution.provider_id) ||
      value.execution.provider_id === "agent-direct" ||
      typeof value.execution.provider_fingerprint !== "string" ||
      !/^(?:sha256:)?[0-9a-f]{64}$/u.test(value.execution.provider_fingerprint)
    ) return invalid("Work-start normal-provider execution is malformed");
    execution = {
      kind: "provider",
      provider_id: value.execution.provider_id,
      provider_fingerprint: value.execution.provider_fingerprint,
    };
  } else if (value.execution.kind === "agent-direct") {
    if (Object.keys(value.execution).sort().join(",") !== "authorization_event_id,kind,use_event_id") {
      return invalid("Work-start agent-direct execution is malformed");
    }
    try {
      assertEventId(value.execution.authorization_event_id, "authorization_event_id");
      assertEventId(value.execution.use_event_id, "use_event_id");
    } catch {
      return invalid("Work-start agent-direct event refs are invalid");
    }
    execution = {
      kind: "agent-direct",
      authorization_event_id: value.execution.authorization_event_id,
      use_event_id: value.execution.use_event_id,
    };
  } else {
    return invalid("Work-start execution kind is unsupported");
  }
  return {
    schema: "paperflow.work-started-view/v1",
    run_id: value.run_id,
    stage_id: value.stage_id as StageId,
    round: value.round as number,
    capability_id: value.capability_id as CapabilityId,
    receipt: { path: value.receipt.path, sha256: value.receipt.sha256 },
    execution,
  };
}

export interface MutateRunOptions {
  readonly repository?: ExactPackRepository;
  readonly authority?: MutationAuthority;
  readonly now?: Date;
  readonly lock?: RunLockOptions;
  readonly faultInjection?: (point: AtomicReplaceFaultPoint) => void | Promise<void>;
}

export interface PlanRunMutationOptions {
  readonly authority?: MutationAuthority;
}

export interface MutateRunResult {
  readonly event: RunEventV1;
  readonly history: HistoricalRunState;
  readonly idempotent: boolean;
  readonly reboundGrant?: ReboundGrantV1;
}

function grantFrom(event: RunEventV1<"provider.rebound">): ReboundGrantV1 {
  return {
    schema: "paperflow.provider-rebound-grant/v1",
    run_id: event.run_id,
    stage_id: event.data.stage_id,
    round: event.data.round,
    capability_id: event.data.capability_id,
    started_work_receipt: event.data.started_work_receipt,
    old_provider_id: event.data.old_provider_id,
    new_provider_id: event.data.new_provider_id,
    candidate_resolution_fingerprint: event.data.candidate_resolution_fingerprint,
    rebound_revision: revisionOf(event),
  };
}

async function validateCommandAuthority(
  history: HistoricalRunState,
  command: RunMutationCommand,
  authority: MutationAuthority | undefined,
): Promise<void> {
  if (command.kind === "provider.rebound") validateWorkStarted(history, command, authority?.workStarted);
  if (
    !authority?.validate &&
    ((command.kind === "stage.completed" && command.data.receipt !== undefined) ||
      (command.kind === "stage.blocked" && command.data.receipt !== undefined) ||
      (command.kind === "stage.entered" && command.data.route.kind === "repair"))
  ) throw new PaperflowError("RECEIPT_INVALID", "This mutation requires the evidence-owned receipt authority adapter");
  if (!authority?.validate && command.kind === "stage.entered" && command.data.route.kind === "invalidation") {
    throw new PaperflowError("EVIDENCE_STALE", "Invalidation entry requires the evidence-owned current-authority adapter");
  }
  await authority?.validate?.(history, command);
}

/** Pure journal extension used by deterministic staging flows and locked mutation. */
export async function planRunMutation(
  events: readonly RunEventV1[],
  pack: ExactWorkflowPackView,
  command: RunMutationCommand,
  identity: PlannedEventIdentity,
  options: PlanRunMutationOptions = {},
): Promise<{ readonly event: RunEventV1; readonly history: HistoricalRunState }> {
  assertEventId(identity.event_id);
  const history = reduceRun(events, pack);
  if (history.lifecycle !== "active") transitionError("Closed runs reject all further mutations");
  await validateCommandAuthority(history, command, options.authority);
  const data = commandData(command, history);
  const event = {
    schema: "paperflow.run-event/v1" as const,
    run_id: history.run_id,
    event_id: identity.event_id,
    seq: events.length + 1,
    at: identity.at,
    kind: command.kind,
    actor: command.actor,
    data,
  } as RunEventV1;
  encodeRunEvent(event);
  const candidateEvents = [...events, event];
  if (candidateEvents.length > RUN_JOURNAL_LIMITS.maxEvents) {
    throw new PaperflowError("INVALID_RUN_EVENT", "Run journal exceeds event limit");
  }
  return { event, history: reduceRun(candidateEvents, pack) };
}

export async function mutateRun(
  root: string,
  runId: string,
  expectedRevision: Revision,
  command: RunMutationCommand,
  options: MutateRunOptions = {},
): Promise<MutateRunResult> {
  const repository = options.repository ?? createExactPackRepository(root);
  return withRunLock(root, runId, async () => {
    const loaded = await loadRun(root, runId, repository);
    validateExpected(loaded.events, expectedRevision);
    const expectedEvents = loaded.events.slice(0, expectedRevision.seq);
    const expectedHistory = reduceRun(expectedEvents, loaded.pack);
    const data = commandData(command, expectedHistory);
    const intent = commandIntent(command.kind, command.actor, data);
    if (loaded.events.length === expectedRevision.seq + 1) {
      const existing = loaded.events.at(-1) as RunEventV1;
      if (eventIntent(existing) === intent) {
        return {
          event: existing,
          history: loaded.history,
          idempotent: true,
          ...(existing.kind === "provider.rebound" ? { reboundGrant: grantFrom(existing) } : {}),
        };
      }
      throw new PaperflowError("STATE_CONFLICT", "Expected+1 event has a different canonical command intent", {
        expected: expectedRevision,
        observed: loaded.history.revision,
      });
    }
    if (loaded.events.length !== expectedRevision.seq) {
      throw new PaperflowError("STATE_CONFLICT", "Run revision advanced beyond retryable expected+1", {
        expected: expectedRevision,
        observed: loaded.history.revision,
      });
    }
    const planned = await planRunMutation(loaded.events, loaded.pack, command, {
      event_id: `evt-${randomUUID()}`,
      at: (options.now ?? new Date()).toISOString(),
    }, { ...(options.authority ? { authority: options.authority } : {}) });
    const event = planned.event;
    const candidateHistory = planned.history;
    const oldBytes = await readFile(loaded.journalFile);
    const newBytes = Buffer.concat([oldBytes, encodeRunEvent(event)]);
    if (newBytes.length > RUN_JOURNAL_LIMITS.maxBytes) {
      throw new PaperflowError("INVALID_RUN_EVENT", "Run journal exceeds byte limit");
    }
    await atomicReplaceFile(loaded.journalFile, newBytes, {
      temporaryPrefix: ".events",
      ...(options.faultInjection ? { faultInjection: options.faultInjection } : {}),
    });
    return {
      event,
      history: candidateHistory,
      idempotent: false,
      ...(event.kind === "provider.rebound" ? { reboundGrant: grantFrom(event) } : {}),
    };
  }, options.lock);
}
