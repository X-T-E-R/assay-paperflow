# Paperflow

**Structure from Assay. Integrity from Paperflow. Writing from your skills.**

Paperflow turns an [Assay](https://github.com/X-T-E-R/assay) workspace into a paper-direction research compendium. It ships two things:

1. **An Assay archetype** (`paperflow`) — the directory shape and conventions for a research direction: inbox, sources, evidence, data, code, figures, manuscript.
2. **A small integrity CLI** (`paperflow`) — the guards that are worth automating: AI-package quarantine, a claims ledger, and semantic path roles.

Everything else is deliberately someone else's job. Workspace lifecycle (init, check, update, ADRs, iterations, knowledge) belongs to the `assay` CLI. Writing, figures, and bibliography management belong to whatever skills you compose on top — they find their territory through path roles instead of hard-coded paths.

## The three invariants

Paperflow exists to keep three promises, and only these:

1. **Raw inputs stay raw.** `data/raw/` is never edited in place.
2. **AI output is quarantined until verified.** `paperflow intake` puts AI-generated packages under `inbox/ai-packages/` with a safety manifest (sha256, binary policy, zip-slip protection, size limits). Nothing in quarantine counts as evidence.
3. **Claims trace to evidence.** `paperflow claim` keeps a ledger (`evidence/claims.jsonl`) linking statements to sources and artifacts. A claim cannot be marked verified without at least one link.

There are no hash-checked templates, no numbered directories, no mandatory metadata forms, and no prescribed daily workflow. If you edit a README, nothing turns red.

## Quick start

Prerequisites: Node.js >= 18, pnpm, and a built [assay](https://github.com/X-T-E-R/assay) clone (`assay` CLI reachable or invoked via its skill launcher).

```bash
git clone <this-repo> assay-paperflow
cd assay-paperflow
node scripts/install.mjs        # builds, installs the archetype + skill
```

Create a research workspace:

```bash
assay init ../my-direction --name MyDirection --archetype paperflow
cd ../my-direction
assay check
```

Work with integrity guards:

```bash
paperflow intake ./ai-package.zip --label lit-review   # quarantine first
paperflow claim add "X improves Y by 12%" --source sources/smith2026.pdf
paperflow claim verify CLM-0001
paperflow claim trace figures/fig1.png
paperflow paths resolve bibliography
paperflow status
```

## Workspace layout

`assay init --archetype paperflow` creates the Assay base (`.assay/`, `systems/`, `knowledge/`, `iterations/`) plus:

| Path | Purpose |
| --- | --- |
| `inbox/` | Unverified input; AI packages quarantined under `inbox/ai-packages/`. |
| `sources/` | Literature and external evidence; default bibliography home. |
| `evidence/` | Claims ledger and verification notes. |
| `notes/` | Working notes; durable findings promote to `knowledge/`. |
| `data/raw/`, `data/processed/` | Raw stays raw; derived work is scripted. |
| `code/` | Analysis scripts and pipelines. |
| `figures/` | Figure sources and outputs. |
| `manuscript/` | Reserved for writing skills; nothing prescribed. |

## Path roles

`paperflow.yaml` at the workspace root maps stable role names to workspace-relative paths (`bibliography`, `literature`, `source_ledger`, `claims_ledger`, `plan_snapshot`, `narrative_arc`, `manuscript`, `figures`, ...). Skills resolve locations through roles (`paperflow paths resolve <role>`) instead of hard-coding paths, and may add their own roles. Move a folder, update one line, and every skill still finds it.

## What Paperflow deliberately does not do

Paperflow replaces an earlier system that scaffolded 74 directories, hash-tracked ~94 template files, and failed its health check when you edited your own README. The lesson is baked in:

- No manuscript templates, writer configs, or bibliography sync — writing skills own `manuscript/`, bibliography skills own the `.bib`.
- No byte-level template checks — `assay check` validates structure and content health; user edits are never violations.
- No enforced ordering — the invariants are guards, not a workflow.

## Commands

```bash
paperflow intake <zip-or-dir> [--label <label>]   # quarantine an AI package
paperflow claim add "<text>" [--source <ref...>] [--artifact <ref...>] [--meta key=value...]
paperflow claim import <file.jsonl>               # bulk import; ids assigned by the ledger
paperflow claim link <id> [--source <ref...>] [--artifact <ref...>]
paperflow claim update <id> [--text <text>] [--note <note>] [--meta key=value...]
paperflow claim verify <id> [--status unverified|verified|rejected] [--note <note>]
paperflow claim list [--status <status>] [--json] [--format table]
paperflow claim trace <path-fragment-or-id>
paperflow paths list | resolve <role>
paperflow status [--json]
```

`--meta` writes extension fields (e.g. `verdict=partial confidence=medium`) verbatim onto the JSONL record; they pass through `link`/`update`/`verify` untouched unless explicitly replaced by `claim update`. Updates reject ledger-owned meta keys and duplicate statements. A real statement/meta change or a newly linked evidence path automatically resets `verified` to `unverified`; note-only updates and duplicate links do not. `verify --status unverified` handles invalidation caused outside those mutations. `claim import` takes JSONL — one object per line with a required `claim`; `status`/`sources`/`artifacts`/`notes` map to ledger fields, everything else is kept as extension fields, incoming `id` is preserved as `imported_id`, and duplicate claim texts are skipped.

All commands accept `--root <dir>`; by default the workspace root is discovered by walking up from the current directory to the nearest `paperflow.yaml`.

## Development

```bash
pnpm install
pnpm build        # tsc -> dist/
pnpm test         # vitest
pnpm typecheck
```

> 中文版说明：[README.zh.md](README.zh.md)
