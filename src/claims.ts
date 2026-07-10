import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { PaperflowError } from "./errors.js";
import { nowIso, toPosixPath } from "./util.js";
import { resolveRole } from "./workspace.js";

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
]);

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
  return claims;
}

async function saveClaims(root: string, claims: readonly ClaimRecord[]): Promise<string> {
  const file = await ledgerPath(root);
  await mkdir(path.dirname(file), { recursive: true });
  const body = claims.map((claim) => JSON.stringify(claim)).join("\n");
  await writeFile(file, body === "" ? "" : `${body}\n`, "utf8");
  return file;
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
  const claims = await loadClaims(root);
  const record = buildClaim(claims, input);
  claims.push(record);
  await saveClaims(root, claims);
  return record;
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

  const claims = await loadClaims(root);
  const index = claims.findIndex((claim) => claim.id.toLowerCase() === id.trim().toLowerCase());
  if (index === -1) {
    throw new PaperflowError("NOT_FOUND", `claim not found: ${id}`);
  }
  const current = claims[index] as ClaimRecord;
  const text = input.claim === undefined ? current.claim : input.claim.trim();
  if (text === "") {
    throw new PaperflowError("INVALID_CLAIM", "claim text cannot be empty");
  }
  const duplicate = claims.find(
    (claim, claimIndex) =>
      claimIndex !== index && claim.claim.trim().toLowerCase() === text.toLowerCase(),
  );
  if (duplicate) {
    throw new PaperflowError(
      "INVALID_CLAIM",
      `claim text duplicates ${duplicate.id}; update that record or choose a distinct statement`,
    );
  }

  const semanticChange =
    text !== current.claim ||
    Object.entries(meta).some(([key, value]) => JSON.stringify(current[key]) !== JSON.stringify(value));

  const updated: ClaimRecord = {
    ...current,
    ...meta,
    claim: text,
    status: semanticChange && current.status === "verified" ? "unverified" : current.status,
    notes: input.note ? [...current.notes, input.note] : current.notes,
    updated_at: nowIso(input.now),
  };
  claims[index] = updated;
  await saveClaims(root, claims);
  return updated;
}

export interface ImportClaimsResult {
  readonly added: readonly ClaimRecord[];
  readonly skipped: readonly { line: number; claim: string; duplicateOf: string }[];
}

/**
 * Bulk-import claims from JSONL text (one claim object per line). Each object
 * needs `claim`; `status`, `sources`, `artifacts`, `notes` map to ledger fields
 * and every other key is kept as an extension field. Ids are always assigned
 * by the ledger; incoming ids land in `imported_id`. Lines whose claim text
 * matches an existing claim (case-insensitive) are skipped.
 */
export async function importClaims(root: string, jsonl: string): Promise<ImportClaimsResult> {
  const claims = await loadClaims(root);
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
    const { claim: _claim, status, sources, artifacts, notes, id, created_at, updated_at, ...rest } =
      entry;
    void _claim;
    void created_at;
    void updated_at;
    const meta: Record<string, unknown> = { ...rest };
    if (typeof id === "string" && id.trim() !== "") {
      meta.imported_id = id.trim();
    }
    const record = buildClaim([...claims, ...added], {
      claim: text,
      ...(status !== undefined ? { status: parseClaimStatus(String(status)) } : {}),
      ...(Array.isArray(sources) ? { sources: sources.map(String) } : {}),
      ...(Array.isArray(artifacts) ? { artifacts: artifacts.map(String) } : {}),
      ...(Array.isArray(notes) && notes.length > 0 ? { note: notes.map(String).join("; ") } : {}),
      meta,
    });
    added.push(record);
    seen.add(text.toLowerCase());
  }

  if (added.length > 0) {
    await saveClaims(root, [...claims, ...added]);
  }
  return { added, skipped };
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
  const claims = await loadClaims(root);
  const index = claims.findIndex((claim) => claim.id.toLowerCase() === id.trim().toLowerCase());
  if (index === -1) {
    throw new PaperflowError("NOT_FOUND", `claim not found: ${id}`);
  }
  const updated = mutate(claims[index] as ClaimRecord);
  claims[index] = updated;
  await saveClaims(root, claims);
  return updated;
}

function normalizeRefs(refs: readonly string[] | undefined): string[] {
  return [...new Set((refs ?? []).map((ref) => toPosixPath(ref.trim())).filter((ref) => ref !== ""))];
}
