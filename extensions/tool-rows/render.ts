import type {
	AssistantMessageComponent,
	Theme,
	ToolExecutionComponent,
	ToolRenderers,
	ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	Text,
	truncateToWidth,
	visibleWidth,
	stripTerminalSequences,
} from "@earendil-works/pi-tui";

/**
 * Rendering for one-line tool rows, shared by the public resolver and by the
 * optional prototype patches. Nothing here imports a Pi class at runtime:
 * the patches read these helpers, never the other way around.
 */

const MAX_SUMMARY_WIDTH = 100;
const LABEL_WIDTH = 10;
export const DETAIL_INDENT = 4;
const MAX_TOOL_DETAIL_STATE = 512;

type CallRenderer = NonNullable<ToolRenderers["renderCall"]>;
type ResultRenderer = NonNullable<ToolRenderers["renderResult"]>;
export type CallContext = Parameters<CallRenderer>[2];
export type ResultContext = Parameters<ResultRenderer>[3];
export type ToolResult = Parameters<ResultRenderer>[0];

export interface ToolInternals {
	toolCallId: string;
	toolName: string;
	expanded: boolean;
	outputPad: number;
	rendererState: Record<string, unknown>;
	ui: { requestRender(force?: boolean): void };
	setExpanded(expanded: boolean): void;
}

export interface AssistantInternals {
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

export interface CompactParts {
	prefix: string;
	summary: string;
	suffix: string;
}

/** Width-aware 1-line component so rows fit any terminal width even without prototype patches. */
class CompactRowComponent implements Component {
	private padding: number;
	private parts: CompactParts | undefined;
	private readonly text: Text;

	constructor(padding: number) {
		this.padding = padding;
		this.text = new Text("", padding, 0);
	}

	update(parts: CompactParts, padding: number): void {
		this.parts = parts;
		if (this.padding !== padding) {
			this.padding = padding;
			this.text.setPaddingX(padding);
		}
		this.text.invalidate();
	}

	invalidate(): void {
		this.text.invalidate();
	}

	render(width: number): readonly string[] {
		if (!this.parts) return [];
		const contentWidth = Math.max(1, width - this.padding * 2);
		const room = contentWidth - visibleWidth(this.parts.prefix) - visibleWidth(this.parts.suffix);
		const summary = this.parts.summary && room > 4 ? truncateToWidth(this.parts.summary, room, "…") : "";
		let line = this.parts.prefix + summary + this.parts.suffix;
		if (visibleWidth(line) > contentWidth) line = truncateToWidth(line, contentWidth, "…");
		this.text.setText(line);
		return this.text.render(width);
	}
}

export interface RowState {
	compactCall?: CompactRowComponent;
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
export const thinkingPreference = new WeakMap<AssistantMessageComponent, boolean>();
export const detailExpanded = new WeakMap<AssistantMessageComponent, boolean>();
/** Per-row click overrides. Absence means "inherit Pi's global ctrl+o expanded state". */
export const toolDetailOverride = new Map<string, boolean>();

export function setToolDetailOverride(toolCallId: string, expanded: boolean): void {
	toolDetailOverride.delete(toolCallId);
	toolDetailOverride.set(toolCallId, expanded);
	if (toolDetailOverride.size <= MAX_TOOL_DETAIL_STATE) return;
	const oldest = toolDetailOverride.keys().next();
	if (!oldest.done) toolDetailOverride.delete(oldest.value);
}

export function resolveToolExpanded(toolCallId: string, piExpanded: boolean): boolean {
	const override = toolDetailOverride.get(toolCallId);
	return override !== undefined ? override : piExpanded;
}

export function toggleToolDetail(toolCallId: string, currentlyExpanded: boolean): boolean {
	const next = !currentlyExpanded;
	setToolDetailOverride(toolCallId, next);
	return next;
}

// Pi has no public theme accessor outside a ctx, and a captured ctx throws after
// session replacement while patches can still render. Read the instance Pi shares
// through globalThis; fall back to the last theme a renderer was handed.
const LIVE_THEME_KEYS = [
	Symbol.for("@earendil-works/pi-coding-agent:theme"),
	Symbol.for("@mariozechner/pi-coding-agent:theme"),
];
let currentTheme: Theme | undefined;

export function setCurrentTheme(theme: Theme | undefined): void {
	currentTheme = theme;
}

export function activeTheme(): Theme | undefined {
	const globals = globalThis as unknown as Record<symbol, Theme | undefined>;
	for (const key of LIVE_THEME_KEYS) {
		const live = globals[key];
		if (live) return live;
	}
	return currentTheme;
}

export function toolInternals(component: ToolExecutionComponent): ToolInternals {
	return component as unknown as ToolInternals;
}

export function assistantInternals(component: AssistantMessageComponent): AssistantInternals {
	return component as unknown as AssistantInternals;
}

export function assistantContentSizes(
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

export function reasoningLines(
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

export function toggleAssistantDetail(component: AssistantMessageComponent): void {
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

export function oneLine(value: unknown, maxWidth: number): string {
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
export function skillFromReadPath(toolName: string, rawArgs: unknown): string | undefined {
	if (toolName !== "read" || typeof rawArgs !== "object" || rawArgs === null) return undefined;
	const args = rawArgs as Record<string, unknown>;
	const rawPath = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : "";
	if (!rawPath) return undefined;
	const normalized = rawPath.replace(/\\/g, "/");
	const suffix = "/SKILL.md";
	if (!normalized.endsWith(suffix)) return undefined;
	const dir = normalized.slice(0, -suffix.length).replace(/\/+$/, "");
	if (!dir) return undefined;
	const name = dir.slice(dir.lastIndexOf("/") + 1);
	return name || undefined;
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

export function renderCompactCall(toolName: string, rawArgs: unknown, theme: Theme, context: CallContext): Component {
	const state = rowState(context);
	const row = state.compactCall ?? (state.compactCall = new CompactRowComponent(context.outputPad));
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
	const parts: CompactParts = { prefix, summary: summaryPart, suffix };
	state.compactParts = parts;
	row.update(parts, context.outputPad);
	return row;
}

export function compactToolLines(state: RowState, width: number, padding: number): readonly string[] {
	const parts = state.compactParts;
	const row = state.compactCall;
	if (!parts || !row) return [];
	if (state.compactPadding !== padding) {
		row.update(parts, padding);
		state.compactPadding = padding;
	}
	return row.render(width);
}

export function emptyResult(context: ResultContext): Container {
	const state = rowState(context);
	return state.emptyResult ?? (state.emptyResult = new Container());
}

export function renderExpandedCall(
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

export function renderExpandedResult(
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

export function rendererRow(tool: ToolInternals): RowState | undefined {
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

export function decoratedDetail(lines: readonly string[], width: number, toolName: string): string[] {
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
