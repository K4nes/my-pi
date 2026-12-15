import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { MenuPanel, type MenuAction, type MenuItem } from "../shared/menu.ts";
import { readSessionState, saveTodoEvent, type TodoItem } from "../shared/session-state.ts";
import {
	applyTodoAction,
	archiveCompleted,
	blockingTodoIds,
	emptyTodoState,
	type TodoMutationResult,
	type TodoState,
} from "../shared/todo-reducer.ts";
import { fit, isPrintable, showPanel } from "../shared/ui.ts";

const WIDGET_KEY = "pi-dev-todos";

const state: TodoState = emptyTodoState();

interface TodoDetails {
	action: string;
	todos: TodoItem[];
	nextId: number;
	error?: string;
}

const IdList = Type.Optional(
	Type.Array(Type.Number({ minimum: 1 }), {
		description: "Todo ids that must be done before this one can start",
	}),
);

const TodoParams = Type.Object({
	action: StringEnum(["list", "add", "start", "done", "remove", "update", "clear"] as const),
	id: Type.Optional(Type.Number({ description: "Todo id" })),
	text: Type.Optional(Type.String({ description: "Todo text" })),
	phase: Type.Optional(Type.String({ description: "Group name, default Tasks" })),
	dependsOn: IdList,
	items: Type.Optional(
		Type.Array(
			Type.Object({
				text: Type.String(),
				phase: Type.Optional(Type.String()),
				dependsOn: IdList,
			}),
			{ description: "Add several todos at once" },
		),
	),
});

function blockedIds(todo: TodoItem): number[] {
	return todo.status === "done" ? [] : blockingTodoIds(state, todo);
}

function dependencyLabel(todo: TodoItem): string {
	const ids = blockedIds(todo);
	return ids.length > 0 ? ` (blocked by ${ids.map((id) => `#${id}`).join(", ")})` : "";
}

function describe(): string {
	const archived = state.archived.length > 0 ? ` · ${state.archived.length} archived` : "";
	if (state.todos.length === 0) return `No active todos${archived}.`;
	const done = state.todos.filter((todo) => todo.status === "done").length;
	const lines = state.todos.map((todo) => {
		const box = todo.status === "done" ? "x" : todo.status === "in_progress" ? "~" : " ";
		const phase = todo.phase !== "Tasks" ? ` (${todo.phase})` : "";
		return `[${box}] #${todo.id} ${todo.text}${phase}${dependencyLabel(todo)}`;
	});
	lines.push("", `${done}/${state.todos.length} complete${archived}`);
	return lines.join("\n");
}

function details(action: string, error?: string): TodoDetails {
	return {
		action,
		todos: state.todos.map((todo) => ({ ...todo })),
		nextId: state.nextTodoId,
		error,
	};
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

function persistTodo(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	result: TodoMutationResult,
	toolCallId?: string,
): void {
	if (!result.event) return;
	saveTodoEvent(pi, result.event, toolCallId);
	renderTodoWidget(ctx);
}

export function todoWidgetLines(theme: Theme): string[] {
	if (state.todos.length === 0) return [];
	const lines: string[] = [];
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
		const ids = blockedIds(todo);
		const blocked = ids.length > 0 ? theme.fg("dim", ` · blocked by ${ids.map((id) => `#${id}`).join(", ")}`) : "";
		lines.push(`${icon} ${theme.fg("dim", `#${todo.id}`)} ${text}${blocked}`);
	}
	if (state.todos.length > 7) {
		lines.push(theme.fg("dim", `… ${state.todos.length - 7} more · /todos`));
	}
	return lines;
}

/** The widget gets the real terminal width, so every line is clipped to it instead of wrapping. */
export function renderTodoWidget(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	if (state.todos.length === 0) {
		ctx.ui.setWidget(WIDGET_KEY, undefined);
		return;
	}
	ctx.ui.setWidget(WIDGET_KEY, (_tui, theme) => ({
		render: (width: number) => todoWidgetLines(theme).map((line) => fit(line, width)),
		invalidate: () => {},
	}));
}

async function interactiveTodos(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	if (ctx.mode !== "tui") {
		const lines: string[] = [];
		const done = state.todos.filter((todo) => todo.status === "done").length;
		if (state.todos.length === 0) {
			lines.push("No tasks. Run /todos add <text> or ask the agent to track work.");
		} else {
			lines.push(`${done}/${state.todos.length} complete`, "");
			for (const group of grouped(state.todos)) {
				lines.push(group.phase);
				for (const todo of group.items) {
					const icon = todo.status === "done" ? "✓" : todo.status === "in_progress" ? "●" : "○";
					lines.push(`  ${icon} #${todo.id} ${todo.text}${dependencyLabel(todo)}`);
				}
			}
		}
		await showPanel(ctx, "Tasks", lines);
		return;
	}

	while (true) {
		const doneCount = state.todos.filter((todo) => todo.status === "done").length;
		const choice = await ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
			const items: MenuItem[] = [];
			for (const group of grouped(state.todos)) {
				for (const todo of group.items) {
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
					const ids = blockedIds(todo);
					const blocked = ids.length > 0 ? theme.fg("dim", ` · blocked by ${ids.map((id) => `#${id}`).join(", ")}`) : "";
					items.push({
						value: `toggle:${todo.id}`,
						group: group.phase,
						cells: [`${icon} ${theme.fg("dim", `#${todo.id}`)}`, `${text}${blocked}`],
					});
				}
			}
			const actions: MenuAction[] = [{ value: "add", label: theme.fg("accent", "+ Add task") }];
			if (state.todos.length > 0) {
				actions.push({ value: "clear", label: theme.fg("warning", "✕ Clear all tasks") });
			}
			actions.push({ value: "done", label: theme.fg("success", "✓ Done") });

			return new MenuPanel(
				tui,
				theme,
				{
					title: state.todos.length > 0 ? `Tasks · ${doneCount}/${state.todos.length} complete` : "Tasks",
					widths: [7, 0],
					maxWidth: 96,
					emptyText: "No tasks yet. Press a to add one or ask the agent to track work.",
					hint: "  enter/space/click cycle status · a add · d delete · c clear · esc close",
					items,
					actions,
					onKey: (data, selectedValue) => {
						if (isPrintable(data, " ") && selectedValue?.startsWith("toggle:")) return selectedValue;
						if (isPrintable(data, "a")) return "add";
						if (isPrintable(data, "c") && state.todos.length > 0) return "clear";
						if (isPrintable(data, "d") && selectedValue?.startsWith("toggle:")) {
							return `remove:${selectedValue.slice("toggle:".length)}`;
						}
						return undefined;
					},
				},
				done,
			);
		});

		if (!choice || choice === "done") return;

		if (choice === "add") {
			const text = await ctx.ui.input("Add task", "Describe the task");
			if (!text?.trim()) continue;
			const result = applyTodoAction(state, { action: "add", text }, "Tasks");
			if (result.ok && result.todo) {
				persistTodo(pi, ctx, result);
				ctx.ui.notify(`Added #${result.todo.id}`, "info");
			}
			continue;
		}

		if (choice === "clear") {
			if (!(await ctx.ui.confirm("Clear tasks?", `Remove all ${state.todos.length} tasks?`))) continue;
			persistTodo(pi, ctx, applyTodoAction(state, { action: "clear" }));
			ctx.ui.notify("Cleared all tasks.", "info");
			continue;
		}

		const toggleMatch = /^toggle:(\d+)$/.exec(choice);
		if (toggleMatch) {
			const id = Number(toggleMatch[1]);
			const result = applyTodoAction(state, { action: "toggle", id });
			if (!result.ok) {
				ctx.ui.notify(result.error ?? `Todo #${id} not found`, "warning");
				continue;
			}
			persistTodo(pi, ctx, result);
			if (result.archived) ctx.ui.notify(`Completed #${id} · all tasks complete, history archived.`, "info");
			continue;
		}

		const removeMatch = /^remove:(\d+)$/.exec(choice);
		if (removeMatch) {
			const id = Number(removeMatch[1]);
			const result = applyTodoAction(state, { action: "remove", id });
			if (!result.ok) {
				ctx.ui.notify(result.error ?? `Todo #${id} not found`, "warning");
				continue;
			}
			persistTodo(pi, ctx, result);
			ctx.ui.notify(`Removed #${id}.`, "info");
		}
	}
}

function parseId(value: string | undefined): number | undefined {
	if (!value || !/^\d+$/.test(value)) return undefined;
	const id = Number(value);
	return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export default function todos(pi: ExtensionAPI): void {
	let watchdogReminded = false;
	let watchdogWarned = false;
	let dropWatchdogMessages = false;

	const resetWatchdog = () => {
		watchdogReminded = false;
		watchdogWarned = false;
		dropWatchdogMessages = false;
	};

	pi.on("session_start", async (_event, ctx) => {
		resetWatchdog();
		restoreTodos(ctx);
		// Branches written before the journal can still end with an all-done list.
		if (archiveCompleted(state)) saveTodoEvent(pi, { action: "clear" });
		renderTodoWidget(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		resetWatchdog();
		restoreTodos(ctx);
		renderTodoWidget(ctx);
	});

	pi.on("session_shutdown", async () => {
		resetWatchdog();
		state.todos = [];
		state.archived = [];
		state.nextTodoId = 1;
	});

	pi.registerTool({
		name: "todo",
		label: "Todo",
		description:
			"Maintain the session todo list for multi-step work. Actions: list, add (text or items, optional dependsOn), start (id), done (id), remove (id), update (id + text/phase/dependsOn), clear.",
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
			if (params.action === "list") {
				return { content: [{ type: "text", text: describe() }], details: details("list") };
			}

			const result = applyTodoAction(state, params, "Tasks");
			if (!result.ok) {
				return {
					content: [{ type: "text", text: `Error: ${result.error}.` }],
					details: details(params.action, result.error),
					isError: true,
				};
			}

			persistTodo(pi, ctx, result, toolCallId);

			if (params.action === "add") {
				return {
					content: [{ type: "text", text: `Added ${result.added ?? 0} todo(s).\n${describe()}` }],
					details: details("add"),
				};
			}
			if (params.action === "clear") {
				return { content: [{ type: "text", text: "Cleared todos." }], details: details("clear") };
			}
			if (params.action === "start" && result.todo) {
				return {
					content: [{ type: "text", text: `Started #${result.todo.id}: ${result.todo.text}` }],
					details: details("start"),
				};
			}
			if (params.action === "done" && result.todo) {
				return {
					content: [
						{
							type: "text",
							text: result.archived
								? `Completed #${result.todo.id}: ${result.todo.text}. All tasks complete; history archived.`
								: `Completed #${result.todo.id}: ${result.todo.text}`,
						},
					],
					details: details("done"),
				};
			}
			if (params.action === "remove") {
				return { content: [{ type: "text", text: `Removed #${params.id}.` }], details: details("remove") };
			}
			if (params.action === "update" && result.todo) {
				return {
					content: [{ type: "text", text: `Updated #${result.todo.id}: ${result.todo.text}` }],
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
					theme.fg(finished ? "success" : "dim", finished ? "All tasks complete · history archived" : "No todos"),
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
		description: "Open interactive task manager, or add/start/done/update/remove/clear",
		getArgumentCompletions: (prefix) => {
			const trimmed = prefix.trimStart();
			const space = trimmed.indexOf(" ");
			if (space < 0) {
				const verbs = ["list", "add", "start", "done", "update", "remove", "clear"];
				const matches = verbs.filter((v) => v.startsWith(trimmed));
				return matches.length > 0 ? matches.map((value) => ({ value, label: value })) : null;
			}
			const verb = trimmed.slice(0, space);
			if (!["start", "done", "update", "remove"].includes(verb)) return null;
			const idPrefix = trimmed.slice(space + 1).trim();
			if (idPrefix.includes(" ")) return null;
			const matches = state.todos
				.filter((todo) => String(todo.id).startsWith(idPrefix))
				.map((todo) => ({ value: `${verb} ${todo.id}`, label: `#${todo.id} ${todo.text.slice(0, 48)}` }));
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (!trimmed || trimmed === "list") {
				await interactiveTodos(pi, ctx);
				return;
			}
			const [verb, ...rest] = trimmed.split(/\s+/);
			const tail = rest.join(" ");
			if (verb === "add") {
				if (!tail) {
					ctx.ui.notify("Usage: /todos add <text>", "warning");
					return;
				}
				const result = applyTodoAction(state, { action: "add", text: tail }, "Tasks");
				if (!result.ok || !result.todo) {
					ctx.ui.notify(result.error ?? "Could not add that todo.", "error");
					return;
				}
				persistTodo(pi, ctx, result);
				ctx.ui.notify(`Added #${result.todo.id}`, "info");
				return;
			}
			if (verb === "clear") {
				if (!rest.includes("--yes")) {
					if (!ctx.hasUI) {
						ctx.ui.notify("Refusing to clear tasks without --yes in headless mode.", "warning");
						return;
					}
					if (!(await ctx.ui.confirm("Clear tasks?", `Remove all ${state.todos.length} tasks?`))) return;
				}
				const active = state.todos.length;
				persistTodo(pi, ctx, applyTodoAction(state, { action: "clear" }));
				ctx.ui.notify(active === 0 ? "No active tasks." : `Cleared ${active} task(s).`, "info");
				return;
			}
			const id = parseId(rest[0]);
			if (verb === "update" && id !== undefined) {
				const nextText = rest.slice(1).join(" ").trim();
				if (!nextText) {
					ctx.ui.notify("Usage: /todos update <id> <new text>", "warning");
					return;
				}
				const result = applyTodoAction(state, { action: "update", id, text: nextText });
				if (!result.ok) {
					ctx.ui.notify(result.error ?? `Todo #${id} not found`, "error");
					return;
				}
				persistTodo(pi, ctx, result);
				ctx.ui.notify(`Updated #${id}`, "info");
				return;
			}
			if (!["start", "done", "remove"].includes(verb) || id === undefined) {
				ctx.ui.notify(
					"Usage: /todos [list|add <text>|start <id>|done <id>|update <id> <text>|remove <id>|clear [--yes]]",
					"warning",
				);
				return;
			}
			const result = applyTodoAction(state, { action: verb, id });
			if (!result.ok) {
				ctx.ui.notify(result.error ?? `Todo #${id} not found`, "error");
				return;
			}
			persistTodo(pi, ctx, result);
			const label = verb === "remove" ? "Removed" : verb === "done" ? "Completed" : "Started";
			ctx.ui.notify(`${label} #${id}${result.archived ? " · all tasks complete, history archived" : ""}`, "info");
		},
	});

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
		// Never force a retry if the `todo` tool is not active in the current run.
		if (!pi.getActiveTools().includes("todo")) return;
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
		const list = pending.map((todo) => `#${todo.id} [${todo.status}] ${todo.text}`).join("\n");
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
	state.archived = session.archived;
	state.nextTodoId = session.nextTodoId;
}
