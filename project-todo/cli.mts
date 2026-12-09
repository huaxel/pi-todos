#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import path from "node:path";
import {
	appendTodoText,
	claimTodoAssignment,
	createTodo,
	deleteTodo,
	ensureTodoExists,
	formatTodoId,
	getTodoGitWarning,
	getTodoPath,
	getTodosDir,
	isTodoClosed,
	listTodos,
	releaseTodoAssignment,
	selectTodos,
	serializeValidateResult,
	updateTodo,
	updateTodoStatus,
	validateTodoId,
	validateTodos,
	type TodoLockOwner,
} from "./store.mts";

const usage = `Usage: project-todo <command> [args] [flags]

  list [--all] [--json] [--status S] [--tag T] [--query Q] [--limit N]
  show TODO-ID           Print the todo record as JSON
  add "Title" ["Notes"] [--tag T] [--due D] [--status S]
  update TODO-ID [--title T] [--status S] [--body B] [--due D] [--tag T] [--force]
  append TODO-ID "text" [--force]
  claim TODO-ID [--force]
  release TODO-ID [--force]
  done TODO-ID [--force]  Close a task
  delete TODO-ID [--force]
  validate [--repair]
  view                   Show a live, read-only RexPad checklist (q closes it)

Uses $PI_TODO_PATH or .pi/todos relative to the current directory.
Claims are attributed to $PI_TODO_SESSION, else cli:<user>@<host>.`;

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
			const name = body.slice(0, equals);
			const value = body.slice(equals + 1);
			if (BOOL_FLAGS.has(name)) throw new Error(`--${name} does not take a value\n\n${usage}`);
			if (!VALUE_FLAGS.has(name)) throw new Error(`unknown flag --${name}\n\n${usage}`);
			add(name, value);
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

/** A stable identity, so `claim` here is releaseable by the next invocation. */
function owner(): TodoLockOwner {
	const explicit = process.env.PI_TODO_SESSION?.trim();
	if (explicit) return { session: explicit };
	const user = process.env.USER?.trim() || process.env.USERNAME?.trim() || "user";
	return { session: `cli:${user}@${hostname()}` };
}

function plain(text: string): string {
	return text.replace(/[\p{Cc}\p{Cf}]/gu, " ");
}

function checkedId(arg: string | undefined) {
	if (!arg) throw new Error("TODO-ID required");
	const result = validateTodoId(arg);
	if ("error" in result) throw new Error(result.error);
	return result.id;
}

function unwrap<T>(result: T | { error: string }): T {
	if (typeof result === "object" && result !== null && "error" in result) {
		throw new Error(result.error);
	}
	return result;
}

async function view(dir: string) {
	// Report the harder blocker first: without rexpad a terminal would not help.
	const rexpad = path.join(homedir(), ".local", "bin", "rexpad");
	if (!existsSync(rexpad)) {
		throw new Error(`view needs rexpad at ${rexpad} (install Rex); use \`project-todo list\` instead`);
	}
	if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("view needs a terminal");
	const scratch = await mkdtemp(path.join(tmpdir(), "project-todo-"));
	const env = {
		HOME: homedir(), XDG_STATE_HOME: scratch,
		TERM: process.env.TERM, COLORTERM: process.env.COLORTERM,
	};
	let last = "";
	async function refresh() {
		const open = (await listTodos(dir)).filter(todo => !isTodoClosed(todo.status));
		const items = open.map(todo => ({
			text: `${formatTodoId(todo.id)}  ${plain(todo.title || "(untitled)")}${todo.assigned_to_session ? "  (claimed)" : ""}`,
			status: "pending",
		}));
		const snapshot = JSON.stringify({ groups: [{ title: open.length ? "Open todos" : "No open todos", items }] });
		if (snapshot === last) return;
		const result = spawnSync(rexpad, ["--list", "project", "set", "--json"], {
			env, input: snapshot, stdio: ["pipe", "ignore", "pipe"], timeout: 4000,
		});
		if (result.error) throw result.error;
		if (result.status !== 0) throw new Error(result.stderr.toString().trim() || "RexPad could not load the checklist");
		last = snapshot;
	}
	try {
		await refresh();
		const child = spawn(rexpad, ["--list", "project", "view"], { env, stdio: "inherit" });
		let timer: ReturnType<typeof setTimeout> | undefined;
		let stopped = false;
		let pending: Promise<void> | undefined;
		const stop = () => { stopped = true; child.kill(); };
		const tick = () => {
			if (stopped) return;
			timer = setTimeout(() => {
				pending = refresh().then(tick, (error) => {
					console.error(`project-todo: ${error.message}`);
					process.exitCode = 1;
					stop();
				});
			}, 1000);
		};
		for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) process.on(signal, stop);
		try {
			tick();
			const [code] = await once(child, "exit");
			if (code) process.exitCode = code;
		} finally {
			stopped = true;
			clearTimeout(timer);
			for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) process.off(signal, stop);
			await pending;
		}
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

async function main([command, ...rest]: string[]) {
	if (!command || command === "--help" || command === "-h") {
		console.log(usage);
		return;
	}
	const parsed = parse(rest);
	const { args } = parsed;
	const dir = getTodosDir(process.cwd());

	switch (command) {
		case "list": {
			const status = parsed.value("status");
			const tag = parsed.value("tag");
			const query = parsed.value("query");
			let todos = selectTodos(await listTodos(dir), { status, tag, query });
			if (!status && !parsed.has("all")) todos = todos.filter(todo => !isTodoClosed(todo.status));
			const limit = Number(parsed.value("limit") ?? Number.NaN);
			if (Number.isFinite(limit) && limit > 0) todos = todos.slice(0, Math.floor(limit));
			const warning = await getTodoGitWarning(dir);
			if (warning) console.error(warning);
			if (parsed.has("json")) console.log(JSON.stringify(todos, null, 2));
			else if (!todos.length) console.log("No todos.");
			else for (const todo of todos) console.log(`${formatTodoId(todo.id)}  ${plain(todo.status)}  ${plain(todo.title)}${todo.assigned_to_session ? "  (claimed)" : ""}`);
			return;
		}
		case "show": {
			const id = checkedId(args[0]);
			const todo = ensureTodoExists(getTodoPath(dir, id), id);
			if (!todo) throw new Error(`Todo ${formatTodoId(id)} not found`);
			console.log(JSON.stringify(todo, null, 2));
			return;
		}
		case "add": {
			const title = args[0]?.trim();
			if (!title) throw new Error('add needs a title: project-todo add "Title" ["Notes"]');
			const created = unwrap(await createTodo(dir, {
				title,
				body: args[1],
				tags: parsed.values("tag"),
				due: parsed.value("due"),
				status: parsed.value("status"),
			}, owner()));
			console.log(formatTodoId(created.id));
			return;
		}
		case "update": {
			const id = checkedId(args[0]);
			const patch = {
				title: parsed.value("title"),
				status: parsed.value("status"),
				body: parsed.value("body"),
				due: parsed.value("due"),
				tags: parsed.has("tag") ? parsed.values("tag") : undefined,
			};
			if (Object.values(patch).every(value => value === undefined)) {
				throw new Error("update needs at least one of --title, --status, --body, --due, --tag");
			}
			const updated = unwrap(await updateTodo(dir, id, patch, owner(), parsed.has("force")));
			console.log(`${formatTodoId(updated.id)} updated`);
			return;
		}
		case "append": {
			const id = checkedId(args[0]);
			const text = args[1];
			if (!text?.trim()) throw new Error('append needs text: project-todo append TODO-ID "text"');
			unwrap(await appendTodoText(dir, id, text, owner(), parsed.has("force")));
			console.log(`${formatTodoId(id)} appended`);
			return;
		}
		case "claim": {
			const id = checkedId(args[0]);
			const claimed = unwrap(await claimTodoAssignment(dir, id, owner(), parsed.has("force")));
			console.log(`${formatTodoId(claimed.id)} claimed by ${claimed.assigned_to_session}`);
			return;
		}
		case "release": {
			const id = checkedId(args[0]);
			unwrap(await releaseTodoAssignment(dir, id, owner(), parsed.has("force")));
			console.log(`${formatTodoId(id)} released`);
			return;
		}
		case "done": {
			const id = checkedId(args[0]);
			unwrap(await updateTodoStatus(dir, id, "closed", owner(), parsed.has("force")));
			console.log(`${formatTodoId(id)} closed`);
			return;
		}
		case "delete": {
			const id = checkedId(args[0]);
			unwrap(await deleteTodo(dir, id, owner(), parsed.has("force")));
			console.log(`${formatTodoId(id)} moved to .trash`);
			return;
		}
		case "validate": {
			const outcome = await validateTodos(dir, parsed.has("repair"));
			const warning = await getTodoGitWarning(dir);
			if (warning) console.error(warning);
			console.log(serializeValidateResult(outcome));
			// Repairs resolve what they report, so only an unrepaired issue fails the
			// command; a script can then gate on the exit code.
			if (outcome.issues.length > 0 && !parsed.has("repair")) process.exitCode = 1;
			return;
		}
		case "view": {
			if (args.length) throw new Error(usage);
			await view(dir);
			return;
		}
		default:
			throw new Error(usage);
	}
}

main(process.argv.slice(2)).catch((error) => {
	console.error(`project-todo: ${error.message}`);
	process.exitCode = 1;
});
