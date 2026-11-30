import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";

export type PermissionMode = "full" | "ask" | "auto" | "strict";
export type TodoStatus = "pending" | "in_progress" | "done";

export interface TodoItem {
	id: number;
	text: string;
	status: TodoStatus;
	phase: string;
}

export interface Checkpoint {
	id: string;
	label: string;
	sha: string;
	ref: string;
	createdAt: number;
}

export interface DevState {
	todos: TodoItem[];
	nextTodoId: number;
	permissionMode: PermissionMode;
	checkpoints: Checkpoint[];
	agentStartedAt: number | undefined;
	refresh: (() => void) | undefined;
}

export function createState(): DevState {
	return {
		todos: [],
		nextTodoId: 1,
		permissionMode: "full",
		checkpoints: [],
		agentStartedAt: undefined,
		refresh: undefined,
	};
}

const TodoItemSchema = Type.Object({
	id: Type.Number(),
	text: Type.String(),
	status: Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("done")]),
	phase: Type.String(),
});

const TodoDetailsSchema = Type.Object({
	todos: Type.Array(TodoItemSchema),
	nextId: Type.Number(),
	toolCallId: Type.Optional(Type.String()),
});

const PermissionsEntrySchema = Type.Object({
	mode: Type.Union([Type.Literal("full"), Type.Literal("ask"), Type.Literal("auto"), Type.Literal("strict")]),
});

const CheckpointSchema = Type.Object({
	id: Type.String(),
	label: Type.String(),
	sha: Type.String(),
	ref: Type.String(),
	createdAt: Type.Number(),
});

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Replay a todo mutation made through codemode, whose nested result details are not persisted. */
function applyNestedTodoCall(state: DevState, rawArgs: unknown): void {
	let parsed = rawArgs;
	if (typeof rawArgs === "string") {
		try {
			parsed = JSON.parse(rawArgs);
		} catch {
			return;
		}
	}
	if (!isRecord(parsed)) return;
	const action = parsed.action;
	if (typeof action !== "string") return;

	if (action === "clear") {
		state.todos = [];
		state.nextTodoId = 1;
		return;
	}

	if (action === "add") {
		const items = Array.isArray(parsed.items) ? parsed.items : [];
		const phase = typeof parsed.phase === "string" ? parsed.phase.trim() : "";
		const additions = items.length > 0 ? items : [{ text: parsed.text, phase: parsed.phase }];
		for (const item of additions) {
			if (!isRecord(item) || typeof item.text !== "string") continue;
			const text = item.text.trim();
			if (!text) continue;
			const itemPhase = typeof item.phase === "string" && item.phase.trim() ? item.phase.trim() : phase || "Tasks";
			state.todos.push({ id: state.nextTodoId++, text, status: "pending", phase: itemPhase });
		}
		return;
	}

	const rawId = parsed.id;
	const id =
		typeof rawId === "number" && Number.isSafeInteger(rawId)
			? rawId
			: typeof rawId === "string" && /^\d+$/.test(rawId)
				? Number(rawId)
				: undefined;
	if (id === undefined) return;
	const todo = state.todos.find((item) => item.id === id);
	if (!todo) return;

	if (action === "start") {
		for (const item of state.todos) {
			if (item.status === "in_progress" && item.id !== id) item.status = "pending";
		}
		todo.status = "in_progress";
	} else if (action === "done") {
		todo.status = "done";
		if (state.todos.every((item) => item.status === "done")) {
			state.todos = [];
			state.nextTodoId = 1;
		}
	} else if (action === "remove") {
		state.todos = state.todos.filter((item) => item.id !== id);
		if (state.todos.length > 0 && state.todos.every((item) => item.status === "done")) {
			state.todos = [];
			state.nextTodoId = 1;
		}
	} else if (action === "update") {
		if (typeof parsed.text === "string" && parsed.text.trim()) todo.text = parsed.text.trim();
		if (typeof parsed.phase === "string" && parsed.phase.trim()) todo.phase = parsed.phase.trim();
	}
}

/**
 * Rebuild extension state from the active branch. Tool results carry todo state
 * (so /tree branches stay correct); lightweight custom entries carry
 * permission and checkpoint metadata.
 *
 * Codemode nested calls do not persist their toolResult details, so replay their
 * args. Custom entries carrying the nested toolCallId win over that replay.
 */
export function restoreState(ctx: ExtensionContext, state: DevState): void {
	state.todos = [];
	state.nextTodoId = 1;
	state.permissionMode = "full";
	state.checkpoints = [];

	const branch = ctx.sessionManager.getBranch();
	const appliedNestedTodoCalls = new Set<string>();
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== "pi-dev-todos") continue;
		const data = entry.data;
		if (Value.Check(TodoDetailsSchema, data) && typeof data.toolCallId === "string") {
			appliedNestedTodoCalls.add(data.toolCallId);
		}
	}

	for (const entry of branch) {
		if (entry.type === "custom") {
			const data = entry.data;
			if (entry.customType === "pi-dev-permissions" && Value.Check(PermissionsEntrySchema, data)) {
				state.permissionMode = data.mode;
			} else if (entry.customType === "pi-dev-checkpoint" && Value.Check(CheckpointSchema, data)) {
				state.checkpoints.push({ ...data });
			} else if (entry.customType === "pi-dev-todos" && Value.Check(TodoDetailsSchema, data)) {
				state.todos = data.todos.map((todo) => ({ ...todo }));
				state.nextTodoId = Math.max(1, data.nextId, ...state.todos.map((todo) => todo.id + 1));
			}
		} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "todo") {
			const details = entry.message.details;
			if (!Value.Check(TodoDetailsSchema, details)) continue;
			state.todos = details.todos.map((todo) => ({ ...todo }));
			state.nextTodoId = Math.max(
				1,
				Number.isSafeInteger(details.nextId) ? details.nextId : 1,
				...state.todos.map((todo) => todo.id + 1),
			);
		} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "codemode") {
			const details = entry.message.details;
			if (!isRecord(details) || !Array.isArray(details.calls)) continue;
			for (const call of details.calls) {
				if (!isRecord(call) || call.name !== "todo" || call.status !== "ok") continue;
				if (typeof call.id === "string" && appliedNestedTodoCalls.has(call.id)) continue;
				applyNestedTodoCall(state, call.args);
			}
		}
	}

	state.checkpoints.sort((a, b) => a.createdAt - b.createdAt);
}

export function savePermissions(pi: ExtensionAPI, state: DevState): void {
	pi.appendEntry("pi-dev-permissions", { mode: state.permissionMode });
}

/** Persist todo mutations made by commands (tool calls persist via details). */
export function saveTodos(pi: ExtensionAPI, state: DevState, toolCallId?: string): void {
	pi.appendEntry("pi-dev-todos", {
		todos: state.todos,
		nextId: state.nextTodoId,
		...(toolCallId ? { toolCallId } : {}),
	});
}

/** Clear the list once every todo is done, so a finished run leaves no widget behind. */
export function clearCompletedTodos(state: DevState): boolean {
	if (state.todos.length === 0 || state.todos.some((todo) => todo.status !== "done")) return false;
	state.todos = [];
	state.nextTodoId = 1;
	return true;
}

export function saveCheckpoint(pi: ExtensionAPI, checkpoint: Checkpoint): void {
	pi.appendEntry("pi-dev-checkpoint", checkpoint);
}

/** Three independent features refresh the footer; keep the lockstep in one place. */
export function refreshFooter(state: DevState): void {
	state.refresh?.();
}

export function formatDuration(ms: number): string {
	if (ms < 1_000) return "<1s";
	const seconds = Math.floor(ms / 1_000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h ${minutes % 60}m`;
}
