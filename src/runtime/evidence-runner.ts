import { link, mkdir, open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";

import { applyClaimVerificationBatch, claimSemanticFingerprint, loadClaims, type ClaimRecord, type ClaimVerificationOutcome, type ClaimWritebackAuthorization } from "../claims.js";
import { PaperflowError } from "../errors.js";
import { relativePosix, sha256 } from "../util.js";
import { resolveRole } from "../workspace.js";
import { buildArtifactBundle, compareArtifactBundles, selectGateContract, type ArtifactBundle, type BuildArtifactBundleInput, type UpstreamReceiptInput } from "./evidence.js";
import { fingerprint, isPortableRelativePath, isRecord, pathInside, stableJson } from "./internal.js";
import { assertGateReceiptCurrent, ingestValidatorResult, loadGateReceipts, verifyUpstreamDependencies, type GateReceiptV1, type ReceiptInputSpec } from "./receipts.js";
import type { ExactWorkflowPackView, StageId } from "./types.js";
import { invokeValidatorJsonProcess, type ValidatorIdentity, type ValidatorInvocationEnvelope, type ValidatorProcessSpec, type ValidatorProviderIdentity } from "./validator.js";

export interface EvidenceAttempt {
  readonly id: string;
  readonly stage_id: StageId;
  readonly round: number;
  readonly attempt: number;
}

interface GateCommonInput {
  readonly root: string;
  readonly pack: ExactWorkflowPackView;
  readonly run: EvidenceAttempt;
  readonly predicates: Readonly<Record<string, boolean>>;
  readonly stageOutputs?: Readonly<Partial<Record<StageId, readonly string[]>>>;
  readonly upstreamReceipts?: readonly UpstreamReceiptInput[];
  readonly python: string;
  readonly provider: ValidatorProviderIdentity;
  readonly policy: ValidatorInvocationEnvelope["policy"];
  readonly now?: Date;
}

export interface G3Input extends GateCommonInput {
  readonly validatorPath: string;
  readonly packRoot: string;
  readonly locatorValidatorPath: string;
  readonly trackerPath: string;
}

type G3StageEntryClaims = readonly { readonly claim_id: string; readonly semantic_fingerprint: string }[];

export interface G6SemanticInput {
  readonly statements: readonly Readonly<Record<string, unknown>>[];
  readonly track_a: Readonly<Record<string, unknown>>;
  readonly track_c: Readonly<Record<string, unknown>>;
  readonly track_b_bindings: readonly Readonly<Record<string, unknown>>[];
  readonly venue_policy: Readonly<Record<string, unknown>>;
}

export interface G6Input extends GateCommonInput {
  readonly validatorPath: string;
  readonly packRoot: string;
  readonly locatorSchemaPath: string;
  readonly semantic: G6SemanticInput;
}

function validatorIdentity(id: string, fileBytes: Buffer): ValidatorIdentity {
  return { id, version: "1.0.0", fingerprint: `sha256:${sha256(fileBytes)}` };
}

function invocation(input: GateCommonInput, gateId: string, validator: ValidatorIdentity, bundle: ArtifactBundle): ValidatorInvocationEnvelope {
  return { schema: "paperflow.validator-invocation/v1", validator, provider: input.provider, run: input.run, gate_id: gateId, policy: input.policy, bundle };
}

function inputSpec(input: GateCommonInput, reports: readonly string[] = []): ReceiptInputSpec {
  return { predicates: { ...input.predicates }, stage_outputs: { ...(input.stageOutputs ?? {}) }, report_declared_paths: [...reports], upstream_receipts: [...(input.upstreamReceipts ?? [])] };
}

async function roleRelative(root: string, role: string): Promise<string> {
  const workspace = await realpath(root);
  const target = await realpath(await resolveRole(root, role));
  if (!pathInside(workspace, target)) throw new PaperflowError("ARTIFACT_UNSAFE", `Role ${role} escapes workspace`);
  return relativePosix(target, workspace);
}

async function roleMembers(root: string, role: string, bundle: ArtifactBundle): Promise<string[]> {
  const relative = await roleRelative(root, role);
  const info = await stat(path.resolve(root, ...relative.split("/")));
  const paths = info.isFile() ? [relative] : bundle.members.map((member) => member.path).filter((member) => member.startsWith(`${relative}/`));
  return [...new Set(paths)].sort();
}

function only(values: readonly string[], label: string): string {
  if (values.length !== 1) throw new PaperflowError("ARTIFACT_ROLE_INVALID", `${label} must resolve to exactly one file`, { paths: values });
  return values[0]!;
}

function processSpec(python: string, argv: readonly string[]): ValidatorProcessSpec {
  return { command: python, argv, timeoutMs: 120_000, maxOutputBytes: 16 * 1024 * 1024 };
}

function assertCurrent(before: ArtifactBundle, after: ArtifactBundle): void {
  const comparison = compareArtifactBundles(before, after);
  if (before.digest !== after.digest || !comparison.current) throw new PaperflowError("EVIDENCE_STALE", "Gate inputs changed during validation", { reasons: comparison.reasons });
}

function domainClaimIds(claims: readonly ClaimRecord[], baseline?: G3StageEntryClaims): string[] {
  if (!baseline) return claims.map((claim) => String(claim.claim_id)).sort();
  const prior = new Map(baseline.map((entry) => [entry.claim_id, entry.semantic_fingerprint]));
  // The claims loader has already validated domain ids.  Persisted semantic
  // fingerprints are compared by the caller-created stage-entry checkpoint.
  return claims.filter((claim) => prior.get(String(claim.claim_id)) !== claimSemanticFingerprint(claim)).map((claim) => String(claim.claim_id)).sort();
}

function claimSemantics(claims: readonly ClaimRecord[]): { readonly digest: string; readonly claims: readonly { readonly ledger_id: string; readonly claim_id: string; readonly semantic_fingerprint: string }[] } {
  const entries = claims.map((claim) => ({ ledger_id: claim.id, claim_id: String(claim.claim_id), semantic_fingerprint: claimSemanticFingerprint(claim) })).sort((a, b) => a.ledger_id.localeCompare(b.ledger_id));
  return { digest: fingerprint(entries), claims: entries };
}

async function g3CheckpointPath(root: string, runId: string, round: number): Promise<string> {
  const runtime = await roleRelative(root, "runtime");
  return path.posix.join(runtime, "runs", runId.replace(/[^A-Za-z0-9._-]/gu, "-"), "evidence-checkpoints", `S3--r${round}.json`);
}

/** Runtime-owned semantic checkpoint used only to derive changed domain claims. */
export async function captureG3StageEntryCheckpoint(root: string, runId: string, round: number): Promise<void> {
  const claims = await loadClaims(root);
  const document = { schema: "paperflow.g3-stage-entry/v1", run_id: runId, stage_id: "S3", round, claims: claims.map((claim) => ({ claim_id: String(claim.claim_id), semantic_fingerprint: claimSemanticFingerprint(claim) })).sort((a, b) => a.claim_id.localeCompare(b.claim_id)) };
  await publishImmutableFile(root, await g3CheckpointPath(root, runId, round), Buffer.from(stableJson(document, true), "utf8"));
}

async function loadG3StageEntryCheckpoint(root: string, runId: string, round: number): Promise<G3StageEntryClaims | undefined> {
  try {
    const relative = await g3CheckpointPath(root, runId, round);
    const value = JSON.parse(await readFile(path.resolve(root, ...relative.split("/")), "utf8")) as unknown;
    if (!isRecord(value) || value.schema !== "paperflow.g3-stage-entry/v1" || value.run_id !== runId || value.stage_id !== "S3" || value.round !== round || !Array.isArray(value.claims)) throw new PaperflowError("VALIDATOR_INVOCATION_INVALID", "G3 stage-entry checkpoint is malformed");
    const claims = value.claims.map((entry) => {
      if (!isRecord(entry) || typeof entry.claim_id !== "string" || typeof entry.semantic_fingerprint !== "string") throw new PaperflowError("VALIDATOR_INVOCATION_INVALID", "G3 stage-entry claim checkpoint is malformed");
      return { claim_id: entry.claim_id, semantic_fingerprint: entry.semantic_fingerprint };
    });
    return claims;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function runG3EvidenceGate(input: G3Input): Promise<{ readonly receipt: GateReceiptV1; readonly ref: { readonly path: string; readonly sha256: string } }> {
  const build: BuildArtifactBundleInput = { root: input.root, pack: input.pack, gateId: "G3", predicates: input.predicates, ...(input.stageOutputs ? { stageOutputs: input.stageOutputs } : {}), ...(input.upstreamReceipts ? { upstreamReceipts: input.upstreamReceipts } : {}) };
  const before = await buildArtifactBundle(build);
  const gate = selectGateContract(input.pack, "G3", input.predicates);
  await verifyUpstreamDependencies(input.root, input.pack, gate, input.upstreamReceipts ?? []);
  const validator = validatorIdentity("ai4s.gate.g3/v1", await readFile(input.validatorPath));
  const claims = await loadClaims(input.root);
  const evidence = await roleMembers(input.root, "evidence", before);
  const request = {
    schema: "ai4s.gate-input/v1",
    invocation: invocation(input, "G3", validator, before),
    roles: {
      experiment_plan: only(await roleMembers(input.root, "experiment_plan", before), "experiment_plan role"),
      plan_snapshot: only(await roleMembers(input.root, "plan_snapshot", before), "plan_snapshot role"),
      plan_amendments: only(await roleMembers(input.root, "plan_amendments", before), "plan_amendments role"),
      evidence,
      claims_ledger: only(await roleMembers(input.root, "claims_ledger", before), "claims_ledger role"),
    },
    tracker_path: input.trackerPath,
    predicates: { "project.has-own-results": input.predicates["project.has-own-results"] ?? false },
    changed_claim_ids: domainClaimIds(claims, await loadG3StageEntryCheckpoint(input.root, input.run.id, input.run.round)),
  };
  const result = await invokeValidatorJsonProcess(processSpec(input.python, [input.validatorPath, "--pack-root", input.packRoot, "--bundle-root", input.root, "--locator-validator", input.locatorValidatorPath]), request, [0, 2]);
  assertCurrent(before, await buildArtifactBundle(build));
  return ingestValidatorResult({ root: input.root, pack: input.pack, run: input.run, gate, policy: input.policy, inputSpec: inputSpec(input), bundle: before, expectedValidator: validator, expectedProvider: input.provider, result, ...(input.now ? { now: input.now } : {}) });
}

function exactRecord(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  if (!isRecord(value) || Object.keys(value).sort().join(",") !== [...keys].sort().join(",")) {
    throw new PaperflowError("PROVIDER_OUTPUT_INVALID", `${label} violates its closed envelope`);
  }
  return value;
}

function hashValue(value: unknown): string {
  if (typeof value !== "string" || !/^(?:sha256:)?[0-9a-f]{64}$/u.test(value)) throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 candidate contains a malformed hash");
  return value.replace(/^sha256:/u, "");
}

interface CandidateValidationInput {
  readonly candidatePath: string;
  readonly claimsLedgerPath: string;
  readonly expectedValidator: ValidatorIdentity;
  readonly expectedProvider: ValidatorProviderIdentity;
  readonly expectedPredicates: Readonly<Record<string, boolean>>;
  readonly claimSemanticDigest: string;
  readonly preBundle?: ArtifactBundle;
}

/** Validate the generic trusted-candidate envelope before any claims mutation. */
function candidateRecord(value: unknown, expected: CandidateValidationInput): Record<string, unknown> {
  const candidate = exactRecord(value, ["schema", "audit_id", "validator", "provider", "predicates", "pre_writeback", "report", "claim_outcomes", "statement_results", "track_results"], "G6 candidate");
  if (candidate.schema !== "integrity-audit.g6-candidate/v1" || typeof candidate.audit_id !== "string" || !/^audit:[0-9a-f]{64}$/u.test(candidate.audit_id)) throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 candidate identity is malformed");
  if (stableJson(candidate.validator) !== stableJson(expected.expectedValidator) || stableJson(candidate.provider) !== stableJson(expected.expectedProvider) || stableJson(candidate.predicates) !== stableJson(expected.expectedPredicates)) {
    throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 candidate does not bind the trusted validator/provider/predicates");
  }
  const pre = exactRecord(candidate.pre_writeback, ["bundle_digest", "inputs", "ledger", "ledger_semantic_fingerprint"], "G6 pre-writeback bundle");
  const ledger = exactRecord(pre.ledger, ["path", "sha256"], "G6 pre-writeback ledger");
  if (ledger.path !== expected.claimsLedgerPath) throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 candidate is bound to a foreign claims ledger");
  hashValue(ledger.sha256);
  if (typeof pre.bundle_digest !== "string" || !Array.isArray(pre.inputs) || pre.inputs.length === 0) throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 candidate omitted its exact input closure");
  hashValue(pre.bundle_digest);
  hashValue(pre.ledger_semantic_fingerprint);
  if (pre.ledger_semantic_fingerprint !== expected.claimSemanticDigest) throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 candidate does not echo the runtime-owned claim semantic authority");
  const projectedInputs = pre.inputs.map((entry) => {
    const item = exactRecord(entry, ["identity", "path", "sha256"], "G6 candidate input");
    if (typeof item.identity !== "string" || typeof item.path !== "string" || !isPortableRelativePath(item.path)) throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 candidate input identity/path is malformed");
    return { identity: item.identity, path: item.path, sha256: hashValue(item.sha256) };
  });
  if (new Set(projectedInputs.map((item) => item.identity)).size !== projectedInputs.length || new Set(projectedInputs.map((item) => item.path)).size !== projectedInputs.length) throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 candidate input closure contains duplicates");
  if (expected.preBundle) {
    const expectedInputs = expected.preBundle.members.map((member) => ({ identity: member.identity, path: member.path, sha256: member.sha256 }));
    if (pre.bundle_digest !== expected.preBundle.digest || stableJson(projectedInputs) !== stableJson(expectedInputs)) throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 candidate does not echo the exact supplied input bundle");
    const ledgerMember = expected.preBundle.members.find((member) => member.path === expected.claimsLedgerPath && member.authority === "role" && member.authority_ref === "claims_ledger");
    if (!ledgerMember || hashValue(ledger.sha256) !== ledgerMember.sha256) throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 candidate ledger identity is outside the supplied bundle");
  }
  const report = exactRecord(candidate.report, ["path", "sha256", "document", "write_mode"], "G6 candidate report");
  if (report.path !== expected.candidatePath || (report.write_mode !== "create" && report.write_mode !== "resume") || !isRecord(report.document)) throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 candidate report authority is malformed");
  hashValue(report.sha256);
  const document = report.document;
  const reportInputBundle = { digest: pre.bundle_digest, inputs: pre.inputs, ledger: pre.ledger, ledger_semantic_fingerprint: pre.ledger_semantic_fingerprint };
  if (document.schema !== "integrity-audit.report-candidate/v1" || document.phase !== "candidate" || document.audit_id !== candidate.audit_id || document.input_graph_complete !== true || stableJson(document.validator) !== stableJson(candidate.validator) || stableJson(document.provider) !== stableJson(candidate.provider) || stableJson(document.predicates) !== stableJson(candidate.predicates) || stableJson(document.input_bundle) !== stableJson(reportInputBundle) || stableJson(document.claim_outcomes) !== stableJson(candidate.claim_outcomes)) {
    throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 candidate report differs from its trusted envelope");
  }
  const tracks = exactRecord(document.tracks, ["citations", "own_evidence", "ref_claim_alignment"], "G6 candidate tracks");
  const citations = exactRecord(tracks.citations, ["verdict", "reason_codes", "coverage_ids", "judgments"], "G6 Track A result");
  const ownEvidence = exactRecord(tracks.own_evidence, ["verdict", "statements"], "G6 Track B result");
  const refAlignment = exactRecord(tracks.ref_claim_alignment, ["verdict", "reason_codes", "coverage_ids", "judgments"], "G6 Track C result");
  const venue = exactRecord(document.venue_policy, ["result", "reason_codes", "venue", "source"], "G6 venue result");
  const results = exactRecord(candidate.track_results, ["citations", "own_evidence", "ref_claim_alignment", "venue_policy", "overall"], "G6 aggregate result");
  if (results.citations !== citations.verdict || results.own_evidence !== ownEvidence.verdict || results.ref_claim_alignment !== refAlignment.verdict || results.venue_policy !== venue.result || stableJson(candidate.statement_results) !== stableJson(ownEvidence.statements)) throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 candidate track projection is inconsistent");
  const blocked = results.citations === "BLOCKED" || results.ref_claim_alignment === "BLOCKED" || results.venue_policy === "blocked";
  const pass = ["PASS", "NOT_APPLICABLE"].includes(String(results.citations)) && ["PASS", "NOT_APPLICABLE"].includes(String(results.own_evidence)) && ["PASS", "NOT_APPLICABLE"].includes(String(results.ref_claim_alignment)) && results.venue_policy === "pass";
  const aggregate = blocked ? "BLOCKED" : pass ? "PASS" : "FAIL";
  if (results.overall !== aggregate || document.verdict !== aggregate) throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 candidate worst-wins aggregate is inconsistent");
  const hashes = isRecord(document.audited_input_hashes) ? document.audited_input_hashes : null;
  if (!hashes || stableJson(hashes) !== stableJson(Object.fromEntries(projectedInputs.map((item) => [item.path, `sha256:${item.sha256}`])))) throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 candidate audited hash closure is incomplete");
  if (!Array.isArray(candidate.claim_outcomes) || (expected.expectedPredicates["project.has-own-results"] === true && candidate.claim_outcomes.length === 0)) throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 candidate claim outcomes are incomplete");
  return candidate;
}

function reportRecord(owner: Record<string, unknown>): Record<string, unknown> {
  if (!isRecord(owner.report)) throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 response omitted report authority");
  return owner.report;
}

function reportPath(owner: Record<string, unknown>, field = "path"): string {
  const value = reportRecord(owner)[field];
  if (typeof value !== "string" || !isPortableRelativePath(value)) throw new PaperflowError("PROVIDER_OUTPUT_INVALID", `G6 report ${field} is invalid`);
  return value;
}

async function publishImmutableFile(root: string, relative: string, bytes: Buffer): Promise<void> {
  const workspace = await realpath(root);
  const target = path.resolve(workspace, ...relative.split("/"));
  if (!pathInside(workspace, target)) throw new PaperflowError("ARTIFACT_UNSAFE", "Audit output escapes workspace");
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = path.join(path.dirname(target), `.audit.${process.pid}.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(temporary, "wx", 0o600); await handle.writeFile(bytes); await handle.sync(); await handle.close(); handle = undefined;
    await link(temporary, target); await rm(temporary, { force: true });
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      const existing = await readFile(target);
      if (existing.equals(bytes)) return;
      throw new PaperflowError("G6_REPORT_COLLISION", "Immutable G6 output already exists with different bytes", { path: relative });
    }
    throw error;
  }
}

async function publishFinalPair(root: string, jsonPath: string, jsonBytes: Buffer, markdownPath: string, markdownBytes: Buffer): Promise<void> {
  if (path.posix.dirname(jsonPath) !== path.posix.dirname(markdownPath)) throw new PaperflowError("G6_FINALIZE_CONFLICT", "Final G6 outputs must share an atomic publication directory");
  const workspace = await realpath(root);
  const finalDir = path.resolve(workspace, ...path.posix.dirname(jsonPath).split("/"));
  if (!pathInside(workspace, finalDir)) throw new PaperflowError("ARTIFACT_UNSAFE", "Final G6 output escapes workspace");
  const readExisting = async (relative: string): Promise<Buffer | undefined> => {
    try { return await readFile(path.resolve(workspace, ...relative.split("/"))); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
  const existingJson = await readExisting(jsonPath);
  const existingMarkdown = await readExisting(markdownPath);
  if (existingJson || existingMarkdown) {
    if (existingJson?.equals(jsonBytes) && existingMarkdown?.equals(markdownBytes)) return;
    throw new PaperflowError("G6_REPORT_COLLISION", "Final G6 outputs are partial or contain different bytes");
  }
  await mkdir(path.dirname(finalDir), { recursive: true });
  const staging = `${finalDir}.tmp.${process.pid}.${randomUUID()}`;
  await mkdir(staging, { recursive: false });
  try {
    await Promise.all([
      open(path.join(staging, path.posix.basename(jsonPath)), "wx", 0o600).then(async (handle) => { await handle.writeFile(jsonBytes); await handle.sync(); await handle.close(); }),
      open(path.join(staging, path.posix.basename(markdownPath)), "wx", 0o600).then(async (handle) => { await handle.writeFile(markdownBytes); await handle.sync(); await handle.close(); }),
    ]);
    await rename(staging, finalDir);
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      const racedJson = await readExisting(jsonPath);
      const racedMarkdown = await readExisting(markdownPath);
      if (racedJson?.equals(jsonBytes) && racedMarkdown?.equals(markdownBytes)) return;
      throw new PaperflowError("G6_REPORT_COLLISION", "Concurrent final G6 publication collided with different or partial outputs");
    }
    throw error;
  }
}

export async function runG6EvidenceGate(input: G6Input): Promise<{ readonly receipt: GateReceiptV1; readonly ref: { readonly path: string; readonly sha256: string } }> {
  if (input.provider.degraded) throw new PaperflowError("G6_DEGRADED_FORBIDDEN", "G6 requires a non-degraded strong-model provider");
  const configuredAudit = await roleRelative(input.root, "audit");
  await stat(path.resolve(input.root, ...configuredAudit.split("/")));
  // Attempt history is a no-clobber sibling derived solely from the configured
  // audit role. Keeping it outside the audit input itself prevents recursive
  // self-inclusion when that role resolves to a directory.
  const auditRoot = `${configuredAudit}.attempts`;
  const attemptName = `${input.run.id.replace(/[^A-Za-z0-9._-]/gu, "-")}--S6--r${input.run.round}--a${input.run.attempt}`;
  const candidatePath = path.posix.join(auditRoot, attemptName, "candidate.json");
  const candidateStatePath = path.posix.join(auditRoot, attemptName, "candidate-state.json");
  const finalDirectory = path.posix.join(auditRoot, attemptName, "final");
  const finalJsonPath = path.posix.join(finalDirectory, "report.json");
  const finalMarkdownPath = path.posix.join(finalDirectory, "report.md");
  const build = (reports: readonly string[]): BuildArtifactBundleInput => ({ root: input.root, pack: input.pack, gateId: "G6", predicates: input.predicates, reportDeclaredPaths: reports, ...(input.stageOutputs ? { stageOutputs: input.stageOutputs } : {}), ...(input.upstreamReceipts ? { upstreamReceipts: input.upstreamReceipts } : {}) });
  const gate = selectGateContract(input.pack, "G6", input.predicates);
  await verifyUpstreamDependencies(input.root, input.pack, gate, input.upstreamReceipts ?? []);
  const priorReceipt = (await loadGateReceipts(input.root)).find(({ receipt }) => receipt.run_id === input.run.id && receipt.stage_id === input.run.stage_id && receipt.round === input.run.round && receipt.attempt === input.run.attempt && receipt.gate_id === "G6");
  if (priorReceipt) {
    await assertGateReceiptCurrent(input.root, input.pack, priorReceipt.receipt);
    return priorReceipt;
  }
  const validator = validatorIdentity("integrity.audit/v1", await readFile(input.validatorPath));
  let candidate: Record<string, unknown>;
  let claimsLedgerPath: string;
  const expectedPredicates = { "project.has-own-results": input.predicates["project.has-own-results"] ?? false };
  try {
    const state = JSON.parse(await readFile(path.resolve(input.root, ...candidateStatePath.split("/")), "utf8")) as unknown;
    if (!isRecord(state) || Object.keys(state).sort().join(",") !== "candidate,evidence_policy,schema,semantic" || state.schema !== "paperflow.g6-candidate-state/v1" || stableJson(state.semantic) !== stableJson(input.semantic) || state.evidence_policy !== input.policy.evidence) throw new PaperflowError("G6_REPORT_COLLISION", "Existing G6 attempt does not match the exact semantic/evidence-policy input");
    claimsLedgerPath = await roleRelative(input.root, "claims_ledger");
    candidate = candidateRecord(state.candidate, { candidatePath, claimsLedgerPath, expectedValidator: validator, expectedProvider: input.provider, expectedPredicates, claimSemanticDigest: claimSemantics(await loadClaims(input.root)).digest });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const before = await buildArtifactBundle(build([]));
    const invocationEnvelope = invocation(input, "G6", validator, before);
    claimsLedgerPath = only(await roleMembers(input.root, "claims_ledger", before), "claims_ledger role");
    const runtimeClaimSemantics = claimSemantics(await loadClaims(input.root));
    const candidateRequest = { schema: "integrity-audit.g6-candidate-input/v1", invocation: invocationEnvelope, claims_ledger_path: claimsLedgerPath, candidate_report_path: candidatePath, generated_at: (input.now ?? new Date()).toISOString(), predicates: expectedPredicates, claim_semantics: runtimeClaimSemantics, statements: input.semantic.statements, track_a: input.semantic.track_a, track_c: input.semantic.track_c, track_b_bindings: input.semantic.track_b_bindings, venue_policy: input.semantic.venue_policy };
    candidate = candidateRecord(await invokeValidatorJsonProcess(processSpec(input.python, [input.validatorPath, "candidate", "--bundle-root", input.root, "--locator-schema", input.locatorSchemaPath]), candidateRequest, [0, 2]), { candidatePath, claimsLedgerPath, expectedValidator: validator, expectedProvider: input.provider, expectedPredicates, claimSemanticDigest: runtimeClaimSemantics.digest, preBundle: before });
    assertCurrent(before, await buildArtifactBundle(build([])));
    await publishImmutableFile(input.root, candidateStatePath, Buffer.from(stableJson({ schema: "paperflow.g6-candidate-state/v1", semantic: input.semantic, evidence_policy: input.policy.evidence, candidate }, true), "utf8"));
  }
  const candidateReport = reportRecord(candidate);
  const candidateDocument = candidateReport.document;
  if (!isRecord(candidateDocument) || typeof candidateReport.sha256 !== "string") throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 candidate report document is malformed");
  const candidateBytes = Buffer.from(stableJson(candidateDocument, true), "utf8");
  if (sha256(candidateBytes) !== String(candidateReport.sha256).replace(/^sha256:/u, "")) throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 candidate report bytes do not match validator authority");
  await publishImmutableFile(input.root, candidatePath, candidateBytes);
  const overall = isRecord(candidate.track_results) ? candidate.track_results.overall : undefined;
  if (overall !== "PASS" && overall !== "FAIL") throw new PaperflowError("G6_BLOCKED", "G6 candidate is not authorizable", { overall });
  const authorization: ClaimWritebackAuthorization = { schema: "paperflow.claim-writeback-authorization/v1", gate_id: "G6", result: overall === "PASS" ? "pass" : "fail", bundle_current: true, audit_id: String(candidate.audit_id), validator, report: { path: candidatePath, sha256: String(candidateReport.sha256) } };
  if (!Array.isArray(candidate.claim_outcomes)) throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 candidate omitted claim outcomes");
  if (!isRecord(candidate.pre_writeback) || !isRecord(candidate.pre_writeback.ledger) || typeof candidate.pre_writeback.ledger.sha256 !== "string") throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 candidate omitted pre-writeback ledger identity");
  const writeback = expectedPredicates["project.has-own-results"]
    ? await applyClaimVerificationBatch(input.root, { expected_ledger_sha256: candidate.pre_writeback.ledger.sha256, authorization, outcomes: candidate.claim_outcomes as unknown as readonly ClaimVerificationOutcome[], ...(input.now ? { now: input.now } : {}) })
    : undefined;
  const post = await buildArtifactBundle(build([candidatePath]));
  const candidateGeneratedAt = isRecord(candidateReport.document) && typeof candidateReport.document.generated_at === "string" ? candidateReport.document.generated_at : (input.now ?? new Date()).toISOString();
  const finalizeRequest = { schema: "integrity-audit.g6-finalize-input/v1", candidate, authorization, post_bundle: post, claims_ledger_path: claimsLedgerPath, claim_semantics: claimSemantics(await loadClaims(input.root)), final_report_path: finalJsonPath, final_markdown_path: finalMarkdownPath, generated_at: candidateGeneratedAt };
  const final = await invokeValidatorJsonProcess(processSpec(input.python, [input.validatorPath, "finalize", "--bundle-root", input.root]), finalizeRequest, [0, 2]);
  if (!isRecord(final) || final.schema !== "integrity-audit.g6-final/v1") throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 finalize response is malformed");
  const finalReport = reportRecord(final);
  if (!isRecord(finalReport.document) || typeof finalReport.markdown !== "string" || typeof finalReport.sha256 !== "string" || typeof finalReport.markdown_sha256 !== "string") throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 final outputs are malformed");
  const finalBytes = Buffer.from(stableJson(finalReport.document, true), "utf8");
  const markdownBytes = Buffer.from(finalReport.markdown, "utf8");
  if (sha256(finalBytes) !== String(finalReport.sha256).replace(/^sha256:/u, "") || sha256(markdownBytes) !== String(finalReport.markdown_sha256).replace(/^sha256:/u, "")) throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "G6 final output hashes do not match validator authority");
  await publishFinalPair(input.root, finalJsonPath, finalBytes, finalMarkdownPath, markdownBytes);
  const finalBundle = await buildArtifactBundle(build([candidatePath, finalJsonPath, finalMarkdownPath]));
  const gateResult = await invokeValidatorJsonProcess(processSpec(input.python, [input.validatorPath, "emit", "--pack-root", input.packRoot]), { schema: "integrity-audit.g6-emit-input/v1", final, final_bundle: finalBundle }, [0, 2]);
  return ingestValidatorResult({ root: input.root, pack: input.pack, run: input.run, gate, policy: input.policy, inputSpec: inputSpec(input, [candidatePath, finalJsonPath, finalMarkdownPath]), bundle: finalBundle, expectedValidator: validator, expectedProvider: input.provider, result: gateResult, ...(writeback ? { claimWriteback: writeback } : {}), now: new Date(candidateGeneratedAt) });
}
