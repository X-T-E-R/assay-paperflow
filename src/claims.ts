import { mkdir, open, readFile, rm } from "node:fs/promises";
import path from "node:path";

import { PaperflowError } from "./errors.js";
import { nowIso, sha256, toPosixPath } from "./util.js";
import { resolveRole } from "./workspace.js";
import { atomicReplaceFile, fingerprint, isPortableRelativePath, isRecord, stableJson } from "./runtime/internal.js";

export type ClaimStatus = "unverified" | "verified" | "rejected";

export interface ClaimRecord {
  readonly id: string;
  readonly claim: string;
  readonly status: ClaimStatus;
  readonly sources: readonly string[];
  readonly artifacts: readonly string[];
  readonly notes: readonly string[];
  readonly created_at: string;
  readonly updated_at: string;
  /** Extension fields (e.g. verdict, confidence, integrity) pass through mutations untouched. */
  readonly [extension: string]: unknown;
}

const CLAIM_STATUSES: readonly ClaimStatus[] = ["unverified", "verified", "rejected"];

/** Fields owned by the ledger itself; they cannot be set through meta/extension input. */
const LEDGER_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "claim",
  "status",
  "sources",
  "artifacts",
  "notes",
  "created_at",
  "updated_at",
  "verification",
]);

export interface ClaimVerificationProvenance {
  readonly schema: "paperflow.claim-verification/v1";
  readonly audit_id: string;
  readonly validator: { readonly id: string; readonly version: string; readonly fingerprint: string };
  readonly report: { readonly path: string; readonly sha256: string };
  readonly outcome: string;
  readonly claim_fingerprint: string;
  readonly evidence_fingerprint: string;
}

export function parseClaimStatus(value: string): ClaimStatus {
  if ((CLAIM_STATUSES as readonly string[]).includes(value)) {
    return value as ClaimStatus;
  }
  throw new PaperflowError(
    "INVALID_CLAIM",
    `invalid claim status '${value}'; expected ${CLAIM_STATUSES.join(", ")}`,
  );
}

async function ledgerPath(root: string): Promise<string> {
  return resolveRole(root, "claims_ledger");
}

export async function loadClaims(root: string): Promise<ClaimRecord[]> {
  const file = await ledgerPath(root);
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return [];
  }
  const claims: ClaimRecord[] = [];
  for (const [index, line] of raw.split("\n").entries()) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    try {
      claims.push(JSON.parse(trimmed) as ClaimRecord);
    } catch {
      throw new PaperflowError("INVALID_CLAIM", `claims ledger line ${index + 1} is not JSON`, {
        file,
      });
    }
  }
  return validateClaimIdentities(claims);
}

async function saveClaims(root: string, claims: readonly ClaimRecord[], expectedLedgerSha256: string): Promise<string> {
  const file = await ledgerPath(root);
  const observed = await claimsLedgerFingerprint(root);
  if (observed !== expectedLedgerSha256) throw new PaperflowError("STATE_CONFLICT", "Claims ledger changed during mutation", { expected: expectedLedgerSha256, observed });
  await mkdir(path.dirname(file), { recursive: true });
  await atomicReplaceFile(file, serializeClaims(claims), { temporaryPrefix: ".claims" });
  return file;
}

function serializeClaims(claims: readonly ClaimRecord[]): string {
  const body = claims.map((claim) => JSON.stringify(claim)).join("\n");
  return body === "" ? "" : `${body}\n`;
}

function locatorIds(record: ClaimRecord): readonly string[] {
  const locator = record.locator;
  if (locator === undefined) return [];
  if (!isRecord(locator) || locator.schema !== "locator-v1") {
    throw new PaperflowError("INVALID_CLAIM", `${record.id} current locator requires locator-v1`);
  }
  const direct = Array.isArray(locator.direct) ? locator.direct : [];
  const derived = Array.isArray(locator.derived) ? locator.derived : [];
  const ids: string[] = [];
  for (const item of [...direct, ...derived]) {
    if (!isRecord(item) || typeof item.id !== "string" || item.id.trim() === "") {
      throw new PaperflowError("INVALID_CLAIM", `${record.id} locator entries require stable ids`);
    }
    ids.push(item.id);
  }
  if (new Set(ids).size !== ids.length) throw new PaperflowError("INVALID_CLAIM", `${record.id} contains duplicate locator ids`);
  return ids;
}

/** Enforce the ledger/domain/locator identities needed by G3 and G6. */
export function validateClaimIdentities(claims: readonly ClaimRecord[]): ClaimRecord[] {
  const ledgerIds = new Set<string>();
  const domainIds = new Set<string>();
  for (const record of claims) {
    if (!/^[A-Za-z][A-Za-z0-9._-]*$/u.test(record.id) || ledgerIds.has(record.id)) {
      throw new PaperflowError("INVALID_CLAIM", `claims ledger contains an invalid or duplicate id: ${record.id}`);
    }
    ledgerIds.add(record.id);
    if (record.claim_id !== undefined) {
      if (typeof record.claim_id !== "string" || record.claim_id.trim() === "" || domainIds.has(record.claim_id)) {
        throw new PaperflowError("INVALID_CLAIM", `claims ledger contains an invalid or duplicate claim_id: ${String(record.claim_id)}`);
      }
      domainIds.add(record.claim_id);
    }
    locatorIds(record);
  }
  return [...claims];
}

/** Semantic freshness excludes notes/timestamps/status and runtime audit provenance. */
export function claimSemanticFingerprint(record: ClaimRecord): string {
  const semantic = Object.fromEntries(Object.entries(record).filter(([key]) =>
    !["status", "notes", "created_at", "updated_at", "verification"].includes(key) &&
    !key.startsWith("_paperflow_")));
  return fingerprint(semantic);
}

export async function claimsLedgerFingerprint(root: string): Promise<string> {
  const file = await ledgerPath(root);
  try { return sha256(await readFile(file)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return sha256("");
    throw error;
  }
}

function nextClaimId(claims: readonly ClaimRecord[]): string {
  let max = 0;
  for (const claim of claims) {
    const match = /^CLM-(\d+)$/.exec(claim.id);
    if (match?.[1]) {
      max = Math.max(max, Number.parseInt(match[1], 10));
    }
  }
  return `CLM-${String(max + 1).padStart(4, "0")}`;
}

export interface AddClaimInput {
  readonly claim: string;
  readonly sources?: readonly string[];
  readonly artifacts?: readonly string[];
  readonly note?: string;
  readonly status?: ClaimStatus;
  /** Extension fields (verdict, confidence, integrity, ...) stored verbatim on the record. */
  readonly meta?: Readonly<Record<string, unknown>>;
  readonly now?: Date;
}

/** Drop meta keys that would collide with ledger-owned fields. */
function sanitizeMeta(meta: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta ?? {})) {
    if (LEDGER_FIELDS.has(key)) {
      throw new PaperflowError("INVALID_CLAIM", `meta key '${key}' is reserved by the ledger`);
    }
    out[key] = value;
  }
  return out;
}

function buildClaim(claims: readonly ClaimRecord[], input: AddClaimInput): ClaimRecord {
  const text = input.claim.trim();
  if (text === "") {
    throw new PaperflowError("INVALID_CLAIM", "claim text cannot be empty");
  }
  const stamp = nowIso(input.now);
  return {
    ...sanitizeMeta(input.meta),
    id: nextClaimId(claims),
    claim: text,
    status: input.status ?? "unverified",
    sources: normalizeRefs(input.sources),
    artifacts: normalizeRefs(input.artifacts),
    notes: input.note ? [input.note] : [],
    created_at: stamp,
    updated_at: stamp,
  };
}

export async function addClaim(root: string, input: AddClaimInput): Promise<ClaimRecord> {
  return withClaimsMutation(root, (claims) => {
    const record = buildClaim(claims, input);
    claims.push(record);
    return { result: record, write: true };
  });
}

export interface UpdateClaimInput {
  readonly claim?: string;
  readonly note?: string;
  /** Extension fields (verdict, confidence, integrity, ...) merged onto the record. */
  readonly meta?: Readonly<Record<string, unknown>>;
  readonly now?: Date;
}

/** Update a claim's statement, note, or extension fields without replacing ledger-owned fields. */
export async function updateClaim(
  root: string,
  id: string,
  input: UpdateClaimInput,
): Promise<ClaimRecord> {
  const meta = sanitizeMeta(input.meta);
  if (input.claim === undefined && input.note === undefined && Object.keys(meta).length === 0) {
    throw new PaperflowError(
      "INVALID_CLAIM",
      "claim update requires --text, --note, or at least one --meta key=value",
    );
  }

  return withClaimsMutation(root, (claims) => {
    const index = claims.findIndex((claim) => claim.id.toLowerCase() === id.trim().toLowerCase());
    if (index === -1) throw new PaperflowError("NOT_FOUND", `claim not found: ${id}`);
    const current = claims[index] as ClaimRecord;
    const text = input.claim === undefined ? current.claim : input.claim.trim();
    if (text === "") throw new PaperflowError("INVALID_CLAIM", "claim text cannot be empty");
    const duplicate = claims.find((claim, claimIndex) => claimIndex !== index && claim.claim.trim().toLowerCase() === text.toLowerCase());
    if (duplicate) throw new PaperflowError("INVALID_CLAIM", `claim text duplicates ${duplicate.id}; update that record or choose a distinct statement`);
    const semanticChange = text !== current.claim || Object.entries(meta).some(([key, value]) => JSON.stringify(current[key]) !== JSON.stringify(value));
    const updated: ClaimRecord = { ...current, ...meta, claim: text, status: semanticChange && current.status === "verified" ? "unverified" : current.status, ...(semanticChange ? { verification: undefined } : {}), notes: input.note ? [...current.notes, input.note] : current.notes, updated_at: nowIso(input.now) };
    claims[index] = updated;
    return { result: updated, write: true };
  });
}

export interface ImportClaimsResult {
  readonly added: readonly ClaimRecord[];
  readonly skipped: readonly { line: number; claim: string; duplicateOf: string }[];
}

/**
 * Bulk-import claims from JSONL text (one claim object per line). Each object
 * needs `claim`; `sources`, `artifacts`, and `notes` map to ledger fields while
 * every imported row starts unverified. Incoming verification state and
 * provenance remain imported metadata, never current authority. Ids are always
 * assigned by the ledger; incoming ids land in `imported_id`. Lines whose claim
 * text matches an existing claim (case-insensitive) are skipped.
 */
export async function importClaims(root: string, jsonl: string): Promise<ImportClaimsResult> {
  return withClaimsMutation(root, (claims) => {
  const seen = new Set(claims.map((claim) => claim.claim.trim().toLowerCase()));
  const added: ClaimRecord[] = [];
  const skipped: { line: number; claim: string; duplicateOf: string }[] = [];

  for (const [index, line] of jsonl.split("\n").entries()) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      throw new PaperflowError("INVALID_CLAIM", `import line ${index + 1} is not JSON`);
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new PaperflowError("INVALID_CLAIM", `import line ${index + 1} is not an object`);
    }
    const entry = value as Record<string, unknown>;
    const text = typeof entry.claim === "string" ? entry.claim.trim() : "";
    if (text === "") {
      throw new PaperflowError("INVALID_CLAIM", `import line ${index + 1} is missing 'claim'`);
    }
    const existing = [...claims, ...added].find(
      (claim) => claim.claim.trim().toLowerCase() === text.toLowerCase(),
    );
    if (seen.has(text.toLowerCase())) {
      skipped.push({ line: index + 1, claim: text, duplicateOf: existing?.id ?? "?" });
      continue;
    }

    // Ledger-owned fields are re-derived; everything else rides along as meta.
    const {
      claim: _claim,
      status,
      sources,
      artifacts,
      notes,
      id,
      created_at,
      updated_at,
      verification,
      locator,
      ...rest
    } = entry;
    void _claim;
    void created_at;
    void updated_at;
    const meta: Record<string, unknown> = { ...rest };
    if (typeof id === "string" && id.trim() !== "") {
      meta.imported_id = id.trim();
    }
    if ("status" in entry) meta.imported_status = status;
    if ("verification" in entry) meta.imported_verification = verification;
    if ("locator" in entry) {
      if (isRecord(locator) && locator.schema === "locator-v1") meta.locator = locator;
      else meta.imported_locator = locator;
    }
    const record = buildClaim([...claims, ...added], {
      claim: text,
      ...(Array.isArray(sources) ? { sources: sources.map(String) } : {}),
      ...(Array.isArray(artifacts) ? { artifacts: artifacts.map(String) } : {}),
      ...(Array.isArray(notes) && notes.length > 0 ? { note: notes.map(String).join("; ") } : {}),
      meta,
    });
    validateClaimIdentities([...claims, ...added, record]);
    added.push(record);
    seen.add(text.toLowerCase());
  }

    if (added.length > 0) claims.push(...added);
    return { result: { added, skipped }, write: added.length > 0 };
  });
}

export interface LinkClaimInput {
  readonly sources?: readonly string[];
  readonly artifacts?: readonly string[];
  readonly now?: Date;
}

export async function linkClaim(
  root: string,
  id: string,
  input: LinkClaimInput,
): Promise<ClaimRecord> {
  return mutateClaim(root, id, (claim) => {
    const sources = [...new Set([...claim.sources, ...normalizeRefs(input.sources)])];
    const artifacts = [...new Set([...claim.artifacts, ...normalizeRefs(input.artifacts)])];
    const evidenceChanged =
      sources.length !== claim.sources.length || artifacts.length !== claim.artifacts.length;
    return {
      ...claim,
      status: evidenceChanged && claim.status === "verified" ? "unverified" : claim.status,
      ...(evidenceChanged ? { verification: undefined } : {}),
      sources,
      artifacts,
      updated_at: nowIso(input.now),
    };
  });
}

export interface VerifyClaimInput {
  readonly status?: ClaimStatus;
  readonly note?: string;
  readonly now?: Date;
}

export async function verifyClaim(
  root: string,
  id: string,
  input: VerifyClaimInput = {},
): Promise<ClaimRecord> {
  const status = input.status ?? "verified";
  return mutateClaim(root, id, (claim) => {
    if (status === "verified" && claim.sources.length === 0 && claim.artifacts.length === 0) {
      throw new PaperflowError(
        "INVALID_CLAIM",
        `cannot verify ${claim.id}: link at least one source or artifact first`,
      );
    }
    return {
      ...claim,
      status,
      verification: undefined,
      notes: input.note ? [...claim.notes, input.note] : claim.notes,
      updated_at: nowIso(input.now),
    };
  });
}

export async function traceClaims(root: string, reference: string): Promise<ClaimRecord[]> {
  const needle = toPosixPath(reference.trim()).toLowerCase();
  const claims = await loadClaims(root);
  return claims.filter(
    (claim) =>
      claim.id.toLowerCase() === needle ||
      claim.sources.some((source) => toPosixPath(source).toLowerCase().includes(needle)) ||
      claim.artifacts.some((artifact) => toPosixPath(artifact).toLowerCase().includes(needle)),
  );
}

async function mutateClaim(
  root: string,
  id: string,
  mutate: (claim: ClaimRecord) => ClaimRecord,
): Promise<ClaimRecord> {
  return withClaimsMutation(root, (claims) => {
    const index = claims.findIndex((claim) => claim.id.toLowerCase() === id.trim().toLowerCase());
    if (index === -1) throw new PaperflowError("NOT_FOUND", `claim not found: ${id}`);
    const updated = mutate(claims[index] as ClaimRecord);
    claims[index] = updated;
    return { result: updated, write: true };
  });
}

function normalizeRefs(refs: readonly string[] | undefined): string[] {
  return [...new Set((refs ?? []).map((ref) => toPosixPath(ref.trim())).filter((ref) => ref !== ""))];
}

export interface ClaimVerificationOutcome {
  readonly ledger_id: string;
  readonly claim_id: string;
  readonly outcome: string;
  readonly claim_fingerprint: string;
  readonly evidence_fingerprint: string;
}

export interface ClaimWritebackAuthorization {
  readonly schema: "paperflow.claim-writeback-authorization/v1";
  readonly gate_id: "G6";
  readonly result: "pass" | "fail";
  readonly bundle_current: true;
  readonly audit_id: string;
  readonly validator: ClaimVerificationProvenance["validator"];
  readonly report: ClaimVerificationProvenance["report"];
}

export interface ApplyClaimVerificationBatchInput {
  readonly expected_ledger_sha256: string;
  readonly authorization: ClaimWritebackAuthorization;
  readonly outcomes: readonly ClaimVerificationOutcome[];
  readonly now?: Date;
}

export interface ApplyClaimVerificationBatchResult {
  readonly idempotent: boolean;
  readonly before_sha256: string;
  readonly after_sha256: string;
  readonly claims: readonly ClaimRecord[];
}

function validateAuthorization(value: ClaimWritebackAuthorization): void {
  if (
    value.schema !== "paperflow.claim-writeback-authorization/v1" || value.gate_id !== "G6" ||
    (value.result !== "pass" && value.result !== "fail") || value.bundle_current !== true ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value.audit_id) ||
    !/^[a-z][a-z0-9.-]+(?:\/[a-z0-9.-]+)*?\/v[1-9][0-9]*$/u.test(value.validator.id) ||
    !/^(?:sha256:)?[0-9a-f]{64}$/u.test(value.validator.fingerprint) ||
    !isPortableRelativePath(value.report.path) || !/^(?:sha256:)?[0-9a-f]{64}$/u.test(value.report.sha256)
  ) throw new PaperflowError("CLAIM_WRITEBACK_UNAUTHORIZED", "G6 claim writeback authorization is invalid or stale");
}

function provenanceMatches(record: ClaimRecord, input: ApplyClaimVerificationBatchInput, outcome: ClaimVerificationOutcome): boolean {
  const value = record.verification;
  return isRecord(value) && value.schema === "paperflow.claim-verification/v1" &&
    value.audit_id === input.authorization.audit_id && value.outcome === outcome.outcome &&
    value.claim_fingerprint === outcome.claim_fingerprint && value.evidence_fingerprint === outcome.evidence_fingerprint &&
    stableJson(value.validator) === stableJson(input.authorization.validator) && stableJson(value.report) === stableJson(input.authorization.report);
}

async function withClaimsLock<T>(root: string, operation: () => Promise<T>): Promise<T> {
  const lock = `${await ledgerPath(root)}.lock`;
  await mkdir(path.dirname(lock), { recursive: true });
  let handle;
  try {
    handle = await open(lock, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new PaperflowError("CLAIM_WRITEBACK_LOCKED", "Claims ledger is locked by another writer");
    throw error;
  }
  try { return await operation(); } finally {
    await handle.close().catch(() => undefined);
    await rm(lock, { force: true }).catch(() => undefined);
  }
}

async function withClaimsMutation<T>(
  root: string,
  operation: (claims: ClaimRecord[]) => { readonly result: T; readonly write: boolean } | Promise<{ readonly result: T; readonly write: boolean }>,
): Promise<T> {
  return withClaimsLock(root, async () => {
    const expected = await claimsLedgerFingerprint(root);
    const claims = validateClaimIdentities(await loadClaims(root));
    const mutation = await operation(claims);
    if (mutation.write) {
      // Validate the post-mutation ledger too. Current-schema locator and
      // domain identities must fail before bytes are published, not on the
      // next read after an add/update introduced an invalid extension value.
      validateClaimIdentities(claims);
      await saveClaims(root, claims, expected);
    }
    return mutation.result;
  });
}

/** Locked all-or-nothing CAS used only after a trusted, fresh G6 validator result. */
export async function applyClaimVerificationBatch(
  root: string,
  input: ApplyClaimVerificationBatchInput,
): Promise<ApplyClaimVerificationBatchResult> {
  validateAuthorization(input.authorization);
  if (input.outcomes.length === 0) throw new PaperflowError("CLAIM_WRITEBACK_INVALID", "G6 writeback requires at least one audited claim");
  return withClaimsLock(root, async () => {
    const claims = validateClaimIdentities(await loadClaims(root));
    const currentBytes = serializeClaims(claims);
    const currentHash = sha256(currentBytes);
    const byLedger = new Map(claims.map((record) => [record.id, record]));
    const seen = new Set<string>();
    for (const outcome of input.outcomes) {
      if (
        !/^[A-Za-z][A-Za-z0-9._-]*$/u.test(outcome.ledger_id) || outcome.claim_id.trim() === "" ||
        outcome.outcome.trim() === "" || !/^(?:sha256:)?[0-9a-f]{64}$/u.test(outcome.claim_fingerprint) ||
        !/^(?:sha256:)?[0-9a-f]{64}$/u.test(outcome.evidence_fingerprint)
      ) throw new PaperflowError("CLAIM_WRITEBACK_INVALID", "Claim writeback outcome has malformed identities or fingerprints");
      if (seen.has(outcome.ledger_id)) throw new PaperflowError("CLAIM_WRITEBACK_INVALID", `Duplicate writeback target: ${outcome.ledger_id}`);
      seen.add(outcome.ledger_id);
      const record = byLedger.get(outcome.ledger_id);
      if (!record || record.claim_id !== outcome.claim_id) throw new PaperflowError("CLAIM_WRITEBACK_INVALID", `Writeback target identity mismatch: ${outcome.ledger_id}`);
      if (claimSemanticFingerprint(record) !== outcome.claim_fingerprint) throw new PaperflowError("CLAIM_WRITEBACK_CONFLICT", `Claim changed since audit: ${outcome.ledger_id}`);
    }
    const alreadyApplied = input.outcomes.every((outcome) => {
      const record = byLedger.get(outcome.ledger_id) as ClaimRecord;
      const accepted = outcome.outcome === "exact_match" || outcome.outcome === "rounding_ok";
      return record.status === (accepted ? "verified" : "unverified") && provenanceMatches(record, input, outcome);
    });
    if (alreadyApplied) return { idempotent: true, before_sha256: currentHash, after_sha256: currentHash, claims };
    if (currentHash !== input.expected_ledger_sha256.replace(/^sha256:/u, "")) {
      throw new PaperflowError("CLAIM_WRITEBACK_CONFLICT", "Claims ledger bytes changed since validator input", {
        expected: input.expected_ledger_sha256,
        observed: currentHash,
      });
    }
    const stamp = nowIso(input.now);
    const updated = claims.map((record) => {
      const outcome = input.outcomes.find((candidate) => candidate.ledger_id === record.id);
      if (!outcome) return record;
      const accepted = outcome.outcome === "exact_match" || outcome.outcome === "rounding_ok";
      const verification: ClaimVerificationProvenance = {
        schema: "paperflow.claim-verification/v1",
        audit_id: input.authorization.audit_id,
        validator: { ...input.authorization.validator },
        report: { ...input.authorization.report },
        outcome: outcome.outcome,
        claim_fingerprint: outcome.claim_fingerprint,
        evidence_fingerprint: outcome.evidence_fingerprint,
      };
      return { ...record, status: accepted ? "verified" as const : "unverified" as const, verification, updated_at: stamp };
    });
    const content = serializeClaims(updated);
    await atomicReplaceFile(await ledgerPath(root), content, { temporaryPrefix: ".claims-g6" });
    return { idempotent: false, before_sha256: currentHash, after_sha256: sha256(content), claims: updated };
  });
}
