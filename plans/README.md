# Plans

Planned at commit `cbe7c26` (2026-12-09).

| # | Plan | Priority | Effort | Risk | Depends on | Status |
|---|---|---|---|---|---|---|
| 001 | [Store owns write rules](001-store-owns-write-rules.md) | P1 | M | LOW | — | done |
| 002 | [Validate `--name=value` flags in CLI](002-cli-equals-flag-validation.md) | P2 | S | LOW | — | done |
| 003 | [Ignore non-todo `.md` files in todos dir](003-ignore-non-todo-md-files.md) | P2 | S | LOW | — | done |

## Execution order

All three plans are independent and can be executed in any order (or in parallel on separate branches; only `CHANGELOG.md` and `todos.test.mjs` have minor merge points). Recommended order: `001` → `002` → `003`.

## Deferred notes (not planned)

- **Docs drift**: minor drift between README/docstrings and current behavior can be folded into a release pass; not worth a separate plan.
- **Splitting `force`**: `force` currently means both "override another session's claim" and "steal a stale lock" across store functions. Left unified in `001`; revisit only if UI confirmation for stale locks is desired.
