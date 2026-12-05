import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CONCURRENCY_CHOICES,
	DEFAULT_CONCURRENCY,
	maxConcurrency,
	parseConcurrency,
	poolPath,
	setMaxConcurrency,
} from "../extensions/subagent/config.ts";
import { AsyncBatch, planAsync, type AsyncTaskSpec, type Launch } from "../extensions/subagent/async.ts";
import { ResultMailbox } from "../extensions/subagent/mailbox.ts";
import { SubagentStatus, statusView } from "../extensions/subagent/status.ts";
import { type AgentResult, batchConcurrency } from "../extensions/subagent/runner.ts";

const spec = (id: string, dependsOn: string[] = []): AsyncTaskSpec => ({
	id,
	agent: "scout",
	task: `task ${id}`,
	...(dependsOn.length ? { dependsOn } : {}),
});

const result = (task: string, status: AgentResult["status"] = "completed"): AgentResult => ({
	agent: "scout",
	model: undefined,
	task,
	status,
	output: `out:${task}`,
	error: undefined,
	toolCalls: 0,
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
	durationMs: 5,
	exitCode: 0,
});

const settleAfter =
	(ms: number): Launch =>
	(item) => ({
		done: new Promise<AgentResult>((resolve) => setTimeout(() => resolve(result(item.task)), ms)),
	});

test("async: dependency plan orders prerequisites first", () => {
	assert.deepEqual(planAsync([spec("c", ["a", "b"]), spec("a"), spec("b", ["a"])]), ["a", "b", "c"]);
});

test("async: bad graphs are rejected", () => {
	assert.throws(() => planAsync([spec("a"), spec("a")]), /Duplicate/);
	assert.throws(() => planAsync([spec("a", ["ghost"])]), /unknown task/);
	assert.throws(() => planAsync([spec("a", ["b"]), spec("b", ["a"])]), /cycle/);
});

test("async: start returns before any task settles", () => {
	const started = Date.now();
	const batch = new AsyncBatch([spec("a"), spec("b")], settleAfter(200), () => undefined);
	const handles = batch.start();
	assert.ok(Date.now() - started < 50);
	assert.deepEqual(handles.map((handle) => handle.id), ["a", "b"]);
	batch.cancel();
});

test("async: the pool never exceeds its size", async () => {
	let live = 0;
	let peak = 0;
	const launch: Launch = (item) => ({
		done: new Promise<AgentResult>((resolve) => {
			live += 1;
			peak = Math.max(peak, live);
			setTimeout(() => {
				live -= 1;
				resolve(result(item.task));
			}, 20);
		}),
	});
	const batch = new AsyncBatch(["a", "b", "c", "d", "e"].map((id) => spec(id)), launch, () => undefined, 2);
	batch.start();
	await batch.settled();
	assert.equal(peak, 2);
});

test("async: a dependent starts only after its prerequisite settles", async () => {
	const starts: string[] = [];
	const launch: Launch = (item) => {
		starts.push(item.id);
		return { done: new Promise<AgentResult>((resolve) => setTimeout(() => resolve(result(item.task)), 30)) };
	};
	const batch = new AsyncBatch([spec("a"), spec("b", ["a"]), spec("c")], launch, () => undefined, 4);
	batch.start();
	assert.deepEqual(starts, ["a", "c"]);
	await batch.settled();
	assert.deepEqual(starts, ["a", "c", "b"]);
});

test("async: cancel aborts running tasks", async () => {
	const seen: AbortSignal[] = [];
	const launch: Launch = (_item, signal) => {
		seen.push(signal);
		return {
			done: new Promise<AgentResult>((resolve) => {
				signal.addEventListener("abort", () => resolve(result("x", "aborted")), { once: true });
			}),
		};
	};
	const batch = new AsyncBatch([spec("a"), spec("b")], launch, () => undefined);
	batch.start();
	batch.cancel();
	await batch.settled();
	assert.ok(seen.every((signal) => signal.aborted));
});

test("mailbox: a burst becomes one delivery", async () => {
	const delivered: Array<{ count: number; text: string }> = [];
	const mailbox = new ResultMailbox((text, count) => delivered.push({ count, text }), 20);
	mailbox.push({ spec: spec("a"), result: result("task a") });
	mailbox.push({ spec: spec("b"), result: result("task b") });
	assert.equal(delivered.length, 0);
	await new Promise((resolve) => setTimeout(resolve, 60));
	assert.equal(delivered.length, 1);
	assert.equal(delivered[0]?.count, 2);
	assert.match(delivered[0]?.text ?? "", /\[a\]/);
	assert.equal(mailbox.size, 0);
});

test("mailbox: flush sends immediately and only once", () => {
	const delivered: string[] = [];
	const mailbox = new ResultMailbox((message) => delivered.push(message), 1_000);
	mailbox.push({ spec: spec("a"), result: result("task a") });
	mailbox.flush();
	mailbox.flush();
	assert.equal(delivered.length, 1);
});

test("status: counts queued, running, and done", () => {
	const view = statusView([
		{ id: "a", agent: "scout", status: "done" },
		{ id: "b", agent: "scout", status: "running" },
		{ id: "c", agent: "scout", status: "queued" },
	]);
	assert.equal(view.text, "◆ subagents 1/3 done · 1 running · 1 queued");
	assert.equal(view.lines?.length, 3);
});

test("status: clears when nothing is active", () => {
	assert.deepEqual(statusView([{ id: "a", agent: "scout", status: "done" }]), {
		text: undefined,
		lines: undefined,
	});
});

test("status: a sink that throws does not break delegation", () => {
	const status = new SubagentStatus({
		setStatus: () => {
			throw new Error("no ui");
		},
		setWidget: () => undefined,
	});
	assert.doesNotThrow(() => status.render([{ id: "a", agent: "scout", status: "running" }]));
});

test("cap: defaults to 4 and round-trips every allowed value", () => {
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "subagent-pool-"));
	try {
		assert.equal(DEFAULT_CONCURRENCY, 4);
		assert.deepEqual([...CONCURRENCY_CHOICES], [4, 8, 16, 32]);
		assert.equal(maxConcurrency(), 4);
		for (const value of CONCURRENCY_CHOICES) {
			setMaxConcurrency(value);
			assert.equal(maxConcurrency(), value);
		}
		writeFileSync(poolPath(), JSON.stringify({ maxConcurrency: 5 }));
		assert.equal(maxConcurrency(), 4);
		assert.equal(parseConcurrency("8"), 8);
		assert.equal(parseConcurrency("7"), undefined);
	} finally {
		process.env.PI_CODING_AGENT_DIR = previous;
	}
});

test("cap: read-only fan-out follows the cap, writers serialize", () => {
	assert.equal(batchConcurrency([spec("a"), spec("b"), spec("c")], 4), 3);
	assert.equal(batchConcurrency(Array.from({ length: 10 }, () => spec("a")), 8), 8);
	assert.equal(batchConcurrency([{ agent: "scout", task: "t" }, { agent: "worker", task: "t" }], 32), 1);
});
