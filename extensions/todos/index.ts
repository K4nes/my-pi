import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	readSessionState,
	saveTodos,
	type TodoItem,
} from "../shared/session-state.ts";
import { showPanel } from "../shared/ui.ts";

interface TodoState {
	todos: TodoItem[];
	nextTodoId: number;
}

const state: TodoState = { todos: [], nextTodoId: 1 };

function clearCompletedTodos(target: TodoState): boolean {
	if (target.todos.length === 0 || target.todos.some((todo) => todo.status !== "done")) return false;
	target.todos = [];
	target.nextTodoId = 1;
	return true;
}

interface TodoDetails {
	action: string;
	todos: TodoItem[];
	nextId: number;
	error?: string;
}

const TodoParams = Type.Object({
	action: StringEnum(["list", "add", "start", "done", "remove", "update", "clear"] as const),
	id: Type.Optional(Type.Number({ description: "Todo id" })),
	text: Type.Optional(Type.String({ description: "Todo text" })),
	phase: Type.Optional(Type.String({ description: "Group name, default Tasks" })),
	items: Type.Optional(
		Type.Array(
			Type.Object({
				text: Type.String(),
				phase: Type.Optional(Type.String()),
			}),
			{ description: "Add several todos at once" },
		),
	),
});

function describe(): string {
	if (state.todos.length === 0) return "No todos.";
	const done = state.todos.filter((todo) => todo.status === "done").length;
	return state.todos
		.map((todo) => `[${todo.status === "done" ? "x" : " "}] #${todo.id} ${todo.text}${todo.phase !== "Tasks" ? ` (${todo.phase})` : ""}`)
		.join("\n")
		.concat(`\n\n${done}/${state.todos.length} complete`);
}

function details(action: string, error?: string): TodoDetails {
	return {
		action,
		todos: state.todos.map((todo) => ({ ...todo })),
		nextId: state.nextTodoId,
		error,
	};
}

function afterChange(ctx: ExtensionContext): boolean {
	const cleared = clearCompletedTodos(state);
	renderTodoWidget(ctx);
	return cleared;
}

function grouped(todos: TodoItem[]): Array<{ phase: string; items: TodoItem[] }> {
	const groups = new Map<string, TodoItem[]>();
	for (const todo of todos) {
		const group = groups.get(todo.phase) ?? [];
		group.push(todo);
		groups.set(todo.phase, group);
	}
	return [...groups].map(([phase, items]) => ({ phase, items }));
}

export function renderTodoWidget(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	const { theme } = ctx.ui;
	const lines: string[] = [];

	if (state.todos.length > 0) {
		const done = state.todos.filter((todo) => todo.status === "done").length;
		const current = state.todos.find((todo) => todo.status === "in_progress");
		const header = `${theme.fg(done === state.todos.length ? "success" : "muted", `${done}/${state.todos.length}`)}${current ? theme.fg("dim", ` · ${current.text.slice(0, 42)}`) : ""}`;
		lines.push(header);
		for (const todo of state.todos.slice(0, 7)) {
			const icon =
				todo.status === "done"
					? theme.fg("success", "✓")
					: todo.status === "in_progress"
						? theme.fg("accent", "●")
						: theme.fg("dim", "○");
			const text =
				todo.status === "done"
					? theme.fg("dim", theme.strikethrough(todo.text))
					: todo.status === "in_progress"
						? theme.fg("text", todo.text)
						: theme.fg("muted", todo.text);
			lines.push(`${icon} ${theme.fg("dim", `#${todo.id}`)} ${text}`);
		}
		if (state.todos.length > 7) {
			lines.push(theme.fg("dim", `… ${state.todos.length - 7} more · /todos`));
		}
	}

	ctx.ui.setWidget("pi-dev-todos", lines.length > 0 ? lines : undefined);
}

async function listPanel(ctx: ExtensionContext): Promise<void> {
	const lines: string[] = [];
	const done = state.todos.filter((todo) => todo.status === "done").length;
	if (state.todos.length === 0) {
		lines.push(ctx.ui.theme.fg("dim", "No tasks. Run /todos add <text> or ask the agent to track work."));
	} else {
		if (state.todos.length > 0) {
			lines.push(ctx.ui.theme.fg("muted", `${done}/${state.todos.length} complete`));
			lines.push("");
			for (const group of grouped(state.todos)) {
				lines.push(ctx.ui.theme.fg("accent", group.phase));
				for (const todo of group.items) {
					const icon =
						todo.status === "done"
							? ctx.ui.theme.fg("success", "✓")
							: todo.status === "in_progress"
								? ctx.ui.theme.fg("accent", "●")
								: ctx.ui.theme.fg("dim", "○");
					const text =
						todo.status === "done"
							? ctx.ui.theme.fg("dim", ctx.ui.theme.strikethrough(todo.text))
							: ctx.ui.theme.fg(todo.status === "in_progress" ? "text" : "muted", todo.text);
					lines.push(`  ${icon} ${ctx.ui.theme.fg("dim", `#${todo.id}`)} ${text}`);
				}
			}
		}
	}
	await showPanel(ctx, "Tasks", lines);
}

function parseId(value: string | undefined): number | undefined {
	if (!value || !/^\d+$/.test(value)) return undefined;
	const id = Number(value);
	return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export default function todos(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		restoreTodos(ctx);
		// Sessions saved before auto-cleanup may still end with an all-done list.
		if (clearCompletedTodos(state)) saveTodos(pi, state.todos, state.nextTodoId);
		renderTodoWidget(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		restoreTodos(ctx);
		renderTodoWidget(ctx);
	});

	pi.registerTool({
		name: "todo",
		label: "Todo",
		description:
			"Maintain the session todo list for multi-step work. Actions: list, add (text or items), start (id), done (id), remove (id), update (id + text/phase), clear.",
		promptSnippet: "Track multi-step work in a session todo list",
		promptGuidelines: [
			"Use todo for any task with three or more steps; keep exactly one item in_progress.",
			"Mark a todo done immediately after verifying its result, not at the end of the run.",
			"Before finishing, reconcile every pending todo: verify and mark it done, remove it if obsolete, or continue the work. Never leave stale pending items.",
			"Do not use todo for a single trivial edit or a question that needs no plan.",
		],
		parameters: TodoParams,
		executionMode: "sequential",
		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			const change = () => {
				const cleared = afterChange(ctx);
				saveTodos(pi, state.todos, state.nextTodoId, toolCallId);
				return cleared;
			};

			if (params.action === "list") {
				return { content: [{ type: "text", text: describe() }], details: details("list") };
			}

			if (params.action === "add") {
				const additions: Array<{ text: string; phase?: string }> = params.items?.length
					? params.items
					: params.text
						? [{ text: params.text, phase: params.phase }]
						: [];
				if (additions.length === 0) {
					return {
						content: [{ type: "text", text: "Error: add needs text or items." }],
						details: details("add", "text or items required"),
						isError: true,
					};
				}
				let added = 0;
				for (const addition of additions) {
					const text = addition.text.trim();
					if (!text) continue;
					state.todos.push({
						id: state.nextTodoId++,
						text,
						status: "pending",
						phase: addition.phase?.trim() || params.phase?.trim() || "Tasks",
					});
					added++;
				}
				change();
				return {
					content: [{ type: "text", text: `Added ${added} todo(s).\n${describe()}` }],
					details: details("add"),
				};
			}

			if (params.action === "clear") {
				state.todos = [];
				state.nextTodoId = 1;
				change();
				return { content: [{ type: "text", text: "Cleared todos." }], details: details("clear") };
			}

			const id = params.id;
			if (id === undefined) {
				return {
					content: [{ type: "text", text: `Error: ${params.action} needs an id.` }],
					details: details(params.action, "id required"),
					isError: true,
				};
			}
			const todo = state.todos.find((item) => item.id === id);
			if (!todo) {
				return {
					content: [{ type: "text", text: `Todo #${id} not found.` }],
					details: details(params.action, `#${id} not found`),
					isError: true,
				};
			}

			if (params.action === "start") {
				for (const item of state.todos) {
					if (item.status === "in_progress" && item.id !== id) item.status = "pending";
				}
				todo.status = "in_progress";
				change();
				return {
					content: [{ type: "text", text: `Started #${todo.id}: ${todo.text}` }],
					details: details("start"),
				};
			}

			if (params.action === "done") {
				todo.status = "done";
				const cleared = change();
				return {
					content: [
						{
							type: "text",
							text: cleared
								? `Completed #${todo.id}: ${todo.text}. All tasks complete; list cleared.`
								: `Completed #${todo.id}: ${todo.text}`,
						},
					],
					details: details("done"),
				};
			}

			if (params.action === "remove") {
				state.todos = state.todos.filter((item) => item.id !== id);
				const cleared = change();
				return {
					content: [
						{
							type: "text",
							text: cleared
								? `Removed #${id}. All remaining tasks complete; list cleared.`
								: `Removed #${id}.`,
						},
					],
					details: details("remove"),
				};
			}

			if (params.action === "update") {
				if (params.text !== undefined) todo.text = params.text.trim() || todo.text;
				if (params.phase !== undefined) todo.phase = params.phase.trim() || todo.phase;
				change();
				return {
					content: [{ type: "text", text: `Updated #${todo.id}: ${todo.text}` }],
					details: details("update"),
				};
			}

			return { content: [{ type: "text", text: describe() }], details: details(params.action) };
		},
		renderCall(args, theme) {
			let text = theme.fg("toolTitle", theme.bold("todo ")) + theme.fg("muted", args.action);
			if (args.id !== undefined) text += ` ${theme.fg("accent", `#${args.id}`)}`;
			if (args.text) text += ` ${theme.fg("dim", `"${args.text}"`)}`;
			if (args.items?.length) text += ` ${theme.fg("dim", `×${args.items.length}`)}`;
			return new Text(text, 0, 0);
		},
		renderResult(result, { expanded }, theme) {
			const data = result.details as TodoDetails | undefined;
			if (!data) {
				const first = result.content[0];
				return new Text(first?.type === "text" ? first.text : "", 0, 0);
			}
			if (data.error) return new Text(theme.fg("error", `Error: ${data.error}`), 0, 0);
			if (data.todos.length === 0) {
				const finished = data.action === "done" || data.action === "remove";
				return new Text(
					theme.fg(finished ? "success" : "dim", finished ? "All tasks complete · cleared" : "No todos"),
					0,
					0,
				);
			}
			const done = data.todos.filter((todo) => todo.status === "done").length;
			const visible = expanded ? data.todos : data.todos.slice(0, 6);
			const lines = [theme.fg("muted", `${done}/${data.todos.length} complete`)];
			for (const todo of visible) {
				const icon =
					todo.status === "done"
						? theme.fg("success", "✓")
						: todo.status === "in_progress"
							? theme.fg("accent", "●")
							: theme.fg("dim", "○");
				const text =
					todo.status === "done"
						? theme.fg("dim", theme.strikethrough(todo.text))
						: theme.fg(todo.status === "in_progress" ? "text" : "muted", todo.text);
				lines.push(`${icon} ${theme.fg("dim", `#${todo.id}`)} ${text}`);
			}
			if (!expanded && data.todos.length > visible.length) {
				lines.push(theme.fg("dim", `… ${data.todos.length - visible.length} more`));
			}
			return new Text(lines.join("\n"), 0, 0);
		},
	});

	pi.registerCommand("todos", {
		description: "Show tasks, or add/start/done/remove/clear one",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (!trimmed || trimmed === "list") {
				await listPanel(ctx);
				return;
			}
			const [verb, ...rest] = trimmed.split(/\s+/);
			const tail = rest.join(" ");
			if (verb === "add") {
				if (!tail) {
					ctx.ui.notify("Usage: /todos add <text>", "warning");
					return;
				}
				const todo: TodoItem = { id: state.nextTodoId++, text: tail, status: "pending", phase: "Inbox" };
				state.todos.push(todo);
				afterChange(ctx);
				saveTodos(pi, state.todos, state.nextTodoId);
				ctx.ui.notify(`Added #${todo.id}`, "info");
				return;
			}
			if (verb === "clear") {
				if (ctx.hasUI && !(await ctx.ui.confirm("Clear tasks?", `Remove all ${state.todos.length} tasks?`))) return;
				state.todos = [];
				state.nextTodoId = 1;
				afterChange(ctx);
				saveTodos(pi, state.todos, state.nextTodoId);
				return;
			}
			const id = parseId(rest[0]);
			if (!["start", "done", "remove"].includes(verb) || id === undefined) {
				ctx.ui.notify("Usage: /todos [list|add <text>|start <id>|done <id>|remove <id>|clear]", "warning");
				return;
			}
			const todo = state.todos.find((item) => item.id === id);
			if (!todo) {
				ctx.ui.notify(`Todo #${id} not found`, "error");
				return;
			}
			if (verb === "start") {
				for (const item of state.todos) if (item.status === "in_progress") item.status = "pending";
				todo.status = "in_progress";
			} else if (verb === "done") {
				todo.status = "done";
			} else {
				state.todos = state.todos.filter((item) => item.id !== id);
			}
			const cleared = afterChange(ctx);
			saveTodos(pi, state.todos, state.nextTodoId);
			const label = verb === "remove" ? "Removed" : verb === "done" ? "Completed" : "Started";
			ctx.ui.notify(`${label} #${id}${cleared ? " · all tasks complete, cleared" : ""}`, "info");
		},
	});

	let watchdogReminded = false;
	let watchdogWarned = false;
	let dropWatchdogMessages = false;

	const isWatchdogMessage = (message: unknown): boolean =>
		typeof message === "object" &&
		message !== null &&
		"role" in message &&
		message.role === "custom" &&
		"customType" in message &&
		message.customType === "pi-dev-todo-watchdog";

	pi.on("context", async (event) => {
		const pending = state.todos.some((todo) => todo.status !== "done");
		const drop = dropWatchdogMessages;
		dropWatchdogMessages = false;
		const indices = event.messages
			.map((message, index) => (isWatchdogMessage(message) ? index : -1))
			.filter((index) => index >= 0);
		if (indices.length === 0) return;
		const latest = indices[indices.length - 1];
		const messages = event.messages.filter(
			(message, index) => !isWatchdogMessage(message) || (pending && !drop && index === latest),
		);
		return { messages };
	});

	pi.on("before_agent_start", async (event) => {
		if (event.messageType === "user") {
			watchdogReminded = false;
			watchdogWarned = false;
			dropWatchdogMessages = true;
		}
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		if (event.outcome !== "completed") return;
		const pending = state.todos.filter((todo) => todo.status !== "done");
		if (pending.length === 0) {
			watchdogReminded = false;
			watchdogWarned = false;
			return;
		}
		if (watchdogReminded) {
			if (!watchdogWarned) {
				watchdogWarned = true;
				const ids = pending.map((todo) => `#${todo.id}`).join(", ");
				ctx.ui.notify(
					`Todo watchdog: ${ids} still open after one reminder. Close with /todos done <id>, or /todos remove <id>.`,
					"warning",
				);
			}
			return;
		}
		watchdogReminded = true;
		ctx.ui.notify(`Todo watchdog: reconciling ${pending.length} pending task(s)…`, "warning");
		const list = pending
			.map((todo) => `#${todo.id} [${todo.status}] ${todo.text}`)
			.join("\n");
		const calls = pending
			.map((todo) => `  {"action":"done","id":${todo.id}}  for #${todo.id} · ${todo.text}`)
			.join("\n");
		return {
			entries: [
				...event.entries,
				{
					type: "custom_message",
					customType: "pi-dev-todo-watchdog",
					content: `Todo watchdog: ${pending.length} task(s) are still open.\n${list}\n\nCall the todo tool before you reply, with these exact arguments for each task that is finished:\n${calls}\nUse {"action":"remove","id":N} for a task that no longer applies. Use {"action":"start","id":N} and continue the work if a task is unfinished. Do not answer in prose before the tool calls. After the calls, reply with one short line naming what you closed.`,
					display: false,
				},
			],
			continue: true,
		};
	});
}

function restoreTodos(ctx: ExtensionContext): void {
	const session = readSessionState(ctx);
	state.todos = session.todos;
	state.nextTodoId = session.nextTodoId;
}

