# evidence/

The claims ledger and verification notes.

- `claims.jsonl` — one claim per line, managed by `paperflow claim add | import | update | link | verify | list | trace`. A claim links a statement to the sources and artifacts that support it.
- `claims.md` — optional generated human-readable view. Regenerate it from the ledger; never edit it as a second claim source.
- Verification notes, comparison tables, and audit material live alongside as ordinary files.

The invariant this directory serves: a claim that reaches the manuscript must
trace to at least one source or artifact. `paperflow status` reports claims
that are still unverified.
