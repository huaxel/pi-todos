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

The CLI exposes the same verbs as the `todo` tool: `list` (`--all`, `--json`, `--status`, `--tag`, `--query`, `--limit`), `show`, `add`, `update`, `append`, `claim`, `release`, `done`, `delete`, `validate` (`--repair`), and `view`. Search is one implementation in the store, ported from `pi-tui` (MIT) so the CLI can rank matches the way the TUI does without depending on a terminal package; a test compares the two on generated queries. `claim` records `$PI_TODO_SESSION`, else `cli:<user>@<host>`, so one invocation can release what another claimed while an agent's claim still needs `--force`. `done` follows the same rule, and the store rejects statuses other than `open`, `in_progress`, `blocked`, `closed`, and `done`, and due dates that are not ISO calendar dates, whichever surface writes them. `validate` exits non-zero when it reports issues and `--repair` resolves them, so it can gate a script.

On dotfiles-managed hosts, Home Manager exposes that CLI as `project-todo` and points it at Pi's managed Git checkout. Run `pi update --extensions` to populate the checkout; no separate development clone is needed.

## Storage and Git

The backlog lives under `.pi/todos` relative to the project working directory. `PI_TODO_PATH` still selects a different path, absolute or relative to that working directory. All three interfaces use the same files.

- Creating a todo exposes `.pi/todos` in the project ignore rules, whether the directory is new or already existed from an earlier version. The rest of `.pi` stays ignored, nothing is staged automatically, and reading the backlog never edits those rules.
- The backlog's own `.gitignore` excludes `*.lock`, `settings.json`, and `.trash/`. Ignore rules do not untrack files you already added.
- List and validate warn if Git ignores the backlog, which happens when other rules defeat the exception. A custom `PI_TODO_PATH` keeps its own project ignore rules.
- With files from the backlog in the Git index, automatic cleanup defaults to off. Otherwise it moves todos that have been closed and untouched for seven days to `.trash/` on Pi startup. An explicit `gc` in the backlog's `settings.json` overrides the default.

## Optional Vercel Board sync

The todo files remain the source of truth. If you also want lifecycle events (claim, release, close) posted to a [Vercel Board](https://vercel.com/docs/board) as a coordination/notification layer, set:

```sh
PI_BOARD_CHANNEL=general   # channel to post to (required to enable)
PI_BOARD_PROFILE=pi        # agent profile name for --as (default: pi)
PI_BOARD_BIN=vercel        # vercel CLI binary (default: vercel)
```

Only metadata is posted (`[TODO-xxxxxxxx] <event> (status=...) <title>`, labeled `todo=<id>`, with `--no-sync`); todo bodies never leave the repo. The store emits the events, so the `todo` tool, `/todos`, and the `project-todo` CLI all post the same way, and each transition posts once even when surfaces race. Notifications are best-effort and never block: the post is detached, so a missing CLI, a logged-out state, or a slow board leaves the todo operation complete and immediate.

## Verify

Use Node 24, Git, and `npm ci`, then run `npm run typecheck`, `npm test`, and `node scripts/verify-tarball.mjs` (which builds through `prepack` and checks the changelog version). `npm test` runs the example suite and `properties.test.mjs`, which generates front-matter and lock inputs with fast-check (a dev dependency) instead of enumerating them by hand. The tarball gate packs the artifact, loads the extension from it, and runs the built CLI from a `node_modules` path, so a `files` entry that drops a module or a build that still imports `.mts` fails before publish.

## Release

1. Bump `version` in `package.json`, add that version's `## [x.y.z]` section to `CHANGELOG.md` (Pi shows it on update, and the tarball gate fails if the newest heading and the manifest disagree), and commit both.
2. Tag that commit `v<version>` and push the tag. `Publish to npm` runs the same gates as CI, refuses to republish an existing version, exchanges a GitHub OIDC token for a short-lived npm token, and then verifies the packed artifact is downloadable.
3. Approve the deployment, if the npm trust configuration requires it.

Trusted publishing is configured per package on npmjs.com (repository `huaxel/pi-todos`, workflow `publish.yml`), so it can only match a package the registry already knows. **The first version of a new package name must be published by hand** — from a checkout, `npm publish --access public` — and its trusted publisher added afterwards. Until then the exchange fails with `OIDC token exchange error - package not found`, which is what happened to `0.2.0`.
