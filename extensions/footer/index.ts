import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { basename } from "node:path";
import {
	readSessionState,
	STATE_CHANGED_EVENT,
	type PermissionMode,
	type TodoItem,
} from "../shared/session-state.ts";
import { fit } from "../shared/ui.ts";
import { sumUsage, type UsageSnapshot } from "../shared/usage.ts";

export { sumUsage, type UsageSnapshot } from "../shared/usage.ts";

const PRIORITY = {
	context: 100,
	permissions: 90,
	model: 85,
	todos: 80,
	cost: 70,
	speed: 60,
	extension: 50,
	cache: 40,
	branch: 30,
	cwd: 20,
} as const;

const SPARK_LEVELS = "▁▂▃▄▅▆▇█";
export const MAX_SPEED_SAMPLES = 16;

export interface Slot {
	id: string;
	priority: number;
	full: string;
	compact?: string;
	minWidth?: number;
	clip?: boolean;
	maxWidth?: number;
}

export interface FooterContextInfo {
	percent: number | null;
	tokens: number | null;
	contextWindow: number;
}

export interface FooterModel {
	branch: string | null;
	cwd: string;
	model: string;
	thinking?: string;
	usage: UsageSnapshot;
	costDelta: number;
	speedSamples: readonly number[];
	context?: FooterContextInfo;
	todos: readonly TodoItem[];
	permissionMode: PermissionMode;
	extensionStatuses: readonly string[];
}

interface PackedLine {
	parts: string[];
	used: number;
}

interface TurnUsage {
	cost?: { total?: number };
	output?: number;
}

interface TurnTraceEvent {
	message?: { role?: string; usage?: TurnUsage; durationMs?: number };
	toolResults?: readonly { usage?: TurnUsage }[];
}

let refreshFooter: (() => void) | undefined;
let badges: { leafId: string; todos: TodoItem[]; permissionMode: PermissionMode } | undefined;
let trace: TurnTrace = emptyTrace();

function emptyTrace(): TurnTrace {
	return { speeds: [], costDelta: 0 };
}

interface TurnTrace {
	speeds: number[];
	costDelta: number;
}

/** Todo and permission badges come from the branch, so the footer needs no other extension. */
function sessionBadges(ctx: ExtensionContext): { todos: TodoItem[]; permissionMode: PermissionMode } {
	const leafId = ctx.sessionManager.getLeafId() ?? "";
	if (badges?.leafId === leafId) return badges;
	const state = readSessionState(ctx);
	badges = { leafId, todos: state.todos, permissionMode: state.permissionMode };
	return badges;
}

function formatTokens(count: number): string {
	if (count < 1_000) return `${count}`;
	if (count < 10_000) return `${(count / 1_000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

function formatCost(cost: number): string {
	if (cost <= 0) return "$0";
	if (cost < 0.001) return "<$0.001";
	return `$${cost.toFixed(3)}`;
}

export function formatCostDelta(delta: number): string {
	if (!Number.isFinite(delta) || delta <= 0) return "";
	if (delta < 0.001) return "+<$0.001";
	return `+$${delta.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`;
}

function formatRate(rate: number | undefined): string {
	if (rate === undefined || !Number.isFinite(rate)) return "— tok/s";
	if (rate >= 100) return `${Math.round(rate)} tok/s`;
	return `${rate.toFixed(1)} tok/s`;
}

export function sparkline(samples: readonly number[]): string {
	const values = samples.filter((sample) => Number.isFinite(sample));
	if (values.length === 0) return "";
	const min = Math.min(...values);
	const max = Math.max(...values);
	if (max === min) return "▁".repeat(values.length);
	const span = max - min;
	return values
		.map((value) => SPARK_LEVELS[Math.round(((value - min) / span) * (SPARK_LEVELS.length - 1))])
		.join("");
}

function contextSlots(theme: Theme, info: FooterContextInfo | undefined): { full: string; compact: string } {
	if (!info || info.percent === null) {
		return { full: theme.fg("dim", "ctx —"), compact: theme.fg("dim", "▮ —") };
	}
	const percent = Math.max(0, Math.min(100, Math.round(info.percent)));
	const color = percent >= 80 ? "error" : percent >= 60 ? "warning" : "success";
	const filled = Math.round((percent / 100) * 5);
	const bar = theme.fg(color, "█".repeat(filled)) + theme.fg("borderMuted", "░".repeat(5 - filled));
	const tokens = info.tokens === null ? "" : ` · ${formatTokens(info.tokens)}/${formatTokens(info.contextWindow)}`;
	return {
		full: theme.fg("muted", "ctx ") + bar + theme.fg(color, ` ${percent}%`) + theme.fg("dim", tokens),
		compact: theme.fg(color, `▮ ${percent}%`),
	};
}

function cacheSlots(theme: Theme, usage: UsageSnapshot): { full: string; compact: string } | undefined {
	if (usage.cacheHitRate === undefined) return undefined;
	if (usage.cacheRead === 0 && usage.cacheWrite === 0) return undefined;
	const percent = usage.cacheHitRate;
	const color = percent >= 80 ? "success" : percent >= 50 ? "muted" : "warning";
	return {
		full: theme.fg("muted", "cache ") + theme.fg(color, `${percent.toFixed(0)}%`),
		compact: theme.fg(color, `${percent.toFixed(0)}%`),
	};
}

function remainingFor(line: PackedLine, width: number, sepWidth: number): number {
	return width - line.used - (line.parts.length > 0 ? sepWidth : 0);
}

export function packSlots(slots: readonly Slot[], width: number, maxLines = 2, separator = "  "): string[] {
	const lineCount = Math.max(1, maxLines);
	const lines: PackedLine[] = Array.from({ length: lineCount }, () => ({ parts: [], used: 0 }));
	if (width > 0) {
		const sepWidth = visibleWidth(separator);
		const sorted = [...slots].sort((a, b) => b.priority - a.priority);
		for (const slot of sorted) {
			if (slot.minWidth !== undefined && width < slot.minWidth) continue;
			const candidates = [slot.full, slot.compact].filter(
				(text): text is string => typeof text === "string" && visibleWidth(text) > 0,
			);
			let placed = false;
			for (const text of candidates) {
				const textWidth = visibleWidth(text);
				const line = lines.find((candidate) => remainingFor(candidate, width, sepWidth) >= textWidth);
				if (!line) continue;
				line.parts.push(text);
				line.used += (line.parts.length > 1 ? sepWidth : 0) + textWidth;
				placed = true;
				break;
			}
			if (placed || !slot.clip || candidates.length === 0) continue;
			const text = candidates[0];
			const minWidth = slot.minWidth ?? 1;
			let best: PackedLine | undefined;
			let bestRoom = 0;
			for (const line of lines) {
				const room = remainingFor(line, width, sepWidth);
				if (room >= minWidth && room > bestRoom) {
					best = line;
					bestRoom = room;
				}
			}
			if (!best) continue;
			const limit = Math.max(minWidth, Math.min(bestRoom, slot.maxWidth ?? bestRoom));
			const clipped = truncateToWidth(text, limit, "…");
			const clippedWidth = visibleWidth(clipped);
			if (clippedWidth === 0) continue;
			best.parts.push(clipped);
			best.used += (best.parts.length > 1 ? sepWidth : 0) + clippedWidth;
		}
	}
	return lines.map((line) => fit(line.parts.join(separator), width));
}

export function renderFooterLines(theme: Theme, model: FooterModel, width: number): string[] {
	const slots: Slot[] = [];

	const context = contextSlots(theme, model.context);
	slots.push({ id: "context", priority: PRIORITY.context, ...context });

	if (model.permissionMode !== "full") {
		const color = model.permissionMode === "strict" ? "warning" : "accent";
		const text = theme.fg(color, model.permissionMode);
		slots.push({ id: "permissions", priority: PRIORITY.permissions, full: text, compact: text });
	}

	const modelFull =
		theme.fg("muted", model.model) + (model.thinking ? theme.fg("dim", ` · ${model.thinking}`) : "");
	slots.push({
		id: "model",
		priority: PRIORITY.model,
		full: modelFull,
		compact: theme.fg("muted", model.model),
	});

	const todoDone = model.todos.filter((todo) => todo.status === "done").length;
	if (model.todos.length > 0) {
		const color = todoDone === model.todos.length ? "success" : "muted";
		const text = theme.fg(color, `☑ ${todoDone}/${model.todos.length}`);
		slots.push({ id: "todos", priority: PRIORITY.todos, full: text, compact: text });
	}

	const delta = formatCostDelta(model.costDelta);
	const costFull =
		theme.fg("dim", formatCost(model.usage.cost)) + (delta ? ` ${theme.fg("dim", delta)}` : "");
	slots.push({
		id: "cost",
		priority: PRIORITY.cost,
		full: costFull,
		compact: theme.fg("dim", formatCost(model.usage.cost)),
	});

	const rateLabel =
		model.usage.rate === undefined
			? theme.fg("dim", formatRate(undefined))
			: theme.fg("accent", theme.bold(formatRate(model.usage.rate)));
	const spark = sparkline(model.speedSamples);
	slots.push({
		id: "speed",
		priority: PRIORITY.speed,
		full: spark ? `${rateLabel} ${theme.fg("accent", spark)}` : rateLabel,
		compact: rateLabel,
	});

	for (const [index, status] of model.extensionStatuses.entries()) {
		if (!status) continue;
		slots.push({
			id: `extension-${index}`,
			priority: PRIORITY.extension,
			full: status,
			clip: true,
			minWidth: 4,
			maxWidth: 28,
		});
	}

	const cache = cacheSlots(theme, model.usage);
	if (cache) slots.push({ id: "cache", priority: PRIORITY.cache, ...cache });

	if (model.branch) {
		slots.push({
			id: "branch",
			priority: PRIORITY.branch,
			full: theme.fg("muted", `⑂ ${model.branch}`),
			compact: theme.fg("muted", model.branch),
		});
	}

	const cwdLabel = basename(model.cwd) || model.cwd;
	if (cwdLabel) {
		slots.push({
			id: "cwd",
			priority: PRIORITY.cwd,
			full: theme.fg("dim", `▸ ${cwdLabel}`),
			compact: theme.fg("dim", cwdLabel),
		});
	}

	return packSlots(slots, width);
}

let usageCache: { key: string; value: UsageSnapshot } | undefined;

function sessionUsage(ctx: ExtensionContext): UsageSnapshot {
	const key = ctx.sessionManager.getLeafId() ?? "";
	if (usageCache?.key === key) return usageCache.value;
	// Whole-session totals, as Pi's own footer and /session report them: work done on an abandoned branch
	// still cost money.
	usageCache = { key, value: sumUsage(ctx.sessionManager.getEntries()) };
	return usageCache.value;
}

function usageCost(usage: TurnUsage | undefined): number {
	return usage?.cost?.total ?? 0;
}

function sampleTurn(event: TurnTraceEvent): { cost: number; speed?: number } {
	const message = event.message;
	let cost = usageCost(message?.usage);
	for (const result of event.toolResults ?? []) cost += usageCost(result.usage);
	const output = message?.role === "assistant" ? (message.usage?.output ?? 0) : 0;
	const duration = message?.durationMs;
	const speed = output > 0 && typeof duration === "number" && duration > 0 ? output / (duration / 1000) : undefined;
	return { cost, speed };
}

function safeFooterLines(width: number): string[] {
	return [fit("", width), fit("", width)];
}

function installFooter(pi: ExtensionAPI, ctx: ExtensionContext): void {
	ctx.ui.setFooter((tui, theme, footerData) => {
		const onBranchChange = footerData.onBranchChange(() => tui.requestRender());
		const onStateChange = pi.events.on(STATE_CHANGED_EVENT, () => {
			badges = undefined;
			tui.requestRender();
		});
		const refresh = () => tui.requestRender();
		refreshFooter = refresh;

		return {
			dispose() {
				onBranchChange();
				onStateChange();
				if (refreshFooter === refresh) refreshFooter = undefined;
			},
			invalidate() {},
			render(width: number): string[] {
				try {
					const context = ctx.getContextUsage();
					const current = sessionBadges(ctx);
					const statuses: string[] = [];
					for (const status of footerData.getExtensionStatuses().values()) {
						if (status) statuses.push(status);
					}
					return renderFooterLines(
						theme,
						{
							branch: footerData.getGitBranch(),
							cwd: ctx.cwd,
							model: ctx.model?.id ?? "no model",
							thinking: ctx.thinkingLevel && ctx.thinkingLevel !== "off" ? ctx.thinkingLevel : undefined,
							usage: sessionUsage(ctx),
							costDelta: trace.costDelta,
							speedSamples: trace.speeds,
							context: context
								? { percent: context.percent, tokens: context.tokens, contextWindow: context.contextWindow }
								: undefined,
							todos: current.todos,
							permissionMode: current.permissionMode,
							extensionStatuses: statuses,
						},
						width,
					);
				} catch {
					return safeFooterLines(width);
				}
			},
		};
	});

	ctx.ui.setTitle(`π dev · ${basename(ctx.cwd) || ctx.cwd}`);
}

export default function footer(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		badges = undefined;
		usageCache = undefined;
		trace = emptyTrace();
		refreshFooter = undefined;
		if (ctx.mode !== "tui" || !ctx.hasUI) return;
		installFooter(pi, ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		badges = undefined;
		usageCache = undefined;
		trace = emptyTrace();
		if (ctx.mode !== "tui" || !ctx.hasUI) {
			refreshFooter = undefined;
			return;
		}
		refreshFooter?.();
	});

	pi.on("turn_end", async (event) => {
		const sample = sampleTurn(event);
		trace.costDelta = sample.cost > 0 ? sample.cost : 0;
		if (sample.speed !== undefined) {
			trace.speeds.push(sample.speed);
			if (trace.speeds.length > MAX_SPEED_SAMPLES) trace.speeds.shift();
		}
		usageCache = undefined;
		refreshFooter?.();
	});

	pi.on("model_select", async () => refreshFooter?.());
	pi.on("thinking_level_select", async () => refreshFooter?.());

	pi.on("session_shutdown", async () => {
		refreshFooter = undefined;
		badges = undefined;
		usageCache = undefined;
		trace = emptyTrace();
	});
}
