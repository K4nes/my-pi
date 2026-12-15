import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
	checkOutputSchema,
	clipTaskOutput,
	inlineBudget,
	writeArtifact,
} from "../extensions/subagent/artifacts.ts";
import { BudgetGovernor, formatSpend, messageSpend } from "../extensions/subagent/budget.ts";
import subagentExtension from "../extensions/subagent/index.ts";
import {
	GIT_RESOURCE,
	LockAbortedError,
	READ_RESOURCE,
	ResourceScheduler,
	WRITE_RESOURCE,
} from "../extensions/subagent/scheduler.ts";
import { withWorktree } from "../extensions/subagent/worktree.ts";
import {
	CONCURRENCY_CHOICES,
	DEFAULT_CONCURRENCY,
	maxConcurrency,
	parseConcurrency,
	poolPath,
	setMaxConcurrency,
} from "../extensions/subagent/config.ts";
import {
	AsyncBatch,
	type AsyncTaskSpec,
	type Launch,
	backoffMs,
	clampRetries,
	formatSettleLine,
	nextReady,
	parseAsyncSpec,
	planAsync,
} from "../extensions/subagent/async.ts";
import {
	batchLimitError,
	delegateResourceOptions,
	dispatchGate,
	resolveInvocation,
	resolvePermissionMode,
} from "../extensions/subagent/invocation.ts";
import { childArgs } from "../extensions/subagent/runner.ts";
import { createInProcessLaunch } from "../extensions/subagent/inprocess.ts";
import { ResultMailbox } from "../extensions/subagent/mailbox.ts";
import { BatchRegistry, newBatchId, readUnfinishedJournals } from "../extensions/subagent/registry-batches.ts";
import { BatchStatusBoard, statusView } from "../extensions/subagent/status.ts";
import { type AgentResult, batchConcurrency, formatResult } from "../extensions/subagent/runner.ts";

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

test("async: a cancelled batch never starts its dependents", async () => {
	const starts: string[] = [];
	const launch: Launch = (item, signal) => {
		starts.push(item.id);
		return {
			done: new Promise<AgentResult>((resolve) => {
				signal.addEventListener("abort", () => resolve(result(item.task, "aborted")), { once: true });
			}),
		};
	};
	const batch = new AsyncBatch([spec("a"), spec("b", ["a"])], launch, () => undefined, 1);
	batch.start();
	assert.deepEqual(starts, ["a"]);
	batch.cancel();
	await batch.settled();
	assert.deepEqual(starts, ["a"]);
	assert.deepEqual(
		batch.snapshot().map((task) => task.status),
		["done", "done"],
	);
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
	const board = new BatchStatusBoard({
		setStatus: () => {
			throw new Error("no ui");
		},
		setWidget: () => undefined,
	});
	assert.doesNotThrow(() => board.update("batch-a", [{ id: "a", agent: "scout", status: "running" }]));
});

test("status: overlapping batches keep separate slots and a shared widget", () => {
	const statuses = new Map<string, string | undefined>();
	const widgets = new Map<string, string[] | undefined>();
	const board = new BatchStatusBoard({
		setStatus: (key, text) => void statuses.set(key, text),
		setWidget: (key, lines) => void widgets.set(key, lines),
	});
	board.update("batch-a", [{ id: "a1", agent: "scout", status: "running" }]);
	board.update("batch-b", [
		{ id: "b1", agent: "planner", status: "running" },
		{ id: "b2", agent: "planner", status: "queued" },
	]);
	assert.equal(statuses.get("subagents:batch-a"), "◆ subagents 0/1 done · 1 running");
	assert.equal(statuses.get("subagents:batch-b"), "◆ subagents 0/2 done · 1 running · 1 queued");
	assert.ok(widgets.get("subagents")?.some((line) => line.includes("batch-a")));
	assert.ok(widgets.get("subagents")?.some((line) => line.includes("b2")));

	board.update("batch-a", [{ id: "a1", agent: "scout", status: "done" }]);
	assert.equal(statuses.get("subagents:batch-a"), undefined);
	assert.equal(statuses.get("subagents:batch-b"), "◆ subagents 0/2 done · 1 running · 1 queued");
	const remaining = widgets.get("subagents") ?? [];
	assert.ok(remaining.every((line) => !line.includes("a1")));
	assert.ok(remaining.some((line) => line.includes("b1")));

	board.clearAll();
	assert.equal(widgets.get("subagents"), undefined);
	assert.equal(board.size, 0);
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

test("async: a task without an id is rejected with a clean message", () => {
	const missing = parseAsyncSpec({ agent: "scout", task: "go" }, 0);
	assert.deepEqual(missing, { ok: false, error: "Task 1 needs a non-empty id in async mode." });
	assert.deepEqual(parseAsyncSpec({ agent: "scout", task: "go", id: "   " }, 1), {
		ok: false,
		error: "Task 2 needs a non-empty id in async mode.",
	});
	assert.deepEqual(parseAsyncSpec({ task: "go", id: "a" }, 0), { ok: false, error: "Task 1 needs an agent." });
	assert.deepEqual(parseAsyncSpec({ agent: "scout", id: "a" }, 0), { ok: false, error: "Task 1 needs a task." });
});

test("async: a valid spec is trimmed and keeps its dependencies", () => {
	assert.deepEqual(
		parseAsyncSpec({ agent: " scout ", task: " go ", id: " a ", dependsOn: [" b ", "", 3], context: "ctx" }, 0),
		{
			ok: true,
			spec: { id: "a", dependsOn: ["b"], agent: "scout", task: "go", context: "ctx" },
		},
	);
});

test("async: a writer batch opens a serial pool", async () => {
	const specs: AsyncTaskSpec[] = [
		{ id: "w1", agent: "worker", task: "one" },
		{ id: "w2", agent: "worker", task: "two" },
	];
	let live = 0;
	let peak = 0;
	const launch: Launch = (item) => ({
		done: new Promise<AgentResult>((resolve) => {
			live += 1;
			peak = Math.max(peak, live);
			setTimeout(() => {
				live -= 1;
				resolve(result(item.task));
			}, 10);
		}),
	});
	const concurrency = batchConcurrency(specs);
	assert.equal(concurrency, 1);
	const batch = new AsyncBatch(specs, launch, () => undefined, concurrency);
	batch.start();
	await batch.settled();
	assert.equal(peak, 1);
});

test("inprocess: a pre-aborted signal settles without a runtime or a prompt", async () => {
	const controller = new AbortController();
	controller.abort();
	const launch = createInProcessLaunch(
		{ getThinkingLevel: () => "medium" } as unknown as ExtensionAPI,
		{ cwd: process.cwd(), model: undefined } as unknown as ExtensionContext,
		{ runtime: new Promise<ModelRuntime>(() => undefined) },
	);
	const settled = await Promise.race([
		launch({ id: "a", agent: "scout", task: "do nothing" }, controller.signal).done,
		new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 2_000)),
	]);
	assert.notEqual(settled, "timeout");
	assert.equal((settled as AgentResult).status, "aborted");
});

test("mailbox: a throwing delivery never escapes flush", () => {
	const mailbox = new ResultMailbox(() => {
		throw new Error("host gone");
	}, 1_000);
	mailbox.push({ spec: spec("a"), result: result("task a") });
	assert.doesNotThrow(() => mailbox.flush());
	assert.equal(mailbox.size, 0);
	assert.doesNotThrow(() => mailbox.dispose());
});

const abortableLaunch =
	(seen: Map<string, AbortSignal>): Launch =>
	(item, signal) => {
		seen.set(item.id, signal);
		return {
			done: new Promise<AgentResult>((resolve) => {
				signal.addEventListener("abort", () => resolve(result(item.task, "aborted")), { once: true });
			}),
		};
	};

test("registry: overlapping batches journal and cancel independently", async () => {
	const runs = mkdtempSync(join(tmpdir(), "subagent-runs-"));
	const registry = new BatchRegistry({ runsDir: runs });
	const signals = new Map<string, AbortSignal>();
	const launch = abortableLaunch(signals);
	const mailbox = new ResultMailbox(() => undefined);
	const first = new AsyncBatch([spec("a")], launch, () => undefined);
	const second = new AsyncBatch([spec("b")], launch, () => undefined);
	const idA = newBatchId(1_700_000_000_000);
	const idB = newBatchId(1_700_000_001_000);
	assert.match(idA, /^batch-1700000000000-[a-z0-9]{1,5}$/);
	registry.register({ id: idA, cwd: "/repo/a", batch: first, mailbox });
	registry.register({ id: idB, cwd: "/repo/b", batch: second, mailbox });
	first.start();
	second.start();

	const started = readFileSync(join(runs, `${idA}.jsonl`), "utf8");
	assert.match(started, /"event":"batch_start"/);
	assert.match(started, /"cwd":"\/repo\/a"/);
	assert.equal(registry.list().length, 2);

	assert.equal(registry.cancel(idA), true);
	assert.equal(signals.get("a")?.aborted, true);
	assert.equal(signals.get("b")?.aborted, false);
	assert.match(readFileSync(join(runs, `${idA}.jsonl`), "utf8"), /"batch_cancelled"/);
	assert.doesNotMatch(readFileSync(join(runs, `${idB}.jsonl`), "utf8"), /"batch_cancelled"/);
	assert.equal(registry.get(idA)?.state, "cancelled");
	assert.equal(registry.get(idB)?.state, "running");

	await first.settled();
	registry.shutdown();
	await second.settled();
});

test("registry: shutdown flushes mailboxes and cancels every live batch", async () => {
	const runs = mkdtempSync(join(tmpdir(), "subagent-runs-"));
	const registry = new BatchRegistry({ runsDir: runs });
	const delivered: string[] = [];
	const mailbox = new ResultMailbox((text) => delivered.push(text), 5_000);
	const signals = new Map<string, AbortSignal>();
	const batch = new AsyncBatch([spec("a"), spec("b")], abortableLaunch(signals), () => undefined, 2);
	registry.register({ id: "batch-shutdown", cwd: "/repo", batch, mailbox });
	batch.start();
	mailbox.push({ spec: spec("a"), result: result("task a") });

	registry.shutdown();

	assert.equal(delivered.length, 1);
	assert.equal(mailbox.size, 0);
	assert.ok([...signals.values()].every((signal) => signal.aborted));
	assert.match(readFileSync(join(runs, "batch-shutdown.jsonl"), "utf8"), /"batch_cancelled"/);
	mailbox.push({ spec: spec("a"), result: result("task a") });
	assert.equal(mailbox.size, 0);
	await batch.settled();
});

test("registry: a settled batch journals task results before batch_done", async () => {
	const runs = mkdtempSync(join(tmpdir(), "subagent-runs-"));
	const registry = new BatchRegistry({ runsDir: runs });
	const batch = new AsyncBatch(
		[spec("a")],
		settleAfter(5),
		(run) => registry.settled("batch-done", run),
		2,
		(tasks) => registry.taskUpdate("batch-done", tasks),
	);
	registry.register({ id: "batch-done", cwd: "/repo", batch, mailbox: new ResultMailbox(() => undefined) });
	batch.start();
	await batch.settled();

	assert.equal(registry.get("batch-done")?.state, "done");
	const events = readFileSync(join(runs, "batch-done.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => (JSON.parse(line) as { event: string }).event);
	assert.deepEqual(events, ["batch_start", "task_update", "task_settled", "task_update", "batch_done"]);
	assert.deepEqual(readUnfinishedJournals(runs), []);
});

test("registry: an unfinished journal is reported once and then marked interrupted", () => {
	const runs = mkdtempSync(join(tmpdir(), "subagent-runs-"));
	const journal = (name: string, records: unknown[]) =>
		writeFileSync(join(runs, name), `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
	journal("batch-crash.jsonl", [
		{
			event: "batch_start",
			at: 1_700_000_000_000,
			batchId: "batch-crash",
			cwd: "/repo",
			tasks: [
				{ id: "a", agent: "scout" },
				{ id: "b", agent: "scout" },
			],
		},
		{ event: "task_settled", at: 1, batchId: "batch-crash", settled: { id: "a", agent: "scout", status: "completed" } },
	]);
	journal("batch-clean.jsonl", [
		{ event: "batch_start", at: 1, batchId: "batch-clean", cwd: "/repo", tasks: [] },
		{ event: "batch_done", at: 2, batchId: "batch-clean", done: 0 },
	]);

	assert.deepEqual(readUnfinishedJournals(runs), [
		{ batchId: "batch-crash", startedAt: 1_700_000_000_000, cwd: "/repo", tasks: 2, settled: 1 },
	]);
	assert.deepEqual(readUnfinishedJournals(runs), []);
	assert.match(readFileSync(join(runs, "batch-crash.jsonl"), "utf8"), /"interrupted"/);
	assert.match(readFileSync(join(runs, "batch-clean.jsonl"), "utf8"), /"batch_done"/);
});

const failingLaunch =
	(failed: (id: string) => boolean, outcome: AgentResult["status"] = "failed"): Launch =>
	(item) => ({
		done: new Promise<AgentResult>((resolve) =>
			setTimeout(() => resolve(result(item.task, failed(item.id) ? outcome : "completed")), 5),
		),
	});

const settledMap = (entries: Array<[string, AgentResult["status"]]>): Map<string, AgentResult> =>
	new Map(entries.map(([id, status]) => [id, result(`task ${id}`, status)]));

test("dag: a failed prerequisite marks its dependent skipped", () => {
	const plan = nextReady([spec("a"), spec("b", ["a"])], settledMap([["a", "failed"]]), new Set());
	assert.deepEqual(plan.queue, []);
	assert.deepEqual(plan.skip.map((entry) => entry.spec.id), ["b"]);
	assert.match(plan.skip[0]?.reason ?? "", /prerequisite a \(failed\) did not complete/);
});

test("dag: skips cascade to downstream dependents", () => {
	const plan = nextReady(
		[spec("a"), spec("b", ["a"]), spec("c", ["b"])],
		settledMap([
			["a", "timeout"],
			["b", "skipped"],
		]),
		new Set(),
	);
	assert.deepEqual(plan.skip.map((entry) => entry.spec.id), ["c"]);
	assert.match(plan.skip[0]?.reason ?? "", /prerequisite b \(skipped\)/);
});

test("dag: onFailure continue launches the dependent with the prerequisite report", () => {
	const plan = nextReady(
		[{ ...spec("b", ["a"]), onFailure: "continue", context: "parent context" }],
		settledMap([["a", "failed"]]),
		new Set(),
	);
	assert.deepEqual(plan.skip, []);
	assert.equal(plan.queue.length, 1);
	assert.match(plan.queue[0]?.context ?? "", /Prerequisite results:/);
	assert.match(plan.queue[0]?.context ?? "", /- a failed \(failed\)/);
	assert.match(plan.queue[0]?.context ?? "", /^parent context/);
});

test("dag: onFailure continue waits for a running prerequisite", () => {
	const plan = nextReady([{ ...spec("b", ["a"]), onFailure: "continue" }], new Map(), new Set(["a"]));
	assert.deepEqual(plan.queue, []);
	assert.deepEqual(plan.skip, []);
});

test("dag: a failed fail-fast task halts the batch", () => {
	const specWithPolicy = { ...spec("a"), onFailure: "fail-fast" as const };
	const plan = nextReady([specWithPolicy, spec("b")], settledMap([["a", "failed"]]), new Set());
	assert.deepEqual(plan.queue, []);
	assert.match(plan.halt ?? "", /task a did not complete/);
});

test("dag: a fail-fast dependent halts when its prerequisite fails", () => {
	const plan = nextReady(
		[spec("a"), { ...spec("b", ["a"]), onFailure: "fail-fast" }],
		settledMap([["a", "aborted"]]),
		new Set(),
	);
	assert.match(plan.halt ?? "", /prerequisite a did not complete/);
});

test("async: a failed prerequisite never launches its dependent", async () => {
	const launched: string[] = [];
	const runs: string[] = [];
	const batch = new AsyncBatch(
		[spec("a"), spec("b", ["a"]), spec("c", ["b"])],
		(item) => {
			launched.push(item.id);
			return failingLaunch((id) => id === "a")(item);
		},
		(run) => void runs.push(`${run.spec.id}:${run.result.status}`),
		4,
	);
	batch.start();
	await batch.settled();
	assert.deepEqual(launched, ["a"]);
	assert.deepEqual(runs, ["a:failed", "b:skipped", "c:skipped"]);
	assert.deepEqual(
		batch.snapshot().map((task) => task.outcome),
		["failed", "skipped", "skipped"],
	);
	assert.ok(
		batch.snapshot().every((task) => task.status === "done"),
		"every task settles, so the widget clears",
	);
});

test("async: onFailure continue runs the dependent after a failed prerequisite", async () => {
	const launched: string[] = [];
	let forwarded = "";
	const batch = new AsyncBatch(
		[spec("a"), { ...spec("b", ["a"]), onFailure: "continue" }],
		(item) => {
			launched.push(item.id);
			if (item.id === "b") forwarded = item.context ?? "";
			return failingLaunch((id) => id === "a")(item);
		},
		() => undefined,
		1,
	);
	batch.start();
	await batch.settled();
	assert.deepEqual(launched, ["a", "b"]);
	assert.match(forwarded, /- a failed \(failed\)/);
});

test("async: onFailure fail-fast stops the rest of the batch", async () => {
	const launched: string[] = [];
	const batch = new AsyncBatch(
		[{ ...spec("a"), onFailure: "fail-fast" }, spec("b")],
		(item) => {
			launched.push(item.id);
			return failingLaunch((id) => id === "a")(item);
		},
		() => undefined,
		1,
	);
	batch.start();
	await batch.settled();
	assert.deepEqual(launched, ["a"]);
	const [first, second] = batch.snapshot();
	assert.equal(first?.outcome, "failed");
	assert.equal(second?.outcome, "skipped");
	assert.match(second?.reason ?? "", /Fail-fast/);
});

test("async: retries a transient failure and marks the task retried", async () => {
	let calls = 0;
	const settledResults: AgentResult[] = [];
	const batch = new AsyncBatch(
		[{ ...spec("a"), retries: 2 }],
		(item) => ({
			done: new Promise<AgentResult>((resolve) =>
				setTimeout(() => {
					calls += 1;
					resolve(result(item.task, calls < 2 ? "failed" : "completed"));
				}, 1),
			),
		}),
		(run) => void settledResults.push(run.result),
		1,
		undefined,
		{ sleep: async () => undefined, backoffBaseMs: 1 },
	);
	batch.start();
	await batch.settled();
	assert.equal(calls, 2);
	assert.equal(settledResults.length, 1);
	assert.equal(settledResults[0]?.status, "completed");
	assert.equal(settledResults[0]?.attempts, 2);
	assert.equal(settledResults[0]?.retried, true);
	assert.equal(batch.snapshot()[0]?.attempts, 2);
});

test("async: a cancel is not retried", async () => {
	let calls = 0;
	const batch = new AsyncBatch(
		[{ ...spec("a"), retries: 3 }],
		(item) => ({
			done: new Promise<AgentResult>((resolve) =>
				setTimeout(() => {
					calls += 1;
					resolve(result(item.task, "aborted"));
				}, 1),
			),
		}),
		() => undefined,
		1,
		undefined,
		{ sleep: async () => undefined },
	);
	batch.start();
	await batch.settled();
	assert.equal(calls, 1);
});

test("async: retries stop after the configured count", async () => {
	let calls = 0;
	const settledResults: AgentResult[] = [];
	const batch = new AsyncBatch(
		[{ ...spec("a"), retries: 1 }],
		(item) => ({
			done: new Promise<AgentResult>((resolve) =>
				setTimeout(() => {
					calls += 1;
					resolve(result(item.task, "failed"));
				}, 1),
			),
		}),
		(run) => void settledResults.push(run.result),
		1,
		undefined,
		{ sleep: async () => undefined },
	);
	batch.start();
	await batch.settled();
	assert.equal(calls, 2);
	assert.equal(settledResults[0]?.status, "failed");
	assert.equal(settledResults[0]?.attempts, 2);
});

test("async: parse accepts onFailure and clamps retries", () => {
	const parsed = parseAsyncSpec({ agent: "scout", task: "go", id: "a", onFailure: "FAIL-FAST", retries: 9 }, 0);
	assert.equal(parsed.ok, true);
	assert.equal(parsed.ok && parsed.spec.onFailure, "fail-fast");
	assert.equal(parsed.ok && parsed.spec.retries, 3);
	assert.deepEqual(parseAsyncSpec({ agent: "scout", task: "go", id: "a", retries: 0 }, 0), {
		ok: true,
		spec: { id: "a", agent: "scout", task: "go" },
	});
	assert.deepEqual(parseAsyncSpec({ agent: "scout", task: "go", id: "a", onFailure: "retry" }, 2), {
		ok: false,
		error: "Task 3 onFailure must be skip, continue, or fail-fast.",
	});
});

test("async: settle lines name the outcome and a retry", () => {
	const line = formatSettleLine({
		spec: spec("a"),
		result: { ...result("task a"), attempts: 2, status: "failed", error: "boom" },
	});
	assert.match(line, /\[a\] scout · ✗ failed · /);
	assert.match(line, /↻2/);
	assert.match(line, /boom/);
	const skipped = formatSettleLine({ spec: spec("b"), result: result("task b", "skipped") });
	assert.match(skipped, /⊘ skipped/);
});

test("invocation: sync and async get the same appended prompt and context files", () => {
	const resolved = resolveInvocation({
		systemPrompt: "You are a scout.",
		extraPrompt: "Prefer grep.",
		tools: ["read", "grep"],
		writes: false,
		parentThinking: "high",
	});
	assert.equal(resolved.ok, true);
	if (!resolved.ok) return;
	const invocation = resolved.invocation;
	assert.match(invocation.systemPrompt, /^You are a scout\./);
	assert.match(invocation.systemPrompt, /Additional instructions from the parent:\nPrefer grep\./);
	assert.equal(invocation.thinking, "high");

	const args = childArgs(invocation);
	assert.equal(args[args.indexOf("--append-system-prompt") + 1], invocation.systemPrompt);
	assert.ok(!args.includes("--system-prompt"), "sync appends to Pi's base prompt");

	const loader = delegateResourceOptions(invocation, "/repo", "/agent");
	assert.deepEqual(loader.appendSystemPrompt, [invocation.systemPrompt]);
	assert.equal("systemPrompt" in loader, false, "async keeps Pi's base prompt");
	assert.equal("noContextFiles" in loader, false, "async still loads AGENTS.md");
	assert.equal(loader.cwd, "/repo");
});

test("invocation: an unknown explicit model fails fast, an inherited one does not", () => {
	const known = ["vendor/fast", "vendor/smart"];
	const bad = resolveInvocation({
		systemPrompt: "p",
		model: "vendor/retired",
		availableModels: known,
		tools: [],
		writes: false,
	});
	assert.equal(bad.ok, false);
	assert.match(bad.ok === false ? bad.error : "", /Unknown model "vendor\/retired"/);

	const explicit = resolveInvocation({ systemPrompt: "p", model: "vendor/fast", availableModels: known, tools: [], writes: false });
	assert.equal(explicit.ok && explicit.invocation.modelExplicit, true);

	const inherited = resolveInvocation({
		systemPrompt: "p",
		sessionModel: "vendor/smart",
		availableModels: known,
		tools: [],
		writes: false,
	});
	assert.equal(inherited.ok && inherited.invocation.modelExplicit, false);
	assert.equal(inherited.ok && inherited.invocation.model, "vendor/smart");
});

test("invocation: a restricted parent propagates its mode, full stays free", () => {
	for (const mode of ["ask", "auto", "strict"] as const) {
		const resolved = resolveInvocation({ systemPrompt: "p", tools: [], writes: true, permissionMode: mode });
		assert.deepEqual(resolved.ok && resolved.invocation.env, { PI_DEV_PERMISSION_MODE: mode });
	}
	const full = resolveInvocation({ systemPrompt: "p", tools: [], writes: true, permissionMode: "full" });
	assert.deepEqual(full.ok && full.invocation.env, {});
});

test("invocation: the env contract seeds a delegate's mode", () => {
	const previous = process.env.PI_DEV_PERMISSION_MODE;
	try {
		process.env.PI_DEV_PERMISSION_MODE = " auto ";
		assert.equal(resolvePermissionMode(), "auto");
		process.env.PI_DEV_PERMISSION_MODE = "bogus";
		assert.equal(resolvePermissionMode(), "full");
		delete process.env.PI_DEV_PERMISSION_MODE;
		assert.equal(resolvePermissionMode(), "full");
	} finally {
		if (previous === undefined) delete process.env.PI_DEV_PERMISSION_MODE;
		else process.env.PI_DEV_PERMISSION_MODE = previous;
	}
});

test("cap: the batch limit reads the live cap, not a frozen value", () => {
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "subagent-cap-"));
	try {
		assert.equal(batchLimitError(4, maxConcurrency()), undefined);
		assert.match(batchLimitError(9, maxConcurrency()) ?? "", /concurrency cap of 4/);
		setMaxConcurrency(32);
		assert.equal(batchLimitError(9, maxConcurrency()), undefined);
		assert.match(batchLimitError(33, maxConcurrency()) ?? "", /cap of 32/);
	} finally {
		process.env.PI_CODING_AGENT_DIR = previous;
	}
});

test("dispatch: a restricted parent must approve a writing batch", () => {
	assert.deepEqual(dispatchGate("full", true), { allowed: true });
	assert.deepEqual(dispatchGate("strict", false), { allowed: true });
	assert.equal(dispatchGate("ask", true).allowed, false);
	assert.match(dispatchGate("auto", true).reason ?? "", /Permissions are "auto"/);
});

test("dag: retries clamp into 0..3", () => {
	assert.equal(clampRetries(undefined), 0);
	assert.equal(clampRetries(-2), 0);
	assert.equal(clampRetries(2.7), 2);
	assert.equal(clampRetries("3"), 3);
	assert.equal(clampRetries(9), 3);
});

test("dag: backoff doubles per attempt and stays inside the jitter band", () => {
	assert.equal(backoffMs(1, 200, () => 0), 150);
	assert.equal(backoffMs(2, 200, () => 0), 300);
	assert.equal(backoffMs(3, 200, () => 1), 1_000);
	assert.equal(backoffMs(1, 200, () => 1), 250);
});

test("async: a retry that recovers still runs its dependent", async () => {
	let calls = 0;
	const launched: string[] = [];
	const batch = new AsyncBatch(
		[{ ...spec("a"), retries: 1 }, spec("b", ["a"])],
		(item) => {
			launched.push(item.id);
			return {
				done: new Promise<AgentResult>((resolve) =>
					setTimeout(() => {
						const fail = item.id === "a" && calls++ === 0;
						resolve(result(item.task, fail ? "failed" : "completed"));
					}, 1),
				),
			};
		},
		() => undefined,
		2,
		undefined,
		{ sleep: async () => undefined },
	);
	batch.start();
	await batch.settled();
	assert.deepEqual(launched, ["a", "a", "b"]);
	assert.deepEqual(
		batch.snapshot().map((task) => task.outcome),
		["completed", "completed"],
	);
});

test("inprocess: an unknown explicit model fails fast before a session starts", async () => {
	const dir = mkdtempSync(join(tmpdir(), "subagent-model-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		writeFileSync(join(dir, "pi-dev-subagents.json"), JSON.stringify({ scout: { model: "vendor/retired" } }));
		const runtime = { getModel: () => undefined } as unknown as ModelRuntime;
		const launch = createInProcessLaunch(
			{ getThinkingLevel: () => "medium" } as unknown as ExtensionAPI,
			{
				cwd: process.cwd(),
				model: { provider: "vendor", id: "live" },
			} as unknown as ExtensionContext,
			{ runtime: Promise.resolve(runtime) },
		);
		const settled = await Promise.race([
			launch({ id: "a", agent: "scout", task: "do nothing" }, new AbortController().signal).done,
			new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 2_000)),
		]);
		assert.notEqual(settled, "timeout");
		assert.equal((settled as AgentResult).status, "failed");
		assert.match((settled as AgentResult).error ?? "", /Unknown model "vendor\/retired"/);
	} finally {
		process.env.PI_CODING_AGENT_DIR = previous;
	}
});

test("registry: a batch with a failed task still closes its journal", async () => {
	const runs = mkdtempSync(join(tmpdir(), "subagent-runs-"));
	const registry = new BatchRegistry({ runsDir: runs });
	const batch = new AsyncBatch(
		[spec("a"), spec("b", ["a"])],
		failingLaunch((id) => id === "a"),
		(run) => registry.settled("batch-fail", run),
		2,
		(tasks) => registry.taskUpdate("batch-fail", tasks),
	);
	registry.register({ id: "batch-fail", cwd: "/repo", batch, mailbox: new ResultMailbox(() => undefined) });
	batch.start();
	await batch.settled();

	assert.equal(registry.get("batch-fail")?.state, "done");
	const events = readFileSync(join(runs, "batch-fail.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => (JSON.parse(line) as { event: string }).event);
	assert.equal(events.at(-1), "batch_done");
	assert.deepEqual(readUnfinishedJournals(runs), [], "a skipped dependent is not an interrupted run");
});

test("scheduler: exclusive fs:write serializes while shared read:only runs concurrently and abort unblocks waiters", async () => {
	const scheduler = new ResourceScheduler({ limit: 4 });
	const r1 = await scheduler.acquire({ resource: READ_RESOURCE, mode: "shared" });
	const r2 = await scheduler.acquire({ resource: READ_RESOURCE, mode: "shared" });
	const w1 = await scheduler.acquire({ resource: WRITE_RESOURCE, mode: "exclusive" });
	assert.equal(scheduler.holders(READ_RESOURCE), 2);
	assert.equal(scheduler.holders(WRITE_RESOURCE), 1);

	let secondWriterGranted = false;
	const w2Promise = scheduler.acquire({ resource: WRITE_RESOURCE, mode: "exclusive" }).then((release) => {
		secondWriterGranted = true;
		return release;
	});
	const abortController = new AbortController();
	const w3Promise = scheduler.acquire({
		resource: WRITE_RESOURCE,
		mode: "exclusive",
		signal: abortController.signal,
	});
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(secondWriterGranted, false);

	abortController.abort();
	await assert.rejects(w3Promise, (error: unknown) => error instanceof LockAbortedError);

	w1();
	const w2 = await w2Promise;
	assert.equal(secondWriterGranted, true);
	w2();
	r1();
	r2();
	assert.equal(scheduler.holders(WRITE_RESOURCE), 0);
	assert.equal(scheduler.holders(READ_RESOURCE), 0);
});

test("async: same-tree writers serialize on fs:write while readers run concurrently", async () => {
	let liveWriters = 0;
	let peakWriters = 0;
	let liveTotal = 0;
	let peakTotal = 0;
	const specs: AsyncTaskSpec[] = [
		{ id: "w1", agent: "worker", task: "edit 1" },
		{ id: "w2", agent: "worker", task: "edit 2" },
		{ id: "r1", agent: "scout", task: "read 1" },
		{ id: "r2", agent: "scout", task: "read 2" },
	];
	const launch: Launch = (item) => ({
		done: new Promise<AgentResult>((resolve) => {
			liveTotal += 1;
			peakTotal = Math.max(peakTotal, liveTotal);
			if (item.agent === "worker") {
				liveWriters += 1;
				peakWriters = Math.max(peakWriters, liveWriters);
			}
			setTimeout(() => {
				liveTotal -= 1;
				if (item.agent === "worker") liveWriters -= 1;
				resolve({ ...result(item.task), agent: item.agent });
			}, 25);
		}),
	});
	const batch = new AsyncBatch(specs, launch, () => undefined, 4);
	batch.start();
	await batch.settled();
	assert.equal(peakWriters, 1, "same-tree writers must serialize");
	assert.ok(peakTotal >= 3, `expected readers to run alongside writer, got peakTotal=${peakTotal}`);
});

function initTempGitRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "subagent-wt-repo-"));
	const runGit = (args: string[]) => {
		const res = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
		assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
	};
	runGit(["init"]);
	runGit(["config", "user.email", "test@example.com"]);
	runGit(["config", "user.name", "Test User"]);
	writeFileSync(join(dir, "shared.txt"), "line 1\nline 2\nline 3\n");
	runGit(["add", "shared.txt"]);
	runGit(["commit", "-m", "init"]);
	return dir;
}

test("worktree: two parallel writers edit cleanly and conflicting patches fail without corrupting repo", async () => {
	const repoDir = initTempGitRepo();
	const runsDir = mkdtempSync(join(tmpdir(), "subagent-wt-runs-"));
	const scheduler = new ResourceScheduler({ limit: 4 });
	try {
		let live = 0;
		let peak = 0;
		const [a, b] = await Promise.all([
			withWorktree({ repoDir, batchId: "batch-wt", taskId: "t1", apply: true, scheduler, runsDir }, async (dir) => {
				live += 1;
				peak = Math.max(peak, live);
				await new Promise((resolve) => setTimeout(resolve, 40));
				writeFileSync(join(dir, "a.txt"), "from writer A\n");
				live -= 1;
				return "done-a";
			}),
			withWorktree({ repoDir, batchId: "batch-wt", taskId: "t2", apply: true, scheduler, runsDir }, async (dir) => {
				live += 1;
				peak = Math.max(peak, live);
				await new Promise((resolve) => setTimeout(resolve, 40));
				writeFileSync(join(dir, "b.txt"), "from writer B\n");
				live -= 1;
				return "done-b";
			}),
		]);
		assert.equal(peak, 2, "worktree writers must run concurrently");
		assert.equal(a.tree.applied?.ok, true);
		assert.equal(b.tree.applied?.ok, true);
		assert.ok(a.tree.patchPath && existsSync(a.tree.patchPath));
		assert.ok(b.tree.patchPath && existsSync(b.tree.patchPath));
		assert.equal(readFileSync(join(repoDir, "a.txt"), "utf8"), "from writer A\n");
		assert.equal(readFileSync(join(repoDir, "b.txt"), "utf8"), "from writer B\n");
		assert.equal(existsSync(a.tree.dir), false, "worktree dir cleaned in finally");
		assert.equal(existsSync(b.tree.dir), false, "worktree dir cleaned in finally");

		const conflict = await Promise.all([
			withWorktree({ repoDir, batchId: "batch-c", taskId: "c1", apply: true, scheduler, runsDir }, async (dir) => {
				writeFileSync(join(dir, "shared.txt"), "writer 1 change\nline 2\nline 3\n");
				await new Promise((resolve) => setTimeout(resolve, 30));
				return "c1";
			}),
			withWorktree({ repoDir, batchId: "batch-c", taskId: "c2", apply: true, scheduler, runsDir }, async (dir) => {
				writeFileSync(join(dir, "shared.txt"), "writer 2 conflicting change\nline 2\nline 3\n");
				await new Promise((resolve) => setTimeout(resolve, 50));
				return "c2";
			}),
		]);
		const appliedStates = conflict.map((entry) => entry.tree.applied?.ok);
		assert.ok(appliedStates.includes(true), "first patch applies");
		assert.ok(appliedStates.includes(false), "conflicting second patch reports conflict");
		const failedEntry = conflict.find((entry) => entry.tree.applied?.ok === false);
		assert.ok((failedEntry?.tree.applied?.conflict ?? "").length > 0);
		assert.equal(
			readFileSync(join(repoDir, "shared.txt"), "utf8").includes("<<<<<<<"),
			false,
			"repo must not be left with conflict markers",
		);
		assert.equal(scheduler.holders(GIT_RESOURCE), 0);
	} finally {
		rmSync(repoDir, { recursive: true, force: true });
		rmSync(runsDir, { recursive: true, force: true });
	}
});

test("budget: counts tool args and images, triggers per-task and batch dollar caps, and formats widget spend", async () => {
	const spend = messageSpend({
		content: [
			{ type: "text", text: "a".repeat(400) },
			{ type: "toolCall", arguments: { payload: "b".repeat(400) } },
			{ type: "image" },
		],
	});
	assert.ok(spend.tokens >= 1_200, `expected >= 1200 tokens including image + args, got ${spend.tokens}`);

	const governor = new BudgetGovernor({ maxTokens: 500, maxBatchCostUsd: 2.0 });
	const first = governor.observe("t1", {
		content: [{ type: "text", text: "x".repeat(2_400) }],
		usage: { input: 400, output: 200, cost: { total: 0.41 } },
	});
	assert.equal(first.breach, "tokens");
	assert.equal(first.batch, undefined);
	assert.equal(formatSpend(governor.batchSpend()), "$0.41 / $2.00");
	const view = statusView([{ id: "t1", agent: "scout", status: "running" }], formatSpend(governor.batchSpend()));
	assert.match(view.text ?? "", /\$0\.41 \/ \$2\.00/);

	const second = governor.observe("t2", {
		content: [{ type: "text", text: "ok" }],
		usage: { input: 10, output: 10, cost: { total: 1.75 } },
	});
	assert.match(second.batch ?? "", /Batch cost cap of \$2\.00 exceeded/);

	const settled: AgentResult[] = [];
	const batch = new AsyncBatch(
		[spec("a"), spec("b", ["a"])],
		(item, signal) => ({
			done: new Promise<AgentResult>((resolve) => {
				signal.addEventListener("abort", () => resolve(result(item.task, "aborted")), { once: true });
			}),
		}),
		(run) => settled.push(run.result),
		2,
	);
	batch.start();
	batch.haltForBudget(second.batch!);
	await batch.settled();
	assert.deepEqual(
		settled.map((item) => item.status),
		["budget", "budget"],
	);
});

test("artifacts: writes full outputs, budgets per-task inline shares, and checks outputSchema", () => {
	const runsDir = mkdtempSync(join(tmpdir(), "subagent-artifacts-"));
	try {
		const budget = inlineBudget(4);
		const results = ["a", "b", "c", "d"].map((id) => {
			const big = `TASK_${id.toUpperCase()}_START ` + "x".repeat(30_000) + ` TASK_${id.toUpperCase()}_END`;
			const artifactPath = writeArtifact({ batchId: "batch-art", taskId: id, text: big, runsDir });
			assert.ok(artifactPath && existsSync(artifactPath));
			assert.equal(readFileSync(artifactPath, "utf8"), big);
			return { ...result(`task ${id}`), output: big, artifactPath };
		});
		const combined = results.map((item) => formatResult(item, budget)).join("\n\n");
		for (const id of ["A", "B", "C", "D"]) {
			assert.match(combined, new RegExp(`TASK_${id}_START`));
			assert.match(combined, new RegExp(`\\[truncated — full output: .*${id.toLowerCase()}\\.md\\]`));
		}
		assert.equal(clipTaskOutput("short", 100).truncated, false);

		const schema = {
			type: "object",
			properties: { count: { type: "number" } },
			required: ["count"],
		};
		assert.equal(checkOutputSchema('```json\n{"count": 3}\n```', schema).ok, true);
		assert.equal(checkOutputSchema('{"count": "three"}', schema).ok, false);
		assert.equal(checkOutputSchema("no json here", schema).ok, false);
		assert.equal(typeof subagentExtension, "function");
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});
