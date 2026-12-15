/** Per-batch JSONL journal, so a batch killed mid-flight is visible on the next start. */
import { appendFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AsyncBatch, SettledRun, TaskState } from "./async.ts";
import type { ResultMailbox } from "./mailbox.ts";

export type BatchState = "running" | "done" | "cancelled";

export interface BatchEntry {
	id: string;
	createdAt: number;
	cwd: string;
	batch: AsyncBatch;
	mailbox: ResultMailbox;
	tasks: TaskState[];
	state: BatchState;
}

interface BatchTask {
	id: string;
	agent: string;
}

export interface BatchSummary {
	id: string;
	createdAt: number;
	cwd: string;
	state: BatchState;
	done: number;
	total: number;
}

export interface UnfinishedBatch {
	batchId: string;
	startedAt: number;
	cwd: string | undefined;
	tasks: number;
	settled: number;
}

type JournalEvent = "batch_start" | "task_update" | "task_settled" | "batch_done" | "batch_cancelled" | "interrupted";

interface SettledTask {
	id: string;
	agent: string;
	status: string;
}

interface JournalRecord {
	event: JournalEvent;
	at: number;
	batchId: string;
	cwd?: string;
	tasks?: BatchTask[];
	states?: TaskState[];
	settled?: SettledTask;
	done?: number;
}

const TERMINAL_EVENTS = new Set<JournalEvent>(["batch_done", "batch_cancelled", "interrupted"]);
const RECENT_BATCHES = 25;

export function runsDir(): string {
	const base = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi/agent");
	return join(base, "subagent-runs");
}

export function newBatchId(now = Date.now()): string {
	return `batch-${now}-${Math.random().toString(36).slice(2, 7)}`;
}

function appendRecord(path: string, record: JournalRecord): void {
	try {
		mkdirSync(dirname(path), { recursive: true });
		appendFileSync(path, `${JSON.stringify(record)}\n`, "utf8");
	} catch {
		// The journal is diagnostics only: a read-only agent dir must not break delegation.
	}
}

function parseRecord(line: string): JournalRecord | undefined {
	if (!line.trim()) return undefined;
	try {
		const value = JSON.parse(line) as JournalRecord;
		if (typeof value?.event !== "string" || typeof value?.batchId !== "string") return undefined;
		return value;
	} catch {
		return undefined;
	}
}

function readRecords(path: string): JournalRecord[] {
	try {
		return readFileSync(path, "utf8")
			.split("\n")
			.map(parseRecord)
			.filter((record): record is JournalRecord => record !== undefined);
	} catch {
		return [];
	}
}

/**
 * Batches that started without a terminal record. Each is reported once, then marked
 * `interrupted` so the next session does not repeat it.
 */
export function readUnfinishedJournals(dir = runsDir()): UnfinishedBatch[] {
	let names: string[];
	try {
		names = readdirSync(dir)
			.filter((name) => name.endsWith(".jsonl"))
			.sort();
	} catch {
		return [];
	}
	const unfinished: UnfinishedBatch[] = [];
	for (const name of names) {
		const path = join(dir, name);
		const records = readRecords(path);
		const start = records.find((record) => record.event === "batch_start");
		if (!start) continue;
		if (records.some((record) => TERMINAL_EVENTS.has(record.event))) continue;
		unfinished.push({
			batchId: start.batchId,
			startedAt: start.at,
			cwd: start.cwd,
			tasks: start.tasks?.length ?? 0,
			settled: records.filter((record) => record.event === "task_settled").length,
		});
		appendRecord(path, { event: "interrupted", at: Date.now(), batchId: start.batchId });
	}
	return unfinished;
}

export class BatchRegistry {
	private readonly entries = new Map<string, BatchEntry>();
	private readonly journalDir: string | undefined;

	constructor(options: { runsDir?: string } = {}) {
		this.journalDir = options.runsDir;
	}

	register(input: { id: string; cwd: string; batch: AsyncBatch; mailbox: ResultMailbox }): BatchEntry {
		const entry: BatchEntry = {
			...input,
			createdAt: Date.now(),
			state: "running",
			tasks: input.batch.snapshot(),
		};
		this.entries.set(entry.id, entry);
		this.prune();
		this.write({
			event: "batch_start",
			at: entry.createdAt,
			batchId: entry.id,
			cwd: entry.cwd,
			tasks: entry.tasks.map((task) => ({ id: task.id, agent: task.agent })),
		});
		return entry;
	}

	taskUpdate(batchId: string, tasks: TaskState[]): void {
		const entry = this.entries.get(batchId);
		if (!entry || entry.state !== "running") return;
		entry.tasks = tasks;
		this.write({ event: "task_update", at: Date.now(), batchId, states: tasks });
		if (tasks.every((task) => task.status === "done")) this.finish(batchId);
	}

	settled(batchId: string, run: SettledRun): void {
		const entry = this.entries.get(batchId);
		if (!entry || entry.state !== "running") return;
		this.write({
			event: "task_settled",
			at: Date.now(),
			batchId,
			settled: { id: run.spec.id, agent: run.spec.agent, status: run.result.status },
		});
	}

	finish(batchId: string): boolean {
		const entry = this.entries.get(batchId);
		if (!entry || entry.state !== "running") return false;
		entry.state = "done";
		this.write({
			event: "batch_done",
			at: Date.now(),
			batchId,
			done: entry.tasks.filter((task) => task.status === "done").length,
		});
		return true;
	}

	cancel(batchId: string): boolean {
		const entry = this.entries.get(batchId);
		if (!entry || entry.state !== "running") return false;
		entry.state = "cancelled";
		this.write({ event: "batch_cancelled", at: Date.now(), batchId });
		entry.batch.cancel();
		return true;
	}

	cancelAll(): number {
		let cancelled = 0;
		for (const entry of this.running()) {
			if (this.cancel(entry.id)) cancelled += 1;
		}
		return cancelled;
	}

	shutdown(): void {
		const entries = [...this.entries.values()];
		for (const entry of entries) entry.mailbox.flush();
		this.cancelAll();
		for (const entry of entries) entry.mailbox.dispose();
	}

	get(batchId: string): BatchEntry | undefined {
		return this.entries.get(batchId);
	}

	running(): BatchEntry[] {
		return [...this.entries.values()].filter((entry) => entry.state === "running");
	}

	list(): BatchSummary[] {
		return [...this.entries.values()]
			.sort((left, right) => right.createdAt - left.createdAt)
			.map((entry) => ({
				id: entry.id,
				createdAt: entry.createdAt,
				cwd: entry.cwd,
				state: entry.state,
				done: entry.tasks.filter((task) => task.status === "done").length,
				total: entry.tasks.length,
			}));
	}

	unfinished(): UnfinishedBatch[] {
		return readUnfinishedJournals(this.dir());
	}

	private dir(): string {
		return this.journalDir ?? runsDir();
	}

	private pathFor(batchId: string): string {
		return join(this.dir(), `${batchId}.jsonl`);
	}

	private write(record: JournalRecord): void {
		appendRecord(this.pathFor(record.batchId), record);
	}

	private prune(): void {
		if (this.entries.size <= RECENT_BATCHES) return;
		const finished = [...this.entries.values()]
			.filter((entry) => entry.state !== "running")
			.sort((left, right) => left.createdAt - right.createdAt);
		for (const entry of finished) {
			if (this.entries.size <= RECENT_BATCHES) return;
			this.entries.delete(entry.id);
		}
	}
}
