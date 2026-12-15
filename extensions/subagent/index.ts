import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { artifactBody, checkOutputSchema, inlineBudget, writeArtifact } from "./artifacts.ts";
import { BudgetGovernor, formatSpend } from "./budget.ts";
import { maxConcurrency } from "./config.ts";
import { loadAgents } from "./registry.ts";
import { ResourceScheduler } from "./scheduler.ts";
import { withWorktree } from "./worktree.ts";
import {
	AsyncBatch,
	type AsyncHandle,
	type AsyncTaskSpec,
	FAILURE_POLICIES,
	MAX_RETRIES,
	parseAsyncSpec,
	type SettledRun,
	statusGlyph,
} from "./async.ts";
import {
	batchLimitError,
	dispatchGate,
	resolvePermissionMode,
} from "./invocation.ts";
import { createInProcessLaunch } from "./inprocess.ts";
import { ResultMailbox } from "./mailbox.ts";
import { BatchRegistry, newBatchId } from "./registry-batches.ts";
import { BatchStatusBoard } from "./status.ts";
import {
	aggregateUsage,
	type AgentResult,
	batchConcurrency,
	creditUsage,
	formatResult,
	hasWriter,
	runPool,
	runTask,
	type SubagentDetails,
	type TaskRequest,
} from "./runner.ts";
import { configureSubagents } from "./ui.ts";

let registry: BatchRegistry | undefined;
let board: BatchStatusBoard | undefined;

function agentNames(): string[] {
	return loadAgents().agents.map((agent) => agent.name);
}

function batchRegistry(): BatchRegistry {
	registry ??= new BatchRegistry();
	return registry;
}

function statusBoard(ctx: ExtensionContext): BatchStatusBoard {
	board ??= new BatchStatusBoard(ctx.ui);
	return board;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function toolResult(text: string, isError = false) {
	return {
		content: [{ type: "text" as const, text }],
		details: { results: [], isError } satisfies SubagentDetails,
		isError,
	};
}

function toolError(text: string): ReturnType<typeof toolResult> {
	return toolResult(`Error: ${text}`, true);
}

function usageFallback(ctx: ExtensionContext): { provider: string; model: string } | undefined {
	return ctx.model ? { provider: ctx.model.provider, model: ctx.model.id } : undefined;
}

function failedResult(agent: string, task: string, status: "failed" | "aborted", error: string): AgentResult {
	return {
		agent,
		model: undefined,
		task,
		status,
		output: "",
		error,
		toolCalls: 0,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
		durationMs: 0,
		exitCode: null,
	};
}

/** Save the full output, then enforce `outputSchema` on a completed delegate. */
function settleResult(
	result: AgentResult,
	spec: { id: string; outputSchema?: Record<string, unknown> },
	batchId: string,
): AgentResult {
	const artifactPath = writeArtifact({ batchId, taskId: spec.id, text: artifactBody(result) });
	const settled: AgentResult = artifactPath ? { ...result, artifactPath } : result;
	if (!spec.outputSchema || settled.status !== "completed") return settled;
	const check = checkOutputSchema(settled.output, spec.outputSchema);
	if (check.ok) return settled;
	return { ...settled, status: "failed", error: `outputSchema validation failed: ${check.error}` };
}

interface WorktreeRun {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	request: TaskRequest;
	batchId: string;
	taskId: string;
	scheduler: ResourceScheduler;
	signal?: AbortSignal;
	onProgress?: (snapshot: AgentResult) => void;
}

async function runInWorktree(run: WorktreeRun): Promise<AgentResult> {
	try {
		const { delegate, tree } = await withWorktree(
			{
				repoDir: run.ctx.cwd,
				batchId: run.batchId,
				taskId: run.taskId,
				scheduler: run.scheduler,
				...(run.request.applyPatch ? { apply: true } : {}),
				...(run.signal ? { signal: run.signal } : {}),
			},
			(dir) => runTask(run.pi, run.ctx, { ...run.request, cwd: dir }, run.signal, run.onProgress),
		);
		return {
			...delegate,
			worktree: {
				dir: tree.dir,
				diffstat: tree.diffstat,
				...(tree.patchPath ? { patchPath: tree.patchPath } : {}),
				...(tree.applied ? { applied: tree.applied } : {}),
			},
		};
	} catch (error) {
		const detail = errorText(error);
		if (run.signal?.aborted) return failedResult(run.request.agent, run.request.task, "aborted", detail);
		return failedResult(run.request.agent, run.request.task, "failed", `Worktree isolation failed: ${detail}`);
	}
}

/** The schema cap is static; `execute()` checks the live cap from `maxConcurrency()`. */
const MAX_TASKS = 32;

const TaskParams = Type.Object({
	agent: StringEnum(agentNames()),
	task: Type.String({ description: "Self-contained task for the subagent" }),
	context: Type.Optional(Type.String({ description: "Extra parent context, decisions, or constraints" })),
	id: Type.Optional(Type.String({ description: "Task id, required in async mode and used by dependsOn" })),
	dependsOn: Type.Optional(
		Type.Array(Type.String(), { description: "Ids that must settle before this task starts (async mode)" }),
	),
	onFailure: Type.Optional(
		StringEnum([...FAILURE_POLICIES], {
			description: "Async mode: what to do when a prerequisite does not complete (default skip)",
		}),
	),
	retries: Type.Optional(
		Type.Integer({
			minimum: 0,
			maximum: MAX_RETRIES,
			description: "Async mode: extra attempts after a transient failure (default 0)",
		}),
	),
	isolation: Type.Optional(
		StringEnum(["shared", "worktree"], {
			description:
				'"worktree" runs the delegate in its own git worktree, so writing delegates run in parallel (default "shared")',
		}),
	),
	applyPatch: Type.Optional(
		Type.Boolean({
			description: "Worktree only: land the delegate's patch in the parent tree once it finishes (default false)",
		}),
	),
	outputSchema: Type.Optional(
		Type.Record(Type.String(), Type.Unknown(), {
			description: "JSON Schema the delegate's output must satisfy; a mismatch settles the task as failed",
		}),
	),
});

const SubagentParams = Type.Object({
	agent: Type.Optional(StringEnum(agentNames(), { description: "Agent for single mode" })),
	task: Type.Optional(Type.String({ description: "Task for single mode" })),
	context: Type.Optional(Type.String({ description: "Extra context for single mode" })),
	tasks: Type.Optional(
		Type.Array(TaskParams, {
			description: "Tasks for this batch; the live concurrency cap bounds how many run at once",
			maxItems: MAX_TASKS,
		}),
	),
	mode: Type.Optional(
		StringEnum(["sync", "async"], {
			description: "sync (default) returns results; async returns handles at once and wakes the chat on each settlement",
		}),
	),
	maxTokens: Type.Optional(
		Type.Integer({ minimum: 1, description: "Per-delegate token cap (default 120000)" }),
	),
	maxCostUsd: Type.Optional(Type.Number({ minimum: 0, description: "Per-delegate dollar cap, when the provider reports cost" })),
	maxBatchTokens: Type.Optional(Type.Integer({ minimum: 1, description: "Batch-wide token cap; crossing it stops what is left" })),
	maxBatchCostUsd: Type.Optional(
		Type.Number({ minimum: 0, description: "Batch-wide dollar cap; crossing it stops what is left" }),
	),
});

export default function subagent(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		board = undefined;
		const interrupted = batchRegistry().unfinished();
		if (interrupted.length === 0 || !ctx.hasUI) return;
		const lines = interrupted
			.slice(0, 3)
			.map((batch) => `${batch.batchId} · ${batch.settled}/${batch.tasks} settled`);
		if (interrupted.length > 3) lines.push(`+${interrupted.length - 3} more`);
		ctx.ui.notify(`Interrupted subagent runs: ${lines.join(" · ")}`, "warning");
	});

	pi.on("session_shutdown", async () => {
		registry?.shutdown();
		registry = undefined;
		board = undefined;
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description:
			"Delegate a self-contained task to an isolated Pi process with its own context. Agents: scout (read-only research), planner (read-only plan), worker (edits + checks), reviewer (read-only diff audit). Use tasks[] for independent work.",
		promptSnippet: "Delegate isolated research, planning, implementation, review, or tests",
		promptGuidelines: [
			"Use subagent when a task is self-contained and would flood the main context, such as broad code scouting, an independent review, or parallel read-only research.",
			`Set mode "async" to keep working while delegates run: handles return at once, dependsOn orders tasks, and settlements arrive as messages. At most ${maxConcurrency()} run at once.`,
			'A prerequisite that does not complete skips its dependents; set onFailure to "continue" to run them anyway or "fail-fast" to stop the batch, and retries (0-3) to retry a transient failure.',
			`For parallel work use tasks[]; up to ${maxConcurrency()} run at once. Same-tree writers serialize on one lock, so set isolation "worktree" to run writing delegates in parallel git worktrees. Change the cap in /subagents.`,
			'Cap spend with maxTokens and maxCostUsd per delegate, or maxBatchTokens and maxBatchCostUsd per batch; a delegate over its cap settles as "budget".',
			"Every delegate's full output is saved under the agent dir's subagent-runs/<batch>/; a clipped result names its file.",
			'Require structured output with outputSchema: a completed delegate whose JSON does not match settles as failed.',
			"Give each subagent concrete paths, constraints, and the exact output you need; it cannot see this conversation.",
			"When a planner returns, give its plan to a worker: pass agent \"worker\" with the plan text in the task, instead of planning again.",
			"Do not delegate a trivial edit, a question the parent can answer directly, or a task that needs interactive user decisions.",
			"Cancel async work with subagent_cancel: pass its batchId, or omit it to cancel every running batch.",
		],
		parameters: SubagentParams,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const requests: TaskRequest[] = params.tasks?.length
				? params.tasks.map((item) => ({
						agent: item.agent,
						task: item.task,
						...(item.context ? { context: item.context } : {}),
						...(item.isolation ? { isolation: item.isolation } : {}),
						...(item.applyPatch ? { applyPatch: true } : {}),
						...(item.outputSchema ? { outputSchema: item.outputSchema } : {}),
					}))
				: params.agent && params.task
					? [{ agent: params.agent, task: params.task, context: params.context }]
					: [];
			if (requests.length === 0) return toolError("provide agent+task or tasks[].");
			const overCap = batchLimitError(requests.length, maxConcurrency());
			if (overCap) return toolError(overCap);

			const mode = resolvePermissionMode(ctx);
			const gate = dispatchGate(mode, hasWriter(requests));
			if (!gate.allowed) {
				const approved = ctx.hasUI
					? await ctx.ui.confirm(`Run writing delegates in "${mode}" mode?`, gate.reason!)
					: false;
				if (!approved) return toolError(`${gate.reason!} Switch to /permissions full, or run this batch yourself.`);
			}

			if (params.mode === "async") {
				if (!params.tasks?.length) return toolError("async mode needs tasks[] with ids.");
				const specs: AsyncTaskSpec[] = [];
				for (const [index, item] of params.tasks.entries()) {
					const parsed = parseAsyncSpec(item, index);
					if (!parsed.ok) return toolError(parsed.error);
					specs.push(parsed.spec);
				}

				const batchId = newBatchId();
				const mailbox = new ResultMailbox((message) => {
					pi.sendMessage(
						{ customType: "subagent-async", content: message, display: true },
						{ triggerTurn: true },
					);
				});
				const batches = batchRegistry();
				const status = statusBoard(ctx);
				// Readers fill the pool; the resource locks serialize the writers among them.
				const concurrency = Math.max(1, Math.min(maxConcurrency(), specs.length));
				const scheduler = new ResourceScheduler({ limit: concurrency });
				const governor = new BudgetGovernor({
					...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
					...(params.maxCostUsd !== undefined ? { maxCostUsd: params.maxCostUsd } : {}),
					...(params.maxBatchTokens !== undefined ? { maxBatchTokens: params.maxBatchTokens } : {}),
					...(params.maxBatchCostUsd !== undefined ? { maxBatchCostUsd: params.maxBatchCostUsd } : {}),
				});
				let halting: AsyncBatch | undefined;
				const inProcess = createInProcessLaunch(pi, ctx, {
					governor,
					onBatchBreach: (reason) => halting?.haltForBudget(reason),
				});
				const launch = (spec: AsyncTaskSpec, batchSignal: AbortSignal) =>
					spec.isolation === "worktree"
						? {
							done: runInWorktree({
								pi,
								ctx,
								request: spec,
								batchId,
								taskId: spec.id,
								scheduler,
								signal: batchSignal,
							}),
						}
						: inProcess(spec, batchSignal);
				let batch: AsyncBatch;
				try {
					batch = new AsyncBatch(
						specs,
						launch,
						(run: SettledRun) => {
							run.result = settleResult(run.result, run.spec, batchId);
							try {
								if (typeof pi.appendUsage === "function") {
									creditUsage([run.result], (record) => pi.appendUsage(record), usageFallback(ctx));
								}
							} catch {
								// A stale runtime must not swallow the completion message.
							}
							batches.settled(batchId, run);
							mailbox.push({ spec: run.spec, result: run.result });
						},
						concurrency,
						(tasks) => {
							status.update(batchId, tasks, formatSpend(governor.batchSpend()));
							batches.taskUpdate(batchId, tasks);
						},
						{ scheduler },
					);
					halting = batch;
				} catch (error) {
					status.clear(batchId);
					return toolError(errorText(error));
				}

				batches.register({ id: batchId, cwd: ctx.cwd, batch, mailbox });
				let handles: AsyncHandle[];
				try {
					handles = batch.start();
				} catch (error) {
					batches.cancel(batchId);
					status.clear(batchId);
					mailbox.dispose();
					return toolError(errorText(error));
				}
				return {
					content: [
						{
							type: "text",
							text: [
								`Started ${handles.length} delegate(s) in ${batchId} with concurrency ${concurrency}${mode === "full" ? "" : ` · permissions ${mode}`}. Each settlement arrives as a message titled with its id; do not poll. Cancel with subagent_cancel batchId "${batchId}".`,
								...handles.map((handle) => `- ${handle.id} · ${handle.agent}${handle.isolation === "worktree" ? " · worktree" : ""}`),
							].join("\n"),
						},
					],
					details: {
						results: [],
						isError: false,
						async: handles.map((handle) => ({ id: handle.id, agent: handle.agent })),
					} satisfies SubagentDetails,
				};
			}

			const live: Array<AgentResult | undefined> = new Array(requests.length);
			const emitUpdate = () => {
				if (!onUpdate) return;
				const current = live.filter((item): item is AgentResult => item !== undefined);
				if (current.length === 0) return;
				const running = current.filter((item) => item.status === "running").length;
				const done = current.filter((item) => item.status !== "running").length;
				const tools = current.reduce((sum, item) => sum + item.toolCalls, 0);
				onUpdate({
					content: [
						{
							type: "text",
							text: `Subagents: ${done}/${requests.length} done · ${running} running · ${tools} tool call(s)`,
						},
					],
					details: {
						results: current.map((item) => ({ ...item, usage: { ...item.usage } })),
						isError: false,
					} satisfies SubagentDetails,
				});
			};

			const batchId = newBatchId();
			const concurrency = batchConcurrency(requests);
			const scheduler = new ResourceScheduler({ limit: concurrency });
			const results = await runPool(requests, concurrency, (request, index) => {
				const onProgress = (snapshot: AgentResult) => {
					live[index] = snapshot;
					emitUpdate();
				};
				if (request.isolation !== "worktree") return runTask(pi, ctx, request, signal, onProgress);
				return runInWorktree({
					pi,
					ctx,
					request,
					batchId,
					taskId: `task-${index + 1}`,
					scheduler,
					...(signal ? { signal } : {}),
					onProgress,
				});
			});
			const settled = results.map((result, index) =>
				settleResult(
					result,
					{
						id: `task-${index + 1}`,
						...(requests[index]?.outputSchema ? { outputSchema: requests[index]!.outputSchema } : {}),
					},
					batchId,
				),
			);
			const isError = settled.some((result) => result.status !== "completed");
			const budget = inlineBudget(settled.length);
			const text = settled.map((result) => formatResult(result, budget)).join("\n\n");
			const credited =
				typeof pi.appendUsage === "function"
					? creditUsage(settled, (record) => pi.appendUsage(record), usageFallback(ctx))
					: [];
			const creditedResults = new Set(credited.map((item) => item.result));
			const usage = aggregateUsage(settled.filter((result) => !creditedResults.has(result)));
			return {
				content: [{ type: "text", text }],
				details: { results: settled, isError } satisfies SubagentDetails,
				...(usage ? { usage } : {}),
				isError,
			};
		},
		renderCall(args, theme) {
			const names = args.tasks?.length
				? args.tasks.map((task) => task.agent).join(", ")
				: (args.agent ?? "?");
			const first = args.tasks?.[0]?.task ?? args.task ?? "";
			return new Text(
				theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", names) +
					(first ? theme.fg("dim", ` · ${first.slice(0, 60)}`) : ""),
				0,
				0,
			);
		},
		renderResult(result, { expanded }, theme) {
			const details = result.details as SubagentDetails | undefined;
			if (!details) return new Text("", 0, 0);
			if (details.results.length === 0 && details.async?.length) {
				return new Text(
					details.async
						.map((handle) => `${theme.fg("accent", "●")} ${theme.fg("accent", handle.id)} ${theme.fg("dim", handle.agent)}`)
						.join("\n"),
					0,
					0,
				);
			}
			const lines = details.results.map((item) => {
				const tone =
					item.status === "completed" ? "success" : item.status === "running" ? "accent" : "error";
				const icon = theme.fg(tone, statusGlyph(item.status));
				const retried = (item.attempts ?? 1) > 1 ? theme.fg("warning", ` · ↻${item.attempts}`) : "";
				const tools = item.toolCalls > 0 ? theme.fg("dim", ` · ${item.toolCalls} tools`) : "";
				const activity =
					item.status === "running" && item.lastTool ? theme.fg("dim", ` · ${item.lastTool}`) : "";
				const usage =
					item.usage.input + item.usage.output > 0
						? theme.fg("dim", ` · ↑${item.usage.input} ↓${item.usage.output}`)
						: "";
				return `${icon} ${theme.fg("accent", item.agent.padEnd(8))} ${theme.fg("muted", `${(item.durationMs / 1_000).toFixed(1)}s`)}${retried}${tools}${activity}${usage}`;
			});
			if (expanded) {
				for (const item of details.results) {
					if (item.status === "running") continue;
					lines.push(
						"",
						theme.fg("dim", `— ${item.agent}${item.model ? ` · ${item.model}` : ""} —`),
						item.output || item.error || "(no output)",
					);
				}
			}
			return new Text(lines.join("\n"), 0, 0);
		},
	});

	pi.registerTool({
		name: "subagent_cancel",
		label: "Cancel subagents",
		description: "Cancel async subagent batches started by the subagent tool.",
		promptSnippet: "Cancel running async subagent batches",
		parameters: Type.Object({
			batchId: Type.Optional(
				Type.String({ description: 'Batch id from the dispatch message; omit or pass "all" to cancel every batch' }),
			),
		}),
		async execute(_toolCallId, params) {
			const batches = batchRegistry();
			const target = params.batchId?.trim();
			if (!target || target === "all") {
				const cancelled = batches.cancelAll();
				return toolResult(
					cancelled === 0 ? "No async subagent batch is running." : `Cancelled ${cancelled} batch(es).`,
				);
			}
			const entry = batches.get(target);
			const active = batches.running().map((batch) => batch.id);
			if (!entry) {
				return toolError(`Unknown batch ${target}. Active: ${active.length > 0 ? active.join(", ") : "none"}.`);
			}
			if (entry.state !== "running") return toolResult(`Batch ${target} is already ${entry.state}.`);
			batches.cancel(target);
			return toolResult(`Cancelled ${target}. Its tasks settle as aborted.`);
		},
	});

	pi.registerCommand("subagents", {
		description: "Configure model, thinking, and extra prompt per subagent",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("Subagent settings need the interactive TUI.", "warning");
				return;
			}
			await configureSubagents(ctx, batchRegistry());
		},
	});
}
