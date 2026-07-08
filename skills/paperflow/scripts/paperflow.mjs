#!/usr/bin/env node
// Skill-local launcher for the in-repo Paperflow CLI.
//
// The skill lives at <repo>/skills/paperflow and is installed by junctioning
// that directory elsewhere (e.g. ~/.agents/skills). Node resolves
// import.meta.url through the junction back to its real location inside the
// repo, so we walk up from here to find the built CLI.
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const CLI_REL = join("dist", "cli.js");
const PKG_REL = "package.json";

const here = dirname(realpathSync(fileURLToPath(import.meta.url)));

let repoRoot = null;
let builtCli = null;
for (let dir = here; ; ) {
  if (existsSync(join(dir, PKG_REL)) && existsSync(join(dir, "archetypes", "paperflow.yaml"))) {
    repoRoot = dir;
    const cli = join(dir, CLI_REL);
    if (existsSync(cli)) builtCli = cli;
    break;
  }
  const parent = dirname(dir);
  if (parent === dir) break;
  dir = parent;
}

if (!repoRoot) {
  process.stderr.write(
    "paperflow: could not locate the assay-paperflow repo from this skill.\n" +
      "Install the skill from inside the repo (clone it, then run scripts/install.mjs,\n" +
      "which junctions the skill so it resolves back to the repo).\n",
  );
  process.exit(1);
}

if (!builtCli) {
  process.stderr.write(
    `paperflow: CLI not built at ${join(repoRoot, CLI_REL)}\n` +
      `dist/ is a build artifact and is not committed. Build the repo once:\n` +
      `  cd ${repoRoot}\n  pnpm install && pnpm build\n`,
  );
  process.exit(1);
}

const { main } = await import(pathToFileURL(builtCli).href);
const exitCode = await main([process.argv[0] ?? "node", builtCli, ...process.argv.slice(2)]);
process.exitCode = exitCode;
