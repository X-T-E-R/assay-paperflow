# inbox/ai-packages/

Quarantine area for AI-generated packages. Populated by `paperflow intake`.

Each package lands in `YYYY-MM-DD_<label>/` with:

- `source_package.zip` — the original archive (zip intake only).
- `extracted_readonly/` — extracted or copied content. Treat as read-only.
- `MANIFEST.json` — per-file sha256, binary/executable classification, status.
- `claims_to_verify.md` — claims made by the package that need verification.
- `intake_report.md` — extraction safety report and triage checklist.

Do not cite anything in this directory as evidence. Verify first, record the
claim with `paperflow claim add`, then move accepted material to its formal
location.
