export type TodoStatus = "pending" | "in_progress" | "done";

export interface TodoItem {
	id: number;
	text: string;
	status: TodoStatus;
	phase: string;
}

export interface TodoState {
	todos: TodoItem[];
	nextTodoId: number;
}

export interface TodoActionInput {
	action: string;
	id?: number | string;
	text?: string;
	phase?: string;
	items?: Array<{ text?: unknown; phase?: unknown }>;
}

export interface TodoMutationResult {
	ok: boolean;
	changed: boolean;
	cleared: boolean;
	added?: number;
	todo?: TodoItem;
	error?: string;
}

export function clearCompletedTodos(target: TodoState): boolean {
	if (target.todos.length === 0) {
		target.nextTodoId = 1;
		return false;
	}
	if (target.todos.some((todo) => todo.status !== "done")) return false;
	target.todos = [];
	target.nextTodoId = 1;
	return true;
}

function parseTodoId(raw: number | string | undefined): number | undefined {
	if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) return raw;
	if (typeof raw === "string" && /^\d+$/.test(raw)) {
		const id = Number(raw);
		return Number.isSafeInteger(id) && id > 0 ? id : undefined;
	}
	return undefined;
}

/**
 * Pure reducer for todo mutations. Shared by both the `todo` tool / `/todos`
 * command and `session-state.ts` (for codemode nested call replay) so state
 * transitions cannot drift.
 */
export function applyTodoAction(
	state: TodoState,
	input: TodoActionInput,
	defaultPhase = "Tasks",
): TodoMutationResult {
	const action = input.action;

	if (action === "clear") {
		const changed = state.todos.length > 0 || state.nextTodoId !== 1;
		state.todos = [];
		state.nextTodoId = 1;
		return { ok: true, changed, cleared: true };
	}

	if (action === "add") {
		const phase = typeof input.phase === "string" ? input.phase.trim() : "";
		const rawItems = Array.isArray(input.items) && input.items.length > 0
			? input.items
			: typeof input.text === "string"
				? [{ text: input.text, phase: input.phase }]
				: [];
		if (rawItems.length === 0) {
			return { ok: false, changed: false, cleared: false, error: "text or items required" };
		}
		let added = 0;
		let lastTodo: TodoItem | undefined;
		for (const item of rawItems) {
			if (!item || typeof item !== "object" || typeof item.text !== "string") continue;
			const text = item.text.trim();
			if (!text) continue;
			const itemPhase =
				typeof item.phase === "string" && item.phase.trim()
					? item.phase.trim()
					: phase || defaultPhase;
			lastTodo = {
				id: state.nextTodoId++,
				text,
				status: "pending",
				phase: itemPhase,
			};
			state.todos.push(lastTodo);
			added++;
		}
		if (added === 0) {
			return { ok: false, changed: false, cleared: false, error: "text or items must be non-empty" };
		}
		return { ok: true, changed: true, cleared: false, added, todo: lastTodo };
	}

	const id = parseTodoId(input.id);
	if (id === undefined) {
		return { ok: false, changed: false, cleared: false, error: "id required" };
	}
	const todo = state.todos.find((item) => item.id === id);
	if (!todo) {
		return { ok: false, changed: false, cleared: false, error: `#${id} not found` };
	}

	if (action === "start") {
		for (const item of state.todos) {
			if (item.status === "in_progress" && item.id !== id) item.status = "pending";
		}
		todo.status = "in_progress";
		return { ok: true, changed: true, cleared: false, todo };
	}

	if (action === "done") {
		todo.status = "done";
		const cleared = clearCompletedTodos(state);
		return { ok: true, changed: true, cleared, todo };
	}

	if (action === "toggle") {
		if (todo.status === "pending") {
			for (const item of state.todos) {
				if (item.status === "in_progress" && item.id !== id) item.status = "pending";
			}
			todo.status = "in_progress";
			return { ok: true, changed: true, cleared: false, todo };
		}
		if (todo.status === "in_progress") {
			todo.status = "done";
			const cleared = clearCompletedTodos(state);
			return { ok: true, changed: true, cleared, todo };
		}
		todo.status = "pending";
		return { ok: true, changed: true, cleared: false, todo };
	}

	if (action === "remove") {
		state.todos = state.todos.filter((item) => item.id !== id);
		const cleared = clearCompletedTodos(state);
		return { ok: true, changed: true, cleared, todo };
	}

	if (action === "update") {
		let changed = false;
		if (typeof input.text === "string" && input.text.trim()) {
			todo.text = input.text.trim();
			changed = true;
		}
		if (typeof input.phase === "string" && input.phase.trim()) {
			todo.phase = input.phase.trim();
			changed = true;
		}
		return { ok: true, changed, cleared: false, todo };
	}

	return { ok: false, changed: false, cleared: false, error: `unknown action "${action}"` };
}
