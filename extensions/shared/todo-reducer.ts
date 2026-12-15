export type TodoStatus = "pending" | "in_progress" | "done";

export interface TodoItem {
	id: number;
	text: string;
	status: TodoStatus;
	phase: string;
	dependsOn?: number[];
}

/**
 * Active todos stay here until every item is done; completed items move to
 * `archived` and `nextTodoId` never goes back, so a session never reuses an id.
 */
export interface TodoState {
	todos: TodoItem[];
	archived: TodoItem[];
	nextTodoId: number;
}

export interface TodoAddItem {
	text: string;
	phase: string;
	dependsOn?: number[];
}

/** Append-only journal record of one mutation. Parse leaves nothing to defaults. */
export type TodoEvent =
	| { action: "add"; items: TodoAddItem[] }
	| { action: "update"; id: number; text?: string; phase?: string; dependsOn?: number[] }
	| { action: "start"; id: number }
	| { action: "done"; id: number }
	| { action: "toggle"; id: number }
	| { action: "remove"; id: number }
	| { action: "clear" };

export interface TodoActionInput {
	action: string;
	id?: number | string;
	text?: string;
	phase?: string;
	dependsOn?: unknown;
	items?: Array<{ text?: unknown; phase?: unknown; dependsOn?: unknown }>;
}

export interface TodoMutationResult {
	ok: boolean;
	changed: boolean;
	archived: boolean;
	added?: number;
	todo?: TodoItem;
	error?: string;
	/** Present only when state changed; write it to the session unchanged. */
	event?: TodoEvent;
}

/** Whole-list entry written before the journal; read-only compatibility shape. */
export interface TodoSnapshot {
	todos: readonly TodoItem[];
	archived?: readonly TodoItem[];
	nextId: number;
}

export const DEFAULT_PHASE = "Tasks";

export function emptyTodoState(): TodoState {
	return { todos: [], archived: [], nextTodoId: 1 };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimmedPhase(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const phase = raw.trim();
	return phase.length > 0 ? phase : undefined;
}

function parseTodoId(raw: unknown): number | undefined {
	if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) return raw;
	if (typeof raw === "string" && /^\d+$/.test(raw)) {
		const id = Number(raw);
		return Number.isSafeInteger(id) && id > 0 ? id : undefined;
	}
	return undefined;
}

function parseDependsOn(raw: unknown): { ids?: number[]; error?: string } {
	if (raw === undefined || raw === null) return {};
	if (!Array.isArray(raw)) return { error: "dependsOn must be a list of todo ids" };
	const ids: number[] = [];
	for (const value of raw) {
		const id = parseTodoId(value);
		if (id === undefined) return { error: "dependsOn must be a list of todo ids" };
		if (!ids.includes(id)) ids.push(id);
	}
	return { ids };
}

/** Turn a loose tool or command payload into a journal event, resolving every default. */
export function parseTodoEvent(
	input: TodoActionInput,
	defaultPhase: string = DEFAULT_PHASE,
): { event: TodoEvent } | { error: string } {
	switch (input.action) {
		case "clear":
			return { event: { action: "clear" } };

		case "add": {
			const phase = trimmedPhase(input.phase) ?? defaultPhase;
			const rawItems: Array<{ text?: unknown; phase?: unknown; dependsOn?: unknown }> =
				Array.isArray(input.items) && input.items.length > 0
					? input.items
					: [{ text: input.text, phase: input.phase, dependsOn: input.dependsOn }];
			const items: TodoAddItem[] = [];
			for (const raw of rawItems) {
				if (!isRecord(raw)) continue;
				const text = typeof raw.text === "string" ? raw.text.trim() : "";
				if (!text) continue;
				const deps = parseDependsOn(raw.dependsOn);
				if (deps.error) return { error: deps.error };
				const dependsOn = deps.ids && deps.ids.length > 0 ? deps.ids : undefined;
				items.push({ text, phase: trimmedPhase(raw.phase) ?? phase, ...(dependsOn ? { dependsOn } : {}) });
			}
			if (items.length === 0) return { error: "todo text must be non-empty" };
			return { event: { action: "add", items } };
		}

		case "update": {
			const id = parseTodoId(input.id);
			if (id === undefined) return { error: "id required" };
			const text = typeof input.text === "string" ? input.text.trim() : "";
			const phase = trimmedPhase(input.phase);
			const deps = parseDependsOn(input.dependsOn);
			if (deps.error) return { error: deps.error };
			if (!text && !phase && deps.ids === undefined) return { error: "update needs text, phase, or dependsOn" };
			return {
				event: {
					action: "update",
					id,
					...(text ? { text } : {}),
					...(phase ? { phase } : {}),
					...(deps.ids !== undefined ? { dependsOn: deps.ids } : {}),
				},
			};
		}

		case "start":
		case "done":
		case "toggle":
		case "remove": {
			const id = parseTodoId(input.id);
			if (id === undefined) return { error: "id required" };
			return { event: { action: input.action, id } };
		}

		default:
			return { error: `unknown action "${input.action}"` };
	}
}

function isTodoDone(state: TodoState, id: number): boolean {
	const active = state.todos.find((todo) => todo.id === id);
	if (active) return active.status === "done";
	return state.archived.some((todo) => todo.id === id);
}

export function blockingTodoIds(state: TodoState, todo: TodoItem): number[] {
	return (todo.dependsOn ?? []).filter((id) => !isTodoDone(state, id));
}

function knownTodo(state: TodoState, id: number): boolean {
	return state.todos.some((todo) => todo.id === id) || state.archived.some((todo) => todo.id === id);
}

function closesCycle(state: TodoState, id: number, deps: readonly number[]): boolean {
	const edges = new Map<number, readonly number[]>();
	for (const todo of state.todos) edges.set(todo.id, todo.id === id ? deps : (todo.dependsOn ?? []));
	const seen = new Set<number>();
	const stack = [...deps];
	while (stack.length > 0) {
		const next = stack.pop() as number;
		if (next === id) return true;
		if (seen.has(next)) continue;
		seen.add(next);
		stack.push(...(edges.get(next) ?? []));
	}
	return false;
}

/** Move a fully done list to history. `nextTodoId` stays, so ids are never reused. */
export function archiveCompleted(state: TodoState): boolean {
	if (state.todos.length === 0) return false;
	if (state.todos.some((todo) => todo.status !== "done")) return false;
	state.archived.push(...state.todos);
	state.todos = [];
	return true;
}

/** Adapter for branches written before the journal, where one entry held the whole list. */
export function applyLegacySnapshot(state: TodoState, snapshot: TodoSnapshot): void {
	state.todos = snapshot.todos.map((todo) => ({ ...todo }));
	state.archived = (snapshot.archived ?? []).map((todo) => ({ ...todo }));
	const highest = [...state.todos, ...state.archived].reduce((max, todo) => Math.max(max, todo.id), 0);
	state.nextTodoId = Math.max(1, snapshot.nextId, highest + 1);
}

/**
 * Pure state machine for one journal event. Shared by the `todo` tool, `/todos`,
 * and branch replay, so a session and its replay cannot drift.
 */
export function applyTodoEvent(state: TodoState, event: TodoEvent): TodoMutationResult {
	switch (event.action) {
		case "clear": {
			const active = state.todos.length;
			const completed = state.todos.filter((todo) => todo.status === "done");
			if (active === 0) return { ok: true, changed: false, archived: false };
			state.archived.push(...completed);
			state.todos = [];
			return { ok: true, changed: true, archived: completed.length > 0, event };
		}

		case "add": {
			for (const item of event.items) {
				for (const id of item.dependsOn ?? []) {
					if (!knownTodo(state, id)) {
						return { ok: false, changed: false, archived: false, error: `depends on unknown todo #${id}` };
					}
				}
			}
			const added: TodoItem[] = [];
			for (const item of event.items) {
				const todo: TodoItem = {
					id: state.nextTodoId++,
					text: item.text,
					status: "pending",
					phase: item.phase,
					...(item.dependsOn && item.dependsOn.length > 0 ? { dependsOn: [...item.dependsOn] } : {}),
				};
				state.todos.push(todo);
				added.push(todo);
			}
			return {
				ok: true,
				changed: true,
				archived: false,
				added: added.length,
				todo: added[added.length - 1],
				event,
			};
		}

		case "update": {
			const todo = state.todos.find((item) => item.id === event.id);
			if (!todo) return { ok: false, changed: false, archived: false, error: `#${event.id} not found` };
			if (event.dependsOn) {
				if (event.dependsOn.includes(event.id)) {
					return { ok: false, changed: false, archived: false, error: `#${event.id} cannot depend on itself` };
				}
				for (const id of event.dependsOn) {
					if (!knownTodo(state, id)) {
						return { ok: false, changed: false, archived: false, error: `depends on unknown todo #${id}` };
					}
				}
				if (closesCycle(state, event.id, event.dependsOn)) {
					return { ok: false, changed: false, archived: false, error: `#${event.id} would depend on itself` };
				}
			}
			let changed = false;
			if (event.text !== undefined && event.text !== todo.text) {
				todo.text = event.text;
				changed = true;
			}
			if (event.phase !== undefined && event.phase !== todo.phase) {
				todo.phase = event.phase;
				changed = true;
			}
			if (event.dependsOn !== undefined) {
				const before = (todo.dependsOn ?? []).join(",");
				if (event.dependsOn.length > 0) todo.dependsOn = [...event.dependsOn];
				else delete todo.dependsOn;
				if ((todo.dependsOn ?? []).join(",") !== before) changed = true;
			}
			if (!changed) return { ok: true, changed: false, archived: false, todo };
			return { ok: true, changed: true, archived: false, todo, event };
		}

		case "start": {
			const todo = state.todos.find((item) => item.id === event.id);
			if (!todo) return { ok: false, changed: false, archived: false, error: `#${event.id} not found` };
			const blockedBy = blockingTodoIds(state, todo);
			if (blockedBy.length > 0) return { ok: false, changed: false, archived: false, error: blocked(todo.id, blockedBy) };
			let changed = todo.status !== "in_progress";
			for (const item of state.todos) {
				if (item.status === "in_progress" && item.id !== todo.id) {
					item.status = "pending";
					changed = true;
				}
			}
			todo.status = "in_progress";
			return changed
				? { ok: true, changed: true, archived: false, todo, event }
				: { ok: true, changed: false, archived: false, todo };
		}

		case "done": {
			const todo = state.todos.find((item) => item.id === event.id);
			if (!todo) return { ok: false, changed: false, archived: false, error: `#${event.id} not found` };
			if (todo.status === "done") return { ok: true, changed: false, archived: false, todo };
			todo.status = "done";
			return { ok: true, changed: true, archived: archiveCompleted(state), todo, event };
		}

		case "toggle": {
			const todo = state.todos.find((item) => item.id === event.id);
			if (!todo) return { ok: false, changed: false, archived: false, error: `#${event.id} not found` };
			if (todo.status === "pending") {
				const blockedBy = blockingTodoIds(state, todo);
				if (blockedBy.length > 0) {
					return { ok: false, changed: false, archived: false, error: blocked(todo.id, blockedBy) };
				}
				for (const item of state.todos) {
					if (item.status === "in_progress" && item.id !== todo.id) item.status = "pending";
				}
				todo.status = "in_progress";
				return { ok: true, changed: true, archived: false, todo, event };
			}
			if (todo.status === "in_progress") {
				todo.status = "done";
				return { ok: true, changed: true, archived: archiveCompleted(state), todo, event };
			}
			todo.status = "pending";
			return { ok: true, changed: true, archived: false, todo, event };
		}

		case "remove": {
			const index = state.todos.findIndex((item) => item.id === event.id);
			if (index < 0) return { ok: false, changed: false, archived: false, error: `#${event.id} not found` };
			const [todo] = state.todos.splice(index, 1);
			return { ok: true, changed: true, archived: false, todo, event };
		}

		default:
			return { ok: false, changed: false, archived: false, error: `unknown event "${(event as { action: string }).action}"` };
	}
}

function blocked(id: number, blockedBy: readonly number[]): string {
	return `#${id} is blocked by ${blockedBy.map((dep) => `#${dep}`).join(", ")}`;
}

/** Boundary helper for loose tool and command payloads: parse, then apply. */
export function applyTodoAction(
	state: TodoState,
	input: TodoActionInput,
	defaultPhase: string = DEFAULT_PHASE,
): TodoMutationResult {
	const parsed = parseTodoEvent(input, defaultPhase);
	if ("error" in parsed) return { ok: false, changed: false, archived: false, error: parsed.error };
	return applyTodoEvent(state, parsed.event);
}

/** Rebuild state from a journal. Mutates and returns `base`. */
export function foldTodoEvents(events: readonly TodoEvent[], base: TodoState = emptyTodoState()): TodoState {
	for (const event of events) applyTodoEvent(base, event);
	return base;
}
