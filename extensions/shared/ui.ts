import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type TUI,
	type TuiMouseEvent,
	decodePrintableKey,
	matchesKey,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";

/**
 * True for a plain printable key, including the Kitty CSI-u and xterm `modifyOtherKeys`
 * sequences terminals send when Pi enables the disambiguate flag.
 */
export function isPrintable(data: string, char: string): boolean {
	return data === char || decodePrintableKey(data) === char;
}

export function padVisible(text: string, width: number): string {
	if (width <= 0) return "";
	const current = visibleWidth(text);
	if (current === width) return text;
	if (current > width) {
		// truncateToWidth emits SGR 0 (\x1b[0m), which clears row background colors such as
		// selectedBg. Replace it with foreground/style-only resets so selection bars stay intact.
		return truncateToWidth(text, width, "…").replaceAll("\x1b[0m", "\x1b[22;23;24;29;39m");
	}
	return text + " ".repeat(width - current);
}

export function frameTitle(theme: Theme, title: string, width: number): string {
	const maxTitle = Math.max(1, width - 6);
	const label = ` ${theme.fg("accent", theme.bold(truncateToWidth(title, maxTitle, "…")))} `;
	const fill = Math.max(0, width - 3 - visibleWidth(label));
	return (
		theme.fg("borderMuted", "╭─") +
		label +
		theme.fg("borderMuted", `${"─".repeat(fill)}╮`)
	);
}

export function padBetween(left: string, right: string, width: number): string {
	if (width <= 0) return "";
	const rightWidth = visibleWidth(right);
	if (rightWidth >= width) return truncateToWidth(right, width, "…");
	const leftWidth = visibleWidth(left);
	const gap = width - leftWidth - rightWidth;
	if (gap <= 0) {
		const room = Math.max(0, width - rightWidth - 1);
		const clippedLeft = room > 0 ? truncateToWidth(left, room, "…") : "";
		const pad = Math.max(0, width - visibleWidth(clippedLeft) - rightWidth);
		return clippedLeft + " ".repeat(pad) + right;
	}
	return left + " ".repeat(gap) + right;
}

/** A boxed, centered, scrollable read-only panel with keyboard and mouse-wheel support. */
export async function showPanel(ctx: ExtensionContext, title: string, body: string[]): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify(`${title}\n\n${body.join("\n")}`.slice(0, 6_000), "info");
		return;
	}

	await ctx.ui.custom((tui: TUI, theme: Theme, _keybindings, done) => {
		let offset = 0;
		let cachedWidth: number | undefined;
		let cachedOffset: number | undefined;
		let cachedRows: number | undefined;
		let cachedLines: string[] | undefined;

		const viewportHeight = (): number => {
			const rows = tui.terminal?.rows ?? 28;
			return Math.max(6, Math.min(22, rows - 9));
		};

		const scrollBy = (delta: number): void => {
			const maxOffset = Math.max(0, body.length - viewportHeight());
			const next = Math.max(0, Math.min(maxOffset, offset + delta));
			if (next === offset) return;
			offset = next;
			cachedLines = undefined;
			tui.requestRender();
		};

		const component: Component = {
			capturesViewportInput: true,
			render(width: number): string[] {
				const maxVisible = viewportHeight();
				if (cachedLines && cachedWidth === width && cachedOffset === offset && cachedRows === maxVisible) {
					return cachedLines;
				}
				const panelWidth = Math.min(Math.max(4, width), 100);
				const innerWidth = Math.max(1, panelWidth - 2);
				const contentWidth = Math.max(1, innerWidth - 4);
				const side = theme.fg("borderMuted", "│");
				const row = (text: string) => side + padVisible(text, innerWidth) + side;
				const blank = () => side + " ".repeat(innerWidth) + side;
				const rule = () => row(theme.fg("borderMuted", "─".repeat(innerWidth)));

				const maxOffset = Math.max(0, body.length - maxVisible);
				offset = Math.min(offset, maxOffset);
				const visible = body.slice(offset, offset + maxVisible);

				const lines: string[] = [frameTitle(theme, title, panelWidth), blank()];
				for (const line of visible) {
					lines.push(row(`  ${truncateToWidth(line, contentWidth, "…")}`));
				}
				if (body.length > maxVisible) {
					const first = offset + 1;
					const last = Math.min(body.length, offset + maxVisible);
					lines.push(blank());
					lines.push(row(`  ${theme.fg("dim", `↕ ${first}–${last} of ${body.length}`)}`));
				}
				lines.push(rule());
				lines.push(row(`  ${theme.fg("dim", "↑↓/wheel scroll · pgup/pgdn page · enter/esc/q close")}`));
				lines.push(theme.fg("borderMuted", `╰${"─".repeat(innerWidth)}╯`));

				const leftPad = Math.max(0, Math.floor((width - panelWidth) / 2));
				const padded = leftPad > 0 ? lines.map((line) => " ".repeat(leftPad) + line) : lines;

				cachedWidth = width;
				cachedOffset = offset;
				cachedRows = maxVisible;
				cachedLines = padded;
				return padded;
			},
			invalidate() {
				cachedLines = undefined;
				cachedWidth = undefined;
				cachedOffset = undefined;
				cachedRows = undefined;
			},
			handleInput(data: string) {
				if (
					matchesKey(data, "escape") ||
					matchesKey(data, "enter") ||
					matchesKey(data, "ctrl+c") ||
					isPrintable(data, "q")
				) {
					done(undefined);
					return;
				}
				const page = viewportHeight();
				if (matchesKey(data, "up") || isPrintable(data, "k")) scrollBy(-1);
				else if (matchesKey(data, "down") || isPrintable(data, "j")) scrollBy(1);
				else if (matchesKey(data, "pageUp") || isPrintable(data, "b")) scrollBy(-page);
				else if (matchesKey(data, "pageDown") || isPrintable(data, " ")) scrollBy(page);
			},
			handleMouse(event: TuiMouseEvent) {
				if (event.type === "wheel" && typeof event.wheelDelta === "number" && event.wheelDelta !== 0) {
					scrollBy(event.wheelDelta > 0 ? 3 : -3);
					return { handled: true };
				}
				return undefined;
			},
		};
		return component;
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
