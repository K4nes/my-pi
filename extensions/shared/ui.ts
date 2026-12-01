import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const MAX_VISIBLE_LINES = 22;

export function padBetween(left: string, right: string, width: number): string {
	const gap = width - visibleWidth(left) - visibleWidth(right);
	if (gap <= 0) return truncateToWidth(left, Math.max(0, width - visibleWidth(right))) + right;
	return left + " ".repeat(gap) + right;
}

/** A scrollable, themed read-only panel with a title. */
export async function showPanel(ctx: ExtensionContext, title: string, body: string[]): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify(`${title}\n\n${body.join("\n")}`.slice(0, 6_000), "info");
		return;
	}

	await ctx.ui.custom((_tui, theme, _keybindings, done) => {
		let offset = 0;
		let cachedWidth: number | undefined;
		let cachedOffset: number | undefined;
		let cachedLines: string[] | undefined;

		const render = (width: number): string[] => {
			if (cachedLines && cachedWidth === width && cachedOffset === offset) return cachedLines;
			const innerWidth = Math.max(1, width - 2);
			const maxOffset = Math.max(0, body.length - MAX_VISIBLE_LINES);
			offset = Math.min(offset, maxOffset);
			const visible = body.slice(offset, offset + MAX_VISIBLE_LINES);
			const rule = theme.fg("borderMuted", "─".repeat(innerWidth));
			const lines: string[] = [
				theme.fg("accent", theme.bold(title)),
				rule,
				...visible.map((line) => truncateToWidth(line, innerWidth)),
			];
			if (body.length > MAX_VISIBLE_LINES) {
				const first = offset + 1;
				const last = Math.min(body.length, offset + MAX_VISIBLE_LINES);
				lines.push(
					theme.fg("dim", `↕ ${first}-${last} of ${body.length}`),
				);
			}
			lines.push(rule);
			lines.push(theme.fg("dim", "↑↓ scroll · enter/esc close"));
			cachedWidth = width;
			cachedOffset = offset;
			cachedLines = lines;
			return lines;
		};

		return {
			render,
			invalidate() {
				cachedLines = undefined;
				cachedWidth = undefined;
			},
			handleInput(data: string) {
				if (matchesKey(data, "escape") || matchesKey(data, "enter") || data === "q") {
					done(undefined);
					return;
				}
				if (matchesKey(data, "up") || data === "k") offset = Math.max(0, offset - 1);
				else if (matchesKey(data, "down") || data === "j") offset = Math.min(Math.max(0, body.length - MAX_VISIBLE_LINES), offset + 1);
				else if (matchesKey(data, "pageup") || data === "b") offset = Math.max(0, offset - MAX_VISIBLE_LINES);
				else if (matchesKey(data, "pagedown") || data === " ") {
					offset = Math.min(Math.max(0, body.length - MAX_VISIBLE_LINES), offset + MAX_VISIBLE_LINES);
				}
				cachedLines = undefined;
			},
		};
	});
}

export function formatDuration(ms: number): string {
	if (ms < 1_000) return "<1s";
	const seconds = Math.floor(ms / 1_000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h ${minutes % 60}m`;
}
