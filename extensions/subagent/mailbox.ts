/**
 * Batches settled delegates into one message so a burst of completions does not
 * cause a burst of wake-ups. Delivery timing is Pi's: `sendMessage` steers a
 * running turn and starts one when idle (`agent-session.js:2006`).
 */

import { type SettledRun, formatSettleLine } from "./async.ts";

export class ResultMailbox {
	private readonly pending: SettledRun[] = [];
	private timer: NodeJS.Timeout | undefined;

	private readonly deliver: (message: string, count: number) => void;
	private readonly delayMs: number;

	constructor(deliver: (message: string, count: number) => void, delayMs = 250) {
		this.deliver = deliver;
		this.delayMs = delayMs;
	}

	push(run: SettledRun): void {
		this.pending.push(run);
		if (this.timer) return;
		this.timer = setTimeout(() => this.flush(), this.delayMs);
		this.timer.unref?.();
	}

	/** Sends everything pending now. Called on settle debounce and on shutdown. */
	flush(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		if (this.pending.length === 0) return;
		const runs = this.pending.splice(0);
		this.deliver(runs.map(formatSettleLine).join("\n\n"), runs.length);
	}

	get size(): number {
		return this.pending.length;
	}
}
