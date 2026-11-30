import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { basename } from "node:path";
import type { DevState } from "./state.ts";
import { padBetween } from "./ui.ts";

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
}

let usageCache: { key: string; value: UsageSnapshot } | undefined;

function sessionUsage(ctx: ExtensionContext): UsageSnapshot {
	const key = ctx.sessionManager.getLeafId() ?? "";
	if (usageCache?.key === key) return usageCache.value;
	const branch = ctx.sessionManager.getBranch();
	let cost = 0;
	let input = 0;
	let output = 0;
	let rate: number | undefined;
	for (const entry of branch) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const usage = entry.message.usage;
		cost += usage?.cost?.total ?? 0;
		input += usage?.input ?? 0;
		output += usage?.output ?? 0;
		const generated = usage?.output ?? 0;
		const duration = entry.message.durationMs;
		rate = undefined;
		if (generated > 0 && typeof duration === "number" && duration > 0) {
			rate = generated / (duration / 1000);
		}
	}
	usageCache = { key, value: { cost, input, output, rate } };
	return usageCache.value;
}

export function installFooter(ctx: ExtensionContext, state: DevState): void {
	if (ctx.mode !== "tui") return;

	ctx.ui.setFooter((tui, theme, footerData) => {
		const onBranchChange = footerData.onBranchChange(() => tui.requestRender());
		const refresh = () => tui.requestRender();
		state.refresh = refresh;

		return {
			dispose() {
				onBranchChange();
				if (state.refresh === refresh) state.refresh = undefined;
			},
			invalidate() {},
			render(width: number): string[] {
				const branch = footerData.getGitBranch();
				const cwd = basename(ctx.cwd) || ctx.cwd;
				const model = ctx.model?.id ?? "no model";
				const thinking = ctx.thinkingLevel && ctx.thinkingLevel !== "off" ? ctx.thinkingLevel : "";
				const usage = sessionUsage(ctx);

				let badges = "";
				if (state.permissionMode === "strict" || state.permissionMode === "auto") {
					badges += ` ${theme.fg(state.permissionMode === "strict" ? "warning" : "accent", state.permissionMode)}`;
				}
				const todoDone = state.todos.filter((todo) => todo.status === "done").length;
				if (state.todos.length > 0) {
					const color = todoDone === state.todos.length ? "success" : "muted";
					badges += ` ${theme.fg(color, `☑ ${todoDone}/${state.todos.length}`)}`;
				}

				const rateLabel =
					usage.rate === undefined
						? theme.fg("dim", formatRate(undefined))
						: theme.fg("accent", theme.bold(formatRate(usage.rate)));
				const leftTop = rateLabel + badges;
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
				const rightBottom = contextBadge(theme, ctx);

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
