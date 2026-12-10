# Plan 001: The store enforces status, due-date, and claim rules for every write

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat cbe7c26..HEAD -- project-todo/store.mts project-todo/cli.mts extensions/todos.ts todos.test.mjs README.md CHANGELOG.md`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: LOW
- **Depends on**: none
- **Category**: bug
- **Planned at**: commit `cbe7c26`, 2026-12-09

## Why this matters

This package has three surfaces that write the same todo files: the Pi agent
`todo` tool and `/todos` UI (`extensions/todos.ts`), and the standalone
`project-todo` CLI (`project-todo/cli.mts`). All of them call the shared store
(`project-todo/store.mts`), but two rules are enforced by only some callers:

1. **Field validation** (status must be one of `open, in_progress, blocked,
   closed, done`; due must be a real ISO calendar date) lives only in the
   agent tool. The CLI writes anything: `project-todo add "x" --status finished
   --due tomorrow` stores `"status": "finished"` and `"due": "tomorrow"`.
   `finished` is not recognized as closed, so such a todo stays open forever
   and is never garbage-collected; a bad due date silently sorts last.
2. **The claim guard** ("a todo claimed by session S can only be changed by S
   unless `force`") is skipped by `updateTodoStatus`, which `project-todo done`
   uses. Reproduced: with a todo claimed by `agent-1`, `project-todo update
   <id> --status closed` is refused, but `project-todo done <id>` closes it and
   silently clears the agent's claim. The README promises "an agent's claim
   still needs `--force`".

The decided design: **the store owns these rules**. Store write functions
validate their input and return the existing `{ error: string }` shape;
surfaces only report the error. This prevents any future surface (or an
external importer of the published `project-todo/store.mts`) from
re-introducing the divergence.

## Current state

Files:

- `project-todo/store.mts` — shared store; all writes go through it.
- `project-todo/cli.mts` — standalone CLI; calls store functions.
- `extensions/todos.ts` — Pi extension: agent `todo` tool + `/todos` TUI.
- `todos.test.mjs` — example test suite (one script; `assert` prints `ok:` or
  `FAIL:` and exits 1 on first failure). Run by `npm test`.

Validation that exists today, only in the extension — `extensions/todos.ts:689-703`:

```ts
function validateTodoFields(params: { status?: string; due?: string }): string | null {
	if (params.status !== undefined && !["open", "in_progress", "blocked", "closed", "done"].includes(params.status.trim().toLowerCase())) {
		return `Invalid status: ${params.status}. Use open, in_progress, blocked, closed, or done.`;
	}
	if (params.due) {
		const dateMatch = /^(\d{4}-\d{2}-\d{2})(?:$|T)/.exec(params.due);
		const parsed = Date.parse(params.due);
		const calendarDate = dateMatch ? new Date(`${dateMatch[1]}T00:00:00.000Z`) : null;
		const calendarDateValid = Boolean(calendarDate && Number.isFinite(calendarDate.getTime()) && calendarDate.toISOString().slice(0, 10) === dateMatch?.[1]);
		if (!dateMatch || !Number.isFinite(parsed) || !calendarDateValid) {
			return `Invalid due date: ${params.due}. Use ISO date or datetime.`;
		}
	}
	return null;
}
```

Called only at `extensions/todos.ts:985` (tool `create`) and `:1009` (tool `update`):

```ts
const fieldError = validateTodoFields(params);
if (fieldError) return { content: [{ type: "text", text: fieldError }], details: { action: "create", error: fieldError } };
```

(The `update` one uses `action: "update"`.)

Status-only write without a claim guard — `project-todo/store.mts:658-691`:

```ts
export async function updateTodoStatus(
	todosDir: string,
	id: string,
	status: string,
	owner: TodoLockOwner,
	stealStale = false,
): Promise<TodoRecord | { error: string }> {
	...
	const result = await withTodoLock(todosDir, normalizedId, owner, async () => {
		const existing = ensureTodoExists(filePath, normalizedId);
		if (!existing) return { error: `Todo ${displayTodoId(id)} not found` } as const;
		const wasClosed = isTodoClosed(existing.status);
		existing.status = status;
		clearAssignmentIfClosed(existing);
		await writeTodoFile(filePath, existing);
		if (!wasClosed && isTodoClosed(existing.status)) notifyBoard("closed", existing);
		return existing;
	}, stealStale);
	...
}
```

The guarded general update — `project-todo/store.mts:1001-1054` (`updateTodo`).
It validates the id, checks the file exists, takes the lock, then:

```ts
const assigned = existing.assigned_to_session;
if (assigned && assigned !== owner.session && !force) {
	return { error: `Todo ${displayId} is assigned to session ${assigned}. Use force to override.` } as const;
}
const wasClosed = isTodoClosed(existing.status);
existing.id = normalizedId;
if (patch.title !== undefined) existing.title = patch.title;
if (patch.status !== undefined) existing.status = patch.status.trim().toLowerCase();
...
if (patch.due !== undefined) existing.due = patch.due || undefined;
...
clearAssignmentIfClosed(existing);
await writeTodoFile(filePath, existing);
if (!wasClosed && isTodoClosed(existing.status)) notifyBoard("closed", existing);
```

In `updateTodo`, `force` means both "override another session's claim" and
"steal a stale lock" (it is passed as the 5th arg of `withTodoLock`).

`createTodo` — `project-todo/store.mts:698-719` — starts with
`await ensureTodosDir(todosDir, { expose: true });` (which may edit the
project `.gitignore`) and then writes; it never validates status/due.

Callers of `updateTodoStatus`:

- `project-todo/cli.mts:261-266`:
  ```ts
  case "done": {
  	const id = checkedId(args[0]);
  	unwrap(await updateTodoStatus(dir, id, "closed", owner()));
  	console.log(`${formatTodoId(id)} closed`);
  	return;
  }
  ```
- `extensions/todos.ts:1430-1431` (`/todos` close/reopen menu action — a human in the UI):
  ```ts
  const nextStatus = action === "close" ? "closed" : "open";
  const result = await updateTodoStatus(todosDir, record.id, nextStatus, lockOwner(ctx));
  ```
- `todos.test.mjs:203` and `:217` (tests; keep working unchanged).

Precedent for a human UI override: the `/todos` "release" action already calls
`releaseTodoAssignment(todosDir, record.id, lockOwner(ctx), true)` (force).

A test that currently encodes the bug — `todos.test.mjs:332-335`:

```js
const forcedUpdate = standalone("update", cliId, "--title", "CLI renamed", "--status", "in-progress", "--force");
assert(forcedUpdate.status === 0, `CLI update with --force: ${forcedUpdate.stderr}`);
const renamed = await run({ action: "get", id: cliId });
assert(renamed.details.todo.title === "CLI renamed" && renamed.details.todo.status === "in-progress", "CLI update wrote title and status");
```

Conventions to match:

- Store functions return `T | { error: string }` and never throw for user errors. See `claimTodoAssignment` (`store.mts:781`).
- Tabs for indentation in `.mts`/`.ts`; 2 spaces in `.mjs` tests.
- Error messages must stay **byte-identical**: tests match `"Invalid status"`, `"Invalid due date"`, `"assigned to session"`.
- CLI errors: throw `Error`; `main().catch` prints `project-todo: <message>` and sets exit code 1. Use `unwrap(...)` on store results.

## Invariants this plan must keep

1. A status **written** by any surface is lowercased, trimmed, and in `open | in_progress | blocked | closed | done`.
2. A due date **written** is absent or a real ISO calendar date/datetime; `due: ""` in a patch still **clears** the due date.
3. A claimed todo can only be changed by its claimer unless `force` is passed.
4. **Legacy data stays editable**: validation checks only the *incoming* fields (the patch / create input), never the stored record. A file whose stored status is `in-progress` must still accept a title-only update.
5. Existing error message text is unchanged.

## Commands you will need

| Purpose   | Command                 | Expected on success |
|-----------|-------------------------|---------------------|
| Install   | `npm ci`                | exit 0 (only if `node_modules` is missing) |
| Typecheck | `npm run typecheck`     | exit 0, no output after the tsc line |
| Tests     | `npm test`              | exit 0; last line `ALL PROPERTY TESTS PASSED`; no line starting with `FAIL:` |
| Tarball   | `node scripts/verify-tarball.mjs` | exit 0 |

Node 22.18+ (Node 24 recommended) is required: the tests run `.mts` sources directly.

## Scope

**In scope** (the only files you should modify):

- `project-todo/store.mts`
- `project-todo/cli.mts`
- `extensions/todos.ts`
- `todos.test.mjs`
- `README.md` (one sentence, step 6)
- `CHANGELOG.md` (add an `## [Unreleased]` section, step 6)

**Out of scope** (do NOT touch):

- `package.json` version — releases are cut by the maintainer.
- The tool's TypeBox schema (`TodoParams` in `extensions/todos.ts`). Do not turn `status` into an enum; that changes the LLM-visible schema.
- `releaseTodoAssignment`, `claimTodoAssignment`, `deleteTodo`, `appendTodoText` — already guarded.
- Splitting `force` into separate "override claim" / "steal stale lock" flags — deferred (see Maintenance notes).
- `dist/` — build output, git-ignored.

## Git workflow

- Branch: `advisor/001-store-owns-write-rules`
- Commit messages: plain imperative sentence, no prefix, matching `git log` (e.g. `Give the CLI the same search as the TUI and the tool`). Suggested: `Enforce status, due, and claim rules in the store`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Add characterization tests that fail today

In `todos.test.mjs`, directly **after** line 335 (the `"CLI update wrote title and status"` assert) — i.e. while `cliId` exists and is unclaimed — no; insert the new block right **before** the line `const limited = standalone("list", "--limit", "1", "--json");` (around line 349). At that point `cliId` exists and is unclaimed. Add:

```js
// The store, not each surface, enforces field and claim rules.
const badStatus = standalone("add", "Bad CLI status", "--status", "finished");
assert(badStatus.status !== 0 && badStatus.stderr.includes("Invalid status"), "CLI add rejects an unknown status");
const badDue = standalone("add", "Bad CLI due", "--due", "tomorrow");
assert(badDue.status !== 0 && badDue.stderr.includes("Invalid due date"), "CLI add rejects an invalid due date");
const badUpdate = standalone("update", cliId, "--status", "finished");
assert(badUpdate.status !== 0 && badUpdate.stderr.includes("Invalid status"), "CLI update rejects an unknown status");
await run({ action: "claim", id: cliId });
const foreignDone = standalone("done", cliId);
assert(foreignDone.status !== 0 && /assigned to session/.test(foreignDone.stderr), "CLI done refuses another session's claim");
const forcedDone = standalone("done", cliId, "--force");
assert(forcedDone.status === 0, `CLI done --force closes a claimed todo: ${forcedDone.stderr}`);
const forcedClosed = (await run({ action: "get", id: cliId })).details.todo;
assert(forcedClosed.status === "closed" && forcedClosed.assigned_to_session === undefined, "forced done closes and clears the claim");
await run({ action: "update", id: cliId, status: "open" });
```

Also, right after the `validate + repair` section's last assert (`"validate clean after repair"`, around line 251) — anywhere `td` exists and `updateTodo` is imported — add the legacy-data check:

```js
// Validation applies to incoming fields only, so legacy statuses stay editable.
writeFileSync(path.join(td, "1e9ac701.md"), JSON.stringify({ id: "1e9ac701", title: "Legacy", tags: [], status: "in-progress", created_at: "2026-01-01T00:00:00.000Z" }, null, 2) + "\n");
const legacy = await updateTodo(td, "1e9ac701", { title: "Legacy renamed" }, { session: "test-session" });
assert(!("error" in legacy) && legacy.status === "in-progress" && legacy.title === "Legacy renamed", "a title-only update keeps a legacy status");
const legacyBad = await updateTodo(td, "1e9ac701", { status: "in-progress" }, { session: "test-session" });
assert("error" in legacyBad && legacyBad.error.includes("Invalid status"), "writing a non-standard status is still rejected");
unlinkSync(path.join(td, "1e9ac701.md"));
```

(`writeFileSync`, `unlinkSync`, `updateTodo` are already imported at the top of the file.)

**Verify**: `npm test` → exits 1 with `FAIL: CLI add rejects an unknown status` (the legacy check passes already, since it runs earlier; confirm you see `ok: a title-only update keeps a legacy status` and `FAIL` only on the new CLI assert). If the legacy *second* assert (`writing a non-standard status is still rejected`) fails, that is expected before step 2 — in that case the first FAIL line is that one. Either FAIL is acceptable here; any other FAIL is a STOP.

### Step 2: Move validation into the store and enforce it in `createTodo` and `updateTodo`

In `project-todo/store.mts`:

1. Near the other constants at the top (after line 19), add:
   ```ts
   export const TODO_STATUSES = ["open", "in_progress", "blocked", "closed", "done"] as const;
   ```
2. Add an **exported** function `validateTodoFields` with the exact body from `extensions/todos.ts:689-703`, but replace the inline status array with `TODO_STATUSES` (cast for `.includes`: `(TODO_STATUSES as readonly string[]).includes(...)`). Keep both error strings byte-identical. Place it right after `isTodoClosed` (line ~79).
3. In `createTodo` (line ~698), make the **first** statement:
   ```ts
   const fieldError = validateTodoFields(input);
   if (fieldError) return { error: fieldError };
   ```
   It must come before `ensureTodosDir`, so a rejected create has no side effects.
4. In `updateTodo` (line ~1001), immediately after the `validateTodoId` check (before `existsSync`), add:
   ```ts
   const fieldError = validateTodoFields(patch);
   if (fieldError) return { error: fieldError };
   ```
   Validate `patch` only — never `existing` (invariant 4).

**Verify**: `npm run typecheck` → exit 0. `npm test` → the first FAIL (if any) is now `CLI done refuses another session's claim`; the `CLI add rejects…`, `CLI update rejects…`, and `writing a non-standard status is still rejected` asserts print `ok:`. Also the old test at line 335 now FAILs or the `forcedUpdate` assert at 333 fails (`in-progress` is rejected) — that is fixed in step 4; if that is the first FAIL, proceed.

### Step 3: Route `updateTodoStatus` through `updateTodo`

Replace the body of `updateTodoStatus` in `project-todo/store.mts` so it delegates, and rename the 5th parameter to `force`:

```ts
/** Status-only update; same validation and claim guard as `updateTodo`. */
export async function updateTodoStatus(
	todosDir: string,
	id: string,
	status: string,
	owner: TodoLockOwner,
	force = false,
): Promise<TodoRecord | { error: string }> {
	return updateTodo(todosDir, id, { status }, owner, force);
}
```

Function declarations are hoisted, so its position before `updateTodo` is fine. Board notification and `clearAssignmentIfClosed` already happen inside `updateTodo`; do not duplicate them.

**Verify**: `npm run typecheck` → exit 0.

### Step 4: Update the callers

1. `project-todo/cli.mts` `case "done"` (line ~261): pass force:
   ```ts
   unwrap(await updateTodoStatus(dir, id, "closed", owner(), parsed.has("force")));
   ```
   and update the usage line `  done TODO-ID           Close a task` to `  done TODO-ID [--force]  Close a task`.
2. `extensions/todos.ts:1431` (`/todos` close/reopen): pass `true` as the 5th argument, keeping today's behavior that a human in the UI can close a claimed todo (same as the UI's release action):
   ```ts
   const result = await updateTodoStatus(todosDir, record.id, nextStatus, lockOwner(ctx), true);
   ```
3. `extensions/todos.ts`: delete the local `validateTodoFields` function (lines 689-703) and import it from `../project-todo/store.mts` instead (add `validateTodoFields,` to the existing import list at lines ~56-86). Keep the two call sites at `:985` and `:1009` unchanged — they still give the tool an early, identically worded error.
4. `todos.test.mjs:332` and `:335`: change `"in-progress"` to `"in_progress"` (both occurrences on those lines only).

**Verify**:
- `npm run typecheck` → exit 0
- `npm test` → exit 0, no `FAIL:` line, last line `ALL PROPERTY TESTS PASSED`
- `grep -n "function validateTodoFields" extensions/todos.ts project-todo/store.mts` → exactly one match, in `project-todo/store.mts`
- `grep -n '"in-progress"' todos.test.mjs` → only the two lines inside the legacy-data block from step 1

### Step 5: Run the packaging gate

**Verify**: `node scripts/verify-tarball.mjs` → exit 0.

### Step 6: Document the behavior change

1. `README.md`: in the paragraph beginning "The CLI exposes the same verbs as the `todo` tool", after the sentence ending "…while an agent's claim still needs `--force`.", add: `` `done` follows the same rule, and the store rejects statuses other than `open`, `in_progress`, `blocked`, `closed`, and `done`, and due dates that are not ISO calendar dates, whichever surface writes them. ``
2. `CHANGELOG.md`: insert above `## [0.4.0] - 2026-12-06`:
   ```markdown
   ## [Unreleased]

   ### Fixed

   - `project-todo done` no longer closes a todo another session has claimed; pass `--force` to override, as with `update`.
   - The CLI rejects unknown statuses and invalid due dates, as the `todo` tool already did. The rules now live in the store, so every surface shares them.
   ```

**Verify**: `npm test` → exit 0 (the tarball gate in step 5 checks the newest *versioned* heading; re-run `node scripts/verify-tarball.mjs` → exit 0. If it now fails because of the `[Unreleased]` heading, remove that heading line and the blank line after it, keep the bullets under a `## [Unreleased]`-less note is NOT acceptable — instead STOP and report).

## Test plan

New asserts (all in `todos.test.mjs`, following the existing `assert(cond, "message")` + `standalone(...)` pattern, e.g. lines 345-346 `CLI release --force drops another session's claim`):

- CLI `add --status finished` → exit≠0, `Invalid status`
- CLI `add --due tomorrow` → exit≠0, `Invalid due date`
- CLI `update <id> --status finished` → exit≠0
- CLI `done` on another session's claim → exit≠0, `assigned to session`
- CLI `done --force` → exit 0, status `closed`, assignment cleared
- Store `updateTodo` title-only on a legacy `in-progress` file → succeeds, status preserved
- Store `updateTodo` writing `in-progress` → `Invalid status`

Existing tests that must keep passing unchanged: tool `invalid status rejected` (line 64), `status is normalized before storage` (66), the three due-date asserts (68-72), board no-op close via `updateTodoStatus` (203-208), the racing close (213-226).

## Done criteria

- [ ] `npm run typecheck` exits 0
- [ ] `npm test` exits 0 with no `FAIL:` line and the 7 new `ok:` lines from the Test plan present
- [ ] `node scripts/verify-tarball.mjs` exits 0
- [ ] `grep -n "function validateTodoFields" -r project-todo extensions` → one match, in `project-todo/store.mts`
- [ ] `grep -n "stealStale" project-todo/store.mts` shows no match inside `updateTodoStatus` (other functions may still use the name)
- [ ] `git status --short` lists only in-scope files (plus `plans/README.md`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- The excerpts in "Current state" do not match the live code.
- Any existing test other than lines 332-335 fails after step 4 — especially the board notification tests (`a repeat claim, a repeat release, and a re-close each post nothing`, `a closer that loses the lock and retries does not post twice`); that means delegating to `updateTodo` changed notification behavior.
- Making the store validate breaks a caller you did not expect (e.g. `grep -rn "createTodo\|updateTodo" --include=*.ts --include=*.mts --include=*.mjs .` finds callers beyond `cli.mts`, `extensions/todos.ts`, `todos.test.mjs`, `properties.test.mjs`).
- The tarball gate rejects the `[Unreleased]` changelog heading.
- You find yourself wanting to change the tool schema or split `force`.

## Maintenance notes

- **`force` is overloaded**: it both overrides another session's claim and steals a stale lock. The `/todos` close/reopen action now passes `force: true`, so a human closing from the UI also steals a *stale* lock without the confirmation prompt (fresh locks are never stolen). This matches the UI's existing release action. If a confirmation is wanted, split `force` into `{ overrideClaim, stealStaleLock }` in a follow-up — it touches every guarded store function.
- **Legacy statuses**: files written before this change may hold statuses like `in-progress` or `finished`. They load and stay editable; only *writing* such a status is rejected. A future `validate` enhancement could report them; deliberately not done here.
- Reviewers: confirm `createTodo` validates **before** `ensureTodosDir`, and `updateTodo` validates `patch`, not `existing`.
- `TODO_STATUSES` is now the single source of the vocabulary; if a status is added, update it and the error message text together.
