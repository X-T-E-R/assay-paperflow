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
}

const CLAIM_STATUSES: readonly ClaimStatus[] = ["unverified", "verified", "rejected"];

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
  readonly now?: Date;
}

export async function addClaim(root: string, input: AddClaimInput): Promise<ClaimRecord> {
  const text = input.claim.trim();
  if (text === "") {
    throw new PaperflowError("INVALID_CLAIM", "claim text cannot be empty");
  }
  const claims = await loadClaims(root);
  const stamp = nowIso(input.now);
  const record: ClaimRecord = {
    id: nextClaimId(claims),
    claim: text,
    status: input.status ?? "unverified",
    sources: normalizeRefs(input.sources),
    artifacts: normalizeRefs(input.artifacts),
    notes: input.note ? [input.note] : [],
    created_at: stamp,
    updated_at: stamp,
  };
  claims.push(record);
  await saveClaims(root, claims);
  return record;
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
  return mutateClaim(root, id, (claim) => ({
    ...claim,
    sources: [...new Set([...claim.sources, ...normalizeRefs(input.sources)])],
    artifacts: [...new Set([...claim.artifacts, ...normalizeRefs(input.artifacts)])],
    updated_at: nowIso(input.now),
  }));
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
