#!/usr/bin/env node
import { hostname } from "node:os";
import {
	appendTodoText,
	claimTodoAssignment,
	createTodo,
	deleteTodo,
	formatTodoId,
	getTodo,
	getTodoGitWarning,
	getTodosDir,
	listTodos,
	sanitizeText,
	releaseTodoAssignment,
	selectTodos,
	serializeValidateResult,
	updateTodo,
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

Uses $PI_TODO_PATH or .pi/todos relative to the current directory.
Claims are attributed to $PI_TODO_SESSION, else cli:<user>@<host>.`;

const VALUE_FLAGS = new Set(["status", "tag", "query", "due", "title", "body", "limit"]);
const BOOL_FLAGS = new Set(["all", "json", "force", "repair"]);

/**
 * Flags each command reads. The parser knows every flag the tool has, so without
 * this an `add --body` parses cleanly and then drops its value, which reads as
 * success. Keep in step with the usage text above.
 */
const COMMAND_FLAGS: Record<string, string[]> = {
	list: ["all", "json", "status", "tag", "query", "limit"],
	show: [],
	add: ["tag", "due", "status"],
	update: ["title", "status", "body", "due", "tag", "force"],
	append: ["force"],
	claim: ["force"],
	release: ["force"],
	done: ["force"],
	delete: ["force"],
	validate: ["repair"],
};

interface Parsed {
	args: string[];
	has: (name: string) => boolean;
	names: () => string[];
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
		// Everything after `--` is a positional, so a title can start with `--`.
		if (token === "--") {
			args.push(...argv.slice(index + 1));
			break;
		}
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
		if (value.startsWith("--")) throw new Error(`--${body} needs a value before --${value.slice(2)} (use --${body}=<value> for values starting with --)`);
		add(body, value);
		index += 1;
	}
	return {
		args,
		has: (name) => flags.has(name),
		names: () => [...flags.keys()],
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

function parseLimit(raw: string | undefined): number | undefined {
	if (raw === undefined) return undefined;
	if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new Error(`--limit must be a positive integer, got ${raw}`);
	return Number(raw);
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

async function main([command, ...rest]: string[]) {
	if (!command || command === "--help" || command === "-h") {
		console.log(usage);
		return;
	}
	const parsed = parse(rest);
	const { args } = parsed;
	const allowed = COMMAND_FLAGS[command];
	if (!allowed) throw new Error(usage);
	const rejected = parsed.names().filter((name) => !allowed.includes(name));
	if (rejected.length > 0) {
		const list = rejected.map((name) => `--${name}`).join(", ");
		throw new Error(`${command} does not take ${list}\n\n${usage}`);
	}
	const dir = getTodosDir(process.cwd());

	switch (command) {
		case "list": {
			const todos = selectTodos(await listTodos(dir), {
				status: parsed.value("status")?.trim() || (parsed.has("all") ? undefined : "open"),
				tag: parsed.value("tag"),
				query: parsed.value("query"),
				limit: parseLimit(parsed.value("limit")),
			});
			const warning = await getTodoGitWarning(dir);
			if (warning) console.error(warning);
			if (parsed.has("json")) console.log(JSON.stringify(todos, null, 2));
			else if (!todos.length) console.log("No todos.");
			else for (const todo of todos) console.log(`${formatTodoId(todo.id)}  ${sanitizeText(todo.status)}  ${sanitizeText(todo.title)}${todo.assigned_to_session ? "  (claimed)" : ""}`);
			return;
		}
		case "show": {
			const id = checkedId(args[0]);
			const todo = getTodo(dir, id);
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
			unwrap(await updateTodo(dir, id, { status: "closed" }, owner(), parsed.has("force")));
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
			if (outcome.issues.length > outcome.repaired) process.exitCode = 1;
			return;
		}
		default:
			throw new Error(usage);
	}
}

main(process.argv.slice(2)).catch((error) => {
	// Messages can quote a session name from a file or a lock, and filesystem
	// errors quote paths; none of that should reach the terminal as escapes.
	console.error(`project-todo: ${sanitizeText(error.message)}`);
	process.exitCode = 1;
});
