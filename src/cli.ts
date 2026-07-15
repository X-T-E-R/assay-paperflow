#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Command } from "commander";

import { freshInit } from "./bootstrap.js";
import {
  addClaim,
  importClaims,
  linkClaim,
  loadClaims,
  parseClaimStatus,
  traceClaims,
  updateClaim,
  verifyClaim,
  type ClaimRecord,
} from "./claims.js";
import { PaperflowError } from "./errors.js";
import { intakePackage } from "./intake.js";
import { workspaceSkillDoctor } from "./lifecycle-doctor.js";
import { loadRuntimeConfig } from "./runtime/config.js";
import {
  discoverProviders,
  standaloneHostSnapshot,
  standardSkillRoots,
  validateHostSnapshot,
} from "./runtime/discovery.js";
import { doctorExitCode, renderDoctorHuman, runDoctor } from "./runtime/doctor.js";
import { captureG3StageEntryCheckpoint, runG3EvidenceGate, runG6EvidenceGate, type G6SemanticInput } from "./runtime/evidence-runner.js";
import {
  resolutionPlanFingerprint,
  readProviderLock,
  validatePostStartReboundCandidate,
  writeProviderLockAtomic,
} from "./runtime/lock.js";
import { loadPackProviderPlan } from "./runtime/pack.js";
import { loadExactWorkflowPack } from "./runtime/pack.js";
import { resolveProviders } from "./runtime/resolve.js";
import {
  compactRunContext,
  listRunIds,
  resumeRun,
  writeActiveRunPointer,
} from "./runtime/run-context.js";
import type { HashedRef, Revision, StageEntryRoute } from "./runtime/run-events.js";
import { createRun, decodeWorkStartedView, loadRun, mutateRun, type RunMutationCommand } from "./runtime/run-state.js";
import {
  evaluatorMutationAuthority,
  loadInjectedRunAuthority,
  loadInjectedWorkStartAuthority,
  type RunAuthorityAdapter,
} from "./runtime/run-evaluator.js";
import { createEvidenceRunAuthorityAdapter } from "./runtime/receipts.js";
import type { DiscoveryContext, HostCapabilitySnapshot, ResolutionPlan } from "./runtime/types.js";
import { isRecord } from "./runtime/internal.js";
import {
  backfillPaperSearchRun,
  inspectPaperSearchRun,
  listMountedPaperSearchRuns,
  loadPaperSearchValue,
  readMountedPaperSearchRun,
  type SearchRunInspection,
} from "./search-runs.js";
import { collectStatus } from "./status.js";
import {
  applyWorkspaceSkillUnwire,
  applyWorkspaceSkillWiring,
  planWorkspaceSkillUnwire,
  planWorkspaceSkillWiring,
  type InstalledSkillRoot,
  type WorkspaceSkillWiringPlan,
} from "./workspace-skill-wiring.js";
import { loadConfig, requireWorkspaceRoot, resolveRole } from "./workspace.js";

interface RootOption {
  readonly root?: string;
}

interface ProviderRuntimeOptions extends RootOption {
  readonly packRoot: string;
  readonly hostSnapshot?: string;
  readonly skillRoot?: string[];
}

interface ProgramState {
  exitCode: number;
}

export interface CliRuntimeAdapters {
  readonly runAuthority?: RunAuthorityAdapter;
}

interface RevisionOptions extends RootOption {
  readonly run: string;
  readonly expectedRevision: string;
}

function revision(options: RevisionOptions): Revision {
  let value: unknown;
  try { value = JSON.parse(options.expectedRevision) as unknown; } catch {
    throw new PaperflowError("STATE_CONFLICT", "--expected-revision must be JSON {seq,event_id}");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PaperflowError("STATE_CONFLICT", "--expected-revision must be an object");
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "event_id,seq" || !Number.isSafeInteger(record.seq) || (record.seq as number) < 1 || typeof record.event_id !== "string") {
    throw new PaperflowError("STATE_CONFLICT", "--expected-revision must contain only positive seq and event_id");
  }
  return { seq: record.seq as number, event_id: record.event_id };
}

function ref(pathValue: string | undefined, hash: string | undefined, label: string): HashedRef | undefined {
  if (pathValue === undefined && hash === undefined) return undefined;
  if (!pathValue || !hash) throw new PaperflowError("INVALID_RUN_EVENT", `${label} requires both path and sha256`);
  return { path: pathValue, sha256: hash };
}

async function runMutation(
  options: RevisionOptions,
  command: RunMutationCommand,
  adapter?: RunAuthorityAdapter,
): Promise<void> {
  const root = await workspaceRoot(options);
  const evidenceDependent =
    command.kind === "stage.completed" ||
    (command.kind === "stage.blocked" && command.data.receipt !== undefined) ||
    (command.kind === "stage.entered" && (
      command.data.stage_id === "S8" ||
      command.data.route.kind === "repair" ||
      command.data.route.kind === "invalidation"
    ));
  let authority;
  if (evidenceDependent) {
    const loaded = await loadRun(root, options.run);
    const view = await loadInjectedRunAuthority(adapter, {
      root,
      run_id: options.run,
      revision: loaded.history.revision,
      purpose: "mutation",
    });
    authority = evaluatorMutationAuthority(loaded.pack, view);
  }
  const result = await mutateRun(root, options.run, revision(options), command, {
    ...(authority ? { authority } : {}),
  });
  if (command.kind === "stage.entered" && command.data.stage_id === "S3") {
    const entered = (await loadRun(root, options.run)).history.current;
    if (!entered || entered.stage_id !== "S3") throw new PaperflowError("INVALID_RUN_STATE", "S3 entry was not materialized");
    await captureG3StageEntryCheckpoint(root, options.run, entered.round);
  }
  console.log(JSON.stringify({ event: result.event, revision: result.history.revision, idempotent: result.idempotent }, null, 2));
}

async function readJsonFile<T>(file: string, label: string): Promise<T> {
  try {
    return JSON.parse(await readFile(path.resolve(file), "utf8")) as T;
  } catch (error) {
    throw new PaperflowError("INVALID_CONFIG", `Cannot read ${label}: ${file}`, { cause: String(error) });
  }
}

async function workspaceRoot(options: RootOption): Promise<string> {
  return requireWorkspaceRoot(options.root ?? process.cwd());
}

async function runtimeDiscoveryContext(
  root: string,
  options: ProviderRuntimeOptions,
): Promise<DiscoveryContext> {
  let host: HostCapabilitySnapshot = standaloneHostSnapshot();
  if (options.hostSnapshot) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(path.resolve(options.hostSnapshot), "utf8")) as unknown;
    } catch (error) {
      throw new PaperflowError("INVALID_CONFIG", `Cannot read host snapshot: ${options.hostSnapshot}`, {
        cause: String(error),
      });
    }
    host = parsed as HostCapabilitySnapshot;
    try {
      validateHostSnapshot(host);
    } catch (error) {
      if (error instanceof PaperflowError) throw error;
      throw new PaperflowError("INVALID_CONFIG", `Invalid host snapshot: ${String(error)}`);
    }
  }
  return {
    host,
    skillRoots:
      options.skillRoot?.map((entry, index) => ({
        path: path.resolve(entry),
        source: `cli-skill-root-${index + 1}`,
      })) ?? standardSkillRoots(root),
  };
}

function collectOption(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function installedSkillRoots(root: string, explicit?: readonly string[]): readonly InstalledSkillRoot[] {
  if (explicit?.length) {
    return explicit.map((entry, index) => ({
      path: path.resolve(entry),
      source: `cli-skill-root-${index + 1}`,
    }));
  }
  return standardSkillRoots(root).filter((entry) => entry.source.startsWith("user-"));
}

function renderWorkspaceSkillPlan(plan: WorkspaceSkillWiringPlan): string {
  const lines = [
    `${plan.operation}: ${plan.workspaceRoot}`,
    `registry: ${plan.registryFile}`,
  ];
  for (const artifact of plan.artifacts) {
    lines.push(`${artifact.providerId}: ${artifact.classification} -> ${artifact.action}`);
  }
  for (const conflict of plan.conflicts) lines.push(`conflict: ${conflict.providerId} ${conflict.code}`);
  if (plan.artifacts.length === 0) lines.push("no currently discoverable Agent Skill providers to project");
  return lines.join("\n");
}

function workspaceSkillError(error: unknown): PaperflowError {
  if (error instanceof PaperflowError) return error;
  return new PaperflowError(
    "WORKSPACE_SKILL_WIRING_FAILED",
    error instanceof Error ? error.message : String(error),
  );
}

/** Parse repeated `key=value` pairs into an extension-field object. */
function parseMetaPairs(pairs: readonly string[]): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq <= 0) {
      throw new PaperflowError("INVALID_CLAIM", `--meta expects key=value, got '${pair}'`);
    }
    meta[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
  return meta;
}

function truncate(value: string, width: number): string {
  return value.length <= width ? value : `${value.slice(0, width - 1)}…`;
}

function renderClaimsTable(claims: readonly ClaimRecord[]): string {
  const headers = ["id", "claim", "status", "verdict", "confidence", "evidence"];
  const rows = claims.map((record) => [
    record.id,
    truncate(record.claim, 48),
    record.status,
    typeof record.verdict === "string" ? record.verdict : "-",
    typeof record.confidence === "string" ? record.confidence : "-",
    String(record.sources.length + record.artifacts.length),
  ]);
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => (row[column] ?? "").length)),
  );
  const line = (cells: readonly string[]): string =>
    cells.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join("  ");
  return [line(headers), line(widths.map((width) => "-".repeat(width))), ...rows.map(line)].join(
    "\n",
  );
}

function renderSearchInspection(inspection: SearchRunInspection): string {
  const header = `Paper Search ${inspection.source.tool}: ${inspection.count} candidate${inspection.count === 1 ? "" : "s"}`;
  const candidates = inspection.candidates.map((candidate) => {
    const date = candidate.item.date ?? candidate.item.issue_date ?? candidate.item.filing_date;
    return `[${candidate.index}] ${candidate.item.title} — ${candidate.provider}${date ? ` (${date})` : ""}`;
  });
  return [header, ...candidates].join("\n");
}

function buildProgram(state: ProgramState, integrations: CliRuntimeAdapters): Command {
  const program = new Command();
  program
    .name("paperflow")
    .description(
      "Integrity toolkit for Paperflow research workspaces (Assay archetype: paperflow). " +
        "Structure lifecycle belongs to the assay CLI; this tool guards intake quarantine, " +
        "the claims ledger, mounted search history, and path roles.",
    )
    .version("0.1.0");

  program
    .command("init")
    .description("Create a fresh AI4S-enabled Paperflow workspace through Assay")
    .argument("<destination>", "absent destination path")
    .requiredOption("--name <name>", "project name")
    .requiredOption("--pack-root <dir>", "exact installed AI4S workflow pack root")
    .option("--assay-cli <path>", "Assay public CLI executable or assay.mjs", process.env.PAPERFLOW_ASSAY_CLI ?? "assay")
    .option("--skill-root <dir>", "installed Agent Skill root (repeatable)", collectOption, [])
    .option("--no-wire-skills", "do not expose installed Agent Skills in the new workspace")
    .option("--dry-run", "validate and print the plan without writes")
    .action(async (destination: string, options: { name: string; packRoot: string; assayCli: string; skillRoot: string[]; wireSkills: boolean; dryRun?: boolean }) => {
      const result = await freshInit({
        destination,
        name: options.name,
        packRoot: options.packRoot,
        assayCli: options.assayCli,
        skillRoots: installedSkillRoots(path.resolve(destination), options.skillRoot),
        wireSkills: options.wireSkills,
        ...(options.dryRun ? { dryRun: true } : {}),
      });
      console.log(JSON.stringify(result, null, 2));
    });

  const skills = program
    .command("skills")
    .description("Manage workspace-local projections of installed Agent Skills");

  skills
    .command("wire")
    .description("Preview or apply managed workspace Agent Skill links")
    .requiredOption("--root <dir>", "Paperflow workspace root")
    .requiredOption("--pack-root <dir>", "exact installed workflow pack root")
    .option("--skill-root <dir>", "installed Agent Skill root (repeatable)", collectOption, [])
    .option("--apply", "apply the validated plan")
    .option("--repair-managed", "repair registry-proven broken managed links")
    .option("--json", "output JSON")
    .action(async (options: { root: string; packRoot: string; skillRoot: string[]; apply?: boolean; repairManaged?: boolean; json?: boolean }) => {
      try {
        const root = path.resolve(options.root);
        const packPlan = await loadPackProviderPlan(options.packRoot);
        const plan = await planWorkspaceSkillWiring({
          workspaceRoot: root,
          packPlan,
          installedSkillRoots: installedSkillRoots(root, options.skillRoot),
          ...(options.repairManaged ? { repairManaged: true } : {}),
        });
        if (plan.conflicts.length > 0) {
          console.log(options.json ? JSON.stringify({ plan, apply: null }, null, 2) : renderWorkspaceSkillPlan(plan));
          state.exitCode = 1;
          return;
        }
        const applied = options.apply ? await applyWorkspaceSkillWiring(plan) : null;
        console.log(options.json
          ? JSON.stringify({ plan, apply: applied }, null, 2)
          : `${renderWorkspaceSkillPlan(plan)}${applied ? `\napplied: ${applied.changed.length} changed` : "\nplan only; pass --apply to write"}`);
      } catch (error) {
        throw workspaceSkillError(error);
      }
    });

  skills
    .command("unwire")
    .description("Preview or remove clean registry-proven workspace skill links")
    .requiredOption("--root <dir>", "Paperflow workspace root")
    .option("--apply", "apply the validated removal plan")
    .option("--json", "output JSON")
    .action(async (options: { root: string; apply?: boolean; json?: boolean }) => {
      try {
        const plan = await planWorkspaceSkillUnwire(path.resolve(options.root));
        const applied = options.apply ? await applyWorkspaceSkillUnwire(plan) : null;
        console.log(options.json
          ? JSON.stringify({ plan, apply: applied }, null, 2)
          : `${renderWorkspaceSkillPlan(plan)}${applied ? `\napplied: ${applied.changed.length} changed` : "\nplan only; pass --apply to write"}`);
        if (plan.conflicts.length > 0) state.exitCode = 1;
      } catch (error) {
        throw workspaceSkillError(error);
      }
    });

  skills
    .command("doctor")
    .description("Read-only workspace skill ownership and provider discovery diagnostics")
    .requiredOption("--root <dir>", "Paperflow workspace root")
    .requiredOption("--pack-root <dir>", "exact installed workflow pack root")
    .option("--skill-root <dir>", "installed Agent Skill root (repeatable)", collectOption, [])
    .option("--json", "output JSON")
    .action(async (options: { root: string; packRoot: string; skillRoot: string[]; json?: boolean }) => {
      try {
        const root = path.resolve(options.root);
        const report = await workspaceSkillDoctor({
          workspaceRoot: root,
          packPlan: await loadPackProviderPlan(options.packRoot),
          installedSkillRoots: installedSkillRoots(root, options.skillRoot),
        });
        console.log(options.json
          ? JSON.stringify(report, null, 2)
          : report.diagnostics.map((item) => `${item.severity.toUpperCase()} ${item.code}: ${item.summary}`).join("\n"));
        if (report.diagnostics.some((item) => item.severity === "error")) state.exitCode = 1;
      } catch (error) {
        throw workspaceSkillError(error);
      }
    });

  program
    .command("intake")
    .description("Quarantine an AI-generated package (zip or directory) under inbox/ai-packages")
    .argument("<source>", "path to a .zip archive or a directory")
    .option("--label <label>", "short label for the intake directory")
    .option("--root <dir>", "workspace root (default: discovered from cwd)")
    .action(async (source: string, options: { label?: string } & RootOption) => {
      const root = await workspaceRoot(options);
      const result = await intakePackage({
        root,
        source,
        ...(options.label !== undefined ? { label: options.label } : {}),
      });
      const flagged = result.manifest.files.filter(
        (file) => file.binary_policy === "review-binary" || file.executable,
      );
      console.log(`quarantined: ${result.intakeDir}`);
      console.log(`files: ${result.manifest.file_count} (${flagged.length} need review)`);
      console.log(`next: fill ${result.intakeDir}/claims_to_verify.md, verify, then promote.`);
    });

  const claim = program.command("claim").description("Manage the configured claims_ledger role");

  claim
    .command("add")
    .description("Record a claim, optionally linked to sources and artifacts")
    .argument("<text>", "the claim statement")
    .option("--source <ref...>", "supporting source paths or citekeys")
    .option("--artifact <ref...>", "supporting artifact paths (figures, tables, results)")
    .option("--note <note>", "free-form note")
    .option("--status <status>", "unverified | verified | rejected", "unverified")
    .option(
      "--meta <key=value...>",
      "extension fields stored on the record (e.g. verdict=partial confidence=medium)",
    )
    .option("--root <dir>", "workspace root")
    .action(
      async (
        text: string,
        options: {
          source?: string[];
          artifact?: string[];
          note?: string;
          status: string;
          meta?: string[];
        } & RootOption,
      ) => {
        const root = await workspaceRoot(options);
        const record = await addClaim(root, {
          claim: text,
          ...(options.source !== undefined ? { sources: options.source } : {}),
          ...(options.artifact !== undefined ? { artifacts: options.artifact } : {}),
          ...(options.note !== undefined ? { note: options.note } : {}),
          ...(options.meta !== undefined ? { meta: parseMetaPairs(options.meta) } : {}),
          status: parseClaimStatus(options.status),
        });
        console.log(`${record.id} [${record.status}] ${record.claim}`);
      },
    );

  claim
    .command("import")
    .description(
      "Bulk-import claims from a JSONL file: one JSON object per line with a required " +
        "'claim' string. Every row is stored unverified; incoming status, verification, " +
        "and non-locator-v1 locator values are preserved only as imported metadata. " +
        "Optional 'sources', 'artifacts', and 'notes' map to ledger fields; other keys " +
        "remain extension fields (verdict, confidence, ...). " +
        "Ids are assigned by the ledger (an incoming 'id' is preserved as 'imported_id'); " +
        "lines whose claim text matches an existing claim are skipped. Markdown tables are " +
        "not parsed - convert them to JSONL first.",
    )
    .argument("<file>", "path to a JSONL file")
    .option("--root <dir>", "workspace root")
    .action(async (file: string, options: RootOption) => {
      const root = await workspaceRoot(options);
      let raw: string;
      try {
        raw = await readFile(path.resolve(file), "utf8");
      } catch {
        throw new PaperflowError("NOT_FOUND", `cannot read import file: ${file}`);
      }
      const result = await importClaims(root, raw);
      for (const record of result.added) {
        console.log(`${record.id} [${record.status}] ${record.claim}`);
      }
      for (const skip of result.skipped) {
        console.log(`skipped line ${skip.line} (duplicate of ${skip.duplicateOf}): ${skip.claim}`);
      }
      console.log(`imported ${result.added.length}, skipped ${result.skipped.length} duplicates`);
    });

  claim
    .command("link")
    .description("Attach sources or artifacts to an existing claim")
    .argument("<id>", "claim id, e.g. CLM-0001")
    .option("--source <ref...>", "source paths or citekeys")
    .option("--artifact <ref...>", "artifact paths")
    .option("--root <dir>", "workspace root")
    .action(
      async (id: string, options: { source?: string[]; artifact?: string[] } & RootOption) => {
        const root = await workspaceRoot(options);
        const record = await linkClaim(root, id, {
          ...(options.source !== undefined ? { sources: options.source } : {}),
          ...(options.artifact !== undefined ? { artifacts: options.artifact } : {}),
        });
        console.log(
          `${record.id} sources=[${record.sources.join(", ")}] artifacts=[${record.artifacts.join(", ")}]`,
        );
      },
    );

  claim
    .command("update")
    .description("Update a claim statement, note, or extension fields")
    .argument("<id>", "claim id, e.g. CLM-0001")
    .option("--text <text>", "replacement claim statement")
    .option("--note <note>", "append a note")
    .option("--meta <key=value...>", "extension fields to merge onto the record")
    .option("--root <dir>", "workspace root")
    .action(
      async (
        id: string,
        options: { text?: string; note?: string; meta?: string[] } & RootOption,
      ) => {
        const root = await workspaceRoot(options);
        const record = await updateClaim(root, id, {
          ...(options.text !== undefined ? { claim: options.text } : {}),
          ...(options.note !== undefined ? { note: options.note } : {}),
          ...(options.meta !== undefined ? { meta: parseMetaPairs(options.meta) } : {}),
        });
        console.log(`${record.id} [${record.status}] ${record.claim}`);
      },
    );

  claim
    .command("verify")
    .description("Set claim verification status; verified requires at least one link")
    .argument("<id>", "claim id")
    .option("--status <status>", "unverified | verified | rejected", "verified")
    .option("--note <note>", "verification note")
    .option("--root <dir>", "workspace root")
    .action(async (id: string, options: { status: string; note?: string } & RootOption) => {
      const root = await workspaceRoot(options);
      const record = await verifyClaim(root, id, {
        status: parseClaimStatus(options.status),
        ...(options.note !== undefined ? { note: options.note } : {}),
      });
      console.log(`${record.id} [${record.status}] ${record.claim}`);
    });

  claim
    .command("list")
    .description("List claims")
    .option("--status <status>", "filter: unverified | verified | rejected")
    .option("--json", "output JSON")
    .option("--format <format>", "output format: default | table")
    .option("--root <dir>", "workspace root")
    .action(
      async (options: { status?: string; json?: boolean; format?: string } & RootOption) => {
        const root = await workspaceRoot(options);
        let claims = await loadClaims(root);
        if (options.status) {
          const status = parseClaimStatus(options.status);
          claims = claims.filter((record) => record.status === status);
        }
        if (options.json) {
          console.log(JSON.stringify(claims, null, 2));
          return;
        }
        if (claims.length === 0) {
          console.log("no claims recorded");
          return;
        }
        if (options.format === "table") {
          console.log(renderClaimsTable(claims));
          return;
        }
        for (const record of claims) {
          console.log(`${record.id} [${record.status}] ${record.claim}`);
          if (record.sources.length > 0) console.log(`  sources: ${record.sources.join(", ")}`);
          if (record.artifacts.length > 0)
            console.log(`  artifacts: ${record.artifacts.join(", ")}`);
        }
      },
    );

  claim
    .command("trace")
    .description("Find claims touching a source, artifact, or claim id")
    .argument("<reference>", "path fragment or claim id")
    .option("--root <dir>", "workspace root")
    .action(async (reference: string, options: RootOption) => {
      const root = await workspaceRoot(options);
      const claims = await traceClaims(root, reference);
      if (claims.length === 0) {
        console.log(`no claims trace to: ${reference}`);
        return;
      }
      for (const record of claims) {
        console.log(`${record.id} [${record.status}] ${record.claim}`);
        console.log(`  sources: ${record.sources.join(", ") || "-"}`);
        console.log(`  artifacts: ${record.artifacts.join(", ") || "-"}`);
      }
    });

  const search = program
    .command("search")
    .description("Read Paper Search durable runs mounted through the search_runs role");

  search
    .command("history")
    .description("List compact mounted search/lookup run headers")
    .option("--limit <n>", "maximum headers (1-200)", "20")
    .option("--json", "output machine-readable JSON")
    .option("--root <dir>", "workspace root")
    .action(async (options: RootOption & { limit: string; json?: boolean }) => {
      if (!/^[1-9][0-9]*$/u.test(options.limit)) throw new PaperflowError("SEARCH_RUN_INVALID", "--limit must be an integer from 1 to 200");
      const root = await workspaceRoot(options);
      const runs = await listMountedPaperSearchRuns(root, Number(options.limit));
      if (options.json) {
        console.log(JSON.stringify({ count: runs.length, runs }, null, 2));
        return;
      }
      if (runs.length === 0) console.log("no mounted Paper Search runs");
      for (const run of runs) console.log(`${run.run_id} [${run.status}] ${run.tool}${run.query ? ` — ${run.query}` : ""}${run.candidate_count === undefined ? "" : ` (${run.candidate_count})`}`);
    });

  search
    .command("show")
    .description("Read one validated mounted Paper Search durable run")
    .argument("<run-id>", "portable Paper Search run id")
    .option("--json", "output machine-readable JSON")
    .option("--root <dir>", "workspace root")
    .action(async (runId: string, options: RootOption & { json?: boolean }) => {
      const run = await readMountedPaperSearchRun(await workspaceRoot(options), runId);
      if (options.json) {
        console.log(JSON.stringify({ run }, null, 2));
        return;
      }
      const tool = isRecord(run.request) && typeof run.request.tool === "string" ? run.request.tool : run.kind;
      console.log(`${run.runId} [${run.status}] ${tool}`);
      console.log(`started: ${run.startedAt}; updated: ${run.updatedAt}`);
    });

  search
    .command("candidates")
    .description("Flatten candidates from one completed mounted search run")
    .argument("<run-id>", "portable Paper Search run id")
    .option("--json", "output machine-readable JSON")
    .option("--root <dir>", "workspace root")
    .action(async (runId: string, options: RootOption & { json?: boolean }) => {
      const inspection = inspectPaperSearchRun(await readMountedPaperSearchRun(await workspaceRoot(options), runId));
      console.log(options.json ? JSON.stringify(inspection, null, 2) : renderSearchInspection(inspection));
    });

  search
    .command("backfill")
    .description("Legacy one-time adoption of an exported durable Paper Search run")
    .option("--run <run-id>", "legacy lookup through 'paper-search runs show'")
    .option("--input <json-file-or->", "run-show envelope or exported durable run ('-' for stdin)")
    .option("--paper-search <entrypoint>", "explicit Paper Search executable or JavaScript entrypoint")
    .option("--dry-run", "validate the mounted destination without writing")
    .option("--json", "output machine-readable JSON")
    .option("--root <dir>", "workspace root")
    .action(async (options: RootOption & { run?: string; input?: string; paperSearch?: string; dryRun?: boolean; json?: boolean }) => {
      const root = await workspaceRoot(options);
      const value = await loadPaperSearchValue({
        ...(options.run === undefined ? {} : { runId: options.run }),
        ...(options.input === undefined ? {} : { input: options.input }),
        ...(options.paperSearch === undefined ? {} : { paperSearch: options.paperSearch }),
      });
      const result = await backfillPaperSearchRun(root, value, options.dryRun ? { dryRun: true } : {});
      if (options.json) {
        console.log(JSON.stringify({
          run_id: result.run.runId,
          path: result.path,
          changed: result.changed,
          idempotent: result.idempotent,
          dry_run: result.dry_run,
        }, null, 2));
        return;
      }
      const state = result.dry_run ? (result.idempotent ? "dry-run: already mounted" : "dry-run: would backfill") : (result.changed ? "backfilled" : "already mounted");
      console.log(`${state} ${result.run.runId} -> ${result.path}`);
    });

  const paths = program.command("paths").description("Resolve semantic path roles from paperflow.yaml");

  paths
    .command("list")
    .description("List all path roles")
    .option("--root <dir>", "workspace root")
    .action(async (options: RootOption) => {
      const root = await workspaceRoot(options);
      const config = await loadConfig(root);
      for (const [role, value] of Object.entries(config.roles).sort()) {
        console.log(`${role} -> ${value}`);
      }
    });

  paths
    .command("resolve")
    .description("Print the absolute path for a role")
    .argument("<role>", "role name, e.g. bibliography")
    .option("--root <dir>", "workspace root")
    .action(async (role: string, options: RootOption) => {
      const root = await workspaceRoot(options);
      console.log(await resolveRole(root, role));
    });

  program
    .command("status")
    .description("Report intake/claims health for this workspace")
    .option("--run <id>", "explicit run id")
    .option("--all", "include bounded summaries for all runs")
    .option("--json", "output JSON")
    .option("--root <dir>", "workspace root")
    .action(async (options: { json?: boolean; run?: string; all?: boolean } & RootOption) => {
      const root = await workspaceRoot(options);
      const status = await collectStatus(root, {
        ...(options.run ? { runId: options.run } : {}),
        ...(options.all ? { all: true } : {}),
      }, integrations.runAuthority);
      if (options.json) {
        console.log(JSON.stringify(status, null, 2));
        return;
      }
      console.log(`workspace: ${root}`);
      console.log(
        `quarantined packages: ${status.quarantinedPackages.length}${
          status.quarantinedPackages.length > 0 ? ` (${status.quarantinedPackages.join(", ")})` : ""
        }`,
      );
      console.log(
        `claims: ${status.claims.total} total, ${status.claims.unverified} unverified, ` +
          `${status.claims.verified} verified, ${status.claims.rejected} rejected`,
      );
      console.log(`runs: ${status.runtime.runs.total} total, ${status.runtime.runs.resumable} resumable; selection=${status.runtime.selection}`);
      if (status.runtime.selected_run) console.log(`selected run: ${status.runtime.selected_run.run_id} @ ${status.runtime.selected_run.revision.seq}/${status.runtime.selected_run.revision.event_id}`);
    });

  const run = program.command("run").description("Manage explicit durable Paperflow runs");
  run
    .command("create")
    .requiredOption("--pack-root <dir>", "exact workflow pack root")
    .requiredOption("--goal <text>", "frozen run goal")
    .requiredOption("--deliverable <text>", "frozen deliverable")
    .requiredOption("--initial-stage <id>", "initial stage id")
    .option("--context-profile <id>", "pack context profile", "compact-v1")
    .option("--venue <text>")
    .option("--language <text>")
    .option("--format <text>")
    .option("--predecessor <run-id>")
    .option("--activate", "select the created run")
    .option("--root <dir>", "workspace root")
    .action(async (options: RootOption & { packRoot: string; goal: string; deliverable: string; initialStage: `S${number}`; contextProfile: string; venue?: string; language?: string; format?: string; predecessor?: string; activate?: boolean }) => {
      const root = await workspaceRoot(options);
      const result = await createRun(root, await loadExactWorkflowPack(options.packRoot), {
        goal: options.goal,
        deliverable: options.deliverable,
        venue: options.venue ?? null,
        language: options.language ?? null,
        format: options.format ?? null,
        context_profile_id: options.contextProfile,
        initial_stage_id: options.initialStage,
        ...(options.predecessor ? { predecessor_run_id: options.predecessor } : {}),
        ...(options.activate ? { activate: true } : {}),
      });
      if (options.initialStage === "S3") await captureG3StageEntryCheckpoint(root, result.run_id, 1);
      console.log(JSON.stringify({ run_id: result.run_id, revision: result.history.revision }, null, 2));
    });

  run.command("list").option("--root <dir>", "workspace root").action(async (options: RootOption) => {
    const root = await workspaceRoot(options);
    for (const id of await listRunIds(root)) {
      const loaded = await loadRun(root, id);
      console.log(`${id}  ${loaded.history.lifecycle}  ${loaded.history.revision.seq}/${loaded.history.revision.event_id}`);
    }
  });

  run.command("activate").argument("<run-id>").option("--root <dir>", "workspace root").action(async (runId: string, options: RootOption) => {
    const root = await workspaceRoot(options);
    await writeActiveRunPointer(root, runId);
    console.log(`active run: ${runId}`);
  });

  const mutationOptions = (command: Command): Command => command
    .requiredOption("--run <id>", "explicit run id")
    .requiredOption("--expected-revision <json>", "full expected revision {seq,event_id}")
    .option("--root <dir>", "workspace root");

  mutationOptions(run.command("enter"))
    .requiredOption("--stage <id>", "target stage")
    .requiredOption("--route <kind>", "initial | forward | declared-reentry | repair | invalidation")
    .option("--capability <id...>", "sorted capability ids")
    .option("--route-id <id>")
    .option("--blocked-event-id <id>")
    .option("--receipt <path>")
    .option("--receipt-sha <sha256>")
    .option("--failed-check <id...>")
    .option("--rule-id <id>")
    .option("--evidence <path>")
    .option("--evidence-sha <sha256>")
    .action(async (options: RevisionOptions & { stage: `S${number}`; route: string; capability?: string[]; routeId?: string; blockedEventId?: string; receipt?: string; receiptSha?: string; failedCheck?: string[]; ruleId?: string; evidence?: string; evidenceSha?: string }) => {
      let route: StageEntryRoute;
      switch (options.route) {
        case "initial": route = { kind: "initial" }; break;
        case "forward": route = { kind: "forward" }; break;
        case "declared-reentry":
          if (!options.routeId) throw new PaperflowError("INVALID_RUN_EVENT", "declared-reentry requires --route-id");
          route = { kind: "declared-reentry", route_id: options.routeId }; break;
        case "repair": {
          const receipt = ref(options.receipt, options.receiptSha, "repair receipt");
          if (!options.blockedEventId || !receipt || !options.failedCheck?.length) throw new PaperflowError("INVALID_RUN_EVENT", "repair requires blocked event, receipt and failed checks");
          route = { kind: "repair", blocked_event_id: options.blockedEventId, receipt, failed_check_ids: [...options.failedCheck].sort() }; break;
        }
        case "invalidation": {
          const evidence = ref(options.evidence, options.evidenceSha, "invalidation evidence");
          if (!options.ruleId || !evidence) throw new PaperflowError("INVALID_RUN_EVENT", "invalidation requires rule and evidence");
          route = { kind: "invalidation", rule_id: options.ruleId, evidence }; break;
        }
        default: throw new PaperflowError("INVALID_RUN_EVENT", `Unknown entry route: ${options.route}`);
      }
      await runMutation(options, { kind: "stage.entered", actor: "user", data: { stage_id: options.stage, capability_ids: [...(options.capability ?? [])].sort(), route } }, integrations.runAuthority);
    });

  mutationOptions(run.command("skip")).requiredOption("--reason <text>").action(async (options: RevisionOptions & { reason: string }) => {
    await runMutation(options, { kind: "stage.skipped", actor: "user", data: { reason: options.reason } }, integrations.runAuthority);
  });
  mutationOptions(run.command("block"))
    .requiredOption("--code <code>")
    .option("--receipt <path>").option("--receipt-sha <sha256>")
    .action(async (options: RevisionOptions & { code: string; receipt?: string; receiptSha?: string }) => {
      const receipt = ref(options.receipt, options.receiptSha, "block receipt");
      await runMutation(options, { kind: "stage.blocked", actor: "user", data: { blocker_code: options.code, ...(receipt ? { receipt } : {}) } }, integrations.runAuthority);
    });
  mutationOptions(run.command("complete"))
    .option("--receipt <path>").option("--receipt-sha <sha256>")
    .option("--output <path>").option("--output-sha <sha256>")
    .action(async (options: RevisionOptions & { receipt?: string; receiptSha?: string; output?: string; outputSha?: string }) => {
      const receipt = ref(options.receipt, options.receiptSha, "completion receipt");
      const output = ref(options.output, options.outputSha, "output authority");
      await runMutation(options, { kind: "stage.completed", actor: "user", data: { ...(receipt ? { receipt } : {}), ...(output ? { output_authority: output } : {}) } }, integrations.runAuthority);
    });
  mutationOptions(run.command("authorize-fallback"))
    .requiredOption("--capability <id>").requiredOption("--authorizer <text>").requiredOption("--reason <text>")
    .action(async (options: RevisionOptions & { capability: string; authorizer: string; reason: string }) => {
      await runMutation(options, { kind: "fallback.authorized", actor: "user", data: { capability_id: options.capability, authorized_by: options.authorizer, reason: options.reason } }, integrations.runAuthority);
    });
  mutationOptions(run.command("use-fallback"))
    .requiredOption("--capability <id>").requiredOption("--authorization-event-id <id>")
    .action(async (options: RevisionOptions & { capability: string; authorizationEventId: string }) => {
      await runMutation(options, { kind: "fallback.used", actor: "agent", data: { capability_id: options.capability, authorization_event_id: options.authorizationEventId } }, integrations.runAuthority);
    });
  mutationOptions(run.command("rebound-provider"))
    .requiredOption("--capability <id>")
    .requiredOption("--old-provider <id>")
    .requiredOption("--new-provider <id>")
    .requiredOption("--candidate-fingerprint <sha256>")
    .requiredOption("--candidate-plan <file>", "pure provider resolution plan JSON")
    .requiredOption("--authorizer <text>")
    .requiredOption("--reason <text>")
    .action(async (options: RevisionOptions & { capability: string; oldProvider: string; newProvider: string; candidateFingerprint: string; candidatePlan: string; authorizer: string; reason: string }) => {
      const root = await workspaceRoot(options);
      const loaded = await loadRun(root, options.run);
      const current = loaded.history.current;
      if (!current) throw new PaperflowError("WORK_START_INVALID", "Provider rebound requires an active stage round");
      const workStart = await loadInjectedWorkStartAuthority(integrations.runAuthority, {
        root,
        run_id: options.run,
        revision: loaded.history.revision,
        stage_id: current.stage_id,
        round: current.round,
        capability_id: options.capability,
        purpose: "provider-rebound",
      });
      if (workStart.status !== "started") throw new PaperflowError("WORK_START_INVALID", "Provider rebound requires authenticated started-work authority");
      const workStarted = decodeWorkStartedView(workStart.view);
      const candidateFile = await readJsonFile<ResolutionPlan | { resolution: ResolutionPlan }>(options.candidatePlan, "candidate resolution plan");
      const candidate = "resolution" in candidateFile ? candidateFile.resolution : candidateFile;
      if (resolutionPlanFingerprint(candidate) !== options.candidateFingerprint) {
        throw new PaperflowError("PROVIDER_REBOUND_INVALID", "Candidate plan does not match --candidate-fingerprint");
      }
      const request = await validatePostStartReboundCandidate(
        root,
        candidate,
        options.capability,
        options.oldProvider,
      );
      if (
        request.newProviderId !== options.newProvider ||
        request.resolutionFingerprint !== options.candidateFingerprint
      ) {
        throw new PaperflowError(
          "PROVIDER_REBOUND_INVALID",
          "Candidate plan does not match the requested rebound binding",
        );
      }
      const result = await mutateRun(root, options.run, revision(options), {
        kind: "provider.rebound", actor: "user", data: {
          capability_id: options.capability,
          started_work_receipt: workStarted.receipt,
          old_provider_id: options.oldProvider,
          new_provider_id: options.newProvider,
          candidate_resolution_fingerprint: options.candidateFingerprint,
          authorized_by: options.authorizer,
          reason: options.reason,
        },
      }, { authority: { workStarted } });
      if (!result.reboundGrant) throw new PaperflowError("PROVIDER_REBOUND_INVALID", "Committed rebound did not produce a grant");
      try {
        const refresh = await writeProviderLockAtomic(root, candidate, {
          mode: "post-start",
          refresh: true,
          reboundGrant: result.reboundGrant,
        });
        console.log(JSON.stringify({ event: result.event, grant: result.reboundGrant, refresh, idempotent: result.idempotent }, null, 2));
      } catch (error) {
        state.exitCode = 1;
        console.log(JSON.stringify({
          event: result.event,
          grant: result.reboundGrant,
          refresh: { status: "failed", code: error instanceof PaperflowError ? error.code : "IO_ERROR", message: error instanceof Error ? error.message : String(error) },
          idempotent: result.idempotent,
        }, null, 2));
      }
    });
  mutationOptions(run.command("close"))
    .requiredOption("--status <status>", "completed | abandoned").requiredOption("--reason <text>")
    .action(async (options: RevisionOptions & { status: "completed" | "abandoned"; reason: string }) => {
      if (options.status !== "completed" && options.status !== "abandoned") throw new PaperflowError("INVALID_RUN_EVENT", "close status must be completed or abandoned");
      await runMutation(options, { kind: "run.closed", actor: "user", data: { status: options.status, reason: options.reason } }, integrations.runAuthority);
    });

  program.command("resume").option("--run <id>").option("--json").option("--root <dir>", "workspace root").action(async (options: RootOption & { run?: string; json?: boolean }) => {
    const value = await resumeRun(await workspaceRoot(options), options.run, integrations.runAuthority);
    console.log(options.json ? JSON.stringify(value, null, 2) : `${value.run_id} @ ${value.revision.seq}/${value.revision.event_id}${value.stage ? ` ${value.stage.id}#${value.stage.round}` : ""}`);
  });
  program.command("context").option("--run <id>").option("--max-bytes <n>", "UTF-8 byte budget", String(12 * 1024)).option("--json").option("--root <dir>", "workspace root").action(async (options: RootOption & { run?: string; maxBytes: string; json?: boolean }) => {
    const value = await compactRunContext(await workspaceRoot(options), options.run, integrations.runAuthority, Number.parseInt(options.maxBytes, 10));
    // Keep the serialized payload under the exact budget enforced by
    // compactRunContext; pretty-printing can exceed it after validation.
    console.log(JSON.stringify(value));
  });

  const providers = program
    .command("providers")
    .description("Inspect and explicitly resolve pack-declared local providers");

  providers
    .command("list")
    .description("Read-only inventory of pack-declared providers")
    .requiredOption("--pack-root <dir>", "explicit installed workflow pack root")
    .option("--host-snapshot <file>", "versioned machine-local host capability snapshot")
    .option("--skill-root <dir...>", "bounded skill roots (test/host integration seam)")
    .option("--json", "output JSON")
    .option("--root <dir>", "workspace root")
    .action(async (options: ProviderRuntimeOptions & { json?: boolean }) => {
      const root = await workspaceRoot(options);
      const plan = await loadPackProviderPlan(options.packRoot);
      const discovery = await discoverProviders(plan, await runtimeDiscoveryContext(root, options));
      if (options.json) {
        console.log(JSON.stringify(discovery, null, 2));
        return;
      }
      for (const item of discovery) {
        console.log(
          `${item.providerId}  ${item.adapter}  ${item.availability}  ${item.reasonCode}`,
        );
      }
    });

  providers
    .command("resolve")
    .description("Resolve an explicit slot/capability selection and optionally write the local lock")
    .requiredOption("--pack-root <dir>", "explicit installed workflow pack root")
    .option("--slot <id...>", "explicit slot ids")
    .option("--capability <id...>", "explicit capability ids")
    .option("--for-run <run-id>", "resolve selection owned by run-state (requires run-state integration)")
    .option("--host-snapshot <file>", "versioned machine-local host capability snapshot")
    .option("--skill-root <dir...>", "bounded skill roots (test/host integration seam)")
    .option("--dry-run", "preview only; never write the provider lock")
    .option("--refresh", "explicitly replace stale/corrupt local evidence")
    .option("--json", "output JSON")
    .option("--root <dir>", "workspace root")
    .action(
      async (
        options: ProviderRuntimeOptions & {
          slot?: string[];
          capability?: string[];
          forRun?: string;
          dryRun?: boolean;
          refresh?: boolean;
          json?: boolean;
        },
      ) => {
        const root = await workspaceRoot(options);
        if (options.forRun && (options.slot?.length || options.capability?.length)) {
          throw new PaperflowError("PROVIDER_SELECTION_INVALID", "--for-run cannot be combined with explicit slot/capability selection");
        }
        const selectedRun = options.forRun ? await loadRun(root, options.forRun) : undefined;
        if (selectedRun && !selectedRun.history.current) throw new PaperflowError("PROVIDER_SELECTION_REQUIRED", "Selected run has no active stage round");
        let workStartState;
        if (selectedRun?.history.current) {
          const current = selectedRun.history.current;
          workStartState = await loadInjectedWorkStartAuthority(integrations.runAuthority, {
            root,
            run_id: selectedRun.history.run_id,
            revision: selectedRun.history.revision,
            stage_id: current.stage_id,
            round: current.round,
            purpose: "provider-resolve",
          });
          if (workStartState.status === "started") {
            const view = decodeWorkStartedView(workStartState.view);
            if (view.run_id !== selectedRun.history.run_id || view.stage_id !== current.stage_id || view.round !== current.round) {
              throw new PaperflowError("WORK_START_INVALID", "Injected work-start authority is not bound to the selected active round");
            }
          }
        }
        const plan = selectedRun?.pack.providerPlan ?? await loadPackProviderPlan(options.packRoot);
        const config = await loadRuntimeConfig(root, plan);
        const context = await runtimeDiscoveryContext(root, options);
        const discovery = await discoverProviders(plan, context);
        const resolution = resolveProviders(plan, config, discovery, {
          host: context.host,
          ...(options.slot === undefined ? {} : { selectedSlots: options.slot }),
          ...(selectedRun?.history.current
            ? { selectedCapabilities: selectedRun.history.current.capability_ids }
            : options.capability === undefined
            ? {}
            : { selectedCapabilities: options.capability }),
        });
        let writeResult;
        if (!options.dryRun) {
          if (workStartState?.status === "started") {
            throw new PaperflowError("PROVIDER_REBOUND_REQUIRED", "Started work requires an explicit provider rebound; refusing pre-start lock replacement");
          }
          writeResult = await writeProviderLockAtomic(root, resolution, {
            mode: "pre-start",
            ...(options.refresh ? { refresh: true } : {}),
          });
        }
        if (options.json) {
          console.log(
            JSON.stringify(
              { resolution, write: options.dryRun ? { mode: "dry-run" } : writeResult },
              null,
              2,
            ),
          );
          return;
        }
        for (const item of resolution.requirements) {
          console.log(
            `${item.slotId} (${item.capabilityId}): ${item.status}${item.selected ? ` -> ${item.selected.providerId} [${item.selected.adapter}]` : ""}`,
          );
        }
        console.log(
          options.dryRun
            ? "provider lock: dry-run (not written)"
            : `provider lock: ${writeResult?.changed ? "written" : "unchanged"}`,
        );
      },
    );

  program
    .command("doctor")
    .description("Read-only install, current-workspace, and provider diagnostics")
    .requiredOption("--pack-root <dir>", "explicit installed workflow pack root")
    .option("--slot <id...>", "explicit slot ids for applicability checks")
    .option("--capability <id...>", "explicit capability ids for applicability checks")
    .option("--for-run <run-id>", "selected run (requires run-state integration)")
    .option("--host-snapshot <file>", "versioned machine-local host capability snapshot")
    .option("--skill-root <dir...>", "bounded skill roots (test/host integration seam)")
    .option("--install-state-root <dir>", "managed install registry root")
    .option("--skills-target <dir>", "installed skills root")
    .option("--archetypes-target <dir>", "installed Assay archetypes root")
    .option("--skip-install", "skip machine-install diagnostics")
    .option("--json", "output DoctorReportV1 JSON")
    .option("--root <dir>", "workspace root")
    .action(
      async (
        options: ProviderRuntimeOptions & {
          slot?: string[];
          capability?: string[];
          forRun?: string;
          json?: boolean;
          installStateRoot?: string;
          skillsTarget?: string;
          archetypesTarget?: string;
          skipInstall?: boolean;
        },
      ) => {
        if (options.forRun) {
          throw new PaperflowError(
            "PROVIDER_SELECTION_REQUIRED",
            "--for-run requires the run-state selection integration; use explicit --slot/--capability now",
          );
        }
        const root = path.resolve(options.root ?? process.cwd());
        const value = await runDoctor(root, {
          packRoot: options.packRoot,
          discoveryContext: await runtimeDiscoveryContext(root, options),
          ...(options.slot === undefined ? {} : { selectedSlots: options.slot }),
          ...(options.capability === undefined ? {} : { selectedCapabilities: options.capability }),
          ...(options.skipInstall
            ? { install: false as const }
            : {
                install: {
                  ...(options.installStateRoot ? { stateRoot: options.installStateRoot } : {}),
                  ...(options.skillsTarget ? { skillsTarget: options.skillsTarget } : {}),
                  ...(options.archetypesTarget ? { archetypesTarget: options.archetypesTarget } : {}),
                },
              }),
        });
        console.log(options.json ? JSON.stringify(value, null, 2) : renderDoctorHuman(value));
        state.exitCode = doctorExitCode(value);
      },
    );

  const evidence = program.command("evidence").description("Run real exact-pack evidence validators");
  const addEvidenceOptions = (command: Command): Command => command
    .requiredOption("--run <id>").requiredOption("--round <n>").requiredOption("--attempt <n>")
    .requiredOption("--pack-root <dir>").requiredOption("--validator <file>").requiredOption("--python <executable>")
    .requiredOption("--provider-id <id>").requiredOption("--provider-fingerprint <sha256>")
    .requiredOption("--input <json>", "runtime inputs and bounded semantic input").option("--root <dir>");
  interface EvidenceCliOptions extends RootOption {
    readonly run: string; readonly round: string; readonly attempt: string; readonly packRoot: string;
    readonly validator: string; readonly python: string; readonly providerId: string; readonly providerFingerprint: string; readonly input: string;
  }
  const attempt = (options: EvidenceCliOptions, stage_id: "S3" | "S6") => {
    const round = Number(options.round); const number = Number(options.attempt);
    if (!Number.isSafeInteger(round) || round < 1 || !Number.isSafeInteger(number) || number < 1) throw new PaperflowError("VALIDATOR_INVOCATION_INVALID", "Evidence round/attempt must be positive integers");
    return { id: options.run, stage_id, round, attempt: number };
  };
  const provider = (options: EvidenceCliOptions) => {
    if (!/^(?:sha256:)?[0-9a-f]{64}$/u.test(options.providerFingerprint)) throw new PaperflowError("VALIDATOR_INVOCATION_INVALID", "Provider fingerprint must be sha256");
    return { id: options.providerId, fingerprint: options.providerFingerprint, degraded: false as const };
  };
  const evidenceAuthority = async (root: string, runId: string) => {
    const loaded = await loadRun(root, runId);
    const config = await loadRuntimeConfig(root, loaded.pack.providerPlan);
    return { pack: loaded.pack, policy: config.policy };
  };
  type EvidenceConfig = { predicates: Record<string, boolean>; tracker_path?: string; stage_outputs?: Partial<Record<`S${number}`, string[]>>; upstream_receipts?: Array<{ gate_id: string; path: string; sha256: string }> };
  addEvidenceOptions(evidence.command("g3").requiredOption("--locator-validator <file>"))
    .action(async (options: EvidenceCliOptions & { locatorValidator: string }) => {
      const root = await workspaceRoot(options);
      const config = await readJsonFile<EvidenceConfig>(options.input, "G3 evidence input");
      if (!config.tracker_path) throw new PaperflowError("VALIDATOR_INVOCATION_INVALID", "G3 evidence input requires an evidence-authorized tracker_path");
      const authority = await evidenceAuthority(root, options.run);
      const result = await runG3EvidenceGate({ root, pack: authority.pack, policy: authority.policy, run: attempt(options, "S3"), predicates: config.predicates, python: options.python, validatorPath: options.validator, packRoot: options.packRoot, locatorValidatorPath: options.locatorValidator, trackerPath: config.tracker_path, provider: provider(options), ...(config.stage_outputs ? { stageOutputs: config.stage_outputs } : {}), ...(config.upstream_receipts ? { upstreamReceipts: config.upstream_receipts } : {}) });
      console.log(JSON.stringify(result, null, 2));
    });
  addEvidenceOptions(evidence.command("g6").requiredOption("--locator-schema <file>"))
    .action(async (options: EvidenceCliOptions & { locatorSchema: string }) => {
      const root = await workspaceRoot(options);
      const lock = await readProviderLock(root);
      const selected = lock?.slots["integrity-audit"]?.selected;
      if (!selected || lock?.slots["integrity-audit"]?.status !== "resolved" || selected.runtimeAssessment !== "ready" || selected.providerId !== options.providerId || selected.fingerprint.replace(/^sha256:/u, "") !== options.providerFingerprint.replace(/^sha256:/u, "")) {
        throw new PaperflowError("PROVIDER_SELECTION_REQUIRED", "G6 provider identity must match the ready non-degraded integrity-audit provider lock");
      }
      const config = await readJsonFile<EvidenceConfig & { semantic: G6SemanticInput }>(options.input, "G6 evidence input");
      const authority = await evidenceAuthority(root, options.run);
      const result = await runG6EvidenceGate({ root, pack: authority.pack, policy: authority.policy, run: attempt(options, "S6"), predicates: config.predicates, python: options.python, validatorPath: options.validator, packRoot: options.packRoot, locatorSchemaPath: options.locatorSchema, provider: provider(options), semantic: config.semantic, ...(config.stage_outputs ? { stageOutputs: config.stage_outputs } : {}), ...(config.upstream_receipts ? { upstreamReceipts: config.upstream_receipts } : {}) });
      console.log(JSON.stringify(result, null, 2));
    });

  return program;
}

export async function main(
  argv: readonly string[],
  integrations: CliRuntimeAdapters = {},
): Promise<number> {
  const state: ProgramState = { exitCode: 0 };
  const program = buildProgram(state, {
    ...integrations,
    runAuthority: integrations.runAuthority ?? createEvidenceRunAuthorityAdapter(),
  });
  try {
    await program.parseAsync([...argv]);
    return state.exitCode;
  } catch (error) {
    if (error instanceof PaperflowError) {
      console.error(`paperflow: ${error.code}: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
})();

if (invokedDirectly) {
  main(process.argv).then((code) => {
    process.exitCode = code;
  });
}
