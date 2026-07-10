---
name: paperflow
description: "Set up and safeguard paper-direction research workspaces built on the Assay paperflow archetype. Use when the user asks to scaffold a research direction, quarantine or ingest an AI-generated package, record or verify claims against sources and artifacts, trace evidence for a figure or statement, resolve semantic path roles (bibliography, manuscript, figures), or check intake/claims health. Structure lifecycle (init, check, update, ADR, iteration) belongs to the assay CLI; writing, figures, and bibliography management belong to other skills."
metadata:
  short-description: Paper-direction research workspace guards
---

# Paperflow

Paperflow keeps a paper-direction research workspace honest. It is an Assay archetype plus a small integrity CLI — not a project manager and not a writing tool.

## Division of labor

| Concern | Owner |
| --- | --- |
| Workspace structure, check, update, ADR, iteration, knowledge | `assay` CLI (assay-builder skill) |
| AI-package quarantine, claims ledger, path roles | `paperflow` CLI (this skill) |
| Writing, figures, bibliography, statistics | Other skills, via path roles |

When a task is about workspace lifecycle, use the assay-builder skill. When it is about producing content (prose, figures, analyses), use the relevant domain skill and resolve locations through path roles.

## Invoke the CLI

Run `scripts/paperflow.mjs` relative to this skill's root; it walks up through the install junction to the repo and invokes the built CLI:

```bash
node <skill-root>/scripts/paperflow.mjs <command>
```

If the CLI reports it is not built, build the repo once: `pnpm install && pnpm build` at the repo root.

## Create a workspace

Use the assay CLI with the `paperflow` archetype (installed to `~/.assay/archetypes/` by this repo's installer):

```bash
assay init <dir> --name <name> --archetype paperflow
assay check --root <dir>
```

This creates the Assay base plus `inbox/`, `sources/`, `evidence/`, `notes/`, `data/raw|processed/`, `code/`, `figures/`, `manuscript/`, and a `paperflow.yaml` with path roles at the root.

## Invariants (what to enforce, not when)

These are guards, not a workflow. Apply whichever one the current action touches; there is no required order and no mandatory health ritual.

1. **Raw inputs stay raw.** Never edit `data/raw/` in place; derived work goes to `data/processed/` with the deriving script in `code/`.
2. **AI output is quarantined until verified.** Any AI-generated package (zip or directory) enters through `paperflow intake <source> --label <label>`. Never unpack AI output directly into `sources/`, `data/`, `code/`, `figures/`, or `manuscript/`. After intake, fill `claims_to_verify.md` in the quarantine directory, verify claims, and only then move accepted material to formal locations. Review files flagged `review-binary` or `executable: true` in `MANIFEST.json` before use. Boundary: artifacts produced by gate-governed skills inside the workspace's own workflow write directly to their path roles and skip quarantine; `intake` is for external AI packages arriving from outside that workflow.
3. **Claims trace to evidence.** When a statement matters enough to reach the manuscript, record it: `paperflow claim add "<text>" --source <ref> --artifact <ref>`. Verification requires at least one link — the CLI enforces this. Use `paperflow claim trace <ref>` to answer "what supports this figure/statement".
4. **Resolve paths through roles.** Read locations from `paperflow.yaml` (`paperflow paths resolve <role>`) instead of hard-coding. Known roles include `bibliography`, `literature`, `source_ledger`, `claims_ledger`, `claims_view`, `manuscript`, `figures`, `data_raw`, `sources`, `ai_packages`, plus lifecycle-artifact roles `idea_brief`, `experiment_plan`, `design_review`, `plan_snapshot`, `plan_amendments`, `narrative_arc`, `audit`, `review`, `run_manifest`. `claims_view` is a generated human-readable projection; the ledger remains authoritative. Skills may add their own roles by editing `paperflow.yaml`.

## Commands

```bash
paperflow intake <zip-or-dir> [--label <label>]        # quarantine an AI package
paperflow claim add "<text>" [--source <ref...>] [--artifact <ref...>] [--note <note>] [--meta key=value...]
paperflow claim import <file.jsonl>                    # bulk import; see --help for the input contract
paperflow claim link <id> [--source <ref...>] [--artifact <ref...>]
paperflow claim update <id> [--text <text>] [--note <note>] [--meta key=value...]
paperflow claim verify <id> [--status unverified|verified|rejected] [--note <note>]
paperflow claim list [--status unverified|verified|rejected] [--json] [--format table]
paperflow claim trace <path-fragment-or-claim-id>
paperflow paths list | paths resolve <role>
paperflow status [--json]                              # quarantined packages + claims counts
```

`--meta` stores extension fields verbatim on the JSONL record (e.g. `verdict=partial confidence=medium integrity=pass`); they survive `link`/`update`/`verify` round-trips. `claim update` may replace the statement and merge extension fields, but rejects ledger-owned meta keys and duplicate statements. A real statement/meta change or a newly linked evidence path automatically resets `verified` to `unverified`; note-only updates and duplicate links do not. `verify --status unverified` remains available for invalidation caused outside those mutations. Evidence file paths always go through `--artifact`, not meta.

All commands take `--root <dir>`; default root is discovered by walking up to the nearest `paperflow.yaml`.

## Anti-rules

- Do not run `assay init`/`adopt`/`update` logic yourself; delegate to the assay-builder skill.
- Do not create manuscript structure, writer configs, or bibliography files — reserve those decisions for writing/bibliography skills.
- Do not treat quarantine contents as evidence, cite them, or copy them out before verification.
- Do not mark a claim verified without checking the linked source or artifact actually supports it.
- Do not hand-edit `evidence/claims.jsonl`; use `paperflow claim` commands.
- Do not block work on unverified claims that are not headed for the manuscript; the ledger is for claims that matter.

## Reporting

After acting, report: which invariant was involved, what entered or left quarantine, which claims were added/verified/rejected (with ids), and any files flagged for manual review. `paperflow status` gives the summary numbers.
