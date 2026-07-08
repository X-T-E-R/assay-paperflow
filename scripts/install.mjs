#!/usr/bin/env node
// Install Paperflow from this repo:
//   1. build the CLI (dist/ is not committed),
//   2. junction/symlink skills/paperflow into a skills directory,
//   3. copy archetypes/paperflow.yaml (+ template dir) into an Assay
//      archetypes directory so `assay init --archetype paperflow` works.
//
// Usage:
//   node scripts/install.mjs [--skills-target <dir>] [--archetypes-target <dir>]
//                            [--force] [--no-build] [--dry-run]
//
// Defaults: --skills-target ~/.agents/skills
//           --archetypes-target ~/.assay/archetypes
import { execSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(realpathSync(fileURLToPath(import.meta.url))));
const skillSrc = join(repoRoot, "skills", "paperflow");
const archetypeYamlSrc = join(repoRoot, "archetypes", "paperflow.yaml");
const archetypeDirSrc = join(repoRoot, "archetypes", "paperflow");

const HELP = `paperflow installer

  node scripts/install.mjs [--skills-target <dir>] [--archetypes-target <dir>]
                           [--force] [--no-build] [--dry-run]

  --skills-target      skills directory (default ~/.agents/skills)
  --archetypes-target  assay archetypes directory (default ~/.assay/archetypes)
  --force              replace an existing skill link/dir
  --no-build           skip pnpm install + build (only link/copy)
  --dry-run            print the plan without changing anything
`;

function parseArgs(argv) {
  const opts = {
    skillsTarget: join(homedir(), ".agents", "skills"),
    archetypesTarget: join(homedir(), ".assay", "archetypes"),
    force: false,
    build: true,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--skills-target") opts.skillsTarget = resolve(argv[++i]);
    else if (a === "--archetypes-target") opts.archetypesTarget = resolve(argv[++i]);
    else if (a === "--force") opts.force = true;
    else if (a === "--no-build") opts.build = false;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

function run(cmd, opts) {
  console.log(`  $ ${cmd}`);
  if (opts.dryRun) return;
  execSync(cmd, { cwd: repoRoot, stdio: "inherit" });
}

function linkState(dest) {
  if (!existsSync(dest)) {
    try {
      lstatSync(dest);
      return "broken-link";
    } catch {
      return "absent";
    }
  }
  return lstatSync(dest).isSymbolicLink() ? "link" : "dir";
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(HELP);
    return;
  }

  for (const src of [skillSrc, archetypeYamlSrc, archetypeDirSrc]) {
    if (!existsSync(src)) throw new Error(`source missing: ${src}`);
  }

  console.log(`paperflow installer${opts.dryRun ? " (dry-run)" : ""}`);
  console.log(`  repo: ${repoRoot}`);

  if (opts.build) {
    console.log("\nbuilding:");
    run("pnpm install", opts);
    run("pnpm build", opts);
  } else {
    console.log("\nskipping build (--no-build)");
  }

  const skillDest = join(opts.skillsTarget, "paperflow");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  console.log(`\nlinking skill: ${skillDest} -> ${skillSrc} [${linkType}]`);
  const state = linkState(skillDest);
  if (state !== "absent") {
    if (!opts.force) {
      throw new Error(`destination exists (${state}): ${skillDest}\n  pass --force to replace it`);
    }
    console.log(`  removing existing ${state}`);
    if (!opts.dryRun) rmSync(skillDest, { recursive: true, force: true });
  }
  if (!opts.dryRun) {
    mkdirSync(opts.skillsTarget, { recursive: true });
    symlinkSync(skillSrc, skillDest, linkType);
  }

  // The archetype is copied, not linked: assay reads it at init time and a
  // stale copy fails loudly, while a broken link would fail confusingly.
  console.log(`\ncopying archetype to: ${opts.archetypesTarget}`);
  if (!opts.dryRun) {
    mkdirSync(opts.archetypesTarget, { recursive: true });
    cpSync(archetypeYamlSrc, join(opts.archetypesTarget, "paperflow.yaml"));
    cpSync(archetypeDirSrc, join(opts.archetypesTarget, "paperflow"), {
      recursive: true,
      force: true,
    });
  }

  console.log(`\ndone.${opts.dryRun ? " (nothing changed)" : ""}`);
  console.log(`create a workspace: assay init <dir> --name <name> --archetype paperflow`);
  console.log(`invoke the CLI:     node ${join(skillDest, "scripts", "paperflow.mjs")} --help`);
}

try {
  main();
} catch (err) {
  process.stderr.write(`install failed: ${err.message}\n`);
  process.exit(1);
}
