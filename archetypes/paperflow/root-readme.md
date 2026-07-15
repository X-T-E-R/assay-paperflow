# {{project}}

A Paperflow-backed AI4S research workspace, managed by Assay.

The base holds structure and integrity invariants. Behavior comes from skills:
writing, figures, and bibliography tools plug in through the path roles in
`paperflow.yaml` — this workspace does not prescribe how you write.

| Path | Purpose |
| --- | --- |
| `inbox/` | Unverified input. AI packages are quarantined under `inbox/ai-packages/`. |
| `sources/` | Literature and external evidence. Bibliography home by default. |
| `sources/search/runs/` | Project-context Paper Search durable runs, read directly by Paperflow. |
| `sources/search/workspace/` | Selected Paper Search catalog, material metadata, and integration receipts. |
| `sources/literature/artifacts/` | Downloaded PDFs and other original material files. |
| `sources/literature/extractions/` | Extracted Markdown, JSON, and related assets. |
| `evidence/` | Claims ledger and verification notes (`paperflow claim ...`). |
| `notes/` | Working notes and synthesis. |
| `data/` | `raw/` stays raw; derived work goes to `processed/`. |
| `code/` | Analysis scripts and pipelines. |
| `figures/` | Figure sources and outputs (figure skills land here). |
| `manuscript/` | Writing skills' territory; the base only reserves the location. |
| `systems/`, `knowledge/`, `iterations/` | Assay base: registered systems, accepted knowledge, iteration loop. |

Integrity invariants:

1. Raw inputs stay raw.
2. AI output is quarantined until verified (`paperflow intake`).
3. Claims that reach the manuscript trace to sources or artifacts (`paperflow claim`).

`ai4s.yaml` selects the portable workflow pack and policy. Durable run events and
validator receipts live under the roles declared in `paperflow.yaml`; machine-local
locks and active-run pointers stay under ignored `.paperflow/local/`.

The root `paper-search.toml` declares this workspace as a Paper Search context.
Searches launched anywhere below the workspace write one durable run under the
`search_runs` role. Use `paperflow search history`, `show`, or `candidates` to
read that mounted history without copying or importing it.

Use `assay status` / `assay check` for Assay workspace health, `paperflow doctor`
for read-only runtime diagnostics, and `paperflow status` for research status.
