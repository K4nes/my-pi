/**
 * Non-blocking delegation: an in-memory dependency graph plus a bounded pool.
 * The launcher is injected, so the same scheduler drives in-process sessions
 * (standard) and isolated worker processes (strict).
 */

import { DEFAULT_CONCURRENCY } from "./config.ts";
import { type AgentResult, type TaskRequest, clip } from "./runner.ts";

export interface AsyncTaskSpec extends TaskRequest {
	id: string;
	dependsOn?: string[];
	isolationLevel?: "standard" | "strict";
}

export type Launch = (spec: AsyncTaskSpec, signal: AbortSignal) => { done: Promise<AgentResult> };

export interface SettledRun {
	spec: AsyncTaskSpec;
	result: AgentResult;
	logPath?: string;
}

export interface TaskState {
	id: string;
	agent: string;
	status: "queued" | "running" | "done";
}

export interface AsyncHandle {
	id: string;
	agent: string;
	isolationLevel: "standard" | "strict";
	status: "queued";
}

/** Validate ids and dependencies. Returns start order, or throws a message the tool can show verbatim. */
export function planAsync(specs: AsyncTaskSpec[]): string[] {
	const ids = new Set<string>();
	for (const spec of specs) {
		if (!spec.id.trim()) throw new Error("Every async task needs a non-empty id.");
		if (ids.has(spec.id)) throw new Error(`Duplicate async task id: ${spec.id}.`);
		ids.add(spec.id);
	}
	for (const spec of specs) {
		for (const dep of spec.dependsOn ?? []) {
			if (dep === spec.id) throw new Error(`Task ${spec.id} depends on itself.`);
			if (!ids.has(dep)) throw new Error(`Task ${spec.id} depends on unknown task ${dep}.`);
		}
	}
	const started = new Set<string>();
	const order: string[] = [];
	while (order.length < specs.length) {
		const ready = specs.filter(
			(spec) => !started.has(spec.id) && (spec.dependsOn ?? []).every((dep) => started.has(dep)),
		);
		if (ready.length === 0) {
			const stuck = specs.filter((spec) => !started.has(spec.id)).map((spec) => spec.id);
			throw new Error(`Dependency cycle between: ${stuck.join(", ")}.`);
		}
		for (const spec of ready) {
			started.add(spec.id);
			order.push(spec.id);
		}
	}
	return order;
}

export class AsyncBatch {
	private readonly controllers = new Map<string, AbortController>();
	private readonly settleWaiters: Array<Promise<void>> = [];
	private readonly completed = new Set<string>();
	private readonly queue: AsyncTaskSpec[] = [];
	private running = 0;
	private readonly concurrency: number;

	private readonly specs: AsyncTaskSpec[];
	private readonly launch: Launch;
	private readonly onSettle: (run: SettledRun) => void;
	private readonly onState: ((tasks: TaskState[]) => void) | undefined;

	constructor(
		specs: AsyncTaskSpec[],
		launch: Launch,
		onSettle: (run: SettledRun) => void,
		concurrency = DEFAULT_CONCURRENCY,
		onState?: (tasks: TaskState[]) => void,
	) {
		planAsync(specs);
		this.specs = specs;
		this.launch = launch;
		this.onSettle = onSettle;
		this.onState = onState;
		this.concurrency = Math.max(1, Math.min(concurrency, specs.length));
	}

	/** Starts what the pool and the graph allow, then returns handles without waiting. */
	start(): AsyncHandle[] {
		for (const spec of this.specs) {
			if ((spec.dependsOn ?? []).length === 0) this.queue.push(spec);
		}
		this.pump();
		this.onState?.(this.snapshot());
		return this.specs.map((spec) => ({
			id: spec.id,
			agent: spec.agent,
			isolationLevel: spec.isolationLevel ?? "standard",
			status: "queued" as const,
		}));
	}

	private pump(): void {
		while (this.running < this.concurrency && this.queue.length > 0) {
			const spec = this.queue.shift();
			if (!spec) return;
			this.running += 1;
			const controller = new AbortController();
			this.controllers.set(spec.id, controller);
			const run = this.launch(spec, controller.signal);
			this.settleWaiters.push(
				run.done.then(
					(result) => this.finish(spec, result),
					(error: unknown) =>
						this.finish(spec, {
							agent: spec.agent,
							model: undefined,
							task: spec.task,
							status: "failed",
							output: "",
							error: error instanceof Error ? error.message : String(error),
							toolCalls: 0,
							usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
							durationMs: 0,
							exitCode: null,
						}),
				),
			);
		}
	}

	private finish(spec: AsyncTaskSpec, result: AgentResult): void {
		this.completed.add(spec.id);
		this.controllers.delete(spec.id);
		this.running -= 1;
		try {
			this.onSettle({ spec, result });
		} finally {
			for (const next of this.specs) {
				if (this.completed.has(next.id) || this.queue.includes(next) || this.controllers.has(next.id)) continue;
				if ((next.dependsOn ?? []).every((dep) => this.completed.has(dep))) this.queue.push(next);
			}
			this.pump();
			this.onState?.(this.snapshot());
		}
	}

	/** Abort one task or all of them. Dependents then start once the aborted task settles. */
	cancel(id?: string): void {
		if (id) {
			this.controllers.get(id)?.abort();
			return;
		}
		for (const controller of this.controllers.values()) controller.abort();
	}

	/** Resolves when every task has settled. */
	async settled(): Promise<void> {
		while (this.settleWaiters.length > 0) {
			await Promise.allSettled(this.settleWaiters.splice(0));
		}
	}

	get stats(): { running: number; queued: number; done: number } {
		return { running: this.running, queued: this.queue.length, done: this.completed.size };
	}

	/** Per-task state for the live status surface. */
	snapshot(): TaskState[] {
		return this.specs.map((spec) => ({
			id: spec.id,
			agent: spec.agent,
			status: this.completed.has(spec.id) ? "done" : this.controllers.has(spec.id) ? "running" : "queued",
		}));
	}
}

export function formatSettleLine(run: SettledRun): string {
	const seconds = (run.result.durationMs / 1_000).toFixed(1);
	const status = run.result.status.toUpperCase();
	const body = run.result.status === "completed" ? run.result.output : run.result.error || run.result.output;
	const where = run.logPath ? ` · log ${run.logPath}` : "";
	return `[${run.spec.id}] ${run.spec.agent} · ${status} · ${seconds}s${where}\n\n${clip(body ?? "", 4_000)}`;
}
