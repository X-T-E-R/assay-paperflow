import { createReadStream } from "node:fs";

import { PaperflowError } from "../errors.js";
import { isPortableRelativePath, isRecord, stableJson } from "./internal.js";
import type { CapabilityId, ProviderId, StageId } from "./types.js";

export const RUN_EVENT_SCHEMA = "paperflow.run-event/v1" as const;
export const RUN_EVENT_KINDS = [
  "run.created",
  "run.closed",
  "stage.entered",
  "stage.skipped",
  "stage.blocked",
  "stage.completed",
  "fallback.authorized",
  "fallback.used",
  "provider.rebound",
] as const;

export type RunEventKind = (typeof RUN_EVENT_KINDS)[number];
export type RunActor = "user" | "agent" | "runtime" | "migration";

export interface HashedRef {
  readonly path: string;
  readonly sha256: string;
}

export interface Revision {
  readonly seq: number;
  readonly event_id: string;
}

export interface PinnedRunPackRef {
  readonly id: string;
  readonly version: string;
  readonly closure_fingerprint: string;
}

export type StageEntryRoute =
  | { readonly kind: "initial" }
  | { readonly kind: "forward" }
  | { readonly kind: "declared-reentry"; readonly route_id: string }
  | {
      readonly kind: "repair";
      readonly blocked_event_id: string;
      readonly receipt: HashedRef;
      readonly failed_check_ids: readonly string[];
    }
  | { readonly kind: "invalidation"; readonly rule_id: string; readonly evidence: HashedRef };

export interface RunCreatedData {
  readonly goal: string;
  readonly deliverable: string;
  readonly venue: string | null;
  readonly language: string | null;
  readonly format: string | null;
  readonly context_profile_id: string;
  readonly initial_stage_id: StageId;
  readonly pack: PinnedRunPackRef;
  readonly source?: HashedRef;
  readonly predecessor_run_id?: string;
}

export interface RunEventDataMap {
  readonly "run.created": RunCreatedData;
  readonly "run.closed": {
    readonly status: "completed" | "abandoned";
    readonly reason: string;
    readonly evidence?: HashedRef;
  };
  readonly "stage.entered": {
    readonly stage_id: StageId;
    readonly round: number;
    readonly capability_ids: readonly CapabilityId[];
    readonly route: StageEntryRoute;
  };
  readonly "stage.skipped": {
    readonly stage_id: StageId;
    readonly round: number;
    readonly reason: string;
  };
  readonly "stage.blocked": {
    readonly stage_id: StageId;
    readonly round: number;
    readonly blocker_code: string;
    readonly receipt?: HashedRef;
    readonly evidence?: HashedRef;
  };
  readonly "stage.completed": {
    readonly stage_id: StageId;
    readonly round: number;
    readonly receipt?: HashedRef;
    readonly output_authority?: HashedRef;
  };
  readonly "fallback.authorized": {
    readonly stage_id: StageId;
    readonly round: number;
    readonly capability_id: CapabilityId;
    readonly mode: "agent-direct";
    readonly authorized_by: string;
    readonly reason: string;
  };
  readonly "fallback.used": {
    readonly stage_id: StageId;
    readonly round: number;
    readonly capability_id: CapabilityId;
    readonly mode: "agent-direct";
    readonly authorization_event_id: string;
  };
  readonly "provider.rebound": {
    readonly stage_id: StageId;
    readonly round: number;
    readonly capability_id: CapabilityId;
    readonly started_work_receipt: HashedRef;
    readonly old_provider_id: ProviderId;
    readonly new_provider_id: ProviderId;
    readonly candidate_resolution_fingerprint: string;
    readonly authorized_by: string;
    readonly reason: string;
  };
}

export type RunEventV1<K extends RunEventKind = RunEventKind> = K extends RunEventKind
  ? {
      readonly schema: typeof RUN_EVENT_SCHEMA;
      readonly run_id: string;
      readonly event_id: string;
      readonly seq: number;
      readonly at: string;
      readonly kind: K;
      readonly actor: RunActor;
      readonly data: RunEventDataMap[K];
    }
  : never;

export const RUN_JOURNAL_LIMITS = {
  maxBytes: 4 * 1024 * 1024,
  maxLineBytes: 64 * 1024,
  maxEvents: 4096,
  maxTextBytes: 4096,
  maxArrayItems: 64,
} as const;

const RUN_ID = /^(?:run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|legacy-[0-9a-f]{24})$/u;
const EVENT_ID = /^evt-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const STAGE_ID = /^S[0-9]+$/u;
const PORTABLE_ID = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u;
const CAPABILITY_ID = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$/u;
const PROVIDER_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const HASH = /^(?:sha256:)?[0-9a-f]{64}$/u;
const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u;

function invalid(message: string, details: Record<string, unknown> = {}): never {
  throw new PaperflowError("INVALID_RUN_EVENT", message, details);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], location: string): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    invalid(`${location} contains missing or unknown fields`, { fields: actual });
  }
}

function optionalKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  location: string,
): void {
  for (const key of required) if (!(key in value)) invalid(`${location}.${key} is required`);
  const allowed = new Set([...required, ...optional]);
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) invalid(`${location} contains unknown fields`, { fields: unknown.sort() });
}

function boundedString(value: unknown, location: string, pattern?: RegExp): string {
  if (typeof value !== "string" || value.trim() === "" || Buffer.byteLength(value, "utf8") > RUN_JOURNAL_LIMITS.maxTextBytes) {
    invalid(`${location} must be a non-empty bounded string`);
  }
  if (pattern && !pattern.test(value)) invalid(`${location} has invalid syntax`);
  return value;
}

export function assertRunId(value: unknown, location = "run_id"): asserts value is string {
  if (
    typeof value !== "string" ||
    Buffer.byteLength(value, "utf8") > RUN_JOURNAL_LIMITS.maxTextBytes ||
    !RUN_ID.test(value)
  ) {
    throw new PaperflowError("INVALID_RUN_ID", `${location} has invalid syntax`);
  }
}

export function assertEventId(value: unknown, location = "event_id"): asserts value is string {
  boundedString(value, location, EVENT_ID);
}

function positiveInteger(value: unknown, location: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) invalid(`${location} must be a positive integer`);
  return value as number;
}

function hashedRef(value: unknown, location: string): HashedRef {
  if (!isRecord(value)) invalid(`${location} must be an object`);
  exactKeys(value, ["path", "sha256"], location);
  const refPath = boundedString(value.path, `${location}.path`);
  if (!isPortableRelativePath(refPath)) invalid(`${location}.path must be workspace-relative POSIX`);
  return { path: refPath, sha256: boundedString(value.sha256, `${location}.sha256`, HASH) };
}

function nullableString(value: unknown, location: string): string | null {
  return value === null ? null : boundedString(value, location);
}

function stringArray(
  value: unknown,
  location: string,
  pattern: RegExp,
  minimumItems = 0,
): readonly string[] {
  if (
    !Array.isArray(value) ||
    value.length < minimumItems ||
    value.length > RUN_JOURNAL_LIMITS.maxArrayItems
  ) invalid(`${location} must be a bounded array`);
  const result = value.map((entry, index) => boundedString(entry, `${location}[${index}]`, pattern));
  if (new Set(result).size !== result.length) invalid(`${location} must not contain duplicates`);
  if ([...result].sort().some((entry, index) => entry !== result[index])) invalid(`${location} must be sorted`);
  return result;
}

function stageRound(value: Record<string, unknown>, location: string): { stage_id: StageId; round: number } {
  return {
    stage_id: boundedString(value.stage_id, `${location}.stage_id`, STAGE_ID) as StageId,
    round: positiveInteger(value.round, `${location}.round`),
  };
}

function route(value: unknown): StageEntryRoute {
  if (!isRecord(value)) invalid("data.route must be an object");
  const kind = value.kind;
  switch (kind) {
    case "initial":
    case "forward":
      exactKeys(value, ["kind"], "data.route");
      return { kind };
    case "declared-reentry":
      exactKeys(value, ["kind", "route_id"], "data.route");
      return { kind, route_id: boundedString(value.route_id, "data.route.route_id", PORTABLE_ID) };
    case "repair":
      exactKeys(value, ["kind", "blocked_event_id", "receipt", "failed_check_ids"], "data.route");
      return {
        kind,
        blocked_event_id: boundedString(value.blocked_event_id, "data.route.blocked_event_id", EVENT_ID),
        receipt: hashedRef(value.receipt, "data.route.receipt"),
        failed_check_ids: stringArray(
          value.failed_check_ids,
          "data.route.failed_check_ids",
          CAPABILITY_ID,
          1,
        ),
      };
    case "invalidation":
      exactKeys(value, ["kind", "rule_id", "evidence"], "data.route");
      return {
        kind,
        rule_id: boundedString(value.rule_id, "data.route.rule_id", PORTABLE_ID),
        evidence: hashedRef(value.evidence, "data.route.evidence"),
      };
    default:
      return invalid("data.route.kind is not a supported route");
  }
}

function decodeData(kind: RunEventKind, value: unknown): RunEventDataMap[RunEventKind] {
  if (!isRecord(value)) invalid(`${kind}.data must be an object`);
  switch (kind) {
    case "run.created": {
      optionalKeys(value, ["goal", "deliverable", "venue", "language", "format", "context_profile_id", "initial_stage_id", "pack"], ["source", "predecessor_run_id"], "data");
      if (!isRecord(value.pack)) invalid("data.pack must be an object");
      exactKeys(value.pack, ["id", "version", "closure_fingerprint"], "data.pack");
      const data: RunCreatedData = {
        goal: boundedString(value.goal, "data.goal"),
        deliverable: boundedString(value.deliverable, "data.deliverable"),
        venue: nullableString(value.venue, "data.venue"),
        language: nullableString(value.language, "data.language"),
        format: nullableString(value.format, "data.format"),
        context_profile_id: boundedString(value.context_profile_id, "data.context_profile_id", PORTABLE_ID),
        initial_stage_id: boundedString(value.initial_stage_id, "data.initial_stage_id", STAGE_ID) as StageId,
        pack: {
          id: boundedString(value.pack.id, "data.pack.id", PORTABLE_ID),
          version: boundedString(value.pack.version, "data.pack.version"),
          closure_fingerprint: boundedString(value.pack.closure_fingerprint, "data.pack.closure_fingerprint", HASH),
        },
        ...(value.source === undefined ? {} : { source: hashedRef(value.source, "data.source") }),
        ...(value.predecessor_run_id === undefined ? {} : { predecessor_run_id: boundedString(value.predecessor_run_id, "data.predecessor_run_id", RUN_ID) }),
      };
      return data;
    }
    case "run.closed":
      optionalKeys(value, ["status", "reason"], ["evidence"], "data");
      if (value.status !== "completed" && value.status !== "abandoned") invalid("data.status must be completed or abandoned");
      return { status: value.status, reason: boundedString(value.reason, "data.reason"), ...(value.evidence === undefined ? {} : { evidence: hashedRef(value.evidence, "data.evidence") }) };
    case "stage.entered":
      exactKeys(value, ["stage_id", "round", "capability_ids", "route"], "data");
      return { ...stageRound(value, "data"), capability_ids: stringArray(value.capability_ids, "data.capability_ids", CAPABILITY_ID), route: route(value.route) };
    case "stage.skipped":
      exactKeys(value, ["stage_id", "round", "reason"], "data");
      return { ...stageRound(value, "data"), reason: boundedString(value.reason, "data.reason") };
    case "stage.blocked":
      optionalKeys(value, ["stage_id", "round", "blocker_code"], ["receipt", "evidence"], "data");
      return { ...stageRound(value, "data"), blocker_code: boundedString(value.blocker_code, "data.blocker_code", /^[A-Z][A-Z0-9_]*$/u), ...(value.receipt === undefined ? {} : { receipt: hashedRef(value.receipt, "data.receipt") }), ...(value.evidence === undefined ? {} : { evidence: hashedRef(value.evidence, "data.evidence") }) };
    case "stage.completed":
      optionalKeys(value, ["stage_id", "round"], ["receipt", "output_authority"], "data");
      if (value.receipt === undefined && value.output_authority === undefined) invalid("stage.completed requires receipt or output_authority");
      return { ...stageRound(value, "data"), ...(value.receipt === undefined ? {} : { receipt: hashedRef(value.receipt, "data.receipt") }), ...(value.output_authority === undefined ? {} : { output_authority: hashedRef(value.output_authority, "data.output_authority") }) };
    case "fallback.authorized":
      exactKeys(value, ["stage_id", "round", "capability_id", "mode", "authorized_by", "reason"], "data");
      if (value.mode !== "agent-direct") invalid("Only agent-direct fallback can be authorized");
      return { ...stageRound(value, "data"), capability_id: boundedString(value.capability_id, "data.capability_id", CAPABILITY_ID), mode: "agent-direct", authorized_by: boundedString(value.authorized_by, "data.authorized_by"), reason: boundedString(value.reason, "data.reason") };
    case "fallback.used":
      exactKeys(value, ["stage_id", "round", "capability_id", "mode", "authorization_event_id"], "data");
      if (value.mode !== "agent-direct") invalid("Only agent-direct fallback can be used");
      return { ...stageRound(value, "data"), capability_id: boundedString(value.capability_id, "data.capability_id", CAPABILITY_ID), mode: "agent-direct", authorization_event_id: boundedString(value.authorization_event_id, "data.authorization_event_id", EVENT_ID) };
    case "provider.rebound":
      exactKeys(value, ["stage_id", "round", "capability_id", "started_work_receipt", "old_provider_id", "new_provider_id", "candidate_resolution_fingerprint", "authorized_by", "reason"], "data");
      const oldProvider = boundedString(value.old_provider_id, "data.old_provider_id", PROVIDER_ID);
      const newProvider = boundedString(value.new_provider_id, "data.new_provider_id", PROVIDER_ID);
      if (oldProvider === "agent-direct" || newProvider === "agent-direct") {
        invalid("agent-direct is not a normal provider identity");
      }
      if (oldProvider === newProvider) invalid("provider.rebound requires distinct normal provider ids");
      return { ...stageRound(value, "data"), capability_id: boundedString(value.capability_id, "data.capability_id", CAPABILITY_ID), started_work_receipt: hashedRef(value.started_work_receipt, "data.started_work_receipt"), old_provider_id: oldProvider, new_provider_id: newProvider, candidate_resolution_fingerprint: boundedString(value.candidate_resolution_fingerprint, "data.candidate_resolution_fingerprint", HASH), authorized_by: boundedString(value.authorized_by, "data.authorized_by"), reason: boundedString(value.reason, "data.reason") };
  }
}

export function decodeRunEvent(value: unknown): RunEventV1 {
  if (!isRecord(value)) invalid("Run event must be an object");
  exactKeys(value, ["schema", "run_id", "event_id", "seq", "at", "kind", "actor", "data"], "event");
  if (value.schema !== RUN_EVENT_SCHEMA) invalid("Unsupported run-event schema");
  boundedString(value.run_id, "run_id", RUN_ID);
  assertEventId(value.event_id);
  const kind = boundedString(value.kind, "kind") as RunEventKind;
  if (!(RUN_EVENT_KINDS as readonly string[]).includes(kind)) invalid(`Unsupported run event kind: ${kind}`);
  if (!(["user", "agent", "runtime", "migration"] as const).includes(value.actor as RunActor)) invalid("Invalid run event actor");
  return {
    schema: RUN_EVENT_SCHEMA,
    run_id: value.run_id,
    event_id: value.event_id,
    seq: positiveInteger(value.seq, "seq"),
    at: boundedString(value.at, "at", RFC3339_UTC),
    kind,
    actor: value.actor as RunActor,
    data: decodeData(kind, value.data),
  } as RunEventV1;
}

export function encodeRunEvent(event: RunEventV1): Buffer {
  const decoded = decodeRunEvent(event);
  const encoded = Buffer.from(`${stableJson(decoded)}\n`, "utf8");
  if (encoded.length - 1 > RUN_JOURNAL_LIMITS.maxLineBytes) {
    invalid("Run journal event exceeds line byte limit");
  }
  return encoded;
}

export function revisionOf(event: RunEventV1): Revision {
  return { seq: event.seq, event_id: event.event_id };
}

export async function readRunJournal(file: string, expectedRunId?: string): Promise<readonly RunEventV1[]> {
  const events: RunEventV1[] = [];
  const ids = new Set<string>();
  let pending = Buffer.alloc(0);
  let total = 0;
  let offset = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for await (const chunk of createReadStream(file, { highWaterMark: 16 * 1024 })) {
      const bytes = chunk as Buffer;
      if (total === 0 && bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        invalid("Run journal must not contain a UTF-8 BOM", { offset: 0 });
      }
      total += bytes.length;
      if (total > RUN_JOURNAL_LIMITS.maxBytes) invalid("Run journal exceeds byte limit", { offset });
      pending = Buffer.concat([pending, bytes]);
      for (;;) {
        const lf = pending.indexOf(0x0a);
        if (lf < 0) break;
        const line = pending.subarray(0, lf);
        pending = pending.subarray(lf + 1);
        const lineOffset = offset;
        offset += lf + 1;
        if (line.length === 0 || line.length > RUN_JOURNAL_LIMITS.maxLineBytes || line.includes(0x0d)) invalid("Invalid journal line framing", { offset: lineOffset });
        let parsed: unknown;
        let text: string;
        try {
          text = decoder.decode(line);
          parsed = JSON.parse(text) as unknown;
        } catch (error) {
          invalid("Run journal line is not strict UTF-8 JSON", { offset: lineOffset, cause: String(error) });
        }
        const event = decodeRunEvent(parsed);
        if (stableJson(event) !== text) invalid("Run journal line is not canonical JSON", { offset: lineOffset, seq: event.seq });
        if (event.seq !== events.length + 1) invalid("Run journal sequence is not contiguous", { offset: lineOffset, seq: event.seq });
        if (events.length === 0 && event.kind !== "run.created") invalid("First run event must be run.created");
        if (events.length > 0 && event.kind === "run.created") invalid("run.created may appear only once");
        const runId = expectedRunId ?? events[0]?.run_id ?? event.run_id;
        if (event.run_id !== runId) invalid("Run journal contains a mismatched run id", { seq: event.seq });
        if (ids.has(event.event_id)) invalid("Run journal contains a duplicate event id", { seq: event.seq });
        ids.add(event.event_id);
        events.push(event);
        if (events.length > RUN_JOURNAL_LIMITS.maxEvents) invalid("Run journal exceeds event limit");
      }
      if (pending.length > RUN_JOURNAL_LIMITS.maxLineBytes) invalid("Run journal line exceeds byte limit", { offset });
    }
  } catch (error) {
    if (error instanceof PaperflowError) throw error;
    throw new PaperflowError("INVALID_RUN_EVENT", "Cannot read run journal", { cause: String(error) });
  }
  if (pending.length !== 0) invalid("Run journal is missing final LF", { offset });
  if (events.length === 0) invalid("Run journal is empty");
  return events;
}
