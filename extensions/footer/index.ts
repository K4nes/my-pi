import type { ExtensionAPI, ExtensionContext, SessionEntry, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { basename } from "node:path";
import {
	readSessionState,
	STATE_CHANGED_EVENT,
	type PermissionMode,
	type TodoItem,
} from "../shared/session-state.ts";
import { padBetween } from "../shared/ui.ts";

let refreshFooter: (() => void) | undefined;
let badges: { leafId: string; todos: TodoItem[]; permissionMode: PermissionMode } | undefined;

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

function formatRate(rate: number | undefined): string {
	if (rate === undefined || !Number.isFinite(rate)) return "— tok/s";
	if (rate >= 100) return `${Math.round(rate)} tok/s`;
	return `${rate.toFixed(1)} tok/s`;
}

function contextBadge(theme: Theme, ctx: ExtensionContext): string {
	const usage = ctx.getContextUsage();
	if (!usage || usage.percent === null) return theme.fg("dim", "ctx —");
	const percent = Math.max(0, Math.min(100, Math.round(usage.percent)));
	const color = percent >= 80 ? "error" : percent >= 60 ? "warning" : "success";
	const filled = Math.round((percent / 100) * 5);
	const bar = theme.fg(color, "█".repeat(filled)) + theme.fg("borderMuted", "░".repeat(5 - filled));
	const tokens = usage.tokens === null ? "" : ` · ${formatTokens(usage.tokens)}/${formatTokens(usage.contextWindow)}`;
	return theme.fg("muted", "ctx ") + bar + theme.fg(color, ` ${percent}%`) + theme.fg("dim", tokens);
}

interface UsageSnapshot {
	cost: number;
	input: number;
	output: number;
	rate: number | undefined;
	cacheRead: number;
	cacheWrite: number;
	cacheHitRate: number | undefined;
}

interface UsageFields {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: { total?: number };
}

/** Sum usage from the same sources Pi's own footer counts: messages, tool results, summaries, and appended usage. */
export function sumUsage(entries: readonly SessionEntry[]): UsageSnapshot {
	let cost = 0;
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let cacheHitRate: number | undefined;
	let rate: number | undefined;

	const add = (usage: UsageFields | undefined): void => {
		if (!usage) return;
		cost += usage.cost?.total ?? 0;
		input += usage.input ?? 0;
		output += usage.output ?? 0;
		cacheRead += usage.cacheRead ?? 0;
		cacheWrite += usage.cacheWrite ?? 0;
	};

	for (const entry of entries) {
		if (entry.type === "usage") {
			add(entry.usage);
			continue;
		}
		if (entry.type === "message") {
			const message = entry.message;
			if (message.role === "assistant") {
				add(message.usage);
				// Latest turn with prompt tokens: measures whether this turn's prompt hit cache. Cache-warm
				// entries are not prompt turns, so they must not set this.
				const promptTokens =
					(message.usage?.input ?? 0) + (message.usage?.cacheRead ?? 0) + (message.usage?.cacheWrite ?? 0);
				cacheHitRate = promptTokens > 0 ? ((message.usage?.cacheRead ?? 0) / promptTokens) * 100 : undefined;
				// Keep the last valid speed reading across 0-output / tool-only turns.
				const generated = message.usage?.output ?? 0;
				const duration = message.durationMs;
				if (generated > 0 && typeof duration === "number" && duration > 0) rate = generated / (duration / 1000);
			} else if (message.role === "toolResult" && message.usage) {
				add(message.usage);
			}
			continue;
		}
		if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) add(entry.usage);
	}

	return { cost, input, output, rate, cacheRead, cacheWrite, cacheHitRate };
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

function cacheBadge(theme: Theme, usage: UsageSnapshot): string {
	if (usage.cacheHitRate === undefined) return "";
	if (usage.cacheRead === 0 && usage.cacheWrite === 0) return "";
	const percent = usage.cacheHitRate;
	const color = percent >= 80 ? "success" : percent >= 50 ? "muted" : "warning";
	return theme.fg("muted", "cache ") + theme.fg(color, `${percent.toFixed(0)}%`);
}

function permissionBadge(theme: Theme, mode: PermissionMode): string {
	if (mode === "full") return "";
	const color = mode === "strict" ? "warning" : "accent";
	return ` ${theme.fg(color, mode)}`;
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
				const branch = footerData.getGitBranch();
				const cwd = basename(ctx.cwd) || ctx.cwd;
				const model = ctx.model?.id ?? "no model";
				const thinking = ctx.thinkingLevel && ctx.thinkingLevel !== "off" ? ctx.thinkingLevel : "";
				const usage = sessionUsage(ctx);
				const current = sessionBadges(ctx);

				let leftTopBadges = permissionBadge(theme, current.permissionMode);
				const todoDone = current.todos.filter((todo) => todo.status === "done").length;
				if (current.todos.length > 0) {
					const color = todoDone === current.todos.length ? "success" : "muted";
					leftTopBadges += ` ${theme.fg(color, `☑ ${todoDone}/${current.todos.length}`)}`;
				}

				const rateLabel =
					usage.rate === undefined
						? theme.fg("dim", formatRate(undefined))
						: theme.fg("accent", theme.bold(formatRate(usage.rate)));
				const leftTop = rateLabel + leftTopBadges;
				const modelLabel = theme.fg("muted", model) + (thinking ? theme.fg("dim", ` · ${thinking}`) : "");
				const costLabel = theme.fg("dim", ` · ${formatCost(usage.cost)}`);
				const rightTop = modelLabel + costLabel;

				const leftParts: string[] = [];
				if (branch) leftParts.push(theme.fg("muted", `⑂ ${branch}`));
				leftParts.push(theme.fg("dim", `▸ ${cwd}`));
				for (const status of footerData.getExtensionStatuses().values()) {
					if (status) leftParts.push(status);
				}
				const leftBottom = leftParts.join(theme.fg("borderMuted", "  "));
				const cache = cacheBadge(theme, usage);
				const rightBottom = cache
					? cache + theme.fg("borderMuted", "  ") + contextBadge(theme, ctx)
					: contextBadge(theme, ctx);

				if (width < 48) {
					return [
						truncateToWidth(leftTop, width),
						truncateToWidth(theme.fg("muted", model) + theme.fg("dim", ` · ${formatCost(usage.cost)}`), width),
					];
				}

				const lines = [padBetween(leftTop, rightTop, width), padBetween(leftBottom, rightBottom, width)];
				return lines.map((line) => {
					if (visibleWidth(line) <= width) return line;
					return truncateToWidth(line, width);
				});
			},
		};
	});

	ctx.ui.setTitle(`π dev · ${basename(ctx.cwd) || ctx.cwd}`);
}

export default function footer(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		badges = undefined;
		usageCache = undefined;
		if (ctx.mode !== "tui") return;
		installFooter(pi, ctx);
	});

	pi.on("session_tree", async () => {
		badges = undefined;
		usageCache = undefined;
		refreshFooter?.();
	});

	pi.on("turn_end", async () => {
		usageCache = undefined;
		refreshFooter?.();
	});

	pi.on("model_select", async () => refreshFooter?.());
	pi.on("thinking_level_select", async () => refreshFooter?.());

	pi.on("session_shutdown", async () => {
		refreshFooter = undefined;
		badges = undefined;
		usageCache = undefined;
	});
}
