# Changelog

## [0.5.0] - 2026-12-09

### Added

- Opt-in Vercel Board notifications for claim, release, and close events across the CLI, the `todo` tool, and `/todos`. Set `PI_BOARD_CHANNEL` to enable them. Posts include the todo title and status, but never the body.

### Fixed

- `project-todo done` no longer closes a todo another session has claimed; pass `--force` to override, as with `update`.
- The CLI rejects unknown statuses and invalid due dates, as the `todo` tool already did. The rules now live in the store, so every surface shares them.
- `project-todo` now rejects unknown `--flag=value` options and rejects values passed to boolean flags (such as `--force=false`).
- Non-todo Markdown files in `.pi/todos/` (such as `README.md`) are now ignored by `list`, `validate --repair`, startup garbage collection, and backlog detection instead of being treated as broken todos.

## [0.4.0] - 2026-12-06

### Added

- `project-todo list --query <text>` searches ids, titles, tags, assignments, and due dates, and every token must match. `--query due:2027` and `--query <hex id>` both work.
- Property-based tests (`properties.test.mjs`, fast-check) for the front-matter scanner and serializer and for the lock; `npm test` runs them alongside the example suite.

### Changed

- Search is one implementation in the store, ported from `pi-tui` (MIT) so the CLI can rank matches the way the TUI does without depending on a terminal package. The `/todos` selector, the `todo` tool, and the CLI now share it, and a test compares the port against `pi-tui`'s scorer.

## [0.3.0] - 2026-12-06

### Added

- The package ships a built CLI in `dist/` with a `project-todo` bin, so an npm install can run it with plain Node. Previously the tarball carried only TypeScript, which Node refuses to strip under `node_modules`, so npm users got the extension and no CLI.
- CLI verbs `update`, `append`, `claim`, `release`, `delete`, and `validate --repair`, with `--status`, `--tag`, `--title`, `--body`, `--due`, `--limit`, `--force`, `--json`, and `--all`. Claims are attributed to `$PI_TODO_SESSION`, else `cli:<user>@<host>`, so one invocation can release what another claimed.
- The tarball gate runs the built CLI from a `node_modules` path and rejects a build that still imports `.mts`.

### Changed

- `claim`, `release`, `update`, `append`, `delete`, `validate`, and the exact filters now live in the store and serve both the agent tool and the CLI.
- A failed OIDC token exchange names the missing package instead of printing raw JSON, and the README records that the first version of a package name must be published by hand before a trusted publisher can match.

## [0.2.1] - 2026-12-06

### Changed

- Corrected the install documentation: the registry route, the Git route, and where the standalone CLI can run.

## [0.2.0] - 2026-12-06

### Added

- A file-backed backlog under `.pi/todos`, shared by Pi's `/todos` list, the agent's `todo` tool, and the `project-todo` CLI, with per-todo locks and an ignore-rule exception so the backlog can be committed.

Published by hand, so this version carries no build provenance.
