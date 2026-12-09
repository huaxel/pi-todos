import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, unlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireLock, updateTodo, updateTodoStatus } from "./project-todo/store.mts";
import { boardNotify } from "./project-todo/board-sync.mts";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

const packageDir = path.dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(path.join(tmpdir(), "todos-test-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
delete process.env.PI_TODO_PATH;
delete process.env.PI_BOARD_CHANNEL;
delete process.env.PI_BOARD_BIN;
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
assert(normalizedStatus.details.todo.status === "done", "status is normalized before storage");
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

// --- board notifications: the store emits them, so every surface shares one path ---
const boardLog = path.join(tmp, "board-post.log");
const posts = () => (existsSync(boardLog) ? readFileSync(boardLog, "utf8").trim().split("\n").filter(Boolean) : []);
const waitForPosts = async (count, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && posts().length < count) await new Promise((resolve) => setTimeout(resolve, 20));
  return posts();
};

const quietTodo = (await run({ action: "create", title: "Quiet close" })).details.todo;
process.env.PI_BOARD_CHANNEL = "general";
process.env.PI_BOARD_BIN = path.join(tmp, "no-such-vercel-binary");
const quiet = await run({ action: "update", id: quietTodo.id, status: "closed" });
assert(quiet.details.todo?.status === "closed", "a missing or logged-out board CLI cannot fail the todo operation");

if (process.platform !== "win32") {
  const fakeBoard = path.join(tmp, "fake-vercel");
  writeFileSync(fakeBoard, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(boardLog)}\n`, { mode: 0o755 });
  process.env.PI_BOARD_BIN = fakeBoard;
  const count = () => posts().length;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 400));
  const noticesFor = (id, from) => posts().slice(from).filter((line) => line.includes(`TODO-${id}`));

  boardNotify("closed", {
    id: "1a2b3c4d",
    displayId: "TODO-1a2b3c4d",
    status: "closed",
    title: "Notify me",
  });
  await waitForPosts(1);
  const [direct] = posts();
  assert(
    direct.includes("board post general [TODO-1a2b3c4d] closed (status=closed) Notify me") &&
      direct.includes("--label todo=1a2b3c4d") && direct.includes("--no-sync") && direct.includes("--as pi"),
    "the board post carries the documented text, channel, label, and flags",
  );

  // Each real transition posts once, through the tool, and carries no body.
  const boardTodo = (await run({ action: "create", title: "Notify me", body: "secret body" })).details.todo;
  const boardStart = count();
  await run({ action: "claim", id: boardTodo.id });
  await waitForPosts(boardStart + 1);
  await run({ action: "release", id: boardTodo.id });
  await waitForPosts(boardStart + 2);
  await run({ action: "update", id: boardTodo.id, status: "closed" });
  await waitForPosts(boardStart + 3);
  const lifecycle = noticesFor(boardTodo.id, boardStart);
  assert(
    lifecycle.length === 3 && lifecycle[0].includes(" claimed ") && lifecycle[1].includes(" released ") && lifecycle[2].includes(" closed "),
    "claim, release, and close each post once through the tool",
  );
  assert(lifecycle.join("\n").includes("Notify me") && !lifecycle.join("\n").includes("secret body"), "notices carry the title but never the body");

  // A call that changes nothing must post nothing, whichever surface makes it.
  const noopTodo = (await run({ action: "create", title: "No-op transitions" })).details.todo;
  const noopStart = count();
  await run({ action: "claim", id: noopTodo.id });
  await waitForPosts(noopStart + 1);
  await run({ action: "claim", id: noopTodo.id });
  await run({ action: "update", id: noopTodo.id, title: "Renamed, not reassigned" });
  await run({ action: "release", id: noopTodo.id });
  await waitForPosts(noopStart + 2);
  await run({ action: "release", id: noopTodo.id });
  await run({ action: "update", id: noopTodo.id, status: "closed" });
  await waitForPosts(noopStart + 3);
  await updateTodoStatus(td, noopTodo.id, "closed", { session: "test-session" });
  await settle();
  const noopNotices = noticesFor(noopTodo.id, noopStart);
  assert(
    noopNotices.length === 3 && noopNotices[0].includes(" claimed ") && noopNotices[1].includes(" released ") && noopNotices[2].includes(" closed "),
    "a repeat claim, a repeat release, and a re-close each post nothing",
  );

  // Two closers reaching the same todo: the lock admits one, and the loser's
  // retry sees a closed todo, so the pair still posts a single close.
  const raceTodo = (await run({ action: "create", title: "Racing close" })).details.todo;
  const raceStart = count();
  const outcomes = await Promise.all([
    updateTodo(td, raceTodo.id, { status: "closed" }, { session: "test-session" }, true),
    updateTodoStatus(td, raceTodo.id, "closed", { session: "test-session" }, true),
  ]);
  const winner = outcomes.find((outcome) => !("error" in outcome));
  assert(winner && outcomes.filter((outcome) => "error" in outcome).length <= 1, "the lock admits one of two simultaneous closers");
  if (outcomes.some((outcome) => "error" in outcome)) {
    await updateTodo(td, raceTodo.id, { status: "closed" }, { session: "test-session" });
  }
  await waitForPosts(raceStart + 1);
  await settle();
  assert(noticesFor(raceTodo.id, raceStart).length === 1, "a closer that loses the lock and retries does not post twice");

  const lateTodo = (await run({ action: "create", title: "Late claim" })).details.todo;
  const lateStart = count();
  await run({ action: "claim", id: lateTodo.id });
  await waitForPosts(lateStart + 1);
  assert(noticesFor(lateTodo.id, lateStart)[0].includes(" claimed "), "a later claim still posts after an earlier board failure");
}
delete process.env.PI_BOARD_CHANNEL;
delete process.env.PI_BOARD_BIN;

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

// --- configurable lock TTL ---
writeFileSync(path.join(td, "settings.json"), JSON.stringify({ gc: true, gcDays: 7, lockTtlMs: 5000 }));
const ttlTodo = await run({ action: "create", title: "TTL test" });
const ttlId = ttlTodo.details.todo.id;
const ttlLock = path.join(td, ttlId + ".lock");
const ttlOld = Date.now() - 20 * 1000;
writeFileSync(ttlLock, JSON.stringify({ id: ttlId, pid: 1, session: "x", created_at: new Date(ttlOld).toISOString() }));
utimesSync(ttlLock, new Date(ttlOld), new Date(ttlOld));
r = await run({ action: "update", id: ttlId, title: "steal via short ttl", force: true });
assert(!r.details.error, "lockTtlMs from settings applies (20s old lock stale with 5s TTL)");
await run({ action: "delete", id: ttlId });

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
const noRexpad = mkdtempSync(path.join(tmpdir(), "todos-norexpad-"));
const viewMissing = spawnSync(process.execPath, [cli, "view"], {
  cwd: tmp, encoding: "utf8",
  // homedir() reads USERPROFILE on Windows and HOME elsewhere.
  env: { ...process.env, PI_TODO_PATH: td, HOME: noRexpad, USERPROFILE: noRexpad },
});
rmSync(noRexpad, { recursive: true, force: true });
assert(viewMissing.status === 1, "view fails when rexpad is absent");
assert(/rexpad/.test(viewMissing.stderr) && /project-todo list/.test(viewMissing.stderr), "view names the missing rexpad and a fallback");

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
const unknownFlag = standalone("list", "--bogus");
assert(unknownFlag.status !== 0 && unknownFlag.stderr.includes("unknown flag"), "CLI rejects an unknown flag");
const unknownEqualsFlag = standalone("list", "--bogus=1");
assert(unknownEqualsFlag.status !== 0 && unknownEqualsFlag.stderr.includes("unknown flag"), "CLI rejects an unknown --flag=value");
const boolEqualsFlag = standalone("list", "--all=false");
assert(boolEqualsFlag.status !== 0 && boolEqualsFlag.stderr.includes("does not take a value"), "CLI rejects a value on a boolean flag");
const emptyEqualsFlag = standalone("list", "--=1");
assert(emptyEqualsFlag.status !== 0 && emptyEqualsFlag.stderr.includes("unknown flag"), "CLI rejects an empty --=value flag");
assert(standalone("list", "--status=closed", "--json").status === 0, "CLI accepts --value-flag=value");
const missingTitle = standalone("add");
assert(missingTitle.status !== 0 && /needs a title/.test(missingTitle.stderr), "CLI add without a title explains itself");

const malformed = path.join(td, "badc0de1.md");
writeFileSync(malformed, "no front matter here\n");
const invalid = standalone("validate");
assert(invalid.status === 1 && /badc0de1/i.test(invalid.stdout), "CLI validate exits non-zero and names the broken file");
const repaired = standalone("validate", "--repair");
assert(repaired.status === 0, `CLI validate --repair succeeds: ${repaired.stderr}`);
assert(readFileSync(malformed, "utf8").startsWith("{"), "validate --repair rewrote a parseable front matter");
const repairBackups = readdirSync(path.join(td, ".trash", "backups")).filter(entry => entry.startsWith("badc0de1"));
assert(repairBackups.length === 1, "validate --repair keeps the original in .trash/backups");
assert(standalone("validate").status === 0, "a repaired backlog validates clean");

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
  check(!existsSync(file) && existsSync(path.join(dir, ".trash", "deadbeef.md")), "explicit gc:true still moves old closed todos to trash");
  check(existsSync(gcReadme) && !existsSync(path.join(dir, ".trash", "README.md")), "GC ignores non-todo markdown files");
});
if (gitFailures) process.exit(1);

console.log("\nALL TODOS TESTS PASSED");
process.exit(0);
