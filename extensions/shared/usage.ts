import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export interface UsageSnapshot {
	cost: number;
	input: number;
	output: number;
	rate: number | undefined;
	cacheRead: number;
	cacheWrite: number;
	cacheHitRate: number | undefined;
}

interface UsageFields {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: { total?: number };
}

/** Sum usage from the same sources Pi's own footer counts: messages, tool results, summaries, and appended usage. */
export function sumUsage(entries: readonly SessionEntry[]): UsageSnapshot {
	let cost = 0;
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let cacheHitRate: number | undefined;
	let rate: number | undefined;

	const add = (usage: UsageFields | undefined): void => {
		if (!usage) return;
		cost += usage.cost?.total ?? 0;
		input += usage.input ?? 0;
		output += usage.output ?? 0;
		cacheRead += usage.cacheRead ?? 0;
		cacheWrite += usage.cacheWrite ?? 0;
	};

	for (const entry of entries) {
		if (entry.type === "usage") {
			add(entry.usage);
			continue;
		}
		if (entry.type === "message") {
			const message = entry.message;
			if (message.role === "assistant") {
				add(message.usage);
				// Latest turn with prompt tokens: measures whether this turn's prompt hit cache. Cache-warm
				// entries are not prompt turns, so they must not set this.
				const promptTokens =
					(message.usage?.input ?? 0) + (message.usage?.cacheRead ?? 0) + (message.usage?.cacheWrite ?? 0);
				cacheHitRate = promptTokens > 0 ? ((message.usage?.cacheRead ?? 0) / promptTokens) * 100 : undefined;
				// Keep the last valid speed reading across 0-output / tool-only turns.
				const generated = message.usage?.output ?? 0;
				const duration = message.durationMs;
				if (generated > 0 && typeof duration === "number" && duration > 0) rate = generated / (duration / 1000);
			} else if (message.role === "toolResult" && message.usage) {
				add(message.usage);
			}
			continue;
		}
		if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) add(entry.usage);
	}

	return { cost, input, output, rate, cacheRead, cacheWrite, cacheHitRate };
}
