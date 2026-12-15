import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
	applyLegacySnapshot,
	applyTodoAction,
	applyTodoEvent,
	emptyTodoState,
	type TodoActionInput,
	type TodoEvent,
	type TodoItem,
	type TodoState,
	type TodoStatus,
} from "./todo-reducer.ts";

export type { TodoEvent, TodoItem, TodoState, TodoStatus };

export type PermissionMode = "full" | "ask" | "auto" | "strict";

export const STATE_CHANGED_EVENT = "my-pi:state-changed";

export interface Checkpoint {
	id: string;
	label: string;
	sha: string;
	ref: string;
	createdAt: number;
}

export interface SessionState extends TodoState {
	permissionMode: PermissionMode;
	checkpoints: Checkpoint[];
}

export function emptySessionState(): SessionState {
	return { ...emptyTodoState(), permissionMode: "full", checkpoints: [] };
}

const TodoItemSchema = Type.Object({
	id: Type.Number(),
	text: Type.String(),
	status: Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("done")]),
	phase: Type.String(),
	dependsOn: Type.Optional(Type.Array(Type.Number())),
});

/** Whole-list entry from before the journal. */
const TodoSnapshotSchema = Type.Object({
	todos: Type.Array(TodoItemSchema),
	nextId: Type.Number(),
	archived: Type.Optional(Type.Array(TodoItemSchema)),
	toolCallId: Type.Optional(Type.String()),
});

const TodoAddItemSchema = Type.Object({
	text: Type.String(),
	phase: Type.String(),
	dependsOn: Type.Optional(Type.Array(Type.Number())),
});

const TodoEventSchema = Type.Union([
	Type.Object({ action: Type.Literal("add"), items: Type.Array(TodoAddItemSchema) }),
	Type.Object({
		action: Type.Literal("update"),
		id: Type.Number(),
		text: Type.Optional(Type.String()),
		phase: Type.Optional(Type.String()),
		dependsOn: Type.Optional(Type.Array(Type.Number())),
	}),
	Type.Object({ action: Type.Literal("start"), id: Type.Number() }),
	Type.Object({ action: Type.Literal("done"), id: Type.Number() }),
	Type.Object({ action: Type.Literal("toggle"), id: Type.Number() }),
	Type.Object({ action: Type.Literal("remove"), id: Type.Number() }),
	Type.Object({ action: Type.Literal("clear") }),
]);

const TodoEventEntrySchema = Type.Object({
	version: Type.Literal(2),
	event: TodoEventSchema,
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

export interface TodoEventEntry {
	version: 2;
	event: TodoEvent;
	toolCallId?: string;
}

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

function snapshotOf(data: { todos: TodoItem[]; nextId: number; archived?: TodoItem[] }) {
	return { todos: data.todos, nextId: data.nextId, archived: data.archived };
}

/**
 * Replay a todo mutation made through codemode, whose nested result details are not persisted.
 * Legacy branches only have the 200-char argument preview, which does not parse and drops out here.
 */
function applyNestedTodoCall(state: TodoState, rawArgs: unknown): void {
	let parsed = rawArgs;
	if (typeof rawArgs === "string") {
		try {
			parsed = JSON.parse(rawArgs);
		} catch {
			return;
		}
	}
	if (!isRecord(parsed)) return;
	applyTodoAction(state, parsed as TodoActionInput);
}

/**
 * Rebuild session state from the active branch. Journal events are authoritative;
 * snapshots and `todo` tool results cover branches written before the journal.
 *
 * Every mutation is applied once. A nested codemode call is skipped when a journal
 * event or snapshot records its `toolCallId`, or when it sits at or before the last
 * whole-list snapshot, which already holds its effect.
 */
export function readSessionStateFromBranch(branch: readonly unknown[]): SessionState {
	const state = emptySessionState();
	const coveredCalls = new Set<string>();
	let lastWholeListIndex = -1;

	for (const [index, rawEntry] of branch.entries()) {
		if (!isRecord(rawEntry) || rawEntry.type !== "custom") continue;
		if (typeof rawEntry.customType !== "string" || !isTodoEntry(rawEntry.customType)) continue;
		const data = rawEntry.data;
		if (Value.Check(TodoEventEntrySchema, data)) {
			if (typeof data.toolCallId === "string") coveredCalls.add(data.toolCallId);
		} else if (Value.Check(TodoSnapshotSchema, data)) {
			if (typeof data.toolCallId === "string") coveredCalls.add(data.toolCallId);
			else lastWholeListIndex = index;
		}
	}

	for (const [index, rawEntry] of branch.entries()) {
		if (!isRecord(rawEntry)) continue;
		if (rawEntry.type === "custom") {
			const customType = rawEntry.customType;
			if (typeof customType !== "string") continue;
			const data = rawEntry.data;
			if (isPermissionsEntry(customType)) {
				if (Value.Check(PermissionsEntrySchema, data)) state.permissionMode = data.mode;
			} else if (isCheckpointEntry(customType)) {
				if (Value.Check(CheckpointSchema, data)) state.checkpoints.push({ ...data });
			} else if (isTodoEntry(customType)) {
				if (Value.Check(TodoEventEntrySchema, data)) applyTodoEvent(state, data.event);
				else if (Value.Check(TodoSnapshotSchema, data)) applyLegacySnapshot(state, snapshotOf(data));
			}
			continue;
		}
		if (rawEntry.type !== "message" || !isRecord(rawEntry.message)) continue;
		const message = rawEntry.message;
		if (message.role !== "toolResult") continue;

		if (message.toolName === "todo") {
			if (typeof message.toolCallId === "string" && coveredCalls.has(message.toolCallId)) continue;
			if (Value.Check(TodoSnapshotSchema, message.details)) applyLegacySnapshot(state, snapshotOf(message.details));
			continue;
		}

		if (message.toolName !== "codemode" || index <= lastWholeListIndex) continue;
		const details = message.details;
		if (!isRecord(details) || !Array.isArray(details.calls)) continue;
		for (const call of details.calls) {
			if (!isRecord(call) || call.name !== "todo" || call.status !== "ok") continue;
			if (typeof call.id === "string" && coveredCalls.has(call.id)) continue;
			applyNestedTodoCall(state, call.args);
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

/** Append one journal event. Every todo mutation goes through here, tool calls and commands alike. */
export function saveTodoEvent(pi: ExtensionAPI, event: TodoEvent, toolCallId?: string): void {
	const entry: TodoEventEntry = { version: 2, event, ...(toolCallId ? { toolCallId } : {}) };
	pi.appendEntry("pi-todos", entry);
	pi.events.emit(STATE_CHANGED_EVENT, { kind: "todos" });
}

export function saveCheckpoint(pi: ExtensionAPI, checkpoint: Checkpoint): void {
	pi.appendEntry("pi-checkpoint", checkpoint);
	pi.events.emit(STATE_CHANGED_EVENT, { kind: "checkpoint", id: checkpoint.id });
}
