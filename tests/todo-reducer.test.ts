import test from "node:test";
import assert from "node:assert/strict";
import {
	applyLegacySnapshot,
	applyTodoAction,
	emptyTodoState,
	foldTodoEvents,
	type TodoEvent,
	type TodoState,
} from "../extensions/shared/todo-reducer.ts";

function ids(state: TodoState): number[] {
	return state.todos.map((todo) => todo.id);
}

test("todo-reducer: add, start, toggle, and done archive instead of wiping history", () => {
	const state = emptyTodoState();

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

	const first = applyTodoAction(state, { action: "done", id: 1 });
	assert.equal(first.archived, false);
	assert.deepEqual(ids(state), [1, 2]);

	// The last done item moves the whole list to history, and ids keep counting up.
	const second = applyTodoAction(state, { action: "done", id: 2 });
	assert.equal(second.archived, true);
	assert.equal(state.todos.length, 0);
	assert.deepEqual(
		state.archived.map((todo) => todo.id),
		[1, 2],
	);
	assert.equal(state.nextTodoId, 3);
	assert.equal(applyTodoAction(state, { action: "add", text: "Step three" }).todo?.id, 3);
});

test("todo-reducer: remove drops one item and never recycles its id", () => {
	const state = emptyTodoState();
	applyTodoAction(state, { action: "add", text: "Only item" });
	applyTodoAction(state, { action: "add", text: "Second item" });
	assert.equal(state.nextTodoId, 3);

	const removed = applyTodoAction(state, { action: "remove", id: 1 });
	assert.equal(removed.ok, true);
	assert.deepEqual(ids(state), [2]);
	assert.equal(state.nextTodoId, 3);
	assert.equal(applyTodoAction(state, { action: "add", text: "Third item" }).todo?.id, 3);

	// Removing the last item keeps the counter, so a stale id never names a new task.
	applyTodoAction(state, { action: "remove", id: 2 });
	applyTodoAction(state, { action: "remove", id: 3 });
	assert.equal(state.todos.length, 0);
	assert.equal(state.nextTodoId, 4);
	assert.equal(applyTodoAction(state, { action: "add", text: "Fourth item" }).todo?.id, 4);
});

test("todo-reducer: clear archives completed items and keeps nextTodoId", () => {
	const state = emptyTodoState();
	applyTodoAction(state, { action: "add", items: [{ text: "Done one" }, { text: "Pending one" }] });
	applyTodoAction(state, { action: "done", id: 1 });

	const cleared = applyTodoAction(state, { action: "clear" });
	assert.equal(cleared.changed, true);
	assert.equal(cleared.archived, true);
	assert.equal(state.todos.length, 0);
	assert.deepEqual(
		state.archived.map((todo) => todo.id),
		[1],
	);
	assert.equal(state.nextTodoId, 3);

	const noop = applyTodoAction(state, { action: "clear" });
	assert.equal(noop.changed, false);
	assert.equal(noop.event, undefined);
});

test("todo-reducer: update with no text, phase, or dependsOn is rejected", () => {
	const state = emptyTodoState();
	applyTodoAction(state, { action: "add", text: "Keep me" });

	const noop = applyTodoAction(state, { action: "update", id: 1 });
	assert.equal(noop.ok, false);
	assert.equal(noop.changed, false);
	assert.equal(noop.event, undefined);
	assert.match(noop.error ?? "", /update needs/);

	const sameText = applyTodoAction(state, { action: "update", id: 1, text: "Keep me" });
	assert.equal(sameText.ok, true);
	assert.equal(sameText.changed, false);
	assert.equal(sameText.event, undefined);

	assert.equal(applyTodoAction(state, { action: "update", id: 1, text: "Rename me" }).changed, true);
	assert.equal(state.todos[0].text, "Rename me");
});

test("todo-reducer: dependsOn blocks start until every dependency is done", () => {
	const state = emptyTodoState();
	applyTodoAction(state, { action: "add", text: "Schema first" });
	applyTodoAction(state, { action: "add", text: "Handler second" });

	assert.equal(applyTodoAction(state, { action: "update", id: 2, dependsOn: [1] }).ok, true);
	const blocked = applyTodoAction(state, { action: "start", id: 2 });
	assert.equal(blocked.ok, false);
	assert.equal(blocked.changed, false);
	assert.match(blocked.error ?? "", /#2 is blocked by #1/);
	assert.equal(applyTodoAction(state, { action: "toggle", id: 2 }).ok, false);

	applyTodoAction(state, { action: "done", id: 1 });
	assert.equal(applyTodoAction(state, { action: "start", id: 2 }).ok, true);
});

test("todo-reducer: dependsOn rejects unknown ids, self references, and cycles", () => {
	const state = emptyTodoState();
	applyTodoAction(state, { action: "add", items: [{ text: "One" }, { text: "Two" }] });

	assert.match(applyTodoAction(state, { action: "add", text: "Ghost", dependsOn: [99] }).error ?? "", /unknown todo #99/);
	assert.equal(state.todos.length, 2);

	assert.match(applyTodoAction(state, { action: "update", id: 1, dependsOn: [1] }).error ?? "", /cannot depend on itself/);

	assert.equal(applyTodoAction(state, { action: "update", id: 1, dependsOn: [2] }).ok, true);
	assert.match(applyTodoAction(state, { action: "update", id: 2, dependsOn: [1] }).error ?? "", /would depend on itself/);
	assert.equal(state.todos[1].dependsOn, undefined);
});

test("todo-reducer: at most one item is in_progress", () => {
	const state = emptyTodoState();
	applyTodoAction(state, { action: "add", items: [{ text: "One" }, { text: "Two" }] });
	applyTodoAction(state, { action: "start", id: 1 });
	applyTodoAction(state, { action: "start", id: 2 });
	assert.deepEqual(
		state.todos.map((todo) => todo.status),
		["pending", "in_progress"],
	);
});

test("todo-reducer: folding journal events replays the same state as the live run", () => {
	const state = emptyTodoState();
	const journal: TodoEvent[] = [];
	const run = (input: Parameters<typeof applyTodoAction>[1]) => {
		const result = applyTodoAction(state, input);
		if (result.event) journal.push(result.event);
		return result;
	};

	run({ action: "add", items: [{ text: "Plan" }, { text: "Build", phase: "Code" }] });
	run({ action: "update", id: 2, dependsOn: [1] });
	run({ action: "done", id: 1 });
	run({ action: "start", id: 2 });
	run({ action: "add", text: "Review" });
	run({ action: "update", id: 3, text: "Review the diff" });
	run({ action: "done", id: 2 });

	assert.deepEqual(foldTodoEvents(journal), state);
	// Folding is deterministic: a second replay agrees, and the journal is append-only.
	assert.deepEqual(foldTodoEvents(journal), foldTodoEvents(journal));
	assert.equal(journal.length, 7);
});

test("todo-reducer: legacy whole-list snapshots load and never hand out a used id", () => {
	const state = emptyTodoState();
	applyLegacySnapshot(state, {
		todos: [{ id: 3, text: "Old task", status: "pending", phase: "Tasks" }],
		nextId: 1,
	});

	assert.deepEqual(ids(state), [3]);
	assert.equal(state.nextTodoId, 4);
	assert.equal(applyTodoAction(state, { action: "add", text: "New task" }).todo?.id, 4);
});
