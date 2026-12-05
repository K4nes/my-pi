/**
 * Live status for running delegates. Two surfaces: a footer status line and a
 * widget above the editor. Both clear when nothing is left to report.
 */
import type { TaskState } from "./async.ts";

export interface StatusSink {
	setStatus(key: string, text: string | undefined): void;
	setWidget(key: string, lines: string[] | undefined): void;
}

export interface StatusView {
	text: string | undefined;
	lines: string[] | undefined;
}

const MARK = { running: "●", queued: "○", done: "✓" } as const;

export function statusView(tasks: TaskState[]): StatusView {
	const done = tasks.filter((task) => task.status === "done").length;
	const running = tasks.filter((task) => task.status === "running").length;
	const queued = tasks.filter((task) => task.status === "queued").length;
	if (tasks.length === 0 || running + queued === 0) return { text: undefined, lines: undefined };
	const parts = [`${done}/${tasks.length} done`, `${running} running`];
	if (queued > 0) parts.push(`${queued} queued`);
	return {
		text: `◆ subagents ${parts.join(" · ")}`,
		lines: tasks.map((task) => `${MARK[task.status]} ${task.id}  ${task.agent}  ${task.status}`),
	};
}

export class SubagentStatus {
	private readonly sink: StatusSink;
	private readonly key: string;

	constructor(sink: StatusSink, key = "subagents") {
		this.sink = sink;
		this.key = key;
	}

	render(tasks: TaskState[]): void {
		const view = statusView(tasks);
		try {
			this.sink.setStatus(this.key, view.text);
			this.sink.setWidget(this.key, view.lines);
		} catch {
			// A host without UI (print mode) must not break delegation.
		}
	}

	clear(): void {
		this.render([]);
	}
}
