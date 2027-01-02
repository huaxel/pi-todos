# Pi Todos

A file-backed project backlog shared by Pi's `/todos` interactive list, the agent's `todo` tool, and the standalone `project-todo` CLI.

## Install

```sh
pi install npm:@juanbenjumea/pi-todos
```

Or from GitHub, if you prefer to track `main`:

```sh
pi install git:github.com/huaxel/pi-todos
```

Restart Pi or use `/reload`. Sync updates with `pi update --extensions`. Remove any old local package registration or standalone `todos.ts` copy to avoid duplicate registrations.

`0.2.0` was published by hand, so it carries no build provenance. Later releases are cut from tags and publish through GitHub OIDC with a provenance attestation, which `npm view <pkg> dist.attestations` reports.

The standalone CLI uses the same store and ships compiled, so it runs from an npm install as well as from a checkout.

From the registry, the package's `project-todo` bin points at the built `dist/cli.mjs`:

```sh
npx --package @juanbenjumea/pi-todos project-todo list
npm install -g @juanbenjumea/pi-todos    # then plain `project-todo list`
```

From a checkout, run the TypeScript sources with Node 22.18+, which strips types outside `node_modules`:

```sh
node project-todo/cli.mts list
node project-todo/cli.mts add "Write the tests"
```

`npm run build` regenerates `dist/`, and `prepack` runs it, so the published tarball carries it while a git checkout does not. That build is the only CLI route that works under `node_modules`, where Node refuses to strip types (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`); a checkout keeps running the `.mts` sources instead, so a git install needs no toolchain. Inside Pi, the `todo` tool and `/todos` work with either install route.

The CLI exposes the same verbs as the `todo` tool: `list` (`--all`, `--json`, `--status`, `--tag`, `--query`, `--limit`), `show`, `add`, `update`, `append`, `claim`, `release`, `done`, `delete`, and `validate` (`--repair`). Search is one implementation in the store, ported from `pi-tui` (MIT) so the CLI can rank matches the way the TUI does without depending on a terminal package; a test compares the two on generated queries. `claim` records `$PI_TODO_SESSION`, else `cli:<user>@<host>`, so one invocation can release what another claimed while an agent's claim still needs `--force`. `done` follows the same rule, and the store accepts `open`, `in_progress`, `blocked`, and `closed` (storing `done` as its alias `closed`) and rejects other statuses and due dates that are not ISO calendar dates, whichever surface writes them. `validate` checks front matter, statuses, and due dates and exits non-zero when it reports issues, so it can gate a script. `--repair` rewrites what it can (keeping the original in `.trash/backups`), keeps the claim the file named, and still exits non-zero when a file stays broken, which happens while another session holds its lock: rerun then. Because a corrupt file is often claimed by a session that is gone, `--repair` is the one writer that acts without a claim: it takes the lock with permission to steal a stale one, and a fresh lock still refuses it.

A todo whose front matter no longer parses is left alone by every write: `update`, `append`, `claim`, `release`, and `done` report it instead of rewriting it with the empty record a failed parse would produce. `delete` still moves such a file to `.trash` untouched, respecting a claim its unreadable front matter still names, and `validate --repair` reconstructs it.

On dotfiles-managed hosts, Home Manager exposes that CLI as `project-todo` and points it at Pi's managed Git checkout. Run `pi update --extensions` to populate the checkout; no separate development clone is needed.

## Storage and Git

The backlog lives under `.pi/todos` relative to the project working directory. `PI_TODO_PATH` still selects a different path, absolute or relative to that working directory. All three interfaces use the same files.

- Creating a todo exposes `.pi/todos` in the project ignore rules, whether the directory is new or already existed from an earlier version. The rest of `.pi` stays ignored, nothing is staged automatically, and reading the backlog never edits those rules.
- The backlog's own `.gitignore` excludes `*.lock`, `settings.json`, and `.trash/`. Ignore rules do not untrack files you already added.
- List and validate warn if Git ignores the backlog, which happens when other rules defeat the exception. A custom `PI_TODO_PATH` keeps its own project ignore rules.
- With files from the backlog in the Git index, automatic cleanup defaults to off. Otherwise it moves todos that have been closed and untouched for seven days to `.trash/` on Pi startup. An explicit `gc` in the backlog's `settings.json` overrides the default.

## Verify

Use Node 22.18+ (CI runs Node 22; publishing uses Node 24), Git, and `npm ci`, then run `npm run typecheck`, `npm test`, and `node scripts/verify-tarball.mjs` (which builds through `prepack` and checks the changelog version). `npm test` runs the example suite and `properties.test.mjs`, which generates front-matter and lock inputs with fast-check (a dev dependency) instead of enumerating them by hand. The tarball gate packs the artifact, loads the extension from it, and runs the built CLI from a `node_modules` path, so a `files` entry that drops a module or a build that still imports `.mts` fails before publish.

Contention is checked separately: `npm run check:locks` builds the CLI and spawns several processes against one backlog, asserting that acknowledged appends land exactly once, that repair keeps the lines it rewrites, and that a delete loses no acknowledged append. It takes seconds and spawns processes, so it runs before a release rather than on every commit.

## Release

Release notes should stay around 2-3 rows (about 200 words); CI and the publish workflow run `npm run check:release-notes`, and you can enable the tracked pre-push hook once per clone with `git config core.hooksPath .githooks`.

1. Bump `version` in `package.json`, add that version's `## [x.y.z]` section to `CHANGELOG.md` (Pi shows it on update, and the tarball gate fails if the newest heading and the manifest disagree), and commit both.
2. Tag that commit `v<version>` and push the tag. `Publish to npm` runs the same gates as CI, refuses to republish an existing version, exchanges a GitHub OIDC token for a short-lived npm token, and then verifies the packed artifact is downloadable.
3. Approve the deployment, if the npm trust configuration requires it.

Trusted publishing is configured per package on npmjs.com (repository `huaxel/pi-todos`, workflow `publish.yml`), so it can only match a package the registry already knows. **The first version of a new package name must be published by hand** — from a checkout, `npm publish --access public` — and its trusted publisher added afterwards. Until then the exchange fails with `OIDC token exchange error - package not found`, which is what happened to `0.2.0`.
