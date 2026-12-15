import type {
	AssistantMessageComponent,
	Theme,
	ToolExecutionComponent,
	ToolRenderers,
	ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	truncateToWidth,
	visibleWidth,
	stripTerminalSequences,
} from "@earendil-works/pi-tui";
import { fit } from "../shared/ui.ts";

/**
 * Rendering for one-line tool rows, shared by the public resolver and by the
 * optional prototype patches. Nothing here imports a Pi class at runtime:
 * the patches read these helpers, never the other way around.
 */

const MAX_SUMMARY_WIDTH = 100;
const LABEL_WIDTH = 10;
export const DETAIL_INDENT = 4;
export const MIN_FRAMED_WIDTH = 12;
const DETAIL_HEAD_LINES = 20;
const DETAIL_TAIL_LINES = 10;
const EXPAND_HINT = "lines hidden — click to expand all";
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
	result?: { content?: Array<{ type: string }>; isError?: boolean; details?: unknown; durationMs?: number };
}

export interface AssistantInternals {
	hasToolCalls: boolean;
	outputPad: number;
	hideThinkingBlock: boolean;
	lastMessage?: { content?: Array<{ type: string; text?: string; thinking?: string }> };
	invalidate(): void;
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

	constructor(padding: number) {
		this.padding = padding;
	}

	update(parts: CompactParts, padding: number): void {
		this.parts = parts;
		this.padding = padding;
	}

	invalidate(): void {}

	render(width: number): readonly string[] {
		if (!this.parts) return [];
		const padding = Math.min(this.padding, Math.max(0, Math.floor((width - 1) / 2)));
		const contentWidth = Math.max(1, width - padding * 2);
		const room = contentWidth - visibleWidth(this.parts.prefix) - visibleWidth(this.parts.suffix);
		const summary = this.parts.summary && room > 4 ? truncateToWidth(this.parts.summary, room, "…") : "";
		let line = this.parts.prefix + summary + this.parts.suffix;
		if (visibleWidth(line) > contentWidth) line = truncateToWidth(line, contentWidth, "…");
		const margin = " ".repeat(padding);
		return [fit(margin + line + margin, width)];
	}
}

class EmptyComponent implements Component {
	invalidate(): void {}
	render(): readonly string[] {
		return [];
	}
}

class LinesComponent implements Component {
	private text = "";

	setText(text: string): void {
		this.text = text;
	}

	invalidate(): void {}

	render(width: number): readonly string[] {
		if (!this.text) return [];
		return this.text.split("\n").map((line) => fit(line, width));
	}
}

export interface DetailHitRow {
	y: number;
	kind: "header" | "content" | "expand";
	innerY?: number;
}

export interface DetailLayout {
	lines: string[];
	framed: boolean;
	innerTop: number;
	innerX: number;
	innerWidth: number;
	innerHeight: number;
	totalLines: number;
	truncated: boolean;
	expandRow?: number;
	hitRows: DetailHitRow[];
}

export interface PlanDetailOptions {
	toolName?: string;
	theme?: Theme;
	hasHeader?: boolean;
	showAll?: boolean;
	headLines?: number;
	tailLines?: number;
}

export interface RowState {
	compactCall?: CompactRowComponent;
	compactParts?: CompactParts;
	compactPadding?: number;
	emptyResult?: Component;
	fallbackCall?: LinesComponent;
	fallbackResult?: LinesComponent;
	expandedCall?: Component;
	expandedResult?: Component;
	layout?: DetailLayout;
	showAll?: boolean;
	wrappedState: Record<string, unknown>;
}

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
	_component: Component,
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
	const padX = Math.min(padding, Math.max(0, Math.floor((width - 1) / 2)));
	const contentWidth = Math.max(1, width - padX * 2);
	const clipped = truncateToWidth(raw, contentWidth, "…");
	const margin = " ".repeat(padX);
	return [fit(margin + clipped + margin, width)];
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
		case "web_fetch_many": {
			const list = Array.isArray(args.urls) ? args.urls : Array.isArray(args.requests) ? args.requests : [];
			if (list.length > 0) return `${list.length} url${list.length === 1 ? "" : "s"}`;
			return typeof args.url === "string" ? oneLine(args.url, 100) : "";
		}
		case "subagent_cancel": {
			const batch = typeof args.batchId === "string" ? args.batchId : typeof args.batch === "string" ? args.batch : "";
			if (batch) return oneLine(batch, 100);
			const ids = Array.isArray(args.ids) ? args.ids.length : Array.isArray(args.taskIds) ? args.taskIds.length : 0;
			if (ids > 0) return `${ids} task${ids === 1 ? "" : "s"}`;
			return "all";
		}
		case "open_target": {
			const target =
				typeof args.target === "string"
					? args.target
					: typeof args.path === "string"
						? args.path
						: typeof args.url === "string"
							? args.url
							: "";
			return oneLine(target, 100);
		}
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

function countDiffLines(text: string): { added: number; removed: number } | undefined {
	let added = 0;
	let removed = 0;
	for (const line of text.replace(/\r/g, "").split("\n")) {
		if (line.startsWith("+++") || line.startsWith("---")) continue;
		if (line.startsWith("+")) added++;
		else if (line.startsWith("-")) removed++;
	}
	return added + removed > 0 ? { added, removed } : undefined;
}

function diffCounts(result: ToolResult): { added: number; removed: number } | undefined {
	const details = result.details;
	if (details && typeof details === "object" && !Array.isArray(details)) {
		const record = details as Record<string, unknown>;
		const added = typeof record.additions === "number" ? record.additions : undefined;
		const removed = typeof record.deletions === "number" ? record.deletions : undefined;
		if (added !== undefined || removed !== undefined) {
			return { added: added ?? 0, removed: removed ?? 0 };
		}
		const diff = typeof record.patch === "string" ? record.patch : typeof record.diff === "string" ? record.diff : "";
		if (diff) {
			const counts = countDiffLines(diff);
			if (counts) return counts;
		}
	}
	return countDiffLines(resultText(result));
}

function formatDiffCounts(counts: { added: number; removed: number }): string {
	if (counts.added > 0 && counts.removed > 0) return `+${counts.added} −${counts.removed}`;
	if (counts.added > 0) return `+${counts.added}`;
	if (counts.removed > 0) return `−${counts.removed}`;
	return "";
}

function countOutputLines(text: string, keep?: (line: string) => boolean): number {
	let count = 0;
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (!line) continue;
		if (line.startsWith("[") && line.endsWith("]")) continue;
		if (keep && !keep(line)) continue;
		count++;
	}
	return count;
}

function grepMatchCount(text: string): number | undefined {
	if (!text) return undefined;
	if (/^No matches found/i.test(text)) return 0;
	const matches = countOutputLines(text, (line) => /:\d+:/.test(line));
	if (matches > 0) return matches;
	const count = countOutputLines(text);
	return count > 0 ? count : undefined;
}

function findFileCount(text: string): number | undefined {
	if (!text) return undefined;
	if (/^No files found/i.test(text)) return 0;
	const count = countOutputLines(text);
	return count > 0 ? count : undefined;
}

function shellSummary(result: ToolResult): string {
	const text = resultText(result);
	if (!text) return "no output";
	const parts: string[] = [];
	let exitCode: number | undefined;
	const details = result.details;
	if (details && typeof details === "object" && !Array.isArray(details)) {
		const record = details as Record<string, unknown>;
		const raw = record.exitCode ?? record.exit_code;
		if (typeof raw === "number" && raw !== 0) exitCode = raw;
	}
	if (exitCode === undefined) {
		const exitMatch = text.match(/Command exited with code (\d+)/);
		if (exitMatch) exitCode = Number(exitMatch[1]);
	}
	if (exitCode !== undefined) parts.push(`exit ${exitCode}`);
	const body = text.replace(/\n*Command exited with code \d+\s*$/, "").trim();
	if (body) {
		const lines = body.split("\n").length;
		if (lines > 1) parts.push(`${lines} lines`);
	}
	return parts.join(" · ");
}

/** Terse result summary for a compact tool row, or an empty string when none fits. */
export function resultSummary(toolName: string, result: ToolResult): string {
	switch (toolName) {
		case "edit":
		case "write": {
			const counts = diffCounts(result);
			return counts ? formatDiffCounts(counts) : "";
		}
		case "grep":
		case "search": {
			const count = grepMatchCount(resultText(result));
			if (count === undefined) return "";
			return `${count} ${count === 1 ? "match" : "matches"}`;
		}
		case "find": {
			const count = findFileCount(resultText(result));
			if (count === undefined) return "";
			return `${count} ${count === 1 ? "file" : "files"}`;
		}
		case "bash":
		case "powershell":
			return shellSummary(result);
		case "web_fetch_many": {
			const details = result.details;
			if (details && typeof details === "object" && !Array.isArray(details)) {
				const results = (details as Record<string, unknown>).results;
				if (Array.isArray(results)) return `${results.length} result${results.length === 1 ? "" : "s"}`;
			}
			return "";
		}
		default:
			return "";
	}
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

function buildCompactParts(
	toolName: string,
	rawArgs: unknown,
	theme: Theme,
	context: CallContext | ResultContext,
	micro?: string,
): CompactParts {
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
	const meta: string[] = [];
	if (micro) meta.push(micro);
	if (context.durationMs !== undefined && !context.isPartial) meta.push(formatDuration(context.durationMs));
	const suffix = meta.length > 0 ? theme.fg("dim", ` · ${meta.join(" · ")}`) : "";
	return { prefix, summary: summaryPart, suffix };
}

export function renderCompactCall(toolName: string, rawArgs: unknown, theme: Theme, context: CallContext): Component {
	const state = rowState(context);
	const row = state.compactCall ?? (state.compactCall = new CompactRowComponent(context.outputPad));
	state.compactPadding = context.outputPad;
	const parts = buildCompactParts(toolName, rawArgs, theme, context);
	state.compactParts = parts;
	row.update(parts, context.outputPad);
	return row;
}

export function renderCompactResult(
	toolName: string,
	result: ToolResult,
	options: ToolRenderResultOptions,
	theme: Theme,
	context: ResultContext,
): Component {
	const state = rowState(context);
	const row = state.compactCall;
	if (row && !options.isPartial) {
		const parts = buildCompactParts(toolName, context.args, theme, context, resultSummary(toolName, result));
		state.compactParts = parts;
		state.compactPadding = context.outputPad;
		row.update(parts, context.outputPad);
	}
	return emptyResult(context);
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

export function emptyResult(context: ResultContext): Component {
	const state = rowState(context);
	return state.emptyResult ?? (state.emptyResult = new EmptyComponent());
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

	const text = state.fallbackCall ?? (state.fallbackCall = new LinesComponent());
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

	const text = state.fallbackResult ?? (state.fallbackResult = new LinesComponent());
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

function isImageLine(line: string): boolean {
	return line.includes("\x1b_G") || line.includes("\x1b]1337;File=");
}

interface PlannedRow {
	text: string;
	innerY?: number;
	expand?: boolean;
}

function planRows(
	lines: readonly string[],
	opts: PlanDetailOptions,
): { rows: PlannedRow[]; total: number; hidden: number } {
	const head = Math.max(0, Math.floor(opts.headLines ?? DETAIL_HEAD_LINES));
	const tail = Math.max(0, Math.floor(opts.tailLines ?? DETAIL_TAIL_LINES));
	const total = lines.length;
	if (opts.showAll === true || total <= head + tail) {
		return { rows: lines.map((text, index) => ({ text, innerY: index })), total, hidden: 0 };
	}
	const hidden = total - head - tail;
	const rows: PlannedRow[] = [];
	for (let index = 0; index < head; index++) {
		rows.push({ text: lines[index], innerY: index });
	}
	rows.push({ text: `⋯ ${hidden} ${EXPAND_HINT}`, expand: true });
	for (let index = 0; index < tail; index++) {
		const sourceIndex = head + hidden + index;
		rows.push({ text: lines[sourceIndex], innerY: sourceIndex });
	}
	return { rows, total, hidden };
}

export function planDetail(
	detailLines: readonly string[],
	width: number,
	opts: PlanDetailOptions = {},
): DetailLayout {
	const w = Math.max(0, Math.floor(width));
	const theme = opts.theme;
	const headerRows = opts.hasHeader ? 1 : 0;
	const hasImage = detailLines.some(isImageLine);
	const trimmed = hasImage ? [] : trimBlankEdges(detailLines);
	const framed = w >= MIN_FRAMED_WIDTH && !hasImage && trimmed.length > 0;
	const baseLines = framed ? trimmed : [...detailLines];
	const planned = planRows(baseLines, opts);
	const hitRows: DetailHitRow[] = [];
	if (opts.hasHeader) hitRows.push({ y: 0, kind: "header" });
	const expand = (text: string) => (theme ? theme.fg("dim", text) : text);

	if (framed) {
		const label = detailLabel(opts.toolName ?? "");
		const labelWidth = visibleWidth(label);
		const topPrefix = "  ┌─ ";
		const fill = Math.max(0, w - visibleWidth(topPrefix) - labelWidth - 1);
		const top = theme
			? `${theme.fg("dim", topPrefix)}${theme.fg("toolTitle", label)}${theme.fg("dim", ` ${"─".repeat(fill)}`)}`
			: `${topPrefix}${label} ${"─".repeat(fill)}`;
		const bottomRaw = `  └${"─".repeat(Math.max(0, w - 3))}`;
		const bottom = theme ? theme.fg("dim", bottomRaw) : bottomRaw;
		const guideRaw = "  │ ";
		const guide = theme ? theme.fg("dim", guideRaw) : guideRaw;
		const innerWidth = Math.max(0, w - DETAIL_INDENT);
		const lines: string[] = [fit(top, w)];
		let expandRow: number | undefined;
		for (let index = 0; index < planned.rows.length; index++) {
			const row = planned.rows[index];
			const content = fit(row.expand ? expand(row.text) : row.text, innerWidth);
			lines.push(fit(guide + content, w));
			const y = headerRows + 1 + index;
			if (row.expand) {
				expandRow = y;
				hitRows.push({ y, kind: "expand" });
			} else {
				hitRows.push({ y, kind: "content", innerY: row.innerY });
			}
		}
		lines.push(fit(bottom, w));
		return {
			lines,
			framed: true,
			innerTop: headerRows + 1,
			innerX: DETAIL_INDENT,
			innerWidth,
			innerHeight: planned.rows.length,
			totalLines: planned.total,
			truncated: planned.hidden > 0,
			expandRow,
			hitRows,
		};
	}

	const lines: string[] = [];
	let expandRow: number | undefined;
	for (let index = 0; index < planned.rows.length; index++) {
		const row = planned.rows[index];
		lines.push(fit(row.expand ? expand(row.text) : row.text, w));
		const y = headerRows + index;
		if (row.expand) {
			expandRow = y;
			hitRows.push({ y, kind: "expand" });
		} else {
			hitRows.push({ y, kind: "content", innerY: row.innerY });
		}
	}
	return {
		lines,
		framed: false,
		innerTop: headerRows,
		innerX: 0,
		innerWidth: w,
		innerHeight: planned.rows.length,
		totalLines: planned.total,
		truncated: planned.hidden > 0,
		expandRow,
		hitRows,
	};
}
