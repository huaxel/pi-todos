import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync, unlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireLock, claimTodoAssignment, listTodos, serializeValidateResult, updateTodo, validateTodos } from "./project-todo/store.mts";
import { DefaultResourceLoader, initTheme, SettingsManager } from "@earendil-works/pi-coding-agent";

const packageDir = path.dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(path.join(tmpdir(), "todos-test-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
delete process.env.PI_TODO_PATH;
const loader = new DefaultResourceLoader({
  cwd: tmp, agentDir: path.join(tmp, "agent"),
  settingsManager: SettingsManager.inMemory({ packages: [packageDir] }),
  noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
});
await loader.reload();
const result = loader.getExtensions();
if (result.errors.length) throw new Error(result.errors.map(e => e.path + ": " + e.error).join("\n"));
const matches = result.extensions.filter(e => e.tools.has("todo"));
if (matches.length !== 1) throw new Error(`expected one todo extension, found ${matches.length}`);
const ext = matches[0];
const def = ext.tools.get("todo").definition;

const td = path.join(tmp, ".pi", "todos");
const ctx = {
  cwd: tmp,
  hasUI: false,
  sessionManager: { getSessionId: () => "test-session", getSessionFile: () => path.join(tmp, "session.json") },
  ui: { notify: () => {}, confirm: async () => true },
};
const run = (params) => def.execute("call1", params, new AbortController().signal, () => {}, ctx);
const assert = (cond, msg) => { if (!cond) { console.log("FAIL:", msg); process.exit(1); } console.log("ok:", msg); };
const FRAME_CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f]/;
// A frame rendered while the process is attached to a terminal carries the
// renderer's own SGR styling (color, bold, italic), which is not a leak. Only
// sequences that came from content must never reach it, so drop the styling
// before checking, and report the first line that actually failed: the whole
// frame is under test, not line 1.
const assertFrameHasNoControlCharacters = (frame, msg) => {
  const plain = frame.replace(/\u001b\[[0-9;]*m/g, "");
  const offender = plain.split("\n").find((line) => FRAME_CONTROL_CHARS.test(line));
  assert(!offender, offender ? `${msg}: ${JSON.stringify(offender)}` : msg);
};

const a = await run({ action: "create", title: "Add tests", tags: ["qa"], body: "write tests" });
assert(a.details.action === "create" && !a.details.error, "create #1");
const aId = a.details.todo.id;
const b = await run({ action: "create", title: "Ship feature", tags: ["dev"] });
assert(b.details.action === "create", "create #2");
const bId = b.details.todo.id;

let r = await run({ action: "list" });
assert(r.details.todos.length === 2, "list returns 2 open todos");
r = await run({ action: "list", tag: "qa" });
assert(r.details.todos.length === 1 && r.details.todos[0].id === aId, "list filter by tag");
r = await run({ action: "list-all", status: "closed" });
assert(r.details.todos.length === 0, "list-all status=closed -> 0");
r = await run({ action: "list", query: "ship" });
assert(r.details.todos.length === 1 && r.details.todos[0].id === bId, "list fuzzy query");
r = await run({ action: "list-all", limit: 1 });
assert(r.details.todos.length === 1, "list-all limit=1");

const closedForFilter = await run({ action: "create", title: "Closed filter" });
await run({ action: "update", id: closedForFilter.details.todo.id, status: "closed" });
r = await run({ action: "list", status: "closed" });
assert(r.details.todos.length === 1 && r.details.todos[0].id === closedForFilter.details.todo.id, "list status=closed returns closed todos");
r = await run({ action: "list", limit: 1 });
assert(r.details.todos.length === 1 && r.details.todos.every((todo) => todo.status !== "closed"), "list applies limit after excluding closed todos");
r = await run({ action: "create", title: "Bad status", status: "bogus" });
assert(r.details.error?.includes("Invalid status"), "invalid status rejected");
const normalizedStatus = await run({ action: "create", title: "Normalized status", status: " Done " });
assert(normalizedStatus.details.todo.status === "closed", "done is normalized to closed before storage");
const doneFiltered = await run({ action: "list", status: "done" });
assert(doneFiltered.details.todos.some((todo) => todo.id === normalizedStatus.details.todo.id), "status=done is an alias for the closed group");
r = await run({ action: "create", title: "Bad date", due: "2026-99-44" });
assert(r.details.error?.includes("Invalid due date"), "invalid due date rejected");
r = await run({ action: "create", title: "Impossible date", due: "2026-02-30" });
assert(r.details.error?.includes("Invalid due date"), "impossible calendar date rejected");
r = await run({ action: "create", title: "Impossible datetime", due: "2026-02-30T12:00:00Z" });
assert(r.details.error?.includes("Invalid due date"), "impossible datetime calendar date rejected");
await run({ action: "delete", id: normalizedStatus.details.todo.id });
await run({ action: "delete", id: closedForFilter.details.todo.id });
assert(readdirSync(path.join(td, ".trash")).some((f) => f.startsWith(closedForFilter.details.todo.id)), "delete moves todo to trash");

r = await run({ action: "claim", id: aId });
assert(r.details.todo.assigned_to_session === "test-session", "claim assigns session");
// same session re-claim is a no-op success
r = await run({ action: "claim", id: aId });
assert(!r.details.error, "re-claim by owner is idempotent");
// another session cannot claim without force
const ctx2 = { ...ctx, sessionManager: { getSessionId: () => "other-session", getSessionFile: () => path.join(tmp, "session2.json") } };
const run2 = (params) => def.execute("call1", params, new AbortController().signal, () => {}, ctx2);
r = await run2({ action: "claim", id: aId });
assert(r.details.error && r.details.error.includes("already assigned"), "claim without force refuses other session");
r = await run2({ action: "claim", id: aId, force: true });
assert(!r.details.error && r.details.todo.assigned_to_session === "other-session", "claim with force takes over");
r = await run({ action: "update", id: aId, title: "unauthorized" });
assert(r.details.error?.includes("assigned to session"), "update refuses another session's claim");
r = await run({ action: "append", id: aId, body: "unauthorized" });
assert(r.details.error?.includes("assigned to session"), "append refuses another session's claim");
r = await run({ action: "delete", id: aId });
assert(r.details.error?.includes("assigned to session"), "delete refuses another session's claim");
r = await run({ action: "claim", id: aId, force: true });
assert(!r.details.error && r.details.todo.assigned_to_session === "test-session", "original session force reclaims");
// Without a session, a bad input still reports the real problem rather than the
// missing identity.
const badIdClaim = await claimTodoAssignment(td, "not-an-id", {});
assert("error" in badIdClaim && badIdClaim.error.includes("Invalid todo id"), "claim with no session still reports an invalid id");
const missingClaim = await claimTodoAssignment(td, "ffffffff", {});
assert("error" in missingClaim && missingClaim.error.includes("not found"), "claim with no session still reports a missing todo");

const old = Date.now() - 40 * 60 * 1000;
const lockPath = path.join(td, aId + ".lock");
writeFileSync(lockPath, JSON.stringify({ id: aId, pid: 999, session: "other", created_at: new Date(old).toISOString() }));
utimesSync(lockPath, new Date(old), new Date(old));
r = await run({ action: "update", id: aId, status: "closed", force: true });
assert(!r.details.error, "force update steals stale lock");
assert(!readdirSync(td).some((f) => f.endsWith(".lock")), "stale lock removed after steal");

const lockPath2 = path.join(td, bId + ".lock");
writeFileSync(lockPath2, JSON.stringify({ id: bId, pid: 999, session: "other", created_at: new Date().toISOString() }));
r = await run({ action: "update", id: bId, title: "x" });
assert(r.details.error && r.details.error.includes("locked"), "fresh lock refuses update");
r = await run({ action: "update", id: bId, title: "x", force: true });
assert(r.details.error && r.details.error.includes("locked"), "force does not steal fresh lock");
writeFileSync(lockPath2, JSON.stringify({ id: bId, pid: 999, session: "other", created_at: new Date().toISOString() }));
utimesSync(lockPath2, new Date(old), new Date(old));
r = await run({ action: "update", id: bId, title: "x", force: true });
assert(!r.details.error, "stale lock stolen with force");

r = await run({ action: "release", id: bId });
assert(r.details.todo.assigned_to_session === undefined, "release clears assignment");
r = await run({ action: "delete", id: aId });
assert(r.details.action === "delete" && !r.details.error, "delete works");
assert(!readdirSync(td).includes(aId + ".md"), "todo file removed");

const bFile = readFileSync(path.join(td, bId + ".md"), "utf8");
assert(bFile.startsWith("{") && bFile.includes('"title": "x"') && bFile.includes('"status": "open"'), "markdown file with JSON front matter");

// --- updated_at + due ---
const c1 = await run({ action: "create", title: "Due later" });
const c2 = await run({ action: "create", title: "Due soon", due: "2026-08-01" });
assert(c1.details.todo.updated_at, "create sets updated_at");
const upd1 = await run({ action: "update", id: c1.details.todo.id, title: "Due later (edited)" });
assert(upd1.details.todo.updated_at >= c1.details.todo.updated_at, "update refreshes updated_at");
r = await run({ action: "list" });
const dueSoonFirst = r.details.todos[0].id === c2.details.todo.id;
assert(dueSoonFirst, "open todos sort by due asc (dated before undated)");
r = await run({ action: "get", id: c2.details.todo.id });
assert(r.details.todo.due === "2026-08-01", "due persisted in front matter");

// Two closers reaching one todo: the lock admits one at a time, nobody is
// silently skipped, and the todo ends closed with no lock left behind.
const raceTodo = (await run({ action: "create", title: "Racing close" })).details.todo;
const closers = await Promise.all([0, 1].map(() => updateTodo(td, raceTodo.id, { status: "closed" }, { session: "test-session" }, true)));
assert(closers.some((outcome) => !("error" in outcome)), "one of two simultaneous closers wins");
assert(closers.every((outcome) => !("error" in outcome) || /locked/.test(outcome.error)), "a losing closer is told the todo is locked");
assert((await run({ action: "get", id: raceTodo.id })).details.todo.status === "closed", "the raced todo ends closed");
assert(!readdirSync(td).some((f) => f.endsWith(".lock")), "no lock survives the race");
r = await run({ action: "list", status: " " });
assert(r.details.todos.every((todo) => todo.status !== "closed"), "a blank status filter still hides closed todos from list");
await run({ action: "delete", id: raceTodo.id });

// --- validate + repair ---
const good = await run({ action: "create", title: "Healthy" });
const badId = "deadbeef";
writeFileSync(path.join(td, badId + ".md"), "# broken todo\n\nno front matter here\n");
r = await run({ action: "validate" });
assert(r.details.action === "validate" && r.details.issues === 1, "validate reports 1 issue");
assert(r.details.repaired === 0, "validate without repair does nothing");
r = await run({ action: "validate", repair: true });
assert(r.details.repaired === 1, "validate repair fixes 1 file");
const fixed = readFileSync(path.join(td, badId + ".md"), "utf8");
assert(fixed.startsWith("{") && fixed.includes('"(untitled)"'), "repaired file has JSON front matter");
const backups = readdirSync(path.join(td, ".trash", "backups"));
assert(backups.some((f) => f.startsWith(badId)), "original backed up before repair");
r = await run({ action: "validate" });
assert(r.details.issues === 0, "validate clean after repair");

// Validation applies to incoming fields only, so legacy statuses stay editable.
writeFileSync(path.join(td, "1e9ac701.md"), JSON.stringify({ id: "1e9ac701", title: "Legacy", tags: [], status: "in-progress", created_at: "2026-01-01T00:00:00.000Z" }, null, 2) + "\n");
const legacy = await updateTodo(td, "1e9ac701", { title: "Legacy renamed" }, { session: "test-session" });
assert(!("error" in legacy) && legacy.status === "in-progress" && legacy.title === "Legacy renamed", "a title-only update keeps a legacy status");
const legacyBad = await updateTodo(td, "1e9ac701", { status: "in-progress" }, { session: "test-session" });
assert("error" in legacyBad && legacyBad.error.includes("Invalid status"), "writing a non-standard status is still rejected");
unlinkSync(path.join(td, "1e9ac701.md"));

// Non-todo markdown files in the todos directory are ignored and never rewritten.
const readmePath = path.join(td, "README.md");
const readmeText = "# Project backlog notes\n\nHuman documentation, not a todo.\n";
const upperHexPath = path.join(td, "FEEDFACE.md");
writeFileSync(readmePath, readmeText);
writeFileSync(upperHexPath, readmeText);
const listedWithReadme = await run({ action: "list-all" });
assert(
  !listedWithReadme.details.todos.some((todo) => todo.id === "README" || todo.id === "FEEDFACE"),
  "list ignores non-todo and non-canonical-case markdown files",
);
const validatedWithReadme = await run({ action: "validate", repair: true });
assert(
  validatedWithReadme.details.issues === 0 && readFileSync(readmePath, "utf8") === readmeText,
  "validate --repair ignores and preserves non-todo markdown files",
);
unlinkSync(readmePath);
unlinkSync(upperHexPath);

const readmeOnlyDir = mkdtempSync(path.join(tmpdir(), "pi-todos-readme-only-"));
mkdirSync(path.join(readmeOnlyDir, ".pi", "todos"), { recursive: true });
writeFileSync(path.join(readmeOnlyDir, ".pi", "todos", "README.md"), readmeText);
const savedPathEnv = process.env.PI_TODO_PATH;
delete process.env.PI_TODO_PATH;
try {
  const beforeStart = ext.handlers.get("before_agent_start") ?? [];
  assert(beforeStart.length > 0, "before_agent_start handler is registered");
  const promptGuidelines = [];
  for (const fn of beforeStart) {
    fn({ systemPromptOptions: { promptGuidelines } }, { cwd: readmeOnlyDir });
  }
  assert(promptGuidelines.length === 0, "before_agent_start ignores directories containing only README.md");
  writeFileSync(path.join(readmeOnlyDir, ".pi", "todos", "a1b2c3d4.md"), '{"id":"a1b2c3d4","title":"Real","status":"open","tags":[]}\n');
  for (const fn of beforeStart) {
    fn({ systemPromptOptions: { promptGuidelines } }, { cwd: readmeOnlyDir });
  }
  assert(promptGuidelines.length === 1, "before_agent_start adds guideline once a real todo file exists");
} finally {
  if (savedPathEnv !== undefined) process.env.PI_TODO_PATH = savedPathEnv;
  rmSync(readmeOnlyDir, { recursive: true, force: true });
}
// A stale-lock confirmation must not remove a replacement lock.
const raceId = "cafefeed";
const raceLock = path.join(td, `${raceId}.lock`);
writeFileSync(raceLock, JSON.stringify({ id: raceId, pid: 1, token: "old", created_at: new Date(old).toISOString() }));
utimesSync(raceLock, new Date(old), new Date(old));
const raceResult = await acquireLock(td, raceId, { confirm: async () => {
  writeFileSync(raceLock, JSON.stringify({ id: raceId, pid: 2, token: "replacement", created_at: new Date().toISOString() }));
  return true;
}});
assert(typeof raceResult === "object" && raceResult.error, "stale takeover rejects a changed lock");
assert(JSON.parse(readFileSync(raceLock, "utf8")).token === "replacement", "changed lock survives stale takeover");
unlinkSync(raceLock);

// cleanup extra todos
await run({ action: "delete", id: c1.details.todo.id });
await run({ action: "delete", id: c2.details.todo.id });
await run({ action: "delete", id: good.details.todo.id });
await run({ action: "delete", id: badId });

// A different process (no Pi imports or tool) can work on the same backlog.
const cli = path.join(packageDir, "project-todo", "cli.mts");
const standalone = (...args) => spawnSync(process.execPath, [cli, ...args], {
  cwd: tmp, env: { ...process.env, PI_TODO_PATH: td }, encoding: "utf8",
});
const created = standalone("add", "Outside Pi", "Shared notes");
assert(created.status === 0, `standalone add: ${created.stderr}`);
const externalId = created.stdout.trim();
const external = await run({ action: "get", id: externalId });
assert(external.details.todo?.body.trim() === "Shared notes", "Pi reads CLI-created notes");
assert(standalone("show", externalId).status === 0, "CLI reads by Pi todo ID");
const writeLock = path.join(td, `${external.details.todo.id}.lock`);
writeFileSync(writeLock, JSON.stringify({ session: "another agent" }));
const blocked = standalone("done", externalId);
assert(blocked.status !== 0 && blocked.stderr.includes("is locked"), "CLI respects an existing Pi write lock");
unlinkSync(writeLock);
assert(standalone("done", externalId).status === 0, "CLI closes an unlocked todo");
r = await run({ action: "get", id: externalId });
assert(r.details.todo?.status === "closed", "Pi sees the CLI status update");
const visible = standalone("list", "--json");
assert(visible.status === 0 && !JSON.parse(visible.stdout).some(todo => todo.id === r.details.todo.id), "CLI list hides closed todos");

const all = standalone("list", "--all", "--json");
assert(all.status === 0 && JSON.parse(all.stdout).some(todo => todo.id === r.details.todo.id), "CLI can list closed todos explicitly");

// The CLI exposes the same verbs as the tool, so both surfaces share one store.
const cliAdd = standalone("add", "CLI parity", "--tag", "cli", "--tag", "parity", "--due", "2026-01-02");
assert(cliAdd.status === 0, `CLI add with flags: ${cliAdd.stderr}`);
const cliId = cliAdd.stdout.trim();
const byTag = JSON.parse(standalone("list", "--tag", "parity", "--json").stdout);
assert(byTag.length === 1 && byTag[0].id === cliAdd.stdout.trim().slice("TODO-".length), "CLI list --tag filters by tag");
const withTags = await run({ action: "get", id: cliId });
assert(withTags.details.todo.tags.join(",") === "cli,parity" && withTags.details.todo.due === "2026-01-02", "CLI add stored repeated --tag and --due");

const claimed = standalone("claim", cliId);
assert(claimed.status === 0 && /claimed by cli:/.test(claimed.stdout), `CLI claim attributes a stable session: ${claimed.stderr}`);
const claimedTodo = await run({ action: "get", id: cliId });
assert(claimedTodo.details.todo.assigned_to_session?.startsWith("cli:"), "Pi sees the CLI claim");
const blockedUpdate = await run({ action: "update", id: cliId, title: "stolen" });
assert(blockedUpdate.details.error?.includes("assigned to session"), "the CLI claim blocks another session's update");
const forcedUpdate = standalone("update", cliId, "--title", "CLI renamed", "--status", "in_progress", "--force");
assert(forcedUpdate.status === 0, `CLI update with --force: ${forcedUpdate.stderr}`);
const renamed = await run({ action: "get", id: cliId });
assert(renamed.details.todo.title === "CLI renamed" && renamed.details.todo.status === "in_progress", "CLI update wrote title and status");
assert(standalone("release", cliId).status === 0, "CLI release drops its own claim without --force");
assert((await run({ action: "get", id: cliId })).details.todo.assigned_to_session === undefined, "release cleared the assignment");
await run({ action: "claim", id: cliId });
const foreignRelease = standalone("release", cliId);
assert(foreignRelease.status !== 0 && /assigned to session/.test(foreignRelease.stderr), "CLI release refuses another session's claim");
assert(standalone("release", cliId, "--force").status === 0, "CLI release --force drops another session's claim");
assert(standalone("append", cliId, "CLI notes").status === 0, "CLI append writes notes");
assert((await run({ action: "get", id: cliId })).details.todo.body.includes("CLI notes"), "Pi reads notes the CLI appended");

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

const limited = standalone("list", "--limit", "1", "--json");
assert(limited.status === 0 && JSON.parse(limited.stdout).length === 1, "CLI list --limit caps the result");
assert(standalone("list", "--status", "closed", "--json").status === 0, "CLI list --status closed is accepted");
const badLimit = standalone("list", "--limit", "abc");
assert(badLimit.status !== 0 && /--limit must be a positive integer/.test(badLimit.stderr), "CLI rejects an invalid --limit");
assert(standalone("list", "--limit", "0").status !== 0, "CLI rejects --limit 0");
const unknownFlag = standalone("list", "--bogus");
assert(unknownFlag.status !== 0 && unknownFlag.stderr.includes("unknown flag"), "CLI rejects an unknown flag");
const unknownEqualsFlag = standalone("list", "--bogus=1");
assert(unknownEqualsFlag.status !== 0 && unknownEqualsFlag.stderr.includes("unknown flag"), "CLI rejects an unknown --flag=value");
const boolEqualsFlag = standalone("list", "--all=false");
assert(boolEqualsFlag.status !== 0 && boolEqualsFlag.stderr.includes("does not take a value"), "CLI rejects a value on a boolean flag");
const emptyEqualsFlag = standalone("list", "--=1");
assert(emptyEqualsFlag.status !== 0 && emptyEqualsFlag.stderr.includes("unknown flag"), "CLI rejects an empty --=value flag");
assert(standalone("list", "--status=closed", "--json").status === 0, "CLI accepts --value-flag=value");
const swallowedFlag = standalone("update", cliId, "--title", "--force");
assert(swallowedFlag.status !== 0 && /needs a value/.test(swallowedFlag.stderr), "CLI does not swallow a following flag as a value");
assert((await run({ action: "get", id: cliId })).details.todo.title !== "--force", "swallowed flag left the todo unchanged");
// The parser knows every flag the tool has, so a flag the command ignores used to
// parse cleanly and drop its value, which reads as success.
const misplacedBody = standalone("add", "Misplaced body", "--body", "dropped notes");
assert(misplacedBody.status !== 0 && /add does not take --body/.test(misplacedBody.stderr), "CLI add rejects a flag it ignores");
const misplacedForce = standalone("show", cliId, "--force");
assert(misplacedForce.status !== 0 && /show does not take --force/.test(misplacedForce.stderr), "CLI show rejects --force");
assert(standalone("list", "--all", "--json").status === 0, "CLI keeps accepting every documented list flag");
// `--` ends option parsing, so a title can start with dashes.
const dashTitle = standalone("add", "--", "--flag-like title");
assert(dashTitle.status === 0, `CLI add accepts -- before a dash-prefixed title: ${dashTitle.stderr}`);
assert((await run({ action: "get", id: dashTitle.stdout.trim() })).details.todo?.title === "--flag-like title", "CLI add stored the dash-prefixed title");
assert(standalone("delete", dashTitle.stdout.trim()).status === 0, "dash-title fixture cleaned up");
const missingTitle = standalone("add");
assert(missingTitle.status !== 0 && /needs a title/.test(missingTitle.stderr), "CLI add without a title explains itself");

const malformed = path.join(td, "badc0de1.md");
writeFileSync(malformed, "no front matter here\n");
// Front matter that no longer parses reads as an empty record, so a mutation used
// to blank the title, tags, and creation date instead of reporting the problem.
const appendBroken = standalone("append", "badc0de1", "should not clobber");
assert(appendBroken.status !== 0 && /malformed front matter/.test(appendBroken.stderr), "mutations refuse malformed front matter");
assert(readFileSync(malformed, "utf8") === "no front matter here\n", "malformed file is untouched after a refused mutation");
const invalid = standalone("validate");
assert(invalid.status === 1 && /badc0de1/i.test(invalid.stdout), "CLI validate exits non-zero and names the broken file");
// A run that was never asked to repair must not claim anything about repairing.
assert(!/not repaired/.test(invalid.stdout), `plain validate does not mention repair: ${invalid.stdout.split("\n")[0]}`);
// A file another session holds cannot be repaired, so the command must not claim
// success: scripts gate on this exit code.
const brokenLock = path.join(td, "badc0de1.lock");
writeFileSync(brokenLock, JSON.stringify({ id: "badc0de1", pid: 99999, token: "held", session: "other", created_at: new Date().toISOString() }));
const blockedRepair = standalone("validate", "--repair");
assert(blockedRepair.status === 1, `CLI validate --repair exits non-zero while a broken file stays locked: ${blockedRepair.status}`);
assert(/not repaired/.test(blockedRepair.stdout) && /locked/.test(blockedRepair.stdout), "unrepaired issue names the lock failure");
assert(readFileSync(malformed, "utf8") === "no front matter here\n", "locked broken file is not rewritten");
unlinkSync(brokenLock);
const repaired = standalone("validate", "--repair");
assert(repaired.status === 0, `CLI validate --repair succeeds: ${repaired.stderr}`);
assert(/1 todo file\(s\) repaired:/.test(repaired.stdout), `a fully repaired run does not announce broken files: ${repaired.stdout.split("\n")[0]}`);
assert(readFileSync(malformed, "utf8").startsWith("{"), "validate --repair rewrote a parseable front matter");
const repairBackups = readdirSync(path.join(td, ".trash", "backups")).filter(entry => entry.startsWith("badc0de1"));
assert(repairBackups.length === 1, "validate --repair keeps the original in .trash/backups");
assert(standalone("validate").status === 0, "a repaired backlog validates clean");

// Two sessions repairing at once must not make either claim work the other did,
// nor make the file disappear. One writes, the other either finds it valid or
// reports the lock honestly.
{
  const raceDir = path.join(tmp, "repair-race");
  mkdirSync(raceDir, { recursive: true });
  writeFileSync(path.join(raceDir, "feedc0de.md"), "no front matter here\n");
  const [first, second] = await Promise.all([validateTodos(raceDir, true), validateTodos(raceDir, true)]);
  const writers = [first, second].filter((outcome) => outcome.repaired === 1);
  assert(writers.length === 1, `exactly one concurrent repair writes: ${first.repaired}/${second.repaired}`);
  const idle = [first, second].find((outcome) => outcome.repaired === 0);
  assert(
    idle.issues.length === 0 || idle.issues.every((issue) => /locked/.test(issue.problem)),
    `the idle repairer reports the lock, not a bare broken file: ${JSON.stringify(idle.issues)}`,
  );
  assert(readFileSync(path.join(raceDir, "feedc0de.md"), "utf8").startsWith("{"), "the raced file ends repaired");
  assert(/repaired:/.test(serializeValidateResult(writers[0])), "the repairer reports the repair it made");
  rmSync(raceDir, { recursive: true, force: true });
  console.log("ok: concurrent repairs write once and report the lock honestly");
}

// An entry that is gone is not an unreadable todo. A dangling symlink makes the
// directory list an id whose read fails with ENOENT every time, so this is
// deterministic rather than a race: the scan used to record "unreadable".
{
  const gone = path.join(tmp, "vanished-todo");
  mkdirSync(gone, { recursive: true });
  let linked = true;
  try {
    // Windows refuses symbolic links without the privilege; skip rather than fail.
    symlinkSync(path.join(gone, "missing-target.md"), path.join(gone, "aaaa0011.md"));
  } catch (error) {
    linked = false;
    if (!["EPERM", "EACCES", "ENOSYS"].includes(error.code)) throw error;
    console.log("skip: this platform will not create a symbolic link for the vanished-todo case");
  }
  const vanished = linked ? await validateTodos(gone, true) : { issues: [] };
  assert(vanished.issues.length === 0, `a vanished todo is not an issue: ${JSON.stringify(vanished.issues)}`);
  assert((await listTodos(gone)).length === 0, "a vanished todo is not listed");
  rmSync(gone, { recursive: true, force: true });
  if (linked) console.log("ok: a todo whose file is gone is neither listed nor reported as broken");
}

// The locked read has no such deterministic trigger, so widen the window instead:
// a stale lock with a large payload slows the steal, and the todo is deleted while
// that runs. This can only fail spuriously if the read finishes first, in which
// case the repair simply succeeds; what it pins down is that nothing throws.
{
  const raced = path.join(tmp, "vanished-mid-lock");
  mkdirSync(raced, { recursive: true });
  const racedPath = path.join(raced, "aaaa0012.md");
  writeFileSync(racedPath, "no front matter here\n");
  writeFileSync(path.join(raced, "aaaa0012.lock"), JSON.stringify({ pid: 1, token: "x".repeat(20 * 1024 * 1024), session: "s" }));
  utimesSync(path.join(raced, "aaaa0012.lock"), new Date(old), new Date(old));
  setTimeout(() => { if (existsSync(racedPath)) unlinkSync(racedPath); }, 2);
  const outcome = await validateTodos(raced, true);
  assert(outcome.repaired <= outcome.issues.length, "a repair never outnumbers the issues it fixes");
  rmSync(raced, { recursive: true, force: true });
  console.log("ok: a todo deleted while its lock is being taken does not throw");
}

// Deleting only renames the file, so a todo whose front matter no longer parses
// can still be removed; the unreadable original survives in the trash.
const undeletable = path.join(td, "beefcafe.md");
const undeletableContent = '{\n  "title": "Real title",\n}\n\nbody\n';
const claimedCorrupt = '{"id":"beefcafe","title":"Real title","assigned_to_session":"someone-else",}\n';
writeFileSync(path.join(td, "beefcafe.md"), claimedCorrupt);
const foreignDelete = standalone("delete", "beefcafe");
assert(
  foreignDelete.status !== 0 && /assigned to session someone-else/.test(foreignDelete.stderr),
  `delete still respects the claim a corrupt file names: ${foreignDelete.stderr.trim()}`,
);
assert(readFileSync(path.join(td, "beefcafe.md"), "utf8") === claimedCorrupt, "a refused delete leaves the file alone");

// A claim is authority only where a claim can be: front matter. A body line that
// quotes the key must not invent an owner, and an escaped session name must come
// back as the name it is.
writeFileSync(path.join(td, "beefcaff.md"), 'no front matter here\n\n{"assigned_to_session": "ghost"}\n');
const ghostDelete = standalone("delete", "beefcaff");
assert(ghostDelete.status === 0, `a body mention is not a claim: ${ghostDelete.stderr.trim()}`);
writeFileSync(path.join(td, "beefcafe.md"), '{"id":"beefcafe","assigned_to_session":"we\\"ird\\\\name",}\n');
const escapedClaim = standalone("delete", "beefcafe");
assert(
  escapedClaim.status !== 0 && escapedClaim.stderr.includes('assigned to session we"ird\\name'),
  `an escaped session name is decoded: ${escapedClaim.stderr.trim()}`,
);

// Corruption rarely leaves balanced braces: a truncated file is the likely shape,
// and a duplicate key resolves the way JSON says it does. Both must still name
// the claim, or another session deletes the work without --force.
for (const [label, content] of [
  ["truncated front matter", '{"id":"beefcafe","title":"T","assigned_to_session":"owner-B"'],
  ["duplicate keys", '{"assigned_to_session":"","assigned_to_session":"owner-B",}\n'],
  ["truncated with a body", '{"id":"beefcafe","title":"T","assigned_to_session":"owner-B"\n\nnotes\n'],
]) {
  writeFileSync(path.join(td, "beefcafe.md"), content);
  const refused = standalone("delete", "beefcafe");
  assert(
    refused.status !== 0 && /assigned to session owner-B/.test(refused.stderr),
    `${label} still names its claim: ${refused.stderr.trim()}`,
  );
}
// The same corruption must not let a body line invent an owner either.
writeFileSync(path.join(td, "beefcafe.md"), '{"id":"beefcafe","title":"T"\n\nnote "assigned_to_session": "ghost" }\n');
assert(standalone("delete", "beefcafe").status === 0, "a body line past unbalanced front matter is not a claim");

// Repair rewrites the file; it must keep the claim that file named.
writeFileSync(path.join(td, "beefcafe.md"), '{"id":"beefcafe","title":"T","assigned_to_session":"owner-B",}\n\nbody\n');
const repairedClaim = standalone("validate", "--repair");
assert(repairedClaim.status === 0, `repair succeeds: ${repairedClaim.stderr}`);
const repairedText = readFileSync(path.join(td, "beefcafe.md"), "utf8");
assert(/"assigned_to_session": "owner-B"/.test(repairedText), "repair keeps the claim the corrupt file named");
assert(standalone("delete", "beefcafe").status !== 0, "the preserved claim is enforced after repair");
assert(standalone("delete", "beefcafe", "--force").status === 0, "the preserved claim can still be forced");

// Error text can quote a session name from a file or a lock, so it is sanitized.
writeFileSync(path.join(td, "beefcafe.md"), JSON.stringify({ id: "beefcafe", title: "T", tags: [], status: "open", created_at: "x", assigned_to_session: "evil\u001b[2Jsession" }, null, 2) + "\n");
const hostileError = spawnSync(process.execPath, [cli, "update", "TODO-beefcafe", "--title", "x"], {
  cwd: tmp, env: { ...process.env, PI_TODO_PATH: td, PI_TODO_SESSION: "someone" }, encoding: "utf8",
});
assert(hostileError.status !== 0, "a foreign claim blocks the update");
assert(
  !/[\u0000-\u0008\u000b-\u001f]/.test(hostileError.stderr),
  `no control characters from a claimed session name: ${JSON.stringify(hostileError.stderr.trim())}`,
);
const renderTheme = { fg: (_color, text) => text, bold: (text) => text };
// The store's own error text is the source three surfaces share, so it is
// sanitized there too, not only in each renderer.
const storeError = await updateTodo(td, "beefcafe", { title: "x" }, { session: "someone" });
assert("error" in storeError && !/[\u0000-\u0008\u000b-\u001f]/.test(storeError.error), `the store sanitizes the session it quotes: ${JSON.stringify(storeError.error)}`);

const hostileDetailsRendered = def
  .renderResult({ content: [{ type: "text", text: "" }], details: { action: "update", error: "Todo TODO-beefcafe is assigned to session evil\u001b[2Jsession." } }, { expanded: false, isPartial: false }, renderTheme)
  .render(80)
  .join("\n");
assert(
  !/[\u0000-\u0008\u000b-\u001f]/.test(hostileDetailsRendered),
  `no control characters in the tool's error rendering: ${JSON.stringify(hostileDetailsRendered.trim())}`,
);
unlinkSync(path.join(td, "beefcafe.md"));
rmSync(path.join(td, ".trash"), { recursive: true, force: true });
writeFileSync(undeletable, undeletableContent);
const deletedBroken = standalone("delete", "beefcafe");
assert(deletedBroken.status === 0, `CLI delete removes a malformed todo: ${deletedBroken.stderr}`);
assert(!existsSync(undeletable), "the malformed file left the backlog");
const trashedBroken = readdirSync(path.join(td, ".trash")).filter((entry) => entry.startsWith("beefcafe"));
assert(trashedBroken.length === 1, "the malformed file is in the trash");
assert(
  readFileSync(path.join(td, ".trash", trashedBroken[0]), "utf8") === undeletableContent,
  "the trashed copy is untouched, so delete never rewrote it",
);
console.log("ok: delete works on a malformed todo and preserves its bytes");

// Field invariants are part of validation, not only write-time checks.
const fieldBadId = "badf00d1";
const fieldBadPath = path.join(td, `${fieldBadId}.md`);
writeFileSync(fieldBadPath, '{"id":"badf00d1","title":"Bad fields","status":"bogus","due":"not-a-date","created_at":"2026-01-01T00:00:00Z"}\n');
const invalidFields = standalone("validate");
assert(invalidFields.status === 1 && /Invalid status/.test(invalidFields.stdout), "validate reports invalid status and due fields");
const repairedFields = standalone("validate", "--repair");
assert(repairedFields.status === 0, `validate --repair fixes invalid fields: ${repairedFields.stderr}`);
const repairedFieldTodo = JSON.parse(standalone("show", `TODO-${fieldBadId}`).stdout);
assert(repairedFieldTodo.status === "open" && repairedFieldTodo.due === undefined, "repaired invalid fields fall back to open and no due date");
assert(standalone("validate").status === 0, "repaired field values validate clean");
assert(standalone("delete", `TODO-${fieldBadId}`).status === 0, "field fixture cleaned up");

// A stale lock in the CLI names the flag that actually resolves it.
const staleAdd = standalone("add", "Stale lock fixture");
const staleId = staleAdd.stdout.trim();
const staleLock = path.join(td, `${staleId.slice("TODO-".length)}.lock`);
writeFileSync(staleLock, JSON.stringify({ id: staleId, pid: 999, token: "old", session: "old" }));
const oldLockTime = new Date(Date.now() - 40 * 60 * 1000);
utimesSync(staleLock, oldLockTime, oldLockTime);
const staleBlocked = standalone("update", staleId, "--title", "blocked");
assert(staleBlocked.status !== 0 && /--force/.test(staleBlocked.stderr) && !/interactive/.test(staleBlocked.stderr), "CLI stale-lock error points at --force, not interactive mode");
assert(standalone("update", staleId, "--title", "stolen", "--force").status === 0, "CLI --force steals a stale lock");
assert(standalone("delete", staleId, "--force").status === 0, "stale-lock fixture cleaned up");

// The release-notes gate itself enforces the word budget and selects a version.
const notesDir = mkdtempSync(path.join(tmpdir(), "release-notes-"));
const notesScript = path.join(packageDir, "scripts", "check-release-notes.mjs");
const longBody = Array.from({ length: 210 }, () => "word").join(" ");
const overBudget = `## [1.0.0] - 2026-01-01\n\n${longBody}\n`;
writeFileSync(path.join(notesDir, "CHANGELOG.md"), overBudget);
const notesFail = spawnSync(process.execPath, [notesScript, "1.0.0"], { cwd: notesDir, encoding: "utf8" });
assert(notesFail.status === 1 && /over the 200-word limit/.test(notesFail.stderr), "release-notes gate rejects an over-budget section");
const notesOkText = `## [1.0.0] - 2026-01-01\n\n### Fixed\n\n- Short note.\n\n## [0.9.0] - 2025-12-01\n\n${longBody}\n`;
writeFileSync(path.join(notesDir, "CHANGELOG.md"), notesOkText);
assert(spawnSync(process.execPath, [notesScript, "1.0.0"], { cwd: notesDir, encoding: "utf8" }).status === 0, "release-notes gate accepts a short section even when another section is long");
assert(spawnSync(process.execPath, [notesScript, "0.9.0"], { cwd: notesDir, encoding: "utf8" }).status === 1, "release-notes gate checks the named version");
rmSync(notesDir, { recursive: true, force: true });

// --- CLI search ------------------------------------------------------------
const searchAdd = standalone("add", "Searchable widget", "--tag", "parityquery", "--due", "2027-03-04");
assert(searchAdd.status === 0, `CLI add for search: ${searchAdd.stderr}`);
const searchId = searchAdd.stdout.trim();
const searchRaw = searchId.slice("TODO-".length);
const queryList = (query) => {
  const result = standalone("list", "--all", "--query", query, "--json");
  assert(result.status === 0, `CLI list --query ${query}: ${result.stderr}`);
  return JSON.parse(result.stdout).map((todo) => todo.id);
};
assert(queryList("widget").includes(searchRaw), "CLI --query matches a title substring");
assert(queryList("parityquery").includes(searchRaw), "CLI --query matches a tag");
assert(queryList("due:2027").includes(searchRaw), "CLI --query matches a due date");
assert(queryList(searchRaw).includes(searchRaw), "CLI --query matches a todo id");
assert(queryList("widget parityquery").includes(searchRaw), "CLI --query requires every token");
assert(!queryList("widget nonexistenttoken").includes(searchRaw), "CLI --query drops todos missing a token");
const toolSearch = await run({ action: "list-all", query: "parityquery" });
assert(
  toolSearch.details.todos.map((todo) => todo.id).join(",") === queryList("parityquery").join(","),
  "the CLI and the todo tool return the same todos for a query",
);
assert(standalone("delete", searchId).status === 0, "search fixture cleaned up");

const deleted = standalone("delete", cliId);
assert(deleted.status === 0, `CLI delete: ${deleted.stderr}`);
assert(!existsSync(path.join(td, `${cliId.slice("TODO-".length)}.md`)), "CLI delete removed the todo from the backlog");
assert(readdirSync(path.join(td, ".trash")).some(entry => entry.startsWith(cliId.slice("TODO-".length))), "CLI delete moved the file to .trash");
const todoCommand = ext.commands.get("todos");
const theme = { fg: (_color, text) => text, bold: text => text };
let tuiLines;
await todoCommand.handler("", {
  ...ctx, mode: "tui", hasUI: true,
  ui: { ...ctx.ui, custom: async factory => {
    const component = factory({ requestRender() {} }, theme, { matches: (key, action) => key === action }, () => {});
    tuiLines = component.render(100).join("\n");
    component.handleInput("tui.select.cancel");
  } },
});
assert(tuiLines?.includes("Outside Pi"), "/todos TUI renders a CLI-created todo through the loaded package");

// The detail view is where a due date and a claim matter most. Drive the real
// component chain: selector -> action menu -> view overlay.
const dueDue = await run({ action: "create", title: "Due soon", due: "2027-05-06" });
const dueId = dueDue.details.todo.id;
await run({ action: "claim", id: dueId });
let selectorLines = "";
let overlayLines = "";
let overlays = 0;
// The detail overlay renders Markdown, which reads the active theme. Outside Pi
// that theme is uninitialized, so the components below would throw instead of
// rendering; initialize it once for the whole suite.
initTheme("dark");

await todoCommand.handler(dueId.slice("TODO-".length), {
  ...ctx, mode: "tui", hasUI: true,
  ui: { ...ctx.ui, custom: async factory => {
    const component = factory(
      { requestRender() {}, terminal: { rows: 40, columns: 100 } },
      theme,
      { matches: (key, action) => key === action },
      () => {},
    );
    if (overlays++ === 0) {
      selectorLines = component.render(100).join("\n");
      component.handleInput("tui.select.confirm");
      component.handleInput("\r");
    } else {
      overlayLines = component.render(100).join("\n");
      component.handleInput("tui.select.cancel");
    }
  } },
});
assert(/\[due 2027-05-06\]/.test(selectorLines), `selector shows the due date: ${selectorLines.slice(0, 120)}`);
assert(/due 2027-05-06/.test(overlayLines), `detail view shows the due date: ${overlayLines.split("\n").slice(1, 3).join(" | ")}`);
assert(/assigned: test-session/.test(overlayLines), "detail view names the assigned session");

// A title carrying terminal control characters must not reach the frame: the
// overlay draws its own border out of the title line. The payload holds both a
// BEL and a sequence no styling emits (erase display), so a sanitizer that
// stopped working cannot hide behind the renderer's own color codes.
const bellTitle = "Bell\u0007Task\u001b[2J\u001b[31m";
await run({ action: "update", id: dueId, title: bellTitle, force: true });
let bellLines = "";
let bellCalls = 0;
await todoCommand.handler(dueId.slice("TODO-".length), {
  ...ctx, mode: "tui", hasUI: true,
  ui: { ...ctx.ui, custom: async factory => {
    const component = factory(
      { requestRender() {}, terminal: { rows: 40, columns: 100 } },
      theme,
      { matches: (key, action) => key === action },
      () => {},
    );
    if (bellCalls++ === 0) {
      component.handleInput("tui.select.confirm");
      component.handleInput("\r");
    } else {
      bellLines = component.render(100).join("\n");
      component.handleInput("tui.select.cancel");
    }
  } },
});
assert(/Bell/.test(bellLines), "the overlay still shows the title text");
assertFrameHasNoControlCharacters(bellLines, "no control characters in the overlay frame");
// That border line is drawn with the injected theme, so it owes no styling at
// all and can be held to the strictest reading.
assert(!FRAME_CONTROL_CHARS.test(bellLines.split("\n")[1]), `the title border line carries no escape at all: ${JSON.stringify(bellLines.split("\n")[1])}`);

// A body is file content too. Markdown would hand its escape sequences straight
// to the terminal, so both the overlay and the tool's own rendering strip them
// while keeping the line structure that makes a body readable.
await run({ action: "update", id: dueId, body: "line one\u001b[2Jline two\u0007\nsecond\u001b[31mparagraph", force: true });
let bodyLines = "";
let bodyCalls = 0;
await todoCommand.handler(dueId.slice("TODO-".length), {
  ...ctx, mode: "tui", hasUI: true,
  ui: { ...ctx.ui, custom: async factory => {
    const component = factory(
      { requestRender() {}, terminal: { rows: 40, columns: 100 } },
      theme,
      { matches: (key, action) => key === action },
      () => {},
    );
    if (bodyCalls++ === 0) {
      component.handleInput("tui.select.confirm");
      component.handleInput("\r");
    } else {
      bodyLines = component.render(100).join("\n");
      component.handleInput("tui.select.cancel");
    }
  } },
});
assert(/line one/.test(bodyLines) && /second/.test(bodyLines), "the overlay still shows the body lines");
assertFrameHasNoControlCharacters(bodyLines, "no control characters from the body");
const renderedDetails = {
  content: [{ type: "text", text: "" }],
  details: { action: "get", todo: { id: dueId.slice("TODO-".length), title: "Body", tags: [], status: "open", created_at: "2026-01-01T00:00:00Z", body: "a\u001b[2Jb\n\u0007c" } },
};
const toolRendered = def.renderResult(renderedDetails, { expanded: true, isPartial: false }, theme).render(80).join("\n");
assert(!/[\u0000-\u0008\u000b-\u001f]/.test(toolRendered), `no control characters in the tool's body rendering: ${JSON.stringify(toolRendered.slice(0, 80))}`);

// A hand edit can put anything in status, tags, or created_at; the detail view
// renders all of them, so all of them are sanitized.
const hostileDetails = {
  content: [{ type: "text", text: "" }],
  details: {
    action: "get",
    todo: { id: "aaaa0051", title: "Hostile", tags: ["a\u001b[2Jb", "c\u0007d"], status: "open\u001b[31m", created_at: "2026-01-01\u001b[0m", body: "x" },
  },
};
const hostileRendered = def.renderResult(hostileDetails, { expanded: true, isPartial: false }, theme).render(80).join("\n");
assert(
  !/[\u0000-\u0008\u000b-\u001f]/.test(hostileRendered),
  `no control characters from status, tags, or created_at: ${JSON.stringify(hostileRendered.split("\n").slice(1, 4))}`,
);
assert(/a \[2Jb/.test(hostileRendered) && /open \[31m/.test(hostileRendered), "the fields still read as written, minus the escapes");

// The tool call line prints arguments that came from the model, not from this
// code, so they are sanitized too.
const callLine = def.renderCall({ action: "update", id: "\u001b[2J", title: "a\u0007b" }, theme).render(80).join("\n");
assert(!/[\u0000-\u0008\u000b-\u001f]/.test(callLine), `no control characters from tool arguments: ${JSON.stringify(callLine.trim())}`);
assert(/a b/.test(callLine), "sanitizing the call line keeps its text");

// A lock file can name a session, and validate prints it while reporting a lock.
const hostileLock = path.join(td, "beefcafe.md");
writeFileSync(hostileLock, "no front matter here\n");
writeFileSync(path.join(td, "beefcafe.lock"), JSON.stringify({ id: "beefcafe", pid: 1, token: "t", session: "evil\u001b[2Jsession" }));
const hostileValidate = standalone("validate", "--repair");
assert(hostileValidate.status === 1 && /is locked/.test(hostileValidate.stdout), "the lock is still reported");
assert(
  !/[\u0000-\u0008\u000b-\u001f]/.test(hostileValidate.stdout),
  `no control characters from a lock holder's session name: ${JSON.stringify(hostileValidate.stdout.split("\n")[1])}`,
);
unlinkSync(path.join(td, "beefcafe.lock"));
unlinkSync(hostileLock);
await run({ action: "delete", id: dueId, force: true });
await run({ action: "delete", id: externalId });

// Real Git fixtures: verify ignore precedence and index membership, not just file text.
const git = (cwd, ...args) => spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
const init = (name) => {
  const cwd = path.join(tmp, name);
  mkdirSync(cwd);
  const result = git(cwd, "init", "-q");
  if (result.status !== 0) throw new Error(result.error?.message ?? result.stderr);
  return cwd;
};
const projectCtx = (cwd) => ({ ...ctx, cwd });
const runIn = (cwd, params) => def.execute("call1", params, new AbortController().signal, () => {}, projectCtx(cwd));
const startIn = (cwd) => ext.handlers.get("session_start")[0]({ type: "session_start" }, projectCtx(cwd));
const ignoreWarning = (result) => result.content.some((entry) => /ignored by Git/i.test(entry.text));
const noRepoIgnores = !existsSync(path.join(tmp, ".gitignore")) && !existsSync(path.join(td, ".gitignore"));
assert(noRepoIgnores && !ignoreWarning(await run({ action: "list" })), "non-repository todos are unchanged and do not warn");

let gitFailures = 0;
async function gitTest(name, test) {
  try { await test(); console.log("ok:", name); }
  catch (error) { gitFailures++; console.error("FAIL:", name, error.message); }
}
function check(condition, message) {
  if (!condition) throw new Error(message);
}

await gitTest("creation makes .pi/todos visible without exposing other .pi files", async () => {
  const cwd = init("git-visible");
  const rootIgnore = path.join(cwd, ".gitignore");
  const original = "# keep this comment\r\n.pi/\r\nother-artifacts";
  const expected = original + "\r\n!/.pi/\r\n/.pi/*\r\n!/.pi/todos/\r\n";
  writeFileSync(rootIgnore, original);
  const first = await runIn(cwd, { action: "create", title: "Version me" });
  check(readFileSync(rootIgnore, "utf8") === expected, "append the ordered trio without rewriting existing lines");
  check(git(cwd, "check-ignore", "--", `.pi/todos/${first.details.todo.id}.md`).status === 1, "Git can see the todo");
  check(git(cwd, "check-ignore", "--", ".pi/cache.json").status === 0, "Git still ignores other .pi state");
  await runIn(cwd, { action: "create", title: "Version me too" });
  check(readFileSync(rootIgnore, "utf8") === expected, "second creation is idempotent");

  const equivalent = init("git-equivalent");
  const equivalentIgnore = path.join(equivalent, ".gitignore");
  const equivalentText = ".pi/\n!.pi/\n.pi/*\n# backlog\n!.pi/todos\n";
  writeFileSync(equivalentIgnore, equivalentText);
  await runIn(equivalent, { action: "create", title: "First todo" });
  check(readFileSync(equivalentIgnore, "utf8") === equivalentText, "equivalent existing rules are left untouched");

  const layered = init("git-layered-ignores");
  const layeredIgnore = path.join(layered, ".gitignore");
  const overridden = ".pi/\n!/.pi/\n/.pi/*\n!/.pi/todos/\n/.pi/todos/\n";
  writeFileSync(layeredIgnore, overridden);
  await runIn(layered, { action: "create", title: "First todo" });
  check(readFileSync(layeredIgnore, "utf8") === overridden, "do not duplicate an existing exception overridden by another rule");
  check(ignoreWarning(await runIn(layered, { action: "list" })), "warn if another rule still hides the backlog");

  const missing = init("git-no-ignore-file");
  await runIn(missing, { action: "create", title: "First todo" });
  check(readFileSync(path.join(missing, ".gitignore"), "utf8") === "!/.pi/\n/.pi/*\n!/.pi/todos/\n", "create a missing root .gitignore");
});

await gitTest("an unusable project .gitignore does not block creating todos", async () => {
  const cwd = init("git-unusable-ignore");
  mkdirSync(path.join(cwd, ".gitignore"));
  const created = await runIn(cwd, { action: "create", title: "Still writable" });
  check(existsSync(path.join(cwd, ".pi", "todos", `${created.details.todo.id}.md`)), "the todo was written");
});

await gitTest("creation repairs a backlog that already existed while invisible", async () => {
  const cwd = init("git-preexisting-ignored");
  const rootIgnore = path.join(cwd, ".gitignore");
  writeFileSync(rootIgnore, ".pi/\n");
  const dir = path.join(cwd, ".pi", "todos");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "deadbeef.md"), "{}\n");
  check(git(cwd, "check-ignore", "--", ".pi/todos/deadbeef.md").status === 0, "fixture backlog starts invisible");

  // Reading the backlog must never edit the project's ignore rules.
  await runIn(cwd, { action: "list" });
  check(readFileSync(rootIgnore, "utf8") === ".pi/\n", "list leaves the ignore file alone");

  const created = await runIn(cwd, { action: "create", title: "Version me" });
  check(readFileSync(rootIgnore, "utf8") === ".pi/\n!/.pi/\n/.pi/*\n!/.pi/todos/\n", "create exposes the pre-existing backlog");
  check(git(cwd, "check-ignore", "--", `.pi/todos/${created.details.todo.id}.md`).status === 1, "the new todo is visible to Git");
  check(git(cwd, "check-ignore", "--", ".pi/todos/deadbeef.md").status === 1, "the old todo became visible too");
  check(git(cwd, "check-ignore", "--", ".pi/cache.json").status === 0, "other .pi state stays ignored");
});

await gitTest("an existing local ignore file is left byte-for-byte", async () => {
  const cwd = init("git-stable-local-ignore");
  const dir = path.join(cwd, ".pi", "todos");
  mkdirSync(dir, { recursive: true });
  // Rules already at the very start of the file: the case where a vacuous
  // `.every` on an empty tail would drop them and re-add them behind a blank line.
  const localIgnore = path.join(dir, ".gitignore");
  writeFileSync(localIgnore, "*.lock\nsettings.json\n.trash/\n");
  check(git(cwd, "add", "--", ".pi/todos/.gitignore").status === 0, "fixture ignore file is indexed");
  check(git(cwd, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "fixture").status === 0, "fixture is committed");
  await runIn(cwd, { action: "create", title: "First" });
  check(readFileSync(localIgnore, "utf8") === "*.lock\nsettings.json\n.trash/\n", "local ignore file is untouched");
  check(git(cwd, "status", "--porcelain", "--", ".pi/todos/.gitignore").stdout.trim() === "", "Git sees no change to it");
});

await gitTest("concurrent creations keep a single ignore exception", async () => {
  const cwd = init("git-concurrent-create");
  const rootIgnore = path.join(cwd, ".gitignore");
  writeFileSync(rootIgnore, ".pi/\n");
  mkdirSync(path.join(cwd, ".pi", "todos"), { recursive: true });

  await Promise.all(Array.from({ length: 8 }, (_, index) => runIn(cwd, { action: "create", title: `Concurrent ${index}` })));
  const text = readFileSync(rootIgnore, "utf8");
  check((text.match(/^!\/\.pi\/$/gm) ?? []).length === 1, `one exception trio, got ${text.split("\n").filter(line => line === "!/.pi/").length}`);
  check(text.startsWith(".pi/\n!/.pi/\n/.pi/*\n!/.pi/todos/"), "the rules stay in order after the existing line");
});

await gitTest("tracked backlog ignores locks, settings, and trash", async () => {
  const cwd = init("git-local-state");
  const dir = path.join(cwd, ".pi", "todos");
  mkdirSync(path.join(dir, ".trash"), { recursive: true });
  writeFileSync(path.join(dir, "deadbeef.md"), "{}\n");
  check(git(cwd, "add", "--", ".pi/todos/deadbeef.md").status === 0, "fixture todo is indexed");
  writeFileSync(path.join(dir, "deadbeef.lock"), "{}");
  writeFileSync(path.join(dir, "settings.json"), "{}");
  writeFileSync(path.join(dir, ".trash", "old.md"), "{}");
  await startIn(cwd);
  check(readFileSync(path.join(dir, ".gitignore"), "utf8") === "*.lock\nsettings.json\n.trash/\n", "todo directory has local ignore rules");
  const listed = git(cwd, "ls-files", "--others", "--exclude-standard", "--", ".pi/todos/");
  check(listed.status === 0 && listed.stdout.trim() === ".pi/todos/.gitignore", "only the new ignore file is eligible to stage");
});

await gitTest("list, list-all, and validate warn about ignored todo directories", async () => {
  const cwd = init("git-ignored");
  const rootIgnore = path.join(cwd, ".gitignore");
  writeFileSync(rootIgnore, ".pi/\n/private backlog/\n");
  mkdirSync(path.join(cwd, ".pi", "todos"), { recursive: true });
  for (const action of ["list", "list-all", "validate"]) {
    check(ignoreWarning(await runIn(cwd, { action })), `${action} warns about the ignored directory`);
  }
  const cliList = spawnSync(process.execPath, [cli, "list", "--json"], { cwd, encoding: "utf8" });
  check(cliList.status === 0 && /ignored by Git/i.test(cliList.stderr) && JSON.parse(cliList.stdout).length === 0,
    "CLI warns on stderr without contaminating its JSON output");
  const savedPath = process.env.PATH;
  try {
    process.env.PATH = path.join(tmp, "no-git-on-path");
    check(!ignoreWarning(await runIn(cwd, { action: "list" })), "Git unavailable does not warn");
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  }
  const visible = init("git-no-warning");
  check(!ignoreWarning(await runIn(visible, { action: "validate" })), "visible directory does not warn");
  const before = process.env.PI_TODO_PATH;
  try {
    process.env.PI_TODO_PATH = "private backlog";
    await runIn(cwd, { action: "create", title: "Override todo" });
    check(existsSync(path.join(cwd, "private backlog")), "override is still relative to cwd");
    check(ignoreWarning(await runIn(cwd, { action: "list" })), "override uses its own ignore status");
    check(readFileSync(rootIgnore, "utf8") === ".pi/\n/private backlog/\n", "override does not change the default path's ignore rules");
  } finally {
    if (before === undefined) delete process.env.PI_TODO_PATH;
    else process.env.PI_TODO_PATH = before;
  }
});

await gitTest("GC is off by default for indexed todos, but explicit settings win", async () => {
  const cwd = init("git-gc");
  const dir = path.join(cwd, ".pi", "todos");
  mkdirSync(dir, { recursive: true });
  const oldClosed = '{"title":"Old closed todo","status":"closed","created_at":"2000-01-01T00:00:00Z"}\n';
  const file = path.join(dir, "deadbeef.md");
  writeFileSync(file, oldClosed);
  await startIn(cwd);
  check(!existsSync(file), "untracked backlog retains the seven-day default");
  writeFileSync(file, oldClosed);
  check(git(cwd, "add", "--", ".pi/todos/deadbeef.md").status === 0, "fixture todo is indexed");
  await startIn(cwd);
  check(existsSync(file), "indexed backlog keeps old closed todos by default");
  writeFileSync(path.join(dir, "settings.json"), '{"gc":true}');
  const gcReadme = path.join(dir, "README.md");
  writeFileSync(gcReadme, oldClosed);
  await startIn(cwd);
  // The first sweep already trashed a copy of this id, so a second one is added
  // rather than overwriting it (the old code reused the name and lost the first).
  const trashed = readdirSync(path.join(dir, ".trash")).filter((entry) => entry.startsWith("deadbeef"));
  check(!existsSync(file) && trashed.length === 2, "explicit gc:true still moves old closed todos to trash");
  // Restoring a trashed todo and closing it again must not clobber the older copy.
  writeFileSync(path.join(dir, ".trash", "deadbeef-1000.md"), "older copy");
  writeFileSync(file, oldClosed);
  await startIn(cwd);
  const copies = readdirSync(path.join(dir, ".trash")).filter((entry) => entry.startsWith("deadbeef"));
  check(copies.length === 4 && existsSync(path.join(dir, ".trash", "deadbeef-1000.md")), "GC keeps an older trashed copy of the same id");
  check(readFileSync(path.join(dir, ".trash", "deadbeef-1000.md"), "utf8") === "older copy", "GC does not overwrite a trashed copy");
  check(existsSync(gcReadme) && !existsSync(path.join(dir, ".trash", "README.md")), "GC ignores non-todo markdown files");
});
if (gitFailures) process.exit(1);

console.log("\nALL TODOS TESTS PASSED");
process.exit(0);
