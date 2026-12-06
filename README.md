# Pi Todos

A file-backed project backlog shared by Pi's `/todos` interactive list, the agent's `todo` tool, and the standalone `project-todo` CLI.

## Install

From the npm registry:

```sh
pi install npm:@juanbenjumea/pi-todos
```

Or from GitHub, if you prefer to track `main`:

```sh
pi install git:github.com/huaxel/pi-todos
```

Restart Pi or use `/reload`. Sync updates with `pi update --extensions`. Remove any old local package registration or standalone `todos.ts` copy to avoid duplicate registrations.

`0.2.0` was published by hand, so it carries no build provenance. Later releases are cut from tags and publish through GitHub OIDC with a provenance attestation, which `npm view <pkg> dist.attestations` reports.

The standalone CLI uses the same store and runs with Node 22.18+ from a Git install or a checkout of this package:

```sh
node project-todo/cli.mts list
node project-todo/cli.mts add "Write the tests"
```

An **npm** install places the package under `node_modules`, where Node refuses to strip TypeScript (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), so the CLI cannot run from there. Inside Pi, the `todo` tool and `/todos` work with either install route.

On dotfiles-managed hosts, Home Manager exposes that CLI as `project-todo` and points it at Pi's managed Git checkout. Run `pi update --extensions` to populate the checkout; no separate development clone is needed.

## Storage and Git

The backlog lives under `.pi/todos` relative to the project working directory. `PI_TODO_PATH` still selects a different path, absolute or relative to that working directory. All three interfaces use the same files.

- Creating a todo exposes `.pi/todos` in the project ignore rules, whether the directory is new or already existed from an earlier version. The rest of `.pi` stays ignored, nothing is staged automatically, and reading the backlog never edits those rules.
- The backlog's own `.gitignore` excludes `*.lock`, `settings.json`, and `.trash/`. Ignore rules do not untrack files you already added.
- List and validate warn if Git ignores the backlog, which happens when other rules defeat the exception. A custom `PI_TODO_PATH` keeps its own project ignore rules.
- With files from the backlog in the Git index, automatic cleanup defaults to off. Otherwise it moves todos that have been closed and untouched for seven days to `.trash/` on Pi startup. An explicit `gc` in the backlog's `settings.json` overrides the default.

## Verify

Use Node 24, Git, and `npm ci`, then run `npm run typecheck` and `npm test`.
