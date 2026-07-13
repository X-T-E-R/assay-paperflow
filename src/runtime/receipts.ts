import { link, mkdir, open, readFile, readdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

import {
  applyClaimVerificationBatch,
  claimSemanticFingerprint,
  loadClaims,
  type ApplyClaimVerificationBatchResult,
  type ClaimWritebackAuthorization,
} from "../claims.js";
import { PaperflowError } from "../errors.js";
import { relativePosix, sha256 } from "../util.js";
import { resolveRole } from "../workspace.js";
import { loadRuntimeConfig } from "./config.js";
import {
  buildArtifactBundle,
  compareArtifactBundles,
  selectGateContract,
  type ArtifactBundle,
  type BuildArtifactBundleInput,
  type SelectedGateContract,
  type UpstreamReceiptInput,
} from "./evidence.js";
import { fingerprint, isPortableRelativePath, isRecord, pathInside, stableJson } from "./internal.js";
import { loadRun } from "./run-state.js";
import type {
  ReceiptAuthorityView,
  RunAuthorityAdapter,
  RunAuthorityView,
} from "./run-evaluator.js";
import type { ExactWorkflowPackView, StageId } from "./types.js";
import type {
  ValidatorInvocationEnvelope,
  ValidatorProviderIdentity,
  ValidatorResultEnvelope,
} from "./validator.js";

export interface ReceiptInputSpec {
  readonly predicates: Readonly<Record<string, boolean>>;
  readonly stage_outputs: Readonly<Partial<Record<StageId, readonly string[]>>>;
  readonly report_declared_paths: readonly string[];
  readonly upstream_receipts: readonly UpstreamReceiptInput[];
}

export interface GateReceiptV1 {
  readonly schema: "paperflow.gate-receipt/v1";
  readonly receipt_id: string;
  readonly receipt_hash: string;
  readonly run_id: string;
  readonly stage_id: StageId;
  readonly round: number;
  readonly attempt: number;
  readonly gate_id: string;
  readonly pack: ExactWorkflowPackView["pinned"];
  readonly validator: ValidatorResultEnvelope["validator"];
  readonly provider: ValidatorProviderIdentity;
  readonly policy: ValidatorInvocationEnvelope["policy"];
  readonly input_spec: ReceiptInputSpec;
  readonly bundle: ArtifactBundle;
  readonly consumed_inputs: ValidatorResultEnvelope["consumed_inputs"];
  readonly upstream_receipts: readonly UpstreamReceiptInput[];
  readonly checks: ValidatorResultEnvelope["checks"];
  readonly result: ValidatorResultEnvelope["aggregate"];
  readonly action: ValidatorResultEnvelope["action"];
  readonly failed_check_ids: readonly string[];
  readonly repair_stage_id?: StageId;
  readonly report?: { readonly path: string; readonly sha256: string };
  readonly audit_id?: string;
  readonly claim_writeback?: {
    readonly before_sha256: string;
    readonly after_sha256: string;
    readonly idempotent: boolean;
    readonly claims: readonly {
      readonly ledger_id: string;
      readonly claim_id: string;
      readonly outcome: string;
      readonly claim_fingerprint: string;
      readonly evidence_fingerprint: string;
    }[];
  };
  readonly created_at: string;
}

export interface IngestValidatorResultInput {
  readonly root: string;
  readonly pack: ExactWorkflowPackView;
  readonly run: { readonly id: string; readonly stage_id: StageId; readonly round: number; readonly attempt: number };
  readonly gate: SelectedGateContract;
  readonly policy: ValidatorInvocationEnvelope["policy"];
  readonly inputSpec: ReceiptInputSpec;
  readonly bundle: ArtifactBundle;
  readonly expectedValidator: ValidatorResultEnvelope["validator"];
  readonly expectedProvider: ValidatorProviderIdentity;
  readonly result: unknown;
  readonly now?: Date;
  readonly claimWriteback?: ApplyClaimVerificationBatchResult;
}

function fail(message: string, details: Record<string, unknown> = {}): never {
  throw new PaperflowError("VALIDATOR_RESULT_INVALID", message, details);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], location: string): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) fail(`${location} contains missing or unknown fields`, { actual, expected });
}

function validHash(value: unknown): value is string {
  return typeof value === "string" && /^(?:sha256:)?[0-9a-f]{64}$/u.test(value);
}

function decodeResult(value: unknown): ValidatorResultEnvelope {
  if (!isRecord(value)) fail("Validator result must be an object");
  const optional = ["report", "audit_id", "claim_outcomes"].filter((key) => value[key] !== undefined);
  exactKeys(value, ["schema", "validator", "provider", "bundle_digest", "consumed_inputs", "checks", "aggregate", "action", ...optional], "validator result");
  if (value.schema !== "ai4s.gate-result/v1" || !isRecord(value.validator) || !isRecord(value.provider) || !isRecord(value.action)) fail("Validator result envelope identity is invalid");
  exactKeys(value.validator, ["id", "version", "fingerprint"], "validator identity");
  exactKeys(value.provider, ["id", "fingerprint", "degraded"], "provider identity");
  if (typeof value.validator.id !== "string" || typeof value.validator.version !== "string" || !validHash(value.validator.fingerprint) || typeof value.provider.id !== "string" || !validHash(value.provider.fingerprint) || typeof value.provider.degraded !== "boolean") fail("Validator/provider identity is malformed");
  if (typeof value.bundle_digest !== "string" || !Array.isArray(value.consumed_inputs) || !Array.isArray(value.checks)) fail("Validator result input/check sets are malformed");
  const aggregate = value.aggregate;
  if (!["pass", "pass-degraded", "fail", "blocked"].includes(String(aggregate))) fail("Validator aggregate is invalid");
  for (const consumed of value.consumed_inputs) {
    if (!isRecord(consumed)) fail("Consumed input must be an object");
    exactKeys(consumed, ["identity", "sha256"], "consumed input");
    if (typeof consumed.identity !== "string" || !validHash(consumed.sha256)) fail("Consumed input identity/hash is invalid");
  }
  for (const check of value.checks) {
    if (!isRecord(check)) fail("Check result must be an object");
    exactKeys(check, ["id", "applicability", "result", "reason_codes", "evidence"], "check result");
    if (typeof check.id !== "string" || !["applicable", "not-applicable"].includes(String(check.applicability)) || !["pass", "fail", "blocked", "not-applicable"].includes(String(check.result)) || !Array.isArray(check.reason_codes) || check.reason_codes.some((code) => typeof code !== "string" || !/^[A-Z][A-Z0-9_]*$/u.test(code)) || !Array.isArray(check.evidence)) fail("Check result is malformed");
    for (const evidence of check.evidence) if (!isRecord(evidence) || Object.keys(evidence).sort().join(",") !== "path,sha256" || typeof evidence.path !== "string" || !isPortableRelativePath(evidence.path) || !validHash(evidence.sha256)) fail("Check evidence ref is malformed");
  }
  if (value.report !== undefined && (!isRecord(value.report) || Object.keys(value.report).sort().join(",") !== "path,sha256" || typeof value.report.path !== "string" || !isPortableRelativePath(value.report.path) || !validHash(value.report.sha256))) fail("Validator report ref is malformed");
  if (value.audit_id !== undefined && (typeof value.audit_id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value.audit_id))) fail("Validator audit id is invalid");
  if (value.claim_outcomes !== undefined && (!Array.isArray(value.claim_outcomes) || value.claim_outcomes.some((outcome) => !isRecord(outcome) || Object.keys(outcome).sort().join(",") !== "claim_fingerprint,claim_id,evidence_fingerprint,ledger_id,outcome" || typeof outcome.ledger_id !== "string" || typeof outcome.claim_id !== "string" || typeof outcome.outcome !== "string" || !validHash(outcome.claim_fingerprint) || !validHash(outcome.evidence_fingerprint)))) fail("Claim outcomes are malformed");
  return value as unknown as ValidatorResultEnvelope;
}

function sameIdentity(a: ValidatorResultEnvelope["validator"], b: ValidatorResultEnvelope["validator"]): boolean {
  return a.id === b.id && a.version === b.version && a.fingerprint === b.fingerprint;
}

function sameProvider(a: ValidatorProviderIdentity, b: ValidatorProviderIdentity): boolean {
  return a.id === b.id && a.fingerprint === b.fingerprint && a.degraded === b.degraded;
}

function validateResultContract(
  gate: SelectedGateContract,
  bundle: ArtifactBundle,
  expectedValidator: ValidatorResultEnvelope["validator"],
  expectedProvider: ValidatorProviderIdentity,
  value: unknown,
): ValidatorResultEnvelope {
  const result = decodeResult(value);
  if (!gate.validators.some((validator) => validator.id === expectedValidator.id)) fail("Trusted validator is not declared by the exact gate contract");
  if (!sameIdentity(result.validator, expectedValidator) || !sameProvider(result.provider, expectedProvider)) fail("Validator/provider identity does not match trusted invocation");
  if (result.bundle_digest !== bundle.digest) fail("Validator result does not bind the immutable input bundle");
  const expectedMembers = new Map(bundle.members.map((member) => [member.identity, member.sha256]));
  const consumed = new Map<string, string>();
  for (const input of result.consumed_inputs) {
    if (consumed.has(input.identity) || expectedMembers.get(input.identity) !== input.sha256.replace(/^sha256:/u, "")) fail("Validator consumed-input echo is forged, duplicated, or stale", { identity: input.identity });
    consumed.set(input.identity, input.sha256.replace(/^sha256:/u, ""));
  }
  if (consumed.size !== expectedMembers.size || [...expectedMembers.keys()].some((identity) => !consumed.has(identity))) fail("Validator did not consume the exact bundle membership");
  const declared = new Map(gate.checks.map((check) => [check.id, check]));
  const observed = new Map<string, ValidatorResultEnvelope["checks"][number]>();
  for (const check of result.checks) {
    if (observed.has(check.id) || !declared.has(check.id)) fail(`Unknown or duplicate check result: ${check.id}`);
    observed.set(check.id, check);
    const contract = declared.get(check.id) as SelectedGateContract["checks"][number];
    if (contract.applicable !== (check.applicability === "applicable")) fail(`Check applicability does not match pack predicate: ${check.id}`);
    if (contract.applicable && check.result === "not-applicable") fail(`Applicable check has no result: ${check.id}`);
    if (!contract.applicable && check.result !== "not-applicable") fail(`Non-applicable check returned a scientific outcome: ${check.id}`);
    for (const evidence of check.evidence) {
      const member = bundle.members.find((candidate) => candidate.path === evidence.path && candidate.sha256 === evidence.sha256.replace(/^sha256:/u, ""));
      if (!member) fail(`Check evidence is outside the supplied bundle: ${check.id}`);
    }
  }
  if (observed.size !== declared.size) fail("Validator omitted declared gate checks");
  for (const contract of gate.checks) {
    const check = observed.get(contract.id) as ValidatorResultEnvelope["checks"][number];
    for (const dependency of contract.dependencies) {
      const upstream = observed.get(dependency);
      if (!upstream) fail(`Check dependency is absent: ${dependency}`);
      if ((upstream.result === "fail" || upstream.result === "blocked") && check.result === "pass") fail(`Check passed while a declared dependency failed: ${contract.id}`);
    }
  }
  const applicable = [...observed.values()].filter((check) => check.applicability === "applicable");
  const computed = applicable.some((check) => check.result === "blocked") ? "blocked"
    : applicable.some((check) => check.result === "fail") ? "fail"
      : expectedProvider.degraded ? "pass-degraded" : "pass";
  if (result.aggregate !== computed) fail("Validator aggregate is inconsistent with checks/provider degradation", { expected: computed, observed: result.aggregate });
  if (result.report && !bundle.members.some((member) => member.path === result.report?.path && member.sha256 === result.report.sha256.replace(/^sha256:/u, ""))) fail("Validator report is outside the exact input/report-declared bundle");
  if (result.aggregate === "pass-degraded" && (!gate.allow_degraded || gate.gate_id === "G6")) fail(`${gate.gate_id} cannot accept a degraded pass`);
  const failed = applicable.filter((check) => check.result === "fail");
  if ((result.aggregate === "pass" || result.aggregate === "pass-degraded") && result.action.kind !== "complete") fail("Passing aggregate requires complete action");
  if (result.aggregate === "blocked" && result.action.kind !== "block") fail("Blocked aggregate requires block action");
  if (result.aggregate === "fail") {
    if (result.action.kind !== "repair") fail("Failed aggregate requires a pack-bound repair action");
    const allowed = new Set(failed.flatMap((check) => declared.get(check.id)?.repair_stages ?? []));
    if (!allowed.has(result.action.repair_stage_id)) fail("Repair stage is not declared by failed checks", { stage: result.action.repair_stage_id });
  }
  if (gate.gate_id === "G6" && (result.aggregate === "pass" || result.aggregate === "fail")) {
    if (!result.audit_id || !result.report || !result.claim_outcomes) fail("G6 result requires audit id, report, and claim outcomes");
    if (result.aggregate === "pass" && result.claim_outcomes.some((outcome) => outcome.outcome !== "exact_match" && outcome.outcome !== "rounding_ok")) fail("G6 pass contains unresolved claim outcomes");
  }
  return result;
}

function receiptBodyHash(receipt: Omit<GateReceiptV1, "receipt_hash">): string {
  return fingerprint(receipt);
}

async function receiptDirectory(root: string): Promise<string> {
  let configured: string;
  try { configured = await resolveRole(root, "validator_receipts"); } catch (error) {
    throw new PaperflowError("RECEIPT_ROLE_MISSING", "Configure the validator_receipts role before running evidence gates", { cause: String(error) });
  }
  const workspace = await realpath(root);
  await mkdir(configured, { recursive: true });
  const resolved = await realpath(configured);
  if (!pathInside(workspace, resolved)) throw new PaperflowError("ARTIFACT_UNSAFE", "validator_receipts role resolves outside workspace");
  return resolved;
}

async function publishImmutableReceipt(root: string, receipt: GateReceiptV1): Promise<{ path: string; sha256: string }> {
  const directory = await receiptDirectory(root);
  const safe = (value: string): string => value.replace(/[^A-Za-z0-9._-]/gu, "-");
  const name = `${safe(receipt.run_id)}--${receipt.stage_id}--${safe(receipt.gate_id)}--r${receipt.round}--a${receipt.attempt}.json`;
  const target = path.join(directory, name);
  const temporary = path.join(directory, `.receipt.${process.pid}.${randomUUID()}.tmp`);
  const content = Buffer.from(stableJson(receipt, true), "utf8");
  let handle;
  try {
    handle = await open(temporary, "wx", 0o600);
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await link(temporary, target);
    await rm(temporary, { force: true });
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new PaperflowError("RECEIPT_COLLISION", "Gate attempt receipt already exists and will not be overwritten", { path: target });
    throw new PaperflowError("RECEIPT_WRITE_FAILED", "Cannot publish immutable validator receipt", { cause: String(error) });
  }
  return { path: relativePosix(target, await realpath(root)), sha256: sha256(content) };
}

export async function ingestValidatorResult(input: IngestValidatorResultInput): Promise<{ readonly receipt: GateReceiptV1; readonly ref: { readonly path: string; readonly sha256: string } }> {
  const result = validateResultContract(input.gate, input.bundle, input.expectedValidator, input.expectedProvider, input.result);
  const failed = result.checks.filter((check) => check.result === "fail").map((check) => check.id).sort();
  const body = {
    schema: "paperflow.gate-receipt/v1" as const,
    receipt_id: "",
    run_id: input.run.id,
    stage_id: input.run.stage_id,
    round: input.run.round,
    attempt: input.run.attempt,
    gate_id: input.gate.gate_id,
    pack: input.pack.pinned,
    validator: result.validator,
    provider: result.provider,
    policy: input.policy,
    input_spec: input.inputSpec,
    bundle: input.bundle,
    consumed_inputs: result.consumed_inputs,
    upstream_receipts: input.inputSpec.upstream_receipts,
    checks: result.checks,
    result: result.aggregate,
    action: result.action,
    failed_check_ids: failed,
    ...(result.action.kind === "repair" ? { repair_stage_id: result.action.repair_stage_id } : {}),
    ...(result.report ? { report: result.report } : {}),
    ...(result.audit_id ? { audit_id: result.audit_id } : {}),
    ...(input.claimWriteback && result.claim_outcomes ? {
      claim_writeback: {
        before_sha256: input.claimWriteback.before_sha256,
        after_sha256: input.claimWriteback.after_sha256,
        idempotent: input.claimWriteback.idempotent,
        claims: result.claim_outcomes,
      },
    } : {}),
    created_at: (input.now ?? new Date()).toISOString(),
  };
  const provisionalHash = receiptBodyHash(body);
  const withId = { ...body, receipt_id: `receipt:${provisionalHash.replace(/^sha256:/u, "")}` };
  const receiptHash = receiptBodyHash(withId);
  const receipt: GateReceiptV1 = { ...withId, receipt_hash: receiptHash };
  const ref = await publishImmutableReceipt(input.root, receipt);
  return { receipt, ref };
}

function inputSpecFrom(input: BuildArtifactBundleInput): ReceiptInputSpec {
  return {
    predicates: { ...(input.predicates ?? {}) },
    stage_outputs: Object.fromEntries(Object.entries(input.stageOutputs ?? {}).map(([key, value]) => [key, [...(value ?? [])]])),
    report_declared_paths: [...(input.reportDeclaredPaths ?? [])],
    upstream_receipts: [...(input.upstreamReceipts ?? [])],
  };
}

export interface GateProviderAttempt {
  readonly provider: ValidatorProviderIdentity;
  readonly validator: ValidatorResultEnvelope["validator"];
  readonly invoke: (request: ValidatorInvocationEnvelope) => Promise<unknown>;
}

export interface RunPackGateInput extends Omit<BuildArtifactBundleInput, "gateId"> {
  readonly run: { readonly id: string; readonly stage_id: StageId; readonly round: number; readonly attempt: number };
  readonly gateId: string;
  readonly policy: ValidatorInvocationEnvelope["policy"];
  readonly providers: readonly GateProviderAttempt[];
  readonly now?: Date;
  readonly writebackClaims?: boolean;
}

export interface RunPackGateResult {
  readonly domain: "gate";
  readonly receipt: GateReceiptV1;
  readonly ref: { readonly path: string; readonly sha256: string };
  readonly provider_attempts: number;
}

function fallbackPolicy(pack: ExactWorkflowPackView, gate: SelectedGateContract): "block" | "agent-direct" {
  const slotOwner = gate.validators.find((validator) => validator.owner.kind === "slot")?.owner.id;
  if (!slotOwner) return "agent-direct";
  const slots = (pack.slotRegistry as { slots?: Array<{ id: string; fallback: "block" | "agent-direct" }> }).slots ?? [];
  return slots.find((slot) => slot.id === slotOwner)?.fallback ?? "block";
}

function claimAuthorization(result: ValidatorResultEnvelope, gateId: string): ClaimWritebackAuthorization {
  if (gateId !== "G6" || !result.audit_id || !result.report || !result.claim_outcomes || (result.aggregate !== "pass" && result.aggregate !== "fail")) {
    throw new PaperflowError("CLAIM_WRITEBACK_UNAUTHORIZED", "Only a validated fresh G6 result can authorize claims writeback");
  }
  return {
    schema: "paperflow.claim-writeback-authorization/v1",
    gate_id: "G6",
    result: result.aggregate,
    bundle_current: true,
    audit_id: result.audit_id,
    validator: result.validator,
    report: result.report,
  };
}

export async function verifyUpstreamDependencies(
  root: string,
  pack: ExactWorkflowPackView,
  gate: SelectedGateContract,
  refs: readonly UpstreamReceiptInput[],
): Promise<void> {
  const applicable = gate.upstream_dependencies.filter((dependency) => dependency.applicable);
  const supplied = new Map(refs.map((ref) => [ref.gate_id, ref]));
  if (supplied.size !== refs.length || supplied.size !== applicable.length || applicable.some((dependency) => !supplied.has(dependency.gate_id))) {
    throw new PaperflowError("RECEIPT_INVALID", `Gate ${gate.gate_id} does not have its exact applicable upstream receipt set`);
  }
  const workspace = await realpath(root);
  for (const dependency of applicable) {
    const ref = supplied.get(dependency.gate_id) as UpstreamReceiptInput;
    if (!isPortableRelativePath(ref.path)) throw new PaperflowError("RECEIPT_INVALID", "Upstream receipt path is unsafe");
    const file = path.resolve(workspace, ...ref.path.split("/"));
    if (!pathInside(workspace, file)) throw new PaperflowError("RECEIPT_INVALID", "Upstream receipt escapes workspace");
    const bytes = await readFile(file);
    if (sha256(bytes) !== ref.sha256.replace(/^sha256:/u, "")) throw new PaperflowError("EVIDENCE_STALE", `Upstream ${dependency.gate_id} receipt bytes changed`);
    const receipt = decodeReceipt(JSON.parse(bytes.toString("utf8")) as unknown);
    const accepted = dependency.required_status === "pass"
      ? receipt.result === "pass"
      : receipt.result === "pass" || receipt.result === "pass-degraded";
    if (receipt.gate_id !== dependency.gate_id || receipt.pack.id !== pack.pinned.id || receipt.pack.version !== pack.pinned.version || receipt.pack.closure_fingerprint !== pack.pinned.closure_fingerprint || !accepted) {
      throw new PaperflowError("EVIDENCE_STALE", `Upstream ${dependency.gate_id} receipt is not an accepted exact-pack result`);
    }
    await requireStoredReceiptCurrent(root, pack, receipt, new Set());
  }
}

async function requireStoredReceiptCurrent(
  root: string,
  pack: ExactWorkflowPackView,
  receipt: GateReceiptV1,
  visited: Set<string>,
): Promise<void> {
  if (visited.has(receipt.receipt_id)) return;
  visited.add(receipt.receipt_id);
  const current = await buildArtifactBundle({
    root,
    pack,
    gateId: receipt.gate_id,
    predicates: receipt.input_spec.predicates,
    stageOutputs: receipt.input_spec.stage_outputs,
    reportDeclaredPaths: receipt.input_spec.report_declared_paths,
    upstreamReceipts: receipt.input_spec.upstream_receipts,
  });
  const comparison = compareArtifactBundles(receipt.bundle, current);
  if (!comparison.current || (receipt.gate_id === "G6" && !(await claimProvenanceCurrent(root, receipt)))) {
    throw new PaperflowError("EVIDENCE_STALE", `Upstream ${receipt.gate_id} receipt is stale`, { reasons: comparison.reasons });
  }
  const workspace = await realpath(root);
  for (const upstream of receipt.input_spec.upstream_receipts) {
    const file = path.resolve(workspace, ...upstream.path.split("/"));
    if (!pathInside(workspace, file)) throw new PaperflowError("RECEIPT_INVALID", "Transitive upstream receipt escapes workspace");
    const bytes = await readFile(file);
    if (sha256(bytes) !== upstream.sha256.replace(/^sha256:/u, "")) throw new PaperflowError("EVIDENCE_STALE", `Transitive upstream ${upstream.gate_id} receipt bytes changed`);
    await requireStoredReceiptCurrent(root, pack, decodeReceipt(JSON.parse(bytes.toString("utf8")) as unknown), visited);
  }
}

/** Assert recursive byte/semantic/provenance freshness for an immutable receipt. */
export async function assertGateReceiptCurrent(root: string, pack: ExactWorkflowPackView, receipt: GateReceiptV1): Promise<void> {
  await requireStoredReceiptCurrent(root, pack, receipt, new Set());
}

/** Pack-bound runner. Only provider transport/output failures may advance to fallback. */
export async function runPackGate(input: RunPackGateInput): Promise<RunPackGateResult> {
  if (input.providers.length === 0) throw new PaperflowError("PROVIDER_TRANSPORT_FAILED", "No trusted validator provider was supplied");
  const gate = selectGateContract(input.pack, input.gateId, input.predicates);
  await verifyUpstreamDependencies(input.root, input.pack, gate, input.upstreamReceipts ?? []);
  const bundleInput: BuildArtifactBundleInput = {
    root: input.root,
    pack: input.pack,
    gateId: input.gateId,
    ...(input.predicates ? { predicates: input.predicates } : {}),
    ...(input.stageOutputs ? { stageOutputs: input.stageOutputs } : {}),
    ...(input.reportDeclaredPaths ? { reportDeclaredPaths: input.reportDeclaredPaths } : {}),
    ...(input.upstreamReceipts ? { upstreamReceipts: input.upstreamReceipts } : {}),
  };
  const before = await buildArtifactBundle(bundleInput);
  const spec = inputSpecFrom(bundleInput);
  const canFallback = fallbackPolicy(input.pack, gate) === "agent-direct";
  let attemptCount = 0;
  for (const [index, provider] of input.providers.entries()) {
    attemptCount += 1;
    let raw: unknown;
    try {
      raw = await provider.invoke({
        schema: "paperflow.validator-invocation/v1",
        validator: provider.validator,
        provider: provider.provider,
        run: input.run,
        gate_id: input.gateId,
        policy: input.policy,
        bundle: before,
      });
    } catch (error) {
      const fallbackEligible = error instanceof PaperflowError && (error.code === "PROVIDER_TRANSPORT_FAILED" || error.code === "PROVIDER_OUTPUT_INVALID");
      if (fallbackEligible && canFallback && index + 1 < input.providers.length) continue;
      throw error;
    }
    // A syntactically completed but non-envelope response is still provider
    // output failure. Once the closed envelope decodes, every identity,
    // validator, gate, and persistence failure stays in-domain: no fallback.
    let decoded: ValidatorResultEnvelope;
    try { decoded = decodeResult(raw); } catch (error) {
      if (canFallback && index + 1 < input.providers.length) continue;
      throw new PaperflowError("PROVIDER_OUTPUT_INVALID", "Validator provider violated the closed result envelope", { cause: String(error) });
    }
    const validated = validateResultContract(gate, before, provider.validator, provider.provider, decoded);
    const preFinalize = await buildArtifactBundle(bundleInput);
    if (before.digest !== preFinalize.digest) {
      const freshness = compareArtifactBundles(before, preFinalize);
      throw new PaperflowError("VALIDATOR_FAILED", "Validator inputs changed during execution", { reasons: freshness.reasons, byte_identity_changed: true });
    }
    let writeback: ApplyClaimVerificationBatchResult | undefined;
    if (input.writebackClaims) {
      const ledger = before.members.filter((member) => member.authority === "role" && member.authority_ref === "claims_ledger");
      if (ledger.length !== 1) throw new PaperflowError("CLAIM_WRITEBACK_INVALID", "G6 bundle must contain exactly one claims ledger member");
      writeback = await applyClaimVerificationBatch(input.root, {
        expected_ledger_sha256: ledger[0]!.sha256,
        authorization: claimAuthorization(validated, input.gateId),
        outcomes: validated.claim_outcomes ?? [],
        ...(input.now ? { now: input.now } : {}),
      });
      const after = await buildArtifactBundle(bundleInput);
      const postWrite = compareArtifactBundles(before, after);
      if (!postWrite.current) throw new PaperflowError("CLAIM_WRITEBACK_CONFLICT", "G6 semantic inputs changed during writeback", { reasons: postWrite.reasons });
    }
    const stored = await ingestValidatorResult({
      root: input.root,
      pack: input.pack,
      run: input.run,
      gate,
      policy: input.policy,
      inputSpec: spec,
      bundle: before,
      expectedValidator: provider.validator,
      expectedProvider: provider.provider,
      result: validated,
      ...(input.now ? { now: input.now } : {}),
      ...(writeback ? { claimWriteback: writeback } : {}),
    });
    return { domain: "gate", ...stored, provider_attempts: attemptCount };
  }
  throw new PaperflowError("PROVIDER_TRANSPORT_FAILED", "All validator providers failed before a gate result was produced");
}

function decodeReceipt(value: unknown): GateReceiptV1 {
  if (!isRecord(value) || value.schema !== "paperflow.gate-receipt/v1" || typeof value.receipt_hash !== "string") throw new PaperflowError("RECEIPT_INVALID", "Receipt is not a supported immutable gate receipt");
  const { receipt_hash, ...body } = value;
  if (receipt_hash !== receiptBodyHash(body as Omit<GateReceiptV1, "receipt_hash">)) throw new PaperflowError("RECEIPT_INVALID", "Receipt canonical self-hash does not match content");
  const identityBody = { ...body, receipt_id: "" };
  const expectedId = `receipt:${receiptBodyHash(identityBody as Omit<GateReceiptV1, "receipt_hash">).replace(/^sha256:/u, "")}`;
  if (value.receipt_id !== expectedId) throw new PaperflowError("RECEIPT_INVALID", "Receipt canonical identity does not match content");
  return value as unknown as GateReceiptV1;
}

export async function loadGateReceipts(root: string): Promise<readonly { readonly receipt: GateReceiptV1; readonly ref: { readonly path: string; readonly sha256: string } }[]> {
  let directory: string;
  try { directory = await receiptDirectory(root); } catch (error) {
    if (error instanceof PaperflowError && error.code === "RECEIPT_ROLE_MISSING") return [];
    throw error;
  }
  const workspace = await realpath(root);
  const values: Array<{ receipt: GateReceiptV1; ref: { path: string; sha256: string } }> = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const file = path.join(directory, entry.name);
    const bytes = await readFile(file);
    let raw: unknown;
    try { raw = JSON.parse(bytes.toString("utf8")) as unknown; } catch (error) {
      throw new PaperflowError("RECEIPT_INVALID", `Cannot parse receipt ${entry.name}`, { cause: String(error) });
    }
    values.push({ receipt: decodeReceipt(raw), ref: { path: relativePosix(file, workspace), sha256: sha256(bytes) } });
  }
  return values;
}

function receiptAuthority(receipt: GateReceiptV1, ref: { path: string; sha256: string }, provenanceCurrent: boolean, evidencePolicyCurrent?: boolean): ReceiptAuthorityView {
  return {
    ref,
    schema: receipt.schema,
    run_id: receipt.run_id,
    stage_id: receipt.stage_id,
    round: receipt.round,
    gate_id: receipt.gate_id,
    pack: receipt.pack,
    result: receipt.result,
    failed_check_ids: receipt.failed_check_ids,
    ...(receipt.repair_stage_id ? { repair_stage_id: receipt.repair_stage_id } : {}),
    inputs: receipt.bundle.members.map((member) => ({ identity: member.identity, sha256: member.sha256, freshness_sha256: member.freshness_sha256 })),
    claim_provenance_current: provenanceCurrent,
    ...(evidencePolicyCurrent === undefined ? {} : { evidence_policy_current: evidencePolicyCurrent }),
  };
}

async function claimProvenanceCurrent(root: string, receipt: GateReceiptV1): Promise<boolean> {
  if (receipt.gate_id !== "G6") return true;
  if (receipt.input_spec.predicates["project.has-own-results"] === false) {
    return receipt.claim_writeback === undefined;
  }
  if (!receipt.claim_writeback || !receipt.audit_id) return false;
  const claims = new Map((await loadClaims(root)).map((claim) => [claim.id, claim]));
  return receipt.claim_writeback.claims.every((outcome) => {
    const record = claims.get(outcome.ledger_id);
    const provenance = record?.verification;
    const accepted = outcome.outcome === "exact_match" || outcome.outcome === "rounding_ok";
    return record?.claim_id === outcome.claim_id && record.status === (accepted ? "verified" : "unverified") &&
      claimSemanticFingerprint(record) === outcome.claim_fingerprint && isRecord(provenance) &&
      provenance.schema === "paperflow.claim-verification/v1" && provenance.audit_id === receipt.audit_id &&
      provenance.outcome === outcome.outcome && provenance.claim_fingerprint === outcome.claim_fingerprint &&
      provenance.evidence_fingerprint === outcome.evidence_fingerprint &&
      isRecord(provenance.validator) && provenance.validator.id === receipt.validator.id && provenance.validator.fingerprint === receipt.validator.fingerprint;
  });
}

async function authorityForRun(root: string, runId: string, pack: ExactWorkflowPackView): Promise<RunAuthorityView> {
  const stored = (await loadGateReceipts(root)).filter(({ receipt }) => receipt.run_id === runId);
  const receipts: ReceiptAuthorityView[] = [];
  const currentFingerprints: Record<string, string> = {};
  const declaredInputIdentities: Record<string, string[]> = {};
  const predicates: Record<string, boolean> = {};
  let currentEvidencePolicy: "exploratory" | "publication" | undefined;
  try {
    currentEvidencePolicy = (await loadRuntimeConfig(root, pack.providerPlan)).policy.evidence;
  } catch (error) {
    if (!(error instanceof PaperflowError) || error.code !== "RUNTIME_CONFIG_NOT_FOUND") throw error;
  }
  for (const { receipt, ref } of stored) {
    try {
      const current = await buildArtifactBundle({
        root,
        pack,
        gateId: receipt.gate_id,
        predicates: receipt.input_spec.predicates,
        stageOutputs: receipt.input_spec.stage_outputs,
        reportDeclaredPaths: receipt.input_spec.report_declared_paths,
        upstreamReceipts: receipt.input_spec.upstream_receipts,
      });
      for (const member of current.members) currentFingerprints[member.identity] = member.freshness_sha256;
      declaredInputIdentities[receipt.gate_id] = current.members.map((member) => member.identity);
    } catch (error) {
      if (!(error instanceof PaperflowError) || ![
        "ARTIFACT_UNSAFE", "ARTIFACT_MISSING", "ARTIFACT_UNSUPPORTED", "ARTIFACT_CYCLE",
        "ARTIFACT_CASE_COLLISION", "ARTIFACT_ROLE_MISSING", "ARTIFACT_SELF_REFERENCE",
        "ARTIFACT_IDENTITY_COLLISION", "EVIDENCE_STALE", "INVALID_CONFIG", "NOT_FOUND",
      ].includes(error.code)) throw error;
      // Missing/unsafe/currently incomplete inputs make the immutable receipt
      // stale; status/context must remain readable rather than failing open or
      // becoming unavailable.
      declaredInputIdentities[receipt.gate_id] = [];
    }
    Object.assign(predicates, receipt.input_spec.predicates);
    let provenanceCurrent = false;
    try { provenanceCurrent = await claimProvenanceCurrent(root, receipt); } catch { provenanceCurrent = false; }
    receipts.push(receiptAuthority(receipt, ref, provenanceCurrent, currentEvidencePolicy === undefined ? undefined : receipt.policy.evidence === currentEvidencePolicy));
  }
  return { receipts, currentFingerprints, declaredInputIdentities, predicates };
}

/** Production receipt-backed run authority; no shadow status store is written. */
export function createEvidenceRunAuthorityAdapter(): RunAuthorityAdapter {
  return {
    async loadRunAuthority(request) {
      const loaded = await loadRun(request.root, request.run_id);
      if (loaded.history.revision.seq !== request.revision.seq || loaded.history.revision.event_id !== request.revision.event_id) throw new PaperflowError("STATE_CONFLICT", "Run changed while loading receipt authority");
      return authorityForRun(request.root, request.run_id, loaded.pack);
    },
    async loadWorkStartAuthority() { return { status: "not-started" }; },
  };
}

export function receiptCanonicalFingerprint(receipt: GateReceiptV1): string {
  return fingerprint(receipt);
}
