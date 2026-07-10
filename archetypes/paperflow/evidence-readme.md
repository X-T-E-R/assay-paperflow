# evidence/

The claims ledger and verification notes.

- `claims.jsonl` — one claim per line, managed by `paperflow claim add | import | update | link | verify | list | trace`. A claim links a statement to the sources and artifacts that support it.
- `claims.md` — optional generated human-readable view. Regenerate it from the ledger; never edit it as a second claim source.
- `design-review.md`, `experiment-plan.freeze.json`, and `plan-amendments.jsonl` — S2 review/freeze evidence resolved through `design_review`, `plan_snapshot`, and `plan_amendments`; do not fold mutable amendments into the frozen plan.
- Verification notes, comparison tables, and audit material live alongside as ordinary files.

The invariants this directory serves: a claim that reaches the manuscript must
trace to at least one source or artifact, and a confirmatory analysis must trace
to a reviewed frozen plan plus time-valid amendments. `paperflow status`
reports claims that are still unverified.
