import test from "node:test";
import assert from "node:assert/strict";
import { applyTodoAction, type TodoState } from "../extensions/shared/todo-reducer.ts";

test("todo-reducer: add, start, toggle, done auto-clear, and reset nextTodoId", () => {
	const state: TodoState = { todos: [], nextTodoId: 1 };

	const emptyAdd = applyTodoAction(state, { action: "add", items: [{ text: "   " }] });
	assert.equal(emptyAdd.ok, false);
	assert.equal(state.todos.length, 0);

	const added = applyTodoAction(state, {
		action: "add",
		phase: "Build",
		items: [{ text: "Step one" }, { text: "Step two", phase: "Test" }],
	});
	assert.equal(added.ok, true);
	assert.equal(added.added, 2);
	assert.deepEqual(
		state.todos.map((t) => [t.id, t.text, t.phase, t.status]),
		[
			[1, "Step one", "Build", "pending"],
			[2, "Step two", "Test", "pending"],
		],
	);

	// Toggle cycles pending -> in_progress -> done.
	applyTodoAction(state, { action: "toggle", id: 1 });
	assert.equal(state.todos[0].status, "in_progress");

	// Starting #2 returns #1 to pending.
	applyTodoAction(state, { action: "start", id: 2 });
	assert.equal(state.todos[0].status, "pending");
	assert.equal(state.todos[1].status, "in_progress");

	// Completing both clears list and resets nextTodoId to 1.
	const d1 = applyTodoAction(state, { action: "done", id: 1 });
	assert.equal(d1.cleared, false);
	const d2 = applyTodoAction(state, { action: "done", id: 2 });
	assert.equal(d2.cleared, true);
	assert.equal(state.todos.length, 0);
	assert.equal(state.nextTodoId, 1);
});

test("todo-reducer: removing the last pending todo resets nextTodoId", () => {
	const state: TodoState = { todos: [], nextTodoId: 1 };
	applyTodoAction(state, { action: "add", text: "Only item" });
	assert.equal(state.nextTodoId, 2);
	applyTodoAction(state, { action: "remove", id: 1 });
	assert.equal(state.todos.length, 0);
	assert.equal(state.nextTodoId, 1);
});
