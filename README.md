# Paperflow

**Assay-managed workspaces with a durable AI4S research runtime.**

Paperflow turns an [Assay](https://github.com/X-T-E-R/assay) workspace into an AI4S research runtime. It ships:

1. **An Assay archetype** (`paperflow`) — the directory shape and conventions for a research direction: inbox, sources, evidence, data, code, figures, manuscript.
2. **A unified runtime CLI** (`paperflow`) — fresh initialization, durable runs, provider and evidence diagnostics, AI-package quarantine, claims, and semantic path roles.

Assay remains the owner of `.assay/` and workspace lifecycle. Paperflow calls the public Assay CLI for fresh initialization and owns only its portable runtime configuration and runtime records. Writing, figures, and bibliography tools continue to work through path roles instead of hard-coded paths.

## Search boundary

Paperflow is the project-directory and semantic-path layer; it is not a search
engine or a built-in source catalog. Paper Search CLI X supplies discovery,
identifier lookup, citation traversal, assessment, provider provenance, and
private search history. Fresh Paperflow workspaces include a root
`paper-search.toml` context whose run root matches the project-owned
`search_runs` role. A direct Paper Search command launched anywhere below the
workspace writes its full durable run there once; no destination flag or
per-search import is required.

Paper Search reads only its TOML context, never `paperflow.yaml`. Paperflow reads
the same run files through `paperflow search history`, `show`, and `candidates`.
The mounted run is recovery authority, not verified evidence: ordinary hits do
not enter `source_ledger`, `bibliography`, or Zotero automatically. Paperflow and
Zotero remain complementary; a future accept/keep action may sync chosen
identities to a configured collection. `paperflow search backfill` exists only
for one-time adoption of old exported runs.

## The three invariants

Paperflow exists to keep three promises, and only these:

1. **Raw inputs stay raw.** `data/raw/` is never edited in place.
2. **AI output is quarantined until verified.** `paperflow intake` puts AI-generated packages under `inbox/ai-packages/` with a safety manifest (sha256, binary policy, zip-slip protection, size limits). Nothing in quarantine counts as evidence.
3. **Claims trace to evidence.** `paperflow claim` keeps a ledger (`evidence/claims.jsonl`) linking statements to sources and artifacts. A claim cannot be marked verified without at least one link.

Research artifacts and project-owned configuration are not globally hash-inventoried. Exact fingerprints are limited to managed install copies and evidence receipts whose contracts require byte identity. There are no numbered research directories, mandatory metadata forms, or prescribed daily workflow.

## Quick start

Prerequisites: Node.js >= 18, pnpm, and a built [assay](https://github.com/X-T-E-R/assay) clone (`assay` CLI reachable or invoked via its skill launcher).

```bash
git clone https://github.com/X-T-E-R/assay-paperflow.git
cd assay-paperflow
node scripts/install.mjs --dry-run
node scripts/install.mjs        # builds, then installs managed targets
```

The installer records copied-content fingerprints and the canonical skill-link target in a machine-local registry. It changes only absent or clean installer-owned targets. Unknown, user-modified, and unmanaged targets are reported and left intact. Use explicit `--repair-managed` only for registry-proven broken managed targets; use `--state-root`, `--skills-target`, and `--archetypes-target` for isolated or custom machine locations.

Create a research workspace through Paperflow's atomic Assay wrapper:

```bash
paperflow init ../my-direction --name MyDirection \
  --pack-root /path/to/ai4s-workflow \
  --assay-cli /path/to/assay.mjs
cd ../my-direction
assay check
paperflow doctor --pack-root /path/to/ai4s-workflow
```

Fresh init automatically projects exact-pack providers that are currently installed as Agent Skills into `.agents/skills/`. This exposes capabilities to the workspace; it does not select providers or write `providers.lock.json`. Use repeatable `--skill-root <dir>` for explicit installed roots, or `--no-wire-skills` when the host must manage exposure separately.

Work with integrity guards:

```bash
paperflow intake ./ai-package.zip --label lit-review   # quarantine first
paperflow claim add "X improves Y by 12%" --source sources/smith2026.pdf
paperflow claim verify CLM-0001
paperflow claim trace figures/fig1.png
paperflow paths resolve bibliography
paperflow status
```

Search in the project context and inspect the mounted history:

```bash
# paper-search.toml is discovered from this or any nested workspace directory.
paper-search academic "retrieval augmented generation evaluation"
paperflow search history
paperflow search show <run-id> --json
paperflow search candidates <run-id>

# Legacy only: adopt an old exported durable run once.
paperflow search backfill --input exported-run.json --dry-run
```

Backfill also supports `--run` and resolves Paper Search from
`--paper-search`, `PAPER_SEARCH_CLI`, an absolute `PAPER_SEARCH_HOME`, the
default user install, then `PATH`. JavaScript entrypoints run through the
current Node executable; batch wrappers are never shell-executed. Re-adopting
the same durable run is an idempotent no-op.

## Workspace layout

`paperflow init` asks Assay to create the Assay base (`.assay/`, `systems/`, `knowledge/`, `iterations/`) in a staging sibling, adds portable `ai4s.yaml`, validates it, and publishes the requested absent destination once. It also reserves durable `runtime` and `validator_receipts` roles. Machine-local locks and active-run pointers stay under ignored `.paperflow/local/` and are never written by read-only commands.

The workspace also contains:

| Path | Purpose |
| --- | --- |
| `inbox/` | Unverified input; AI packages quarantined under `inbox/ai-packages/`. |
| `sources/` | Literature and external evidence; default bibliography home. |
| `sources/search/runs/` | Full project-context Paper Search durable runs. |
| `evidence/` | Claims ledger and verification notes. |
| `notes/` | Working notes; durable findings promote to `knowledge/`. |
| `data/raw/`, `data/processed/` | Raw stays raw; derived work is scripted. |
| `code/` | Analysis scripts and pipelines. |
| `figures/` | Figure sources and outputs. |
| `manuscript/` | Reserved for writing skills; nothing prescribed. |

## Path roles

`paperflow.yaml` at the workspace root maps stable role names to workspace-relative paths (`bibliography`, `literature`, `source_ledger`, `search_runs`, `claims_ledger`, `plan_snapshot`, `narrative_arc`, `manuscript`, `figures`, ...). Skills resolve locations through roles (`paperflow paths resolve <role>`) instead of hard-coding paths, and may add their own roles. `paper-search.toml` independently points Paper Search's `runs.root` at the same location. Move it only by updating both declarations.

## What Paperflow deliberately does not do

Paperflow replaces an earlier system that scaffolded 74 directories, hash-tracked ~94 template files, and failed its health check when you edited your own README. The lesson is baked in:

- No manuscript templates, writer configs, or bibliography sync — writing skills own `manuscript/`, bibliography skills own the `.bib`.
- No project-wide byte-level template checks — user research edits are not installer ownership signals.
- No enforced ordering — the invariants are guards, not a workflow.
- No built-in search runtime or catalog — discovery engines integrate through
  JSON, while bibliography/catalog skills resolve locations through path roles.

## Commands

```bash
paperflow init <absent-dir> --name <name> --pack-root <pack> [--assay-cli <path>] [--dry-run]
paperflow skills wire --root <workspace> --pack-root <pack> [--skill-root <dir>] [--apply] [--repair-managed] [--json]
paperflow skills unwire --root <workspace> [--apply] [--json]
paperflow skills doctor --root <workspace> --pack-root <pack> [--skill-root <dir>] [--json]
paperflow doctor --root <workspace> --pack-root <pack> [--json]
paperflow intake <zip-or-dir> [--label <label>]   # quarantine an AI package
paperflow claim add "<text>" [--source <ref...>] [--artifact <ref...>] [--meta key=value...]
paperflow claim import <file.jsonl>               # bulk import; ids assigned by the ledger
paperflow claim link <id> [--source <ref...>] [--artifact <ref...>]
paperflow claim update <id> [--text <text>] [--note <note>] [--meta key=value...]
paperflow claim verify <id> [--status unverified|verified|rejected] [--note <note>]
paperflow claim list [--status <status>] [--json] [--format table]
paperflow claim trace <path-fragment-or-id>
paperflow search history [--limit <1-200>] [--json]
paperflow search show <run-id> [--json]
paperflow search candidates <run-id> [--json]
paperflow search backfill (--run <id> | --input <run-json-or->) [--paper-search <entrypoint>] [--dry-run] [--json]
paperflow paths list | resolve <role>
paperflow status [--json]
```

`skills wire` and `skills unwire` are plan-only unless `--apply` is present. They use the same machine-local ownership transaction as the installer: only absent or registry-proven clean targets are changed, and broken managed links require `--repair-managed`. `skills doctor` is read-only and reports both link ownership state and provider discovery without creating local state.

Paperflow supports current-schema workspaces created by `paperflow init`. Doctor and status inspect an incomplete or non-current directory read-only and direct the reader to initialize a new absent destination; Paperflow does not adopt or modify that directory in place.

`--meta` writes extension fields (e.g. `verdict=partial confidence=medium`) verbatim onto the JSONL record; they pass through `link`/`update`/`verify` untouched unless explicitly replaced by `claim update`. Updates reject ledger-owned meta keys and duplicate statements. A real statement/meta change or a newly linked evidence path automatically resets `verified` to `unverified`; note-only updates and duplicate links do not. `verify --status unverified` handles invalidation caused outside those mutations. `claim import` takes JSONL — one object per line with a required `claim`. Every imported row starts `unverified`; incoming `status` becomes `imported_status`, incoming verification provenance becomes `imported_verification`, and a non-`locator-v1` locator becomes `imported_locator`. A current `locator-v1` value remains subject to normal locator identity validation. `sources`/`artifacts`/`notes` map to ledger fields, other keys remain extensions, incoming `id` is preserved as `imported_id`, and duplicate claim texts are skipped.

Workspace-scoped commands accept `--root <dir>`; when it is omitted, Paperflow walks up from the current directory to the nearest `paperflow.yaml`. Fresh `init` instead takes its absent destination as a positional argument, and the machine installer remains a separate script.

## Development

```bash
pnpm install
pnpm build        # tsc -> dist/
pnpm test         # vitest
pnpm typecheck
```

> 中文版说明：[README.zh.md](README.zh.md)
