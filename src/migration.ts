import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseDocument } from "yaml";

import {
  DEFAULT_RECEIPTS_ROLE,
  DEFAULT_RUNTIME_ROLE,
  LOCAL_STATE_IGNORE,
  runtimeConfigDocument,
} from "./bootstrap.js";
import { PaperflowError } from "./errors.js";
import { loadRuntimeConfig } from "./runtime/config.js";
import { atomicReplaceFile, pathInside, stableJson } from "./runtime/internal.js";
import { applyLegacyManifest, previewLegacyManifest, type LegacyManifestPreview } from "./runtime/legacy-manifest.js";
import { loadExactWorkflowPack } from "./runtime/pack.js";
import type { ExactWorkflowPackView } from "./runtime/types.js";
import { sha256 } from "./util.js";
import { loadConfig, resolveRole } from "./workspace.js";

export const MIGRATION_SCHEMA = "paperflow.workspace-migration/v1";
const internals = new WeakMap<MigrationPlan, {
  readonly writes: readonly PlannedWrite[];
  readonly packRoot: string;
}>();

interface PlannedWrite {
  readonly relativePath: string;
  readonly before: Buffer | null;
  readonly after: Buffer;
  readonly reason: string;
}

export interface MigrationWriteView {
  readonly path: string;
  readonly beforeSha256: string | null;
  readonly afterSha256: string;
  readonly reason: string;
}

export interface MigrationPlan {
  readonly schema: typeof MIGRATION_SCHEMA;
  readonly migrationId: string;
  readonly root: string;
  readonly pack: { readonly id: string; readonly version: string; readonly closureFingerprint: string };
  readonly assay: "present" | "missing";
  readonly protectedRoles: readonly { readonly role: string; readonly path: string }[];
  readonly consumed: readonly { readonly path: string; readonly sha256: string }[];
  readonly writes: readonly MigrationWriteView[];
  readonly legacyImport:
    | { readonly status: "not-present" }
    | { readonly status: "ready"; readonly source: { readonly path: string; readonly sha256: string }; readonly runId: string }
    | { readonly status: "blocked"; readonly source?: { readonly path: string; readonly sha256: string }; readonly reason: string }
    | { readonly status: "retained-not-imported"; readonly source: { readonly path: string; readonly sha256: string }; readonly reason: string };
  readonly conflicts: readonly string[];
}

interface MigrationJournal {
  readonly schema: typeof MIGRATION_SCHEMA;
  readonly migrationId: string;
  readonly status: "incomplete" | "success";
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly pack: MigrationPlan["pack"];
  readonly consumed: MigrationPlan["consumed"];
  readonly legacyImport: MigrationPlan["legacyImport"];
  readonly writes: readonly {
    readonly path: string;
    readonly beforeSha256: string | null;
    readonly afterSha256: string;
    readonly preimage?: string;
    readonly output: string;
    readonly applied: boolean;
  }[];
  readonly lastError?: string;
}

async function bytesIfFile(file: string): Promise<Buffer | null> {
  try {
    const stat = await lstat(file);
    if (!stat.isFile()) throw new PaperflowError("MIGRATION_CONFLICT", `Expected regular file: ${file}`);
    return await readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function portable(root: string, absolute: string): string {
  return path.relative(root, absolute).replace(/\\/gu, "/");
}

function patchPaperflowConfig(bytes: Buffer): Buffer {
  const document = parseDocument(bytes.toString("utf8"));
  if (document.errors.length > 0) {
    throw new PaperflowError("INVALID_CONFIG", `Cannot parse paperflow.yaml: ${document.errors[0]?.message ?? "invalid YAML"}`);
  }
  document.setIn(["roles", "runtime"], DEFAULT_RUNTIME_ROLE);
  document.setIn(["roles", "validator_receipts"], DEFAULT_RECEIPTS_ROLE);
  return Buffer.from(document.toString({ lineWidth: 0 }), "utf8");
}

async function assayState(root: string): Promise<"present" | "missing"> {
  return (await bytesIfFile(path.join(root, ".assay", "manifest.json"))) ? "present" : "missing";
}

const PROTECTED_ROLES = [
  "claims_ledger", "claims_view", "ai_packages", "sources", "data_raw", "data_processed",
  "figures", "manuscript", "audit", "notes", "run_manifest",
] as const;

async function inspectLegacy(
  root: string,
  config: Awaited<ReturnType<typeof loadConfig>>,
  pack: ExactWorkflowPackView,
): Promise<MigrationPlan["legacyImport"]> {
  const role = config.roles.run_manifest;
  if (!role) return { status: "not-present" };
  const sourceFile = await resolveRole(root, "run_manifest");
  const sourceBytes = await bytesIfFile(sourceFile);
  if (!sourceBytes) return { status: "not-present" };
  const source = { path: role, sha256: sha256(sourceBytes) };
  try {
    const preview = await previewLegacyManifest(root, sourceFile, pack, []);
    if (preview.receipt_prerequisites.length > 0) {
      return {
        status: "blocked",
        source,
        reason: `Legacy history needs ${preview.receipt_prerequisites.length} canonical receipt(s); no event history was guessed.`,
      };
    }
    return { status: "ready", source, runId: preview.run_id };
  } catch (error) {
    return {
      status: "blocked",
      source,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface PlanMigrationOptions {
  /**
   * Authorize portable adoption while retaining noncanonical legacy history as
   * observation only. This never authorizes legacy stage or gate events.
   */
  readonly retainLegacyHistory?: boolean;
}

export async function planMigration(
  rootInput: string,
  packRootInput: string,
  options: PlanMigrationOptions = {},
): Promise<MigrationPlan> {
  const root = await realpath(path.resolve(rootInput));
  const packRoot = path.resolve(packRootInput);
  const paperflowFile = path.join(root, "paperflow.yaml");
  const paperflowBytes = await bytesIfFile(paperflowFile);
  if (!paperflowBytes) throw new PaperflowError("NOT_FOUND", `Migration requires ${paperflowFile}`);
  const config = await loadConfig(root);
  const pack = await loadExactWorkflowPack(packRoot);
  const conflicts: string[] = [];
  const writes: PlannedWrite[] = [];

  if (config.roles.runtime && config.roles.runtime !== DEFAULT_RUNTIME_ROLE) {
    conflicts.push(`role runtime is '${config.roles.runtime}', expected '${DEFAULT_RUNTIME_ROLE}'`);
  }
  if (config.roles.validator_receipts && config.roles.validator_receipts !== DEFAULT_RECEIPTS_ROLE) {
    conflicts.push(`role validator_receipts is '${config.roles.validator_receipts}', expected '${DEFAULT_RECEIPTS_ROLE}'`);
  }
  if (!config.roles.runtime || !config.roles.validator_receipts) {
    writes.push({
      relativePath: "paperflow.yaml",
      before: paperflowBytes,
      after: patchPaperflowConfig(paperflowBytes),
      reason: "add absent Paperflow runtime and validator receipt roles",
    });
  }

  const ai4sFile = path.join(root, "ai4s.yaml");
  const ai4sBytes = await bytesIfFile(ai4sFile);
  if (!ai4sBytes) {
    writes.push({ relativePath: "ai4s.yaml", before: null, after: Buffer.from(runtimeConfigDocument(pack)), reason: "create portable AI4S runtime config" });
  } else {
    try { await loadRuntimeConfig(root, pack.providerPlan); } catch (error) {
      conflicts.push(`existing ai4s.yaml is divergent or invalid: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const ignoreFile = path.join(root, ".gitignore");
  const ignoreBytes = await bytesIfFile(ignoreFile);
  const ignoreText = ignoreBytes?.toString("utf8") ?? "";
  if (!ignoreText.split(/\r?\n/u).includes(LOCAL_STATE_IGNORE)) {
    const after = `${ignoreText}${ignoreText && !ignoreText.endsWith("\n") ? "\n" : ""}${LOCAL_STATE_IGNORE}\n`;
    writes.push({ relativePath: ".gitignore", before: ignoreBytes, after: Buffer.from(after), reason: "ignore machine-local Paperflow locks and pointers" });
  }

  const inspectedLegacy = await inspectLegacy(root, config, pack);
  const legacyImport: MigrationPlan["legacyImport"] =
    inspectedLegacy.status === "blocked" && options.retainLegacyHistory && inspectedLegacy.source
      ? {
          status: "retained-not-imported",
          source: inspectedLegacy.source,
          reason: inspectedLegacy.reason,
        }
      : inspectedLegacy;
  if (legacyImport.status === "blocked") conflicts.push(`legacy run import blocked: ${legacyImport.reason}`);
  const consumedMap = new Map<string, string>();
  consumedMap.set("paperflow.yaml", sha256(paperflowBytes));
  for (const write of writes) if (write.before) consumedMap.set(write.relativePath, sha256(write.before));
  if (ai4sBytes) consumedMap.set("ai4s.yaml", sha256(ai4sBytes));
  if (legacyImport.status !== "not-present" && legacyImport.source) consumedMap.set(legacyImport.source.path, legacyImport.source.sha256);
  const consumed = [...consumedMap].sort(([a], [b]) => a.localeCompare(b)).map(([file, fingerprint]) => ({ path: file, sha256: fingerprint }));
  const packIdentity = {
    id: pack.pinned.id,
    version: pack.pinned.version,
    closureFingerprint: pack.pinned.closure_fingerprint,
  };
  const migrationId = `migration-${sha256(stableJson({ schema: MIGRATION_SCHEMA, pack: packIdentity, consumed, legacyImport, outputs: writes.map((write) => ({ path: write.relativePath, sha256: sha256(write.after) })) })).slice(0, 24)}`;
  const protectedRoles = PROTECTED_ROLES.flatMap((role) => config.roles[role] ? [{ role, path: config.roles[role] as string }] : []);
  const plan: MigrationPlan = {
    schema: MIGRATION_SCHEMA,
    migrationId,
    root,
    pack: packIdentity,
    assay: await assayState(root),
    protectedRoles,
    consumed,
    writes: writes.map((write) => ({ path: write.relativePath, beforeSha256: write.before ? sha256(write.before) : null, afterSha256: sha256(write.after), reason: write.reason })),
    legacyImport,
    conflicts,
  };
  internals.set(plan, { writes, packRoot });
  return plan;
}

function migrationRoot(root: string): string {
  return path.join(root, ...DEFAULT_RUNTIME_ROLE.split("/"), "migrations");
}

async function writeJournal(file: string, journal: MigrationJournal): Promise<void> {
  await atomicReplaceFile(file, `${JSON.stringify(journal, null, 2)}\n`, { temporaryPrefix: ".migration-journal" });
}

async function targetFingerprint(file: string): Promise<string | null> {
  const bytes = await bytesIfFile(file);
  return bytes ? sha256(bytes) : null;
}

async function assertRuntimePathSafe(root: string, target: string): Promise<void> {
  if (!pathInside(root, target)) {
    throw new PaperflowError("MIGRATION_CONFLICT", `Migration runtime path escapes workspace: ${target}`);
  }
  const relative = path.relative(root, target);
  let current = root;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new PaperflowError("MIGRATION_CONFLICT", `Migration runtime path is not a contained directory: ${current}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
}

interface MigrationLockOwner {
  readonly schema: "paperflow.migration-lock/v1";
  readonly pid: number;
  readonly nonce: string;
  readonly acquiredAt: string;
}

function migrationLockOwner(value: unknown): MigrationLockOwner | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const owner = value as Record<string, unknown>;
  if (
    Object.keys(owner).sort().join(",") !== "acquiredAt,nonce,pid,schema" ||
    owner.schema !== "paperflow.migration-lock/v1" ||
    !Number.isSafeInteger(owner.pid) ||
    (owner.pid as number) < 1 ||
    typeof owner.nonce !== "string" ||
    typeof owner.acquiredAt !== "string"
  ) return null;
  return owner as unknown as MigrationLockOwner;
}

function ownerProcessState(pid: number): "live" | "dead" | "unknown" {
  try { process.kill(pid, 0); return "live"; } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown";
  }
}

async function withMigrationLock<T>(root: string, migrationId: string, operation: () => Promise<T>): Promise<T> {
  const locks = path.join(root, ".paperflow", "local", "locks");
  await assertRuntimePathSafe(root, locks);
  await mkdir(locks, { recursive: true });
  const target = path.join(locks, `${migrationId}.lock`);
  const ownerFile = path.join(target, "owner.json");
  const owner: MigrationLockOwner = {
    schema: "paperflow.migration-lock/v1",
    pid: process.pid,
    nonce: randomUUID(),
    acquiredAt: new Date().toISOString(),
  };
  const deadline = Date.now() + 1500;
  for (;;) {
    const staging = path.join(locks, `.${migrationId}.${randomUUID()}.tmp`);
    try {
      await mkdir(staging);
      await writeFile(path.join(staging, "owner.json"), `${JSON.stringify(owner)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
      await rename(staging, target);
      break;
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      let targetPresent = false;
      try { targetPresent = (await lstat(target)).isDirectory(); } catch { /* not lock contention */ }
      if (!targetPresent) {
        throw new PaperflowError("MIGRATION_CONFLICT", "Cannot acquire migration lock", { migrationId, cause: String(error) });
      }
      let existing: MigrationLockOwner | null = null;
      try { existing = migrationLockOwner(JSON.parse(await readFile(ownerFile, "utf8")) as unknown); } catch { /* fail closed below */ }
      if (existing && ownerProcessState(existing.pid) === "dead") {
        await rm(target, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new PaperflowError("MIGRATION_CONFLICT", "Migration is locked by a live or unverifiable owner", {
          migrationId,
          ownerPid: existing?.pid ?? null,
        });
      }
      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 25));
    }
  }
  try {
    return await operation();
  } finally {
    try {
      const current = migrationLockOwner(JSON.parse(await readFile(ownerFile, "utf8")) as unknown);
      if (current?.nonce === owner.nonce) await rm(target, { recursive: true, force: true });
    } catch { /* Never remove a lock whose ownership changed or cannot be proven. */ }
  }
}

async function validateJournalInputs(root: string, journal: MigrationJournal): Promise<void> {
  for (const consumed of journal.consumed) {
    const target = path.resolve(root, ...consumed.path.split("/"));
    if (!pathInside(root, target)) {
      throw new PaperflowError("MIGRATION_CONFLICT", `Migration input escapes workspace: ${consumed.path}`);
    }
    const observed = await targetFingerprint(target);
    const write = journal.writes.find((entry) => entry.path === consumed.path);
    if (observed !== consumed.sha256 && observed !== write?.afterSha256) {
      throw new PaperflowError("MIGRATION_CONFLICT", `Migration input changed: ${consumed.path}`);
    }
  }
}

async function exactJournalPack(packRoot: string, journal: MigrationJournal): Promise<ExactWorkflowPackView> {
  const pack = await loadExactWorkflowPack(packRoot);
  if (
    pack.pinned.id !== journal.pack.id ||
    pack.pinned.version !== journal.pack.version ||
    pack.pinned.closure_fingerprint !== journal.pack.closureFingerprint
  ) {
    throw new PaperflowError("MIGRATION_CONFLICT", "Exact workflow pack changed since migration preview");
  }
  return pack;
}

async function importLegacyFromJournal(
  root: string,
  packRoot: string,
  journal: MigrationJournal,
): Promise<LegacyManifestPreview | null> {
  if (journal.legacyImport.status !== "ready") return null;
  const pack = await exactJournalPack(packRoot, journal);
  const source = path.resolve(root, ...journal.legacyImport.source.path.split("/"));
  return applyLegacyManifest(root, source, pack, []);
}

async function executeJournal(
  file: string,
  root: string,
  packRoot: string,
  journalInput: MigrationJournal,
  faultInjection?: (point: string) => void | Promise<void>,
): Promise<MigrationJournal> {
  let journal = journalInput;
  try {
    await validateJournalInputs(root, journal);
    for (let index = 0; index < journal.writes.length; index += 1) {
      const write = journal.writes[index] as MigrationJournal["writes"][number];
      const target = path.resolve(root, ...write.path.split("/"));
      if (!pathInside(root, target)) throw new PaperflowError("MIGRATION_CONFLICT", `Migration write escapes workspace: ${write.path}`);
      const observed = await targetFingerprint(target);
      if (observed !== write.afterSha256) {
        if (observed !== write.beforeSha256) {
          throw new PaperflowError("MIGRATION_CONFLICT", `Migration preimage changed: ${write.path}`);
        }
        const output = await readFile(path.join(path.dirname(file), write.output));
        if (sha256(output) !== write.afterSha256) throw new PaperflowError("MIGRATION_CONFLICT", `Staged migration output changed: ${write.path}`);
        await atomicReplaceFile(target, output, { temporaryPrefix: ".paperflow-migrate" });
      }
      const writes = journal.writes.map((entry, entryIndex) => entryIndex === index ? { ...entry, applied: true } : entry);
      journal = { ...journal, writes };
      await writeJournal(file, journal);
      await faultInjection?.(`after-write:${write.path}`);
    }
    const imported = await importLegacyFromJournal(root, packRoot, journal);
    const receipt = {
      schema: MIGRATION_SCHEMA,
      migrationId: journal.migrationId,
      pack: journal.pack,
      consumed: journal.consumed,
      outputs: journal.writes.map((write) => ({ path: write.path, sha256: write.afterSha256 })),
      legacyImport: imported ? { status: "imported", runId: imported.run_id, source: imported.source } : journal.legacyImport,
    };
    await atomicReplaceFile(path.join(path.dirname(file), "receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`, { temporaryPrefix: ".migration-receipt" });
    journal = { ...journal, status: "success", completedAt: new Date().toISOString() };
    await writeJournal(file, journal);
    return journal;
  } catch (error) {
    // Journals are portable runtime evidence. Preserve a stable diagnostic
    // code, while the thrown error still carries machine-local path detail for
    // the invoking process.
    const lastError = error instanceof PaperflowError ? error.code : "MIGRATION_EXECUTION_FAILED";
    journal = { ...journal, status: "incomplete", lastError };
    await writeJournal(file, journal).catch(() => undefined);
    throw error;
  }
}

export interface ApplyMigrationOptions {
  readonly faultInjection?: (point: string) => void | Promise<void>;
}

export async function applyMigration(plan: MigrationPlan, options: ApplyMigrationOptions = {}): Promise<{ readonly migrationId: string; readonly idempotent: boolean }> {
  if (plan.conflicts.length > 0) throw new PaperflowError("MIGRATION_CONFLICT", "Migration plan contains manual conflicts", { conflicts: plan.conflicts });
  const internal = internals.get(plan);
  if (!internal) throw new PaperflowError("MIGRATION_CONFLICT", "Migration plan is not bound to its validated preimages");
  if (internal.writes.length === 0 && plan.legacyImport.status !== "ready") {
    return { migrationId: plan.migrationId, idempotent: true };
  }
  return withMigrationLock(plan.root, plan.migrationId, () =>
    applyMigrationLocked(plan, internal.writes, internal.packRoot, options));
}

async function applyMigrationLocked(
  plan: MigrationPlan,
  writes: readonly PlannedWrite[],
  packRoot: string,
  options: ApplyMigrationOptions,
): Promise<{ readonly migrationId: string; readonly idempotent: boolean }> {
  const migrations = migrationRoot(plan.root);
  await assertRuntimePathSafe(plan.root, migrations);
  const directory = path.join(migrations, plan.migrationId);
  const journalFile = path.join(directory, "journal.json");
  const existing = await bytesIfFile(journalFile);
  if (existing) {
    const journal = JSON.parse(existing.toString("utf8")) as MigrationJournal;
    if (journal.status === "success") {
      await validateJournalInputs(plan.root, journal);
      return { migrationId: plan.migrationId, idempotent: true };
    }
    await executeJournal(journalFile, plan.root, packRoot, journal, options.faultInjection);
    return { migrationId: plan.migrationId, idempotent: false };
  }
  try {
    if ((await lstat(directory)).isDirectory()) {
      throw new PaperflowError("MIGRATION_CONFLICT", `Migration directory exists without a journal: ${directory}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const journalWrites: Array<MigrationJournal["writes"][number]> = [];
  for (let index = 0; index < writes.length; index += 1) {
    const write = writes[index] as PlannedWrite;
    const output = `outputs/${index}.bin`;
    let preimage: string | undefined;
    if (write.before) {
      preimage = `preimages/${index}.bin`;
    }
    journalWrites.push({
      path: write.relativePath,
      beforeSha256: write.before ? sha256(write.before) : null,
      afterSha256: sha256(write.after),
      ...(preimage ? { preimage } : {}),
      output,
      applied: false,
    });
  }
  const journal: MigrationJournal = {
    schema: MIGRATION_SCHEMA,
    migrationId: plan.migrationId,
    status: "incomplete",
    startedAt: new Date().toISOString(),
    pack: plan.pack,
    consumed: plan.consumed,
    legacyImport: plan.legacyImport,
    writes: journalWrites,
  };
  await mkdir(migrations, { recursive: true });
  const staging = path.join(migrations, `.${plan.migrationId}.${randomUUID()}.tmp`);
  try {
    await mkdir(path.join(staging, "preimages"), { recursive: true });
    await mkdir(path.join(staging, "outputs"), { recursive: true });
    for (let index = 0; index < writes.length; index += 1) {
      const write = writes[index] as PlannedWrite;
      const journalWrite = journalWrites[index] as MigrationJournal["writes"][number];
      await writeFile(path.join(staging, journalWrite.output), write.after, { flag: "wx" });
      if (journalWrite.preimage) {
        await writeFile(path.join(staging, journalWrite.preimage), write.before as Buffer, { flag: "wx" });
      }
    }
    await writeJournal(path.join(staging, "journal.json"), journal);
    await options.faultInjection?.("before-journal-publish");
    await rename(staging, directory);
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    if (["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      const concurrent = await bytesIfFile(journalFile);
      if (concurrent) {
        const concurrentJournal = JSON.parse(concurrent.toString("utf8")) as MigrationJournal;
        if (concurrentJournal.status === "success") {
          await validateJournalInputs(plan.root, concurrentJournal);
          return { migrationId: plan.migrationId, idempotent: true };
        }
        await executeJournal(journalFile, plan.root, packRoot, concurrentJournal, options.faultInjection);
        return { migrationId: plan.migrationId, idempotent: false };
      }
    }
    throw error;
  }
  await executeJournal(journalFile, plan.root, packRoot, journal, options.faultInjection);
  return { migrationId: plan.migrationId, idempotent: false };
}

export async function findIncompleteMigrations(rootInput: string): Promise<readonly { readonly migrationId: string; readonly journalFile: string; readonly lastError?: string }[]> {
  const root = path.resolve(rootInput);
  const directory = migrationRoot(root);
  await assertRuntimePathSafe(root, directory);
  let entries: string[];
  try { entries = await readdir(directory); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const values = [];
  for (const entry of entries.sort()) {
    const journalFile = path.join(directory, entry, "journal.json");
    const bytes = await bytesIfFile(journalFile);
    if (!bytes) continue;
    const journal = JSON.parse(bytes.toString("utf8")) as MigrationJournal;
    if (journal.schema === MIGRATION_SCHEMA && journal.status === "incomplete") {
      values.push({ migrationId: journal.migrationId, journalFile, ...(journal.lastError ? { lastError: journal.lastError } : {}) });
    }
  }
  return values;
}

export async function resumeIncompleteMigration(
  rootInput: string,
  packRootInput: string,
  options: ApplyMigrationOptions = {},
): Promise<{ readonly migrationId: string } | null> {
  const incomplete = await findIncompleteMigrations(rootInput);
  if (incomplete.length === 0) return null;
  if (incomplete.length > 1) throw new PaperflowError("MIGRATION_CONFLICT", "Multiple incomplete migrations require manual inspection");
  const selected = incomplete[0] as typeof incomplete[number];
  const journal = JSON.parse((await readFile(selected.journalFile, "utf8"))) as MigrationJournal;
  const root = await realpath(path.resolve(rootInput));
  const packRoot = path.resolve(packRootInput);
  if (journal.schema !== MIGRATION_SCHEMA || journal.migrationId !== selected.migrationId) {
    throw new PaperflowError("MIGRATION_CONFLICT", "Incomplete migration journal identity does not match the workspace");
  }
  await exactJournalPack(packRoot, journal);
  await withMigrationLock(root, journal.migrationId, () =>
    executeJournal(selected.journalFile, root, packRoot, journal, options.faultInjection));
  return { migrationId: selected.migrationId };
}
