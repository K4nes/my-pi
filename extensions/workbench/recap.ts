import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { TodoItem } from "../shared/session-state.ts";
import { sumUsage } from "../shared/usage.ts";

export interface RecapToolCount {
	name: string;
	count: number;
}

export interface RecapDecision {
	question: string;
	answer?: string;
}

export interface Recap {
	startedAt: number;
	userTurns: number;
	assistantTurns: number;
	cost: number;
	input: number;
	output: number;
	tools: RecapToolCount[];
	files: string[];
	decisions: RecapDecision[];
	todosDone: number;
	todosTotal: number;
}

const WRITE_TOOLS = new Set(["edit", "write"]);
const DECISION_TYPES = new Set(["pi-ask", "pi-dev-ask"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseArgs(raw: unknown): unknown {
	if (typeof raw !== "string") return raw;
	try {
		return JSON.parse(raw);
	} catch {
		return undefined;
	}
}

function pathFromArgs(raw: unknown): string | undefined {
	const args = parseArgs(raw);
	if (!isRecord(args)) return undefined;
	return typeof args.path === "string" && args.path.trim() ? args.path.trim() : undefined;
}

function readDecision(data: unknown): RecapDecision | undefined {
	if (!isRecord(data)) return undefined;
	const question = typeof data.question === "string" ? data.question : typeof data.prompt === "string" ? data.prompt : "";
	const answer = typeof data.answer === "string" ? data.answer : typeof data.choice === "string" ? data.choice : undefined;
	if (!question && !answer) return undefined;
	return { question: question || answer || "", ...(answer ? { answer } : {}) };
}

function parseTimestamp(raw: unknown): number | undefined {
	if (typeof raw === "number" && Number.isFinite(raw)) return raw;
	if (typeof raw === "string") {
		const parsed = Date.parse(raw);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

export function buildRecap(
	entries: readonly SessionEntry[],
	todos: readonly TodoItem[] = [],
	now: number = Date.now(),
): Recap {
	const toolCounts = new Map<string, number>();
	const files = new Set<string>();
	const decisions: RecapDecision[] = [];
	let userTurns = 0;
	let assistantTurns = 0;
	let startedAt: number | undefined;

	for (const entry of entries) {
		startedAt ??= parseTimestamp((entry as { timestamp?: unknown }).timestamp);

		if (entry.type === "custom") {
			const customType = (entry as { customType?: unknown }).customType;
			if (typeof customType === "string" && DECISION_TYPES.has(customType)) {
				const decision = readDecision((entry as { data?: unknown }).data);
				if (decision) decisions.push(decision);
			}
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message;

		if (message.role === "user") {
			userTurns++;
			continue;
		}
		if (message.role === "toolResult") {
			toolCounts.set(message.toolName, (toolCounts.get(message.toolName) ?? 0) + 1);
			if (message.toolName === "codemode") {
				const details = (message as { details?: unknown }).details;
				const calls = isRecord(details) ? details.calls : undefined;
				if (!Array.isArray(calls)) continue;
				for (const call of calls) {
					if (!isRecord(call) || call.status !== "ok") continue;
					if (typeof call.name !== "string" || !WRITE_TOOLS.has(call.name)) continue;
					const path = pathFromArgs(call.args);
					if (path) files.add(path);
				}
			}
			continue;
		}
		if (message.role !== "assistant") continue;
		assistantTurns++;
		for (const block of message.content) {
			if (block.type !== "toolCall" || !WRITE_TOOLS.has(block.name)) continue;
			const path = pathFromArgs(block.arguments);
			if (path) files.add(path);
		}
	}

	const usage = sumUsage(entries);
	const tools = [...toolCounts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
	return {
		startedAt: startedAt ?? now,
		userTurns,
		assistantTurns,
		cost: usage.cost,
		input: usage.input,
		output: usage.output,
		tools,
		files: [...files],
		decisions,
		todosDone: todos.filter((todo) => todo.status === "done").length,
		todosTotal: todos.length,
	};
}
