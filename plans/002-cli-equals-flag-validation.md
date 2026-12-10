# Plan 002: Reject unknown and boolean `--name=value` flags in the CLI

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat cbe7c26..HEAD -- project-todo/cli.mts todos.test.mjs CHANGELOG.md`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: bug
- **Planned at**: commit `cbe7c26`, 2026-12-09

## Why this matters

`project-todo`'s flag parser rejects unknown `--foo` flags when separated by a
space, but bypasses all validation whenever the token contains `=`:

1. `project-todo list --bogus=1` (or `--statu=open`, a typo) silently succeeds
   and ignores the flag, instead of failing with `unknown flag`.
2. `project-todo list --all=false` or `project-todo delete <id> --force=false`
   stores `"all" -> ["false"]` and then `parsed.has("all")` returns `true` —
   passing `=false` to a boolean flag silently turns it **on**.
3. `project-todo list --=value` silently records an empty flag name `""`.

Validating the flag name in the `=` branch fixes all three without changing
any valid `--flag=value` invocation (including `--due=` to clear a due date
and `--title=a=b` with `=` in the value).

## Current state

Files:

- `project-todo/cli.mts` — standalone CLI argument parser (`parse`, lines 56-85).
- `todos.test.mjs` — CLI test section around line 349.

`project-todo/cli.mts:47-85`:

```ts
const VALUE_FLAGS = new Set(["status", "tag", "query", "due", "title", "body", "limit"]);
const BOOL_FLAGS = new Set(["all", "json", "force", "repair"]);

interface Parsed {
	args: string[];
	has: (name: string) => boolean;
	value: (name: string) => string | undefined;
	values: (name: string) => string[];
}

function parse(argv: string[]): Parsed {
	const args: string[] = [];
	const flags = new Map<string, string[]>();
	const add = (name: string, value: string) => {
		flags.set(name, [...(flags.get(name) ?? []), value]);
	};
	for (let index = 0; index < argv.length; index += 1) {
		const token = argv[index];
		if (!token.startsWith("--")) {
			args.push(token);
			continue;
		}
		const body = token.slice(2);
		const equals = body.indexOf("=");
		if (equals !== -1) {
			add(body.slice(0, equals), body.slice(equals + 1));
			continue;
		}
		if (BOOL_FLAGS.has(body)) {
			add(body, "");
			continue;
		}
		if (!VALUE_FLAGS.has(body)) throw new Error(`unknown flag --${body}\n\n${usage}`);
		const value = argv[index + 1];
		if (value === undefined) throw new Error(`--${body} needs a value`);
		add(body, value);
		index += 1;
	}
	return {
		args,
		has: (name) => flags.has(name),
		value: (name) => flags.get(name)?.at(-1),
		values: (name) => flags.get(name) ?? [],
	};
}
```

Existing CLI flag test in `todos.test.mjs:351-352`:

```js
const unknownFlag = standalone("list", "--bogus");
assert(unknownFlag.status !== 0 && unknownFlag.stderr.includes("unknown flag"), "CLI rejects an unknown flag");
```

Conventions to match:

- Tabs in `.mts`; 2 spaces in `.mjs` tests.
- CLI errors throw `Error` (printed as `project-todo: <message>`, exit code 1).
- Unknown-flag errors include `\n\n${usage}` just like the non-`=` branch.

## Invariants this plan must keep

1. `--<value-flag>=<value>` still works for every flag in `VALUE_FLAGS`, including empty values (`--due=`) and values containing `=` (`--title=a=b`).
2. `--<bool-flag>=<anything>` fails with a clear error naming the flag (`--<name> does not take a value`); it never silently enables the flag.
3. `--<unknown>=<anything>` (including `--=foo`) fails with `unknown flag --<name>`.

## Commands you will need

| Purpose   | Command                           | Expected on success |
|-----------|-----------------------------------|---------------------|
| Typecheck | `npm run typecheck`               | exit 0, no output after the tsc line |
| Tests     | `npm test`                        | exit 0; last line `ALL PROPERTY TESTS PASSED`; no `FAIL:` line |
| Tarball   | `node scripts/verify-tarball.mjs` | exit 0 |

## Scope

**In scope**:

- `project-todo/cli.mts`
- `todos.test.mjs`
- `CHANGELOG.md` (add bullet under `## [Unreleased]` if present, else skip — see step 4)

**Out of scope**:

- Adding short flags (`-f`), `--` end-of-options handling, or per-subcommand flag schemas.
- `package.json` version.

## Git workflow

- Branch: `advisor/002-cli-equals-flag-validation`
- Commit message: `Validate --name=value flags in the CLI parser`
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Add characterization tests that fail today

In `todos.test.mjs`, directly after the existing `unknownFlag` assert (around line 352), add:

```js
const unknownEqualsFlag = standalone("list", "--bogus=1");
assert(unknownEqualsFlag.status !== 0 && unknownEqualsFlag.stderr.includes("unknown flag"), "CLI rejects an unknown --flag=value");
const boolEqualsFlag = standalone("list", "--all=false");
assert(boolEqualsFlag.status !== 0 && boolEqualsFlag.stderr.includes("does not take a value"), "CLI rejects a value on a boolean flag");
const emptyEqualsFlag = standalone("list", "--=1");
assert(emptyEqualsFlag.status !== 0 && emptyEqualsFlag.stderr.includes("unknown flag"), "CLI rejects an empty --=value flag");
assert(standalone("list", "--status=closed", "--json").status === 0, "CLI accepts --value-flag=value");
```

**Verify**: `npm test` → exits 1 with `FAIL: CLI rejects an unknown --flag=value`. Any earlier failure is a STOP.

### Step 2: Validate flag names in the `equals !== -1` branch

In `project-todo/cli.mts`, replace lines 71-74:

```ts
		if (equals !== -1) {
			add(body.slice(0, equals), body.slice(equals + 1));
			continue;
		}
```

with:

```ts
		if (equals !== -1) {
			const name = body.slice(0, equals);
			const value = body.slice(equals + 1);
			if (BOOL_FLAGS.has(name)) throw new Error(`--${name} does not take a value\n\n${usage}`);
			if (!VALUE_FLAGS.has(name)) throw new Error(`unknown flag --${name}\n\n${usage}`);
			add(name, value);
			continue;
		}
```

**Verify**:
- `npm run typecheck` → exit 0
- `npm test` → exit 0, no `FAIL:` line, last line `ALL PROPERTY TESTS PASSED`

### Step 3: Run the packaging gate

**Verify**: `node scripts/verify-tarball.mjs` → exit 0.

### Step 4: Update `CHANGELOG.md`

If `CHANGELOG.md` already has an `## [Unreleased]` section (e.g. if Plan 001 was already applied), add under `### Fixed`:

```markdown
- `project-todo` now rejects unknown `--flag=value` options and rejects values passed to boolean flags (such as `--force=false`).
```

If `CHANGELOG.md` does not yet have `## [Unreleased]`, insert:

```markdown
## [Unreleased]

### Fixed

- `project-todo` now rejects unknown `--flag=value` options and rejects values passed to boolean flags (such as `--force=false`).
```

above `## [0.4.0] - 2026-12-06`, then re-run `node scripts/verify-tarball.mjs` (the regex in `scripts/verify-tarball.mjs` matches `^## +\[?v?(\d+\.\d+\.\d+)`, so `[Unreleased]` is skipped cleanly).

**Verify**: `node scripts/verify-tarball.mjs` → exit 0.

## Test plan

New asserts in `todos.test.mjs`:

- `list --bogus=1` → exit ≠ 0, stderr contains `unknown flag`
- `list --all=false` → exit ≠ 0, stderr contains `does not take a value`
- `list --=1` → exit ≠ 0, stderr contains `unknown flag`
- `list --status=closed --json` → exit 0

## Done criteria

- [ ] `npm run typecheck` exits 0
- [ ] `npm test` exits 0 with no `FAIL:` line and the 4 new `ok:` lines present
- [ ] `node scripts/verify-tarball.mjs` exits 0
- [ ] `git status --short` lists only in-scope files (plus `plans/README.md`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- `parse` in `project-todo/cli.mts` does not match the excerpt in "Current state".
- Any existing test fails after step 2.
- `node scripts/verify-tarball.mjs` rejects the `[Unreleased]` heading.
