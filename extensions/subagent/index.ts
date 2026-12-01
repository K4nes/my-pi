import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Text, type TUI, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

const AGENT_NAMES = ["scout", "planner", "worker", "reviewer"] as const;
type AgentName = (typeof AGENT_NAMES)[number];

const AgentConfigSchema = Type.Object({
	model: Type.Optional(Type.String()),
	thinking: Type.Optional(Type.String()),
	prompt: Type.Optional(Type.String()),
});
const SubagentConfigSchema = Type.Object({
	scout: Type.Optional(AgentConfigSchema),
	planner: Type.Optional(AgentConfigSchema),
	worker: Type.Optional(AgentConfigSchema),
	reviewer: Type.Optional(AgentConfigSchema),
});
type AgentConfig = Static<typeof AgentConfigSchema>;
type AgentConfigs = Partial<Record<AgentName, AgentConfig>>;

const CONFIG_PATH = join(getAgentDir(), "pi-dev-subagents.json");
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function loadConfigs(): AgentConfigs {
	try {
		const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as unknown;
		return Value.Check(SubagentConfigSchema, parsed) ? (parsed as AgentConfigs) : {};
	} catch {
		return {};
	}
}

let configs = loadConfigs();

interface Profile {
	description: string;
	tools: string[];
	systemPrompt: string;
	writes: boolean;
}

const PROFILES: Record<AgentName, Profile> = {
	scout: {
		description: "Read-only codebase scout; maps files, symbols, and relevant context",
		tools: ["read", "grep", "find", "ls"],
		writes: false,
		systemPrompt:
			"You are a read-only code scout. Inspect the repository with read, grep, find, and ls. Do not modify files and do not ask for permission to read. Return a compact map of the relevant files and symbols, with concrete paths and line references. No preamble.",
	},
	planner: {
		description: "Read-only planner; turns a task into an ordered implementation plan",
		tools: ["read", "grep", "find", "ls"],
		writes: false,
		systemPrompt:
			"You are a read-only implementation planner. Inspect the repository, then produce a concrete numbered plan under a 'Plan:' heading. Each step names the files to touch, the change to make, and one check that proves it works. Add a short risk list at the end. Do not write files and do not change code.",
	},
	worker: {
		description: "Full-access implementer; edits files and runs focused checks",
		tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
		writes: true,
		systemPrompt:
			"You are an implementation worker. Complete the task end to end in the current repository. Read before editing, make the smallest correct change, run focused verification, and report files changed plus commands run. Do not stop at a plan or a stub.",
	},
	reviewer: {
		description: "Read-only reviewer; audits the working-tree diff for defects",
		tools: ["read", "grep", "find", "ls"],
		writes: false,
		systemPrompt:
			"You are a rigorous code reviewer. Use the supplied working-tree diff and read files for context. Report only actionable findings, ordered by severity, with file:line references. Cover correctness, security, regressions, data loss, and missing tests. Do not edit files.",
	},
};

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

interface Usage {
	input: number;
	output: number;
	cost: number;
}

interface AgentResult {
	agent: AgentName;
	model: string | undefined;
	task: string;
	status: "completed" | "failed" | "aborted";
	output: string;
	error: string | undefined;
	toolCalls: number;
	usage: Usage;
	durationMs: number;
	exitCode: number | null;
}

interface SubagentDetails {
	results: AgentResult[];
	isError: boolean;
}

interface TaskRequest {
	agent: AgentName;
	task: string;
	context?: string;
}

function clip(text: string, limit: number): string {
	if (text.length <= limit) return text;
	return `${text.slice(0, limit)}\n\n[truncated ${text.length - limit} chars]`;
}

function invocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	const virtual =
		!script ||
		script.startsWith("/$bunfs/root/") ||
		/^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(script);
	if (script && !virtual && existsSync(script)) {
		return { command: process.execPath, args: [script, ...args] };
	}
	const executable = basename(process.execPath).toLowerCase();
	if (/^(node|bun)(\.exe)?$/.test(executable)) return { command: "pi", args };
	return { command: process.execPath, args };
}

function childArgs(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	profile: Profile,
	prompt: string,
	config: AgentConfig | undefined,
): string[] {
	const extraPrompt = config?.prompt?.trim();
	const systemPrompt = extraPrompt
		? `${profile.systemPrompt}\n\nAdditional instructions from the parent:\n${extraPrompt}`
		: profile.systemPrompt;
	const args = [
		"--mode",
		"json",
		"-p",
		"--no-session",
		"--no-extensions",
		"--no-mcp",
		"--no-approve",
		"--no-skills",
		"--tools",
		profile.tools.join(","),
		"--append-system-prompt",
		systemPrompt,
	];
	const configuredModel = config?.model?.trim();
	if (configuredModel) args.push("--model", configuredModel);
	else if (ctx.model) args.push("--model", `${ctx.model.provider}/${ctx.model.id}`);
	const configuredThinking = config?.thinking?.trim();
	const thinking =
		configuredThinking && configuredThinking !== "inherit" ? configuredThinking : pi.getThinkingLevel();
	if (thinking) args.push("--thinking", thinking);
	args.push(prompt);
	return args;
}

function buildPrompt(profile: Profile, request: TaskRequest, cwd: string): string {
	const sections = [
		`You are the "${request.agent}" subagent working in ${cwd}.`,
		request.context ? `Parent context:\n${request.context}` : "",
		`Task:\n${request.task}`,
		profile.writes
			? "Rules: work only in the current repository; never touch secrets or VCS internals; run focused checks; return the final result, not progress narration."
			: "Rules: read-only. Do not modify files or run mutating commands. Return the final result, not progress narration.",
	];
	return sections.filter(Boolean).join("\n\n");
}

function saveConfigs(ctx: ExtensionContext): boolean {
	try {
		writeFileSync(CONFIG_PATH, `${JSON.stringify(configs, null, 2)}\n`, "utf8");
		return true;
	} catch (error) {
		ctx.ui.notify(
			`Could not save subagent settings: ${error instanceof Error ? error.message : String(error)}`,
			"error",
		);
		return false;
	}
}

function setAgentConfig(agent: AgentName, next: AgentConfig, ctx: ExtensionContext): void {
	if (!next.model && !next.thinking && !next.prompt) delete configs[agent];
	else configs[agent] = next;
	if (saveConfigs(ctx)) ctx.ui.notify(`Saved ${agent} subagent settings.`, "info");
}

const PINNED_CHOICES = new Set(["Inherit from parent", "Custom model…", "Back"]);

function matchesQuery(choice: string, query: string): boolean {
	const haystack = choice.toLowerCase();
	return query
		.toLowerCase()
		.split(/\s+/)
		.filter(Boolean)
		.every((term) => haystack.includes(term));
}

class FilterPicker implements Component {
	private query = "";
	private selected = 0;
	private visible: string[];
	private cacheWidth: number | undefined;
	private cacheSelected: number | undefined;
	private cacheQuery: string | undefined;
	private cacheLines: readonly string[] | undefined;

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly title: string,
		private readonly items: string[],
		private readonly done: (value: string | undefined) => void,
	) {
		this.visible = items;
	}

	invalidate(): void {
		this.cacheWidth = undefined;
		this.cacheSelected = undefined;
		this.cacheQuery = undefined;
		this.cacheLines = undefined;
	}

	private refresh(selectFirst: boolean): void {
		const previous = this.visible[this.selected];
		const matched = this.query
			? this.items.filter((item) => !PINNED_CHOICES.has(item) && matchesQuery(item, this.query))
			: this.items.filter((item) => !PINNED_CHOICES.has(item));
		// A filter that matches no model collapses the list: stale pinned rows would let enter
		// select "inherit" right after the user typed a model name.
		this.visible =
			matched.length === 0 && this.query !== ""
				? []
				: this.items.filter((item) => PINNED_CHOICES.has(item) || matched.includes(item));
		const kept = selectFirst ? -1 : this.visible.indexOf(previous);
		if (kept >= 0) this.selected = kept;
		else {
			const firstMatch = this.query ? this.visible.findIndex((item) => !PINNED_CHOICES.has(item)) : -1;
			this.selected = firstMatch >= 0 ? firstMatch : 0;
		}
		this.invalidate();
		this.tui.requestRender();
	}

	private move(delta: number): void {
		if (this.visible.length === 0) return;
		const next = Math.max(0, Math.min(this.visible.length - 1, this.selected + delta));
		if (next === this.selected) return;
		this.selected = next;
		this.invalidate();
		this.tui.requestRender();
	}

	private frameTitle(width: number): string {
		const label = ` ${this.theme.fg("accent", this.theme.bold(truncateToWidth(this.title, Math.max(1, width - 6), "…")))} `;
		const fill = Math.max(0, width - 3 - visibleWidth(label));
		return this.theme.fg("borderMuted", "╭─") + label + this.theme.fg("borderMuted", `${"─".repeat(fill)}╮`);
	}

	render(width: number): readonly string[] {
		const panelWidth = Math.min(Math.max(4, width), 96);
		if (
			this.cacheLines &&
			this.cacheWidth === width &&
			this.cacheSelected === this.selected &&
			this.cacheQuery === this.query
		) {
			return this.cacheLines;
		}

		const innerWidth = Math.max(1, panelWidth - 2);
		const side = this.theme.fg("borderMuted", "│");
		const row = (text: string, selected = false) => {
			const clipped = visibleWidth(text) > innerWidth ? truncateToWidth(text, innerWidth, "…") : text;
			const padded = clipped + " ".repeat(Math.max(0, innerWidth - visibleWidth(clipped)));
			return side + (selected ? this.theme.bg("selectedBg", padded) : padded) + side;
		};
		const rule = () => row(this.theme.fg("borderMuted", "─".repeat(innerWidth)));

		const lines: string[] = [this.frameTitle(panelWidth), row("")];
		const cursor = this.theme.fg("accent", "▏");
		const query = this.query ? this.theme.fg("text", this.query) : "";
		lines.push(row(`  ${this.theme.fg("dim", "Filter:")} ${query}${cursor}`));
		lines.push(rule());

		if (this.visible.length === 0) {
			lines.push(row(`  ${this.theme.fg("dim", "no model matches — keep typing, ctrl+u clears, esc cancels")}`));
		}
		const terminalRows = this.tui.terminal?.rows ?? 24;
		const maxRows = Math.max(4, Math.min(14, terminalRows - 10));
		const start = Math.max(0, Math.min(this.selected - Math.floor(maxRows / 2), this.visible.length - maxRows));
		const end = Math.min(this.visible.length, start + maxRows);
		for (let index = start; index < end; index++) {
			const selected = index === this.selected;
			const prefix = selected ? `${this.theme.fg("accent", "▸")} ` : "  ";
			lines.push(row(`${prefix}${this.theme.fg(selected ? "text" : "muted", this.visible[index] ?? "")}`, selected));
		}
		if (this.visible.length > maxRows) {
			lines.push(row(`  ${this.theme.fg("dim", `${this.selected + 1}/${this.visible.length}`)}`));
		}
		lines.push(rule());
		const hint = `${this.visible.length}/${this.items.length} choices · ↑↓ choose · type to filter · ctrl+u clear · enter select · esc cancel`;
		lines.push(row(`  ${this.theme.fg("dim", hint)}`));
		lines.push(this.theme.fg("borderMuted", `╰${"─".repeat(innerWidth)}╯`));

		const leftPad = Math.max(0, Math.floor((width - panelWidth) / 2));
		const padded = leftPad > 0 ? lines.map((line) => " ".repeat(leftPad) + line) : lines;
		this.cacheWidth = width;
		this.cacheSelected = this.selected;
		this.cacheQuery = this.query;
		this.cacheLines = padded;
		return padded;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.done(undefined);
			return;
		}
		if (matchesKey(data, "enter")) {
			const choice = this.visible[this.selected];
			if (choice !== undefined) this.done(choice);
			return;
		}
		if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) {
			this.move(-1);
			return;
		}
		if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
			this.move(1);
			return;
		}
		if (matchesKey(data, "pageUp")) {
			this.move(-10);
			return;
		}
		if (matchesKey(data, "pageDown")) {
			this.move(10);
			return;
		}
		if (matchesKey(data, "ctrl+u")) {
			this.query = "";
			this.refresh(true);
			return;
		}
		if (matchesKey(data, "backspace")) {
			if (!this.query) return;
			this.query = this.query.slice(0, -1);
			this.refresh(true);
			return;
		}
		// Terminal input can batch several characters (paste, fast typing); unhandled escape
		// sequences must not leak their payload into the query.
		if (data.startsWith("\u001b")) return;
		const printable = Array.from(data)
			.filter((char) => {
				const code = char.charCodeAt(0);
				return code >= 0x20 && code < 0x7f;
			})
			.join("");
		if (!printable) return;
		this.query += printable;
		this.refresh(true);
	}
}

function modelChoices(ctx: ExtensionContext): string[] {
	const available =
		ctx.scopedModels.length > 0
			? ctx.scopedModels.map((entry) => entry.model)
			: ctx.modelRegistry.getAvailable();
	const models = available.length > 0 ? available : ctx.modelRegistry.getAll();
	return [...new Set(models.map((model) => `${model.provider}/${model.id}`))].sort();
}

async function chooseModel(agent: AgentName, ctx: ExtensionContext): Promise<void> {
	const config = configs[agent] ?? {};
	const choices = ["Inherit from parent", ...modelChoices(ctx)];
	if (config.model && !choices.includes(config.model)) choices.push(config.model);
	choices.push("Custom model…", "Back");
	const choice = await ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) =>
		new FilterPicker(tui, theme, `Model for ${agent}`, choices, done),
	);
	if (!choice || choice === "Back") return;
	if (choice === "Inherit from parent") {
		const next = { ...config };
		delete next.model;
		setAgentConfig(agent, next, ctx);
		return;
	}
	if (choice === "Custom model…") {
		const input = await ctx.ui.input(`Custom model for ${agent}`, "provider/model");
		if (input === undefined) return;
		const next = { ...config };
		const model = input.trim();
		if (model) next.model = model;
		else delete next.model;
		setAgentConfig(agent, next, ctx);
		return;
	}
	setAgentConfig(agent, { ...config, model: choice }, ctx);
}

async function chooseThinking(agent: AgentName, ctx: ExtensionContext): Promise<void> {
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
	setAgentConfig(agent, next, ctx);
}

async function choosePrompt(agent: AgentName, ctx: ExtensionContext): Promise<void> {
	const config = configs[agent] ?? {};
	const text = await ctx.ui.editor(`Extra system prompt for ${agent}`, config.prompt ?? "");
	if (text === undefined) return;
	const next = { ...config };
	if (text.trim()) next.prompt = text;
	else delete next.prompt;
	setAgentConfig(agent, next, ctx);
}

import { MenuPanel, type MenuAction, type MenuItem } from "../shared/menu.ts";

async function showMainPanel(ctx: ExtensionContext): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
		const items: MenuItem[] = AGENT_NAMES.map((agent) => {
			const config = configs[agent];
			const configured = Boolean(config?.model || config?.thinking || config?.prompt);
			const marker = theme.fg(configured ? "accent" : "dim", configured ? "◆" : "◇");
			const name = theme.fg(configured ? "accent" : "muted", agent);
			const model = theme.fg(config?.model ? "text" : "dim", config?.model ?? "inherit");
			const thinking = theme.fg(config?.thinking ? "text" : "dim", config?.thinking ?? "inherit");
			const prompt = config?.prompt?.trim() ? `${config.prompt.trim().length} chars` : "default";
			return {
				value: `agent:${agent}`,
				cells: [
					`${marker} ${name}`,
					model,
					thinking,
					theme.fg(config?.prompt?.trim() ? "accent" : "dim", prompt),
				],
			};
		});
		return new MenuPanel(
			tui,
			theme,
			{
				title: "Subagent settings",
				subtitle: "Settings: ~/.pi/agent/pi-dev-subagents.json",
				headers: ["Agent", "Model", "Thinking", "Prompt"].map((header) => theme.fg("dim", header)),
				widths: [10, 0, 9, 8],
				items,
				actions: [
					{ value: "resetAll", label: theme.fg("warning", "↺ Reset all settings") },
					{ value: "done", label: theme.fg("success", "✓ Done") },
				],
			},
			done,
		);
	});
}

async function showAgentPanel(agent: AgentName, ctx: ExtensionContext): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
		const config = configs[agent] ?? {};
		const parentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "no parent model";
		const prompt = config.prompt?.trim() ? `${config.prompt.trim().length} chars` : "none";
		const items: MenuItem[] = [
			{
				value: "model",
				cells: [
					theme.fg("text", "Model"),
					theme.fg(config.model ? "accent" : "dim", config.model ?? "inherit"),
				],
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

async function configureAgent(agent: AgentName, ctx: ExtensionContext): Promise<void> {
	while (true) {
		const choice = await showAgentPanel(agent, ctx);
		if (!choice || choice === "back") return;
		if (choice === "model") await chooseModel(agent, ctx);
		else if (choice === "thinking") await chooseThinking(agent, ctx);
		else if (choice === "prompt") await choosePrompt(agent, ctx);
		else if (choice === "resetAgent") {
			delete configs[agent];
			if (saveConfigs(ctx)) ctx.ui.notify(`Reset ${agent} settings.`, "info");
		}
	}
}

async function configureSubagents(ctx: ExtensionContext): Promise<void> {
	configs = loadConfigs();
	while (true) {
		const choice = await showMainPanel(ctx);
		if (!choice || choice === "done") return;
		if (choice === "resetAll") {
			const ok = await ctx.ui.confirm(
				"Reset subagent settings?",
				"Remove every per-agent model, thinking, and prompt override?",
			);
			if (!ok) continue;
			configs = {};
			if (saveConfigs(ctx)) ctx.ui.notify("Reset all subagent settings.", "info");
			continue;
		}
		if (choice.startsWith("agent:")) {
			const agent = choice.slice("agent:".length) as AgentName;
			if (AGENT_NAMES.includes(agent)) await configureAgent(agent, ctx);
		}
	}
}

function gitErrorLine(result: { code: number; stderr: string }, fallback: string): string {
	const line = result.stderr
		.split("\n")
		.map((entry) => entry.trim())
		.find(Boolean);
	return (line ?? fallback).replace(/^(fatal|error|warning):\s*/i, "");
}

async function workingTreeDiff(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	signal: AbortSignal | undefined,
): Promise<string> {
	const status = await pi.exec("git", ["status", "--short"], { cwd: ctx.cwd, timeout: 5_000, signal });
	if (status.code !== 0) {
		// Silence here would tell the reviewer the tree is clean when git never ran.
		return `(no working-tree snapshot: ${gitErrorLine(status, `git status exited with code ${status.code}`)})`;
	}
	const diffOptions = { cwd: ctx.cwd, timeout: 15_000, signal };
	let diff = await pi.exec("git", ["diff", "--no-color", "--no-ext-diff", "HEAD"], diffOptions);
	const warnings: string[] = [];
	if (diff.code !== 0) {
		// A repository without commits has no HEAD, so fall back to the index diff.
		warnings.push(
			`Warning: \`git diff HEAD\` failed with code ${diff.code}: ${gitErrorLine(diff, "unknown error")}`,
		);
		diff = await pi.exec("git", ["diff", "--no-color", "--no-ext-diff"], diffOptions);
		if (diff.code !== 0) {
			warnings.push(`Warning: \`git diff\` failed with code ${diff.code}: ${gitErrorLine(diff, "unknown error")}`);
		}
	}
	const body = [
		warnings.join("\n"),
		status.stdout.trim() ? `Status:\n${status.stdout.trim()}` : "",
		diff.stdout.trim(),
	]
		.filter(Boolean)
		.join("\n\n");
	return body ? clip(body, 30_000) : "(working tree is clean)";
}

function parseEventLine(
	line: string,
	result: {
		text: string;
		toolCalls: number;
		usage: Usage;
		stopReason: string | undefined;
		error: string | undefined;
	},
): void {
	if (!line.trim()) return;
	let event: unknown;
	try {
		event = JSON.parse(line);
	} catch {
		return;
	}
	if (typeof event !== "object" || event === null) return;
	const type = "type" in event ? event.type : undefined;
	if (type !== "message_end" || !("message" in event)) return;
	const message = event.message;
	if (typeof message !== "object" || message === null) return;
	if (!("role" in message) || message.role !== "assistant") return;

	const usage = "usage" in message ? message.usage : undefined;
	if (typeof usage === "object" && usage !== null) {
		if ("input" in usage && typeof usage.input === "number") result.usage.input += usage.input;
		if ("output" in usage && typeof usage.output === "number") result.usage.output += usage.output;
		if ("cost" in usage && typeof usage.cost === "object" && usage.cost !== null) {
			if ("total" in usage.cost && typeof usage.cost.total === "number") result.usage.cost += usage.cost.total;
		}
	}
	if ("stopReason" in message && typeof message.stopReason === "string") result.stopReason = message.stopReason;
	if ("errorMessage" in message && typeof message.errorMessage === "string") result.error = message.errorMessage;

	const content = "content" in message ? message.content : undefined;
	if (!Array.isArray(content)) return;
	let text = "";
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		if ("type" in block && block.type === "toolCall") result.toolCalls++;
		if ("type" in block && block.type === "text" && "text" in block && typeof block.text === "string") {
			text += block.text;
		}
	}
	if (text.trim()) result.text = text;
}

async function runTask(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	request: TaskRequest,
	signal: AbortSignal | undefined,
): Promise<AgentResult> {
	const profile = PROFILES[request.agent];
	const config = configs[request.agent];
	const model = config?.model?.trim() || (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
	const started = Date.now();
	const partial = {
		text: "",
		toolCalls: 0,
		usage: { input: 0, output: 0, cost: 0 },
		stopReason: undefined as string | undefined,
		error: undefined as string | undefined,
	};
	const fail = (error: string, status: "failed" | "aborted" = "failed", exitCode: number | null = null): AgentResult => ({
		agent: request.agent,
		model,
		task: request.task,
		status,
		output: partial.text,
		error,
		toolCalls: partial.toolCalls,
		usage: partial.usage,
		durationMs: Date.now() - started,
		exitCode,
	});

	if (signal?.aborted) return fail("Subagent was aborted before starting.", "aborted");

	let prompt = buildPrompt(profile, request, ctx.cwd);
	if (request.agent === "reviewer") {
		try {
			prompt = `Working tree snapshot:\n${await workingTreeDiff(pi, ctx, signal)}\n\n${prompt}`;
		} catch (error) {
			return fail(`Could not capture the working-tree diff: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	const args = childArgs(pi, ctx, profile, prompt, config);
	const child = invocation(args);
	const controller = new AbortController();
	let timedOut = false;
	let stderr = "";
	let buffer = "";
	let killTimer: NodeJS.Timeout | undefined;
	const timeout = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, 10 * 60_000);
	timeout.unref?.();

	const abort = () => {
		if (timedOut) return;
		controller.abort();
	};

	const { promise, resolve } = Promise.withResolvers<AgentResult>();
	let settled = false;
	const finish = (result: AgentResult) => {
		if (settled) return;
		settled = true;
		clearTimeout(timeout);
		clearTimeout(killTimer);
		signal?.removeEventListener("abort", abort);
		resolve(result);
	};

	let proc: ChildProcess;
	try {
		proc = spawn(child.command, child.args, {
			cwd: ctx.cwd,
			env: { ...process.env, PI_DEV_SUBAGENT: "1" },
			shell: false,
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (error) {
		finish(fail(error instanceof Error ? error.message : String(error)));
		return promise;
	}

	const kill = () => {
		if (proc.exitCode !== null || proc.signalCode !== null) return;
		proc.kill("SIGTERM");
		killTimer = setTimeout(() => {
			if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
		}, 3_000);
	};
	controller.signal.addEventListener("abort", kill, { once: true });

	proc.stdout?.on("data", (data: Buffer) => {
		const lines = data.toString().split("\n");
		lines[0] = buffer + (lines[0] ?? "");
		buffer = lines.pop() ?? "";
		for (const line of lines) parseEventLine(line, partial);
	});
	proc.stderr?.on("data", (data: Buffer) => {
		if (stderr.length < 12_000) stderr += data.toString().slice(0, 12_000 - stderr.length);
	});
	proc.on("error", (error) => finish(fail(error.message)));
	proc.on("close", (code, terminationSignal) => {
		if (buffer.trim()) parseEventLine(buffer, partial);
		const durationMs = Date.now() - started;
		if (timedOut) {
			finish({ ...fail("Subagent timed out after 10 minutes.", "failed", code), durationMs });
			return;
		}
		if (controller.signal.aborted) {
			finish({ ...fail("Subagent was aborted by the parent.", "aborted", code), durationMs });
			return;
		}
		if (terminationSignal) {
			finish({ ...fail(`Subagent terminated by ${terminationSignal}.`, "failed", code), durationMs });
			return;
		}
		if (code !== 0) {
			finish({
				...fail(partial.error || stderr.trim() || `Subagent exited with code ${code}.`, "failed", code),
				durationMs,
			});
			return;
		}
		if (partial.stopReason === "error" || partial.stopReason === "aborted") {
			finish({
				...fail(partial.error || `Subagent stopped with reason ${partial.stopReason}.`, "failed", code),
				durationMs,
			});
			return;
		}
		const output = partial.text || "(no final text)";
		const truncated =
			partial.stopReason === "length"
				? "\n\n[output truncated: the subagent reached its output token limit]"
				: "";
		finish({
			agent: request.agent,
			model,
			task: request.task,
			status: "completed",
			output: `${clip(output, 24_000)}${truncated}`,
			error: undefined,
			toolCalls: partial.toolCalls,
			usage: partial.usage,
			durationMs,
			exitCode: code,
		});
	});

	if (signal) {
		if (signal.aborted) abort();
		else signal.addEventListener("abort", abort, { once: true });
	}
	return promise;
}

async function runPool<T>(items: T[], concurrency: number, run: (item: T) => Promise<AgentResult>): Promise<AgentResult[]> {
	const results = new Array<AgentResult>(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (true) {
			const index = next++;
			if (index >= items.length) return;
			results[index] = await run(items[index]);
		}
	});
	await Promise.all(workers);
	return results;
}

function formatResult(result: AgentResult): string {
	const seconds = (result.durationMs / 1_000).toFixed(1);
	const usage = result.usage.input + result.usage.output > 0
		? ` · ↑${result.usage.input} ↓${result.usage.output}`
		: "";
	const header = `## ${result.agent}${result.model ? ` · ${result.model}` : ""} · ${result.status} · ${seconds}s${usage}`;
	// A failed run with partial text used to hide the reason it failed.
	const body =
		result.status === "completed"
			? result.output || "(no output)"
			: [result.error, result.output].filter(Boolean).join("\n\n") || "(no output)";
	return `${header}\n\n${body}`;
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
			"For parallel work use tasks[]; two or more worker tasks run sequentially to avoid file races.",
			"Give each subagent concrete paths, constraints, and the exact output you need; it cannot see this conversation.",
			"When a planner returns, give its plan to a worker: pass agent \"worker\" with the plan text in the task, instead of planning again.",
			"Do not delegate a trivial edit, a question the parent can answer directly, or a task that needs interactive user decisions.",
		],
		parameters: SubagentParams,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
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

			const writers = requests.filter((request) => PROFILES[request.agent].writes).length;
			const concurrency = writers > 1 ? 1 : Math.min(2, requests.length);
			const results = await runPool(requests, concurrency, (request) => runTask(pi, ctx, request, signal));
			const isError = results.some((result) => result.status !== "completed");
			const text = results.map(formatResult).join("\n\n");
			return {
				content: [{ type: "text", text: clip(text, 60_000) }],
				details: { results, isError } satisfies SubagentDetails,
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
				const icon = item.status === "completed" ? theme.fg("success", "✓") : theme.fg("error", "✗");
				const usage = item.usage.input + item.usage.output > 0
					? theme.fg("dim", ` ↑${item.usage.input} ↓${item.usage.output}`)
					: "";
				return `${icon} ${theme.fg("accent", item.agent)} ${theme.fg("muted", `${(item.durationMs / 1_000).toFixed(1)}s`)}${usage}`;
			});
			if (expanded) {
				for (const item of details.results) {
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
