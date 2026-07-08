# {{project}}

A paper-direction research workspace, managed by Assay with the Paperflow archetype.

The base holds structure and integrity invariants. Behavior comes from skills:
writing, figures, and bibliography tools plug in through the path roles in
`paperflow.yaml` — this workspace does not prescribe how you write.

| Path | Purpose |
| --- | --- |
| `inbox/` | Unverified input. AI packages are quarantined under `inbox/ai-packages/`. |
| `sources/` | Literature and external evidence. Bibliography home by default. |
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

Use `assay status` / `assay check` for workspace health, and `paperflow status`
for intake/claims health.
