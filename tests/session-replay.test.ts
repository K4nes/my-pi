import test from "node:test";
import assert from "node:assert/strict";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { readSessionStateFromBranch } from "../extensions/shared/session-state.ts";
import type { TodoEvent } from "../extensions/shared/todo-reducer.ts";
import todos from "../extensions/todos/index.ts";

const LONG_TEXT = `Add a linear tokenizer for the HTML body, then measure it against the 1.2 MB fixture: ${"chunk ".repeat(45)}end.`;

let entrySeq = 0;

/** One JSONL branch entry, chained the way SessionManager writes it. */
function entry(type: string, payload: Record<string, unknown>): Record<string, unknown> {
	entrySeq += 1;
	return {
		type,
		id: `entry-${entrySeq}`,
		parentId: entrySeq > 1 ? `entry-${entrySeq - 1}` : null,
		timestamp: new Date(1_700_000_000_000 + entrySeq * 1000).toISOString(),
		...payload,
	};
}

function custom(customType: string, data: unknown): Record<string, unknown> {
	return entry("custom", { customType, data });
}

function snapshot(todos: Array<{ id: number; text: string; status: string; phase: string }>, nextId: number, toolCallId?: string) {
	return { todos, nextId, ...(toolCallId ? { toolCallId } : {}) };
}

/** Pi stores only the first 197 characters of nested arguments plus "...". */
function truncatedArgs(args: unknown): string {
	const json = JSON.stringify(args) ?? "";
	return json.length > 200 ? `${json.slice(0, 197)}...` : json;
}

function codemodeEntry(calls: Array<{ id: string; args: string; name?: string; status?: string }>, toolCallId = "call_codemode"): Record<string, unknown> {
	return entry("message", {
		message: {
			role: "toolResult",
			toolCallId,
			toolName: "codemode",
			isError: false,
			content: [{ type: "text", text: "Script completed" }],
			details: {
				calls: calls.map((call) => ({
					name: call.name ?? "todo",
					status: call.status ?? "ok",
					id: call.id,
					args: call.args,
				})),
			},
		},
	});
}

function todoResultEntry(details: Record<string, unknown>, toolCallId: string): Record<string, unknown> {
	return entry("message", {
		message: {
			role: "toolResult",
			toolCallId,
			toolName: "todo",
			isError: false,
			content: [{ type: "text", text: "ok" }],
			details,
		},
	});
}

function journal(event: TodoEvent, toolCallId?: string): Record<string, unknown> {
	return custom("pi-todos", { version: 2, event, ...(toolCallId ? { toolCallId } : {}) });
}

test("session-replay: a legacy whole-list snapshot absorbs the codemode calls before it", () => {
	// B-12: the snapshot already contains "From codemode", and it carries no toolCallId.
	const legacy = snapshot([{ id: 1, text: "From codemode", status: "pending", phase: "Tasks" }], 2);
	for (const customType of ["pi-dev-todos", "pi-todos"]) {
		const branch = [
			codemodeEntry([{ id: "cm-1/1", args: JSON.stringify({ action: "add", text: "From codemode" }) }], "cm-1"),
			custom(customType, legacy),
		];
		const state = readSessionStateFromBranch(branch);
		assert.deepEqual(
			state.todos.map((todo) => [todo.id, todo.text]),
			[[1, "From codemode"]],
			customType,
		);
		assert.equal(state.nextTodoId, 2, customType);
	}
});

test("session-replay: codemode calls after the snapshot still apply", () => {
	const branch = [
		custom("pi-dev-todos", snapshot([{ id: 1, text: "From codemode", status: "pending", phase: "Tasks" }], 2)),
		codemodeEntry([{ id: "cm-1/1", args: JSON.stringify({ action: "add", text: "After snapshot" }) }], "cm-1"),
	];

	const state = readSessionStateFromBranch(branch);
	assert.deepEqual(
		state.todos.map((todo) => todo.text),
		["From codemode", "After snapshot"],
	);
	assert.equal(state.nextTodoId, 3);
});

test("session-replay: a journal event and its codemode call apply once", () => {
	const addFromCodemode: TodoEvent = { action: "add", items: [{ text: "From codemode", phase: "Tasks" }] };
	const branch = [
		journal(addFromCodemode, "cm-1/1"),
		codemodeEntry([{ id: "cm-1/1", args: JSON.stringify({ action: "add", text: "From codemode" }) }], "cm-1"),
	];

	const state = readSessionStateFromBranch(branch);
	assert.deepEqual(
		state.todos.map((todo) => [todo.id, todo.text]),
		[[1, "From codemode"]],
	);
});

test("session-replay: a journal event covers its own todo tool result", () => {
	const add: TodoEvent = { action: "add", items: [{ text: "Direct call", phase: "Tasks" }] };
	const replaced = snapshot([{ id: 1, text: "Direct call", status: "pending", phase: "Tasks" }], 2, "call_todo");
	const branch = [journal(add, "call_todo"), todoResultEntry({ action: "add", ...replaced }, "call_todo")];
	assert.deepEqual(
		readSessionStateFromBranch(branch).todos.map((todo) => todo.text),
		["Direct call"],
	);

	// Without the journal, the tool result is the only record and must still load.
	const legacy = readSessionStateFromBranch([todoResultEntry({ action: "add", ...replaced }, "call_todo")]);
	assert.deepEqual(
		legacy.todos.map((todo) => todo.text),
		["Direct call"],
	);
});

test("session-replay: a truncated codemode preview never truncates a journaled todo", () => {
	// B-13: Pi keeps 200 characters of nested arguments, so this preview is not valid JSON.
	const args = truncatedArgs({ action: "add", text: LONG_TEXT });
	assert.equal(args.length, 200);
	assert.deepEqual(
		readSessionStateFromBranch([codemodeEntry([{ id: "cm-1/1", args }], "cm-1")]).todos,
		[],
		"the legacy preview alone cannot recover the text",
	);

	const branch = [
		journal({ action: "add", items: [{ text: LONG_TEXT, phase: "Tasks" }] }, "cm-1/1"),
		codemodeEntry([{ id: "cm-1/1", args }], "cm-1"),
	];
	const state = readSessionStateFromBranch(branch);
	assert.equal(state.todos.length, 1);
	assert.equal(state.todos[0].text, LONG_TEXT);
	assert.equal(state.todos[0].text.length, LONG_TEXT.length);
});

test("session-replay: script errors and non-todo calls never apply", () => {
	const branch = [
		codemodeEntry([
			{ id: "cm-1/1", args: JSON.stringify({ action: "add", text: "Failed call" }), status: "error" },
			{ id: "cm-1/2", name: "bash", args: JSON.stringify({ action: "add", text: "Other tool" }) },
		], "cm-1"),
	];
	assert.deepEqual(readSessionStateFromBranch(branch).todos, []);
});

test("session-replay: malformed entries are skipped without throwing", () => {
	const branch = [
		custom("pi-todos", { version: 2 }),
		custom("pi-todos", { version: 2, event: { action: "deserialize" } }),
		custom("pi-todos", { version: 2, event: { action: "add" } }),
		custom("pi-todos", { version: "2", event: { action: "add", items: [] } }),
		custom("pi-todos", { todos: "not a list", nextId: 1 }),
		custom("pi-todos", null),
		custom("pi-dev-todos", { todos: [{ id: "one" }], nextId: 1 }),
		entry("message", { message: { role: "toolResult", toolName: "codemode", details: { calls: "nope" } } }),
		entry("message", { message: { role: "toolResult", toolName: "todo", details: { todos: null } } }),
		journal({ action: "start", id: 42 }),
		journal({ action: "add", items: [{ text: "Survivor", phase: "Tasks" }] }),
	];

	const state = readSessionStateFromBranch(branch);
	assert.deepEqual(
		state.todos.map((todo) => todo.text),
		["Survivor"],
	);
});

test("session-replay: a /tree fork replays each branch from the shared prefix only", () => {
	const prefix = [journal({ action: "add", items: [{ text: "Shared", phase: "Tasks" }] }), journal({ action: "start", id: 1 })];
	const leftBranch = [...prefix, journal({ action: "add", items: [{ text: "Left only", phase: "Tasks" }] })];
	const rightBranch = [...prefix, journal({ action: "add", items: [{ text: "Right only", phase: "Tasks" }] })];
	assert.deepEqual(leftBranch.slice(0, prefix.length), prefix);
	assert.deepEqual(rightBranch.slice(0, prefix.length), prefix);

	const leftState = readSessionStateFromBranch(leftBranch);
	const rightState = readSessionStateFromBranch(rightBranch);
	assert.deepEqual(
		leftState.todos.map((todo) => todo.text),
		["Shared", "Left only"],
	);
	assert.deepEqual(
		rightState.todos.map((todo) => todo.text),
		["Shared", "Right only"],
	);
	assert.equal(leftState.todos[0].status, "in_progress");
	assert.deepEqual(readSessionStateFromBranch(leftBranch), leftState, "replay is deterministic");
});

test("session-replay: archived history survives a reload", () => {
	const branch = [
		journal({ action: "add", items: [{ text: "Done item", phase: "Tasks" }] }),
		journal({ action: "done", id: 1 }),
	];
	const state = readSessionStateFromBranch(branch);
	assert.deepEqual(state.todos, []);
	assert.deepEqual(
		state.archived.map((todo) => [todo.id, todo.status]),
		[[1, "done"]],
	);
});

interface Harness {
	entries: Array<{ customType: string; data: unknown }>;
	notices: Array<{ message: string; type?: string }>;
	widget: unknown;
	execute: (params: unknown, toolCallId?: string) => Promise<{ text: string; isError: boolean }>;
	command: (args: string) => Promise<void>;
}

const fakeTheme = {
	fg: (_role: string, text: string) => `\x1b[36m${text}\x1b[39m`,
	strikethrough: (text: string) => `\x1b[9m${text}\x1b[29m`,
	bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
} as unknown as Theme;

function harness(hasUI: boolean): Harness {
	const harnessed: Harness = {
		entries: [],
		notices: [],
		widget: undefined,
		execute: async () => ({ text: "", isError: false }),
		command: async () => {},
	};
	interface ToolDefinition {
		name: string;
		execute: (
			toolCallId: string,
			params: unknown,
			signal: unknown,
			onUpdate: unknown,
			ctx: ExtensionContext,
		) => Promise<unknown>;
	}
	interface CommandDefinition {
		handler: (args: string, ctx: ExtensionContext) => Promise<void>;
	}
	const tools = new Map<string, ToolDefinition>();
	const commands = new Map<string, CommandDefinition>();

	const pi = {
		on: () => {},
		registerTool: (definition: ToolDefinition) => tools.set(definition.name, definition),
		registerCommand: (name: string, definition: CommandDefinition) => commands.set(name, definition),
		appendEntry: (customType: string, data: unknown) => harnessed.entries.push({ customType, data }),
		events: { emit: () => {} },
		getActiveTools: () => ["todo"],
	} as unknown as ExtensionAPI;

	const ctx = {
		hasUI,
		mode: hasUI ? "tui" : "print",
		ui: {
			notify: (message: string, type?: string) => harnessed.notices.push({ message, type }),
			setWidget: (_key: string, content: unknown) => {
				harnessed.widget = content;
			},
			confirm: async () => false,
			input: async () => undefined,
			custom: async () => undefined,
		},
		sessionManager: { getBranch: () => [] },
	} as unknown as ExtensionContext;

	todos(pi);

	const tool = tools.get("todo");
	const command = commands.get("todos");
	assert.ok(tool && command, "the extension registers its tool and command");

	harnessed.execute = async (params: unknown, toolCallId = "call_todo") => {
		const result = (await tool.execute(toolCallId, params, undefined, undefined, ctx)) as {
			content: Array<{ type: string; text?: string }>;
			isError?: boolean;
		};
		return { text: result.content[0]?.text ?? "", isError: result.isError === true };
	};
	harnessed.command = async (args: string) => command.handler(args, ctx);
	return harnessed;
}

test("todos: the widget clips every line to the terminal width", async () => {
	const session = harness(true);
	await session.command("clear --yes");
	await session.execute({ action: "add", items: [{ text: LONG_TEXT }, { text: "Short task" }] });

	const factory = session.widget as ((tui: unknown, theme: Theme) => { render(width: number): readonly string[] }) | undefined;
	assert.equal(typeof factory, "function");
	const component = factory({}, fakeTheme);
	for (const width of [20, 40, 120]) {
		const lines = component.render(width);
		assert.ok(lines.length >= 2);
		for (const line of lines) {
			assert.equal(visibleWidth(line), width, `line fits ${width}: ${JSON.stringify(line)}`);
			assert.equal(line.includes("\x1b[0m"), false, "clipping keeps the row background");
		}
	}
	assert.equal(component.render(20).join("").includes(LONG_TEXT.slice(0, 60)), false, "long text is clipped");
});

test("todos: headless clear needs --yes and then archives the list", async () => {
	const session = harness(false);
	await session.command("clear --yes");
	await session.execute({ action: "add", items: [{ text: "One" }, { text: "Two" }] });
	const before = session.entries.length;

	await session.command("clear");
	assert.equal(session.entries.length, before, "a refused clear writes nothing");
	assert.match(session.notices.at(-1)?.message ?? "", /--yes/);
	assert.match((await session.execute({ action: "list" })).text, /#\d+ One/);

	await session.command("clear --yes");
	assert.equal(session.entries.length, before + 1);
	const written = session.entries.at(-1);
	assert.equal(written?.customType, "pi-todos");
	assert.deepEqual(written?.data, { version: 2, event: { action: "clear" } });
	assert.equal((await session.execute({ action: "list" })).text.startsWith("No active todos"), true);
});
