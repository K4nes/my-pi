import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { maxConcurrency } from "./config.ts";
import { loadAgents } from "./registry.ts";
import { AsyncBatch, type AsyncTaskSpec } from "./async.ts";
import { createInProcessLaunch } from "./inprocess.ts";
import { ResultMailbox } from "./mailbox.ts";
import { SubagentStatus } from "./status.ts";
import {
	aggregateUsage,
	type AgentResult,
	batchConcurrency,
	clip,
	formatResult,
	runPool,
	runTask,
	type SubagentDetails,
	creditUsage,
} from "./runner.ts";
import { configureSubagents } from "./ui.ts";

function agentNames(): string[] {
	return loadAgents().agents.map((agent) => agent.name);
}

const TaskParams = Type.Object({
	agent: StringEnum(agentNames()),
	task: Type.String({ description: "Self-contained task for the subagent" }),
	context: Type.Optional(Type.String({ description: "Extra parent context, decisions, or constraints" })),
	id: Type.Optional(Type.String({ description: "Task id, required in async mode and used by dependsOn" })),
	dependsOn: Type.Optional(
		Type.Array(Type.String(), { description: "Ids that must settle before this task starts (async mode)" }),
	),
});

const SubagentParams = Type.Object({
	agent: Type.Optional(StringEnum(agentNames(), { description: "Agent for single mode" })),
	task: Type.Optional(Type.String({ description: "Task for single mode" })),
	context: Type.Optional(Type.String({ description: "Extra context for single mode" })),
	tasks: Type.Optional(
		Type.Array(TaskParams, {
			description: `Independent tasks; at most ${maxConcurrency()} run at once`,
			maxItems: maxConcurrency(),
		}),
	),
	mode: Type.Optional(
		StringEnum(["sync", "async"], {
			description: "sync (default) returns results; async returns handles at once and wakes the chat on each settlement",
		}),
	),
});

function toSpec(item: {
	agent?: unknown;
	task?: unknown;
	context?: unknown;
	id?: unknown;
	dependsOn?: unknown;
}): AsyncTaskSpec | undefined {
	if (typeof item.agent !== "string" || typeof item.task !== "string") return undefined;
	const dependsOn = Array.isArray(item.dependsOn)
		? item.dependsOn.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
		: undefined;
	return {
		id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `task-${Math.random().toString(36).slice(2, 7)}`,
		...(dependsOn?.length ? { dependsOn } : {}),
		agent: item.agent as AsyncTaskSpec["agent"],
		task: item.task,
		...(typeof item.context === "string" ? { context: item.context } : {}),
	};
}

export default function subagent(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description:
			"Delegate a self-contained task to an isolated Pi process with its own context. Agents: scout (read-only research), planner (read-only plan), worker (edits + checks), reviewer (read-only diff audit). Use tasks[] for independent work.",
		promptSnippet: "Delegate isolated research, planning, implementation, review, or tests",
		promptGuidelines: [
			"Use subagent when a task is self-contained and would flood the main context, such as broad code scouting, an independent review, or parallel read-only research.",
			`Set mode "async" to keep working while delegates run: handles return at once, dependsOn orders tasks, and settlements arrive as messages. At most ${maxConcurrency()} run at once.`,
			`For parallel work use tasks[]; up to ${maxConcurrency()} read-only tasks run in parallel, while batches with a worker run sequentially to avoid file races. Change the cap in /subagents.`,
			"Give each subagent concrete paths, constraints, and the exact output you need; it cannot see this conversation.",
			"When a planner returns, give its plan to a worker: pass agent \"worker\" with the plan text in the task, instead of planning again.",
			"Do not delegate a trivial edit, a question the parent can answer directly, or a task that needs interactive user decisions.",
		],
		parameters: SubagentParams,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const requests: TaskRequest[] = params.tasks?.length
				? params.tasks
				: params.agent && params.task
					? [{ agent: params.agent, task: params.task, context: params.context }]
					: [];
			if (requests.length === 0) {
				return {
					content: [{ type: "text", text: "Error: provide agent+task or tasks[]." }],
					details: { results: [], isError: true } satisfies SubagentDetails,
					isError: true,
				};
			}

			if (params.mode === "async") {
				if (!params.tasks?.length) {
					return {
						content: [{ type: "text", text: "Error: async mode needs tasks[] with ids." }],
						details: { results: [], isError: true } satisfies SubagentDetails,
						isError: true,
					};
				}
				const launch = createInProcessLaunch(pi, ctx);
				const status = new SubagentStatus(ctx.ui);
				const mailbox = new ResultMailbox((message) => {
					pi.sendMessage(
						{ customType: "subagent-async", content: message, display: true },
						{ triggerTurn: true },
					);
				});
				const batch = new AsyncBatch(
					requests,
					(spec, batchSignal) => launch(spec, batchSignal),
					(run) => {
						try {
							if (typeof pi.appendUsage === "function") {
								creditUsage(
									[run.result],
									(record) => pi.appendUsage(record),
									ctx.model ? { provider: ctx.model.provider, model: ctx.model.id } : undefined,
								);
							}
						} catch {
							// A stale runtime must not swallow the completion message.
						}
						mailbox.push({ spec: run.spec, result: run.result });
					},
					maxConcurrency(),
					(tasks) => status.render(tasks),
				);
				let handles;
				try {
					handles = batch.start();
				} catch (error) {
					status.clear();
					return {
						content: [{ type: "text", text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
						details: { results: [], isError: true } satisfies SubagentDetails,
						isError: true,
					};
				}
				return {
					content: [
						{
							type: "text",
							text: [
								`Started ${handles.length} delegate(s) with concurrency ${maxConcurrency()}. Each settlement arrives as a message titled with its id; do not poll.`,
								...handles.map((handle) => `- ${handle.id} · ${handle.agent}`),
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

			const concurrency = batchConcurrency(requests);
			const results = await runPool(requests, concurrency, (request, index) =>
				runTask(pi, ctx, request, signal, (snapshot) => {
					live[index] = snapshot;
					emitUpdate();
				}),
			);
			const isError = results.some((result) => result.status !== "completed");
			const text = results.map(formatResult).join("\n\n");
			// The child runs with --no-session, so credit its spend to this session. Pi's footer and /session
			// count usage entries; the tool-result usage below is only a fallback for hosts without appendUsage
			// or when the runtime went stale mid-batch.
			const credited =
				typeof pi.appendUsage === "function"
					? creditUsage(
							results,
							(record) => pi.appendUsage(record),
							ctx.model ? { provider: ctx.model.provider, model: ctx.model.id } : undefined,
						)
					: [];
			const creditedResults = new Set(credited.map((item) => item.result));
			const usage = aggregateUsage(results.filter((result) => !creditedResults.has(result)));
			return {
				content: [{ type: "text", text: clip(text, 60_000) }],
				details: { results, isError } satisfies SubagentDetails,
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
			const lines = details.results.map((item) => {
				const icon =
					item.status === "completed"
						? theme.fg("success", "✓")
						: item.status === "running"
							? theme.fg("accent", "●")
							: theme.fg("error", "✗");
				const tools = item.toolCalls > 0 ? theme.fg("dim", ` · ${item.toolCalls} tools`) : "";
				const activity =
					item.status === "running" && item.lastTool ? theme.fg("dim", ` · ${item.lastTool}`) : "";
				const usage =
					item.usage.input + item.usage.output > 0
						? theme.fg("dim", ` · ↑${item.usage.input} ↓${item.usage.output}`)
						: "";
				return `${icon} ${theme.fg("accent", item.agent.padEnd(8))} ${theme.fg("muted", `${(item.durationMs / 1_000).toFixed(1)}s`)}${tools}${activity}${usage}`;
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

	pi.registerCommand("subagents", {
		description: "Configure model, thinking, and extra prompt per subagent",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("Subagent settings need the interactive TUI.", "warning");
				return;
			}
			await configureSubagents(ctx);
		},
	});
}
