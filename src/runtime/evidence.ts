import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { loadClaims, claimSemanticFingerprint, validateClaimIdentities } from "../claims.js";
import { PaperflowError } from "../errors.js";
import { relativePosix, sha256, toPosixPath } from "../util.js";
import { loadConfig, resolveRole } from "../workspace.js";
import { fingerprint, isPortableRelativePath, isRecord, pathInside, stableJson } from "./internal.js";
import type { ExactWorkflowPackView, StageId } from "./types.js";

export type ArtifactSelector =
  | { readonly kind: "role"; readonly role: string }
  | { readonly kind: "stage_output"; readonly stage: StageId }
  | { readonly kind: "claim_linked_artifacts" }
  | { readonly kind: "report_declared_graph" };

export interface SelectedGateCheck {
  readonly id: string;
  readonly predicate_id: string;
  readonly applicable: boolean;
  readonly dependencies: readonly string[];
  readonly repair_stages: readonly StageId[];
  readonly validator_id: string;
  readonly artifact_inputs: readonly ArtifactSelector[];
}

export interface SelectedGateContract {
  readonly gate_id: string;
  readonly allow_degraded: boolean;
  readonly required_roles: readonly string[];
  readonly validators: readonly {
    readonly id: string;
    readonly owner: { readonly kind: "runtime" | "slot"; readonly id: string };
    readonly input_schema: string;
    readonly result_schema: string;
    readonly report_schema: string;
  }[];
  readonly upstream_dependencies: readonly {
    readonly gate_id: string;
    readonly predicate_id: string;
    readonly applicable: boolean;
    readonly required_status: "pass" | "pass-or-degraded";
  }[];
  readonly checks: readonly SelectedGateCheck[];
}

export interface ArtifactMember {
  readonly identity: string;
  readonly authority: "role" | "stage-output" | "claim-artifact" | "report" | "upstream-receipt";
  readonly authority_ref: string;
  readonly path: string;
  readonly kind: "file";
  readonly bytes: number;
  /** Exact bytes supplied to a validator. */
  readonly sha256: string;
  /** Semantic freshness identity when byte-only comparison would be over-broad. */
  readonly freshness_sha256: string;
}

export interface ArtifactBundle {
  readonly schema: "paperflow.artifact-bundle/v1";
  readonly pack: ExactWorkflowPackView["pinned"];
  readonly gate_id: string;
  readonly members: readonly ArtifactMember[];
  readonly digest: string;
}

export interface UpstreamReceiptInput {
  readonly gate_id: string;
  readonly path: string;
  readonly sha256: string;
}

export interface BuildArtifactBundleInput {
  readonly root: string;
  readonly pack: ExactWorkflowPackView;
  readonly gateId: string;
  readonly predicates?: Readonly<Record<string, boolean>>;
  readonly stageOutputs?: Readonly<Partial<Record<StageId, readonly string[]>>>;
  readonly reportDeclaredPaths?: readonly string[];
  readonly upstreamReceipts?: readonly UpstreamReceiptInput[];
}

interface RawCheck {
  readonly id: string;
  readonly applicable_when: string;
  readonly validator: string;
  readonly artifact_inputs: ArtifactSelector[];
  readonly dependencies: string[];
  readonly repair_stages: StageId[];
}

interface RawGate {
  readonly id: string;
  readonly allow_degraded: boolean;
  readonly required_roles: string[];
  readonly validators: SelectedGateContract["validators"];
  readonly upstream_dependencies: readonly {
    readonly gate: string;
    readonly applicable_when: string;
    readonly required_status: "pass" | "pass-or-degraded";
  }[];
  readonly checks: RawCheck[];
}

function rawGates(pack: ExactWorkflowPackView): RawGate[] {
  const gates = pack.descriptor.gates;
  if (!Array.isArray(gates)) throw new PaperflowError("PACK_CONTRACT_INVALID", "Pack gates are unavailable");
  return gates as RawGate[];
}

/** Project exact pack fields without normalizing dot/hyphen ids. */
export function selectGateContract(
  pack: ExactWorkflowPackView,
  gateId: string,
  predicates: Readonly<Record<string, boolean>> = {},
): SelectedGateContract {
  const gate = rawGates(pack).find((candidate) => candidate.id === gateId);
  if (!gate) throw new PaperflowError("GATE_CONTRACT_INVALID", `Gate is absent from exact pack: ${gateId}`);
  const checks = gate.checks.map((check): SelectedGateCheck => {
    const applicable = check.applicable_when === "always" ? true : predicates[check.applicable_when];
    if (applicable === undefined) {
      throw new PaperflowError("GATE_APPLICABILITY_UNKNOWN", `Predicate is not resolved: ${check.applicable_when}`, {
        gate_id: gateId,
        check_id: check.id,
      });
    }
    return {
      id: check.id,
      predicate_id: check.applicable_when,
      applicable,
      dependencies: [...check.dependencies],
      repair_stages: [...check.repair_stages],
      validator_id: check.validator,
      artifact_inputs: check.artifact_inputs.map((selector) => ({ ...selector })),
    };
  });
  const upstreamDependencies = gate.upstream_dependencies.map((dependency) => {
    const applicable = dependency.applicable_when === "always" ? true : predicates[dependency.applicable_when];
    if (applicable === undefined) {
      throw new PaperflowError("GATE_APPLICABILITY_UNKNOWN", `Predicate is not resolved: ${dependency.applicable_when}`, {
        gate_id: gateId,
        upstream_gate_id: dependency.gate,
      });
    }
    return {
      gate_id: dependency.gate,
      predicate_id: dependency.applicable_when,
      applicable,
      required_status: dependency.required_status,
    };
  });
  return {
    gate_id: gate.id,
    allow_degraded: gate.allow_degraded,
    required_roles: [...gate.required_roles],
    validators: gate.validators.map((validator) => ({ ...validator, owner: { ...validator.owner } })),
    upstream_dependencies: upstreamDependencies,
    checks,
  };
}

function memberDigest(members: readonly ArtifactMember[]): string {
  return fingerprint(members.map((member) => ({
    identity: member.identity,
    path: member.path,
    bytes: member.bytes,
    sha256: member.sha256,
    freshness_sha256: member.freshness_sha256,
  })));
}

async function containedWorkspaceRoot(root: string): Promise<string> {
  try {
    return await realpath(path.resolve(root));
  } catch (error) {
    throw new PaperflowError("ARTIFACT_UNSAFE", "Workspace root is unavailable", { cause: String(error) });
  }
}

async function canonicalPotentialPath(root: string, target: string, label: string): Promise<string> {
  let cursor = path.resolve(target);
  const missing: string[] = [];
  for (;;) {
    try {
      const resolved = path.resolve(await realpath(cursor), ...missing);
      if (!pathInside(root, resolved)) throw new PaperflowError("ARTIFACT_UNSAFE", `${label} escapes the workspace`);
      return resolved;
    } catch (error) {
      if (error instanceof PaperflowError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new PaperflowError("ARTIFACT_UNSAFE", `${label} is unavailable`, { cause: String(error) });
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) throw new PaperflowError("ARTIFACT_UNSAFE", `${label} cannot be resolved`);
      missing.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

async function configuredRoleBoundary(root: string, role: string): Promise<string | null> {
  let configured: string;
  try {
    configured = await resolveRole(root, role);
  } catch (error) {
    if (error instanceof PaperflowError && error.code === "NOT_FOUND") return null;
    throw error;
  }
  return canonicalPotentialPath(root, configured, `role '${role}'`);
}

async function containedExistingPath(root: string, relative: string, label: string): Promise<string> {
  if (!isPortableRelativePath(relative)) {
    throw new PaperflowError("ARTIFACT_UNSAFE", `${label} must be a normalized workspace-relative POSIX path`);
  }
  const candidate = path.resolve(root, ...relative.split("/"));
  if (!pathInside(root, candidate)) throw new PaperflowError("ARTIFACT_UNSAFE", `${label} escapes the workspace`);
  let resolved: string;
  try {
    resolved = await realpath(candidate);
  } catch (error) {
    throw new PaperflowError("ARTIFACT_MISSING", `${label} does not exist`, { path: relative, cause: String(error) });
  }
  if (!pathInside(root, resolved)) {
    throw new PaperflowError("ARTIFACT_UNSAFE", `${label} resolves outside the workspace`, { path: relative });
  }
  return resolved;
}

function mediaFreshness(relative: string, bytes: Buffer, claimsRelative: string, claims: readonly unknown[]): string {
  return relative === claimsRelative
    ? fingerprint((claims as ReturnType<typeof validateClaimIdentities>).map((claim) => claimSemanticFingerprint(claim)))
    : sha256(bytes);
}

async function fileMember(
  root: string,
  absolute: string,
  identity: string,
  authority: ArtifactMember["authority"],
  authorityRef: string,
  claimsRelative: string,
  claims: readonly unknown[],
): Promise<ArtifactMember> {
  const info = await stat(absolute);
  if (!info.isFile()) throw new PaperflowError("ARTIFACT_UNSUPPORTED", "Artifact graph accepts only files and directories", { path: absolute });
  const bytes = await readFile(absolute);
  const relative = relativePosix(absolute, root);
  return {
    identity,
    authority,
    authority_ref: authorityRef,
    path: relative,
    kind: "file",
    bytes: bytes.length,
    sha256: sha256(bytes),
    freshness_sha256: mediaFreshness(relative, bytes, claimsRelative, claims),
  };
}

async function expandAuthorityPath(
  root: string,
  absolute: string,
  authority: ArtifactMember["authority"],
  authorityRef: string,
  identityPrefix: string,
  claimsRelative: string,
  claims: readonly unknown[],
  excludedRoots: readonly string[],
  excludedFiles: ReadonlySet<string>,
): Promise<ArtifactMember[]> {
  const members: ArtifactMember[] = [];
  const activeDirectories = new Set<string>();
  const names = new Map<string, string>();
  async function visit(target: string): Promise<void> {
    if (excludedFiles.has(path.resolve(target))) return;
    const resolved = await realpath(target);
    if (!pathInside(root, resolved)) throw new PaperflowError("ARTIFACT_UNSAFE", "Artifact resolves outside workspace", { path: target });
    if (excludedRoots.some((excluded) => resolved === excluded || pathInside(excluded, resolved))) return;
    const linkInfo = await lstat(target);
    const info = linkInfo.isSymbolicLink() ? await stat(resolved) : linkInfo;
    if (info.isDirectory()) {
      if (activeDirectories.has(resolved)) throw new PaperflowError("ARTIFACT_CYCLE", "Artifact directory contains a cycle", { path: target });
      activeDirectories.add(resolved);
      const entries = await readdir(resolved, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      const folded = new Set<string>();
      for (const entry of entries) {
        const key = entry.name.toLocaleLowerCase("en-US");
        if (folded.has(key)) throw new PaperflowError("ARTIFACT_CASE_COLLISION", "Artifact directory contains case-colliding members", { path: resolved });
        folded.add(key);
        await visit(path.join(resolved, entry.name));
      }
      activeDirectories.delete(resolved);
      return;
    }
    if (!info.isFile()) throw new PaperflowError("ARTIFACT_UNSUPPORTED", "Artifact member is not a regular file", { path: target });
    const relative = relativePosix(resolved, root);
    const folded = relative.toLocaleLowerCase("en-US");
    const prior = names.get(folded);
    if (prior && prior !== relative) throw new PaperflowError("ARTIFACT_CASE_COLLISION", "Artifact paths collide by case", { first: prior, second: relative });
    names.set(folded, relative);
    members.push(await fileMember(root, resolved, `${identityPrefix}:${relative}`, authority, authorityRef, claimsRelative, claims));
  }
  await visit(absolute);
  return members;
}

function selectorKey(selector: ArtifactSelector): string {
  return selector.kind === "role" ? `role:${selector.role}` : selector.kind === "stage_output" ? `stage:${selector.stage}` : selector.kind;
}

/** Build the immutable role-aware bundle consumed by exactly one gate attempt. */
export async function buildArtifactBundle(input: BuildArtifactBundleInput): Promise<ArtifactBundle> {
  const root = await containedWorkspaceRoot(input.root);
  const gate = selectGateContract(input.pack, input.gateId, input.predicates);
  const claims = validateClaimIdentities(await loadClaims(root));
  const claimsPath = await resolveRole(root, "claims_ledger").catch(() => "");
  const claimsRelative = claimsPath ? relativePosix(path.resolve(claimsPath), root) : "";
  const excludedFiles = new Set<string>(claimsPath ? [`${path.resolve(claimsPath)}.lock`] : []);
  const runtimeRoot = await configuredRoleBoundary(root, "runtime");
  const receiptRoot = await configuredRoleBoundary(root, "validator_receipts");
  const outputExclusions = receiptRoot ? [receiptRoot] : [];
  const selectors = new Map<string, ArtifactSelector>();
  // Gate-required roles are part of every attempt's closed input set. Check
  // applicability can add selectors, but cannot remove the gate-level roles.
  for (const role of gate.required_roles) {
    const selector: ArtifactSelector = { kind: "role", role };
    selectors.set(selectorKey(selector), selector);
  }
  for (const check of gate.checks.filter((candidate) => candidate.applicable)) {
    for (const selector of check.artifact_inputs) selectors.set(selectorKey(selector), selector);
  }
  if (selectors.size === 0) {
    throw new PaperflowError("GATE_CONTRACT_INVALID", `Gate ${input.gateId} declares no artifact input selectors`);
  }
  const members: ArtifactMember[] = [];
  for (const selector of [...selectors.values()].sort((a, b) => selectorKey(a).localeCompare(selectorKey(b)))) {
    if (selector.kind === "role") {
      const config = await loadConfig(root);
      const relative = config.roles[selector.role];
      if (!relative) throw new PaperflowError("ARTIFACT_ROLE_MISSING", `Required artifact role is missing: ${selector.role}`);
      const absolute = await containedExistingPath(root, relative, `role '${selector.role}'`);
      if (receiptRoot && (absolute === receiptRoot || pathInside(receiptRoot, absolute))) {
        throw new PaperflowError("ARTIFACT_SELF_REFERENCE", "Receipt output role cannot be a validator input");
      }
      const roleExclusions = [...outputExclusions];
      if (runtimeRoot && selector.role !== "runtime") {
        if (absolute === runtimeRoot || pathInside(runtimeRoot, absolute)) {
          throw new PaperflowError("ARTIFACT_UNSAFE", `Scientific role '${selector.role}' is owned by the configured runtime role`);
        }
        if (pathInside(absolute, runtimeRoot)) roleExclusions.push(runtimeRoot);
      }
      members.push(...await expandAuthorityPath(root, absolute, "role", selector.role, `role:${selector.role}`, claimsRelative, claims, roleExclusions, excludedFiles));
    } else if (selector.kind === "stage_output") {
      const refs = input.stageOutputs?.[selector.stage];
      if (!refs || refs.length === 0) throw new PaperflowError("ARTIFACT_MISSING", `No declared output for ${selector.stage}`);
      for (const [index, relative] of [...refs].sort().entries()) {
        const absolute = await containedExistingPath(root, relative, `${selector.stage} output`);
        members.push(...await expandAuthorityPath(root, absolute, "stage-output", selector.stage, `stage-output:${selector.stage}:${index}`, claimsRelative, claims, outputExclusions, excludedFiles));
      }
    } else if (selector.kind === "claim_linked_artifacts") {
      for (const claim of claims) {
        for (const [index, relative] of claim.artifacts.entries()) {
          const absolute = await containedExistingPath(root, relative, `artifact ${claim.id}[${index}]`);
          members.push(...await expandAuthorityPath(root, absolute, "claim-artifact", `${claim.id}:${index}`, `claim-artifact:${claim.id}:${index}`, claimsRelative, claims, outputExclusions, excludedFiles));
        }
      }
    } else {
      if (!input.reportDeclaredPaths) throw new PaperflowError("ARTIFACT_MISSING", "Report-declared graph is required by the selected gate");
      for (const [index, relative] of [...input.reportDeclaredPaths].sort().entries()) {
        const absolute = await containedExistingPath(root, relative, `report graph member ${index}`);
        members.push(...await expandAuthorityPath(root, absolute, "report", String(index), `report:${index}`, claimsRelative, claims, outputExclusions, excludedFiles));
      }
    }
  }
  for (const upstream of [...(input.upstreamReceipts ?? [])].sort((a, b) => a.gate_id.localeCompare(b.gate_id))) {
    const absolute = await containedExistingPath(root, upstream.path, `upstream ${upstream.gate_id} receipt`);
    const member = await fileMember(root, absolute, `upstream-receipt:${upstream.gate_id}:${upstream.path}`, "upstream-receipt", upstream.gate_id, claimsRelative, claims);
    if (member.sha256 !== upstream.sha256.replace(/^sha256:/u, "")) throw new PaperflowError("EVIDENCE_STALE", `Upstream ${upstream.gate_id} receipt hash changed`);
    members.push(member);
  }
  // A file can be reached through more than one declared authority (for
  // example the claims-ledger role and the broader evidence role).  The
  // scientific validators consume a closed file set and reject duplicate
  // physical paths, so retain the first, deterministically selected authority.
  const uniqueByPath = new Map<string, ArtifactMember>();
  for (const member of members) {
    const key = member.path.toLocaleLowerCase("en-US");
    const prior = uniqueByPath.get(key);
    if (prior && prior.path !== member.path) {
      throw new PaperflowError("ARTIFACT_CASE_COLLISION", "Artifact bundle contains case-colliding paths", { first: prior.path, second: member.path });
    }
    if (!prior) uniqueByPath.set(key, member);
  }
  members.splice(0, members.length, ...uniqueByPath.values());
  members.sort((a, b) => a.identity.localeCompare(b.identity));
  const identities = new Set<string>();
  const pathsByFoldedIdentity = new Map<string, string>();
  for (const member of members) {
    if (identities.has(member.identity)) throw new PaperflowError("ARTIFACT_IDENTITY_COLLISION", `Duplicate artifact identity: ${member.identity}`);
    identities.add(member.identity);
    const folded = member.path.toLocaleLowerCase("en-US");
    const prior = pathsByFoldedIdentity.get(folded);
    if (prior && prior !== member.path) throw new PaperflowError("ARTIFACT_CASE_COLLISION", "Artifact bundle contains case-colliding paths", { first: prior, second: member.path });
    pathsByFoldedIdentity.set(folded, member.path);
  }
  if (members.length === 0) throw new PaperflowError("ARTIFACT_MISSING", `Gate ${input.gateId} has no applicable input members`);
  return {
    schema: "paperflow.artifact-bundle/v1",
    pack: input.pack.pinned,
    gate_id: input.gateId,
    members,
    digest: memberDigest(members),
  };
}

export interface BundleComparison {
  readonly current: boolean;
  readonly reasons: readonly string[];
}

export function compareArtifactBundles(previous: ArtifactBundle, current: ArtifactBundle): BundleComparison {
  const reasons: string[] = [];
  const before = new Map(previous.members.map((member) => [member.identity, member]));
  const after = new Map(current.members.map((member) => [member.identity, member]));
  for (const identity of before.keys()) if (!after.has(identity)) reasons.push(`removed:${identity}`);
  for (const identity of after.keys()) if (!before.has(identity)) reasons.push(`added:${identity}`);
  for (const [identity, member] of before) {
    const next = after.get(identity);
    if (next && member.freshness_sha256 !== next.freshness_sha256) reasons.push(`changed:${identity}`);
  }
  return { current: reasons.length === 0, reasons: reasons.sort() };
}

/** Closed decoder used for persisted bundles and provider result echoes. */
export function isArtifactBundle(value: unknown): value is ArtifactBundle {
  return isRecord(value) && value.schema === "paperflow.artifact-bundle/v1" && typeof value.gate_id === "string" &&
    typeof value.digest === "string" && Array.isArray(value.members) && value.members.every((member) =>
      isRecord(member) && typeof member.identity === "string" && typeof member.path === "string" &&
      isPortableRelativePath(member.path) && typeof member.sha256 === "string" && typeof member.freshness_sha256 === "string");
}

export function serializeBundle(bundle: ArtifactBundle): string {
  return stableJson(bundle, true);
}
