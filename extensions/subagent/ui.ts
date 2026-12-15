import type { AnyModel } from "@earendil-works/pi-ai";
import { isModelType } from "@earendil-works/pi-ai/models";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { FilterList, MenuPanel, type MenuItem } from "../shared/menu.ts";
import {
	type AgentConfig,
	type AgentConfigs,
	type AgentName,
	CONCURRENCY_CHOICES,
	loadConfigs,
	maxConcurrency,
	parseConcurrency,
	saveConfigs,
	setMaxConcurrency,
	THINKING_LEVELS,
} from "./config.ts";
import type { BatchRegistry } from "./registry-batches.ts";
import {
	type AgentDefinition,
	agentsDir,
	deleteAgentDefinition,
	loadAgentRegistry,
	parseAgentDefinition,
	serializeAgentDefinition,
	validAgentName,
	writeAgentDefinition,
} from "./registry.ts";

const PINNED_CHOICES = new Set(["Inherit from parent", "Custom model…", "Back"]);

export function isChatModel(model: AnyModel): boolean {
	return isModelType(model, "chat");
}

function modelChoices(ctx: ExtensionContext): string[] {
	const available =
		ctx.scopedModels.length > 0
			? ctx.scopedModels.map((entry) => entry.model)
			: ctx.modelRegistry.getAvailable();
	// Mixed lists include image and classifier models that cannot run an agent.
	const models = (available.length > 0 ? available : ctx.modelRegistry.getAll()).filter(isChatModel);
	return [...new Set(models.map((model) => `${model.provider}/${model.id}`))].sort();
}

function setAgentConfig(configs: AgentConfigs, agent: AgentName, next: AgentConfig, ctx: ExtensionContext): void {
	if (!next.model && !next.thinking && !next.prompt) delete configs[agent];
	else configs[agent] = next;
	if (saveConfigs(configs, ctx)) ctx.ui.notify(`Saved ${agent} subagent settings.`, "info");
}

async function chooseModel(configs: AgentConfigs, agent: AgentName, ctx: ExtensionContext): Promise<void> {
	const config = configs[agent] ?? {};
	const choices = ["Inherit from parent", ...modelChoices(ctx)];
	if (config.model && !choices.includes(config.model)) choices.push(config.model);
	choices.push("Custom model…", "Back");
	const choice = await ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) =>
		new FilterList(
			tui,
			theme,
			{
				title: `Model for ${agent}`,
				items: choices,
				pinned: PINNED_CHOICES,
				emptyText: "no model matches — keep typing, ctrl+u clears, esc cancels",
			},
			done,
		),
	);
	if (!choice || choice === "Back") return;
	if (choice === "Inherit from parent") {
		const next = { ...config };
		delete next.model;
		setAgentConfig(configs, agent, next, ctx);
		return;
	}
	if (choice === "Custom model…") {
		const input = await ctx.ui.input(`Custom model for ${agent}`, "provider/model");
		if (input === undefined) return;
		const next = { ...config };
		const model = input.trim();
		if (model) next.model = model;
		else delete next.model;
		setAgentConfig(configs, agent, next, ctx);
		return;
	}
	setAgentConfig(configs, agent, { ...config, model: choice }, ctx);
}

async function chooseThinking(configs: AgentConfigs, agent: AgentName, ctx: ExtensionContext): Promise<void> {
	const config = configs[agent] ?? {};
	const choice = await ctx.ui.select(`Thinking for ${agent}`, [
		"Inherit from parent",
		...THINKING_LEVELS,
		"Back",
	]);
	if (!choice || choice === "Back") return;
	const next = { ...config };
	if (choice === "Inherit from parent") delete next.thinking;
	else next.thinking = choice;
	setAgentConfig(configs, agent, next, ctx);
}

async function choosePrompt(configs: AgentConfigs, agent: AgentName, ctx: ExtensionContext): Promise<void> {
	const config = configs[agent] ?? {};
	const text = await ctx.ui.editor(`Extra system prompt for ${agent}`, config.prompt ?? "");
	if (text === undefined) return;
	const next = { ...config };
	if (text.trim()) next.prompt = text;
	else delete next.prompt;
	setAgentConfig(configs, agent, next, ctx);
}

function ageOf(createdAt: number): string {
	const seconds = Math.max(0, Math.round((Date.now() - createdAt) / 1_000));
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3_600) return `${Math.round(seconds / 60)}m`;
	return `${Math.round(seconds / 3_600)}h`;
}

async function showRunsPanel(registry: BatchRegistry, ctx: ExtensionContext): Promise<void> {
	while (true) {
		const batches = registry.list();
		const active = batches.filter((batch) => batch.state === "running").length;
		const choice = await ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
			const items: MenuItem[] = batches.map((batch) => ({
				value: `batch:${batch.id}`,
				cells: [
					theme.fg(batch.state === "running" ? "accent" : "dim", batch.id),
					theme.fg("text", `${batch.done}/${batch.total}`),
					theme.fg(batch.state === "running" ? "text" : "dim", batch.state),
					theme.fg("dim", ageOf(batch.createdAt)),
				],
			}));
			return new MenuPanel(
				tui,
				theme,
				{
					title: "Subagent runs",
					subtitle: `${active} active · ${batches.length} recent · enter a batch to cancel it`,
					headers: ["Batch", "Tasks", "State", "Age"].map((header) => theme.fg("dim", header)),
					widths: [0, 7, 9, 6],
					items,
					emptyText: "no async batches this session",
					actions: [
						{ value: "cancelAll", label: theme.fg("warning", `✗ Cancel ${active} active`) },
						{ value: "back", label: theme.fg("muted", "← Back") },
					],
					hint: "  ↑↓/click select · enter cancels a batch · esc back",
				},
				done,
			);
		});
		if (!choice || choice === "back") return;
		if (choice === "cancelAll") {
			const cancelled = registry.cancelAll();
			ctx.ui.notify(cancelled === 0 ? "No active batch." : `Cancelled ${cancelled} batch(es).`, "info");
			continue;
		}
		if (!choice.startsWith("batch:")) continue;
		const id = choice.slice("batch:".length);
		const batch = registry.get(id);
		if (!batch || batch.state !== "running") {
			ctx.ui.notify(`Batch ${id} is not running.`, "info");
			continue;
		}
		if (!(await ctx.ui.confirm(`Cancel ${id}?`, "Running tasks settle as aborted."))) continue;
		registry.cancel(id);
		ctx.ui.notify(`Cancelled ${id}.`, "info");
	}
}

async function showMainPanel(
	agents: AgentDefinition[],
	configs: AgentConfigs,
	activeRuns: number,
	ctx: ExtensionContext,
): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
		const items: MenuItem[] = agents.map((agent) => {
			const config = configs[agent.name];
			const configured = Boolean(config?.model || config?.thinking || config?.prompt || agent.model);
			const marker = theme.fg(configured ? "accent" : "dim", configured ? "◆" : "◇");
			const source = agent.source === "builtin" ? "" : ` ${theme.fg("dim", agent.source)}`;
			const name = theme.fg(configured ? "accent" : "muted", agent.name);
			const model = theme.fg(config?.model || agent.model ? "text" : "dim", config?.model ?? agent.model ?? "inherit");
			const thinking = theme.fg(
				config?.thinking || agent.thinking ? "text" : "dim",
				config?.thinking ?? agent.thinking ?? "inherit",
			);
			const prompt = config?.prompt?.trim() ? `${config.prompt.trim().length} chars` : "default";
			return {
				value: `agent:${agent.name}`,
				cells: [`${marker} ${name}${source}`, model, thinking, theme.fg(config?.prompt?.trim() ? "accent" : "dim", prompt)],
			};
		});
		return new MenuPanel(
			tui,
			theme,
			{
				title: "Subagent settings",
				subtitle: "Settings: ~/.pi/agent/pi-dev-subagents.json · Agents: ~/.pi/agent/agents",
				headers: ["Agent", "Model", "Thinking", "Prompt"].map((header) => theme.fg("dim", header)),
				widths: [14, 0, 9, 8],
				items,
				actions: [
					{ value: "newAgent", label: theme.fg("success", "+ New agent") },
					{ value: "deleteAgent", label: theme.fg("warning", "− Delete agent") },
					{ value: "concurrency", label: theme.fg("accent", `⇅ Concurrency: ${maxConcurrency()}`) },
					{ value: "runs", label: theme.fg("accent", `▸ Runs: ${activeRuns} active`) },
					{ value: "resetAll", label: theme.fg("warning", "↺ Reset all settings") },
					{ value: "done", label: theme.fg("success", "✓ Done") },
				],
			},
			done,
		);
	});
}

const TOOL_PRESETS: Array<{ label: string; tools: AgentDefinition["tools"]; writes: boolean }> = [
	{ label: "read-only: read, grep, find, ls", tools: ["read", "grep", "find", "ls"], writes: false },
	{ label: "full access: read, bash, edit, write, grep, find, ls", tools: ["read", "bash", "edit", "write", "grep", "find", "ls"], writes: true },
];

async function newAgent(ctx: ExtensionContext): Promise<string | undefined> {
	const name = (await ctx.ui.input("Agent name", "lowercase, dashes only"))?.trim();
	if (!name) return undefined;
	if (!validAgentName(name)) {
		ctx.ui.notify(`Not created: "${name}" is not a valid agent name. Use lowercase letters, digits, and dashes.`, "error");
		return undefined;
	}
	const existing = loadAgentRegistry(agentsDir()).agents.find((agent) => agent.name === name);
	if (existing) {
		ctx.ui.notify(`Not created: an agent named ${name} already exists (${existing.source}).`, "error");
		return undefined;
	}
	const description = (await ctx.ui.input("One-line description", "what this agent is for"))?.trim();
	if (!description) return undefined;
	const preset = await ctx.ui.select("Tools", TOOL_PRESETS.map((preset) => preset.label));
	const tools = TOOL_PRESETS.find((entry) => entry.label === preset);
	if (!tools) return undefined;
	const body = await ctx.ui.editor("System prompt", "You are ...");
	if (!body?.trim()) {
		ctx.ui.notify("Not created: a system prompt is required.", "error");
		return undefined;
	}
	const draft: AgentDefinition = {
		name,
		description,
		tools: [...tools.tools],
		writes: tools.writes,
		diff: false,
		body: body.trim(),
		source: "user",
	};
	// Parse the serialized draft first, so a definition that would load as broken is never written.
	const checked = parseAgentDefinition(serializeAgentDefinition(draft), `${name}.md`);
	if (!checked.agent) {
		ctx.ui.notify(`Not created: ${checked.error}`, "error");
		return undefined;
	}
	try {
		writeAgentDefinition(agentsDir(), checked.agent);
		ctx.ui.notify(`Created agent ${name}. Run /reload to use it in the tool schema.`, "info");
		return name;
	} catch (error) {
		ctx.ui.notify(`Could not create ${name}: ${error instanceof Error ? error.message : String(error)}`, "error");
		return undefined;
	}
}

async function deleteAgent(agents: AgentDefinition[], ctx: ExtensionContext): Promise<void> {
	const removable = agents.filter((agent) => agent.source === "user");
	if (removable.length === 0) {
		ctx.ui.notify("No user agents to delete. Built-ins cannot be removed.", "info");
		return;
	}
	const picked = await ctx.ui.select("Delete which agent?", removable.map((agent) => agent.name));
	if (!picked) return;
	const target = removable.find((agent) => agent.name === picked);
	if (!target) return;
	const ok = await ctx.ui.confirm(`Delete ${picked}?`, "This removes the agent file only.");
	if (!ok) return;
	try {
		deleteAgentDefinition(agentsDir(), target);
		ctx.ui.notify(`Deleted ${picked}. Run /reload to drop it from the tool schema.`, "info");
	} catch (error) {
		ctx.ui.notify(`Could not delete ${picked}: ${error instanceof Error ? error.message : String(error)}`, "error");
	}
}

async function showAgentPanel(
	configs: AgentConfigs,
	agent: AgentName,
	ctx: ExtensionContext,
): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
		const config = configs[agent] ?? {};
		const parentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "no parent model";
		const prompt = config.prompt?.trim() ? `${config.prompt.trim().length} chars` : "none";
		const items: MenuItem[] = [
			{
				value: "model",
				cells: [theme.fg("text", "Model"), theme.fg(config.model ? "accent" : "dim", config.model ?? "inherit")],
			},
			{
				value: "thinking",
				cells: [
					theme.fg("text", "Thinking"),
					theme.fg(config.thinking ? "accent" : "dim", config.thinking ?? "inherit"),
				],
			},
			{
				value: "prompt",
				cells: [
					theme.fg("text", "Extra prompt"),
					theme.fg(config.prompt?.trim() ? "accent" : "dim", prompt),
				],
			},
		];
		return new MenuPanel(
			tui,
			theme,
			{
				title: `${agent} settings`,
				subtitle: `Parent: ${parentModel} · thinking ${ctx.thinkingLevel ?? "default"}`,
				headers: ["Setting", "Value"].map((header) => theme.fg("dim", header)),
				widths: [12, 0],
				items,
				actions: [
					{ value: "resetAgent", label: theme.fg("warning", `↺ Reset ${agent}`) },
					{ value: "back", label: theme.fg("muted", "← Back") },
				],
			},
			done,
		);
	});
}

async function configureAgent(configs: AgentConfigs, agent: AgentName, ctx: ExtensionContext): Promise<void> {
	while (true) {
		const choice = await showAgentPanel(configs, agent, ctx);
		if (!choice || choice === "back") return;
		if (choice === "model") await chooseModel(configs, agent, ctx);
		else if (choice === "thinking") await chooseThinking(configs, agent, ctx);
		else if (choice === "prompt") await choosePrompt(configs, agent, ctx);
		else if (choice === "resetAgent") {
			delete configs[agent];
			if (saveConfigs(configs, ctx)) ctx.ui.notify(`Reset ${agent} settings.`, "info");
		}
	}
}

export async function configureSubagents(ctx: ExtensionContext, registry: BatchRegistry): Promise<void> {
	let configs = loadConfigs();
	while (true) {
		const { agents, warnings } = loadAgentRegistry(agentsDir());
		if (warnings.length > 0) ctx.ui.notify(`Subagent registry: ${warnings[0]}`, "warning");
		const choice = await showMainPanel(agents, configs, registry.running().length, ctx);
		if (!choice || choice === "done") return;
		if (choice === "newAgent") {
			await newAgent(ctx);
			continue;
		}
		if (choice === "runs") {
			await showRunsPanel(registry, ctx);
			continue;
		}
		if (choice === "concurrency") {
			const picked = await ctx.ui.select(
				"How many subagents may run at once?",
				CONCURRENCY_CHOICES.map((value) => `${value} at once`),
			);
			const value = parseConcurrency(picked?.split(" ")[0]);
			if (!value) continue;
			try {
				setMaxConcurrency(value);
				ctx.ui.notify(`Subagent concurrency cap set to ${value}.`, "info");
			} catch (error) {
				ctx.ui.notify(`Could not save the cap: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
			continue;
		}
		if (choice === "resetAll") {
			const ok = await ctx.ui.confirm(
				"Reset subagent settings?",
				"Remove every per-agent model, thinking, and prompt override?",
			);
			if (!ok) continue;
			configs = {};
			if (saveConfigs(configs, ctx)) ctx.ui.notify("Reset all subagent settings.", "info");
			continue;
		}
		if (choice.startsWith("agent:")) {
			const agent = choice.slice("agent:".length);
			if (agents.some((entry) => entry.name === agent)) await configureAgent(configs, agent, ctx);
		}
		if (choice === "deleteAgent") await deleteAgent(agents, ctx);
	}
}
