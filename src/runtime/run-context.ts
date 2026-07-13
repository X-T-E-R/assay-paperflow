import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";

import { PaperflowError } from "../errors.js";
import { resolveRole } from "../workspace.js";
import { atomicReplaceFile, isRecord, stableJson } from "./internal.js";
import { createExactPackRepository, type ExactPackRepository } from "./pack.js";
import { assertRunId, type Revision } from "./run-events.js";
import {
  evaluateRunState,
  loadInjectedRunAuthority,
  type EvaluatedRunState,
  type RunAuthorityAdapter,
} from "./run-evaluator.js";
import { loadRun, type HistoricalRunState } from "./run-state.js";

export const ACTIVE_RUN_RELATIVE = path.join(".paperflow", "local", "active-run.json");
export const DEFAULT_CONTEXT_BYTES = 12 * 1024;

export interface ActiveRunPointer {
  readonly schema: "paperflow.active-run/v1";
  readonly run_id: string;
  readonly updated_at: string;
}

export interface SelectionResult {
  readonly selection: "explicit" | "pointer" | "none" | "invalid-pointer";
  readonly run_id?: string;
  readonly diagnostics: readonly { readonly code: string; readonly message: string }[];
}

function pointerPath(root: string): string {
  return path.join(root, ACTIVE_RUN_RELATIVE);
}

function decodePointer(value: unknown): ActiveRunPointer {
  if (!isRecord(value) || Object.keys(value).sort().join(",") !== "run_id,schema,updated_at" || value.schema !== "paperflow.active-run/v1" || typeof value.run_id !== "string" || typeof value.updated_at !== "string") {
    throw new PaperflowError("INVALID_RUN_STATE", "Active-run pointer is malformed");
  }
  assertRunId(value.run_id);
  return value as unknown as ActiveRunPointer;
}

export async function readActiveRunPointer(root: string): Promise<ActiveRunPointer | null> {
  try {
    const raw = await readFile(pointerPath(root), "utf8");
    const pointer = decodePointer(JSON.parse(raw) as unknown);
    if (`${stableJson(pointer)}\n` !== raw) throw new PaperflowError("INVALID_RUN_STATE", "Active-run pointer is not canonical JSON");
    return pointer;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (error instanceof PaperflowError) throw error;
    throw new PaperflowError("INVALID_RUN_STATE", "Cannot read active-run pointer", { cause: String(error) });
  }
}

export async function writeActiveRunPointer(root: string, runId: string, now = new Date()): Promise<void> {
  assertRunId(runId);
  await loadRun(root, runId);
  const pointer: ActiveRunPointer = {
    schema: "paperflow.active-run/v1",
    run_id: runId,
    updated_at: now.toISOString(),
  };
  await atomicReplaceFile(pointerPath(root), `${stableJson(pointer)}\n`, { temporaryPrefix: ".active-run" });
}

export async function resolveRunSelection(
  root: string,
  explicitRunId?: string,
  requireSelection = false,
): Promise<SelectionResult> {
  if (explicitRunId) {
    assertRunId(explicitRunId);
    await loadRun(root, explicitRunId);
    return { selection: "explicit", run_id: explicitRunId, diagnostics: [] };
  }
  let pointer: ActiveRunPointer | null;
  try {
    pointer = await readActiveRunPointer(root);
  } catch (error) {
    if (requireSelection) throw new PaperflowError("RUN_REQUIRED", "Active-run pointer is invalid; pass an explicit run id", { cause: String(error) });
    return { selection: "invalid-pointer", diagnostics: [{ code: "INVALID_POINTER", message: "Active-run pointer is malformed" }] };
  }
  if (!pointer) {
    if (requireSelection) throw new PaperflowError("RUN_REQUIRED", "No run selected; pass --run or activate an explicit run");
    return { selection: "none", diagnostics: [] };
  }
  try {
    await loadRun(root, pointer.run_id);
    return { selection: "pointer", run_id: pointer.run_id, diagnostics: [] };
  } catch (error) {
    if (requireSelection) throw new PaperflowError("RUN_REQUIRED", "Active-run pointer target is unavailable; pass an explicit run id", { run_id: pointer.run_id, cause: String(error) });
    return { selection: "invalid-pointer", diagnostics: [{ code: "POINTER_TARGET_MISSING", message: `Selected run is unavailable: ${pointer.run_id}` }] };
  }
}

async function runsRoot(root: string): Promise<string> {
  return path.join(await resolveRole(root, "runtime"), "runs");
}

export async function listRunIds(root: string): Promise<readonly string[]> {
  const directory = await runsRoot(root);
  try {
    const ids: string[] = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try { assertRunId(entry.name); } catch { continue; }
      try {
        if ((await stat(path.join(directory, entry.name, "events.jsonl"))).isFile()) ids.push(entry.name);
      } catch { /* incomplete staging/corrupt directory is not a run summary */ }
    }
    return ids.sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export interface RunSummary {
  readonly run_id: string;
  readonly revision: Revision;
  readonly lifecycle: "active" | "completed" | "abandoned";
  readonly current_stage_id?: string;
  readonly current_round?: number;
  readonly blocker_code?: string;
}

export function summarizeRun(value: EvaluatedRunState): RunSummary {
  return {
    run_id: value.run_id,
    revision: value.revision,
    lifecycle: value.lifecycle,
    ...(value.current ? { current_stage_id: value.current.stage_id, current_round: value.current.round } : {}),
    ...(value.blocker ? { blocker_code: value.blocker.code } : {}),
  };
}

export function summarizeHistoricalRun(value: HistoricalRunState): RunSummary {
  return {
    run_id: value.run_id,
    revision: value.revision,
    lifecycle: value.lifecycle,
    ...(value.current ? { current_stage_id: value.current.stage_id, current_round: value.current.round } : {}),
    ...(value.blocker ? { blocker_code: value.blocker.code } : {}),
  };
}

export async function evaluateSelectedRun(
  root: string,
  explicitRunId: string | undefined,
  adapter: RunAuthorityAdapter | undefined,
  purpose: "status" | "resume" | "context" | "manifest",
  repository: ExactPackRepository = createExactPackRepository(root),
): Promise<EvaluatedRunState> {
  const selection = await resolveRunSelection(root, explicitRunId, true);
  const loaded = await loadRun(root, selection.run_id as string, repository);
  const authority = await loadInjectedRunAuthority(adapter, {
    root,
    run_id: loaded.history.run_id,
    revision: loaded.history.revision,
    purpose,
  });
  return evaluateRunState(loaded.history, loaded.pack, authority);
}

export interface ResumeProjection {
  readonly schema: "paperflow.run-resume/v1";
  readonly run_id: string;
  readonly revision: Revision;
  readonly lifecycle: EvaluatedRunState["lifecycle"];
  readonly stage?: { readonly id: string; readonly round: number; readonly status: string };
  readonly blocker?: EvaluatedRunState["blocker"];
  readonly required_inputs: EvaluatedRunState["required_inputs"];
  readonly providers: EvaluatedRunState["providers"];
  readonly next_hard_gate?: EvaluatedRunState["next_hard_gate"];
}

export async function resumeRun(
  root: string,
  explicitRunId?: string,
  adapter?: RunAuthorityAdapter,
): Promise<ResumeProjection> {
  const value = await evaluateSelectedRun(root, explicitRunId, adapter, "resume");
  return {
    schema: "paperflow.run-resume/v1",
    run_id: value.run_id,
    revision: value.revision,
    lifecycle: value.lifecycle,
    ...(value.current ? { stage: { id: value.current.stage_id, round: value.current.round, status: value.current.status } } : {}),
    ...(value.blocker ? { blocker: value.blocker } : {}),
    required_inputs: value.required_inputs,
    providers: value.providers,
    ...(value.next_hard_gate ? { next_hard_gate: value.next_hard_gate } : {}),
  };
}

export interface RunContextV1 {
  readonly schema: "paperflow.run-context/v1";
  readonly run_id: string;
  readonly revision: Revision;
  readonly run: {
    readonly goal: string;
    readonly deliverable: string;
    readonly venue: string | null;
    readonly language: string | null;
    readonly format: string | null;
    readonly context_profile_id: string;
  };
  readonly lifecycle: EvaluatedRunState["lifecycle"];
  readonly current?: { readonly stage_id: string; readonly round: number; readonly status: string };
  readonly blocker?: EvaluatedRunState["blocker"];
  readonly required_inputs: EvaluatedRunState["required_inputs"];
  readonly providers: EvaluatedRunState["providers"];
  readonly next_hard_gate?: EvaluatedRunState["next_hard_gate"];
  readonly diagnostics?: EvaluatedRunState["diagnostics"];
  readonly diagnostics_omitted?: number;
}

function encodeContext(value: RunContextV1): Buffer {
  return Buffer.from(stableJson(value), "utf8");
}

export async function compactRunContext(
  root: string,
  explicitRunId?: string,
  adapter?: RunAuthorityAdapter,
  maxBytes = DEFAULT_CONTEXT_BYTES,
): Promise<RunContextV1> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 512 || maxBytes > 1024 * 1024) throw new PaperflowError("CONTEXT_BUDGET_EXCEEDED", "Context byte budget is outside supported bounds");
  const value = await evaluateSelectedRun(root, explicitRunId, adapter, "context");
  const history = value.history;
  const core: RunContextV1 = {
    schema: "paperflow.run-context/v1",
    run_id: value.run_id,
    revision: value.revision,
    run: {
      goal: history.run.goal,
      deliverable: history.run.deliverable,
      venue: history.run.venue,
      language: history.run.language,
      format: history.run.format,
      context_profile_id: history.run.context_profile_id,
    },
    lifecycle: value.lifecycle,
    ...(value.current ? { current: { stage_id: value.current.stage_id, round: value.current.round, status: value.current.status } } : {}),
    ...(value.blocker ? { blocker: value.blocker } : {}),
    required_inputs: value.required_inputs,
    providers: value.providers,
    ...(value.next_hard_gate ? { next_hard_gate: value.next_hard_gate } : {}),
  };
  if (encodeContext(core).byteLength > maxBytes) throw new PaperflowError("CONTEXT_BUDGET_EXCEEDED", "Portable context safety core exceeds UTF-8 byte budget", { max_bytes: maxBytes });
  const withDiagnostics: RunContextV1 = { ...core, diagnostics: value.diagnostics };
  if (encodeContext(withDiagnostics).byteLength <= maxBytes) return withDiagnostics;
  return { ...core, diagnostics_omitted: value.diagnostics.length };
}
