import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { PaperflowError } from "../errors.js";
import { sha256 } from "../util.js";
import { atomicReplaceFile, isRecord, pathInside, stableJson } from "./internal.js";
import { evaluateSelectedRun } from "./run-context.js";
import type { HashedRef, StageEntryRoute } from "./run-events.js";
import { evaluatorMutationAuthority, type ReceiptAuthorityView, type RunAuthorityAdapter, type RunAuthorityView } from "./run-evaluator.js";
import {
  planRunCreation,
  planRunMutation,
  publishRunJournal,
  reduceRun,
  type HistoricalRunState,
  type RunMutationCommand,
} from "./run-state.js";
import type { RunEventV1 } from "./run-events.js";
import type { ExactWorkflowPackView } from "./types.js";

export const MANIFEST_PROJECTION_MARKER = "<!-- paperflow-managed:run-manifest/v1 -->";
const MANIFEST_PROJECTION_HASH_PREFIX = "<!-- paperflow-managed-content-sha256:";
export const LEGACY_IMPORT_SCHEMA = "paperflow.legacy-manifest-import/v1";

export interface LegacyManifestRow {
  readonly line: number;
  readonly round: number;
  readonly stage_id: `S${number}`;
  readonly reported_status: "done" | "skipped" | "blocked";
  readonly reported_gate: "pass" | "pass-degraded" | "fail" | "stale" | "-";
}

export interface LegacyManifestPreview {
  readonly schema: typeof LEGACY_IMPORT_SCHEMA;
  readonly run_id: string;
  readonly source: HashedRef;
  readonly goal: string;
  readonly deliverable: string;
  readonly venue: string | null;
  readonly language: string | null;
  readonly format: string | null;
  readonly reported_lifecycle: "active" | "completed" | "abandoned";
  readonly initial_stage_id: `S${number}`;
  readonly rows: readonly LegacyManifestRow[];
  readonly receipt_prerequisites: readonly { readonly line: number; readonly stage_id: string; readonly gate: string }[];
  readonly first_blocker?: { readonly code: "LEGACY_RECONSTRUCTION_REQUIRED"; readonly line: number };
}

function legacyError(message: string, details: Record<string, unknown> = {}): never {
  throw new PaperflowError("LEGACY_MANIFEST_INVALID", message, details);
}

function migrationEventIdentity(runId: string, seq: number): { readonly event_id: string; readonly at: string } {
  const hex = sha256(`${LEGACY_IMPORT_SCHEMA}\n${runId}\n${seq}`).slice(0, 32);
  const variant = (8 + (Number.parseInt(hex[16] as string, 16) % 4)).toString(16);
  return {
    event_id: `evt-${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20)}`,
    at: "1970-01-01T00:00:00.000Z",
  };
}

function header(lines: readonly string[], name: string): string {
  const prefix = `- ${name}:`;
  const matches = lines.filter((line) => line.startsWith(prefix));
  if (matches.length !== 1) legacyError(`Legacy manifest must contain exactly one '${name}' header`);
  return (matches[0] as string).slice(prefix.length).trim().replace(/^`|`$/gu, "");
}

function nullableLegacy(value: string): string | null {
  return value === "" || /^<.*>$/u.test(value) || value === "unresolved" ? null : value;
}

function parseStageRows(lines: readonly string[]): LegacyManifestRow[] {
  const heading = lines.indexOf("## Stages");
  if (heading < 0) legacyError("Legacy manifest is missing canonical '## Stages' section");
  const rows: LegacyManifestRow[] = [];
  let tableStarted = false;
  for (let index = heading + 1; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (line.startsWith("## ")) break;
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
    if (cells[0] === "round") { tableStarted = true; continue; }
    if (!tableStarted || cells.every((cell) => /^-+$/u.test(cell))) continue;
    if (cells.length !== 9) legacyError("Legacy stage table row has an unexpected column count", { line: index + 1 });
    const round = Number.parseInt(cells[0] ?? "", 10);
    const stage = /^(S\d+)\b/u.exec(cells[1] ?? "")?.[1];
    const status = cells[2];
    const gate = cells[7];
    if (!Number.isSafeInteger(round) || round < 1 || !stage || !["done", "skipped", "blocked"].includes(status ?? "") || !["pass", "pass-degraded", "fail", "stale", "-"].includes(gate ?? "")) {
      legacyError("Legacy stage row is not canonical", { line: index + 1 });
    }
    rows.push({ line: index + 1, round, stage_id: stage as `S${number}`, reported_status: status as LegacyManifestRow["reported_status"], reported_gate: gate as LegacyManifestRow["reported_gate"] });
  }
  if (rows.length === 0) legacyError("Legacy manifest has no canonical stage rows");
  return rows;
}

function matchingReceipt(
  receipts: readonly ReceiptAuthorityView[],
  stageId: string,
  round: number,
): ReceiptAuthorityView | undefined {
  return receipts.find((receipt) => receipt.stage_id === stageId && receipt.round === round);
}

async function verifyReceiptFiles(root: string, receipts: readonly ReceiptAuthorityView[]): Promise<void> {
  const bindings = new Set<string>();
  for (const receipt of receipts) {
    const binding = `${receipt.stage_id}\u0000${receipt.round}`;
    if (bindings.has(binding)) {
      throw new PaperflowError("LEGACY_RECEIPT_REQUIRED", "Legacy receipt set contains a duplicate stage/round binding", {
        stage_id: receipt.stage_id,
        round: receipt.round,
      });
    }
    bindings.add(binding);
    const file = path.resolve(root, ...receipt.ref.path.split("/"));
    if (!pathInside(path.resolve(root), file)) legacyError("Legacy receipt ref escapes workspace");
    let bytes: Buffer;
    try {
      const resolvedRoot = await realpath(root);
      const resolvedFile = await realpath(file);
      if (!pathInside(resolvedRoot, resolvedFile) || !(await stat(resolvedFile)).isFile()) legacyError("Legacy receipt ref is not a contained regular file");
      bytes = await readFile(resolvedFile);
    } catch (error) {
      if (error instanceof PaperflowError) throw error;
      throw new PaperflowError("LEGACY_RECEIPT_REQUIRED", "Legacy receipt file is unavailable", { ref: receipt.ref, cause: String(error) });
    }
    if (sha256(bytes) !== receipt.ref.sha256.replace(/^sha256:/u, "")) {
      throw new PaperflowError("LEGACY_RECEIPT_REQUIRED", "Legacy receipt hash does not match immutable ref", { ref: receipt.ref });
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
    } catch {
      throw new PaperflowError("LEGACY_RECEIPT_REQUIRED", "Legacy receipt is not canonical JSON authority", { ref: receipt.ref });
    }
    if (!isRecord(decoded) || decoded.schema !== "paperflow.gate-receipt/v1") {
      throw new PaperflowError("LEGACY_RECEIPT_REQUIRED", "Pre-canonical legacy receipt cannot authorize v1 transitions", { ref: receipt.ref });
    }
    const expected = {
      schema: receipt.schema,
      run_id: receipt.run_id,
      stage_id: receipt.stage_id,
      round: receipt.round,
      gate_id: receipt.gate_id,
      pack: receipt.pack,
      result: receipt.result,
      failed_check_ids: receipt.failed_check_ids,
      ...(receipt.repair_stage_id ? { repair_stage_id: receipt.repair_stage_id } : {}),
      inputs: receipt.inputs,
      ...(receipt.claim_provenance_current === undefined ? {} : { claim_provenance_current: receipt.claim_provenance_current }),
    };
    if (stableJson(decoded) !== stableJson(expected)) {
      throw new PaperflowError("LEGACY_RECEIPT_REQUIRED", "Legacy receipt view does not match immutable canonical receipt", { ref: receipt.ref });
    }
  }
}

/** Strict, read-only preview. Free-form notes/logs are never parsed into events. */
export async function previewLegacyManifest(
  root: string,
  sourceFile: string,
  pack: ExactWorkflowPackView,
  receipts: readonly ReceiptAuthorityView[],
): Promise<LegacyManifestPreview> {
  const absolute = path.resolve(sourceFile);
  if (!pathInside(path.resolve(root), absolute)) legacyError("Legacy manifest must be inside the workspace");
  const resolvedRoot = await realpath(root);
  const resolvedSource = await realpath(absolute);
  if (!pathInside(resolvedRoot, resolvedSource) || !(await stat(resolvedSource)).isFile()) legacyError("Legacy manifest must be a contained regular file");
  const bytes = await readFile(resolvedSource);
  if (bytes.length > 1024 * 1024) legacyError("Legacy manifest exceeds import byte limit");
  let rawText: string;
  try {
    rawText = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    legacyError("Legacy manifest must be strict UTF-8");
  }
  if (/\r(?!\n)/u.test(rawText) || /[\u0085\u2028\u2029]/u.test(rawText)) {
    legacyError("Legacy manifest contains an unsupported line separator");
  }
  // The retained Markdown boundary accepts CRLF, but its source identity above
  // remains the hash of the original bytes. Canonical runtime JSONL is decoded
  // by the run codec and deliberately does not use this compatibility view.
  const text = rawText.replace(/\r\n/gu, "\n");
  if (!text.endsWith("\n")) legacyError("Legacy manifest must end with a supported line separator");
  const lines = text.slice(0, -1).split("\n");
  if (lines.length > 10000) legacyError("Legacy manifest exceeds import line limit");
  const rows = parseStageRows(lines);
  await verifyReceiptFiles(root, receipts);
  for (const receipt of receipts) {
    if (
      receipt.pack.id !== pack.pinned.id ||
      receipt.pack.version !== pack.pinned.version ||
      receipt.pack.closure_fingerprint !== pack.pinned.closure_fingerprint
    ) {
      throw new PaperflowError("LEGACY_RECEIPT_REQUIRED", "Legacy receipt belongs to another exact workflow pack", {
        ref: receipt.ref,
      });
    }
  }
  const initialStage = header(lines, "Entry stage");
  if (!pack.runTopology.stages.some((stage) => stage.id === initialStage)) legacyError("Legacy entry stage is absent from exact pack");
  const source: HashedRef = { path: path.relative(resolvedRoot, resolvedSource).replace(/\\/gu, "/"), sha256: sha256(bytes) };
  const legacyStatus = header(lines, "Status");
  const reportedLifecycle = legacyStatus === "done" ? "completed" : legacyStatus === "active" || legacyStatus === "paused" ? "active" : legacyError("Legacy Status must be active, paused, or done");
  // The run id must be knowable before evidence orchestration publishes
  // receipts that themselves bind to that run id. Receipt changes are guarded
  // by exact complete-journal comparison at publication, not a circular hash.
  const digest = sha256(`${LEGACY_IMPORT_SCHEMA}\n${source.sha256}`);
  const prerequisites = rows.flatMap((row) => {
    if (row.reported_status === "skipped" || row.reported_gate === "-") return [];
    return matchingReceipt(receipts, row.stage_id, row.round)
      ? []
      : [{ line: row.line, stage_id: row.stage_id, gate: row.reported_gate }];
  });
  return {
    schema: LEGACY_IMPORT_SCHEMA,
    run_id: `legacy-${digest.slice(0, 24)}`,
    source,
    goal: header(lines, "Goal"),
    deliverable: header(lines, "Deliverable"),
    venue: nullableLegacy(header(lines, "Venue")),
    language: nullableLegacy(header(lines, "Language")),
    format: nullableLegacy(header(lines, "Format")),
    reported_lifecycle: reportedLifecycle,
    initial_stage_id: initialStage as `S${number}`,
    rows,
    receipt_prerequisites: prerequisites,
    ...(prerequisites[0] ? { first_blocker: { code: "LEGACY_RECONSTRUCTION_REQUIRED" as const, line: prerequisites[0].line } } : {}),
  };
}

/**
 * Apply is deliberately fail-closed until every canonical row has immutable
 * receipt authority. Receipt creation remains a separate evidence operation.
 */
export async function applyLegacyManifest(
  root: string,
  sourceFile: string,
  pack: ExactWorkflowPackView,
  receipts: readonly ReceiptAuthorityView[],
  currentAuthority: Omit<RunAuthorityView, "receipts"> = {},
): Promise<LegacyManifestPreview> {
  const preview = await previewLegacyManifest(root, sourceFile, pack, receipts);
  if (preview.receipt_prerequisites.length > 0) {
    throw new PaperflowError("LEGACY_RECEIPT_REQUIRED", "Legacy import requires pre-published immutable canonical receipts", {
      run_id: preview.run_id,
      prerequisites: preview.receipt_prerequisites,
    });
  }
  for (const receipt of receipts) {
    if (receipt.run_id !== preview.run_id) {
      throw new PaperflowError("LEGACY_RECEIPT_REQUIRED", "Legacy receipt is not bound to the deterministic imported run", {
        ref: receipt.ref,
        run_id: preview.run_id,
      });
    }
    const inputIds = receipt.inputs.map((input) => input.identity);
    if (
      new Set(inputIds).size !== inputIds.length ||
      inputIds.some((identity, index) => currentAuthority.currentFingerprints?.[identity] !== receipt.inputs[index]?.sha256)
    ) {
      throw new PaperflowError("LEGACY_RECEIPT_REQUIRED", "Legacy receipt inputs are not current", { ref: receipt.ref });
    }
    if (receipt.gate_id === "G6") {
      const declared = [...(currentAuthority.declaredInputIdentities?.G6 ?? [])].sort();
      if (
        receipt.claim_provenance_current !== true ||
        new Set(declared).size !== declared.length ||
        declared.length !== inputIds.length ||
        declared.some((identity) => !inputIds.includes(identity))
      ) {
        throw new PaperflowError("LEGACY_RECEIPT_REQUIRED", "Legacy G6 receipt lacks current complete declared-input and claim provenance authority", {
          ref: receipt.ref,
        });
      }
    }
  }
  const perStage = new Map<string, number>();
  for (const [index, row] of preview.rows.entries()) {
    const expectedRound = (perStage.get(row.stage_id) ?? 0) + 1;
    if (row.round !== expectedRound) throw new PaperflowError("LEGACY_MANIFEST_INVALID", "Legacy per-stage round is not contiguous", { line: row.line });
    perStage.set(row.stage_id, row.round);
    const stage = pack.runTopology.stages.find((entry) => entry.id === row.stage_id);
    if (!stage || (row.reported_status === "skipped" && !stage.skippable)) throw new PaperflowError("LEGACY_MANIFEST_INVALID", "Legacy row targets an unknown or non-skippable stage", { line: row.line });
    if (
      (row.reported_status === "skipped" && row.reported_gate !== "-") ||
      (row.reported_status !== "skipped" && row.reported_gate === "-")
    ) {
      throw new PaperflowError("LEGACY_MANIFEST_INVALID", "Legacy row status/gate columns are contradictory", { line: row.line });
    }
    if (index === 0 && row.stage_id !== preview.initial_stage_id) throw new PaperflowError("LEGACY_MANIFEST_INVALID", "First legacy row must match frozen entry stage", { line: row.line });
    if (index > 0) {
      const prior = preview.rows[index - 1] as LegacyManifestRow;
      const from = pack.runTopology.stages.findIndex((entry) => entry.id === prior.stage_id);
      const forward = pack.runTopology.stages[from + 1]?.id === row.stage_id;
      const declared = pack.runTopology.reentryRoutes.some((route) => route.from === prior.stage_id && route.to === row.stage_id);
      const priorReceipt = matchingReceipt(receipts, prior.stage_id, prior.round);
      const repair = prior.reported_status === "blocked" && priorReceipt?.result === "fail" && priorReceipt.repair_stage_id === row.stage_id && priorReceipt.failed_check_ids.length > 0;
      if (repair && priorReceipt) {
        const priorStage = pack.runTopology.stages.find((entry) => entry.id === prior.stage_id);
        const priorGate = pack.runTopology.gates.find((entry) => entry.id === priorStage?.exitGate);
        if (priorReceipt.failed_check_ids.some((checkId) => {
          const check = priorGate?.checks.find((entry) => entry.id === checkId);
          return !check?.repairStages.includes(row.stage_id);
        })) {
          throw new PaperflowError("LEGACY_MANIFEST_INVALID", "Legacy repair target is not authorized by every failed check", { line: row.line });
        }
      }
      if (!forward && !declared && !repair) throw new PaperflowError("LEGACY_MANIFEST_INVALID", "Legacy row sequence has no closed pack-valid route", { line: row.line });
    }
    if (row.reported_status !== "skipped") {
      const receipt = matchingReceipt(receipts, row.stage_id, row.round) as ReceiptAuthorityView;
      const gate = pack.runTopology.gates.find((entry) => entry.id === stage.exitGate);
      if (!gate || receipt.gate_id !== gate.id) {
        throw new PaperflowError("LEGACY_MANIFEST_INVALID", "Legacy receipt does not bind to the row's exact stage gate", { line: row.line });
      }
      const valid = row.reported_status === "blocked"
        ? row.reported_gate === "fail" && (receipt.result === "fail" || receipt.result === "blocked")
        : (row.reported_gate === "pass" && receipt.result === "pass") ||
          (row.reported_gate === "pass-degraded" && receipt.result === "pass-degraded" && gate.allowDegraded === true);
      if (!valid) throw new PaperflowError("LEGACY_MANIFEST_INVALID", "Legacy row outcome is not supported by exact receipt/gate authority", { line: row.line });
    }
  }
  const created = planRunCreation(pack, {
    run_id: preview.run_id,
    actor: "migration",
    goal: preview.goal,
    deliverable: preview.deliverable,
    venue: preview.venue,
    language: preview.language,
    format: preview.format,
    context_profile_id: "compact-v1",
    initial_stage_id: preview.initial_stage_id,
    source: preview.source,
  }, preview.run_id, migrationEventIdentity(preview.run_id, 1));
  const events: RunEventV1[] = [created];
  let history: HistoricalRunState = reduceRun(events, pack);
  const authority: RunAuthorityView = { ...currentAuthority, receipts };
  const append = async (command: RunMutationCommand): Promise<void> => {
    const planned = await planRunMutation(
      events,
      pack,
      command,
      migrationEventIdentity(preview.run_id, events.length + 1),
      { authority: evaluatorMutationAuthority(pack, authority) },
    );
    events.push(planned.event);
    history = planned.history;
  };
  for (const [index, row] of preview.rows.entries()) {
    let route: StageEntryRoute;
    if (index === 0) {
      route = { kind: "initial" };
    } else {
      const lastEntry = [...history.events].reverse().find((event) => event.kind === "stage.entered");
      if (!lastEntry || lastEntry.kind !== "stage.entered") legacyError("Legacy import lost prior stage entry");
      const fromIndex = pack.runTopology.stages.findIndex((stage) => stage.id === lastEntry.data.stage_id);
      if (pack.runTopology.stages[fromIndex + 1]?.id === row.stage_id) {
        route = { kind: "forward" };
      } else {
        const declared = pack.runTopology.reentryRoutes.find((candidate) => candidate.from === lastEntry.data.stage_id && candidate.to === row.stage_id);
        if (declared) {
          route = { kind: "declared-reentry", route_id: declared.id };
        } else {
          const blocked = [...history.events].reverse().find((event) => event.kind === "stage.blocked");
          const failedReceipt = blocked?.kind === "stage.blocked" && blocked.data.receipt
            ? receipts.find((receipt) => receipt.ref.path === blocked.data.receipt?.path && receipt.ref.sha256 === blocked.data.receipt.sha256)
            : undefined;
          if (!blocked || blocked.kind !== "stage.blocked" || !failedReceipt || failedReceipt.repair_stage_id !== row.stage_id || failedReceipt.failed_check_ids.length === 0) {
            throw new PaperflowError("LEGACY_MANIFEST_INVALID", "Legacy row cannot be mapped to a closed pack-valid route", { line: row.line });
          }
          route = { kind: "repair", blocked_event_id: blocked.event_id, receipt: failedReceipt.ref, failed_check_ids: [...failedReceipt.failed_check_ids].sort() };
        }
      }
    }
    await append({
      kind: "stage.entered", actor: "migration", data: { stage_id: row.stage_id, capability_ids: [], route },
    });
    if (row.reported_status === "skipped") {
      await append({
        kind: "stage.skipped", actor: "migration", data: { reason: "legacy canonical non-applicability" },
      });
      continue;
    }
    const receipt = matchingReceipt(receipts, row.stage_id, row.round);
    if (!receipt) throw new PaperflowError("LEGACY_RECEIPT_REQUIRED", "Legacy transition lost its receipt prerequisite", { line: row.line });
    if (row.reported_status === "blocked") {
      if (receipt.result !== "fail" && receipt.result !== "blocked") throw new PaperflowError("LEGACY_MANIFEST_INVALID", "Legacy blocked row is not supported by its receipt", { line: row.line });
      await append({
        kind: "stage.blocked", actor: "migration", data: { blocker_code: "GATE_FAILED", receipt: receipt.ref },
      });
    } else {
      await append({
        kind: "stage.completed", actor: "migration", data: { receipt: receipt.ref },
      });
    }
  }
  if (preview.reported_lifecycle === "completed") {
    await append({
      kind: "run.closed", actor: "migration", data: { status: "completed", reason: "legacy canonical manifest reported done" },
    });
  }
  await publishRunJournal(root, pack, events, { idempotent: true });
  return preview;
}

export async function renderManifestProjection(
  root: string,
  explicitRunId?: string,
  adapter?: RunAuthorityAdapter,
): Promise<string> {
  const evaluated = await evaluateSelectedRun(root, explicitRunId, adapter, "manifest");
  const lines = [
    "# Paperflow Run Manifest Projection",
    "",
    `- Schema: paperflow.run-manifest-projection/v1`,
    `- Run ID: ${evaluated.run_id}`,
    `- Revision: ${evaluated.revision.seq}/${evaluated.revision.event_id}`,
    `- Lifecycle: ${evaluated.lifecycle}`,
    "",
    "| stage | round | status | gate | reference |",
    "| --- | ---: | --- | --- | --- |",
  ];
  for (const rounds of evaluated.history.rounds.values()) {
    for (const round of rounds) {
      const stage = evaluated.history.events.find((event) => event.event_id === round.terminal_event_id);
      const gate = evaluated.gates.find((item) => item.receipt && stage && (stage.kind === "stage.completed" || stage.kind === "stage.blocked") && stage.data.receipt?.path === item.receipt.path);
      lines.push(`| ${round.stage_id} | ${round.round} | ${round.status} | ${gate?.status ?? "-"} | ${round.receipt?.path ?? "-"} |`);
    }
  }
  lines.push("", `Context profile: ${evaluated.history.run.context_profile_id}`, "");
  const body = lines.join("\n");
  return [
    MANIFEST_PROJECTION_MARKER,
    `${MANIFEST_PROJECTION_HASH_PREFIX}${sha256(Buffer.from(body, "utf8"))} -->`,
    body,
  ].join("\n");
}

function assertOwnedProjection(content: string): void {
  const lines = content.split("\n");
  const hashLine = lines[1] ?? "";
  const match = /^<!-- paperflow-managed-content-sha256:([0-9a-f]{64}) -->$/u.exec(hashLine);
  const body = lines.slice(2).join("\n");
  if (
    lines[0] !== MANIFEST_PROJECTION_MARKER ||
    !match ||
    sha256(Buffer.from(body, "utf8")) !== match[1]
  ) {
    throw new PaperflowError("MIGRATION_CONFLICT", "Refusing to overwrite an unowned or user-modified manifest projection");
  }
}

export async function writeManifestProjection(
  root: string,
  targetFile: string,
  explicitRunId?: string,
  adapter?: RunAuthorityAdapter,
): Promise<void> {
  try {
    const existing = await readFile(targetFile, "utf8");
    assertOwnedProjection(existing);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await atomicReplaceFile(targetFile, await renderManifestProjection(root, explicitRunId, adapter), { temporaryPrefix: ".run-manifest" });
}
