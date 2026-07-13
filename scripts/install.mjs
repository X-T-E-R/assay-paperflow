#!/usr/bin/env node
import { execSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { applyInstall, planInstall } from "./managed-install.mjs";

const repoRoot = dirname(dirname(realpathSync(fileURLToPath(import.meta.url))));
const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const HELP = `paperflow managed installer

  node scripts/install.mjs [--skills-target <dir>] [--archetypes-target <dir>]
                           [--state-root <dir>] [--dry-run] [--no-build]
                           [--repair-managed] [--conflict skip|replace-managed]

Unknown, unmanaged, and modified targets are never replaced by --force.
--force is retained only as an alias for --repair-managed.
`;

function parseArgs(argv) {
  const options = {
    skillsTarget: join(homedir(), ".agents", "skills"),
    archetypesTarget: join(homedir(), ".assay", "archetypes"),
    stateRoot: join(homedir(), ".paperflow", "install"),
    dryRun: false,
    build: true,
    repairManaged: false,
    conflict: "skip",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[++index];
      if (!next) throw new Error(`${arg} requires a value`);
      return resolve(next);
    };
    if (arg === "--skills-target") options.skillsTarget = value();
    else if (arg === "--archetypes-target") options.archetypesTarget = value();
    else if (arg === "--state-root") options.stateRoot = value();
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--no-build") options.build = false;
    else if (arg === "--repair-managed") options.repairManaged = true;
    else if (arg === "--conflict") {
      const next = argv[++index];
      if (!["skip", "replace-managed"].includes(next)) throw new Error("--conflict must be skip or replace-managed");
      options.conflict = next;
    } else if (arg === "--force") {
      options.repairManaged = true;
    } else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) return process.stdout.write(HELP);
  const sources = {
    skillSource: join(repoRoot, "skills", "paperflow"),
    archetypeYamlSource: join(repoRoot, "archetypes", "paperflow.yaml"),
    archetypeTreeSource: join(repoRoot, "archetypes", "paperflow"),
  };
  for (const source of Object.values(sources)) if (!existsSync(source)) throw new Error(`source missing: ${source}`);
  const engineOptions = {
    ...options,
    ...sources,
    repoRoot,
    installerVersion: 1,
    sourceVersion: pkg.version,
  };
  const plan = planInstall(engineOptions);
  process.stdout.write(`paperflow installer${options.dryRun ? " (dry-run)" : ""}\n`);
  for (const item of plan.artifacts) {
    process.stdout.write(`  ${item.id}: ${item.classification} -> ${item.action} (${item.destination})\n`);
  }
  if (options.dryRun) return process.stdout.write("nothing changed\n");
  if (options.build) {
    execSync("pnpm install", { cwd: repoRoot, stdio: "inherit" });
    execSync("pnpm build", { cwd: repoRoot, stdio: "inherit" });
  }
  const result = applyInstall(plan, engineOptions);
  process.stdout.write(`registry: ${result.registryFile}\nchanged: ${result.changed.join(", ") || "none"}\n`);
}

try { main(); } catch (error) {
  process.stderr.write(`install failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
