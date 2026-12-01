import {
	AssistantMessageComponent,
	SkillInvocationMessageComponent,
	ToolExecutionComponent,
	keyText,
	type ExtensionAPI,
	type Theme,
	type ToolRendererResolver,
	type ToolRenderers,
	type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import type { ParsedSkillBlock } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	MouseRegion,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	Text,
	truncateToWidth,
	visibleWidth,
	stripTerminalSequences,
} from "@earendil-works/pi-tui";

/**
 * Per-line tool rows.
 *
 * Every tool call is one compact line. Text an assistant wrote before it called
 * a tool stays readable, because it is often the answer the user needs. A
 * thinking-only message collapses to one line instead. Clicking a line expands
 * that line only; clicking it again collapses it. Expanded output
 * is wrapped in a labelled tab with a vertical guide so it stays visually
 * attached to its compact row. There is no group header and no ctrl+o coupling.
 *
 * Pi has no chat-level renderer hook, so the assistant and tool components Pi
 * already renders are patched. The patches are restored before a reload
 * installs them again.
 */

const PATCH_SLOT = "__piDevToolRunsPatches";
const MAX_SUMMARY_WIDTH = 100;
const LABEL_WIDTH = 10;
const DETAIL_INDENT = 4;

type CallRenderer = NonNullable<ToolRenderers["renderCall"]>;
type ResultRenderer = NonNullable<ToolRenderers["renderResult"]>;
type CallContext = Parameters<CallRenderer>[2];
type ResultContext = Parameters<ResultRenderer>[3];
type ToolResult = Parameters<ResultRenderer>[0];

interface ToolInternals {
	toolCallId: string;
	toolName: string;
	outputPad: number;
	rendererState: Record<string, unknown>;
	ui: { requestRender(force?: boolean): void };
	setExpanded(expanded: boolean): void;
}

interface AssistantInternals {
	hasToolCalls: boolean;
	outputPad: number;
	hideThinkingBlock: boolean;
	lastMessage?: { content?: Array<{ type: string; text?: string; thinking?: string }> };
	invalidate(): void;
}

interface TextCache {
	text: Text;
	padding: number;
}

interface CompactParts {
	prefix: string;
	summary: string;
	suffix: string;
}

interface RowState {
	compactCall?: Text;
	compactParts?: CompactParts;
	compactPadding?: number;
	emptyResult?: Container;
	fallbackCall?: Text;
	fallbackResult?: Text;
	expandedCall?: Component;
	expandedResult?: Component;
	wrappedState: Record<string, unknown>;
}

const reasoningCache = new WeakMap<Component, TextCache>();
const thinkingPreference = new WeakMap<AssistantMessageComponent, boolean>();
const detailExpanded = new WeakMap<AssistantMessageComponent, boolean>();
const toolDetailExpanded = new Map<string, boolean>();

// Pi has no public theme accessor outside a ctx, and a captured ctx throws after
// session replacement while patches can still render. Read the instance Pi shares
// through globalThis; fall back to the last theme a renderer was handed.
const LIVE_THEME_KEYS = [
	Symbol.for("@earendil-works/pi-coding-agent:theme"),
	Symbol.for("@mariozechner/pi-coding-agent:theme"),
];
let currentTheme: Theme | undefined;

function activeTheme(): Theme | undefined {
	const globals = globalThis as unknown as Record<symbol, Theme | undefined>;
	for (const key of LIVE_THEME_KEYS) {
		const live = globals[key];
		if (live) return live;
	}
	return currentTheme;
}

function toolInternals(component: ToolExecutionComponent): ToolInternals {
	return component as unknown as ToolInternals;
}

function assistantInternals(component: AssistantMessageComponent): AssistantInternals {
	return component as unknown as AssistantInternals;
}

function assistantContentSizes(
	assistant: AssistantInternals,
): { thinking: number; text: number } | undefined {
	let thinking = 0;
	let text = 0;
	for (const block of assistant.lastMessage?.content ?? []) {
		if (block.type === "thinking") thinking += (block.thinking ?? "").trim().length;
		else if (block.type === "text") text += (block.text ?? "").trim().length;
	}
	return thinking + text > 0 ? { thinking, text } : undefined;
}

function reasoningLines(
	component: Component,
	size: { total: number; label: string },
	expanded: boolean,
	width: number,
	padding: number,
): readonly string[] {
	const theme = activeTheme();
	const chars = size.total >= 1_000 ? `${(size.total / 1_000).toFixed(1)}k chars` : `${size.total} chars`;
	const arrow = expanded ? "▾" : "▸";
	const label = size.label.padEnd(LABEL_WIDTH);
	const raw = theme
		? `${theme.fg("accent", arrow)}   ${theme.fg("muted", label)} ${theme.fg("dim", chars)}`
		: `${arrow}   ${label} ${chars}`;

	let cache = reasoningCache.get(component);
	if (!cache || cache.padding !== padding) {
		cache = { text: new Text("", padding, 0), padding };
		reasoningCache.set(component, cache);
	}
	const contentWidth = Math.max(1, width - padding * 2);
	cache.text.setText(truncateToWidth(raw, contentWidth, "…"));
	return cache.text.render(width);
}

function toggleAssistantDetail(component: AssistantMessageComponent): void {
	const assistant = assistantInternals(component);
	const expanded = !(detailExpanded.get(component) === true);
	detailExpanded.set(component, expanded);
	if (expanded) {
		if (!thinkingPreference.has(component)) thinkingPreference.set(component, assistant.hideThinkingBlock);
		component.setHideThinkingBlock(false);
	} else {
		const preference = thinkingPreference.get(component);
		if (preference !== undefined) component.setHideThinkingBlock(preference);
	}
	component.invalidate();
}

function oneLine(value: unknown, maxWidth: number): string {
	const raw = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
	return truncateToWidth(raw.replace(/\s*\r?\n\s*/g, " ↵ ").replace(/\t/g, " "), maxWidth, "…");
}

function resultText(result: ToolResult): string {
	return stripTerminalSequences(
		result.content
			.map((block) => (block.type === "text" ? block.text : ""))
			.filter((text) => text.length > 0)
			.join("\n"),
	)
		.replace(/\r/g, "")
		.trim();
}

function readRange(args: Record<string, unknown>): string {
	const offset = typeof args.offset === "number" && Number.isFinite(args.offset) ? args.offset : undefined;
	const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;
	if (offset === undefined && limit === undefined) return "";
	const start = offset ?? 1;
	return limit === undefined ? `:${start}` : `:${start}-${start + limit - 1}`;
}

/**
 * The model invokes a skill by reading `<skill dir>/SKILL.md`. Detecting that
 * path lets the row name the skill instead of the file.
 */
function skillFromReadPath(toolName: string, rawArgs: unknown): string | undefined {
	if (toolName !== "read" || typeof rawArgs !== "object" || rawArgs === null) return undefined;
	const args = rawArgs as Record<string, unknown>;
	const path = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : "";
	if (!path.endsWith("SKILL.md")) return undefined;
	const dir = path.slice(0, path.lastIndexOf("/SKILL.md"));
	if (!dir) return undefined;
	return dir.slice(dir.lastIndexOf("/") + 1) || "skill";
}

function summarize(toolName: string, rawArgs: unknown): string {
	if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) return "";
	const args = rawArgs as Record<string, unknown>;
	const path = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : "";

	switch (toolName) {
		case "bash":
		case "powershell":
			return typeof args.command === "string" ? `$ ${oneLine(args.command, 90)}` : "";
		case "read": {
			const range = readRange(args);
			const file = path || (typeof args.file_path === "string" ? args.file_path : "");
			return oneLine(file + range, 100);
		}
		case "edit": {
			const edits = Array.isArray(args.edits) ? args.edits.length : 1;
			return oneLine(path + (edits > 1 ? ` · ${edits} edits` : ""), 100);
		}
		case "write":
			return oneLine(path, 100);
		case "grep": {
			const pattern = typeof args.pattern === "string" ? args.pattern : "";
			const where = path || ".";
			const glob = typeof args.glob === "string" && args.glob ? ` (${args.glob})` : "";
			return oneLine(`/${pattern}/ in ${where}${glob}`, 100);
		}
		case "find": {
			const pattern = typeof args.pattern === "string" ? args.pattern : "";
			return oneLine(`${pattern} in ${path || "."}`, 100);
		}
		case "ls":
			return oneLine(path || ".", 100);
		case "web_search":
			return typeof args.query === "string" ? oneLine(args.query, 100) : "";
		case "web_fetch":
			return typeof args.url === "string" ? oneLine(args.url, 100) : "";
		case "ask_user":
			return typeof args.question === "string" ? oneLine(args.question, 100) : "";
		case "subagent": {
			const tasks = Array.isArray(args.tasks) ? args.tasks.length : 0;
			if (tasks > 0) return `${tasks} task${tasks === 1 ? "" : "s"}`;
			const agent = typeof args.agent === "string" ? args.agent : "?";
			const task = typeof args.task === "string" ? ` · ${oneLine(args.task, 70)}` : "";
			return `${agent}${task}`;
		}
		case "todo": {
			const action = typeof args.action === "string" ? args.action : "";
			const id = typeof args.id === "number" ? ` #${args.id}` : "";
			const text = typeof args.text === "string" ? ` · ${oneLine(args.text, 70)}` : "";
			const count = Array.isArray(args.items) ? ` · ${args.items.length} items` : "";
			return `${action}${id}${text}${count}`;
		}
		default: {
			const preferred = ["query", "command", "path", "file_path", "pattern", "url", "question", "description", "text"];
			for (const key of preferred) {
				const value = args[key];
				if (typeof value === "string" && value) return oneLine(value, MAX_SUMMARY_WIDTH);
			}
			const json = JSON.stringify(args);
			return json === "{}" ? "" : oneLine(json.replace(/^\{|\}$/g, ""), MAX_SUMMARY_WIDTH);
		}
	}
}

function formatDuration(ms: number): string {
	if (ms < 1_000) return `${Math.max(1, Math.round(ms))}ms`;
	const seconds = ms / 1_000;
	if (seconds < 60) return `${seconds.toFixed(1)}s`;
	const whole = Math.floor(seconds);
	const minutes = Math.floor(whole / 60);
	if (minutes < 60) return `${minutes}m ${whole % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function rowState(context: CallContext | ResultContext): RowState {
	const holder = context.state as Record<string, unknown>;
	let state = holder.__toolRuns as RowState | undefined;
	if (!state) {
		state = { wrappedState: {} };
		holder.__toolRuns = state;
	}
	return state;
}

function renderCompactCall(toolName: string, rawArgs: unknown, theme: Theme, context: CallContext): Text {
	const state = rowState(context);
	const text = state.compactCall ?? (state.compactCall = new Text("", context.outputPad, 0));
	state.compactPadding = context.outputPad;

	const skill = skillFromReadPath(toolName, rawArgs);
	const icon = context.isError
		? theme.fg("error", "✗")
		: context.isPartial
			? theme.fg("accent", "●")
			: theme.fg(skill ? "customMessageLabel" : "success", skill ? "◆" : "✓");
	const shown = skill ? "skill" : toolName;
	const label = shown.length >= LABEL_WIDTH ? shown : shown.padEnd(LABEL_WIDTH);
	const prefix = skill
		? `  ${theme.fg("customMessageLabel", "▸")} ${icon} ${theme.fg("customMessageLabel", theme.bold(label))}`
		: `  ${theme.fg("accent", "▸")} ${icon} ${theme.fg("toolTitle", theme.bold(label))}`;
	const summary = skill ? skill : summarize(toolName, rawArgs);
	const summaryPart = summary ? ` ${theme.fg("muted", summary)}` : "";
	const suffix =
		context.durationMs !== undefined && !context.isPartial
			? theme.fg("dim", ` · ${formatDuration(context.durationMs)}`)
			: "";
	state.compactParts = { prefix, summary: summaryPart, suffix };
	text.setText(truncateToWidth(prefix + summaryPart + suffix, 120));
	return text;
}

function compactToolLines(state: RowState, width: number, padding: number): readonly string[] {
	const parts = state.compactParts;
	const text = state.compactCall;
	if (!parts || !text) return [];
	if (state.compactPadding !== padding) {
		text.setPaddingX(padding);
		state.compactPadding = padding;
	}

	const contentWidth = Math.max(1, width - padding * 2);
	const room = contentWidth - visibleWidth(parts.prefix) - visibleWidth(parts.suffix);
	const summary = parts.summary && room > 4 ? truncateToWidth(parts.summary, room, "…") : "";
	let line = parts.prefix + summary + parts.suffix;
	if (visibleWidth(line) > contentWidth) line = truncateToWidth(line, contentWidth, "…");
	text.setText(line);
	return text.render(width);
}

function emptyResult(context: ResultContext): Container {
	const state = rowState(context);
	return state.emptyResult ?? (state.emptyResult = new Container());
}

function renderExpandedCall(
	toolName: string,
	args: unknown,
	theme: Theme,
	context: CallContext,
	base: ToolRenderers | undefined,
): Component {
	const state = rowState(context);
	if (base?.renderCall) {
		const nested: CallContext = {
			...context,
			expanded: true,
			lastComponent: state.expandedCall,
			state: state.wrappedState,
			outputPad: base.renderShell === "self" ? 0 : context.outputPad,
		};
		const component = base.renderCall(args, theme, nested);
		state.expandedCall = component;
		return component;
	}

	const text = state.fallbackCall ?? (state.fallbackCall = new Text("", 0, 0));
	const emptyArgs =
		args !== null && typeof args === "object" && !Array.isArray(args) && Object.keys(args).length === 0;
	const argsText = emptyArgs ? "" : `\n${theme.fg("muted", JSON.stringify(args, null, 2) ?? "")}`;
	text.setText(`${theme.fg("toolTitle", theme.bold(toolName))}${argsText}`);
	return text;
}

function renderExpandedResult(
	result: ToolResult,
	options: ToolRenderResultOptions,
	theme: Theme,
	context: ResultContext,
	base: ToolRenderers | undefined,
): Component {
	const state = rowState(context);
	if (base?.renderResult) {
		const nested: ResultContext = {
			...context,
			expanded: true,
			lastComponent: state.expandedResult,
			state: state.wrappedState,
			outputPad: base.renderShell === "self" ? 0 : context.outputPad,
		};
		const component = base.renderResult(result, { ...options, expanded: true }, theme, nested);
		state.expandedResult = component;
		return component;
	}

	const text = state.fallbackResult ?? (state.fallbackResult = new Text("", 0, 0));
	const output = resultText(result);
	text.setText(output ? `\n${output}` : "");
	return text;
}

function rendererRow(tool: ToolInternals): RowState | undefined {
	return tool.rendererState.__toolRuns as RowState | undefined;
}

function detailLabel(toolName: string): string {
	switch (toolName) {
		case "bash":
		case "powershell":
			return "output";
		case "read":
			return "content";
		case "write":
			return "change";
		case "edit":
			return "diff";
		case "grep":
		case "find":
		case "ls":
			return "results";
		case "web_search":
		case "web_fetch":
			return "result";
		default:
			return "details";
	}
}

function trimBlankEdges(lines: readonly string[]): string[] {
	const result = [...lines];
	while (result.length > 0 && stripTerminalSequences(result[0]).trim() === "") result.shift();
	while (result.length > 0 && stripTerminalSequences(result[result.length - 1]).trim() === "") result.pop();
	return result;
}

function decoratedDetail(lines: readonly string[], width: number, toolName: string): string[] {
	if (width < 12 || lines.length === 0) return [...lines];
	if (lines.some((line) => line.includes("\x1b_G") || line.includes("\x1b]1337;File="))) {
		return [...lines];
	}

	const theme = activeTheme();
	const content = trimBlankEdges(lines);
	if (content.length === 0) return [...lines];
	const label = detailLabel(toolName);
	const topPrefix = "  ┌─ ";
	const fill = Math.max(0, width - visibleWidth(topPrefix) - label.length - 1);
	const rawTop = `${topPrefix}${label} ${"─".repeat(fill)}`;
	const top = theme
		? `${theme.fg("dim", topPrefix)}${theme.fg("toolTitle", label)}${theme.fg("dim", ` ${"─".repeat(fill)}`)}`
		: rawTop;
	const bottom = theme
		? theme.fg("dim", `  └${"─".repeat(Math.max(0, width - 3))}`)
		: `  └${"─".repeat(Math.max(0, width - 3))}`;
	const guide = theme ? theme.fg("dim", "  │ ") : "  │ ";
	return [truncateToWidth(top, width, "…"), ...content.map((line) => `${guide}${line}`), bottom];
}

function installPatches(): void {
	const globals = globalThis as unknown as { [PATCH_SLOT]?: { restore(): void } };
	globals[PATCH_SLOT]?.restore();

	const assistantProto = AssistantMessageComponent.prototype as unknown as {
		render(this: AssistantMessageComponent, width: number): readonly string[];
		handleMouse(this: AssistantMessageComponent, event: TuiMouseEvent): TuiMouseEventResult | undefined;
	};
	const toolProto = ToolExecutionComponent.prototype as unknown as {
		render(this: ToolExecutionComponent, width: number): readonly string[];
		handleMouse(this: ToolExecutionComponent, event: TuiMouseEvent): TuiMouseEventResult | undefined;
	};

	// These patches read private fields, so a Pi update can move them. A throw
	// inside render would kill the frame, so every patch falls back to the
	// untouched component instead of failing hard.
	const skillProto = SkillInvocationMessageComponent.prototype as unknown as {
		updateDisplay(this: SkillInvocationMessageComponent & { expanded: boolean; skillBlock: ParsedSkillBlock }): void;
	};
	const originalSkillUpdate = skillProto.updateDisplay;

	const compactSkillDisplay = function (
		this: SkillInvocationMessageComponent & { expanded: boolean; skillBlock: ParsedSkillBlock },
	): void {
		if (this.expanded) return originalSkillUpdate.call(this);
		const theme = activeTheme();
		const block = this.skillBlock;
		const chars = block.content?.length ?? 0;
		const size = chars >= 1_000 ? `${(chars / 1_000).toFixed(1)}k chars` : `${chars} chars`;
		const args = block.userMessage?.trim();
		// Truncation inserts reset codes. Cut and strip while plain: a reset inside the
		// line clears the row background for everything after it.
		const name = stripTerminalSequences(block.name);
		const summary = args ? stripTerminalSequences(oneLine(args, 40)) : "";
		const plainMeta = [summary, size, `${keyText("app.tools.expand")} expand`]
			.filter((part) => part.length > 0)
			.join(" · ");
		const room = Math.max(8, 120 - visibleWidth(`◆ skill ${name} · `));
		const meta = stripTerminalSequences(truncateToWidth(plainMeta, room, "…"));
		const label = theme ? theme.fg("customMessageLabel", theme.bold("◆ skill")) : "◆ skill";
		const shownName = theme ? theme.fg("customMessageLabel", name) : name;
		const line = `${label} ${shownName}${theme ? theme.fg("dim", ` · ${meta}`) : ` · ${meta}`}`;
		this.clear();
		const content = new Container();
		content.addChild(new Text(line, 0, 0));
		this.addChild(
			new MouseRegion(content, (event) => {
				if (event.type !== "click" || event.button !== "left") return undefined;
				this.setExpanded(!this.expanded);
				return { handled: true };
			}),
		);
	};

	skillProto.updateDisplay = function (
		this: SkillInvocationMessageComponent & { expanded: boolean; skillBlock: ParsedSkillBlock },
	): void {
		try {
			compactSkillDisplay.call(this);
		} catch {
			originalSkillUpdate.call(this);
		}
	};

	const originalAssistantRender = assistantProto.render;
	const originalAssistantHandleMouse = assistantProto.handleMouse;
	const originalToolRender = toolProto.render;
	const originalToolHandleMouse = toolProto.handleMouse;

	const compactAssistantRender = function (
		this: AssistantMessageComponent,
		width: number,
	): readonly string[] {
		const assistant = assistantInternals(this);
		if (!assistant.hasToolCalls) return originalAssistantRender.call(this, width);
		const sizes = assistantContentSizes(assistant);
		if (!sizes) return [];
		// Assistant text is the answer. A tool call in the same message must not
		// collapse it; only a thinking-only message becomes one compact row.
		if (sizes.text > 0) return originalAssistantRender.call(this, width);
		const expanded = detailExpanded.get(this) === true;
		const lines: string[] = [
			...reasoningLines(
				this,
				{ total: sizes.thinking, label: "thinking" },
				expanded,
				width,
				assistant.outputPad + 2,
			),
		];
		if (expanded) lines.push(...originalAssistantRender.call(this, width));
		return lines;
	};

	const compactAssistantMouse = function (
		this: AssistantMessageComponent,
		event: TuiMouseEvent,
	): TuiMouseEventResult | undefined {
		const assistant = assistantInternals(this);
		const sizes = assistant.hasToolCalls ? assistantContentSizes(assistant) : undefined;
		if (!sizes || sizes.text > 0) {
			return originalAssistantHandleMouse.call(this, event);
		}
		const click = event.type === "click" && event.button === "left";
		if (click && event.y === 0) {
			toggleAssistantDetail(this);
			return { handled: true };
		}
		if (detailExpanded.get(this) === true) {
			return originalAssistantHandleMouse.call(this, {
				...event,
				y: event.y - 1,
				height: Math.max(0, event.height - 1),
			});
		}
		return undefined;
	};

	const compactToolRender = function (this: ToolExecutionComponent, width: number): readonly string[] {
		const tool = toolInternals(this);
		if (toolDetailExpanded.get(tool.toolCallId) === true) {
			const row = rendererRow(tool);
			const header = row ? [...compactToolLines(row, width, tool.outputPad)] : [];
			if (header.length > 0) header[0] = header[0].replace("▸", "▾");
			const content = originalToolRender.call(this, Math.max(1, width - DETAIL_INDENT));
			return [...header, ...decoratedDetail(content, width, tool.toolName)];
		}
		const row = rendererRow(tool);
		if (!row) return originalToolRender.call(this, width);
		const lines = compactToolLines(row, width, tool.outputPad);
		return lines.length > 0 ? lines : originalToolRender.call(this, width);
	};

	const compactToolMouse = function (
		this: ToolExecutionComponent,
		event: TuiMouseEvent,
	): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		const tool = toolInternals(this);
		const expanded = !(toolDetailExpanded.get(tool.toolCallId) === true);
		toolDetailExpanded.set(tool.toolCallId, expanded);
		tool.setExpanded(expanded);
		tool.ui.requestRender();
		return { handled: true };
	};

	assistantProto.render = function (this: AssistantMessageComponent, width: number) {
		try {
			return compactAssistantRender.call(this, width);
		} catch {
			return originalAssistantRender.call(this, width);
		}
	};

	assistantProto.handleMouse = function (this: AssistantMessageComponent, event: TuiMouseEvent) {
		try {
			return compactAssistantMouse.call(this, event);
		} catch {
			return originalAssistantHandleMouse.call(this, event);
		}
	};

	toolProto.render = function (this: ToolExecutionComponent, width: number) {
		try {
			return compactToolRender.call(this, width);
		} catch {
			return originalToolRender.call(this, width);
		}
	};

	toolProto.handleMouse = function (this: ToolExecutionComponent, event: TuiMouseEvent) {
		try {
			return compactToolMouse.call(this, event);
		} catch {
			return originalToolHandleMouse.call(this, event);
		}
	};

	globals[PATCH_SLOT] = {
		restore() {
			skillProto.updateDisplay = originalSkillUpdate;
			assistantProto.render = originalAssistantRender;
			assistantProto.handleMouse = originalAssistantHandleMouse;
			toolProto.render = originalToolRender;
			toolProto.handleMouse = originalToolHandleMouse;
		},
	};
}

const resolver: ToolRendererResolver = (toolName, next) => {
	const base = next();
	return {
		renderShell: "default",
		renderCall(args, theme, context) {
			currentTheme = theme;
			try {
				const expanded = toolDetailExpanded.get(context.toolCallId) === true;
				if (expanded) return renderExpandedCall(toolName, args, theme, context, base);
				return renderCompactCall(toolName, args, theme, context);
			} catch {
				return base.renderCall?.(args, theme, context) ?? new Text("", context.outputPad, 0);
			}
		},
		renderResult(result, options, theme, context) {
			currentTheme = theme;
			const expanded = toolDetailExpanded.get(context.toolCallId) === true;
			if (expanded) return renderExpandedResult(result, options, theme, context, base);
			return emptyResult(context);
		},
	};
};

export default function toolRows(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		currentTheme = ctx.ui.theme;
		// Final answers and collapsed reasoning rows show no "Thinking..." label.
		ctx.ui.setHiddenThinkingLabel("");
		toolDetailExpanded.clear();
	});

	installPatches();
	pi.registerToolRenderer(resolver);
}
