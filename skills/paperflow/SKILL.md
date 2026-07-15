---
name: paperflow
description: "Initialize, diagnose, and safeguard current-schema AI4S research workspaces built on the Assay paperflow archetype. Use for fresh Paperflow workspaces, mounted Paper Search history, runtime/provider health, AI-package quarantine, claims, evidence tracing, and semantic path roles. Assay remains the owner of .assay and workspace updates."
metadata:
  short-description: Paper-direction research workspace guards
---

# Paperflow

Paperflow is the AI4S runtime entry point for an Assay-managed research workspace. It does not replace Assay's `.assay/` lifecycle or scientific authoring tools.

## Division of labor

| Concern | Owner |
| --- | --- |
| `.assay/`, workspace structure, check, update, ADR, iteration, knowledge | `assay` CLI (assay-builder skill) |
| Fresh atomic init wrapper, runtime, provider/evidence doctor, claims and intake | `paperflow` CLI (this skill) |
| Writing, figures, bibliography, statistics | Other skills, via path roles |
| Literature/patent discovery, identifier lookup, citation traversal, and durable search runs | Paper Search; Paperflow reads the mounted `search_runs` role |

When a task is about workspace lifecycle, use the assay-builder skill. When it is about producing content (prose, figures, analyses), use the relevant domain skill and resolve locations through path roles.

Fresh workspaces declare a Paper Search `paperflow` context in
`paper-search.toml`; its `runs.root` matches the `search_runs` role. Run Paper
Search normally from any nested workspace directory, then use `paperflow search
history`, `show`, or `candidates` to read the same durable run directly. Do not
copy runs per search. Mounted candidates remain unreviewed: do not copy them
into `source_ledger`, write `bibliography`, sync Zotero, or treat them as
verified evidence automatically. A successful material download is selected by
default and is stored through the generated Paper Search roles; selected
resources may project to Zotero only when the user-level connection and
effective workspace binding durably request it. Selection and Zotero projection
still do not make a resource verified evidence.

## Invoke the CLI

Run `scripts/paperflow.mjs` relative to this skill's root; it walks up through the install junction to the repo and invokes the built CLI:

```bash
node <skill-root>/scripts/paperflow.mjs <command>
```

If the CLI reports it is not built, build the repo once: `pnpm install && pnpm build` at the repo root.

## Create a workspace

Use Paperflow's fresh-only wrapper. It invokes the public Assay CLI in staging and publishes only an absent destination:

```bash
paperflow init <dir> --name <name> --pack-root <ai4s-pack> --assay-cli <assay-or-assay.mjs>
assay check --root <dir>
```

Fresh init wires exact-pack providers that are currently discoverable as installed Agent Skills into the workspace-local `.agents/skills/` root. This is capability exposure only: it does not write a provider lock or claim that runtime conditions are satisfied. Pass repeatable `--skill-root <dir>` for explicit installed roots, or `--no-wire-skills` to opt out.

Paperflow supports only current-schema workspaces created by `paperflow init`. If an existing directory lacks `ai4s.yaml` or current runtime roles, inspect it read-only and initialize a new absent destination. Never adopt or modify the existing directory in place.

## Invariants (what to enforce, not when)

These are guards, not a workflow. Apply whichever one the current action touches; there is no required order and no mandatory health ritual.

1. **Raw inputs stay raw.** Never edit `data/raw/` in place; derived work goes to `data/processed/` with the deriving script in `code/`.
2. **AI output is quarantined until verified.** Any AI-generated package (zip or directory) enters through `paperflow intake <source> --label <label>`. Never unpack AI output directly into `sources/`, `data/`, `code/`, `figures/`, or `manuscript/`. After intake, fill `claims_to_verify.md` in the quarantine directory, verify claims, and only then move accepted material to formal locations. Review files flagged `review-binary` or `executable: true` in `MANIFEST.json` before use. Boundary: artifacts produced by gate-governed skills inside the workspace's own workflow write directly to their path roles and skip quarantine; `intake` is for external AI packages arriving from outside that workflow.
3. **Claims trace to evidence.** When a statement matters enough to reach the manuscript, record it: `paperflow claim add "<text>" --source <ref> --artifact <ref>`. Verification requires at least one link — the CLI enforces this. Use `paperflow claim trace <ref>` to answer "what supports this figure/statement".
4. **Resolve paths through roles.** Read locations from `paperflow.yaml` (`paperflow paths resolve <role>`) instead of hard-coding. Known roles include `bibliography`, `literature`, `source_ledger`, `search_runs`, `paper_search_workspace`, `paper_artifacts`, `paper_extractions`, `paper_exports`, `claims_ledger`, `claims_view`, `manuscript`, `figures`, `data_raw`, `sources`, `ai_packages`, plus lifecycle-artifact roles `idea_brief`, `experiment_plan`, `design_review`, `plan_snapshot`, `plan_amendments`, `narrative_arc`, `audit`, and `review`. `claims_view` is a generated human-readable projection; the ledger remains authoritative. `paper-search.toml` must keep every generated Paper Search root aligned with its matching role.

## Commands

```bash
paperflow init <absent-dir> --name <name> --pack-root <pack> [--dry-run]
paperflow skills wire --root <dir> --pack-root <pack> [--skill-root <dir>] [--apply] [--repair-managed]
paperflow skills unwire --root <dir> [--apply]
paperflow skills doctor --root <dir> --pack-root <pack> [--skill-root <dir>] [--json]
paperflow doctor --root <dir> --pack-root <pack> [--json]
paperflow intake <zip-or-dir> [--label <label>]        # quarantine an AI package
paperflow claim add "<text>" [--source <ref...>] [--artifact <ref...>] [--note <note>] [--meta key=value...]
paperflow claim import <file.jsonl>                    # bulk import; see --help for the input contract
paperflow claim link <id> [--source <ref...>] [--artifact <ref...>]
paperflow claim update <id> [--text <text>] [--note <note>] [--meta key=value...]
paperflow claim verify <id> [--status unverified|verified|rejected] [--note <note>]
paperflow claim list [--status unverified|verified|rejected] [--json] [--format table]
paperflow claim trace <path-fragment-or-claim-id>
paperflow search history [--limit <1-200>] [--json]
paperflow search show <run-id> [--json]
paperflow search candidates <run-id> [--json]
paperflow search backfill (--run <id> | --input <run-json-or->) [--paper-search <entrypoint>] [--dry-run] [--json]
paperflow paths list | paths resolve <role>
paperflow status [--json]                              # quarantined packages + claims counts
```

Workspace skill commands are preview-first. Only `--apply` mutates links or the local ownership registry; `--repair-managed` is limited to registry-proven broken links. Doctor is read-only.

`--meta` stores extension fields verbatim on the JSONL record (e.g. `verdict=partial confidence=medium integrity=pass`); they survive `link`/`update`/`verify` round-trips. `claim update` may replace the statement and merge extension fields, but rejects ledger-owned meta keys and duplicate statements. A real statement/meta change or a newly linked evidence path automatically resets `verified` to `unverified`; note-only updates and duplicate links do not. `verify --status unverified` remains available for invalidation caused outside those mutations. Evidence file paths always go through `--artifact`, not meta.

`claim import` never imports verification authority. Every row starts `unverified`; incoming `status`, verification provenance, and non-`locator-v1` locators are preserved as `imported_status`, `imported_verification`, and `imported_locator`. A current `locator-v1` value remains subject to normal identity validation.

Workspace-scoped commands take `--root <dir>`; otherwise they discover the nearest `paperflow.yaml`. Fresh `init` takes its absent destination as a positional argument instead.

## Anti-rules

- Do not run `assay init`/`adopt`/`update` logic yourself; delegate to the assay-builder skill.
- Do not create manuscript structure, writer configs, or bibliography files — reserve those decisions for writing/bibliography skills.
- Do not treat quarantine contents as evidence, cite them, or copy them out before verification.
- Do not mark a claim verified without checking the linked source or artifact actually supports it.
- Do not hand-edit `evidence/claims.jsonl`; use `paperflow claim` commands.
- Do not block work on unverified claims that are not headed for the manuscript; the ledger is for claims that matter.

## Reporting

After acting, report: which invariant was involved, what entered or left quarantine, which claims were added/verified/rejected (with ids), and any files flagged for manual review. `paperflow status` gives the summary numbers.
