import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const TODO_DIR_NAME = ".pi/todos";
const TODO_ID_PREFIX = "TODO-";
const PROJECT_IGNORE_RULES = ["!/.pi/", "/.pi/*", "!/.pi/todos/"];
const LOCAL_IGNORE_RULES = ["*.lock", "settings.json", ".trash/"];
const DEFAULT_GC_DAYS = 7;
const LOCK_TTL_MS = 30 * 60 * 1000;
const runGit = promisify(execFile);
export const TODO_STATUSES = ["open", "in_progress", "blocked", "closed"] as const;
const STATUS_ALIASES: Record<string, string> = { done: "closed" };

/** Strip terminal control characters from text headed for a terminal. */
export function sanitizeText(text: string): string {
	return text.replace(/[\p{Cc}\p{Cf}]/gu, " ");
}

/** The same removal, keeping the line structure a body needs. */
export function sanitizeMultiline(text: string): string {
	return text.replace(/[\p{Cc}\p{Cf}]/gu, (character) => (character === "\n" || character === "\t" ? character : " "));
}

/** `done` is accepted as an alias and stored as its canonical state, `closed`. */
export function normalizeTodoStatus(status: string): string {
	const value = status.trim().toLowerCase();
	return STATUS_ALIASES[value] ?? value;
}

export interface TodoFrontMatter {
	id: string;
	title: string;
	tags: string[];
	status: string;
	created_at: string;
	assigned_to_session?: string;
	updated_at?: string;
	due?: string;
}

export interface TodoRecord extends TodoFrontMatter {
	body: string;
}

export interface TodoLockOwner {
	session?: string | null;
	confirm?: (title: string, message: string) => Promise<boolean>;
}

export type TodoResult<T = TodoRecord> = T | { error: string };

export function isTodoError<T>(value: TodoResult<T> | null | undefined): value is { error: string } {
	return Boolean(value) && typeof value === "object" && "error" in (value as object);
}

interface LockInfo {
	token?: string;
	session?: string | null;
}

// --- ids, fields, and ordering ---------------------------------------------

export function formatTodoId(id: string): string {
	return `${TODO_ID_PREFIX}${id}`;
}

export function normalizeTodoId(id: string): string {
	let trimmed = id.trim().replace(/^#/, "");
	if (trimmed.toUpperCase().startsWith(TODO_ID_PREFIX)) trimmed = trimmed.slice(TODO_ID_PREFIX.length);
	return trimmed;
}

export function validateTodoId(id: string): { id: string } | { error: string } {
	const normalized = normalizeTodoId(id);
	if (!/^[a-f0-9]{8}$/i.test(normalized)) return { error: "Invalid todo id. Expected TODO-<hex>." };
	return { id: normalized.toLowerCase() };
}

export function displayTodoId(id: string): string {
	return formatTodoId(normalizeTodoId(id));
}

/** Only canonical lowercase `<8 hex>.md` names are todos; other markdown is left alone. */
export function todoIdFromFilename(entry: string): string | null {
	const match = /^([a-f0-9]{8})\.md$/.exec(entry);
	return match ? match[1] : null;
}

export function isTodoClosed(status: string): boolean {
	return ["closed", "done"].includes(status.trim().toLowerCase());
}

export function validateTodoFields(params: { status?: string; due?: string }): string | null {
	if (params.status !== undefined && !(TODO_STATUSES as readonly string[]).includes(normalizeTodoStatus(params.status))) {
		return `Invalid status: ${params.status}. Use open, in_progress, blocked, or closed.`;
	}
	if (params.due) {
		// Date.parse rolls 2026-02-30 over to March, so also check the calendar date survives.
		const date = /^(\d{4}-\d{2}-\d{2})(?:$|T)/.exec(params.due)?.[1];
		const midnight = date ? Date.parse(`${date}T00:00:00.000Z`) : Number.NaN;
		const real = Number.isFinite(midnight) && new Date(midnight).toISOString().startsWith(date ?? "");
		if (!real || !Number.isFinite(Date.parse(params.due))) {
			return `Invalid due date: ${params.due}. Use ISO date or datetime.`;
		}
	}
	return null;
}

/** Claimed open work, then unclaimed open work, then closed work. */
function stateRank(todo: TodoFrontMatter): number {
	if (isTodoClosed(todo.status)) return 2;
	return todo.assigned_to_session ? 0 : 1;
}

function dueTime(todo: TodoFrontMatter): number {
	const time = todo.due ? Date.parse(todo.due) : Number.NaN;
	return Number.isFinite(time) ? time : Number.POSITIVE_INFINITY;
}

function sortTodos(todos: TodoFrontMatter[]): TodoFrontMatter[] {
	return [...todos].sort((a, b) =>
		stateRank(a) - stateRank(b) ||
		(dueTime(a) === dueTime(b) ? 0 : dueTime(a) < dueTime(b) ? -1 : 1) ||
		(a.created_at || "").localeCompare(b.created_at || ""),
	);
}

export function splitTodosByAssignment(todos: TodoFrontMatter[]) {
	return {
		assignedTodos: todos.filter((todo) => stateRank(todo) === 0),
		openTodos: todos.filter((todo) => stateRank(todo) === 1),
		closedTodos: todos.filter((todo) => stateRank(todo) === 2),
	};
}

export interface TodoFilter {
	status?: string;
	tag?: string;
	query?: string;
	limit?: number;
}

/** Status (`open`/`closed` are groups, anything else exact), tag, fuzzy query, then limit. */
export function selectTodos(todos: TodoFrontMatter[], filter: TodoFilter = {}): TodoFrontMatter[] {
	let filtered = todos;
	const status = normalizeTodoStatus(filter.status ?? "");
	if (status) {
		filtered = filtered.filter((todo) => {
			const value = todo.status.trim().toLowerCase();
			if (status === "open") return !isTodoClosed(value);
			if (status === "closed") return isTodoClosed(value);
			return value === status;
		});
	}
	const tag = filter.tag?.trim().toLowerCase();
	if (tag) filtered = filtered.filter((todo) => todo.tags.some((entry) => entry.toLowerCase() === tag));
	if (filter.query?.trim()) filtered = searchTodos(filtered, filter.query);
	if (filter.limit !== undefined && filter.limit > 0) filtered = filtered.slice(0, Math.floor(filter.limit));
	return filtered;
}

// --- file format ------------------------------------------------------------

export function getTodosDir(cwd: string): string {
	const override = process.env.PI_TODO_PATH?.trim();
	return path.resolve(cwd, override || TODO_DIR_NAME);
}

export function getTodoPath(todosDir: string, id: string): string {
	return path.join(todosDir, `${id}.md`);
}

function getLockPath(todosDir: string, id: string): string {
	return path.join(todosDir, `${id}.lock`);
}

/** Index of the brace closing the JSON object that starts `content`, or -1. */
function findJsonObjectEnd(content: string): number {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = 0; i < content.length; i += 1) {
		const char = content[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === "\"") inString = false;
		} else if (char === "\"") {
			inString = true;
		} else if (char === "{") {
			depth += 1;
		} else if (char === "}") {
			depth -= 1;
			if (depth === 0) return i;
		}
	}
	return -1;
}

export function splitFrontMatter(content: string): { frontMatter: string; body: string } {
	content = content.replace(/^\uFEFF/, "").trimStart();
	const endIndex = content.startsWith("{") ? findJsonObjectEnd(content) : -1;
	if (endIndex === -1) return { frontMatter: "", body: content };
	return {
		frontMatter: content.slice(0, endIndex + 1),
		body: content.slice(endIndex + 1).replace(/^\r?\n+/, ""),
	};
}

function parseJsonObject(text: string): Record<string, unknown> | null {
	try {
		const parsed = JSON.parse(text);
		return parsed && typeof parsed === "object" ? parsed : null;
	} catch {
		return null;
	}
}

export function parseTodoContent(content: string, id: string): TodoRecord {
	const { frontMatter, body } = splitFrontMatter(content);
	const data = parseJsonObject(frontMatter) ?? {};
	const text = (key: string) => (typeof data[key] === "string" ? (data[key] as string) : undefined);
	return {
		id,
		title: text("title") ?? "",
		tags: Array.isArray(data.tags) ? data.tags.filter((tag): tag is string => typeof tag === "string") : [],
		status: text("status") || "open",
		created_at: text("created_at") ?? "",
		assigned_to_session: text("assigned_to_session")?.trim() ? text("assigned_to_session") : undefined,
		updated_at: text("updated_at"),
		due: text("due") || undefined,
		body,
	};
}

/**
 * Best-effort read of `assigned_to_session` for a file whose front matter does
 * not parse. A claim is authority, so this reads only where a claim can be
 * written: a file that opens with `{`, up to the blank line that `serializeTodo`
 * puts before the body. Braces need not balance, because a truncated file is the
 * most likely corruption.
 *
 * The last match wins, as JSON requires for duplicate keys, and a candidate that
 * cannot be decoded does not hide a later one. Where the two directions disagree,
 * this errs towards honouring a claim: reading a body line as a claim costs a
 * `--force`, while missing a real claim lets another session delete someone's
 * work.
 */
function recoverAssignment(content: string): string | undefined {
	const text = content.replace(/^\uFEFF/, "").trimStart();
	if (!text.startsWith("{")) return undefined;
	const separator = text.search(/\r?\n[ \t]*\r?\n/);
	const region = separator === -1 ? text : text.slice(0, separator);
	const pattern = /"assigned_to_session"\s*:\s*(null|"((?:[^"\\]|\\.)*)")/g;
	let assignment: string | undefined;
	for (const match of region.matchAll(pattern)) {
		if (match[1] === "null") {
			assignment = undefined;
			continue;
		}
		try {
			const value = JSON.parse(`"${match[2]}"`) as string;
			assignment = value.trim() ? value : undefined;
		} catch {
			// A candidate this shape cannot decode does not hide a later one.
		}
	}
	return assignment;
}

export function serializeTodo(todo: TodoRecord): string {
	const frontMatter = JSON.stringify(
		{
			id: todo.id,
			title: todo.title,
			tags: todo.tags ?? [],
			status: todo.status,
			created_at: todo.created_at,
			assigned_to_session: todo.assigned_to_session || undefined,
			updated_at: todo.updated_at || undefined,
			due: todo.due || undefined,
		},
		null,
		2,
	);
	const body = (todo.body ?? "").replace(/^\n+/, "").replace(/\s+$/, "");
	return body ? `${frontMatter}\n\n${body}\n` : `${frontMatter}\n`;
}

/** Write via a temp file and rename, so readers never see a partial file. */
async function writeAtomic(file: string, content: string): Promise<void> {
	// The `.lock` suffix puts a backlog temp file under the backlog's `*.lock` rule.
	const temp = `${file}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp.lock`;
	try {
		await fs.writeFile(temp, content, { encoding: "utf8", flag: "wx" });
		await fs.rename(temp, file);
	} catch (error) {
		await fs.unlink(temp).catch(() => undefined);
		throw error;
	}
}

async function writeTodoFile(filePath: string, todo: TodoRecord): Promise<void> {
	todo.updated_at = new Date().toISOString();
	await writeAtomic(filePath, serializeTodo(todo));
}

export function getTodo(todosDir: string, id: string): TodoRecord | null {
	try {
		return parseTodoContent(readFileSync(getTodoPath(todosDir, id), "utf8"), id);
	} catch {
		return null;
	}
}

export async function listTodos(todosDir: string): Promise<TodoFrontMatter[]> {
	const entries = await fs.readdir(todosDir).catch(() => [] as string[]);
	const todos: TodoFrontMatter[] = [];
	for (const entry of entries) {
		const id = todoIdFromFilename(entry);
		if (!id) continue;
		try {
			const { body: _body, ...todo } = parseTodoContent(await fs.readFile(path.join(todosDir, entry), "utf8"), id);
			todos.push(todo);
		} catch {
			// Removed or unreadable since readdir.
		}
	}
	return sortTodos(todos);
}

// --- Git visibility -----------------------------------------------------------

/** true: ignored, false: visible, undefined: no usable Git worktree. */
async function gitIgnoreStatus(cwd: string, target: string): Promise<boolean | undefined> {
	try {
		await runGit("git", ["check-ignore", "--quiet", "--no-index", "--", target], { cwd, windowsHide: true });
		return true;
	} catch (error) {
		return (error as { code?: number | string })?.code === 1 ? false : undefined;
	}
}

export async function getTodoGitWarning(todosDir: string): Promise<string | undefined> {
	// Use an existing ancestor so list and validate also work before the backlog exists.
	let cwd = todosDir;
	while (!(await fs.stat(cwd).catch(() => undefined))?.isDirectory()) {
		const parent = path.dirname(cwd);
		if (parent === cwd) return undefined;
		cwd = parent;
	}
	const relative = path.relative(cwd, todosDir).split(path.sep).join("/");
	if (await gitIgnoreStatus(cwd, relative ? `./${relative}/` : "./")) {
		return "Warning: the todo directory is ignored by Git. Check the project's Git ignore rules before staging the backlog.";
	}
	return undefined;
}

/** Git tracks files, not directories, so test the index rather than visibility. */
async function hasIndexedFiles(todosDir: string): Promise<boolean> {
	try {
		const { stdout } = await runGit("git", ["ls-files", "-z", "--", "."], { cwd: todosDir, windowsHide: true });
		return stdout.length > 0;
	} catch {
		return false;
	}
}

async function readIgnoreFile(file: string): Promise<string | undefined> {
	try {
		return await fs.readFile(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/**
 * Append any missing `rules`, keeping the file's line endings. The file is
 * rewritten from a fresh read rather than appended to, so concurrent writers
 * produce the same content and the last rename cannot duplicate rules.
 */
async function ensureIgnoreRules(file: string, existing: string, rules: string[]): Promise<void> {
	const lines = new Set(existing.split(/\r?\n/).map((line) => line.trimEnd()));
	const missing = rules.filter((rule) => !lines.has(rule));
	if (!missing.length) return;
	const newline = existing.match(/\r?\n/)?.[0] ?? "\n";
	const separator = existing && !existing.endsWith("\n") ? newline : "";
	await writeAtomic(file, `${existing}${separator}${missing.map((rule) => `${rule}${newline}`).join("")}`);
}

async function exposeDefaultBacklog(projectDir: string, ignored: boolean): Promise<boolean> {
	const file = path.join(projectDir, ".gitignore");
	try {
		// Git does not follow a symlinked .gitignore, so never edit its target.
		const stat = await fs.lstat(file).catch(() => undefined);
		if (stat && !stat.isFile()) return false;
		const existing = await readIgnoreFile(file);
		// Probe the effect instead of requiring a particular spelling.
		if (existing !== undefined && !ignored &&
			await gitIgnoreStatus(projectDir, `./.pi/todo-ignore-probe-${crypto.randomUUID()}`) === true) return false;

		// Don't duplicate an ordered exception defeated by another ignore rule.
		const equivalentRules = ["!.pi/", ".pi/*", "!.pi/todos/"];
		let matched = 0;
		for (const line of (existing ?? "").split(/\r?\n/)) {
			const rule = line.trimEnd().replace(/^(!?)\//, "$1");
			if ((rule === "!.pi/todos" ? `${rule}/` : rule) === equivalentRules[matched]) matched++;
		}
		if (matched === equivalentRules.length) return false;
		await ensureIgnoreRules(file, existing ?? "", PROJECT_IGNORE_RULES);
		return true;
	} catch (error) {
		// A read-only project .gitignore shouldn't stop writes to its backlog.
		if (["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
		throw error;
	}
}

/**
 * Prepare the todo directory. `expose` adds the project-level ignore exception
 * even to an existing directory: creating a todo makes the backlog visible, and
 * a `.pi/todos` that predates this tool would otherwise stay invisible forever.
 */
export async function ensureTodosDir(todosDir: string, options: { expose?: boolean } = {}): Promise<void> {
	const created = await fs.mkdir(todosDir, { recursive: true });
	let ignored = await gitIgnoreStatus(todosDir, "./");
	if (ignored === undefined) return;

	const projectDir = path.resolve(todosDir, "../..");
	if ((created || options.expose) && path.resolve(projectDir, TODO_DIR_NAME) === todosDir &&
		await exposeDefaultBacklog(projectDir, ignored)) {
		ignored = await gitIgnoreStatus(todosDir, "./");
	}

	// Protect a newly visible backlog before its first git add, and an indexed
	// backlog even if later ignore rules have hidden the directory itself.
	if (ignored === false || await hasIndexedFiles(todosDir)) {
		const file = path.join(todosDir, ".gitignore");
		await ensureIgnoreRules(file, (await readIgnoreFile(file)) ?? "", LOCAL_IGNORE_RULES);
	}
}

// --- settings ---------------------------------------------------------------------

interface RawSettings {
	gc?: unknown;
	gcDays?: unknown;
}

async function readSettings(todosDir: string): Promise<RawSettings> {
	try {
		return JSON.parse(await fs.readFile(path.join(todosDir, "settings.json"), "utf8")) ?? {};
	} catch {
		return {};
	}
}

// --- locking ------------------------------------------------------------------------

async function readLockInfo(lockPath: string): Promise<LockInfo | null> {
	try {
		return JSON.parse(await fs.readFile(lockPath, "utf8")) as LockInfo;
	} catch {
		return null;
	}
}

/** Remove the lock only if it still matches; renaming first makes the check race-free. */
async function removeLockIfMatches(
	lockPath: string,
	matches: (info: LockInfo | null, mtimeMs: number) => boolean,
): Promise<void> {
	const movedPath = `${lockPath}.move-${crypto.randomBytes(8).toString("hex")}.lock`;
	try {
		await fs.rename(lockPath, movedPath);
	} catch {
		return;
	}
	const [info, stats] = await Promise.all([readLockInfo(movedPath), fs.stat(movedPath).catch(() => null)]);
	if (stats && matches(info, stats.mtimeMs)) {
		await fs.unlink(movedPath).catch(() => undefined);
		return;
	}
	// The path changed between inspection and rename. Restore the unexpected lock
	// only if the path is still free: `link` fails with EEXIST rather than
	// overwriting a lock another process acquired in the meantime.
	try {
		await fs.link(movedPath, lockPath);
	} catch {
		// Another lock owns the path now; drop the displaced copy instead of clobbering it.
	}
	await fs.unlink(movedPath).catch(() => undefined);
}

export async function acquireLock(
	todosDir: string,
	id: string,
	owner: TodoLockOwner,
	stealStale = false,
): Promise<(() => Promise<void>) | { error: string }> {
	const lockPath = getLockPath(todosDir, id);
	const displayId = formatTodoId(id);
	const now = Date.now();

	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			const handle = await fs.open(lockPath, "wx");
			const token = crypto.randomBytes(16).toString("hex");
			try {
				const info = { id, pid: process.pid, token, session: owner.session ?? null, created_at: new Date(now).toISOString() };
				await handle.writeFile(JSON.stringify(info, null, 2), "utf8");
				await handle.close();
			} catch (error) {
				await handle.close().catch(() => undefined);
				await fs.unlink(lockPath).catch(() => undefined);
				throw error;
			}
			return () => removeLockIfMatches(lockPath, (current) => current?.token === token);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				return { error: `Failed to acquire lock: ${error instanceof Error ? error.message : "unknown error"}` };
			}
		}

		const stats = await fs.stat(lockPath).catch(() => null);
		// The holder released it in the meantime: retry rather than call it stale.
		if (!stats) continue;
		const observed = await readLockInfo(lockPath);
		if (now - stats.mtimeMs <= LOCK_TTL_MS) {
			const holder = observed?.session ? ` (session ${sanitizeText(observed.session)})` : "";
			return { error: `Todo ${displayId} is locked${holder}. Try again later.` };
		}
		if (!stealStale) {
			if (!owner.confirm) return { error: `Todo ${displayId} lock is stale; rerun with --force to steal it.` };
			if (!(await owner.confirm("Todo locked", `Todo ${displayId} appears locked. Steal the lock?`))) {
				return { error: `Todo ${displayId} remains locked.` };
			}
		}
		// Steal only the stale lock we inspected, never a replacement taken meanwhile.
		await removeLockIfMatches(lockPath, (info, mtimeMs) =>
			info?.token === observed?.token && mtimeMs === stats.mtimeMs && mtimeMs <= now - LOCK_TTL_MS,
		);
	}
	return { error: `Todo ${displayId} is locked. Try again later.` };
}

export async function withTodoLock<T>(
	todosDir: string,
	id: string,
	owner: TodoLockOwner,
	fn: () => Promise<T>,
	stealStale = false,
): Promise<T | { error: string }> {
	const release = await acquireLock(todosDir, id, owner, stealStale);
	if (typeof release !== "function") return release;
	try {
		return await fn();
	} finally {
		await release();
	}
}

// --- operations ------------------------------------------------------------------

function assignedElsewhere(todo: TodoRecord, owner: TodoLockOwner, force: boolean): boolean {
	return Boolean(todo.assigned_to_session) && todo.assigned_to_session !== owner.session && !force;
}

function assignedError(todo: TodoRecord, hint = "Use force to override."): { error: string } {
	return { error: `Todo ${formatTodoId(todo.id)} is assigned to session ${sanitizeText(String(todo.assigned_to_session))}. ${hint}` };
}

/**
 * Validate the id, lock the todo, re-read it under the lock, and hand it to
 * `fn`. Every update to an existing todo goes through here, so the claim and
 * close rules live in one place; `createTodo`, the validate repair, and the
 * garbage collector write their own files. `force` overrides another session's
 * claim and also steals a stale lock.
 */
async function mutateTodo(
	todosDir: string,
	rawId: string,
	owner: TodoLockOwner,
	force: boolean,
	fn: (todo: TodoRecord, filePath: string) => Promise<TodoResult>,
	// `allowUnparseable` is for a callback that renames the file and never writes the
	// record back - only `deleteTodo` does. Anything that writes would blank the
	// fields the parse could not read, which is exactly what the guard prevents.
	options: { allowUnparseable?: boolean } = {},
): Promise<TodoResult> {
	const validated = validateTodoId(rawId);
	if ("error" in validated) return validated;
	const { id } = validated;
	const notFound = { error: `Todo ${formatTodoId(id)} not found` };
	const filePath = getTodoPath(todosDir, id);
	if (!existsSync(filePath)) return notFound;
	return withTodoLock(todosDir, id, owner, async () => {
		let content: string;
		try {
			content = await fs.readFile(filePath, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return notFound;
			return { error: `Failed to read todo ${formatTodoId(id)}: ${error instanceof Error ? error.message : "unknown error"}` };
		}
		// Front matter that no longer parses reads as an empty record, so writing it
		// back would blank the title, tags, and creation date. Refuse it and point at
		// the path that backs the original up before rewriting.
		const { frontMatter } = splitFrontMatter(content);
		if (!frontMatter || parseJsonObject(frontMatter) === null) {
			if (!options.allowUnparseable) {
				return { error: `Todo ${formatTodoId(id)} has malformed front matter. Run validate --repair first.` };
			}
			// Deleting matches a file by name and never rewrites it, so it needs no
			// parsed fields. The claim is the one rule it must still respect, and a
			// corrupt file usually still names its session, so recover that much.
			const record = parseTodoContent(content, id);
			record.assigned_to_session = recoverAssignment(content) ?? record.assigned_to_session;
			return fn(record, filePath);
		}
		return fn(parseTodoContent(content, id), filePath);
	}, force);
}

export async function createTodo(
	todosDir: string,
	input: Pick<TodoRecord, "title"> & Partial<Pick<TodoRecord, "status" | "tags" | "body" | "due">>,
	owner: TodoLockOwner = {},
): Promise<TodoResult> {
	const fieldError = validateTodoFields(input);
	if (fieldError) return { error: fieldError };
	await ensureTodosDir(todosDir, { expose: true });
	for (let attempt = 0; attempt < 10; attempt += 1) {
		const id = crypto.randomBytes(4).toString("hex");
		const filePath = getTodoPath(todosDir, id);
		if (existsSync(filePath)) continue;
		const todo: TodoRecord = {
			id,
			title: input.title,
			status: normalizeTodoStatus(input.status ?? "open"),
			tags: input.tags ?? [],
			body: input.body ?? "",
			due: input.due || undefined,
			created_at: new Date().toISOString(),
		};
		const result = await withTodoLock(todosDir, id, owner, async () => {
			if (existsSync(filePath)) return null;
			await writeTodoFile(filePath, todo);
			return todo;
		});
		if (result !== null) return result;
	}
	return { error: "Failed to generate unique todo id" };
}

export interface TodoUpdate {
	title?: string;
	status?: string;
	tags?: string[];
	body?: string;
	due?: string;
}

export async function updateTodo(
	todosDir: string,
	id: string,
	patch: TodoUpdate,
	owner: TodoLockOwner = {},
	force = false,
): Promise<TodoResult> {
	const fieldError = validateTodoFields(patch);
	if (fieldError) return { error: fieldError };
	return mutateTodo(todosDir, id, owner, force, async (todo, filePath) => {
		if (assignedElsewhere(todo, owner, force)) return assignedError(todo);
		if (patch.title !== undefined) todo.title = patch.title;
		if (patch.status !== undefined) todo.status = normalizeTodoStatus(patch.status);
		if (patch.tags !== undefined) todo.tags = patch.tags;
		if (patch.body !== undefined) todo.body = patch.body;
		if (patch.due !== undefined) todo.due = patch.due || undefined;
		if (!todo.created_at) todo.created_at = new Date().toISOString();
		if (isTodoClosed(todo.status)) todo.assigned_to_session = undefined;
		await writeTodoFile(filePath, todo);
		return todo;
	});
}

export async function appendTodoText(
	todosDir: string,
	id: string,
	text: string,
	owner: TodoLockOwner = {},
	force = false,
): Promise<TodoResult> {
	return mutateTodo(todosDir, id, owner, force, async (todo, filePath) => {
		if (assignedElsewhere(todo, owner, force)) return assignedError(todo);
		if (!text.trim()) return todo;
		const spacer = todo.body.trim() ? "\n\n" : "";
		todo.body = `${todo.body.replace(/\s+$/, "")}${spacer}${text.trim()}\n`;
		await writeTodoFile(filePath, todo);
		return todo;
	});
}

export async function claimTodoAssignment(
	todosDir: string,
	id: string,
	owner: TodoLockOwner,
	force = false,
): Promise<TodoResult> {
	// Assigning no session would silently unassign, so refuse instead. The check
	// runs after the id and existence checks, so a bad id still reports as bad.
	return mutateTodo(todosDir, id, owner, force, async (todo, filePath) => {
		const session = owner.session;
		if (!session) return { error: `Todo ${formatTodoId(todo.id)} needs a session id to be claimed` };
		if (isTodoClosed(todo.status)) return { error: `Todo ${formatTodoId(todo.id)} is closed` };
		if (assignedElsewhere(todo, owner, force)) {
			return { error: `Todo ${formatTodoId(todo.id)} is already assigned to session ${todo.assigned_to_session}. Use force to override.` };
		}
		if (todo.assigned_to_session !== session) {
			todo.assigned_to_session = session;
			await writeTodoFile(filePath, todo);
		}
		return todo;
	});
}

export async function releaseTodoAssignment(
	todosDir: string,
	id: string,
	owner: TodoLockOwner,
	force = false,
): Promise<TodoResult> {
	return mutateTodo(todosDir, id, owner, force, async (todo, filePath) => {
		if (!todo.assigned_to_session) return todo;
		if (assignedElsewhere(todo, owner, force)) return assignedError(todo, "Use force to release.");
		todo.assigned_to_session = undefined;
		await writeTodoFile(filePath, todo);
		return todo;
	});
}

/** Moves the todo to `.trash/`; nothing is ever unlinked. */
export async function deleteTodo(
	todosDir: string,
	id: string,
	owner: TodoLockOwner,
	force = false,
): Promise<TodoResult> {
	return mutateTodo(todosDir, id, owner, force, async (todo, filePath) => {
		if (assignedElsewhere(todo, owner, force)) return assignedError(todo);
		const trashDir = path.join(todosDir, ".trash");
		await fs.mkdir(trashDir, { recursive: true });
		await fs.rename(filePath, path.join(trashDir, `${todo.id}-${Date.now()}.md`));
		return todo;
	}, { allowUnparseable: true });
}

/**
 * Move todos closed and untouched for `gcDays` to `.trash/`. Defaults to off
 * when the backlog has files in the Git index; `gc` in settings.json overrides.
 * Returns how many eligible todos could not be moved.
 */
export async function collectGarbage(todosDir: string, owner: TodoLockOwner): Promise<number> {
	const settings = await readSettings(todosDir);
	const gc = settings.gc ?? !(await hasIndexedFiles(todosDir));
	if (!gc) return 0;
	const gcDays = typeof settings.gcDays === "number" && Number.isFinite(settings.gcDays)
		? Math.max(0, Math.floor(settings.gcDays))
		: DEFAULT_GC_DAYS;
	const cutoff = Date.now() - gcDays * 24 * 60 * 60 * 1000;
	const collectable = (todo: TodoFrontMatter | null): boolean => {
		if (!todo || !isTodoClosed(todo.status)) return false;
		const touched = Date.parse(todo.updated_at || todo.created_at);
		return Number.isFinite(touched) && touched < cutoff;
	};

	let failures = 0;
	const trashDir = path.join(todosDir, ".trash");
	// Check before locking so open or recent todos are never contended, then
	// re-check under the lock in case another session reopened one meanwhile.
	await Promise.all((await listTodos(todosDir)).filter(collectable).map(async ({ id }) => {
		const outcome = await withTodoLock(todosDir, id, owner, async () => {
			if (!collectable(getTodo(todosDir, id))) return;
			try {
				await fs.mkdir(trashDir, { recursive: true });
				// Same name shape as `deleteTodo`, so collecting a todo whose older
				// copy is already trashed cannot overwrite that copy.
				await fs.rename(getTodoPath(todosDir, id), path.join(trashDir, `${id}-${Date.now()}.md`));
			} catch {
				failures += 1;
			}
		}, true);
		if (outcome && typeof outcome === "object" && "error" in outcome) failures += 1;
	}));
	return failures;
}

export async function validateTodos(
	todosDir: string,
	repair: boolean,
): Promise<{ issues: Array<{ id: string; problem: string }>; repaired: number; repair: boolean; todos: TodoFrontMatter[] }> {
	const entries = await fs.readdir(todosDir).catch(() => [] as string[]);
	const issues: Array<{ id: string; problem: string }> = [];
	let repaired = 0;

	for (const entry of entries) {
		const id = todoIdFromFilename(entry);
		if (!id) continue;
		const filePath = path.join(todosDir, entry);
		let content: string | null = null;
		try {
			content = await fs.readFile(filePath, "utf8");
		} catch (error) {
			// Gone since the directory was listed: nothing to report.
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			content = null;
		}
		if (content === null) {
			issues.push({ id, problem: "unreadable" });
			continue;
		}
		const problemFor = (text: string): string | null => {
			const { frontMatter } = splitFrontMatter(text);
			if (!frontMatter) return "missing or broken JSON front matter";
			if (parseJsonObject(frontMatter) === null) return "invalid JSON front matter";
			const todo = parseTodoContent(text, id);
			return validateTodoFields({ status: todo.status, due: todo.due });
		};
		const problem = problemFor(content);
		if (problem === null) continue;
		const issue = { id, problem };
		issues.push(issue);
		if (!repair) continue;

		let wrote = false;
		// Repair takes the lock without an owner and may steal a stale one: a file
		// that no longer parses is often held by a session that is gone, and there is
		// no `force` on this command to appeal to. It therefore rewrites a file even
		// when another session claimed it, which the claim rules block everywhere
		// else; the claim survives in the rewritten record below, and a fresh lock
		// still refuses the repair outright.
		const lockResult = await withTodoLock(todosDir, id, {}, async () => {
			const latest = await fs.readFile(filePath, "utf8").catch((error: NodeJS.ErrnoException) => {
				// Deleted under the lock, for instance by another session's delete.
				if (error.code === "ENOENT") return null;
				throw error;
			});
			if (latest === null) return;
			if (problemFor(latest) === null) return;
			const latestFrontMatter = splitFrontMatter(latest).frontMatter;
			const hadValidFrontMatter = latestFrontMatter !== "" && parseJsonObject(latestFrontMatter) !== null;
			const backupDir = path.join(todosDir, ".trash", "backups");
			await fs.mkdir(backupDir, { recursive: true });
			const backupPath = path.join(backupDir, `${id}-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
			try {
				await fs.rename(filePath, backupPath);
			} catch (error) {
				// Deleted between the read and the move: nothing left to repair.
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
				throw error;
			}
			const todo = parseTodoContent(latest, id);
			// Rewriting the record must not discard the claim the file still named.
			if (!hadValidFrontMatter) todo.assigned_to_session = recoverAssignment(latest) ?? todo.assigned_to_session;
			if (!hadValidFrontMatter && !todo.body.trim()) todo.body = latest;
			if (validateTodoFields({ status: todo.status })) todo.status = "open";
			else todo.status = normalizeTodoStatus(todo.status);
			if (todo.due && validateTodoFields({ due: todo.due })) todo.due = undefined;
			if (!todo.title) todo.title = "(untitled)";
			if (!todo.created_at) todo.created_at = new Date().toISOString();
			try {
				await writeTodoFile(filePath, todo);
			} catch (error) {
				await fs.rename(backupPath, filePath).catch(() => undefined);
				throw error;
			}
			repaired += 1;
			wrote = true;
		}, true);
		// The scan ran before the lock was taken, so another session may have
		// repaired the file (or be repairing it) in between. Report an issue only if
		// it is still true now; a lock error is transient and says so.
		if (!wrote) {
			let now: string | null = null;
			let vanished = false;
			try {
				now = await fs.readFile(filePath, "utf8");
			} catch (error) {
				vanished = (error as NodeJS.ErrnoException).code === "ENOENT";
			}
			// A deleted file has no issue left to report; a file someone else repaired
			// does not either.
			if (vanished || (now !== null && problemFor(now) === null)) issues.splice(issues.indexOf(issue), 1);
			else if (isTodoError(lockResult)) issue.problem += ` (${lockResult.error})`;
		}
	}

	return { issues, repaired, repair, todos: repair ? await listTodos(todosDir) : [] };
}

export function serializeValidateResult(outcome: { issues: Array<{ id: string; problem: string }>; repaired: number; repair?: boolean }): string {
	if (outcome.issues.length === 0) return "All todo files are valid.";
	const unrepaired = outcome.issues.length - outcome.repaired;
	// "Not repaired" only means something for a run that was asked to repair.
	const heading = outcome.repair && unrepaired > 0
		? `${outcome.issues.length} todo file(s) with issues (${unrepaired} not repaired):`
		: outcome.repaired > 0
			? `${outcome.issues.length} todo file(s) repaired:`
			: `${outcome.issues.length} todo file(s) with issues:`;
	const lines = [heading];
	// A problem can quote a lock holder's session name, which comes from a lock file.
	for (const issue of outcome.issues) lines.push(`  ${formatTodoId(issue.id)}: ${sanitizeText(issue.problem)}`);
	if (outcome.repaired > 0) lines.push(`${outcome.repaired} repaired (originals backed up in .trash/backups).`);
	return lines.join("\n");
}

// --- search -------------------------------------------------------------------------

export interface FuzzyMatch {
	matches: boolean;
	score: number;
}

/**
 * Fuzzy matching, ported from `@earendil-works/pi-tui` (MIT) so the CLI matches
 * the way the TUI does without depending on a terminal package. A query matches
 * when its characters appear in order; a lower score is a better match, with
 * consecutive characters and word boundaries rewarded.
 */
function scorePositions(textLower: string, positions: number[]): number {
	let score = 0;
	let lastMatchIndex = -1;
	let consecutiveMatches = 0;
	for (const i of positions) {
		if (lastMatchIndex === i - 1) {
			consecutiveMatches += 1;
			score -= consecutiveMatches * 5;
		} else {
			consecutiveMatches = 0;
			if (lastMatchIndex >= 0) score += (i - lastMatchIndex - 1) * 2;
		}
		if (i === 0 || /[\s\-_./:]/.test(textLower[i - 1])) score -= 10;
		score += i * 0.1;
		lastMatchIndex = i;
	}
	return score;
}

function matchQuery(normalizedQuery: string, textLower: string): FuzzyMatch {
	if (normalizedQuery.length === 0) return { matches: true, score: 0 };
	if (normalizedQuery.length > textLower.length) return { matches: false, score: 0 };

	const positions: number[] = [];
	let lastMatchIndex = -1;
	for (const character of normalizedQuery) {
		const index = textLower.indexOf(character, lastMatchIndex + 1);
		if (index === -1) return { matches: false, score: 0 };
		positions.push(index);
		lastMatchIndex = index;
	}
	let score = scorePositions(textLower, positions);
	// Greedy alignment can scatter a query over an earlier, unrelated part of the
	// text, so also score every contiguous occurrence and keep the best.
	for (let start = textLower.indexOf(normalizedQuery); start !== -1; start = textLower.indexOf(normalizedQuery, start + 1)) {
		for (let offset = 0; offset < positions.length; offset += 1) positions[offset] = start + offset;
		score = Math.min(score, scorePositions(textLower, positions));
	}
	if (normalizedQuery === textLower) score -= 100;
	return { matches: true, score };
}

export function fuzzyMatch(query: string, text: string): FuzzyMatch {
	const queryLower = query.toLowerCase();
	const textLower = text.toLowerCase();
	const primary = matchQuery(queryLower, textLower);
	if (primary.matches) return primary;
	// "gpt4" should still find "4gpt": try the digits/letters order swapped.
	const lettersFirst = queryLower.match(/^(?<letters>[a-z]+)(?<digits>[0-9]+)$/);
	const digitsFirst = queryLower.match(/^(?<digits>[0-9]+)(?<letters>[a-z]+)$/);
	const swapped = lettersFirst
		? `${lettersFirst.groups?.digits ?? ""}${lettersFirst.groups?.letters ?? ""}`
		: digitsFirst
			? `${digitsFirst.groups?.letters ?? ""}${digitsFirst.groups?.digits ?? ""}`
			: "";
	if (!swapped) return primary;
	const swappedMatch = matchQuery(swapped, textLower);
	return swappedMatch.matches ? { matches: true, score: swappedMatch.score + 5 } : primary;
}

/** Everything a query can match, so ids, tags, assignments, and due dates are searchable. */
export function buildTodoSearchText(todo: TodoFrontMatter): string {
	const tags = todo.tags.join(" ");
	const assignment = todo.assigned_to_session ? `assigned:${todo.assigned_to_session}` : "";
	const due = todo.due ? `due:${todo.due}` : "";
	return `${formatTodoId(todo.id)} ${todo.id} ${todo.title} ${tags} ${todo.status} ${assignment} ${due}`.trim();
}

/** All tokens must match; claimed open work first, closed last, then by score. */
export function searchTodos(todos: TodoFrontMatter[], query: string): TodoFrontMatter[] {
	const tokens = query.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return todos;
	const matches: Array<{ todo: TodoFrontMatter; score: number }> = [];
	for (const todo of todos) {
		const text = buildTodoSearchText(todo);
		let score = 0;
		const matched = tokens.every((token) => {
			const result = fuzzyMatch(token, text);
			score += result.score;
			return result.matches;
		});
		if (matched) matches.push({ todo, score });
	}
	return matches
		.sort((a, b) => stateRank(a.todo) - stateRank(b.todo) || a.score - b.score)
		.map((match) => match.todo);
}
