# Plan 003: Ignore non-todo `.md` files in the todos directory

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat cbe7c26..HEAD -- project-todo/store.mts extensions/todos.ts todos.test.mjs CHANGELOG.md`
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

Every todo file created by the store is named `<8-hex-chars>.md` (validated by
`TODO_ID_PATTERN = /^[a-f0-9]{8}$/i`), and `get`/`update`/`claim`/`delete` all
refuse any ID that does not match that pattern. Yet four directory scans treat
**every** `*.md` file in `.pi/todos/` as a todo:

1. `listTodos` (`project-todo/store.mts:615`) lists `README.md` or `notes.md`
   as a phantom open todo (`TODO-README`) that cannot be opened, updated, or
   deleted because `validateTodoId("README")` rejects it.
2. `validateTodos` (`project-todo/store.mts:912`) reports `README.md` as
   `"missing or broken JSON front matter"` — and `validate --repair`
   **rewrites** `README.md` in place by prepending a JSON front-matter block
   (leaving the original in `.trash/backups/`).
3. `garbageCollectTodos` (`extensions/todos.ts:647`) reads non-todo `.md`
   files during startup GC.
4. `before_agent_start` (`extensions/todos.ts:890`) treats a stray `README.md`
   as proof that the project has a todo backlog and injects the todo prompt
   guideline into every session.

Sharing one filename helper (`todoIdFromFilename`) in `project-todo/store.mts`
across all four call sites ensures non-todo Markdown files in `.pi/todos/` are
ignored consistently and never corrupted by `--repair`.

## Current state

Files:

- `project-todo/store.mts` — defines `TODO_ID_PATTERN` (line 13), `listTodos`
  (lines 605-638), and `validateTodos` (lines 904-973).
- `extensions/todos.ts` — defines `garbageCollectTodos` (lines 636-687) and
  `before_agent_start` (lines 883-902).
- `todos.test.mjs` — validate + repair tests around line 238.

`project-todo/store.mts:12-13`:

```ts
const TODO_ID_PREFIX = "TODO-";
const TODO_ID_PATTERN = /^[a-f0-9]{8}$/i;
```

`project-todo/store.mts:614-617` (`listTodos`):

```ts
	for (const entry of entries) {
		if (!entry.endsWith(".md")) continue;
		const id = entry.slice(0, -3);
		const filePath = path.join(todosDir, entry);
```

`project-todo/store.mts:912-914` (`validateTodos`):

```ts
	for (const entry of entries.filter((e) => e.endsWith(".md"))) {
		const id = entry.slice(0, -3);
		const filePath = path.join(todosDir, entry);
```

`extensions/todos.ts:645-650` (`garbageCollectTodos`):

```ts
	await Promise.all(
		entries
			.filter((entry) => entry.endsWith(".md"))
			.map(async (entry) => {
				const id = entry.slice(0, -3);
				const filePath = path.join(todosDir, entry);
```

`extensions/todos.ts:888-893` (`before_agent_start`):

```ts
		let hasTodos = false;
		try {
			hasTodos = readdirSync(todosDir).some((e) => e.endsWith(".md"));
		} catch {
			return;
		}
```

Conventions to match:

- Tabs in `.mts`/`.ts`; 2 spaces in `.mjs` tests.
- All other todo ID helpers (`formatTodoId`, `normalizeTodoId`, `validateTodoId`, `displayTodoId`) live in `project-todo/store.mts` lines 50-75 and are imported by `extensions/todos.ts`.

## Invariants this plan must keep

1. Any `<8-hex-chars>.md` file (case-insensitive, matching `TODO_ID_PATTERN`) continues to be listed, validated, repaired, GC'd, and detected at session start exactly as before.
2. Any `.md` file whose stem does not match `TODO_ID_PATTERN` (e.g. `README.md`, `notes.md`, `.md`, `1234.md`) is ignored by `listTodos`, `validateTodos` (including `--repair`), `garbageCollectTodos`, and `before_agent_start`, and is never modified or moved.
3. No `.endsWith(".md")` directory scan remains in `project-todo/store.mts` or `extensions/todos.ts` outside `todoIdFromFilename`.

## Commands you will need

| Purpose   | Command                           | Expected on success |
|-----------|-----------------------------------|---------------------|
| Typecheck | `npm run typecheck`               | exit 0, no output after the tsc line |
| Tests     | `npm test`                        | exit 0; last line `ALL PROPERTY TESTS PASSED`; no `FAIL:` line |
| Tarball   | `node scripts/verify-tarball.mjs` | exit 0 |

## Scope

**In scope**:

- `project-todo/store.mts`
- `extensions/todos.ts`
- `todos.test.mjs`
- `CHANGELOG.md` (add bullet under `## [Unreleased]`, step 5)

**Out of scope**:

- Reporting stray `.md` files as warnings in `validate` (deliberately ignored quietly so repos with a `.pi/todos/README.md` keep validating cleanly).
- `package.json` version.

## Git workflow

- Branch: `advisor/003-ignore-non-todo-md-files`
- Commit message: `Ignore non-todo markdown files in the todos directory`
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Add characterization tests that fail today

In `todos.test.mjs`, directly after the `validate + repair` section's last assert (`"validate clean after repair"`, around line 251), add:

```js
// Non-todo markdown files in the todos directory are ignored and never rewritten.
const readmePath = path.join(td, "README.md");
const readmeText = "# Project backlog notes\n\nHuman documentation, not a todo.\n";
writeFileSync(readmePath, readmeText);
const listedWithReadme = await run({ action: "list-all" });
assert(
  !listedWithReadme.details.todos.some((todo) => todo.id === "README"),
  "list ignores non-todo markdown files like README.md",
);
const validatedWithReadme = await run({ action: "validate", repair: true });
assert(
  validatedWithReadme.details.issues === 0 && readFileSync(readmePath, "utf8") === readmeText,
  "validate --repair ignores and preserves non-todo markdown files",
);
unlinkSync(readmePath);
```

Also verify `before_agent_start` does not treat a README-only directory as a backlog: right after the `unlinkSync(readmePath);` line, add:

```js
const readmeOnlyDir = mkdtempSync(path.join(tmpdir(), "pi-todos-readme-only-"));
mkdirSync(path.join(readmeOnlyDir, ".pi", "todos"), { recursive: true });
writeFileSync(path.join(readmeOnlyDir, ".pi", "todos", "README.md"), readmeText);
const savedPathEnv = process.env.PI_TODO_PATH;
delete process.env.PI_TODO_PATH;
try {
  const beforeStart = ext.handlers.get("before_agent_start") ?? [];
  const promptGuidelines = [];
  for (const fn of beforeStart) {
    fn({ systemPromptOptions: { promptGuidelines } }, { cwd: readmeOnlyDir });
  }
  assert(promptGuidelines.length === 0, "before_agent_start ignores directories containing only README.md");
} finally {
  if (savedPathEnv !== undefined) process.env.PI_TODO_PATH = savedPathEnv;
  rmSync(readmeOnlyDir, { recursive: true, force: true });
}
```

(`ext.handlers.get("session_start")` is used the same way at line 416 of `todos.test.mjs`.)

**Verify**: `npm test` → exits 1 with `FAIL: list ignores non-todo markdown files like README.md`. Any earlier failure is a STOP.

### Step 2: Add `todoIdFromFilename` to `project-todo/store.mts` and use it there

1. In `project-todo/store.mts`, right after `displayTodoId` (around line 75), add:
   ```ts
   export function todoIdFromFilename(entry: string): string | null {
   	if (!entry.endsWith(".md")) return null;
   	const id = entry.slice(0, -3);
   	return TODO_ID_PATTERN.test(id) ? id : null;
   }
   ```
2. In `listTodos` (around line 615), replace:
   ```ts
   	for (const entry of entries) {
   		if (!entry.endsWith(".md")) continue;
   		const id = entry.slice(0, -3);
   ```
   with:
   ```ts
   	for (const entry of entries) {
   		const id = todoIdFromFilename(entry);
   		if (!id) continue;
   ```
3. In `validateTodos` (around line 912), replace:
   ```ts
   	for (const entry of entries.filter((e) => e.endsWith(".md"))) {
   		const id = entry.slice(0, -3);
   ```
   with:
   ```ts
   	for (const entry of entries) {
   		const id = todoIdFromFilename(entry);
   		if (!id) continue;
   ```

**Verify**: `npm run typecheck` → exit 0.

### Step 3: Use `todoIdFromFilename` in `extensions/todos.ts`

1. Add `todoIdFromFilename,` to the import list from `../project-todo/store.mts` in `extensions/todos.ts`.
2. In `garbageCollectTodos` (around lines 646-649), replace:
   ```ts
   		entries
   			.filter((entry) => entry.endsWith(".md"))
   			.map(async (entry) => {
   				const id = entry.slice(0, -3);
   ```
   with:
   ```ts
   		entries
   			.map((entry) => ({ entry, id: todoIdFromFilename(entry) }))
   			.filter((item): item is { entry: string; id: string } => item.id !== null)
   			.map(async ({ entry, id }) => {
   ```
3. In `before_agent_start` (around line 890), replace:
   ```ts
   			hasTodos = readdirSync(todosDir).some((e) => e.endsWith(".md"));
   ```
   with:
   ```ts
   			hasTodos = readdirSync(todosDir).some((e) => todoIdFromFilename(e) !== null);
   ```

**Verify**:
- `npm run typecheck` → exit 0
- `npm test` → exit 0, no `FAIL:` line, last line `ALL PROPERTY TESTS PASSED`
- `grep -n 'endsWith("\.md")' project-todo/store.mts extensions/todos.ts` → exactly one match, inside `todoIdFromFilename` in `project-todo/store.mts`

### Step 4: Run the packaging gate

**Verify**: `node scripts/verify-tarball.mjs` → exit 0.

### Step 5: Update `CHANGELOG.md`

Add under `## [Unreleased]` → `### Fixed` (creating the `## [Unreleased]` section above `## [0.4.0] - 2026-12-06` if not already present):

```markdown
- Non-todo Markdown files in `.pi/todos/` (such as `README.md`) are now ignored by `list`, `validate --repair`, startup garbage collection, and backlog detection instead of being treated as broken todos.
```

**Verify**: `node scripts/verify-tarball.mjs` → exit 0.

## Test plan

New asserts in `todos.test.mjs`:

- `list-all` omits `README.md` in `todosDir`
- `validate --repair` reports 0 issues and leaves `README.md` byte-identical
- `before_agent_start` adds no prompt guideline when `.pi/todos/` contains only `README.md`

Existing tests that must keep passing unchanged:

- `deadbeef.md` malformed todo validate + repair (lines 239-251)
- `badc0de1.md` CLI validate + repair (lines 353-361)
- `deadbeef.md` GC test (lines 571-581)

## Done criteria

- [ ] `npm run typecheck` exits 0
- [ ] `npm test` exits 0 with no `FAIL:` line and the 3 new `ok:` lines present
- [ ] `node scripts/verify-tarball.mjs` exits 0
- [ ] `grep -n 'endsWith("\.md")' project-todo/store.mts extensions/todos.ts` shows only the single line inside `todoIdFromFilename`
- [ ] `git status --short` lists only in-scope files (plus `plans/README.md`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- Any of the 4 `.endsWith(".md")` call sites do not match "Current state".
- Any existing test fails after step 3 (e.g. a test fixture uses a non-8-hex todo filename).
- `node scripts/verify-tarball.mjs` rejects the `[Unreleased]` heading.
