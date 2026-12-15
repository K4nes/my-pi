/**
 * Spend governor for delegates. One cap per delegate, one for the batch, each in
 * tokens or dollars. Tokens are measured from `usage` when the provider reports
 * it, otherwise from a cheap content estimate, so a runaway delegate is stopped
 * even on a provider that reports nothing.
 */

export const DEFAULT_TASK_TOKENS = 120_000;

/** Flat estimate for one image block; providers bill images apart from text. */
export const IMAGE_TOKENS = 1_000;

const CHARS_PER_TOKEN = 4;

export type Breach = "tokens" | "cost";

export interface BudgetCaps {
	/** Per-delegate token cap. Default `DEFAULT_TASK_TOKENS`. */
	maxTokens?: number;
	/** Per-delegate dollar cap, when the provider reports cost. */
	maxCostUsd?: number;
	maxBatchTokens?: number;
	maxBatchCostUsd?: number;
}

export interface Spend {
	tokens: number;
	costUsd: number;
}

export interface SpendSnapshot extends Spend {
	tokenCap: number | undefined;
	costCapUsd: number | undefined;
}

export interface Observed extends Spend {
	/** Set once this delegate is over its own cap. */
	breach?: Breach;
	/** Set once the whole batch is over a cap, carrying the reason. */
	batch?: string;
}

function blockTokens(block: unknown): number {
	if (typeof block !== "object" || block === null) return 0;
	const type = "type" in block ? block.type : undefined;
	if (type === "text" && "text" in block && typeof block.text === "string") return block.text.length;
	if (type === "thinking" && "thinking" in block && typeof block.thinking === "string") {
		return block.thinking.length;
	}
	if (type === "toolCall" && "arguments" in block) {
		try {
			return JSON.stringify(block.arguments)?.length ?? 0;
		} catch {
			return 0;
		}
	}
	return 0;
}

function reportedUsage(message: unknown): UsageTotals {
	const usage = (message as { usage?: unknown }).usage;
	if (typeof usage !== "object" || usage === null) return { tokens: 0, costUsd: 0 };
	const read = (key: string): number => {
		const value = (usage as Record<string, unknown>)[key];
		return typeof value === "number" && Number.isFinite(value) ? value : 0;
	};
	const cost = (usage as { cost?: unknown }).cost;
	const total =
		typeof cost === "object" && cost !== null && typeof (cost as { total?: unknown }).total === "number"
			? (cost as { total: number }).total
			: 0;
	return {
		tokens: read("input") + read("output") + read("cacheRead") + read("cacheWrite"),
		costUsd: total,
	};
}

interface UsageTotals {
	tokens: number;
	costUsd: number;
}

/** Tokens and dollars one message added. A reported `usage` is authoritative. */
export function messageSpend(message: unknown): Spend {
	const reported = reportedUsage(message);
	let chars = 0;
	let images = 0;
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") chars += content.length;
	else if (Array.isArray(content)) {
		for (const block of content) {
			if (typeof block === "object" && block !== null && "type" in block && block.type === "image") {
				images += 1;
				continue;
			}
			chars += blockTokens(block);
		}
	}
	const estimated = Math.round(chars / CHARS_PER_TOKEN) + images * IMAGE_TOKENS;
	return { tokens: Math.max(estimated, reported.tokens), costUsd: reported.costUsd };
}

export function formatSpend(snapshot: SpendSnapshot | undefined): string | undefined {
	if (!snapshot) return undefined;
	if (snapshot.costUsd === 0 && snapshot.costCapUsd === undefined) return undefined;
	const spent = `$${snapshot.costUsd.toFixed(2)}`;
	return snapshot.costCapUsd === undefined ? spent : `${spent} / $${snapshot.costCapUsd.toFixed(2)}`;
}

function formatTokens(value: number): string {
	return Math.round(value).toLocaleString("en-US");
}

export class BudgetGovernor {
	private readonly caps: Required<Pick<BudgetCaps, "maxTokens">> & Omit<BudgetCaps, "maxTokens">;
	private readonly tasks = new Map<string, Spend>();
	private total: Spend = { tokens: 0, costUsd: 0 };
	private batchReason: string | undefined;

	constructor(caps: BudgetCaps = {}) {
		this.caps = {
			...caps,
			maxTokens: caps.maxTokens ?? DEFAULT_TASK_TOKENS,
		};
	}

	/** Records one `message_end`. Returns the delegate's spend and any cap it crossed. */
	observe(taskId: string, message: unknown): Observed {
		const spend = messageSpend(message);
		const task = this.tasks.get(taskId) ?? { tokens: 0, costUsd: 0 };
		task.tokens += spend.tokens;
		task.costUsd += spend.costUsd;
		this.tasks.set(taskId, task);
		this.total = { tokens: this.total.tokens + spend.tokens, costUsd: this.total.costUsd + spend.costUsd };

		const breach = this.taskBreach(task);
		const batch = this.batchBreach();
		return {
			tokens: task.tokens,
			costUsd: task.costUsd,
			...(breach ? { breach } : {}),
			...(batch ? { batch } : {}),
		};
	}

	taskSpend(taskId: string): SpendSnapshot {
		const task = this.tasks.get(taskId) ?? { tokens: 0, costUsd: 0 };
		return {
			...task,
			tokenCap: this.caps.maxTokens,
			costCapUsd: this.caps.maxCostUsd,
		};
	}

	batchSpend(): SpendSnapshot {
		return {
			...this.total,
			tokenCap: this.caps.maxBatchTokens,
			costCapUsd: this.caps.maxBatchCostUsd,
		};
	}

	/** Plain sentence naming the cap a delegate crossed, for its result error. */
	breachMessage(taskId: string, breach: Breach): string {
		const spend = this.taskSpend(taskId);
		if (breach === "tokens") {
			return `Token budget of ${formatTokens(spend.tokenCap ?? 0)} exceeded (${formatTokens(spend.tokens)} estimated).`;
		}
		return `Cost budget of $${(spend.costCapUsd ?? 0).toFixed(2)} exceeded ($${spend.costUsd.toFixed(2)}).`;
	}

	private taskBreach(task: Spend): Breach | undefined {
		if (this.caps.maxTokens !== undefined && task.tokens > this.caps.maxTokens) return "tokens";
		if (this.caps.maxCostUsd !== undefined && task.costUsd > this.caps.maxCostUsd) return "cost";
		return undefined;
	}

	private batchBreach(): string | undefined {
		if (this.batchReason) return this.batchReason;
		if (this.caps.maxBatchTokens !== undefined && this.total.tokens > this.caps.maxBatchTokens) {
			this.batchReason = `Batch token cap of ${formatTokens(this.caps.maxBatchTokens)} exceeded (${formatTokens(this.total.tokens)}).`;
		} else if (this.caps.maxBatchCostUsd !== undefined && this.total.costUsd > this.caps.maxBatchCostUsd) {
			this.batchReason = `Batch cost cap of $${this.caps.maxBatchCostUsd.toFixed(2)} exceeded ($${this.total.costUsd.toFixed(2)}).`;
		}
		return this.batchReason;
	}
}
