/**
 * A file-backed project backlog: one `<id>.md` per todo under `.pi/todos` (or
 * `$PI_TODO_PATH`), shared by the `todo` tool, the `/todos` command, and the
 * `project-todo` CLI. Each file starts with a JSON front-matter object
 * ({ id, title, tags, status, created_at, assigned_to_session, updated_at, due })
 * followed by an optional markdown body. All rules live in `project-todo/store.mts`.
 *
 * Storage settings in `<todo-dir>/settings.json`: `gc` (default: off when the
 * backlog has files in the Git index) and `gcDays` (default 7). Locks go stale
 * after 30 minutes.
 */
import { DynamicBorder, copyToClipboard, getMarkdownTheme, keyHint, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import path from "node:path";
import { existsSync, readdirSync } from "node:fs";
import {
	type Component,
	Container,
	type Focusable,
	Input,
	Key,
	type Keybindings,
	Markdown,
	SelectList,
	type SelectItem,
	Spacer,
	Text,
	type TUI,
	matchesKey,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";

import {
	type TodoFrontMatter,
	type TodoLockOwner,
	type TodoRecord,
	type TodoResult,
	appendTodoText,
	claimTodoAssignment,
	collectGarbage,
	createTodo,
	deleteTodo,
	ensureTodosDir,
	formatTodoId,
	getTodo,
	getTodoGitWarning,
	getTodoPath,
	getTodosDir,
	isTodoClosed,
	listTodos,
	normalizeTodoId,
	releaseTodoAssignment,
	sanitizeMultiline,
	sanitizeText,
	searchTodos,
	selectTodos,
	serializeValidateResult,
	splitTodosByAssignment,
	todoIdFromFilename,
	updateTodo,
	validateTodoId,
	validateTodos,
} from "../project-todo/store.mts";

type KeybindingMatcher = { matches: (keyData: string, keybinding: keyof Keybindings) => boolean };

const TODO_ACTIONS = ["list", "list-all", "get", "create", "update", "append", "delete", "claim", "release", "validate"] as const;

const TodoParams = Type.Object({
	action: StringEnum(TODO_ACTIONS),
	id: Type.Optional(Type.String({ description: "Todo id (TODO-<hex> or raw hex filename)" })),
	title: Type.Optional(Type.String({ description: "Short summary shown in lists" })),
	status: Type.Optional(Type.String({ description: "Todo status" })),
	tags: Type.Optional(Type.Array(Type.String({ description: "Todo tag" }))),
	body: Type.Optional(Type.String({ description: "Long-form details (markdown). Update replaces; append adds." })),
	tag: Type.Optional(Type.String({ description: "Filter list results by exact tag" })),
	query: Type.Optional(Type.String({ description: "Filter list results by fuzzy text query (id, title, tags, status)" })),
	limit: Type.Optional(Type.Number({ description: "Cap list results to this many todos" })),
	due: Type.Optional(Type.String({ description: "Due date (ISO date or datetime)" })),
	repair: Type.Optional(Type.Boolean({ description: "validate: rewrite malformed todo files (backs up originals first)" })),
	force: Type.Optional(Type.Boolean({ description: "Override another session's assignment; also steals stale locks" })),
});

type TodoParamsType = Static<typeof TodoParams>;
type RecordAction = "get" | "create" | "update" | "append" | "delete" | "claim" | "release";

type TodoToolDetails =
	| { action: "list" | "list-all"; todos: TodoFrontMatter[]; currentSessionId?: string; warning?: string; error?: undefined }
	| { action: "validate"; todos: TodoFrontMatter[]; issues: number; repaired: number; warning?: string; error?: undefined }
	| { action: RecordAction; todo: TodoRecord; error?: undefined }
	| { action: string; error: string };

const ACTION_LABELS: Partial<Record<RecordAction, string>> = {
	create: "Created",
	update: "Updated",
	append: "Appended to",
	delete: "Deleted",
	claim: "Claimed",
	release: "Released",
};

type TodoMenuAction = "view" | "work" | "refine" | "close" | "reopen" | "release" | "copyPath" | "copyText" | "delete";

/** Identity theme, so the plain-text output shares the themed renderers. */
const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;

function lockOwner(ctx: ExtensionContext): TodoLockOwner {
	return {
		session: ctx.sessionManager.getSessionId(),
		confirm: ctx.hasUI ? (title, message) => ctx.ui.confirm(title, message) : undefined,
	};
}

function withWarning(text: string, warning: string | undefined): string {
	return warning ? `${warning}\n\n${text}` : text;
}

function todoTitle(todo: TodoFrontMatter): string {
	return sanitizeText(todo.title) || "(untitled)";
}

function workPrompt(todo: TodoFrontMatter): string {
	return `work on todo ${formatTodoId(todo.id)} "${todoTitle(todo)}"`;
}

function refinePrompt(todo: TodoFrontMatter): string {
	return (
		`let's refine task ${formatTodoId(todo.id)} "${todoTitle(todo)}": ` +
		"Ask me for the missing details needed to refine the todo together. Do not rewrite the todo yet and do not make assumptions. " +
		"Ask clear, concrete questions and wait for my answers before drafting any structured description.\n\n"
	);
}

// --- rendering -------------------------------------------------------------

function renderAssignment(theme: Theme, todo: TodoFrontMatter, currentSessionId?: string): string {
	if (!todo.assigned_to_session) return "";
	const isCurrent = todo.assigned_to_session === currentSessionId;
	return theme.fg(isCurrent ? "success" : "dim", ` (assigned: ${sanitizeText(todo.assigned_to_session)}${isCurrent ? ", current" : ""})`);
}

function renderTodoHeading(theme: Theme, todo: TodoFrontMatter, currentSessionId?: string): string {
	const tagText = todo.tags.length ? theme.fg("dim", ` [${todo.tags.map(sanitizeText).join(", ")}]`) : "";
	const dueText = todo.due ? theme.fg("warning", ` [due ${sanitizeText(todo.due).slice(0, 10)}]`) : "";
	return (
		theme.fg("accent", formatTodoId(todo.id)) +
		" " +
		theme.fg(isTodoClosed(todo.status) ? "dim" : "text", todoTitle(todo)) +
		tagText +
		dueText +
		renderAssignment(theme, todo, currentSessionId)
	);
}

function renderTodoList(theme: Theme, todos: TodoFrontMatter[], expanded: boolean, currentSessionId?: string): string {
	if (!todos.length) return theme.fg("dim", "No todos");
	const { assignedTodos, openTodos, closedTodos } = splitTodosByAssignment(todos);
	const sections: Array<[string, TodoFrontMatter[]]> = [
		["Assigned todos", assignedTodos],
		["Open todos", openTodos],
		["Closed todos", closedTodos],
	];
	return sections
		.map(([label, section]) => {
			const lines = [theme.fg("muted", `${label} (${section.length})`)];
			if (!section.length) lines.push(theme.fg("dim", "  none"));
			const shown = expanded ? section : section.slice(0, 3);
			for (const todo of shown) lines.push(`  ${renderTodoHeading(theme, todo, currentSessionId)}`);
			if (shown.length < section.length) lines.push(theme.fg("dim", `  ... ${section.length - shown.length} more`));
			return lines.join("\n");
		})
		.join("\n\n");
}

function renderTodoDetail(theme: Theme, todo: TodoRecord, expanded: boolean): string {
	const summary = renderTodoHeading(theme, todo);
	if (!expanded) return summary;
	const body = sanitizeMultiline(todo.body ?? "").trim() || "No details yet.";
	// Every field here comes from the file, which a hand edit can put anything in.
	return [
		summary,
		theme.fg("muted", `Status: ${sanitizeText(todo.status)}`),
		theme.fg("muted", `Tags: ${todo.tags.length ? todo.tags.map(sanitizeText).join(", ") : "none"}`),
		theme.fg("muted", `Created: ${sanitizeText(todo.created_at || "unknown")}`),
		"",
		theme.fg("muted", "Body:"),
		...body.split("\n").map((line) => theme.fg("text", `  ${line}`)),
	].join("\n");
}

function expandHint(theme: Theme, text: string): string {
	return `${text}\n${theme.fg("dim", `(${keyHint("app.tools.expand", "to expand")})`)}`;
}

function agentJson(todo: TodoFrontMatter): TodoFrontMatter {
	return { ...todo, id: formatTodoId(todo.id) };
}

function serializeTodoList(todos: TodoFrontMatter[]): string {
	const { assignedTodos, openTodos, closedTodos } = splitTodosByAssignment(todos);
	return JSON.stringify(
		{ assigned: assignedTodos.map(agentJson), open: openTodos.map(agentJson), closed: closedTodos.map(agentJson) },
		null,
		2,
	);
}

// --- tool ------------------------------------------------------------------

function runRecordAction(todosDir: string, params: TodoParamsType & { action: RecordAction }, owner: TodoLockOwner): Promise<TodoResult> | TodoResult {
	const force = Boolean(params.force);
	if (params.action === "create") {
		if (!params.title) return { error: "title required" };
		return createTodo(todosDir, { ...params, title: params.title }, owner);
	}
	if (!params.id) return { error: "id required" };
	switch (params.action) {
		case "get": {
			const validated = validateTodoId(params.id);
			if ("error" in validated) return validated;
			return getTodo(todosDir, validated.id) ?? { error: `Todo ${formatTodoId(validated.id)} not found` };
		}
		case "update": {
			const { title, status, tags, body, due } = params;
			return updateTodo(todosDir, params.id, { title, status, tags, body, due }, owner, force);
		}
		case "append":
			return appendTodoText(todosDir, params.id, params.body ?? "", owner, force);
		case "claim":
			return claimTodoAssignment(todosDir, params.id, owner, force);
		case "release":
			return releaseTodoAssignment(todosDir, params.id, owner, force);
		case "delete":
			return deleteTodo(todosDir, params.id, owner, force);
		default:
			return { error: `unknown action ${params.action}` };
	}
}

// --- interactive components ---------------------------------------------------

class TodoSelectorComponent extends Container implements Focusable {
	private searchInput = new Input();
	private listContainer = new Container();
	private headerText = new Text("", 1, 0);
	private hintText = new Text("", 1, 0);
	private filteredTodos: TodoFrontMatter[] = [];
	private selectedIndex = 0;
	private _focused = false;

	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}

	constructor(
		private tui: TUI,
		private theme: Theme,
		private keybindings: KeybindingMatcher,
		private allTodos: TodoFrontMatter[],
		private currentSessionId: string | undefined,
		initialSearch: string,
		private onSelect: (todo: TodoFrontMatter) => void,
		private onQuickAction: (todo: TodoFrontMatter, action: "work" | "refine") => void,
		private onCancel: () => void,
	) {
		super();
		const border = () => new DynamicBorder((s: string) => theme.fg("accent", s));
		this.searchInput.setValue(initialSearch);
		this.searchInput.onSubmit = () => this.withSelected(onSelect);
		for (const child of [
			border(), new Spacer(1), this.headerText, new Spacer(1), this.searchInput, new Spacer(1),
			this.listContainer, new Spacer(1), this.hintText, new Spacer(1), border(),
		]) this.addChild(child);
		this.applyFilter();
	}

	setTodos(todos: TodoFrontMatter[]): void {
		this.allTodos = todos;
		this.applyFilter();
		this.tui.requestRender();
	}

	private withSelected(fn: (todo: TodoFrontMatter) => void): void {
		const selected = this.filteredTodos[this.selectedIndex];
		if (selected) fn(selected);
	}

	private applyFilter(): void {
		this.filteredTodos = searchTodos(this.allTodos, this.searchInput.getValue());
		this.selectedIndex = 0;
		this.updateList();
	}

	/** Rebuilds every themed line from current state. */
	private updateList(): void {
		const { theme } = this;
		const openCount = this.allTodos.filter((todo) => !isTodoClosed(todo.status)).length;
		const title = `Todos (${openCount} open, ${this.allTodos.length - openCount} closed)`;
		this.headerText.setText(theme.fg("accent", theme.bold(title)));
		const hint = "Type to search • ↑↓ select • Enter actions • Ctrl+Shift+W work • Ctrl+Shift+R refine • Esc close";
		this.hintText.setText(theme.fg("dim", hint));
		this.listContainer.clear();
		const todos = this.filteredTodos;
		if (todos.length === 0) {
			this.listContainer.addChild(new Text(theme.fg("muted", "  No matching todos"), 0, 0));
			return;
		}
		const maxVisible = 10;
		const start = Math.max(0, Math.min(this.selectedIndex - Math.floor(maxVisible / 2), todos.length - maxVisible));
		const end = Math.min(start + maxVisible, todos.length);
		for (let i = start; i < end; i += 1) {
			const todo = todos[i];
			const selected = i === this.selectedIndex;
			const closed = isTodoClosed(todo.status);
			const line =
				(selected ? theme.fg("accent", "→ ") : "  ") +
				renderTodoHeading(theme, todo, this.currentSessionId) +
				" " +
				theme.fg(closed ? "dim" : "success", `(${sanitizeText(todo.status)})`);
			this.listContainer.addChild(new Text(line, 0, 0));
		}
		if (start > 0 || end < todos.length) {
			this.listContainer.addChild(new Text(theme.fg("dim", `  (${this.selectedIndex + 1}/${todos.length})`), 0, 0));
		}
	}

	handleInput(keyData: string): void {
		const kb = this.keybindings;
		const count = this.filteredTodos.length;
		if (kb.matches(keyData, "tui.select.up") || kb.matches(keyData, "tui.select.down")) {
			if (count === 0) return;
			const delta = kb.matches(keyData, "tui.select.up") ? -1 : 1;
			this.selectedIndex = (this.selectedIndex + delta + count) % count;
			this.updateList();
		} else if (kb.matches(keyData, "tui.select.confirm")) {
			this.withSelected(this.onSelect);
		} else if (kb.matches(keyData, "tui.select.cancel")) {
			this.onCancel();
		} else if (matchesKey(keyData, Key.ctrlShift("r"))) {
			this.withSelected((todo) => this.onQuickAction(todo, "refine"));
		} else if (matchesKey(keyData, Key.ctrlShift("w"))) {
			this.withSelected((todo) => this.onQuickAction(todo, "work"));
		} else {
			this.searchInput.handleInput(keyData);
			this.applyFilter();
		}
	}

	override invalidate(): void {
		super.invalidate();
		this.updateList();
	}
}

/** A bordered title over a select list; used for the action menu and confirmations. */
class MenuComponent extends Container {
	private selectList: SelectList;

	constructor(theme: Theme, title: string, options: SelectItem[], onSelect: (value: string) => void, onCancel: () => void) {
		super();
		this.selectList = new SelectList(options, options.length, {
			selectedPrefix: (text) => theme.fg("accent", text),
			selectedText: (text) => theme.fg("accent", text),
			description: (text) => theme.fg("muted", text),
			scrollInfo: (text) => theme.fg("dim", text),
			noMatch: (text) => theme.fg("warning", text),
		});
		this.selectList.onSelect = (item) => onSelect(item.value);
		this.selectList.onCancel = onCancel;
		this.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
		this.addChild(new Text(theme.fg("accent", theme.bold(title))));
		this.addChild(this.selectList);
		this.addChild(new Text(theme.fg("dim", "Enter to confirm • Esc back")));
		this.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
	}

	handleInput(keyData: string): void {
		this.selectList.handleInput(keyData);
	}
}

function todoMenuOptions(todo: TodoRecord): SelectItem[] {
	const option = (value: TodoMenuAction, description: string, label: string = value): SelectItem => ({ value, label, description });
	return [
		option("view", "View todo"),
		option("work", "Work on todo"),
		option("refine", "Refine task"),
		isTodoClosed(todo.status) ? option("reopen", "Reopen todo") : option("close", "Close todo"),
		...(todo.assigned_to_session ? [option("release", "Release assignment")] : []),
		option("copyPath", "Copy absolute path to clipboard", "copy path"),
		option("copyText", "Copy title and body to clipboard", "copy text"),
		option("delete", "Move todo to .trash"),
	];
}

class TodoDetailOverlayComponent implements Component {
	private markdown: Markdown;
	private scrollOffset = 0;
	private viewHeight = 0;
	private totalLines = 0;

	constructor(
		private tui: TUI,
		private theme: Theme,
		private keybindings: KeybindingMatcher,
		private todo: TodoRecord,
		private onAction: (action: "back" | "work") => void,
	) {
		this.markdown = this.buildMarkdown();
	}

	private buildMarkdown(): Markdown {
		// A body is file content and can carry terminal escapes; Markdown would pass
		// them straight to the terminal, so strip them without flattening the lines.
		const body = sanitizeMultiline(this.todo.body ?? "").trim();
		return new Markdown(body || "_No details yet._", 1, 0, getMarkdownTheme());
	}

	handleInput(keyData: string): void {
		const kb = this.keybindings;
		if (kb.matches(keyData, "tui.select.cancel")) this.onAction("back");
		else if (kb.matches(keyData, "tui.select.confirm")) this.onAction("work");
		else if (kb.matches(keyData, "tui.select.up")) this.scrollBy(-1);
		else if (kb.matches(keyData, "tui.select.down")) this.scrollBy(1);
		else if (kb.matches(keyData, "tui.select.pageUp") || matchesKey(keyData, Key.left)) this.scrollBy(-(this.viewHeight || 1));
		else if (kb.matches(keyData, "tui.select.pageDown") || matchesKey(keyData, Key.right)) this.scrollBy(this.viewHeight || 1);
	}

	render(width: number): string[] {
		const { theme } = this;
		const innerWidth = Math.max(10, width - 2);
		const maxHeight = Math.max(10, Math.floor((this.tui.terminal.rows || 24) * 0.8));
		// Title, meta, and a gap above; a gap and the action line below; two borders.
		this.viewHeight = Math.max(1, maxHeight - 3 - 2 - 2);
		const markdownLines = this.markdown.render(innerWidth);
		this.totalLines = markdownLines.length;
		this.scrollBy(0);

		const visible = markdownLines.slice(this.scrollOffset, this.scrollOffset + this.viewHeight);
		const padding = Array.from({ length: this.viewHeight - visible.length }, () => "");
		const lines = [this.titleLine(innerWidth), this.metaLine(), "", ...visible, ...padding, "", this.actionLine()];

		const border = (text: string) => theme.fg("borderMuted", text);
		const framed = lines.map((line) => {
			const truncated = truncateToWidth(line, innerWidth);
			return border("│") + truncated + " ".repeat(Math.max(0, innerWidth - visibleWidth(truncated))) + border("│");
		});
		return [border(`┌${"─".repeat(innerWidth)}┐`), ...framed, border(`└${"─".repeat(innerWidth)}┘`)].map((line) =>
			truncateToWidth(line, width),
		);
	}

	invalidate(): void {
		this.markdown = this.buildMarkdown();
	}

	private titleLine(width: number): string {
		// A title can carry terminal control characters straight into the frame.
		const title = sanitizeText(this.todo.title);
		const titleText = title ? ` ${title} ` : ` Todo ${formatTodoId(this.todo.id)} `;
		const titleWidth = visibleWidth(titleText);
		if (titleWidth >= width) return this.theme.fg("accent", titleText.trim());
		const left = Math.floor((width - titleWidth) / 2);
		return (
			this.theme.fg("borderMuted", "─".repeat(left)) +
			this.theme.fg("accent", titleText) +
			this.theme.fg("borderMuted", "─".repeat(width - titleWidth - left))
		);
	}

	private metaLine(): string {
		const { theme, todo } = this;
		const separator = theme.fg("muted", " • ");
		const parts = [
			theme.fg("accent", formatTodoId(todo.id)),
			theme.fg(isTodoClosed(todo.status) ? "dim" : "success", sanitizeText(todo.status)),
			theme.fg("muted", todo.tags.length ? todo.tags.map(sanitizeText).join(", ") : "no tags"),
		];
		// The detail view is where the due date and the claim matter most, so it
		// carries what the heading shows rather than a third, shorter summary.
		if (todo.due) parts.push(theme.fg("warning", `due ${sanitizeText(todo.due).slice(0, 10)}`));
		if (todo.assigned_to_session) parts.push(theme.fg("dim", `assigned: ${sanitizeText(todo.assigned_to_session)}`));
		return parts.join(separator);
	}

	private actionLine(): string {
		const { theme } = this;
		let line = [
			theme.fg("accent", "enter") + theme.fg("muted", " work on todo"),
			theme.fg("dim", "esc back"),
			theme.fg("dim", "↑/↓: move. ←/→: page."),
		].join(theme.fg("muted", " • "));
		if (this.totalLines > this.viewHeight) {
			const end = Math.min(this.totalLines, this.scrollOffset + this.viewHeight);
			line += theme.fg("dim", ` ${this.scrollOffset + 1}-${end}/${this.totalLines}`);
		}
		return line;
	}

	private scrollBy(delta: number): void {
		const maxScroll = Math.max(0, this.totalLines - this.viewHeight);
		this.scrollOffset = Math.max(0, Math.min(this.scrollOffset + delta, maxScroll));
	}
}

// --- extension -----------------------------------------------------------------

export default function todosExtension(pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => {
		const todosDir = getTodosDir(ctx.cwd);
		if (!existsSync(todosDir)) return;
		await ensureTodosDir(todosDir);
		const failures = await collectGarbage(todosDir, lockOwner(ctx));
		if (failures > 0 && ctx.hasUI) {
			ctx.ui.notify(`Todo cleanup could not move ${failures} closed item(s) to .trash.`, "warning");
		}
	});

	// Tell the agent about the backlog only when it has todos, so it checks
	// tracked work instead of re-planning blindly.
	pi.on("before_agent_start", (event, ctx) => {
		const todosDir = getTodosDir(ctx.cwd);
		let hasTodos = false;
		try {
			hasTodos = readdirSync(todosDir).some((entry) => todoIdFromFilename(entry) !== null);
		} catch {
			return;
		}
		if (!hasTodos) return;
		const guideline =
			`The todo tool is available for this project backlog. This project has file-backed todos in ${todosDir} (todo tool). ` +
			"Before planning new work, check whether the work is already tracked (todo action=list). If it is, claim the todo " +
			"before working on it and close it when complete.";
		const guidelines = event.systemPromptOptions.promptGuidelines;
		if (!guidelines.includes(guideline)) guidelines.push(guideline);
	});

	pi.registerTool({
		name: "todo",
		label: "Todo",
		description:
			"Manage file-based todos stored as markdown files under <project>/.pi/todos (override with PI_TODO_PATH). " +
			"Actions: list, list-all, get, create, update, append, delete, claim, release, validate. " +
			"list/list-all accept optional filters: status (open, closed, or exact), tag, query (fuzzy text), limit. " +
			"Title is the short summary; body is long-form markdown notes (update replaces, append adds). " +
			"Todo ids are shown as TODO-<hex>; id parameters accept TODO-<hex> or the raw hex filename. " +
			"Claim tasks before working on them to avoid conflicts, and close them when complete.",
		parameters: TodoParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const todosDir = getTodosDir(ctx.cwd);
			const action = params.action as (typeof TODO_ACTIONS)[number];
			const reply = (text: string, details: TodoToolDetails) => ({ content: [{ type: "text" as const, text }], details });

			if (action === "list" || action === "list-all") {
				// `list` hides closed work unless a status asks for it.
				const status = params.status?.trim() || (action === "list" ? "open" : undefined);
				const todos = selectTodos(await listTodos(todosDir), { ...params, status });
				const warning = await getTodoGitWarning(todosDir);
				const currentSessionId = ctx.sessionManager.getSessionId();
				return reply(withWarning(serializeTodoList(todos), warning), { action, todos, currentSessionId, warning });
			}

			if (action === "validate") {
				const outcome = await validateTodos(todosDir, Boolean(params.repair));
				const warning = await getTodoGitWarning(todosDir);
				return reply(withWarning(serializeValidateResult(outcome), warning), {
					action,
					todos: outcome.todos,
					issues: outcome.issues.length,
					repaired: outcome.repaired,
					warning,
				});
			}

			const result = await runRecordAction(todosDir, { ...params, action }, lockOwner(ctx));
			if ("error" in result) return reply(result.error, { action, error: result.error });
			return reply(JSON.stringify({ ...result, id: formatTodoId(result.id) }, null, 2), { action, todo: result });
		},

		renderCall(args, theme) {
			// These arguments come from the model, not from this code, so they can
			// carry terminal escapes as readily as a file can.
			let text = theme.fg("toolTitle", theme.bold("todo ")) + theme.fg("muted", sanitizeText(String(args.action ?? "")));
			if (typeof args.id === "string" && args.id) text += " " + theme.fg("accent", formatTodoId(normalizeTodoId(sanitizeText(args.id))));
			if (typeof args.title === "string" && args.title) text += " " + theme.fg("dim", `"${sanitizeText(args.title)}"`);
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded, isPartial }, theme) {
			if (isPartial) return new Text(theme.fg("warning", "Processing..."), 0, 0);
			const details = result.details as TodoToolDetails | undefined;
			if (details?.error) return new Text(theme.fg("error", `Error: ${sanitizeMultiline(details.error)}`), 0, 0);

			if (details && "todos" in details && details.action !== "validate") {
				let text = renderTodoList(theme, details.todos, expanded, details.currentSessionId);
				if (!expanded && splitTodosByAssignment(details.todos).closedTodos.length) text = expandHint(theme, text);
				return new Text(withWarning(text, details.warning && theme.fg("warning", details.warning)), 0, 0);
			}

			if (!details || !("todo" in details)) {
				const content = result.content[0];
				return new Text(content?.type === "text" ? sanitizeMultiline(content.text) : "", 0, 0);
			}

			let text = renderTodoDetail(theme, details.todo, expanded);
			const label = ACTION_LABELS[details.action];
			if (label) text = theme.fg("success", "✓ ") + theme.fg("muted", `${label} `) + text;
			return new Text(expanded ? text : expandHint(theme, text), 0, 0);
		},
	});

	pi.registerCommand("todos", {
		description: "List todos from .pi/todos",
		handler: async (args, ctx) => {
			const todosDir = getTodosDir(ctx.cwd);
			const todos = await listTodos(todosDir);
			const currentSessionId = ctx.sessionManager.getSessionId();
			const warning = await getTodoGitWarning(todosDir);
			if (ctx.mode !== "tui") {
				console.log(withWarning(renderTodoList(plainTheme, todos, true), warning));
				return;
			}
			if (warning) ctx.ui.notify(warning, "warning");

			let nextPrompt: string | null = null;
			await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
				let active: (Component & Partial<Focusable>) | null = null;
				let focused = false;
				const show = (component: Component & Partial<Focusable>) => {
					if (active) active.focused = false;
					active = component;
					active.focused = focused;
					tui.requestRender();
				};

				const finish = (todo: TodoFrontMatter, action: "work" | "refine") => {
					nextPrompt = action === "refine" ? refinePrompt(todo) : workPrompt(todo);
					done();
				};

				const copy = (text: string, message: string) => {
					try {
						copyToClipboard(text);
						ctx.ui.notify(message, "info");
					} catch (error) {
						ctx.ui.notify(sanitizeMultiline(error instanceof Error ? error.message : String(error)), "error");
					}
					show(selector);
				};

				const apply = async (operation: Promise<TodoResult>, message: string) => {
					const result = await operation;
					if ("error" in result) ctx.ui.notify(result.error, "error");
					else {
						selector.setTodos(await listTodos(todosDir));
						ctx.ui.notify(message, "info");
					}
					show(selector);
				};

				const onMenuAction = async (record: TodoRecord, action: TodoMenuAction, menu: MenuComponent) => {
					const id = formatTodoId(record.id);
					const owner = lockOwner(ctx);
					switch (action) {
						case "work":
						case "refine":
							return finish(record, action);
						case "view": {
							const choice = await ctx.ui.custom<"back" | "work">(
								(overlayTui, overlayTheme, overlayKeybindings, overlayDone) =>
									new TodoDetailOverlayComponent(overlayTui, overlayTheme, overlayKeybindings, record, overlayDone),
								{ overlay: true, overlayOptions: { width: "80%", maxHeight: "80%", anchor: "center" } },
							);
							return choice === "work" ? finish(record, "work") : show(menu);
						}
						case "copyPath": {
							const absolute = path.resolve(getTodoPath(todosDir, record.id));
							return copy(absolute, `Copied ${absolute} to clipboard`);
						}
						case "copyText": {
							const body = record.body?.trim();
							return copy(body ? `# ${todoTitle(record)}\n\n${body}` : `# ${todoTitle(record)}`, "Copied todo text to clipboard");
						}
						case "release":
							return apply(releaseTodoAssignment(todosDir, record.id, owner, true), `Released todo ${id}`);
						case "close":
						case "reopen": {
							const status = action === "close" ? "closed" : "open";
							return apply(updateTodo(todosDir, record.id, { status }, owner, true), `${action === "close" ? "Closed" : "Reopened"} todo ${id}`);
						}
						case "delete": {
							const options = [{ value: "yes", label: "Yes" }, { value: "no", label: "No" }];
							return show(new MenuComponent(theme, `Move todo ${id} to .trash?`, options, (value) => {
								if (value === "yes") void apply(deleteTodo(todosDir, record.id, owner, true), `Deleted todo ${id}`);
								else show(menu);
							}, () => show(menu)));
						}
					}
				};

				const showMenu = (todo: TodoFrontMatter) => {
					const record = getTodo(todosDir, todo.id);
					if (!record) {
						ctx.ui.notify(`Todo ${formatTodoId(todo.id)} not found`, "error");
						return;
					}
					const title = `Actions for ${formatTodoId(record.id)} "${todoTitle(record)}"`;
					const menu: MenuComponent = new MenuComponent(
						theme,
						title,
						todoMenuOptions(record),
						(value) => void onMenuAction(record, value as TodoMenuAction, menu),
						() => show(selector),
					);
					show(menu);
				};

				const selector = new TodoSelectorComponent(
					tui, theme, keybindings, todos, currentSessionId, (args ?? "").trim(), showMenu, finish, () => done(),
				);
				show(selector);

				return {
					get focused() {
						return focused;
					},
					set focused(value: boolean) {
						focused = value;
						if (active) active.focused = value;
					},
					render: (width: number) => active?.render(width) ?? [],
					invalidate: () => active?.invalidate(),
					handleInput: (data: string) => active?.handleInput?.(data),
				};
			});

			if (nextPrompt) ctx.ui.setEditorText(nextPrompt);
		},
	});
}
