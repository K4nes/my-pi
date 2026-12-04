import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { applyTodoAction, type TodoItem, type TodoStatus } from "./todo-reducer.ts";

export type { TodoItem, TodoStatus };

export type PermissionMode = "full" | "ask" | "auto" | "strict";

export const STATE_CHANGED_EVENT = "my-pi:state-changed";

export interface Checkpoint {
	id: string;
	label: string;
	sha: string;
	ref: string;
	createdAt: number;
}

export interface SessionState {
	todos: TodoItem[];
	nextTodoId: number;
	permissionMode: PermissionMode;
	checkpoints: Checkpoint[];
}

export function emptySessionState(): SessionState {
	return { todos: [], nextTodoId: 1, permissionMode: "full", checkpoints: [] };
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

// Sessions written before the split used the pi-dev- prefix; keep reading them.
function isTodoEntry(type: string): boolean {
	return type === "pi-todos" || type === "pi-dev-todos";
}

function isPermissionsEntry(type: string): boolean {
	return type === "pi-permissions" || type === "pi-dev-permissions";
}

function isCheckpointEntry(type: string): boolean {
	return type === "pi-checkpoint" || type === "pi-dev-checkpoint";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Replay a todo mutation made through codemode, whose nested result details are not persisted. */
function applyNestedTodoCall(state: SessionState, rawArgs: unknown): void {
	let parsed = rawArgs;
	if (typeof rawArgs === "string") {
		try {
			parsed = JSON.parse(rawArgs);
		} catch {
			return;
		}
	}
	if (!isRecord(parsed) || typeof parsed.action !== "string") return;
	applyTodoAction(state, {
		action: parsed.action,
		id: typeof parsed.id === "number" || typeof parsed.id === "string" ? parsed.id : undefined,
		text: typeof parsed.text === "string" ? parsed.text : undefined,
		phase: typeof parsed.phase === "string" ? parsed.phase : undefined,
		items: Array.isArray(parsed.items) ? (parsed.items as Array<{ text?: unknown; phase?: unknown }>) : undefined,
	});
}

/**
 * Rebuild session state from the active branch. Tool results carry todo state
 * (so /tree branches stay correct); lightweight custom entries carry
 * permission and checkpoint metadata.
 *
 * Codemode nested calls do not persist their toolResult details, so replay their
 * args. Custom entries carrying the nested toolCallId win over that replay.
 */
export function readSessionStateFromBranch(branch: readonly unknown[]): SessionState {
	const state = emptySessionState();
	const appliedNestedTodoCalls = new Set<string>();

	for (const rawEntry of branch) {
		if (!isRecord(rawEntry)) continue;
		if (rawEntry.type !== "custom" || typeof rawEntry.customType !== "string" || !isTodoEntry(rawEntry.customType)) {
			continue;
		}
		const data = rawEntry.data;
		if (Value.Check(TodoDetailsSchema, data) && typeof data.toolCallId === "string") {
			appliedNestedTodoCalls.add(data.toolCallId);
		}
	}

	for (const rawEntry of branch) {
		if (!isRecord(rawEntry)) continue;
		if (rawEntry.type === "custom" && typeof rawEntry.customType === "string") {
			const data = rawEntry.data;
			if (isPermissionsEntry(rawEntry.customType) && Value.Check(PermissionsEntrySchema, data)) {
				state.permissionMode = data.mode;
			} else if (isCheckpointEntry(rawEntry.customType) && Value.Check(CheckpointSchema, data)) {
				state.checkpoints.push({ ...data });
			} else if (isTodoEntry(rawEntry.customType) && Value.Check(TodoDetailsSchema, data)) {
				state.todos = data.todos.map((todo) => ({ ...todo }));
				state.nextTodoId = Math.max(1, data.nextId, ...state.todos.map((todo) => todo.id + 1));
			}
		} else if (rawEntry.type === "message" && isRecord(rawEntry.message)) {
			const message = rawEntry.message;
			if (message.role === "toolResult" && message.toolName === "todo") {
				const details = message.details;
				if (!Value.Check(TodoDetailsSchema, details)) continue;
				state.todos = details.todos.map((todo) => ({ ...todo }));
				state.nextTodoId = Math.max(
					1,
					Number.isSafeInteger(details.nextId) ? details.nextId : 1,
					...state.todos.map((todo) => todo.id + 1),
				);
			} else if (message.role === "toolResult" && message.toolName === "codemode") {
				const details = message.details;
				if (!isRecord(details) || !Array.isArray(details.calls)) continue;
				for (const call of details.calls) {
					if (!isRecord(call) || call.name !== "todo" || call.status !== "ok") continue;
					if (typeof call.id === "string" && appliedNestedTodoCalls.has(call.id)) continue;
					applyNestedTodoCall(state, call.args);
				}
			}
		}
	}

	state.checkpoints.sort((a, b) => a.createdAt - b.createdAt);
	return state;
}

export function readSessionState(ctx: ExtensionContext): SessionState {
	return readSessionStateFromBranch(ctx.sessionManager.getBranch());
}

export function savePermissions(pi: ExtensionAPI, mode: PermissionMode): void {
	pi.appendEntry("pi-permissions", { mode });
	pi.events.emit(STATE_CHANGED_EVENT, { kind: "permissions", mode });
}

/** Persist todo mutations made by commands and codemode nested calls (tool calls also persist via details). */
export function saveTodos(pi: ExtensionAPI, todos: TodoItem[], nextTodoId: number, toolCallId?: string): void {
	pi.appendEntry("pi-todos", {
		todos,
		nextId: nextTodoId,
		...(toolCallId ? { toolCallId } : {}),
	});
	pi.events.emit(STATE_CHANGED_EVENT, { kind: "todos" });
}

export function saveCheckpoint(pi: ExtensionAPI, checkpoint: Checkpoint): void {
	pi.appendEntry("pi-checkpoint", checkpoint);
	pi.events.emit(STATE_CHANGED_EVENT, { kind: "checkpoint", id: checkpoint.id });
}
