/**
 * In-process launcher: a delegate is an AgentSession in the parent process.
 * One ModelRuntime is shared by every delegate, so fan-out costs context, not a runtime.
 */
import {
	type AgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	createAgentSession,
	getAgentDir,
	type ThinkingLevel,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentResult } from "./runner.ts";
import { prepareTask, webExtensionPaths } from "./runner.ts";
import type { AsyncTaskSpec, Launch } from "./async.ts";
import { THINKING_LEVELS } from "./config.ts";

/** Rough token estimate. Cheap on purpose, used only to stop a runaway delegate. */
function estimateTokens(messages: unknown[]): number {
	let chars = 0;
	for (const message of messages) {
		const content = (message as { content?: unknown }).content;
		if (typeof content === "string") {
			chars += content.length;
			continue;
		}
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			const text = (block as { text?: unknown }).text;
			if (typeof text === "string") chars += text.length;
		}
	}
	return Math.round(chars / 4);
}

function usageOf(messages: unknown[]): AgentResult["usage"] {
	const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	for (const message of messages) {
		const usage = (message as { usage?: Record<string, number | { total?: number }> }).usage;
		if (!usage) continue;
		for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
			const value = usage[key];
			if (typeof value === "number") total[key] += value;
		}
		const cost = usage.cost;
		if (typeof cost === "object" && typeof cost?.total === "number") total.cost += cost.total;
	}
	return total;
}

function lastAssistant(session: AgentSession): { text: string; stopReason?: string; error?: string } {
	for (let index = session.messages.length - 1; index >= 0; index -= 1) {
		const message = session.messages[index] as {
			role?: string;
			content?: Array<{ type?: string; text?: string }>;
			stopReason?: string;
			errorMessage?: string;
		};
		if (message.role !== "assistant") continue;
		const text = (message.content ?? [])
			.filter((block) => block.type === "text")
			.map((block) => block.text ?? "")
			.join("");
		return { text, ...(message.stopReason ? { stopReason: message.stopReason } : {}), ...(message.errorMessage ? { error: message.errorMessage } : {}) };
	}
	return { text: "" };
}

export interface InProcessOptions {
	/** Context budget per delegate. Pi has no per-session cap, so the launcher enforces one. */
	budgetTokens?: number;
	/** Wall-clock limit per delegate, matching the detached path. */
	timeoutMs?: number;
	runtime?: Promise<ModelRuntime>;
}

export function createInProcessLaunch(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	options: InProcessOptions = {},
): Launch {
	const runtime = options.runtime ?? ModelRuntime.create();
	const budget = options.budgetTokens ?? 120_000;
	const timeout = options.timeoutMs ?? 10 * 60_000;
	return (spec: AsyncTaskSpec, signal: AbortSignal) => ({
		done: runInProcess(pi, ctx, spec, signal, runtime, budget, timeout),
	});
}

async function runInProcess(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	spec: AsyncTaskSpec,
	signal: AbortSignal,
	runtimePromise: Promise<ModelRuntime>,
	budgetTokens: number,
	timeoutMs: number,
): Promise<AgentResult> {
	const prepared = await prepareTask(pi, ctx, spec, signal);
	if (!prepared.ok) return prepared.result;
	const task = prepared.task;
	const runtime = await runtimePromise;
	const slash = task.model?.indexOf("/") ?? -1;
	const provider = slash > 0 ? task.model?.slice(0, slash) : undefined;
	const modelId = slash > 0 ? task.model?.slice(slash + 1) : undefined;
	const model = provider && modelId ? runtime.getModel(provider, modelId) : undefined;
	const thinking = (THINKING_LEVELS as readonly string[]).includes(task.thinking)
		? (task.thinking as ThinkingLevel)
		: undefined;
	const loader = new DefaultResourceLoader({
		cwd: task.cwd,
		agentDir: getAgentDir(),
		noExtensions: true,
		additionalExtensionPaths: webExtensionPaths(task.profile),
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPrompt: task.systemPrompt,
	});
	await loader.reload();
	let session: AgentSession;
	try {
		session = (
			await createAgentSession({
				cwd: task.cwd,
				resourceLoader: loader,
				sessionManager: SessionManager.inMemory(),
				modelRuntime: runtime,
				...(model ? { model } : {}),
				tools: task.profile.tools,
				...(thinking ? { thinkingLevel: thinking } : {}),
			})
		).session;
	} catch (error) {
		return task.snapshot("failed", error instanceof Error ? error.message : String(error));
	}

	let overBudget = false;
	let timedOut = false;
	const onAbort = () => {
		void session.abort();
	};
	const timer = setTimeout(() => {
		timedOut = true;
		void session.abort();
	}, timeoutMs);
	timer.unref?.();
	signal.addEventListener("abort", onAbort, { once: true });
	const unsubscribe = session.subscribe((event) => {
		if (event.type !== "turn_end" || overBudget) return;
		if (estimateTokens(session.messages) > budgetTokens) {
			overBudget = true;
			void session.abort();
		}
	});

	try {
		await session.prompt(task.prompt);
	} catch (error) {
		task.partial.usage = usageOf(session.messages);
		return task.snapshot("failed", error instanceof Error ? error.message : String(error));
	} finally {
		clearTimeout(timer);
		unsubscribe();
		signal.removeEventListener("abort", onAbort);
	}

	const last = lastAssistant(session);
	task.partial.text = last.text;
	task.partial.stopReason = last.stopReason;
	task.partial.error = last.error;
	task.partial.usage = usageOf(session.messages);
	session.dispose();

	if (signal.aborted) return task.snapshot("aborted", "Subagent was aborted by the parent.");
	if (timedOut) return task.snapshot("failed", `Subagent timed out after ${Math.round(timeoutMs / 60_000)} minutes.`);
	if (overBudget) return task.snapshot("failed", `Context budget of ${budgetTokens} tokens exceeded; the delegate was stopped.`);
	if (last.stopReason === "error" || last.stopReason === "aborted") {
		return task.snapshot("failed", last.error || `Subagent stopped with reason ${last.stopReason}.`);
	}
	return task.snapshot("completed", undefined, 0, last.text || "(no final text)");
}
