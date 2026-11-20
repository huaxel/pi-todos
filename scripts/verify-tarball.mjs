/**
 * Prove the packed tarball loads, not just the checkout.
 *
 * `files` decides what ships, so the extension, the CLI, and their imports must
 * all resolve from the tarball alone. Siblings verify a load from the packed
 * artifact for the same reason: a `files` entry that drops a module is invisible
 * until a user installs it. The built `dist/` entry is run from a node_modules
 * path because that is where an npm install puts it, and Node refuses to strip
 * TypeScript there.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const scratch = mkdtempSync(path.join(tmpdir(), "pi-todos-tarball-"));
const fail = (message) => {
  console.error(`FAIL: ${message}`);
  rmSync(scratch, { recursive: true, force: true });
  process.exit(1);
};

try {
  const packed = execFileSync("npm", ["pack", "--silent", "--pack-destination", scratch], {
    cwd: packageDir,
    encoding: "utf8",
    shell: process.platform === "win32",
  }).trim().split("\n").pop();
  execFileSync("tar", ["xzf", path.join(scratch, packed), "-C", scratch], { encoding: "utf8" });

  const installed = path.join(scratch, "package");
  // Peers are resolved through the checkout's install; the tarball ships none.
  symlinkSync(
    path.join(packageDir, "node_modules"),
    path.join(installed, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );

  for (const file of ["extensions/todos.ts", "project-todo/store.mts", "project-todo/board-sync.mts", "project-todo/cli.mts", "dist/cli.mjs", "dist/store.mjs", "dist/board-sync.mjs", "CHANGELOG.md"]) {
    if (!existsSync(path.join(installed, file))) fail(`${file} is missing from the tarball`);
  }

  // The built CLI must not import a TypeScript file: Node refuses to strip types
  // inside node_modules, which is exactly where an npm install puts it.
  for (const file of ["dist/cli.mjs", "dist/store.mjs"]) {
    const source = readFileSync(path.join(installed, file), "utf8");
    const tsImport = source.match(/from\s+["'][^"']*\.mts["']/);
    if (tsImport) fail(`${file} imports TypeScript (${tsImport[0]}), so an npm install cannot run it`);
  }

  // Pi shows a package changelog on update and matches its sections to the
  // manifest version, so the newest heading must be the version being published.
  const manifest = JSON.parse(readFileSync(path.join(installed, "package.json"), "utf8"));
  const changelog = readFileSync(path.join(installed, "CHANGELOG.md"), "utf8");
  const newest = changelog.match(/^## +\[?v?(\d+\.\d+\.\d+)/m)?.[1];
  if (newest !== manifest.version) {
    fail(`CHANGELOG.md's newest heading is ${newest ?? "missing"}, expected ${manifest.version}`);
  }

  const { DefaultResourceLoader, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const loader = new DefaultResourceLoader({
    cwd: scratch,
    agentDir: path.join(scratch, "agent"),
    settingsManager: SettingsManager.inMemory({ packages: [installed] }),
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  const { extensions, errors } = loader.getExtensions();
  if (errors.length) fail(errors.map((entry) => `${entry.path}: ${entry.error}`).join("; "));

  const tools = new Set(extensions.flatMap((extension) => [...extension.tools.keys()]));
  const commands = new Set(extensions.flatMap((extension) => [...extension.commands.keys()]));
  if (!tools.has("todo")) fail(`the todo tool did not load from the tarball (tools: ${[...tools].join(", ") || "none"})`);
  if (!commands.has("todos")) fail(`the /todos command did not load from the tarball (commands: ${[...commands].join(", ") || "none"})`);

  // The README tells readers to run the CLI from the installed package
  // directory, so that path is part of the artifact contract too.
  const work = path.join(scratch, "work");
  mkdirSync(work, { recursive: true });
  execFileSync("git", ["init", "-q", "."], { cwd: work, encoding: "utf8" });
  const cli = path.join(installed, "project-todo", "cli.mts");
  const cliEnv = { ...process.env, PI_TODO_PATH: path.join(work, ".pi", "todos"), HOME: scratch, USERPROFILE: scratch };
  const added = execFileSync(process.execPath, [cli, "add", "Tarball check"], { cwd: work, encoding: "utf8", env: cliEnv }).trim();
  if (!/^TODO-[0-9a-f]+$/.test(added)) fail(`the packed CLI did not add a todo, printed: ${added}`);
  const listed = JSON.parse(execFileSync(process.execPath, [cli, "list", "--json"], { cwd: work, encoding: "utf8", env: cliEnv }));
  if (!Array.isArray(listed) || !listed.some((todo) => todo.title === "Tarball check")) {
    fail("the packed CLI did not list the todo it just created");
  }

  // An npm install lands the package under node_modules, where Node refuses to
  // strip TypeScript. Run the built entry from there so the published `bin` is
  // proven where users actually get it.
  const project = path.join(scratch, "npm-install");
  const underModules = path.join(project, "node_modules", "@juanbenjumea", "pi-todos");
  mkdirSync(path.dirname(underModules), { recursive: true });
  // cpSync carries the peer-node_modules symlink set up above, so the copy
  // resolves peers exactly like the extracted artifact.
  cpSync(installed, underModules, { recursive: true });
  mkdirSync(project, { recursive: true });
  execFileSync("git", ["init", "-q", "."], { cwd: project, encoding: "utf8" });
  const bin = path.join(underModules, "dist", "cli.mjs");
  const binListed = JSON.parse(
    execFileSync(process.execPath, [bin, "list", "--json"], { cwd: project, encoding: "utf8", env: cliEnv }),
  );
  if (!Array.isArray(binListed) || !binListed.some((todo) => todo.title === "Tarball check")) {
    fail("the built CLI did not run from node_modules, so an npm install would leave it broken");
  }

  console.log(`ok: ${packed} loads the todo tool and /todos command from the packed artifact`);
  console.log(`ok: ${added} written and listed by the packed CLI`);
  console.log("ok: the built CLI runs from node_modules, where TypeScript stripping is refused");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
