# Changelog

## [0.7.1] - 2027-01-02

### Fixed

- A todo whose front matter stopped parsing is no longer blanked: `update`, `append`, `claim`, `release`, and `done` report it and point at `validate --repair`, while `delete` and repair still honour the claim the unreadable file names.
- `validate` reports what it finds in that run, and `--repair` fails only while a file stays broken, including when a live lock blocks the rewrite.
- `project-todo` rejects flags the command does not read instead of dropping their values, and accepts `--` so a title can begin with a dash. Todo bodies, the `/todos` detail fields, and CLI error messages strip terminal escapes, and front matter is located with the store's scanner rather than a guessed brace.

### Changed

- Publishing runs `npm run check:locks`, which spawns real processes against one backlog to prove an acknowledged append lands exactly once.

## [0.7.0] - 2026-12-30

### Changed

- `done` is stored as `closed`, and `list --status done` returns the closed group instead of an empty list.
- `validate` checks statuses and due dates as well as front matter, and `--repair` resets an invalid status to `open` and clears an invalid due date.
- `project-todo` rejects invalid `--limit` values and value flags followed by another flag.
- CLI and TUI output strip terminal control characters, and the `/todos` selector shows due dates.
- `/todos` delete passes `--force` after confirmation, and stale-lock errors point CLI users at `--force`.

### Fixed

- Lock restore cannot overwrite a lock acquired in the meantime, and garbage collection counts todos it could not move.
- CI and publish run `npm run check:release-notes` instead of relying on the opt-in pre-push hook.

## [0.6.1] - 2026-12-12

### Fixed

- Garbage collection names trashed files the way `delete` does (`<id>-<timestamp>.md`), so collecting a todo whose earlier copy already sits in `.trash/` no longer overwrites that copy.
- `claim` with no session id now reports an invalid id or a missing todo instead of asking for a session first.

## [0.6.0] - 2026-12-12

### Changed

- Simplified the store and the extension: every write goes through one locked read-modify-write path, and the extension no longer re-checks what the store already validates. Together with the removals below, the extension, store, and CLI shrink from about 3,130 lines to 1,820.
- The `todo` tool's `list` action now handles `status` the same way as `project-todo list`: an exact status such as `done` or `blocked` returns those todos. Before, `list` dropped closed statuses even when you asked for them.
- The `/todos` delete confirmation now says the todo moves to `.trash`. It used to say the deletion could not be undone.

### Removed

- Vercel Board notifications (`PI_BOARD_CHANNEL`, `PI_BOARD_PROFILE`, `PI_BOARD_BIN`). The todo files stay the only coordination layer.
- `project-todo view`, which needed RexPad at `~/.local/bin/rexpad`. Use `project-todo list` instead.
- The `lockTtlMs` setting. Locks now always go stale after 30 minutes; a `settings.json` that still sets it keeps the key with no effect.
- `updateTodoStatus` and `ensureTodoExists` are gone from the store API. Use `updateTodo(dir, id, { status })` and `getTodo(dir, id)` instead.
- Ignore rules that older versions wrote more than once are no longer collapsed. The duplicates do nothing, and new writes never create them.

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
