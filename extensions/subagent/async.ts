/**
 * Non-blocking delegation: a failure-aware dependency graph, a bounded pool, and
 * named resource locks. The launcher is injected, so the same pool drives
 * in-process sessions and, per delegate, an isolated git worktree.
 */

import { DEFAULT_CONCURRENCY } from "./config.ts";
import { type AgentResult, type Isolation, type TaskRequest, agentWrites, clip } from "./runner.ts";
import { LockAbortedError, ResourceScheduler, type Release, locksFor } from "./scheduler.ts";

export type FailurePolicy = "skip" | "continue" | "fail-fast";

export const FAILURE_POLICIES: readonly FailurePolicy[] = ["skip", "continue", "fail-fast"];
export const MAX_RETRIES = 3;

export interface AsyncTaskSpec extends TaskRequest {
	id: string;
	dependsOn?: string[];
	/** What to do when a prerequisite settles without completing. Default `skip`. */
	onFailure?: FailurePolicy;
	/** Extra attempts after a transient failure, `0..3`. Default `0`. */
	retries?: number;
}

export type Launch = (spec: AsyncTaskSpec, signal: AbortSignal) => { done: Promise<AgentResult> };

export interface SettledRun {
	spec: AsyncTaskSpec;
	result: AgentResult;
	logPath?: string;
}

/** `done` means settled: no further attempt will start. `outcome` says how it ended. */
export interface TaskState {
	id: string;
	agent: string;
	status: "queued" | "running" | "done";
	outcome?: AgentResult["status"];
	attempts?: number;
	reason?: string;
}

export interface AsyncHandle {
	id: string;
	agent: string;
	isolation: Isolation;
	status: "queued";
}

export interface SpecCandidate {
	agent?: unknown;
	task?: unknown;
	context?: unknown;
	id?: unknown;
	dependsOn?: unknown;
	onFailure?: unknown;
	retries?: unknown;
	isolation?: unknown;
	applyPatch?: unknown;
	outputSchema?: unknown;
}

export type SpecParse = { ok: true; spec: AsyncTaskSpec } | { ok: false; error: string };

export function clampRetries(value: unknown): number {
	const number = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(number)) return 0;
	return Math.max(0, Math.min(MAX_RETRIES, Math.trunc(number)));
}

function isolationOf(value: unknown): Isolation | undefined {
	if (value === "worktree" || value === "shared") return value;
	return undefined;
}

function schemaOf(value: unknown): Record<string, unknown> | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	return value as Record<string, unknown>;
}

function failurePolicy(value: unknown): FailurePolicy | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	return FAILURE_POLICIES.find((policy) => policy === normalized);
}

/** Normalize one tool argument into a spec, or say what the caller must fix. */
export function parseAsyncSpec(item: SpecCandidate, index: number): SpecParse {
	const position = index + 1;
	const agent = typeof item.agent === "string" ? item.agent.trim() : "";
	if (!agent) return { ok: false, error: `Task ${position} needs an agent.` };
	const task = typeof item.task === "string" ? item.task.trim() : "";
	if (!task) return { ok: false, error: `Task ${position} needs a task.` };
	const id = typeof item.id === "string" ? item.id.trim() : "";
	if (!id) return { ok: false, error: `Task ${position} needs a non-empty id in async mode.` };
	const onFailure = failurePolicy(item.onFailure);
	if (item.onFailure !== undefined && onFailure === undefined) {
		return { ok: false, error: `Task ${position} onFailure must be skip, continue, or fail-fast.` };
	}
	const dependsOn = Array.isArray(item.dependsOn)
		? item.dependsOn
				.filter((value): value is string => typeof value === "string")
				.map((value) => value.trim())
				.filter(Boolean)
		: [];
	const retries = clampRetries(item.retries);
	const isolation = item.isolation === undefined ? undefined : isolationOf(item.isolation);
	if (item.isolation !== undefined && !isolation) {
		return { ok: false, error: `Task ${position} isolation must be shared or worktree.` };
	}
	const outputSchema = schemaOf(item.outputSchema);
	if (item.outputSchema !== undefined && !outputSchema) {
		return { ok: false, error: `Task ${position} outputSchema must be a JSON object.` };
	}
	return {
		ok: true,
		spec: {
			id,
			...(dependsOn.length ? { dependsOn } : {}),
			agent,
			task,
			...(typeof item.context === "string" ? { context: item.context } : {}),
			...(onFailure ? { onFailure } : {}),
			...(retries > 0 ? { retries } : {}),
			...(isolation ? { isolation } : {}),
			...(item.applyPatch === true ? { applyPatch: true } : {}),
			...(outputSchema ? { outputSchema } : {}),
		},
	};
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

export interface SkipTask {
	spec: AsyncTaskSpec;
	reason: string;
}

export interface ReadyPlan {
	/** Specs the pool may start now. A `continue` task carries its prerequisite report in `context`. */
	queue: AsyncTaskSpec[];
	/** Specs that will never start, because a prerequisite settled without completing. */
	skip: SkipTask[];
	/** Set when a `fail-fast` task cannot continue; the batch must stop. */
	halt?: string;
}

interface Failure {
	dep: string;
	result: AgentResult;
	label: string;
}

function didNotComplete(result: AgentResult): boolean {
	return result.status !== "completed";
}

function labelFor(result: AgentResult): string {
	if (result.status === "skipped") return "was skipped";
	if (result.status === "aborted") return "was aborted";
	return `failed (${result.status})`;
}

function failureReport(failures: Failure[]): string {
	return failures
		.map(({ dep, result, label }) => {
			const detail = result.error?.trim();
			return `- ${dep} ${label}${detail ? `: ${clip(detail, 500)}` : ""}`;
		})
		.join("\n");
}

function skipReason(failures: Failure[]): string {
	const names = failures.map(({ dep, result }) => `${dep} (${result.status})`).join(", ");
	const detail = failures.map(({ result }) => result.error?.trim()).filter(Boolean).join(" ");
	return `Skipped: prerequisite ${names} did not complete.${detail ? ` ${clip(detail, 200)}` : ""}`;
}

function withPrerequisiteReport(spec: AsyncTaskSpec, failures: Failure[]): AsyncTaskSpec {
	const report = `Prerequisite results:\n${failureReport(failures)}`;
	return { ...spec, context: spec.context ? `${spec.context}\n\n${report}` : report };
}

/** Pure: callers re-run it as `settled` grows, which is how skips cascade. */
export function nextReady(
	specs: readonly AsyncTaskSpec[],
	settled: ReadonlyMap<string, AgentResult>,
	active: ReadonlySet<string>,
): ReadyPlan {
	for (const spec of specs) {
		if ((spec.onFailure ?? "skip") !== "fail-fast") continue;
		const own = settled.get(spec.id);
		if (own && didNotComplete(own) && own.status !== "skipped") {
			return { queue: [], skip: [], halt: `task ${spec.id} did not complete: ${own.error ?? own.status}` };
		}
		const blocked = (spec.dependsOn ?? []).find((dep) => {
			const result = settled.get(dep);
			return result !== undefined && didNotComplete(result);
		});
		if (blocked) {
			return { queue: [], skip: [], halt: `task ${spec.id} cannot start: prerequisite ${blocked} did not complete` };
		}
	}

	const plan: ReadyPlan = { queue: [], skip: [] };
	for (const spec of specs) {
		if (settled.has(spec.id) || active.has(spec.id)) continue;
		const deps = spec.dependsOn ?? [];
		if (deps.some((dep) => !settled.has(dep))) continue;
		const failures: Failure[] = deps
			.map((dep) => ({ dep, result: settled.get(dep)! }))
			.filter((entry) => didNotComplete(entry.result))
			.map((entry) => ({ ...entry, label: labelFor(entry.result) }));
		if (failures.length === 0) {
			plan.queue.push(spec);
			continue;
		}
		if ((spec.onFailure ?? "skip") === "skip") plan.skip.push({ spec, reason: skipReason(failures) });
		else plan.queue.push(withPrerequisiteReport(spec, failures));
	}
	return plan;
}

/** Jittered exponential backoff, so parallel retries do not stampede. */
export function backoffMs(attempt: number, base = 250, jitter: () => number = Math.random): number {
	const ceiling = base * 2 ** Math.max(0, attempt - 1);
	return Math.round(ceiling * (0.75 + jitter() * 0.5));
}

const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

function synthetic(spec: AsyncTaskSpec, status: AgentResult["status"], error: string): AgentResult {
	return {
		agent: spec.agent,
		model: undefined,
		task: spec.task,
		status,
		output: "",
		error,
		toolCalls: 0,
		usage: { ...ZERO_USAGE },
		durationMs: 0,
		exitCode: null,
	};
}

export interface AsyncBatchOptions {
	/** Swappable sleep, so retries cost nothing in tests. */
	sleep?: (ms: number) => Promise<void>;
	backoffBaseMs?: number;
	jitter?: () => number;
	/** Shared with the worktree launcher, so `git` and `fs:write` locks agree. */
	scheduler?: ResourceScheduler;
}

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class AsyncBatch {
	private readonly controllers = new Map<string, AbortController>();
	private readonly settleWaiters: Array<Promise<void>> = [];
	private readonly settledResults = new Map<string, AgentResult>();
	private readonly attempts = new Map<string, number>();
	private readonly cancelled = new Set<string>();
	private readonly queue: AsyncTaskSpec[] = [];
	private running = 0;
	private stopped = false;
	private budgetReason: string | undefined;
	private readonly concurrency: number;
	private readonly scheduler: ResourceScheduler;
	private readonly writers: Map<string, boolean>;

	private readonly sleep: (ms: number) => Promise<void>;
	private readonly backoffBaseMs: number;
	private readonly jitter: () => number;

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
		options: AsyncBatchOptions = {},
	) {
		planAsync(specs);
		this.specs = specs;
		this.launch = launch;
		this.onSettle = onSettle;
		this.onState = onState;
		this.concurrency = Math.max(1, Math.min(concurrency, specs.length));
		this.scheduler = options.scheduler ?? new ResourceScheduler({ limit: this.concurrency });
		this.writers = new Map(specs.map((spec) => [spec.id, agentWrites(spec.agent)]));
		this.sleep = options.sleep ?? sleepFor;
		this.backoffBaseMs = options.backoffBaseMs ?? 250;
		this.jitter = options.jitter ?? Math.random;
	}

	/** Starts what the pool and the graph allow, then returns handles without waiting. */
	start(): AsyncHandle[] {
		this.advance();
		this.pump();
		this.onState?.(this.snapshot());
		return this.specs.map((spec) => ({
			id: spec.id,
			agent: spec.agent,
			isolation: spec.isolation ?? "shared",
			status: "queued" as const,
		}));
	}

	private activeIds(): Set<string> {
		return new Set([...this.controllers.keys(), ...this.queue.map((spec) => spec.id)]);
	}

	private advance(): void {
		while (!this.stopped) {
			const plan = nextReady(this.specs, this.settledResults, this.activeIds());
			if (plan.halt) {
				this.halt(plan.halt);
				return;
			}
			const queued = plan.queue.filter((spec) => !this.queue.some((entry) => entry.id === spec.id));
			this.queue.push(...queued);
			for (const skip of plan.skip) this.recordSkip(skip.spec, skip.reason);
			if (queued.length === 0 && plan.skip.length === 0) return;
		}
	}

	private pump(): void {
		if (this.stopped) return;
		while (this.running < this.concurrency && this.queue.length > 0) {
			const spec = this.queue.shift();
			if (!spec) return;
			this.running += 1;
			this.launchAttempt(spec);
		}
	}

	private launchAttempt(spec: AsyncTaskSpec): void {
		const attempt = (this.attempts.get(spec.id) ?? 0) + 1;
		this.attempts.set(spec.id, attempt);
		const controller = new AbortController();
		this.controllers.set(spec.id, controller);
		const syncRelease = this.tryAcquire(spec, controller.signal);
		if (syncRelease) {
			this.settleWaiters.push(this.runWithRelease(spec, controller, attempt, syncRelease));
			return;
		}
		this.settleWaiters.push(this.waitAndRun(spec, controller, attempt));
	}

	private tryAcquire(spec: AsyncTaskSpec, signal: AbortSignal): Release | undefined {
		if (signal.aborted) return undefined;
		const requests = locksFor(spec, this.writers.get(spec.id) ?? true);
		if (requests.length === 0) return () => undefined;
		const releases: Release[] = [];
		for (const request of requests) {
			const release = this.scheduler.tryAcquire({ ...request, signal });
			if (!release) {
				for (const held of releases.reverse()) held();
				return undefined;
			}
			releases.push(release);
		}
		return () => {
			for (const release of releases.reverse()) release();
		};
	}

	/** Invokes `launch` synchronously while the caller still holds `start()` so immediate cancels see the signal. */
	private runWithRelease(
		spec: AsyncTaskSpec,
		controller: AbortController,
		attempt: number,
		release: Release,
	): Promise<void> {
		let run: { done: Promise<AgentResult> };
		try {
			run = this.launch(spec, controller.signal);
		} catch (error) {
			release();
			return this.handleAttempt(spec, synthetic(spec, "failed", errorText(error)), attempt);
		}
		return this.awaitRun(spec, run, attempt, release);
	}

	private async awaitRun(
		spec: AsyncTaskSpec,
		run: { done: Promise<AgentResult> },
		attempt: number,
		release: Release,
	): Promise<void> {
		let result: AgentResult;
		try {
			result = await run.done.catch((error: unknown) => synthetic(spec, "failed", errorText(error)));
		} finally {
			// Released before a retry re-queues, so an exclusive lock is never re-entered.
			release();
		}
		await this.handleAttempt(spec, result, attempt);
	}

	/** A contended writer waits for `fs:write` here, so its delegate never runs alongside another. */
	private async waitAndRun(spec: AsyncTaskSpec, controller: AbortController, attempt: number): Promise<void> {
		let release: Release | undefined;
		try {
			release = await this.acquire(spec, controller.signal);
		} catch (error) {
			await this.handleAttempt(spec, synthetic(spec, "failed", errorText(error)), attempt);
			return;
		}
		if (!release || controller.signal.aborted || this.stopped || this.cancelled.has(spec.id)) {
			release?.();
			await this.handleAttempt(spec, synthetic(spec, "aborted", "Stopped while waiting for a resource lock."), attempt);
			return;
		}
		await this.runWithRelease(spec, controller, attempt, release);
	}

	private async acquire(spec: AsyncTaskSpec, signal: AbortSignal): Promise<Release | undefined> {
		const requests = locksFor(spec, this.writers.get(spec.id) ?? true);
		const releases: Release[] = [];
		try {
			for (const request of requests) releases.push(await this.scheduler.acquire({ ...request, signal }));
		} catch (error) {
			for (const release of releases.reverse()) release();
			if (error instanceof LockAbortedError) return undefined;
			throw error;
		}
		return () => {
			for (const release of releases.reverse()) release();
		};
	}

	private async handleAttempt(spec: AsyncTaskSpec, result: AgentResult, attempt: number): Promise<void> {
		let outcome: AgentResult =
			attempt > 1
				? { ...result, attempts: attempt, retried: true }
				: { ...result, attempts: attempt, retried: false };
		// A delegate the batch halted on cost or tokens settles as budget, not as a bare abort.
		if (this.budgetReason && outcome.status === "aborted") {
			outcome = { ...outcome, status: "budget", error: this.budgetReason };
		}
		if (this.retryable(spec, outcome, attempt)) {
			await this.sleep(backoffMs(attempt, this.backoffBaseMs, this.jitter));
			if (!this.stopped && !this.cancelled.has(spec.id) && !this.settledResults.has(spec.id)) {
				this.launchAttempt(spec);
				return;
			}
		}
		this.finish(spec, outcome);
	}

	private retryable(spec: AsyncTaskSpec, result: AgentResult, attempt: number): boolean {
		if (this.stopped || this.cancelled.has(spec.id)) return false;
		// Only a plain failure is transient; a cancel, timeout, or budget stop is a decision.
		return result.status === "failed" && attempt <= clampRetries(spec.retries);
	}

	private recordSkip(spec: AsyncTaskSpec, reason: string, outcome: "skipped" | "budget" = "skipped"): void {
		const result = synthetic(spec, outcome, reason);
		this.settledResults.set(spec.id, result);
		this.onSettle({ spec, result });
	}

	/** A stopped batch never starts what is left, so every unstarted task settles untried. */
	private skipRemaining(reason: string, outcome: "skipped" | "budget" = "skipped"): void {
		this.queue.splice(0);
		for (const spec of this.specs) {
			if (this.settledResults.has(spec.id) || this.controllers.has(spec.id)) continue;
			this.recordSkip(spec, reason, outcome);
		}
	}

	private stop(reason: string, outcome: "skipped" | "budget" = "skipped"): void {
		this.stopped = true;
		if (outcome === "budget") this.budgetReason = reason;
		this.skipRemaining(reason, outcome);
		for (const controller of this.controllers.values()) controller.abort();
	}

	private halt(reason: string): void {
		this.stop(`Fail-fast, not started: ${reason}.`);
	}

	/** A batch breadth cap was crossed: nothing else starts, and live delegates are stopped. */
	haltForBudget(reason: string): void {
		this.stop(`Budget: ${reason}`, "budget");
	}

	private finish(spec: AsyncTaskSpec, result: AgentResult): void {
		this.settledResults.set(spec.id, result);
		this.controllers.delete(spec.id);
		this.running -= 1;
		try {
			this.onSettle({ spec, result });
		} finally {
			if (this.stopped) this.skipRemaining("Batch cancelled before this task started.");
			else this.advance();
			this.pump();
			this.onState?.(this.snapshot());
		}
	}

	/** Abort one task, or the whole batch: no task of a stopped batch starts afterwards. */
	cancel(id?: string): void {
		if (id) {
			this.cancelled.add(id);
			this.controllers.get(id)?.abort();
			return;
		}
		this.stop("Batch cancelled before this task started.");
	}

	/** Resolves when every task has settled. */
	async settled(): Promise<void> {
		while (this.settleWaiters.length > 0) {
			await Promise.allSettled(this.settleWaiters.splice(0));
		}
	}

	get stats(): { running: number; queued: number; done: number } {
		return { running: this.running, queued: this.queue.length, done: this.settledResults.size };
	}

	/** Per-task state for the live status surface. */
	snapshot(): TaskState[] {
		return this.specs.map((spec) => {
			const result = this.settledResults.get(spec.id);
			const attempts = result?.attempts ?? this.attempts.get(spec.id) ?? 0;
			const retried = attempts > 1 ? { attempts } : {};
			if (result) {
				return {
					id: spec.id,
					agent: spec.agent,
					status: "done" as const,
					outcome: result.status,
					...retried,
					...(result.status === "skipped" && result.error ? { reason: result.error } : {}),
				};
			}
			return {
				id: spec.id,
				agent: spec.agent,
				status: this.controllers.has(spec.id) ? ("running" as const) : ("queued" as const),
				...retried,
			};
		});
	}
}

const GLYPH: Record<AgentResult["status"], string> = {
	running: "●",
	completed: "✓",
	failed: "✗",
	skipped: "⊘",
	aborted: "⊘",
	timeout: "✗",
	budget: "✗",
};

export function statusGlyph(status: AgentResult["status"] | undefined): string {
	return status ? GLYPH[status] : "○";
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function statusLine(spec: { id: string; agent: string }, result: AgentResult): string {
	const seconds = (result.durationMs / 1_000).toFixed(1);
	const retried = (result.attempts ?? 1) > 1 ? ` · ↻${result.attempts}` : "";
	return `[${spec.id}] ${spec.agent} · ${statusGlyph(result.status)} ${result.status} · ${seconds}s${retried}`;
}

export function formatSettleLine(run: SettledRun): string {
	const where = run.logPath ? ` · log ${run.logPath}` : run.result.artifactPath ? ` · ${run.result.artifactPath}` : "";
	const body = run.result.status === "completed" ? run.result.output : run.result.error || run.result.output;
	return `${statusLine(run.spec, run.result)}${where}\n\n${clip(body ?? "", 4_000)}`;
}
