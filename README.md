# Paperflow

**Assay-managed workspaces with a durable AI4S research runtime.**

Paperflow turns an [Assay](https://github.com/X-T-E-R/assay) workspace into an AI4S research runtime. It ships:

1. **An Assay archetype** (`paperflow`) — the directory shape and conventions for a research direction: inbox, sources, evidence, data, code, figures, manuscript.
2. **A unified runtime CLI** (`paperflow`) — fresh initialization, preview-first migration, durable runs, provider and evidence diagnostics, AI-package quarantine, claims, and semantic path roles.

Assay remains the owner of `.assay/` and workspace lifecycle. Paperflow calls the public Assay CLI for fresh initialization and owns only its portable runtime configuration and runtime records. Writing, figures, and bibliography tools continue to work through path roles instead of hard-coded paths.

## The three invariants

Paperflow exists to keep three promises, and only these:

1. **Raw inputs stay raw.** `data/raw/` is never edited in place.
2. **AI output is quarantined until verified.** `paperflow intake` puts AI-generated packages under `inbox/ai-packages/` with a safety manifest (sha256, binary policy, zip-slip protection, size limits). Nothing in quarantine counts as evidence.
3. **Claims trace to evidence.** `paperflow claim` keeps a ledger (`evidence/claims.jsonl`) linking statements to sources and artifacts. A claim cannot be marked verified without at least one link.

Research artifacts and project-owned configuration are not globally hash-inventoried. Exact fingerprints are limited to managed install copies, migration preimages/sources, and evidence receipts whose contracts require byte identity. There are no numbered research directories, mandatory metadata forms, or prescribed daily workflow.

## Quick start

Prerequisites: Node.js >= 18, pnpm, and a built [assay](https://github.com/X-T-E-R/assay) clone (`assay` CLI reachable or invoked via its skill launcher).

```bash
git clone <this-repo> assay-paperflow
cd assay-paperflow
node scripts/install.mjs --dry-run
node scripts/install.mjs        # builds, then installs managed targets
```

The installer records copied-content fingerprints and the canonical skill-link target in a machine-local registry. It changes only absent or clean installer-owned targets. Unknown, user-modified, and unmanaged targets are reported and left intact; `--force` does not adopt them. Use `--state-root`, `--skills-target`, and `--archetypes-target` for isolated or custom machine locations.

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

## Workspace layout

`paperflow init` asks Assay to create the Assay base (`.assay/`, `systems/`, `knowledge/`, `iterations/`) in a staging sibling, adds portable `ai4s.yaml`, validates it, and publishes the requested absent destination once. It also reserves durable `runtime` and `validator_receipts` roles. Machine-local locks and active-run pointers stay under ignored `.paperflow/local/` and are never written by read-only commands.

The workspace also contains:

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
- No project-wide byte-level template checks — user research edits are not installer ownership signals.
- No enforced ordering — the invariants are guards, not a workflow.

## Commands

```bash
paperflow init <absent-dir> --name <name> --pack-root <pack> [--assay-cli <path>] [--dry-run]
paperflow skills wire --root <workspace> --pack-root <pack> [--skill-root <dir>] [--apply] [--repair-managed] [--json]
paperflow skills unwire --root <workspace> [--apply] [--json]
paperflow skills doctor --root <workspace> --pack-root <pack> [--skill-root <dir>] [--json]
paperflow migrate --root <workspace> --pack-root <pack> [--dry-run]  # preview is default
paperflow migrate --root <workspace> --pack-root <pack> --apply
paperflow doctor --root <workspace> --pack-root <pack> [--json]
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

`skills wire` and `skills unwire` are plan-only unless `--apply` is present. They use the same machine-local ownership transaction as the installer: only absent or registry-proven clean targets are changed, and broken managed links require `--repair-managed`. `skills doctor` is read-only and reports both link ownership state and provider discovery without creating local state.

Migration preserves existing research artifacts and the legacy `run-manifest.md` byte-for-byte. Preview reports exact config patches, consumed source/preimage fingerprints, protected roles, and any manual block. Apply is explicit, keeps config preimages and an incomplete retry journal, and imports legacy history only when the existing strict importer can prove it unambiguously. A malformed or under-evidenced manifest is reported instead of guessed. Legacy Markdown may use LF or CRLF (strict UTF-8); its raw bytes remain the source identity. When canonical v1 receipts are unavailable, `paperflow migrate --retain-legacy-history` explicitly adopts only portable config/runtime state and records `retained-not-imported`; the old manifest and receipts remain observations and create no run events.

`--meta` writes extension fields (e.g. `verdict=partial confidence=medium`) verbatim onto the JSONL record; they pass through `link`/`update`/`verify` untouched unless explicitly replaced by `claim update`. Updates reject ledger-owned meta keys and duplicate statements. A real statement/meta change or a newly linked evidence path automatically resets `verified` to `unverified`; note-only updates and duplicate links do not. `verify --status unverified` handles invalidation caused outside those mutations. `claim import` takes JSONL — one object per line with a required `claim`; `status`/`sources`/`artifacts`/`notes` map to ledger fields, everything else is kept as extension fields, incoming `id` is preserved as `imported_id`, and duplicate claim texts are skipped.

Workspace-scoped commands accept `--root <dir>`; when it is omitted, Paperflow walks up from the current directory to the nearest `paperflow.yaml`. Fresh `init` instead takes its absent destination as a positional argument, and the machine installer remains a separate script.

## Development

```bash
pnpm install
pnpm build        # tsc -> dist/
pnpm test         # vitest
pnpm typecheck
```

> 中文版说明：[README.zh.md](README.zh.md)
