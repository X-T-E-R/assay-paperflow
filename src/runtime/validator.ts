import { spawn } from "node:child_process";

import { PaperflowError } from "../errors.js";
import { stableJson } from "./internal.js";
import type { ArtifactBundle } from "./evidence.js";

export interface ValidatorIdentity {
  readonly id: string;
  readonly version: string;
  readonly fingerprint: string;
}

export interface ValidatorProviderIdentity {
  readonly id: string;
  readonly fingerprint: string;
  readonly degraded: boolean;
}

export interface ValidatorInvocationEnvelope {
  readonly schema: "paperflow.validator-invocation/v1";
  readonly validator: ValidatorIdentity;
  readonly provider: ValidatorProviderIdentity;
  readonly run: { readonly id: string; readonly stage_id: string; readonly round: number; readonly attempt: number };
  readonly gate_id: string;
  readonly policy: {
    readonly autonomy: "standard" | "high";
    readonly evidence: "exploratory" | "publication";
    readonly observability: "compact" | "full";
  };
  readonly bundle: ArtifactBundle;
}

export interface ValidatorCheckResult {
  readonly id: string;
  readonly applicability: "applicable" | "not-applicable";
  readonly result: "pass" | "fail" | "blocked" | "not-applicable";
  readonly reason_codes: readonly string[];
  readonly evidence: readonly { readonly path: string; readonly sha256: string }[];
}

export interface ValidatorResultEnvelope {
  readonly schema: "ai4s.gate-result/v1";
  readonly validator: ValidatorIdentity;
  readonly provider: ValidatorProviderIdentity;
  readonly bundle_digest: string;
  readonly consumed_inputs: readonly { readonly identity: string; readonly sha256: string }[];
  readonly checks: readonly ValidatorCheckResult[];
  readonly aggregate: "pass" | "pass-degraded" | "fail" | "blocked";
  readonly action:
    | { readonly kind: "complete" }
    | { readonly kind: "repair"; readonly repair_stage_id: `S${number}` }
    | { readonly kind: "block" };
  readonly report?: { readonly path: string; readonly sha256: string };
  readonly audit_id?: string;
  readonly claim_outcomes?: readonly {
    readonly ledger_id: string;
    readonly claim_id: string;
    readonly outcome: string;
    readonly claim_fingerprint: string;
    readonly evidence_fingerprint: string;
  }[];
}

export interface ValidatorProcessSpec {
  readonly command: string;
  readonly argv?: readonly string[];
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly env?: Readonly<Record<string, string>>;
}

export interface LocatorInputBundleV1 {
  readonly schema: "paperflow.locator-input-bundle/v1";
  readonly ledger_id: string;
  readonly claim_id: string;
  readonly locator_id: string;
  readonly locator: Readonly<Record<string, unknown>>;
  readonly artifacts: readonly { readonly path: string; readonly sha256: string }[];
  readonly expectation?: Readonly<Record<string, unknown>>;
}

export type LocatorValidatorResultV1 =
  | {
      readonly schema: "ai4s.locator-validator-result/v1";
      readonly ok: true;
      readonly validator: { readonly id: string; readonly version: string; readonly fingerprint_sha256: string };
      readonly locator_schema: { readonly id: string; readonly sha256: string };
      readonly ledger_id: string;
      readonly claim_id: string;
      readonly locator_id: string;
      readonly resolution: Readonly<Record<string, unknown>>;
      readonly consumed_artifacts: readonly { readonly path: string; readonly sha256: string }[];
    }
  | {
      readonly schema: "ai4s.locator-validator-result/v1";
      readonly ok: false;
      readonly validator: { readonly id: string; readonly version: string; readonly fingerprint_sha256: string };
      readonly error: { readonly code: string; readonly message: string; readonly details?: Readonly<Record<string, unknown>> };
    };

function validateProcessSpec(spec: ValidatorProcessSpec): void {
  const argv = spec.argv ?? [];
  if (!spec.command || spec.command.includes("\0") || argv.length > 64 || argv.some((arg) => arg.includes("\0") || Buffer.byteLength(arg) > 8192)) {
    throw new PaperflowError("VALIDATOR_INVOCATION_INVALID", "Validator process command/argv exceeds the closed invocation boundary");
  }
  const timeout = spec.timeoutMs ?? 30_000;
  const output = spec.maxOutputBytes ?? 4 * 1024 * 1024;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 10 * 60_000 || !Number.isSafeInteger(output) || output < 1024 || output > 32 * 1024 * 1024) {
    throw new PaperflowError("VALIDATOR_INVOCATION_INVALID", "Validator timeout/output bounds are invalid");
  }
}

/** No-shell, bounded process transport. Scientific parsing stays behind it. */
async function invokeJsonProcess(
  spec: ValidatorProcessSpec,
  request: unknown,
  acceptedExitCodes: readonly number[],
): Promise<unknown> {
  validateProcessSpec(spec);
  const timeoutMs = spec.timeoutMs ?? 30_000;
  const maxOutputBytes = spec.maxOutputBytes ?? 4 * 1024 * 1024;
  return await new Promise<unknown>((resolve, reject) => {
    const child = spawn(spec.command, [...(spec.argv ?? [])], {
      cwd: spec.cwd,
      env: spec.env ? { ...process.env, ...spec.env } : process.env,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (error?: PaperflowError, value?: unknown): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    const collect = (chunks: Buffer[], data: Buffer): void => {
      outputBytes += data.length;
      if (outputBytes > maxOutputBytes) {
        child.kill();
        finish(new PaperflowError("PROVIDER_TRANSPORT_FAILED", "Validator output exceeded the configured limit", { domain: "transport", reason: "output-limit" }));
        return;
      }
      chunks.push(data);
    };
    child.stdout.on("data", (data: Buffer) => collect(stdout, data));
    child.stderr.on("data", (data: Buffer) => collect(stderr, data));
    child.once("error", (error) => finish(new PaperflowError("PROVIDER_TRANSPORT_FAILED", "Validator process could not start", { domain: "provider", cause: String(error) })));
    child.once("close", (code, signal) => {
      if (settled) return;
      if (code === null || !acceptedExitCodes.includes(code)) {
        finish(new PaperflowError("PROVIDER_TRANSPORT_FAILED", "Validator process exited unsuccessfully", {
          domain: "provider",
          exit_code: code,
          signal,
          stderr: Buffer.concat(stderr).toString("utf8").slice(0, 4096),
        }));
        return;
      }
      try {
        finish(undefined, JSON.parse(Buffer.concat(stdout).toString("utf8")) as unknown);
      } catch (error) {
        finish(new PaperflowError("PROVIDER_OUTPUT_INVALID", "Validator provider emitted invalid JSON", { domain: "provider", cause: String(error) }));
      }
    });
    timer = setTimeout(() => {
      child.kill();
      finish(new PaperflowError("PROVIDER_TRANSPORT_FAILED", "Validator process timed out", { domain: "transport", reason: "timeout" }));
    }, timeoutMs);
    child.stdin.end(stableJson(request));
  });
}

export async function invokeValidatorProcess(
  spec: ValidatorProcessSpec,
  request: ValidatorInvocationEnvelope,
): Promise<unknown> {
  return invokeJsonProcess(spec, request, [0]);
}

/** Bounded JSON process seam for validators whose request wraps an invocation. */
export async function invokeValidatorJsonProcess(
  spec: ValidatorProcessSpec,
  request: unknown,
  acceptedExitCodes: readonly number[] = [0],
): Promise<unknown> {
  if (acceptedExitCodes.length === 0 || acceptedExitCodes.some((code) => !Number.isSafeInteger(code) || code < 0 || code > 255)) {
    throw new PaperflowError("VALIDATOR_INVOCATION_INVALID", "Accepted validator exit codes are invalid");
  }
  return invokeJsonProcess(spec, request, [...new Set(acceptedExitCodes)]);
}

function locatorEnvelope(
  value: unknown,
  request: LocatorInputBundleV1,
  expectedFingerprint: string,
  expectedLocatorSchemaFingerprint: string,
): LocatorValidatorResultV1 {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new PaperflowError("VALIDATOR_RESULT_INVALID", "Locator validator returned no closed result envelope");
  const result = value as Record<string, unknown>;
  const expectedKeys = result.ok === true
    ? ["schema", "ok", "validator", "locator_schema", "ledger_id", "claim_id", "locator_id", "resolution", "consumed_artifacts"]
    : ["schema", "ok", "validator", "error"];
  if (Object.keys(result).sort().join(",") !== expectedKeys.sort().join(",") || result.schema !== "ai4s.locator-validator-result/v1" || (result.ok !== true && result.ok !== false)) {
    throw new PaperflowError("VALIDATOR_RESULT_INVALID", "Locator validator result violates its closed envelope");
  }
  const identity = result.validator;
  if (identity === null || typeof identity !== "object" || Array.isArray(identity)) throw new PaperflowError("VALIDATOR_RESULT_INVALID", "Locator validator identity is missing");
  const validator = identity as Record<string, unknown>;
  if (Object.keys(validator).sort().join(",") !== "fingerprint_sha256,id,version" || validator.id !== "ai4s.integrity-audit.locator-v1" || validator.version !== "1.0.0" || validator.fingerprint_sha256 !== expectedFingerprint.replace(/^sha256:/u, "")) {
    throw new PaperflowError("VALIDATOR_RESULT_INVALID", "Locator validator identity/fingerprint is not the trusted entry point");
  }
  if (result.ok === false) {
    const error = result.error;
    if (error === null || typeof error !== "object" || Array.isArray(error)) throw new PaperflowError("VALIDATOR_RESULT_INVALID", "Locator validator failure lacks a typed error");
    const record = error as Record<string, unknown>;
    const keys = Object.keys(record).sort().join(",");
    if ((keys !== "code,message" && keys !== "code,details,message") || typeof record.code !== "string" || !/^[A-Z][A-Z0-9_]*$/u.test(record.code) || typeof record.message !== "string") throw new PaperflowError("VALIDATOR_RESULT_INVALID", "Locator validator error envelope is malformed");
    return value as LocatorValidatorResultV1;
  }
  const locatorSchema = result.locator_schema;
  if (locatorSchema === null || typeof locatorSchema !== "object" || Array.isArray(locatorSchema)) throw new PaperflowError("VALIDATOR_RESULT_INVALID", "Locator validator omitted canonical schema identity");
  const schemaIdentity = locatorSchema as Record<string, unknown>;
  if (Object.keys(schemaIdentity).sort().join(",") !== "id,sha256" || schemaIdentity.id !== "urn:ai4s:schema:locator-v1" || schemaIdentity.sha256 !== expectedLocatorSchemaFingerprint.replace(/^sha256:/u, "")) throw new PaperflowError("VALIDATOR_RESULT_INVALID", "Locator validator used a foreign canonical-schema byte identity");
  if (result.ledger_id !== request.ledger_id || result.claim_id !== request.claim_id || result.locator_id !== request.locator_id || !Array.isArray(result.consumed_artifacts)) throw new PaperflowError("VALIDATOR_RESULT_INVALID", "Locator validator success does not echo the requested identity");
  const available = new Map(request.artifacts.map((artifact) => [artifact.path, artifact.sha256]));
  const seen = new Set<string>();
  for (const consumed of result.consumed_artifacts) {
    if (consumed === null || typeof consumed !== "object" || Array.isArray(consumed)) throw new PaperflowError("VALIDATOR_RESULT_INVALID", "Locator consumed artifact is malformed");
    const artifact = consumed as Record<string, unknown>;
    if (Object.keys(artifact).sort().join(",") !== "path,sha256" || typeof artifact.path !== "string" || typeof artifact.sha256 !== "string" || seen.has(artifact.path) || available.get(artifact.path) !== artifact.sha256) throw new PaperflowError("VALIDATOR_RESULT_INVALID", "Locator consumed artifact is forged, duplicate, or outside the ordered claim bundle");
    seen.add(artifact.path);
  }
  if (seen.size === 0) throw new PaperflowError("VALIDATOR_RESULT_INVALID", "Locator success consumed no declared artifact");
  return value as LocatorValidatorResultV1;
}

/** Stable Paperflow seam for the Apache-2.0 integrity-audit locator entry point. */
export async function invokeLocatorValidatorProcess(
  spec: ValidatorProcessSpec,
  request: LocatorInputBundleV1,
  expectedFingerprint: string,
  expectedLocatorSchemaFingerprint: string,
): Promise<LocatorValidatorResultV1> {
  if (request.schema !== "paperflow.locator-input-bundle/v1" || request.artifacts.length === 0) throw new PaperflowError("VALIDATOR_INVOCATION_INVALID", "Locator input bundle is empty or has the wrong schema");
  return locatorEnvelope(await invokeJsonProcess(spec, request, [0, 2]), request, expectedFingerprint, expectedLocatorSchemaFingerprint);
}
