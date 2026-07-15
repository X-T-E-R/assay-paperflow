import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, link, lstat, mkdir, open, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { PaperflowError } from "./errors.js";
import { isCanonicalPaperSearchRunValue } from "./paper-search-redaction.js";
import { isRecord, stableJson } from "./runtime/internal.js";
import { resolveRole } from "./workspace.js";

export const SEARCH_RUNS_ROLE = "search_runs" as const;
export const PAPER_SEARCH_RUN_LIMIT = 8 * 1024 * 1024;
export const PAPER_SEARCH_STDERR_LIMIT = 64 * 1024;
export const PAPER_SEARCH_TIMEOUT_MS = 15_000;
export const PAPER_SEARCH_HISTORY_FILE_LIMIT = 10_000;

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const RESERVED_RUN_IDS = new Set(["locks", "quarantine"]);
const SEARCH_TOOLS = new Set(["academic_search", "patent_search", "resource_lookup", "patent_detail"]);
const RUN_KEYS = new Set([
  "schemaVersion", "runId", "kind", "status", "startedAt", "updatedAt", "finishedAt",
  "pinned", "request", "resolvedSelection", "build", "provenance", "attempts", "diagnostics",
  "result", "checkpoint", "parentRunId",
]);

export interface PaperSearchRunRecord {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly kind: "tool" | "citation" | "assessment";
  readonly status: "running" | "completed" | "partial" | "failed" | "interrupted";
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly finishedAt?: string;
  readonly pinned: boolean;
  readonly request: unknown;
  readonly resolvedSelection?: unknown;
  readonly build: { readonly cliVersion: string; readonly sourceCommit?: string };
  readonly provenance: readonly unknown[];
  readonly attempts: readonly unknown[];
  readonly diagnostics: readonly unknown[];
  readonly result?: unknown;
  readonly checkpoint?: unknown;
  readonly parentRunId?: string;
}

export interface SearchCandidateItem {
  readonly item_type: string;
  readonly title: string;
  readonly authors?: readonly string[];
  readonly date?: string;
  readonly doi?: string;
  readonly url?: string;
  readonly publication_title?: string;
  readonly source_id?: string;
  readonly citation_count?: number;
  readonly patent_number?: string;
  readonly application_number?: string;
  readonly filing_date?: string;
  readonly issue_date?: string;
  readonly assignee?: string;
  readonly legal_status?: string;
}

export interface SearchCandidate {
  readonly index: number;
  readonly provider: string;
  readonly provider_item_index: number;
  readonly query: string;
  readonly item: SearchCandidateItem;
}

export interface SearchRunInspection {
  readonly source: {
    readonly adapter: "paper-search";
    readonly tool: string;
    readonly run_id?: string;
    readonly build?: PaperSearchRunRecord["build"];
  };
  readonly count: number;
  readonly candidates: readonly SearchCandidate[];
}

export interface SearchRunHeader {
  readonly run_id: string;
  readonly status: PaperSearchRunRecord["status"];
  readonly tool: string;
  readonly query?: string;
  readonly started_at: string;
  readonly updated_at: string;
  readonly candidate_count?: number;
}

export interface PaperSearchEntrypoint {
  readonly executable: string;
  readonly argvPrefix: readonly string[];
  readonly source: "explicit" | "environment" | "home" | "default-home" | "path";
}

export interface LoadPaperSearchValueOptions {
  readonly input?: string;
  readonly runId?: string;
  readonly paperSearch?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export interface SearchBackfillResult {
  readonly path: string;
  readonly changed: boolean;
  readonly idempotent: boolean;
  readonly dry_run: boolean;
  readonly run: PaperSearchRunRecord;
}

function failInvalid(message: string, details: Record<string, unknown> = {}): never {
  throw new PaperflowError("SEARCH_RUN_INVALID", message, details);
}

function validRunId(value: unknown): value is string {
  return typeof value === "string" && RUN_ID_PATTERN.test(value) && !RESERVED_RUN_IDS.has(value.toLowerCase());
}

function validIso(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
}

function jsonBytes(value: unknown, location: string): number {
  let serialized: string | undefined;
  try { serialized = JSON.stringify(value); } catch (error) {
    failInvalid(`${location} is not JSON serializable`, { cause: String(error) });
  }
  if (serialized === undefined) failInvalid(`${location} is not a JSON value`);
  return Buffer.byteLength(serialized, "utf8");
}

/** Validate the current bounded Paper Search durable-run record at one boundary. */
export function decodePaperSearchRun(value: unknown, expectedRunId?: string): PaperSearchRunRecord {
  if (!isRecord(value) || Object.keys(value).some((key) => !RUN_KEYS.has(key))) {
    failInvalid("Paper Search durable run must be a current-schema object without unknown fields");
  }
  if (
    value.schemaVersion !== 1 || !validRunId(value.runId) ||
    !["tool", "citation", "assessment"].includes(String(value.kind)) ||
    !["running", "completed", "partial", "failed", "interrupted"].includes(String(value.status)) ||
    !validIso(value.startedAt) || !validIso(value.updatedAt) || typeof value.pinned !== "boolean" ||
    !Object.prototype.hasOwnProperty.call(value, "request") ||
    !isRecord(value.build) || typeof value.build.cliVersion !== "string" || value.build.cliVersion.trim() === "" ||
    Object.keys(value.build).some((key) => key !== "cliVersion" && key !== "sourceCommit") ||
    (value.build.sourceCommit !== undefined && typeof value.build.sourceCommit !== "string") ||
    !Array.isArray(value.provenance) || value.provenance.length > 200 ||
    !Array.isArray(value.attempts) || value.attempts.length > 200 ||
    !Array.isArray(value.diagnostics) || value.diagnostics.length > 500 ||
    (value.parentRunId !== undefined && !validRunId(value.parentRunId))
  ) failInvalid("Paper Search durable run contains invalid identity, state, timestamps, or bounded arrays");
  if (expectedRunId !== undefined && value.runId !== expectedRunId) {
    failInvalid(`Paper Search run filename/id mismatch: expected ${expectedRunId}, got ${value.runId}`);
  }
  if (value.parentRunId === value.runId) failInvalid("Paper Search durable run cannot be its own parent");
  if (jsonBytes(value.request, "request") > 1 * 1024 * 1024) failInvalid("request exceeds its durable-run byte limit");
  for (const [payload, location, maximum] of [
    [value.resolvedSelection, "resolvedSelection", 512 * 1024],
    [value.result, "result", 4 * 1024 * 1024],
    [value.checkpoint, "checkpoint", 2 * 1024 * 1024],
    [value.provenance, "provenance", 1 * 1024 * 1024],
    [value.attempts, "attempts", 1 * 1024 * 1024],
    [value.diagnostics, "diagnostics", 1 * 1024 * 1024],
  ] as const) {
    if (payload !== undefined && jsonBytes(payload, location) > maximum) failInvalid(`${location} exceeds its durable-run byte limit`);
  }
  const started = Date.parse(value.startedAt as string);
  const updated = Date.parse(value.updatedAt as string);
  if (updated < started) failInvalid("Paper Search durable run updatedAt precedes startedAt");
  if (value.status === "running") {
    if (value.finishedAt !== undefined) failInvalid("A running Paper Search run must not have finishedAt");
  } else {
    if (!validIso(value.finishedAt)) failInvalid("A terminal Paper Search run requires a valid finishedAt");
    const finished = Date.parse(value.finishedAt);
    if (finished < started || updated < finished) failInvalid("Paper Search durable run terminal timestamps are inconsistent");
  }
  if (jsonBytes(value, "run record") > PAPER_SEARCH_RUN_LIMIT) {
    failInvalid("run record exceeds its durable-run byte limit");
  }
  if (!isCanonicalPaperSearchRunValue(value)) {
    failInvalid("Paper Search durable run contains unredacted or non-canonical values");
  }
  return value as unknown as PaperSearchRunRecord;
}

function requiredString(value: unknown, location: string): string {
  if (typeof value !== "string" || value.trim() === "") failInvalid(`${location} must be a non-empty string`);
  return value.trim();
}

function optionalString(value: unknown, location: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") failInvalid(`${location} must be a string when present`);
  return value.trim() || undefined;
}

function creators(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) failInvalid("item.creators must be an array when present");
  const result = value.map((entry, index) => {
    if (!isRecord(entry)) failInvalid(`item.creators[${index}] must be an object`);
    const last = requiredString(entry.lastName, `item.creators[${index}].lastName`);
    const first = optionalString(entry.firstName, `item.creators[${index}].firstName`);
    return first ? `${first} ${last}` : last;
  });
  return result.length === 0 ? undefined : result;
}

function normalizeItem(value: unknown): SearchCandidateItem {
  if (!isRecord(value)) failInvalid("Paper Search candidate item must be an object");
  let citationCount: number | undefined;
  if (value.citationCount !== undefined) {
    if (typeof value.citationCount !== "number" || !Number.isFinite(value.citationCount) || value.citationCount < 0) {
      failInvalid("item.citationCount must be a non-negative finite number when present");
    }
    citationCount = value.citationCount;
  }
  const authors = creators(value.creators);
  const date = optionalString(value.date, "item.date");
  const doi = optionalString(value.DOI, "item.DOI");
  const url = optionalString(value.url, "item.url");
  const publicationTitle = optionalString(value.publicationTitle, "item.publicationTitle");
  const sourceId = optionalString(value.sourceId, "item.sourceId");
  const patentNumber = optionalString(value.patentNumber, "item.patentNumber");
  const applicationNumber = optionalString(value.applicationNumber, "item.applicationNumber");
  const filingDate = optionalString(value.filingDate, "item.filingDate");
  const issueDate = optionalString(value.issueDate, "item.issueDate");
  const assignee = optionalString(value.assignee, "item.assignee");
  const legalStatus = optionalString(value.legalStatus, "item.legalStatus");
  return {
    item_type: requiredString(value.itemType, "item.itemType"),
    title: requiredString(value.title, "item.title"),
    ...(authors === undefined ? {} : { authors }),
    ...(date === undefined ? {} : { date }),
    ...(doi === undefined ? {} : { doi }),
    ...(url === undefined ? {} : { url }),
    ...(publicationTitle === undefined ? {} : { publication_title: publicationTitle }),
    ...(sourceId === undefined ? {} : { source_id: sourceId }),
    ...(citationCount === undefined ? {} : { citation_count: citationCount }),
    ...(patentNumber === undefined ? {} : { patent_number: patentNumber }),
    ...(applicationNumber === undefined ? {} : { application_number: applicationNumber }),
    ...(filingDate === undefined ? {} : { filing_date: filingDate }),
    ...(issueDate === undefined ? {} : { issue_date: issueDate }),
    ...(assignee === undefined ? {} : { assignee }),
    ...(legalStatus === undefined ? {} : { legal_status: legalStatus }),
  };
}

function requestArgs(run: PaperSearchRunRecord | undefined): Record<string, unknown> | undefined {
  return run && isRecord(run.request) && isRecord(run.request.args) ? run.request.args : undefined;
}

function lookupProvider(envelope: Record<string, unknown>, data: Record<string, unknown>, item: Record<string, unknown>, run?: PaperSearchRunRecord): string {
  const args = requestArgs(run);
  const providerIds = isRecord(envelope.provenance) && Array.isArray(envelope.provenance.providerIds)
    ? envelope.provenance.providerIds : [];
  for (const candidate of [data.resolvedBy, item.source, args?.platform, args?.provider, providerIds[0]]) {
    if (typeof candidate === "string" && candidate.trim() !== "") return candidate.trim();
  }
  failInvalid("Paper Search lookup result has no provider provenance");
}

function lookupQuery(data: Record<string, unknown>, run?: PaperSearchRunRecord): string {
  const args = requestArgs(run);
  for (const candidate of [data.identifier, data.url, args?.identifier, args?.url, args?.sourceId]) {
    if (typeof candidate === "string" && candidate.trim() !== "") return candidate.trim();
  }
  return "";
}

function decodeResultEnvelope(value: unknown, run?: PaperSearchRunRecord): SearchRunInspection {
  if (!isRecord(value) || value.ok !== true || typeof value.capability !== "string" || typeof value.tool !== "string" || value.data === null || value.data === undefined) {
    const errors = isRecord(value) && Array.isArray(value.errors)
      ? value.errors.filter((entry): entry is string => typeof entry === "string") : [];
    failInvalid(`Paper Search result is not a successful ResultEnvelope${errors.length ? `: ${errors.join("; ")}` : ""}`);
  }
  const tool = value.tool;
  if (!SEARCH_TOOLS.has(tool)) failInvalid(`Unsupported Paper Search result tool: ${tool}`);
  const candidates: SearchCandidate[] = [];
  if (tool === "academic_search" || tool === "patent_search") {
    const groups = Array.isArray(value.data) ? value.data : [value.data];
    for (const [groupIndex, group] of groups.entries()) {
      if (!isRecord(group) || typeof group.query !== "string" || !Array.isArray(group.items)) {
        failInvalid(`Paper Search result group ${groupIndex + 1} is malformed`);
      }
      const provider = requiredString(group.platform, `result group ${groupIndex + 1}.platform`);
      group.items.forEach((item, itemIndex) => candidates.push({
        index: candidates.length + 1,
        provider,
        provider_item_index: itemIndex + 1,
        query: group.query as string,
        item: normalizeItem(item),
      }));
    }
  } else {
    if (!isRecord(value.data) || !isRecord(value.data.item)) failInvalid(`${tool} result must contain data.item`);
    candidates.push({
      index: 1,
      provider: lookupProvider(value, value.data, value.data.item, run),
      provider_item_index: 1,
      query: lookupQuery(value.data, run),
      item: normalizeItem(value.data.item),
    });
  }
  return {
    source: {
      adapter: "paper-search",
      tool,
      ...(run === undefined ? {} : { run_id: run.runId, build: run.build }),
    },
    count: candidates.length,
    candidates,
  };
}

export function inspectPaperSearchRun(input: PaperSearchRunRecord): SearchRunInspection {
  const run = decodePaperSearchRun(input);
  if (run.kind !== "tool" || (run.status !== "completed" && run.status !== "partial") || run.result === undefined) {
    failInvalid(`Paper Search run ${run.runId} is not a completed or partial tool run with a result`);
  }
  if (!isRecord(run.request) || typeof run.request.tool !== "string" || !SEARCH_TOOLS.has(run.request.tool)) {
    failInvalid(`Paper Search run ${run.runId} is not a supported search/lookup run`);
  }
  const inspection = decodeResultEnvelope(run.result, run);
  if (inspection.source.tool !== run.request.tool) failInvalid("Paper Search durable run request/result tool mismatch");
  return inspection;
}

/** Legacy/manual boundary decoder; mounted-run commands normally call inspectPaperSearchRun. */
export function inspectPaperSearchValue(value: unknown): SearchRunInspection {
  if (isRecord(value) && value.tool === "run_show") return inspectPaperSearchRun(extractPaperSearchRun(value));
  if (isRecord(value) && value.schemaVersion === 1 && "runId" in value) return inspectPaperSearchRun(decodePaperSearchRun(value));
  return decodeResultEnvelope(value);
}

async function searchRunsRoot(workspaceRoot: string): Promise<string> {
  try {
    return await resolveRole(workspaceRoot, SEARCH_RUNS_ROLE);
  } catch (error) {
    if (error instanceof PaperflowError && error.code === "NOT_FOUND") {
      throw new PaperflowError("SEARCH_RUN_ROLE_MISSING", "This workspace has no search_runs role. Add search_runs: sources/search/runs to paperflow.yaml.");
    }
    throw error;
  }
}

async function safeRootState(root: string): Promise<"missing" | "directory"> {
  try {
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink() || pathKey(await realpath(root)) !== pathKey(root)) {
      throw new PaperflowError("SEARCH_RUN_UNSAFE", `search_runs is not a canonical non-symlink directory: ${root}`);
    }
    return "directory";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
}

async function readRunFile(root: string, runId: string): Promise<PaperSearchRunRecord> {
  if (!validRunId(runId)) throw new PaperflowError("SEARCH_RUN_INVALID", "run id must be 1-128 portable non-reserved characters");
  if (await safeRootState(root) === "missing") throw new PaperflowError("SEARCH_RUN_NOT_FOUND", `Mounted Paper Search run not found: ${runId}`);
  const file = path.join(root, `${runId}.json`);
  let info;
  try { info = await lstat(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new PaperflowError("SEARCH_RUN_NOT_FOUND", `Mounted Paper Search run not found: ${runId}`);
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink()) throw new PaperflowError("SEARCH_RUN_UNSAFE", `Mounted Paper Search run is not a regular file: ${runId}`);
  if (info.size > PAPER_SEARCH_RUN_LIMIT) throw new PaperflowError("SEARCH_RUN_TOO_LARGE", `Mounted Paper Search run exceeds 8 MiB: ${runId}`);
  const bytes = await readFile(file);
  if (bytes.byteLength > PAPER_SEARCH_RUN_LIMIT) throw new PaperflowError("SEARCH_RUN_TOO_LARGE", `Mounted Paper Search run exceeds 8 MiB: ${runId}`);
  try { return decodePaperSearchRun(JSON.parse(bytes.toString("utf8")) as unknown, runId); } catch (error) {
    if (error instanceof PaperflowError) throw error;
    throw new PaperflowError("SEARCH_RUN_INVALID", `Mounted Paper Search run is invalid JSON: ${runId}`);
  }
}

export async function readMountedPaperSearchRun(workspaceRoot: string, runId: string): Promise<PaperSearchRunRecord> {
  return readRunFile(await searchRunsRoot(workspaceRoot), runId);
}

function runTool(run: PaperSearchRunRecord): string | undefined {
  return run.kind === "tool" && isRecord(run.request) && typeof run.request.tool === "string" ? run.request.tool : undefined;
}

function runQuery(run: PaperSearchRunRecord): string | undefined {
  const args = requestArgs(run);
  for (const value of [args?.query, args?.rawQuery, args?.identifier, args?.url, args?.sourceId]) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
}

function header(run: PaperSearchRunRecord): SearchRunHeader | null {
  const tool = runTool(run);
  if (!tool || !SEARCH_TOOLS.has(tool)) return null;
  const inspection = run.status === "completed" || run.status === "partial" ? inspectPaperSearchRun(run) : undefined;
  const query = runQuery(run);
  return {
    run_id: run.runId,
    status: run.status,
    tool,
    ...(query === undefined ? {} : { query }),
    started_at: run.startedAt,
    updated_at: run.updatedAt,
    ...(inspection === undefined ? {} : { candidate_count: inspection.count }),
  };
}

export async function listMountedPaperSearchRuns(workspaceRoot: string, limit = 20): Promise<readonly SearchRunHeader[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new PaperflowError("SEARCH_RUN_INVALID", "history limit must be an integer from 1 to 200");
  const root = await searchRunsRoot(workspaceRoot);
  if (await safeRootState(root) === "missing") return [];
  const entries = await readdir(root, { withFileTypes: true });
  const jsonEntries = entries.filter((entry) => entry.name.endsWith(".json"));
  if (jsonEntries.length > PAPER_SEARCH_HISTORY_FILE_LIMIT) throw new PaperflowError("SEARCH_RUN_TOO_LARGE", "search_runs contains more than 10,000 JSON files");
  const values: SearchRunHeader[] = [];
  for (const entry of jsonEntries) {
    if (!entry.isFile() || entry.isSymbolicLink()) throw new PaperflowError("SEARCH_RUN_UNSAFE", `Unsafe entry in search_runs: ${entry.name}`);
    const value = header(await readRunFile(root, entry.name.slice(0, -5)));
    if (value) values.push(value);
  }
  return values
    .sort((left, right) => right.updated_at.localeCompare(left.updated_at) || right.run_id.localeCompare(left.run_id))
    .slice(0, limit);
}

async function fileExists(file: string): Promise<boolean> {
  try { return (await stat(file)).isFile(); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function entrypointFromPath(candidate: string, source: PaperSearchEntrypoint["source"]): Promise<PaperSearchEntrypoint> {
  if (candidate.includes("\0")) throw new PaperflowError("SEARCH_CLI_NOT_FOUND", "Paper Search entrypoint contains a null byte");
  const absolute = path.resolve(candidate);
  const extension = path.extname(absolute).toLowerCase();
  if (extension === ".cmd" || extension === ".bat") {
    const adjacent = absolute.slice(0, -extension.length) + ".mjs";
    if (!(await fileExists(adjacent))) throw new PaperflowError("SEARCH_CLI_NOT_FOUND", `Refusing to shell-execute ${extension} wrapper; adjacent ${path.basename(adjacent)} was not found`);
    return { executable: process.execPath, argvPrefix: [adjacent], source };
  }
  if (!(await fileExists(absolute))) throw new PaperflowError("SEARCH_CLI_NOT_FOUND", `Paper Search entrypoint not found: ${absolute}`);
  return extension === ".mjs" || extension === ".js" || extension === ".cjs"
    ? { executable: process.execPath, argvPrefix: [absolute], source }
    : { executable: absolute, argvPrefix: [], source };
}

async function executableFromPath(pathValue: string | undefined): Promise<string | null> {
  for (const directory of (pathValue ?? "").split(path.delimiter).filter(Boolean)) {
    for (const name of process.platform === "win32" ? ["paper-search.exe", "paper-search"] : ["paper-search"]) {
      const candidate = path.resolve(directory, name);
      try {
        await access(candidate, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
        if (await fileExists(candidate)) return candidate;
      } catch { /* keep searching the bounded PATH */ }
    }
  }
  return null;
}

export async function resolvePaperSearchEntrypoint(explicit?: string, env: NodeJS.ProcessEnv = process.env): Promise<PaperSearchEntrypoint> {
  if (explicit !== undefined) return entrypointFromPath(explicit, "explicit");
  if (env.PAPER_SEARCH_CLI?.trim()) return entrypointFromPath(env.PAPER_SEARCH_CLI.trim(), "environment");
  if (env.PAPER_SEARCH_HOME?.trim() && path.isAbsolute(env.PAPER_SEARCH_HOME.trim())) {
    const candidate = path.join(env.PAPER_SEARCH_HOME.trim(), "bin", "paper-search.mjs");
    if (await fileExists(candidate)) return entrypointFromPath(candidate, "home");
  }
  const home = [env.HOME, env.USERPROFILE, homedir()].find((candidate): candidate is string => typeof candidate === "string" && path.isAbsolute(candidate));
  if (home) {
    const candidate = path.join(home, ".paper-search", "bin", "paper-search.mjs");
    if (await fileExists(candidate)) return entrypointFromPath(candidate, "default-home");
  }
  const executable = await executableFromPath(env.PATH);
  if (executable) return { executable, argvPrefix: [], source: "path" };
  throw new PaperflowError("SEARCH_CLI_NOT_FOUND", "Paper Search CLI was not found. Pass --paper-search or set PAPER_SEARCH_CLI/PAPER_SEARCH_HOME.");
}

async function invokeRunShow(runId: string, entrypoint: PaperSearchEntrypoint, timeoutMs: number, env: NodeJS.ProcessEnv): Promise<string> {
  if (!validRunId(runId)) throw new PaperflowError("SEARCH_RUN_INVALID", "Paper Search run id must be portable and non-reserved");
  return new Promise((resolve, reject) => {
    const child = spawn(entrypoint.executable, [...entrypoint.argvPrefix, "runs", "show", runId], { env, shell: false, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let settled = false;
    const fail = (error: PaperflowError): void => {
      if (settled) return;
      settled = true; clearTimeout(timer); child.kill(); reject(error);
    };
    const timer = setTimeout(() => fail(new PaperflowError("SEARCH_CLI_FAILED", `Paper Search run lookup timed out after ${timeoutMs} ms`)), timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout = Buffer.concat([stdout, chunk]);
      if (stdout.byteLength > PAPER_SEARCH_RUN_LIMIT) fail(new PaperflowError("SEARCH_RUN_TOO_LARGE", "Paper Search stdout exceeded 8 MiB"));
    });
    child.stderr.on("data", (chunk: Buffer) => { stderr = Buffer.concat([stderr, chunk]).subarray(0, PAPER_SEARCH_STDERR_LIMIT); });
    child.once("error", (error) => fail(new PaperflowError("SEARCH_CLI_FAILED", `Cannot start Paper Search CLI: ${error.message}`)));
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (code !== 0) reject(new PaperflowError("SEARCH_CLI_FAILED", `Paper Search run lookup failed (${code ?? signal ?? "unknown"})${stderr.length ? `: ${stderr.toString("utf8").trim()}` : ""}`));
      else resolve(stdout.toString("utf8"));
    });
  });
}

async function readStdinBounded(): Promise<string> {
  const chunks: Buffer[] = []; let bytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    bytes += buffer.byteLength;
    if (bytes > PAPER_SEARCH_RUN_LIMIT) throw new PaperflowError("SEARCH_RUN_TOO_LARGE", "stdin exceeded 8 MiB");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readInput(file: string): Promise<string> {
  if (file === "-") return readStdinBounded();
  const absolute = path.resolve(file);
  let info;
  try { info = await stat(absolute); } catch (error) { throw new PaperflowError("SEARCH_RUN_INVALID", `Cannot read legacy Paper Search input: ${absolute}`, { cause: String(error) }); }
  if (!info.isFile()) throw new PaperflowError("SEARCH_RUN_INVALID", `Legacy Paper Search input is not a file: ${absolute}`);
  if (info.size > PAPER_SEARCH_RUN_LIMIT) throw new PaperflowError("SEARCH_RUN_TOO_LARGE", "Legacy Paper Search input exceeded 8 MiB");
  const bytes = await readFile(absolute);
  if (bytes.byteLength > PAPER_SEARCH_RUN_LIMIT) throw new PaperflowError("SEARCH_RUN_TOO_LARGE", "Legacy Paper Search input exceeded 8 MiB");
  return bytes.toString("utf8");
}

function parseJson(raw: string): unknown {
  try { return JSON.parse(raw) as unknown; } catch (error) { throw new PaperflowError("SEARCH_RUN_INVALID", "Legacy Paper Search input is not valid JSON", { cause: String(error) }); }
}

export async function loadPaperSearchValue(options: LoadPaperSearchValueOptions): Promise<unknown> {
  if ((options.input === undefined) === (options.runId === undefined)) throw new PaperflowError("SEARCH_RUN_INVALID", "Specify exactly one of --input or --run for legacy backfill");
  if (options.input !== undefined) return parseJson(await readInput(options.input));
  const env = options.env ?? process.env;
  return parseJson(await invokeRunShow(options.runId as string, await resolvePaperSearchEntrypoint(options.paperSearch, env), options.timeoutMs ?? PAPER_SEARCH_TIMEOUT_MS, env));
}

export function extractPaperSearchRun(value: unknown): PaperSearchRunRecord {
  if (isRecord(value) && value.tool === "run_show") {
    if (value.ok !== true || !isRecord(value.data) || !("run" in value.data)) failInvalid("Paper Search run-show input is not successful");
    return decodePaperSearchRun(value.data.run);
  }
  if (isRecord(value) && value.schemaVersion === 1 && "runId" in value) return decodePaperSearchRun(value);
  failInvalid("Legacy backfill requires a run-show envelope or exported durable-run JSON, not a search result envelope");
}

async function existingBackfill(target: string, run: PaperSearchRunRecord): Promise<"absent" | "same"> {
  try {
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink()) throw new PaperflowError("SEARCH_RUN_UNSAFE", `Mounted Paper Search run is not a regular file: ${run.runId}`);
    if (info.size > PAPER_SEARCH_RUN_LIMIT) throw new PaperflowError("SEARCH_RUN_TOO_LARGE", `Mounted Paper Search run exceeds 8 MiB: ${run.runId}`);
    let value: unknown;
    try { value = JSON.parse(await readFile(target, "utf8")) as unknown; } catch (error) {
      throw new PaperflowError("SEARCH_RUN_INVALID", `Mounted Paper Search run is invalid JSON: ${run.runId}`, { cause: String(error) });
    }
    const existing = decodePaperSearchRun(value, run.runId);
    if (stableJson(existing) === stableJson(run)) return "same";
    throw new PaperflowError("SEARCH_BACKFILL_CONFLICT", `Mounted run ${run.runId} already exists with different content`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw error;
  }
}

async function atomicCreateRun(target: string, content: string): Promise<void> {
  const temporary = path.join(path.dirname(target), `.paperflow-backfill.${process.pid}.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(temporary, "wx", 0o600);
    await handle.writeFile(content); await handle.sync(); await handle.close(); handle = undefined;
    await link(temporary, target);
  } finally {
    if (handle) await handle.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

async function assertBackfillRootPathSafe(root: string): Promise<void> {
  let existing = root;
  for (;;) {
    try {
      const info = await lstat(existing);
      if (!info.isDirectory() || info.isSymbolicLink() || pathKey(await realpath(existing)) !== pathKey(existing)) {
        throw new PaperflowError("SEARCH_RUN_UNSAFE", `Cannot create search_runs below a non-canonical directory: ${existing}`);
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(existing);
      if (parent === existing) throw error;
      existing = parent;
    }
  }
}

async function createBackfillRoot(root: string): Promise<void> {
  await assertBackfillRootPathSafe(root);
  try { await mkdir(root, { recursive: true }); } catch (error) {
    throw new PaperflowError("SEARCH_BACKFILL_WRITE_FAILED", "Cannot create the mounted search_runs directory", { cause: String(error) });
  }
  await safeRootState(root);
}

function pathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export async function backfillPaperSearchRun(workspaceRoot: string, value: unknown, options: { readonly dryRun?: boolean } = {}): Promise<SearchBackfillResult> {
  const run = extractPaperSearchRun(value);
  const root = await searchRunsRoot(workspaceRoot);
  const target = path.join(root, `${run.runId}.json`);
  await assertBackfillRootPathSafe(root);
  const state = await existingBackfill(target, run);
  if (options.dryRun || state === "same") return { path: target, changed: false, idempotent: state === "same", dry_run: options.dryRun === true, run };
  await createBackfillRoot(root);
  const lock = `${target}.backfill.lock`;
  let lockHandle;
  try {
    try { lockHandle = await open(lock, "wx", 0o600); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new PaperflowError("SEARCH_BACKFILL_LOCKED", `Backfill is already active for run ${run.runId}`);
      throw new PaperflowError("SEARCH_BACKFILL_WRITE_FAILED", `Cannot acquire the backfill lock for run ${run.runId}`, { cause: String(error) });
    }
    const underLock = await existingBackfill(target, run);
    if (underLock === "same") return { path: target, changed: false, idempotent: true, dry_run: false, run };
    try { await atomicCreateRun(target, `${JSON.stringify(run, null, 2)}\n`); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        const raced = await existingBackfill(target, run);
        if (raced === "same") return { path: target, changed: false, idempotent: true, dry_run: false, run };
      }
      if (error instanceof PaperflowError) throw error;
      throw new PaperflowError("SEARCH_BACKFILL_WRITE_FAILED", `Cannot create mounted run ${run.runId}`, { cause: String(error) });
    }
    return { path: target, changed: true, idempotent: false, dry_run: false, run };
  } finally {
    if (lockHandle) {
      await lockHandle.close().catch(() => undefined);
      await rm(lock, { force: true }).catch(() => undefined);
    }
  }
}
