import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { AGENT_NAMES } from "./config.ts";
import {
	aggregateUsage,
	type AgentResult,
	batchConcurrency,
	clip,
	formatResult,
	runPool,
	runTask,
	type SubagentDetails,
	type TaskRequest,
	creditUsage,
} from "./runner.ts";
import { configureSubagents } from "./ui.ts";

const TaskParams = Type.Object({
	agent: StringEnum(AGENT_NAMES),
	task: Type.String({ description: "Self-contained task for the subagent" }),
	context: Type.Optional(Type.String({ description: "Extra parent context, decisions, or constraints" })),
});

const SubagentParams = Type.Object({
	agent: Type.Optional(StringEnum(AGENT_NAMES, { description: "Agent for single mode" })),
	task: Type.Optional(Type.String({ description: "Task for single mode" })),
	context: Type.Optional(Type.String({ description: "Extra context for single mode" })),
	tasks: Type.Optional(Type.Array(TaskParams, { description: "Independent tasks for parallel mode", maxItems: 4 })),
});

export default function subagent(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description:
			"Delegate a self-contained task to an isolated Pi process with its own context. Agents: scout (read-only research), planner (read-only plan), worker (edits + checks), reviewer (read-only diff audit). Use tasks[] for independent work.",
		promptSnippet: "Delegate isolated research, planning, implementation, review, or tests",
		promptGuidelines: [
			"Use subagent when a task is self-contained and would flood the main context, such as broad code scouting, an independent review, or parallel read-only research.",
			"For parallel work use tasks[]; up to four read-only tasks run in parallel, while batches with a worker run sequentially to avoid file races.",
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
