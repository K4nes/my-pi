/**
 * In-process launcher: a delegate is an AgentSession in the parent process.
 * One ModelRuntime is shared by every delegate, so fan-out costs context, not a runtime.
 */
import {
	type AgentSession,
	DefaultResourceLoader,
	type InlineExtension,
	isToolCallEventType,
	ModelRuntime,
	SessionManager,
	createAgentSession,
	getAgentDir,
	type ThinkingLevel,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { applyDefaultShellTimeout, resolveDefaultShellTimeoutSeconds } from "../shared/shell-utils.ts";
import type { AgentResult } from "./runner.ts";
import { prepareTask } from "./runner.ts";
import type { AsyncTaskSpec, Launch } from "./async.ts";
import { BudgetGovernor, type Breach } from "./budget.ts";
import { THINKING_LEVELS } from "./config.ts";
import { delegateResourceOptions } from "./invocation.ts";
import { createIdleWatchdog, formatIdleStallError, resolveSubagentIdleMs } from "./watchdog.ts";

/** Inline extension injected into extensionless delegates so hung shell commands time out natively. */
export function createDelegateShellTimeoutExtension(timeoutSeconds: number): InlineExtension {
	return {
		name: "my-pi-subagent-shell-timeout",
		hidden: true,
		factory: (delegatePi) => {
			delegatePi.on("tool_call", (event) => {
				if (!isToolCallEventType("bash", event) && !isToolCallEventType("powershell", event)) return;
				applyDefaultShellTimeout(event.input, timeoutSeconds);
			});
		},
	};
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
	/** Per-delegate token cap. Defaults to `DEFAULT_TASK_TOKENS`. */
	budgetTokens?: number;
	/** Dollar caps, when the provider reports cost. */
	maxCostUsd?: number;
	maxBatchTokens?: number;
	maxBatchCostUsd?: number;
	/** Wall-clock limit per delegate, matching the detached path. */
	timeoutMs?: number;
	/** Idle-activity abort limit; defaults to `PI_SUBAGENT_IDLE_MS` (180s). Pass `null` to disable. */
	idleTimeoutMs?: number | null;
	/** Default bash/powershell timeout in seconds; defaults to `PI_SHELL_DEFAULT_TIMEOUT_S` (180s). Pass `null` to disable. */
	shellTimeoutSeconds?: number | null;
	runtime?: Promise<ModelRuntime>;
	/** Shared across one batch, so the batch caps and the spend report agree. */
	governor?: BudgetGovernor;
	/** Called once when a batch cap is crossed, so the pool can stop what is left. */
	onBatchBreach?: (reason: string) => void;
}

export function createInProcessLaunch(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	options: InProcessOptions = {},
): Launch {
	let runtime = options.runtime;
	// A rejected create is not memoized, so the next delegate retries instead of inheriting it.
	const runtimeFor = (): Promise<ModelRuntime> => {
		if (runtime) return runtime;
		const created = ModelRuntime.create().catch((error: unknown) => {
			runtime = undefined;
			throw error;
		});
		runtime = created;
		return created;
	};
	const governor =
		options.governor ??
		new BudgetGovernor({
			...(options.budgetTokens !== undefined ? { maxTokens: options.budgetTokens } : {}),
			...(options.maxCostUsd !== undefined ? { maxCostUsd: options.maxCostUsd } : {}),
			...(options.maxBatchTokens !== undefined ? { maxBatchTokens: options.maxBatchTokens } : {}),
			...(options.maxBatchCostUsd !== undefined ? { maxBatchCostUsd: options.maxBatchCostUsd } : {}),
		});
	const timeout = options.timeoutMs ?? 10 * 60_000;
	const idleTimeoutMs = options.idleTimeoutMs === null ? undefined : (options.idleTimeoutMs ?? resolveSubagentIdleMs());
	const shellTimeoutSeconds =
		options.shellTimeoutSeconds === null ? undefined : (options.shellTimeoutSeconds ?? resolveDefaultShellTimeoutSeconds());
	const onBatchBreach = options.onBatchBreach;
	return (spec: AsyncTaskSpec, signal: AbortSignal) => ({
		done: runInProcess(
			pi,
			ctx,
			spec,
			signal,
			runtimeFor,
			governor,
			timeout,
			idleTimeoutMs,
			shellTimeoutSeconds,
			onBatchBreach,
		),
	});
}

async function runInProcess(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	spec: AsyncTaskSpec,
	signal: AbortSignal,
	runtimeFor: () => Promise<ModelRuntime>,
	governor: BudgetGovernor,
	timeoutMs: number,
	idleTimeoutMs: number | undefined,
	shellTimeoutSeconds: number | undefined,
	onBatchBreach: ((reason: string) => void) | undefined,
): Promise<AgentResult> {
	const prepared = await prepareTask(pi, ctx, spec, signal);
	if (!prepared.ok) return prepared.result;
	const task = prepared.task;
	if (signal.aborted) return task.snapshot("aborted", "Subagent was aborted before starting.");
	let runtime: ModelRuntime;
	try {
		runtime = await runtimeFor();
	} catch (error) {
		return task.snapshot("failed", `Could not create the model runtime: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (signal.aborted) return task.snapshot("aborted", "Subagent was aborted before starting.");
	const slash = task.model?.indexOf("/") ?? -1;
	const provider = slash > 0 ? task.model?.slice(0, slash) : undefined;
	const modelId = slash > 0 ? task.model?.slice(slash + 1) : undefined;
	const model = provider && modelId ? runtime.getModel(provider, modelId) : undefined;
	// A configured model the runtime cannot resolve must fail here, not run on the default and mis-attribute spend.
	if (task.invocation.modelExplicit && !model) {
		return task.snapshot(
			"failed",
			`Unknown model "${task.model}". Set a valid provider/model in /subagents, or omit it to inherit the parent model.`,
		);
	}
	const thinking = task.thinking && (THINKING_LEVELS as readonly string[]).includes(task.thinking)
		? (task.thinking as ThinkingLevel)
		: undefined;
	const loader = new DefaultResourceLoader({
		...delegateResourceOptions(task.invocation, task.cwd, getAgentDir()),
		...(shellTimeoutSeconds !== undefined
			? { extensionFactories: [createDelegateShellTimeoutExtension(shellTimeoutSeconds)] }
			: {}),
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
	if (signal.aborted) {
		session.dispose();
		return task.snapshot("aborted", "Subagent was aborted before starting.");
	}

	let budgetError: string | undefined;
	let batchError: string | undefined;
	let timedOut = false;
	let stalled = false;
	const onAbort = () => {
		void session.abort();
	};
	const timer = setTimeout(() => {
		timedOut = true;
		void session.abort();
	}, timeoutMs);
	timer.unref?.();
	const idleWatchdog = createIdleWatchdog(idleTimeoutMs, () => {
		if (timedOut) return;
		stalled = true;
		void session.abort();
	});
	if (signal.aborted) onAbort();
	else signal.addEventListener("abort", onAbort, { once: true });
	const unsubscribe = session.subscribe((event) => {
		idleWatchdog.touch();
		if (event.type === "tool_execution_start") {
			const toolName = (event as { toolName?: unknown }).toolName;
			if (typeof toolName === "string" && toolName) task.partial.lastTool = toolName;
			task.partial.toolCalls += 1;
			return;
		}
		if (event.type !== "message_end") return;
		const observed = governor.observe(spec.id, event.message);
		if (observed.breach && budgetError === undefined) {
			budgetError = governor.breachMessage(spec.id, observed.breach as Breach);
			void session.abort();
		}
		if (observed.batch && batchError === undefined) {
			batchError = observed.batch;
			onBatchBreach?.(observed.batch);
			void session.abort();
		}
	});

	try {
		if (signal.aborted) return task.snapshot("aborted", "Subagent was aborted before starting.");
		await session.prompt(task.prompt);
		const last = lastAssistant(session);
		task.partial.text = last.text;
		task.partial.stopReason = last.stopReason;
		task.partial.error = last.error;
		task.partial.usage = usageOf(session.messages);
		if (signal.aborted) return task.snapshot("aborted", "Subagent was aborted by the parent.");
		if (timedOut) return task.snapshot("timeout", `Subagent timed out after ${Math.round(timeoutMs / 60_000)} minutes.`);
		if (stalled && idleTimeoutMs !== undefined) {
			return task.snapshot("timeout", formatIdleStallError(idleTimeoutMs, task.partial.lastTool));
		}
		if (batchError) return task.snapshot("budget", batchError);
		if (budgetError) return task.snapshot("budget", budgetError);
		if (last.stopReason === "error" || last.stopReason === "aborted") {
			return task.snapshot("failed", last.error || `Subagent stopped with reason ${last.stopReason}.`);
		}
		return task.snapshot("completed", undefined, 0, last.text || "(no final text)");
	} catch (error) {
		task.partial.usage = usageOf(session.messages);
		if (signal.aborted) return task.snapshot("aborted", "Subagent was aborted by the parent.");
		if (timedOut) return task.snapshot("timeout", `Subagent timed out after ${Math.round(timeoutMs / 60_000)} minutes.`);
		if (stalled && idleTimeoutMs !== undefined) {
			return task.snapshot("timeout", formatIdleStallError(idleTimeoutMs, task.partial.lastTool));
		}
		return task.snapshot("failed", error instanceof Error ? error.message : String(error));
	} finally {
		clearTimeout(timer);
		idleWatchdog.stop();
		unsubscribe();
		signal.removeEventListener("abort", onAbort);
		session.dispose();
	}
}
