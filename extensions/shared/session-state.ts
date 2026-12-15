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

export type CheckpointKind = "snapshot" | "journal";

/**
 * Storage layout for `sha`, `ref`, `indexTree`, and `workTree` lives in `extensions/workbench/checkpoints.ts`.
 * Legacy entries carry only a stash commit and no trees.
 */
export interface Checkpoint {
	id: string;
	label: string;
	sha: string;
	ref: string;
	createdAt: number;
	kind?: CheckpointKind;
	base?: string;
	branch?: string;
	indexTree?: string;
	workTree?: string;
	sessionEntryId?: string;
}

export interface CheckpointJournal {
	undo: Checkpoint[];
	redo: Checkpoint[];
}

export interface AskDecision {
	question: string;
	answer?: string;
}

export interface SessionState extends TodoState {
	permissionMode: PermissionMode;
	checkpoints: Checkpoint[];
	journal: CheckpointJournal;
	decisions: AskDecision[];
}

export function emptySessionState(): SessionState {
	return {
		...emptyTodoState(),
		permissionMode: "full",
		checkpoints: [],
		journal: { undo: [], redo: [] },
		decisions: [],
	};
}

const TodoItemSchema = Type.Object({
	id: Type.Number(),
	text: Type.String(),
	status: Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("done")]),
	phase: Type.String(),
	dependsOn: Type.Optional(Type.Array(Type.Number())),
});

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
	kind: Type.Optional(Type.Union([Type.Literal("snapshot"), Type.Literal("journal")])),
	base: Type.Optional(Type.String()),
	branch: Type.Optional(Type.String()),
	indexTree: Type.Optional(Type.String()),
	workTree: Type.Optional(Type.String()),
	sessionEntryId: Type.Optional(Type.String()),
});

const CheckpointJournalSchema = Type.Object({
	version: Type.Literal(1),
	undo: Type.Array(CheckpointSchema),
	redo: Type.Array(CheckpointSchema),
});

const AskDecisionSchema = Type.Object({
	question: Type.String(),
	answer: Type.Optional(Type.String()),
});

export interface TodoEventEntry {
	version: 2;
	event: TodoEvent;
	toolCallId?: string;
}

/** Current entry name first, then the pi-dev- names written before the split. */
const ENTRY_NAMES = {
	todos: ["pi-todos", "pi-dev-todos"],
	permissions: ["pi-permissions", "pi-dev-permissions"],
	checkpoint: ["pi-checkpoint", "pi-dev-checkpoint"],
	checkpointJournal: ["pi-checkpoint-journal"],
	ask: ["pi-ask", "pi-dev-ask"],
} as const satisfies Record<string, readonly string[]>;

function isEntry(type: string, kind: keyof typeof ENTRY_NAMES): boolean {
	return (ENTRY_NAMES[kind] as readonly string[]).includes(type);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function snapshotOf(data: { todos: TodoItem[]; nextId: number; archived?: TodoItem[] }) {
	return { todos: data.todos, nextId: data.nextId, archived: data.archived };
}

/** Replay a todo mutation made through codemode, whose nested result details are not persisted. */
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

/** Journal events are authoritative; snapshots and tool results cover branches written before the journal. */
export function readSessionStateFromBranch(branch: readonly unknown[]): SessionState {
	const state = emptySessionState();
	const coveredCalls = new Set<string>();
	let lastWholeListIndex = -1;

	for (const [index, rawEntry] of branch.entries()) {
		if (!isRecord(rawEntry) || rawEntry.type !== "custom") continue;
		if (typeof rawEntry.customType !== "string" || !isEntry(rawEntry.customType, "todos")) continue;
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
			if (isEntry(customType, "permissions")) {
				if (Value.Check(PermissionsEntrySchema, data)) state.permissionMode = data.mode;
			} else if (isEntry(customType, "checkpoint")) {
				if (Value.Check(CheckpointSchema, data)) state.checkpoints.push({ ...data });
			} else if (isEntry(customType, "checkpointJournal")) {
				if (Value.Check(CheckpointJournalSchema, data)) {
					state.journal = { undo: data.undo.map((entry) => ({ ...entry })), redo: data.redo.map((entry) => ({ ...entry })) };
				}
			} else if (isEntry(customType, "todos")) {
				if (Value.Check(TodoEventEntrySchema, data)) applyTodoEvent(state, data.event);
				else if (Value.Check(TodoSnapshotSchema, data)) applyLegacySnapshot(state, snapshotOf(data));
			} else if (isEntry(customType, "ask")) {
				if (Value.Check(AskDecisionSchema, data)) {
					state.decisions.push({
						question: data.question,
						...(data.answer !== undefined ? { answer: data.answer } : {}),
					});
				}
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

/** Every todo mutation goes through here, tool calls and commands alike. */
export function saveTodoEvent(pi: ExtensionAPI, event: TodoEvent, toolCallId?: string): void {
	const entry: TodoEventEntry = { version: 2, event, ...(toolCallId ? { toolCallId } : {}) };
	pi.appendEntry("pi-todos", entry);
	pi.events.emit(STATE_CHANGED_EVENT, { kind: "todos" });
}

export function saveCheckpoint(pi: ExtensionAPI, checkpoint: Checkpoint): void {
	pi.appendEntry("pi-checkpoint", checkpoint);
	pi.events.emit(STATE_CHANGED_EVENT, { kind: "checkpoint", id: checkpoint.id });
}

export function saveCheckpointJournal(pi: ExtensionAPI, journal: CheckpointJournal): void {
	pi.appendEntry("pi-checkpoint-journal", { version: 1, undo: journal.undo, redo: journal.redo });
	pi.events.emit(STATE_CHANGED_EVENT, { kind: "checkpoint-journal", undo: journal.undo.length, redo: journal.redo.length });
}

export function saveAskDecision(pi: ExtensionAPI, decision: AskDecision): void {
	const entry: AskDecision = {
		question: decision.question,
		...(decision.answer !== undefined ? { answer: decision.answer } : {}),
	};
	pi.appendEntry?.("pi-ask", entry);
	pi.events?.emit?.(STATE_CHANGED_EVENT, { kind: "ask", question: decision.question });
}
