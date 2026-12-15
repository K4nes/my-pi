/**
 * Live status for running delegates. Two surfaces: a footer status line and a
 * widget above the editor. Both clear when nothing is left to report.
 */
import { type TaskState, statusGlyph } from "./async.ts";

export interface StatusSink {
	setStatus(key: string, text: string | undefined): void;
	setWidget(key: string, lines: string[] | undefined): void;
}

export interface StatusView {
	text: string | undefined;
	lines: string[] | undefined;
}

const WIDGET_KEY = "subagents";
const REASON_LIMIT = 80;
const FAILED_OUTCOMES = new Set<TaskState["outcome"]>(["failed", "timeout", "budget"]);
const SKIPPED_OUTCOMES = new Set<TaskState["outcome"]>(["skipped", "aborted"]);

function mark(task: TaskState): string {
	if (task.status === "running") return "●";
	if (task.status === "queued") return "○";
	return statusGlyph(task.outcome ?? "completed");
}

function count(tasks: TaskState[], match: (task: TaskState) => boolean): number {
	return tasks.filter(match).length;
}

function summary(tasks: TaskState[]): string {
	const done = count(tasks, (task) => task.status === "done" && (task.outcome ?? "completed") === "completed");
	const running = count(tasks, (task) => task.status === "running");
	const queued = count(tasks, (task) => task.status === "queued");
	const failed = count(tasks, (task) => task.status === "done" && FAILED_OUTCOMES.has(task.outcome));
	const skipped = count(tasks, (task) => task.status === "done" && SKIPPED_OUTCOMES.has(task.outcome));
	const parts = [`${done}/${tasks.length} done`];
	if (running > 0) parts.push(`${running} running`);
	if (queued > 0) parts.push(`${queued} queued`);
	if (failed > 0) parts.push(`${failed} failed`);
	if (skipped > 0) parts.push(`${skipped} skipped`);
	return parts.join(" · ");
}

function isActive(tasks: TaskState[]): boolean {
	return tasks.some((task) => task.status !== "done");
}

function line(task: TaskState): string {
	const retried = task.attempts && task.attempts > 1 ? ` ↻${task.attempts}` : "";
	const label = task.status === "done" ? (task.outcome ?? "done") : task.status;
	const reason = task.reason ? ` · ${task.reason.replace(/\s+/g, " ").slice(0, REASON_LIMIT)}` : "";
	return `${mark(task)} ${task.id}  ${task.agent}  ${label}${retried}${reason}`;
}

/** `spend` is the batch's live cost, already formatted (see `formatSpend`). */
export function statusView(tasks: TaskState[], spend?: string): StatusView {
	if (!isActive(tasks)) return { text: undefined, lines: undefined };
	return {
		text: `◆ subagents ${summary(tasks)}${spend ? ` · ${spend}` : ""}`,
		lines: tasks.map(line),
	};
}

function statusKey(batchId: string): string {
	return `subagents:${batchId}`;
}

/** One footer slot per batch, one shared widget. A finished batch clears only its own slot. */
export class BatchStatusBoard {
	private readonly sink: StatusSink;
	private readonly active = new Map<string, { tasks: TaskState[]; spend?: string }>();

	constructor(sink: StatusSink) {
		this.sink = sink;
	}

	update(batchId: string, tasks: TaskState[], spend?: string): void {
		const view = statusView(tasks, spend);
		if (view.text === undefined) this.active.delete(batchId);
		else this.active.set(batchId, { tasks, ...(spend ? { spend } : {}) });
		try {
			this.sink.setStatus(statusKey(batchId), view.text);
			this.sink.setWidget(WIDGET_KEY, this.lines());
		} catch {
			// A host without UI (print mode) must not break delegation.
		}
	}

	clear(batchId: string): void {
		this.update(batchId, []);
	}

	clearAll(): void {
		for (const batchId of [...this.active.keys()]) this.update(batchId, []);
	}

	get size(): number {
		return this.active.size;
	}

	private lines(): string[] | undefined {
		const batches = [...this.active.entries()];
		if (batches.length === 0) return undefined;
		const first = batches[0]![1];
		if (batches.length === 1) return statusView(first.tasks, first.spend).lines;
		return batches.flatMap(([batchId, entry]) => [
			`${batchId} · ${summary(entry.tasks)}${entry.spend ? ` · ${entry.spend}` : ""}`,
			...(statusView(entry.tasks, entry.spend).lines ?? []).map((line) => `  ${line}`),
		]);
	}
}
