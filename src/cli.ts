#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Command } from "commander";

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
import { collectStatus } from "./status.js";
import { loadConfig, requireWorkspaceRoot, resolveRole } from "./workspace.js";

interface RootOption {
  readonly root?: string;
}

async function workspaceRoot(options: RootOption): Promise<string> {
  return requireWorkspaceRoot(options.root ?? process.cwd());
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

function buildProgram(): Command {
  const program = new Command();
  program
    .name("paperflow")
    .description(
      "Integrity toolkit for Paperflow research workspaces (Assay archetype: paperflow). " +
        "Structure lifecycle belongs to the assay CLI; this tool guards intake quarantine, " +
        "the claims ledger, and path roles.",
    )
    .version("0.1.0");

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

  const claim = program.command("claim").description("Manage the claims ledger (evidence/claims.jsonl)");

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
        "'claim' string; optional 'status', 'sources', 'artifacts', 'notes' map to ledger " +
        "fields and any other key is kept as an extension field (verdict, confidence, ...). " +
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
    .option("--json", "output JSON")
    .option("--root <dir>", "workspace root")
    .action(async (options: { json?: boolean } & RootOption) => {
      const root = await workspaceRoot(options);
      const status = await collectStatus(root);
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
    });

  return program;
}

export async function main(argv: readonly string[]): Promise<number> {
  const program = buildProgram();
  try {
    await program.parseAsync([...argv]);
    return 0;
  } catch (error) {
    if (error instanceof PaperflowError) {
      console.error(`paperflow: ${error.message}`);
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
