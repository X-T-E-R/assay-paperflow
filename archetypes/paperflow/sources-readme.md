# sources/

Literature and external evidence. This is the default bibliography home
(`bibliography` role points to `sources/references.bib`).

Suggested, not enforced:

- One folder per source or per citekey when a source has processing notes.
- Keep provenance next to the material: where it came from, when, and how it
  was obtained.

Bibliography management (Zotero, Better BibTeX, etc.) belongs to skills; they
find this location through the `sources` and `bibliography` roles in
`paperflow.yaml`.

AI4S literature stages use `literature` for the reader-facing review/reading
notes and `source_ledger` for the generated source-verification JSONL. The
ledger is workflow evidence, not prose to paste into a manuscript.

`search_runs` points to `sources/search/runs`. Paper Search discovers the root
`paper-search.toml` from nested directories and writes each full durable run
there once. Paperflow reads those mounted runs directly; no per-search import is
needed. Search hits remain unreviewed candidates and do not modify the
bibliography or become verified evidence automatically.

The same root config routes selected Paper Search resources and material files:

- `paper_search_workspace` stores the selected-item catalog, material metadata,
  and integration receipts.
- `paper_artifacts` stores downloaded PDFs and other original artifacts.
- `paper_extractions` stores extracted Markdown, JSON, and provider assets.
- `paper_exports` stores explicit portable exports.

A successful download selects the resource by default. Set
`material.downloadDisposition = "materialized"` in `paper-search.toml` when a
workspace should keep downloads standalone until an explicit selection.
