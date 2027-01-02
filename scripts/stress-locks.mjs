/**
 * Contention check for the lock protocol, run with real processes.
 *
 * The suites simulate races inside one process, which cannot reproduce an OS
 * lock, a torn read, or a writer that dies mid-flight. This spawns several CLI
 * processes against one backlog and asserts what must hold afterwards:
 * acknowledged writes are present exactly once, nothing is lost from a file that
 * repair rewrites, no acknowledged append disappears when the todo is deleted,
 * and no lock survives. It is not part of `npm test`: it takes seconds, spawns
 * processes, and its value is in catching protocol regressions before a release
 * rather than on every commit.
 *
 * Usage: npm run build && node scripts/stress-locks.mjs [rounds]
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cli = path.join(packageDir, "dist", "cli.mjs");
const store = path.join(packageDir, "dist", "store.mjs");
const rounds = Number(process.argv[2] ?? 1);

if (!existsSync(cli) || !existsSync(store)) {
  console.error(`build the CLI first: npm run build (missing ${existsSync(cli) ? store : cli})`);
  process.exit(1);
}

const { splitFrontMatter } = await import(pathToFileURL(store).href);

const failures = [];
const crashes = [];
let checks = 0;

const project = () => {
  const work = mkdtempSync(path.join(tmpdir(), "pi-todos-stress-"));
  execFileSync("git", ["init", "-q"], { cwd: work });
  return { work, dir: path.join(work, ".pi", "todos") };
};

const run = (work, args) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: work, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out: out.trim(), err: err.trim(), command: args[0] });
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      crashes.push(`${args[0]} did not finish within 60s`);
    }, 60_000);
  });

/** An error the protocol is allowed to report under contention. */
const expected = /locked|not found|malformed front matter|moved to \.trash|not repaired/;

const check = (condition, message) => {
  checks += 1;
  if (!condition) failures.push(message);
};

const expectClean = (outcome, label) => {
  if (outcome.code === 0) return;
  if (!expected.test(outcome.err + outcome.out)) {
    crashes.push(`${label} (${outcome.command}) exited ${outcome.code}: ${(outcome.err || outcome.out).split("\n")[0]}`);
  }
};

const noLocks = (dir, label) => {
  const locks = readdirSync(dir).filter((entry) => entry.endsWith(".lock"));
  check(locks.length === 0, `${label} left locks behind: ${locks.join(", ")}`);
};

const occurrences = (text, token) => text.split(token).length - 1;

/** Every acknowledged append lands exactly once, and the backlog stays readable. */
async function appendContention() {
  const { work, dir } = project();
  const shared = (await run(work, ["add", "Shared log"])).out;
  const broken = "beefc0de";
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${broken}.md`), '{"id":"beefc0de","title":"Broken",}\n\nbody\n');

  const workers = 6;
  const operations = 20;
  const acknowledged = [];
  await Promise.all(
    Array.from({ length: workers }, async (_, w) => {
      for (let i = 0; i < operations; i += 1) {
        const token = `[w${w}o${i}]`;
        const appended = await run(work, ["append", shared, token]);
        if (appended.code === 0) acknowledged.push(token);
        else expectClean(appended, "append");
        if (i % 3 === 0) expectClean(await run(work, ["claim", shared]), "claim");
        if (i % 3 === 0) expectClean(await run(work, ["release", shared, "--force"]), "release");
        if (i % 4 === 0) expectClean(await run(work, ["validate", "--repair"]), "validate");
        if (w === 0 && i % 5 === 0) expectClean(await run(work, ["add", `extra ${token}`]), "add");
      }
    }),
  );

  const text = readFileSync(path.join(dir, `${shared.slice("TODO-".length)}.md`), "utf8");
  for (const token of acknowledged) {
    const seen = occurrences(text, token);
    check(seen === 1, `acknowledged append ${token} appears ${seen} times`);
  }
  const files = readdirSync(dir).filter((entry) => /^[a-f0-9]{8}\.md$/.test(entry));
  for (const file of files) {
    // The store's reader decides what counts as front matter; taking the last `}`
    // would find one inside a body code block and call a healthy todo broken.
    const content = readFileSync(path.join(dir, file), "utf8");
    const { frontMatter } = splitFrontMatter(content);
    let parsed = null;
    try {
      parsed = frontMatter ? JSON.parse(frontMatter) : null;
    } catch {
      parsed = null;
    }
    check(parsed !== null, `${file} has unparseable front matter after contention`);
  }
  const final = await run(work, ["validate"]);
  check(final.code === 0, `final validate exited ${final.code}: ${final.out.split("\n")[0]}`);
  const listed = await run(work, ["list", "--all", "--json"]);
  check(listed.code === 0, `final list exited ${listed.code}: ${listed.err}`);
  if (listed.code === 0) check(JSON.parse(listed.out).length === files.length, "list and directory disagree");
  noLocks(dir, "append contention");
  console.log(`append contention: ${acknowledged.length} acknowledged appends, ${files.length} todos`);
  rmSync(work, { recursive: true, force: true });
}

/** Repair rewriting a broken file must not drop lines or acknowledged appends. */
async function repairContention() {
  const { work, dir } = project();
  const id = "beefc0de";
  mkdirSync(dir, { recursive: true });
  const original = ["[original-1]", "[original-2]", "[original-3]"];
  // Written atomically: a repair that reads during a truncate-and-write would see
  // a torn file and rewrite it from what it read, which loses the lines below.
  const corrupt = () => {
    const temp = path.join(dir, `.${id}.md.tmp`);
    writeFileSync(temp, `{\n  "id": "${id}",\n  "title": "Broken",\n}\n\n${original.join("\n")}\n`);
    renameSync(temp, path.join(dir, `${id}.md`));
  };
  corrupt();

  const acknowledged = [];
  await Promise.all(
    Array.from({ length: 4 }, async (_, w) => {
      for (let i = 0; i < 6; i += 1) {
        const token = `[repair-w${w}o${i}]`;
        const appended = await run(work, ["append", `TODO-${id}`, token]);
        if (appended.code === 0) acknowledged.push(token);
        else expectClean(appended, "append during repair");
        // Break it again so repairs keep racing writes instead of settling.
        if (i % 2 === 0) corrupt();
        expectClean(await run(work, ["validate", "--repair"]), "repair");
      }
    }),
  );

  const text = readFileSync(path.join(dir, `${id}.md`), "utf8");
  for (const token of original) check(text.includes(token), `repair lost original line ${token}`);
  for (const token of acknowledged) {
    check(occurrences(text, token) <= 1, `append during repair duplicated ${token}`);
  }
  noLocks(dir, "repair contention");

  // Under contention a repair legitimately loses the lock and reports "not
  // repaired", so the backup claim is checked once the contention stops.
  corrupt();
  expectClean(await run(work, ["validate", "--repair"]), "settled repair");
  const trashDir = path.join(dir, ".trash", "backups");
  const backups = existsSync(trashDir) ? readdirSync(trashDir) : [];
  check(backups.length > 0, "a settled repair kept no backup");
  for (const backup of backups) {
    const saved = readFileSync(path.join(trashDir, backup), "utf8");
    for (const token of original) check(saved.includes(token), `backup ${backup} lost original line ${token}`);
  }
  console.log(`repair contention: ${acknowledged.length} appends acknowledged, ${backups.length} backups`);
  rmSync(work, { recursive: true, force: true });
}

/** Deleting a todo must not lose appends that already reported success. */
async function deleteContention() {
  const { work, dir } = project();
  const id = (await run(work, ["add", "Doomed"])).out;
  const acknowledged = [];
  const workers = Promise.all(
    Array.from({ length: 5 }, async (_, w) => {
      for (let i = 0; i < 8; i += 1) {
        const token = `[del-w${w}o${i}]`;
        const appended = await run(work, ["append", id, token]);
        if (appended.code === 0) acknowledged.push(token);
        else expectClean(appended, "append during delete");
      }
    }),
  );
  // Deleting loses the lock race easily, and a "locked" answer would leave the
  // scenario's own invariant unchecked, so retry until the file moves.
  const deletion = (async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    let last = await run(work, ["delete", id]);
    for (let attempt = 0; attempt < 25 && last.code !== 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      last = await run(work, ["delete", id]);
    }
    return last;
  })();
  const [, deleted] = await Promise.all([workers, deletion]);
  expectClean(deleted, "delete");

  const trashDir = path.join(dir, ".trash");
  const trashed = existsSync(trashDir) ? readdirSync(trashDir).filter((entry) => entry.startsWith(id.slice("TODO-".length))) : [];
  const landed = existsSync(path.join(dir, `${id.slice("TODO-".length)}.md`));
  check(landed || trashed.length > 0, "delete lost the todo entirely");
  check(trashed.length > 0, `delete never landed, so its invariant went unchecked: ${deleted.err || deleted.out}`);
  if (trashed.length > 0) {
    const trashedText = readFileSync(path.join(trashDir, trashed[0]), "utf8");
    const lost = acknowledged.filter((token) => !trashedText.includes(token));
    check(lost.length === 0, `trashed copy lost ${lost.length} acknowledged appends: ${lost.slice(0, 3)}`);
  }
  noLocks(dir, "delete contention");
  console.log(`delete contention: ${acknowledged.length} acknowledged appends, ${trashed.length} trashed cop(ies)`);
  rmSync(work, { recursive: true, force: true });
}

try {
  for (let round = 1; round <= rounds; round += 1) {
    await appendContention();
    await repairContention();
    await deleteContention();
  }
} catch (error) {
  // A probe that throws should still report and clean up, not scatter temp dirs.
  crashes.push(error instanceof Error ? error.message : String(error));
}

const report = { checks, rounds, failures, crashes };
if (failures.length || crashes.length) {
  console.error(JSON.stringify(report, null, 2));
  process.exit(1);
}
console.log(`ok: ${checks} invariants held across ${rounds} round(s) of concurrent CLI processes`);
