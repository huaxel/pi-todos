import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { boardNotify, type BoardTodoEvent } from "./board-sync.mts";

const TODO_DIR_NAME = ".pi/todos";
const TODO_PATH_ENV = "PI_TODO_PATH";
const TODO_SETTINGS_NAME = "settings.json";
const TODO_ID_PREFIX = "TODO-";
const TODO_ID_PATTERN = /^[a-f0-9]{8}$/i;
const TODO_FILENAME_ID_PATTERN = /^[a-f0-9]{8}$/;
const DEFAULT_GC_DAYS = 7;
const PROJECT_IGNORE_RULES = ["!/.pi/", "/.pi/*", "!/.pi/todos/"];
const LOCAL_IGNORE_RULES = ["*.lock", TODO_SETTINGS_NAME, ".trash/"];
const runGit = promisify(execFile);
const LOCK_TTL_MS = 30 * 60 * 1000;
const MIN_LOCK_TTL_MS = 5 * 1000;
export const TODO_STATUSES = ["open", "in_progress", "blocked", "closed", "done"] as const;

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

interface LockInfo {
	id: string;
	pid: number;
	token?: string;
	session?: string | null;
	created_at: string;
}

export interface TodoSettings {
	gc: boolean;
	gcDays: number;
	lockTtlMs?: number;
}

export function formatTodoId(id: string): string {
	return `${TODO_ID_PREFIX}${id}`;
}

export function normalizeTodoId(id: string): string {
	let trimmed = id.trim();
	if (trimmed.startsWith("#")) {
		trimmed = trimmed.slice(1);
	}
	if (trimmed.toUpperCase().startsWith(TODO_ID_PREFIX)) {
		trimmed = trimmed.slice(TODO_ID_PREFIX.length);
	}
	return trimmed;
}

export function validateTodoId(id: string): { id: string } | { error: string } {
	const normalized = normalizeTodoId(id);
	if (!normalized || !TODO_ID_PATTERN.test(normalized)) {
		return { error: "Invalid todo id. Expected TODO-<hex>." };
	}
	return { id: normalized.toLowerCase() };
}

export function displayTodoId(id: string): string {
	return formatTodoId(normalizeTodoId(id));
}

export function todoIdFromFilename(entry: string): string | null {
	if (!entry.endsWith(".md")) return null;
	const id = entry.slice(0, -3);
	return TODO_FILENAME_ID_PATTERN.test(id) ? id : null;
}

export function isTodoClosed(status: string): boolean {
	return ["closed", "done"].includes(status.trim().toLowerCase());
}

export function validateTodoFields(params: { status?: string; due?: string }): string | null {
	if (params.status !== undefined && !(TODO_STATUSES as readonly string[]).includes(params.status.trim().toLowerCase())) {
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

/** Posts routing metadata only; the body is never part of a notice. */
function notifyBoard(event: BoardTodoEvent, todo: TodoRecord): void {
	boardNotify(event, {
		id: todo.id,
		displayId: displayTodoId(todo.id),
		status: todo.status,
		title: todo.title,
	});
}

export function clearAssignmentIfClosed(todo: TodoFrontMatter): void {
	if (isTodoClosed(todo.status || "open")) {
		todo.assigned_to_session = undefined;
	}
}

function sortTodos(todos: TodoFrontMatter[]): TodoFrontMatter[] {
	return [...todos].sort((a, b) => {
		const aClosed = isTodoClosed(a.status);
		const bClosed = isTodoClosed(b.status);
		if (aClosed !== bClosed) return aClosed ? 1 : -1;
		const aAssigned = !aClosed && Boolean(a.assigned_to_session);
		const bAssigned = !bClosed && Boolean(b.assigned_to_session);
		if (aAssigned !== bAssigned) return aAssigned ? -1 : 1;
		const aDue = a.due ? Date.parse(a.due) : Number.POSITIVE_INFINITY;
		const bDue = b.due ? Date.parse(b.due) : Number.POSITIVE_INFINITY;
		if (Number.isFinite(aDue) && Number.isFinite(bDue) && aDue !== bDue) return aDue - bDue;
		if (Number.isFinite(aDue) !== Number.isFinite(bDue)) return Number.isFinite(aDue) ? -1 : 1;
		return (a.created_at || "").localeCompare(b.created_at || "");
	});
}

export function getTodosDir(cwd: string): string {
	const overridePath = process.env[TODO_PATH_ENV];
	if (overridePath && overridePath.trim()) {
		return path.resolve(cwd, overridePath.trim());
	}
	return path.resolve(cwd, TODO_DIR_NAME);
}

async function gitIgnoreStatus(cwd: string, dirOrFile: string): Promise<boolean | undefined> {
	try {
		await runGit("git", ["check-ignore", "--quiet", "--no-index", "--", dirOrFile], { cwd, windowsHide: true });
		return true;
	} catch (error) {
		// Git uses 1 for a visible path; anything else means no reliable check.
		if ((error as { code?: number | string })?.code === 1) return false;
		return undefined;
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
	const ignored = await gitIgnoreStatus(cwd, relative ? `./${relative}/` : "./");
	if (ignored) return "Warning: the todo directory is ignored by Git. Check the project's Git ignore rules before staging the backlog.";
	return undefined;
}

async function hasIndexedFiles(todosDir: string): Promise<boolean> {
	try {
		// Git tracks files, not directories. Test the index, not just visibility.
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

/** Collapse runs of `rules` that concurrent writers appended more than once. */
function collapseRepeatedRules(content: string, rules: string[]): string {
	if (!rules.length) return content;
	const newline = content.match(/\r?\n/)?.[0] ?? "\n";
	const trailing = content.endsWith(newline);
	const lines = content.split(/\r?\n/);
	if (trailing) lines.pop();
	let duplicates = false;
	const out: string[] = [];
	for (let index = 0; index < lines.length; index += 1) {
		const matches = rules.every((rule, offset) => lines[index + offset] === rule);
		if (matches) {
			// Keep the first copy of a repeated run and drop the rest.
			// `.every` on an empty tail is vacuously true, so check the length first.
			if (out.length >= rules.length && out.slice(-rules.length).every((line, offset) => line === rules[offset])) duplicates = true;
			else out.push(...rules);
			index += rules.length - 1;
			continue;
		}
		out.push(lines[index]);
	}
	// Leave untouched files byte-for-byte, including their line endings.
	if (!duplicates) return content;
	const joined = out.join(newline);
	return trailing ? `${joined}${newline}` : joined;
}

/**
 * Ensure `rules` appear once, writing the result atomically.
 *
 * Appending races: two writers read the same file, both miss the rules, and both
 * append, leaving duplicates. Whoever renames last wins, so the file is written
 * from a fresh computation instead, and a repeated run left by an older writer
 * is collapsed on the way through.
 */
async function ensureIgnoreRules(file: string, existing: string, rules: string[]) {
	if (!rules.length) return;
	const collapsed = collapseRepeatedRules(existing, rules);
	const lines = new Set(collapsed.split(/\r?\n/).map(line => line.trimEnd()));
	const missing = rules.filter(rule => !lines.has(rule));
	if (!missing.length && collapsed === existing) return;
	const newline = collapsed.match(/\r?\n/)?.[0] ?? "\n";
	const separator = collapsed && !collapsed.endsWith("\n") ? newline : "";
	const target = `${collapsed}${separator}${missing.map(rule => `${rule}${newline}`).join("")}`;
	if (target === existing) return;
	const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
	try {
		await fs.writeFile(temp, target, "utf8");
		await fs.rename(temp, file);
	} catch (error) {
		await fs.unlink(temp).catch(() => undefined);
		throw error;
	}
}

function getTodoSettingsPath(todosDir: string): string {
	return path.join(todosDir, TODO_SETTINGS_NAME);
}

function normalizeTodoSettings(raw: Partial<TodoSettings>, defaultGc = true): TodoSettings {
	const gc = raw.gc ?? defaultGc;
	const gcDays =
		typeof raw.gcDays === "number" && Number.isFinite(raw.gcDays)
			? raw.gcDays
			: DEFAULT_GC_DAYS;
	const lockTtlMs =
		typeof raw.lockTtlMs === "number" && Number.isFinite(raw.lockTtlMs) && raw.lockTtlMs >= MIN_LOCK_TTL_MS
			? Math.floor(raw.lockTtlMs)
			: undefined;
	return {
		gc: Boolean(gc),
		gcDays: Math.max(0, Math.floor(gcDays)),
		...(lockTtlMs !== undefined ? { lockTtlMs } : {}),
	};
}

async function readTodoSettingsData(todosDir: string): Promise<Partial<TodoSettings>> {
	try {
		const raw = await fs.readFile(getTodoSettingsPath(todosDir), "utf8");
		return (JSON.parse(raw) as Partial<TodoSettings> | null) ?? {};
	} catch {
		return {};
	}
}

export async function readTodoSettings(todosDir: string): Promise<TodoSettings> {
	const data = await readTodoSettingsData(todosDir);
	return normalizeTodoSettings(data, data.gc != null || !(await hasIndexedFiles(todosDir)));
}

export function getTodoPath(todosDir: string, id: string): string {
	return path.join(todosDir, `${id}.md`);
}

function getLockPath(todosDir: string, id: string): string {
	return path.join(todosDir, `${id}.lock`);
}

export function parseFrontMatter(text: string, idFallback: string): TodoFrontMatter {
	const data: TodoFrontMatter = {
		id: idFallback,
		title: "",
		tags: [],
		status: "open",
		created_at: "",
		assigned_to_session: undefined,
	};

	const trimmed = text.trim();
	if (!trimmed) return data;

	try {
		const parsed = JSON.parse(trimmed) as Partial<TodoFrontMatter> | null;
		if (!parsed || typeof parsed !== "object") return data;
		if (typeof parsed.id === "string" && parsed.id) data.id = parsed.id;
		if (typeof parsed.title === "string") data.title = parsed.title;
		if (typeof parsed.status === "string" && parsed.status) data.status = parsed.status;
		if (typeof parsed.created_at === "string") data.created_at = parsed.created_at;
		if (typeof parsed.updated_at === "string") data.updated_at = parsed.updated_at;
		if (typeof parsed.due === "string" && parsed.due) data.due = parsed.due;
		if (typeof parsed.assigned_to_session === "string" && parsed.assigned_to_session.trim()) {
			data.assigned_to_session = parsed.assigned_to_session;
		}
		if (Array.isArray(parsed.tags)) {
			data.tags = parsed.tags.filter((tag): tag is string => typeof tag === "string");
		}
	} catch {
		return data;
	}

	return data;
}

function findJsonObjectEnd(content: string): number {
	let depth = 0;
	let inString = false;
	let escaped = false;

	for (let i = 0; i < content.length; i += 1) {
		const char = content[i];

		if (inString) {
			if (escaped) {
				escaped = false;
				continue;
			}
			if (char === "\\") {
				escaped = true;
				continue;
			}
			if (char === "\"") {
				inString = false;
			}
			continue;
		}

		if (char === "\"") {
			inString = true;
			continue;
		}

		if (char === "{") {
			depth += 1;
			continue;
		}

		if (char === "}") {
			depth -= 1;
			if (depth === 0) return i;
		}
	}

	return -1;
}

export function splitFrontMatter(content: string): { frontMatter: string; body: string } {
	content = content.replace(/^\uFEFF/, "").trimStart();
	if (!content.startsWith("{")) {
		return { frontMatter: "", body: content };
	}

	const endIndex = findJsonObjectEnd(content);
	if (endIndex === -1) {
		return { frontMatter: "", body: content };
	}

	const frontMatter = content.slice(0, endIndex + 1);
	const body = content.slice(endIndex + 1).replace(/^\r?\n+/, "");
	return { frontMatter, body };
}

export function parseTodoContent(content: string, idFallback: string): TodoRecord {
	const { frontMatter, body } = splitFrontMatter(content);
	const parsed = parseFrontMatter(frontMatter, idFallback);
	return {
		id: idFallback,
		title: parsed.title,
		tags: parsed.tags ?? [],
		status: parsed.status,
		created_at: parsed.created_at,
		assigned_to_session: parsed.assigned_to_session,
		updated_at: parsed.updated_at,
		due: parsed.due,
		body: body ?? "",
	};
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

	const body = todo.body ?? "";
	const trimmedBody = body.replace(/^\n+/, "").replace(/\s+$/, "");
	if (!trimmedBody) return `${frontMatter}\n`;
	return `${frontMatter}\n\n${trimmedBody}\n`;
}

async function exposeDefaultBacklog(projectDir: string, ignored: boolean): Promise<boolean> {
	const file = path.join(projectDir, ".gitignore");
	try {
		const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		});
		// Git itself does not follow a symlinked .gitignore. Do not edit its target.
		if (stat && !stat.isFile()) return false;
		const existing = await readIgnoreFile(file);
		// Probe the effect instead of requiring a particular spelling.
		if (existing !== undefined && !ignored &&
			await gitIgnoreStatus(projectDir, `./.pi/todo-ignore-probe-${crypto.randomUUID()}`) === true) return false;

		// Don't duplicate an ordered exception defeated by another ignore rule.
		const equivalentRules = ["!.pi/", ".pi/*", "!.pi/todos/"];
		let matchedRules = 0;
		for (const line of (existing ?? "").split(/\r?\n/)) {
			const rule = line.trimEnd().replace(/^(!?)\//, "$1");
			const normalized = rule === "!.pi/todos" ? `${rule}/` : rule;
			if (normalized === equivalentRules[matchedRules]) matchedRules++;
		}
		if (matchedRules === equivalentRules.length) return false;
		await ensureIgnoreRules(file, existing ?? "", PROJECT_IGNORE_RULES);
		return true;
	} catch (error) {
		// A read-only project .gitignore shouldn't stop writes to its backlog.
		if (["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
		throw error;
	}
}

/**
 * Prepare the todo directory.
 *
 * `expose` asks for the project-level ignore exception even when the directory
 * already exists: the documented contract is that creating a todo makes the
 * backlog visible, and a project whose `.pi/todos` predates this tool would
 * otherwise stay invisible forever.
 */
export async function ensureTodosDir(todosDir: string, options: { expose?: boolean } = {}) {
	const created = await fs.mkdir(todosDir, { recursive: true });
	let ignored = await gitIgnoreStatus(todosDir, "./");
	if (ignored === undefined) return; // No usable Git worktree.

	const projectDir = path.resolve(todosDir, "../..");
	const expose = created || options.expose === true;
	if (expose && path.resolve(projectDir, TODO_DIR_NAME) === todosDir && await exposeDefaultBacklog(projectDir, ignored)) {
		ignored = await gitIgnoreStatus(todosDir, "./");
	}

	// Protect a newly visible backlog before its first git add, and an indexed
	// backlog even if later ignore rules have hidden the directory itself.
	if (ignored === false || await hasIndexedFiles(todosDir)) {
		const file = path.join(todosDir, ".gitignore");
		const existing = await readIgnoreFile(file) ?? "";
		await ensureIgnoreRules(file, existing, LOCAL_IGNORE_RULES);
	}
}

export async function writeTodoFile(filePath: string, todo: TodoRecord) {
	todo.updated_at = new Date().toISOString();
	const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp.lock`;
	try {
		await fs.writeFile(tempPath, serializeTodo(todo), { encoding: "utf8", flag: "wx" });
		await fs.rename(tempPath, filePath);
	} catch (error) {
		await fs.unlink(tempPath).catch(() => undefined);
		throw error;
	}
}

function generateTodoId(todosDir: string): string {
	for (let attempt = 0; attempt < 10; attempt += 1) {
		const id = crypto.randomBytes(4).toString("hex");
		const todoPath = getTodoPath(todosDir, id);
		if (!existsSync(todoPath)) return id;
	}
	throw new Error("Failed to generate unique todo id");
}

async function readLockInfo(lockPath: string): Promise<LockInfo | null> {
	try {
		const raw = await fs.readFile(lockPath, "utf8");
		return JSON.parse(raw) as LockInfo;
	} catch {
		return null;
	}
}

async function moveLockIfMatches(
	lockPath: string,
	matches: (info: LockInfo | null, mtimeMs: number) => boolean,
): Promise<boolean> {
	const movedPath = `${lockPath}.move-${crypto.randomBytes(8).toString("hex")}.lock`;
	try {
		await fs.rename(lockPath, movedPath);
	} catch {
		return false;
	}
	const [info, stats] = await Promise.all([
		readLockInfo(movedPath),
		fs.stat(movedPath).catch(() => null),
	]);
	if (stats && matches(info, stats.mtimeMs)) {
		await fs.unlink(movedPath).catch(() => undefined);
		return true;
	}
	// The path may have changed between inspection and rename. Restore unexpected locks.
	await fs.rename(movedPath, lockPath).catch(() => undefined);
	return false;
}

export async function acquireLock(
	todosDir: string,
	id: string,
	owner: TodoLockOwner,
	stealStale = false,
	settingsOverride?: TodoSettings,
): Promise<(() => Promise<void>) | { error: string }> {
	const lockPath = getLockPath(todosDir, id);
	const now = Date.now();
	const session = owner.session ?? null;
	// Per-directory lock TTL override from <todo-dir>/settings.json.
	const settings = settingsOverride ?? normalizeTodoSettings(await readTodoSettingsData(todosDir));
	const lockTtlMs = settings.lockTtlMs ?? LOCK_TTL_MS;

	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			const handle = await fs.open(lockPath, "wx");
			const token = crypto.randomBytes(16).toString("hex");
			const info: LockInfo = {
				id,
				pid: process.pid,
				token,
				session,
				created_at: new Date(now).toISOString(),
			};
			try {
				await handle.writeFile(JSON.stringify(info, null, 2), "utf8");
				await handle.close();
			} catch (error) {
				await handle.close().catch(() => undefined);
				await fs.unlink(lockPath).catch(() => undefined);
				throw error;
			}
			return async () => {
				await moveLockIfMatches(lockPath, (current) => current?.token === token);
			};
		} catch (error: unknown) {
			const code =
				error instanceof Error && "code" in error
					? String((error as { code?: unknown }).code)
					: undefined;
			if (code !== "EEXIST") {
				return { error: `Failed to acquire lock: ${error instanceof Error ? error.message : "unknown error"}` };
			}
			const stats = await fs.stat(lockPath).catch(() => null);
			const lockAge = stats ? now - stats.mtimeMs : lockTtlMs + 1;
			if (lockAge <= lockTtlMs) {
				const info = await readLockInfo(lockPath);
				const holder = info?.session ? ` (session ${info.session})` : "";
				return { error: `Todo ${displayTodoId(id)} is locked${holder}. Try again later.` };
			}
			const observed = await readLockInfo(lockPath);
			const observedStats = await fs.stat(lockPath).catch(() => null);
			if (stealStale) {
				if (observedStats) {
					await moveLockIfMatches(lockPath, (info, mtimeMs) =>
						info?.token === observed?.token && mtimeMs <= now - lockTtlMs,
					);
				}
				continue;
			}
			if (!owner.confirm) {
				return { error: `Todo ${displayTodoId(id)} lock is stale; rerun in interactive mode to steal it.` };
			}
			const ok = await owner.confirm(
				"Todo locked",
				`Todo ${displayTodoId(id)} appears locked. Steal the lock?`,
			);
			if (!ok) {
				return { error: `Todo ${displayTodoId(id)} remains locked.` };
			}
			if (observedStats) {
				await moveLockIfMatches(lockPath, (info, mtimeMs) =>
					info?.token === observed?.token && mtimeMs === observedStats.mtimeMs && mtimeMs <= now - lockTtlMs,
				);
			}
		}
	}

	return { error: `Failed to acquire lock for todo ${displayTodoId(id)}.` };
}

export async function withTodoLock<T>(
	todosDir: string,
	id: string,
	owner: TodoLockOwner,
	fn: () => Promise<T>,
	stealStale = false,
): Promise<T | { error: string }> {
	const lock = await acquireLock(todosDir, id, owner, stealStale);
	if (typeof lock === "object" && "error" in lock) return lock;
	try {
		return await fn();
	} finally {
		await lock();
	}
}

export async function listTodos(todosDir: string): Promise<TodoFrontMatter[]> {
	let entries: string[] = [];
	try {
		entries = await fs.readdir(todosDir);
	} catch {
		return [];
	}

	const todos: TodoFrontMatter[] = [];
	for (const entry of entries) {
		const id = todoIdFromFilename(entry);
		if (!id) continue;
		const filePath = path.join(todosDir, entry);
		try {
			const content = await fs.readFile(filePath, "utf8");
			const { frontMatter } = splitFrontMatter(content);
			const parsed = parseFrontMatter(frontMatter, id);
			todos.push({
				id,
				title: parsed.title,
				tags: parsed.tags ?? [],
				status: parsed.status,
				created_at: parsed.created_at,
				assigned_to_session: parsed.assigned_to_session,
				updated_at: parsed.updated_at,
				due: parsed.due,
			});
		} catch {
			// ignore unreadable todo
		}
	}

	return sortTodos(todos);
}

export function ensureTodoExists(filePath: string, id: string): TodoRecord | null {
	if (!existsSync(filePath)) return null;
	let content: string;
	try {
		content = readFileSync(filePath, "utf8");
	} catch {
		return null;
	}
	return parseTodoContent(content, id);
}

export async function appendTodoBody(filePath: string, todo: TodoRecord, text: string): Promise<TodoRecord> {
	const spacer = todo.body.trim().length ? "\n\n" : "";
	todo.body = `${todo.body.replace(/\s+$/, "")}${spacer}${text.trim()}\n`;
	await writeTodoFile(filePath, todo);
	return todo;
}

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

export interface TodoLockOwner {
	session?: string | null;
	confirm?: (title: string, message: string) => Promise<boolean>;
}

export async function createTodo(
	todosDir: string,
	input: Pick<TodoRecord, "title"> & Partial<Pick<TodoRecord, "status" | "tags" | "body" | "due">>,
	owner: TodoLockOwner = {},
): Promise<TodoRecord | { error: string }> {
	const fieldError = validateTodoFields(input);
	if (fieldError) return { error: fieldError };
	await ensureTodosDir(todosDir, { expose: true });
	for (let attempt = 0; attempt < 10; attempt += 1) {
		const id = generateTodoId(todosDir);
		const todo: TodoRecord = {
			id, title: input.title, status: input.status?.trim().toLowerCase() ?? "open", tags: input.tags ?? [],
			body: input.body ?? "", due: input.due || undefined, created_at: new Date().toISOString(),
		};
		const result = await withTodoLock(todosDir, id, owner, async () => {
			if (existsSync(getTodoPath(todosDir, id))) return { error: "__TODO_ID_COLLISION__" } as const;
			await writeTodoFile(getTodoPath(todosDir, id), todo);
			return todo;
		});
		if (typeof result === "object" && "error" in result && result.error === "__TODO_ID_COLLISION__") continue;
		return result;
	}
	return { error: "Failed to generate unique todo id" };
}

export function getTodoStatus(todo: TodoFrontMatter): string {
	return todo.status || "open";
}

export function splitTodosByAssignment(todos: TodoFrontMatter[]): {
	assignedTodos: TodoFrontMatter[];
	openTodos: TodoFrontMatter[];
	closedTodos: TodoFrontMatter[];
} {
	const assignedTodos: TodoFrontMatter[] = [];
	const openTodos: TodoFrontMatter[] = [];
	const closedTodos: TodoFrontMatter[] = [];
	for (const todo of todos) {
		if (isTodoClosed(getTodoStatus(todo))) {
			closedTodos.push(todo);
			continue;
		}
		if (todo.assigned_to_session) {
			assignedTodos.push(todo);
		} else {
			openTodos.push(todo);
		}
	}
	return { assignedTodos, openTodos, closedTodos };
}

/**
 * Exact status/tag filtering shared by the CLI and the agent tool. Fuzzy text
 * search and limits stay with their callers: the TUI matcher lives in pi-tui,
 * which the CLI does not depend on.
 */
export interface TodoFilter {
	status?: string;
	tag?: string;
	query?: string;
	limit?: number;
}

export function selectTodos(todos: TodoFrontMatter[], filter: TodoFilter = {}): TodoFrontMatter[] {
	let filtered = todos;
	const status = filter.status?.trim().toLowerCase();
	if (status) {
		filtered = filtered.filter((todo) => {
			const value = getTodoStatus(todo).toLowerCase();
			if (status === "open") return !isTodoClosed(value);
			if (status === "closed") return isTodoClosed(value);
			return value === status;
		});
	}
	const tag = filter.tag?.trim().toLowerCase();
	if (tag) {
		filtered = filtered.filter((todo) => todo.tags.some((entry) => entry.toLowerCase() === tag));
	}
	const query = filter.query?.trim();
	if (query) filtered = searchTodos(filtered, query);
	const limit = filter.limit;
	if (limit !== undefined && limit > 0) filtered = filtered.slice(0, Math.floor(limit));
	return filtered;
}

export async function claimTodoAssignment(
	todosDir: string,
	id: string,
	owner: TodoLockOwner,
	force = false,
): Promise<TodoRecord | { error: string }> {
	const validated = validateTodoId(id);
	if ("error" in validated) {
		return { error: validated.error };
	}
	const normalizedId = validated.id;
	const filePath = getTodoPath(todosDir, normalizedId);
	if (!existsSync(filePath)) {
		return { error: `Todo ${displayTodoId(id)} not found` };
	}
	const sessionId = owner.session;
	if (!sessionId) {
		// Assigning `undefined` would silently unassign, so refuse instead.
		return { error: `Todo ${displayTodoId(id)} needs a session id to be claimed` };
	}
	const result = await withTodoLock(todosDir, normalizedId, owner, async () => {
		const existing = ensureTodoExists(filePath, normalizedId);
		if (!existing) return { error: `Todo ${displayTodoId(id)} not found` } as const;
		if (isTodoClosed(existing.status)) {
			return { error: `Todo ${displayTodoId(id)} is closed` } as const;
		}
		const assigned = existing.assigned_to_session;
		if (assigned && assigned !== sessionId && !force) {
			return {
				error: `Todo ${displayTodoId(id)} is already assigned to session ${assigned}. Use force to override.`,
			} as const;
		}
		if (assigned !== sessionId) {
			existing.assigned_to_session = sessionId;
			await writeTodoFile(filePath, existing);
			notifyBoard("claimed", existing);
		}
		return existing;
	}, force);

	if (typeof result === "object" && "error" in result) {
		return { error: result.error };
	}

	return result;
}

export async function releaseTodoAssignment(
	todosDir: string,
	id: string,
	owner: TodoLockOwner,
	force = false,
): Promise<TodoRecord | { error: string }> {
	const validated = validateTodoId(id);
	if ("error" in validated) {
		return { error: validated.error };
	}
	const normalizedId = validated.id;
	const filePath = getTodoPath(todosDir, normalizedId);
	if (!existsSync(filePath)) {
		return { error: `Todo ${displayTodoId(id)} not found` };
	}
	const sessionId = owner.session;
	const result = await withTodoLock(todosDir, normalizedId, owner, async () => {
		const existing = ensureTodoExists(filePath, normalizedId);
		if (!existing) return { error: `Todo ${displayTodoId(id)} not found` } as const;
		const assigned = existing.assigned_to_session;
		if (!assigned) {
			return existing;
		}
		if (assigned !== sessionId && !force) {
			return {
				error: `Todo ${displayTodoId(id)} is assigned to session ${assigned}. Use force to release.`,
			} as const;
		}
		existing.assigned_to_session = undefined;
		await writeTodoFile(filePath, existing);
		notifyBoard("released", existing);
		return existing;
	}, force);

	if (typeof result === "object" && "error" in result) {
		return { error: result.error };
	}

	return result;
}

export async function deleteTodo(
	todosDir: string,
	id: string,
	owner: TodoLockOwner,
	stealStale = false,
): Promise<TodoRecord | { error: string }> {
	const validated = validateTodoId(id);
	if ("error" in validated) {
		return { error: validated.error };
	}
	const normalizedId = validated.id;
	const filePath = getTodoPath(todosDir, normalizedId);
	if (!existsSync(filePath)) {
		return { error: `Todo ${displayTodoId(id)} not found` };
	}

	const result = await withTodoLock(todosDir, normalizedId, owner, async () => {
		const existing = ensureTodoExists(filePath, normalizedId);
		if (!existing) return { error: `Todo ${displayTodoId(id)} not found` } as const;
		if (existing.assigned_to_session && existing.assigned_to_session !== owner.session && !stealStale) {
			return { error: `Todo ${displayTodoId(id)} is assigned to session ${existing.assigned_to_session}. Use force to override.` } as const;
		}
		const trashDir = path.join(todosDir, ".trash");
		await fs.mkdir(trashDir, { recursive: true });
		await fs.rename(filePath, path.join(trashDir, `${normalizedId}-${Date.now()}.md`));
		return existing;
	}, stealStale);

	if (typeof result === "object" && "error" in result) {
		return { error: result.error };
	}

	return result;
}

export async function validateTodos(
	todosDir: string,
	repair: boolean,
): Promise<{ issues: Array<{ id: string; problem: string }>; repaired: number; todos: TodoFrontMatter[] }> {
	const entries = await fs.readdir(todosDir).catch(() => []);
	const issues: Array<{ id: string; problem: string }> = [];
	let repaired = 0;

	for (const entry of entries) {
		const id = todoIdFromFilename(entry);
		if (!id) continue;
		const filePath = path.join(todosDir, entry);
		const content = await fs.readFile(filePath, "utf8").catch(() => null);
		if (content === null) {
			issues.push({ id, problem: "unreadable" });
			continue;
		}
		const { frontMatter } = splitFrontMatter(content);
		let frontMatterValid = true;
		if (!frontMatter) {
			frontMatterValid = false;
		} else {
			try {
				JSON.parse(frontMatter);
			} catch {
				frontMatterValid = false;
			}
		}
		if (frontMatterValid) {
			continue;
		}
		const problem = !frontMatter
			? "missing or broken JSON front matter"
			: "invalid JSON front matter";
		issues.push({ id, problem });
		if (repair) {
			const lock = await acquireLock(todosDir, id, {}, true);
			if (typeof lock === "object") continue;
			let backupPath: string | undefined;
			try {
				const latestContent = await fs.readFile(filePath, "utf8");
				const latestParts = splitFrontMatter(latestContent);
				try {
					JSON.parse(latestParts.frontMatter);
					continue;
				} catch { /* still malformed */ }
				const backupDir = path.join(todosDir, ".trash", "backups");
				await fs.mkdir(backupDir, { recursive: true });
				const stamp = new Date().toISOString().replace(/[:.]/g, "-");
				backupPath = path.join(backupDir, `${id}-${stamp}.md`);
				await fs.rename(filePath, backupPath);
				const todo = parseTodoContent(latestContent, id);
				if (!todo.body.trim()) todo.body = latestContent;
				if (!todo.title) todo.title = "(untitled)";
				if (!todo.created_at) todo.created_at = new Date().toISOString();
				try {
					await writeTodoFile(filePath, todo);
				} catch (error) {
					await fs.rename(backupPath, filePath).catch(() => undefined);
					throw error;
				}
				repaired += 1;
			} finally {
				await lock();
			}
		}
	}

	const todos = repair ? await listTodos(todosDir) : [];
	return { issues, repaired, todos };
}

export function serializeValidateResult(outcome: {
	issues: Array<{ id: string; problem: string }>;
	repaired: number;
}): string {
	if (outcome.issues.length === 0) {
		return "All todo files are valid.";
	}
	const lines = [`${outcome.issues.length} todo file(s) with issues:`];
	for (const issue of outcome.issues) {
		lines.push(`  ${displayTodoId(issue.id)}: ${issue.problem}`);
	}
	if (outcome.repaired > 0) {
		lines.push(`${outcome.repaired} repaired (originals backed up in .trash/backups).`);
	}
	return lines.join("\n");
}

export interface TodoUpdate {
	title?: string;
	status?: string;
	tags?: string[];
	body?: string;
	due?: string;
}

/** Field updates shared by the agent tool and the CLI. */
export async function updateTodo(
	todosDir: string,
	id: string,
	patch: TodoUpdate,
	owner: TodoLockOwner = {},
	force = false,
): Promise<TodoRecord | { error: string }> {
	const validated = validateTodoId(id);
	if ("error" in validated) {
		return { error: validated.error };
	}
	const fieldError = validateTodoFields(patch);
	if (fieldError) return { error: fieldError };
	const normalizedId = validated.id;
	const displayId = displayTodoId(normalizedId);
	const filePath = getTodoPath(todosDir, normalizedId);
	if (!existsSync(filePath)) {
		return { error: `Todo ${displayId} not found` };
	}

	const result = await withTodoLock(
		todosDir,
		normalizedId,
		owner,
		async () => {
			const existing = ensureTodoExists(filePath, normalizedId);
			if (!existing) return { error: `Todo ${displayId} not found` } as const;
			const assigned = existing.assigned_to_session;
			if (assigned && assigned !== owner.session && !force) {
				return { error: `Todo ${displayId} is assigned to session ${assigned}. Use force to override.` } as const;
			}

			const wasClosed = isTodoClosed(existing.status);
			existing.id = normalizedId;
			if (patch.title !== undefined) existing.title = patch.title;
			if (patch.status !== undefined) existing.status = patch.status.trim().toLowerCase();
			if (patch.tags !== undefined) existing.tags = patch.tags;
			if (patch.body !== undefined) existing.body = patch.body;
			if (patch.due !== undefined) existing.due = patch.due || undefined;
			if (!existing.created_at) existing.created_at = new Date().toISOString();
			clearAssignmentIfClosed(existing);

			await writeTodoFile(filePath, existing);
			if (!wasClosed && isTodoClosed(existing.status)) notifyBoard("closed", existing);
			return existing;
		},
		force,
	);

	if (typeof result === "object" && "error" in result) {
		return { error: result.error };
	}

	return result;
}

/** Appends notes to a todo under the same assignment guard as `updateTodo`. */
export async function appendTodoText(
	todosDir: string,
	id: string,
	text: string,
	owner: TodoLockOwner = {},
	force = false,
): Promise<TodoRecord | { error: string }> {
	const validated = validateTodoId(id);
	if ("error" in validated) {
		return { error: validated.error };
	}
	const normalizedId = validated.id;
	const displayId = displayTodoId(normalizedId);
	const filePath = getTodoPath(todosDir, normalizedId);
	if (!existsSync(filePath)) {
		return { error: `Todo ${displayId} not found` };
	}

	const result = await withTodoLock(
		todosDir,
		normalizedId,
		owner,
		async () => {
			const existing = ensureTodoExists(filePath, normalizedId);
			if (!existing) return { error: `Todo ${displayId} not found` } as const;
			const assigned = existing.assigned_to_session;
			if (assigned && assigned !== owner.session && !force) {
				return { error: `Todo ${displayId} is assigned to session ${assigned}. Use force to override.` } as const;
			}
			if (!text.trim()) return existing;
			return appendTodoBody(filePath, existing, text);
		},
		force,
	);

	if (typeof result === "object" && "error" in result) {
		return { error: result.error };
	}

	return result;
}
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

/** All tokens must match; open work before closed, claimed before unclaimed. */
export function searchTodos(todos: TodoFrontMatter[], query: string): TodoFrontMatter[] {
	const tokens = query
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	if (tokens.length === 0) return todos;

	const matches: Array<{ todo: TodoFrontMatter; score: number }> = [];
	for (const todo of todos) {
		const text = buildTodoSearchText(todo);
		let totalScore = 0;
		let matched = true;
		for (const token of tokens) {
			const result = fuzzyMatch(token, text);
			if (!result.matches) {
				matched = false;
				break;
			}
			totalScore += result.score;
		}
		if (matched) matches.push({ todo, score: totalScore });
	}

	return matches
		.sort((a, b) => {
			const aClosed = isTodoClosed(a.todo.status);
			const bClosed = isTodoClosed(b.todo.status);
			if (aClosed !== bClosed) return aClosed ? 1 : -1;
			const aAssigned = !aClosed && Boolean(a.todo.assigned_to_session);
			const bAssigned = !bClosed && Boolean(b.todo.assigned_to_session);
			if (aAssigned !== bAssigned) return aAssigned ? -1 : 1;
			return a.score - b.score;
		})
		.map((match) => match.todo);
}
