# data/

- `raw/` — inputs as they arrived. Raw stays raw: never edit in place.
- `processed/` — anything derived. Keep the deriving script in `code/` so the
  path from raw to processed stays reproducible.

Dataset documentation, DVC, or provenance tooling belongs to skills; they find
these locations through the `data_raw` and `data_processed` roles.
