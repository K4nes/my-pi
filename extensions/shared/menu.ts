import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type TUI,
	type TuiMouseEvent,
	matchesKey,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";

export interface MenuItem {
	value: string;
	cells: string[];
}

export interface MenuAction {
	value: string;
	label: string;
}

export interface MenuOptions {
	title: string;
	subtitle?: string;
	headers?: string[];
	widths: number[];
	maxFlex?: number;
	maxWidth?: number;
	hint?: string;
	items: MenuItem[];
	actions: MenuAction[];
}

function padVisible(text: string, width: number): string {
	if (width <= 0) return "";
	const current = visibleWidth(text);
	if (current === width) return text;
	if (current > width) return truncateToWidth(text, width, "…");
	return text + " ".repeat(width - current);
}

function formatCells(cells: string[], widths: number[], contentWidth: number, maxFlex = 56): string {
	const gutters = Math.max(0, widths.length - 1) * 2;
	const fixed = widths.reduce((sum, width) => sum + Math.max(0, width), 0);
	const flexWidth = widths.some((width) => width <= 0)
		? Math.min(maxFlex, Math.max(4, contentWidth - fixed - gutters))
		: 0;
	let line = "";
	for (let index = 0; index < widths.length; index++) {
		if (index > 0) line += "  ";
		const width = widths[index] > 0 ? widths[index] : flexWidth;
		line += padVisible(cells[index] ?? "", width);
	}
	return padVisible(truncateToWidth(line, contentWidth, "…"), contentWidth);
}

export class MenuPanel implements Component {
	private selected = 0;
	private cacheWidth: number | undefined;
	private cacheSelected: number | undefined;
	private cacheLines: readonly string[] | undefined;
	private rows: Array<{ y: number; value: string }> = [];
	private readonly values: string[];

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly options: MenuOptions,
		private readonly done: (value: string | undefined) => void,
	) {
		this.values = [
			...options.items.map((item) => item.value),
			...options.actions.map((action) => action.value),
		];
	}

	invalidate(): void {
		this.cacheWidth = undefined;
		this.cacheSelected = undefined;
		this.cacheLines = undefined;
	}

	private select(index: number): void {
		const next = Math.max(0, Math.min(this.values.length - 1, index));
		if (next === this.selected) return;
		this.selected = next;
		this.invalidate();
		this.tui.requestRender();
	}

	private frameTitle(width: number): string {
		const maxTitle = Math.max(1, width - 6);
		const label = ` ${this.theme.fg("accent", this.theme.bold(truncateToWidth(this.options.title, maxTitle, "…")))} `;
		const fill = Math.max(0, width - 3 - visibleWidth(label));
		return (
			this.theme.fg("borderMuted", "╭─") +
			label +
			this.theme.fg("borderMuted", `${"─".repeat(fill)}╮`)
		);
	}

	render(width: number): readonly string[] {
		const panelWidth = Math.min(Math.max(4, width), this.options.maxWidth ?? 96);
		if (
			this.cacheLines &&
			this.cacheWidth === width &&
			this.cacheSelected === this.selected
		) {
			return this.cacheLines;
		}

		const innerWidth = Math.max(1, panelWidth - 2);
		const contentWidth = Math.max(1, innerWidth - 2);
		const side = this.theme.fg("borderMuted", "│");
		const blank = () => side + " ".repeat(innerWidth) + side;
		const row = (text: string, selected = false) => {
			const padded = padVisible(text, innerWidth);
			const body = selected ? this.theme.bg("selectedBg", padded) : padded;
			return side + body + side;
		};
		const rule = () => row(this.theme.fg("borderMuted", "─".repeat(innerWidth)));

		const lines: string[] = [];
		lines.push(this.frameTitle(panelWidth));
		lines.push(blank());
		if (this.options.subtitle) {
			lines.push(row(`  ${this.theme.fg("dim", this.options.subtitle)}`));
			lines.push(blank());
		}
		if (this.options.headers) {
			lines.push(
				row(
					`  ${formatCells(this.options.headers, this.options.widths, contentWidth, this.options.maxFlex)}`,
				),
			);
			lines.push(rule());
		}

		this.rows = [];
		let index = 0;
		for (const item of this.options.items) {
			const selected = index === this.selected;
			const prefix = selected ? `${this.theme.fg("accent", "▸")} ` : "  ";
			this.rows.push({ y: lines.length, value: item.value });
			lines.push(
				row(
					`${prefix}${formatCells(item.cells, this.options.widths, contentWidth, this.options.maxFlex)}`,
					selected,
				),
			);
			index++;
		}
		if (this.options.actions.length > 0) {
			lines.push(rule());
			for (const action of this.options.actions) {
				const selected = index === this.selected;
				const prefix = selected ? `${this.theme.fg("accent", "▸")} ` : "  ";
				this.rows.push({ y: lines.length, value: action.value });
				lines.push(row(`${prefix}${padVisible(action.label, contentWidth)}`, selected));
				index++;
			}
		}
		lines.push(blank());
		lines.push(this.theme.fg("borderMuted", `╰${"─".repeat(innerWidth)}╯`));
		lines.push(truncateToWidth(this.theme.fg("dim", this.options.hint ?? "  ↑↓/click select · enter edit · esc close"), panelWidth, "…"));

		const leftPad = Math.max(0, Math.floor((width - panelWidth) / 2));
		const padded = leftPad > 0 ? lines.map((line) => " ".repeat(leftPad) + line) : lines;

		this.cacheWidth = width;
		this.cacheSelected = this.selected;
		this.cacheLines = padded;
		return padded;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "up") || data === "k") this.select(this.selected - 1);
		else if (matchesKey(data, "down") || data === "j") this.select(this.selected + 1);
		else if (matchesKey(data, "enter")) this.done(this.values[this.selected]);
		else if (matchesKey(data, "escape")) this.done(undefined);
	}

	handleMouse(event: TuiMouseEvent): { handled: boolean } | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		const row = this.rows.find((item) => item.y === event.y);
		if (!row) return undefined;
		this.done(row.value);
		return { handled: true };
	}
}
