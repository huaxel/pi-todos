/**
 * Prove the packed tarball loads, not just the checkout.
 *
 * `files` decides what ships, so the extension, the CLI, and their imports must
 * all resolve from the tarball alone. Siblings verify a load from the packed
 * artifact for the same reason: a `files` entry that drops a module is invisible
 * until a user installs it.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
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

  for (const file of ["extensions/todos.ts", "project-todo/store.mts", "project-todo/cli.mts"]) {
    if (!existsSync(path.join(installed, file))) fail(`${file} is missing from the tarball`);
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

  console.log(`ok: ${packed} loads the todo tool and /todos command from the packed artifact`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
