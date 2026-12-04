import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type TUI,
	type TuiMouseEvent,
	decodePrintableKey,
	matchesKey,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { frameTitle, isPrintable, padVisible } from "./ui.ts";

export interface MenuItem {
	value: string;
	cells: string[];
	group?: string;
}

export interface MenuAction {
	value: string;
	label: string;
}

export interface MenuOptions {
	title: string;
	subtitle?: string;
	bodyLines?: string[];
	headers?: string[];
	widths: number[];
	maxFlex?: number;
	maxWidth?: number;
	hint?: string;
	emptyText?: string;
	items: MenuItem[];
	actions: MenuAction[];
	/** Optional key shortcut handler; return a value string to close the menu with that result. */
	onKey?: (data: string, selectedValue: string | undefined) => string | undefined;
}

export function formatCells(cells: string[], widths: number[], contentWidth: number, maxFlex = 56): string {
	const gutters = Math.max(0, widths.length - 1) * 2;
	const fixed = widths.reduce((sum, width) => sum + Math.max(0, width), 0);
	const flexCount = widths.filter((width) => width <= 0).length;
	const flexWidth =
		flexCount > 0
			? Math.min(maxFlex, Math.max(4, Math.floor((contentWidth - fixed - gutters) / flexCount)))
			: 0;
	let line = "";
	for (let index = 0; index < widths.length; index++) {
		if (index > 0) line += "  ";
		const width = widths[index] > 0 ? widths[index] : flexWidth;
		line += padVisible(cells[index] ?? "", width);
	}
	return padVisible(truncateToWidth(line, contentWidth, "…"), contentWidth);
}

/** Unwraps bracketed paste sequences and decodes CSI-u / modifyOtherKeys text for FilterList. */
export function extractPrintableInput(data: string): string {
	let raw = data;
	if (raw.startsWith("\x1b[200~")) {
		raw = raw.slice(6);
		if (raw.endsWith("\x1b[201~")) raw = raw.slice(0, -6);
	} else {
		const decoded = decodePrintableKey(raw);
		if (decoded !== undefined) return decoded;
		// Remaining escape sequences are keys, not text.
		if (raw.startsWith("\x1b")) return "";
	}
	return Array.from(raw)
		.filter((char) => {
			const code = char.charCodeAt(0);
			return code >= 0x20 && code !== 0x7f;
		})
		.join("");
}

export class MenuPanel implements Component {
	readonly capturesViewportInput = true;
	private selected = 0;
	private cacheWidth: number | undefined;
	private cacheSelected: number | undefined;
	private cacheRows: number | undefined;
	private cacheLines: readonly string[] | undefined;
	private rows: Array<{ y: number; value: string }> = [];
	private panelLeft = 0;
	private panelRight = 0;
	private readonly values: string[];
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly options: MenuOptions;
	private readonly done: (value: string | undefined) => void;

	constructor(
		tui: TUI,
		theme: Theme,
		options: MenuOptions,
		done: (value: string | undefined) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.options = options;
		this.done = done;
		this.values = [
			...options.items.map((item) => item.value),
			...options.actions.map((action) => action.value),
		];
	}

	invalidate(): void {
		this.cacheWidth = undefined;
		this.cacheSelected = undefined;
		this.cacheRows = undefined;
		this.cacheLines = undefined;
	}

	private select(index: number): void {
		if (this.values.length === 0) return;
		const next = Math.max(0, Math.min(this.values.length - 1, index));
		if (next === this.selected) return;
		this.selected = next;
		this.invalidate();
		this.tui.requestRender();
	}

	render(width: number): readonly string[] {
		const panelWidth = Math.min(Math.max(4, width), this.options.maxWidth ?? 96);
		const terminalRows = this.tui.terminal?.rows ?? 28;
		if (
			this.cacheLines &&
			this.cacheWidth === width &&
			this.cacheSelected === this.selected &&
			this.cacheRows === terminalRows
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

		const lines: string[] = [frameTitle(this.theme, this.options.title, panelWidth), blank()];
		if (this.options.subtitle) {
			lines.push(row(`  ${this.theme.fg("dim", this.options.subtitle)}`));
			lines.push(blank());
		}
		if (this.options.bodyLines && this.options.bodyLines.length > 0) {
			for (const line of this.options.bodyLines) {
				lines.push(row(`  ${truncateToWidth(line, Math.max(1, innerWidth - 4), "…")}`));
			}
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
		const itemCount = this.options.items.length;
		const actionOverhead = this.options.actions.length > 0 ? this.options.actions.length + 1 : 0;
		const maxVisibleItems = Math.max(4, Math.min(18, terminalRows - lines.length - actionOverhead - 6));

		if (itemCount === 0 && this.options.emptyText) {
			lines.push(row(`  ${this.theme.fg("dim", this.options.emptyText)}`));
		} else if (itemCount > 0) {
			const focusedItem = Math.min(this.selected, itemCount - 1);
			const start =
				itemCount > maxVisibleItems
					? Math.max(0, Math.min(focusedItem - Math.floor(maxVisibleItems / 2), itemCount - maxVisibleItems))
					: 0;
			const end = Math.min(itemCount, start + maxVisibleItems);
			let lastGroup: string | undefined;
			for (let index = start; index < end; index++) {
				const item = this.options.items[index];
				if (item.group && item.group !== lastGroup) {
					if (lastGroup !== undefined) lines.push(blank());
					lines.push(row(`  ${this.theme.fg("accent", item.group)}`));
					lastGroup = item.group;
				}
				const selected = index === this.selected;
				const prefix = selected ? `${this.theme.fg("accent", "▸")} ` : "  ";
				this.rows.push({ y: lines.length, value: item.value });
				lines.push(
					row(
						`${prefix}${formatCells(item.cells, this.options.widths, contentWidth, this.options.maxFlex)}`,
						selected,
					),
				);
			}
			if (itemCount > maxVisibleItems) {
				lines.push(row(`  ${this.theme.fg("dim", `↕ ${start + 1}–${end} of ${itemCount}`)}`));
			}
		}

		if (this.options.actions.length > 0) {
			lines.push(rule());
			let actionIndex = itemCount;
			for (const action of this.options.actions) {
				const selected = actionIndex === this.selected;
				const prefix = selected ? `${this.theme.fg("accent", "▸")} ` : "  ";
				this.rows.push({ y: lines.length, value: action.value });
				lines.push(row(`${prefix}${padVisible(action.label, contentWidth)}`, selected));
				actionIndex++;
			}
		}

		lines.push(blank());
		lines.push(this.theme.fg("borderMuted", `╰${"─".repeat(innerWidth)}╯`));
		lines.push(
			truncateToWidth(
				this.theme.fg("dim", this.options.hint ?? "  ↑↓/click select · enter edit · esc close"),
				panelWidth,
				"…",
			),
		);

		const leftPad = Math.max(0, Math.floor((width - panelWidth) / 2));
		this.panelLeft = leftPad;
		this.panelRight = leftPad + panelWidth;
		const padded = leftPad > 0 ? lines.map((line) => " ".repeat(leftPad) + line) : lines;

		this.cacheWidth = width;
		this.cacheSelected = this.selected;
		this.cacheRows = terminalRows;
		this.cacheLines = padded;
		return padded;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "up") || isPrintable(data, "k")) {
			this.select(this.selected - 1);
			return;
		}
		if (matchesKey(data, "down") || isPrintable(data, "j")) {
			this.select(this.selected + 1);
			return;
		}
		if (matchesKey(data, "pageUp")) {
			this.select(this.selected - 8);
			return;
		}
		if (matchesKey(data, "pageDown")) {
			this.select(this.selected + 8);
			return;
		}
		if (matchesKey(data, "enter")) {
			this.done(this.values[this.selected]);
			return;
		}
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.done(undefined);
			return;
		}
		const custom = this.options.onKey?.(data, this.values[this.selected]);
		if (custom !== undefined) this.done(custom);
	}

	handleMouse(event: TuiMouseEvent): { handled: boolean } | undefined {
		if (event.type === "wheel" && typeof event.wheelDelta === "number" && event.wheelDelta !== 0) {
			this.select(this.selected + (event.wheelDelta > 0 ? 1 : -1));
			return { handled: true };
		}
		if (event.type !== "click" || event.button !== "left") return undefined;
		if (event.x < this.panelLeft || event.x >= this.panelRight) return undefined;
		const row = this.rows.find((item) => item.y === event.y);
		if (!row) return undefined;
		this.done(row.value);
		return { handled: true };
	}
}

export interface FilterListOptions {
	title: string;
	items: string[];
	pinned?: ReadonlySet<string>;
	maxWidth?: number;
	emptyText?: string;
}

function matchesQuery(choice: string, query: string): boolean {
	const haystack = choice.toLowerCase();
	return query
		.toLowerCase()
		.split(/\s+/)
		.filter(Boolean)
		.every((term) => haystack.includes(term));
}

export class FilterList implements Component {
	readonly capturesViewportInput = true;
	private query = "";
	private selected = 0;
	private visible: string[];
	private cacheWidth: number | undefined;
	private cacheSelected: number | undefined;
	private cacheQuery: string | undefined;
	private cacheRows: number | undefined;
	private cacheLines: readonly string[] | undefined;
	private rows: Array<{ y: number; value: string }> = [];
	private panelLeft = 0;
	private panelRight = 0;
	private readonly pinned: ReadonlySet<string>;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly options: FilterListOptions;
	private readonly done: (value: string | undefined) => void;

	constructor(
		tui: TUI,
		theme: Theme,
		options: FilterListOptions,
		done: (value: string | undefined) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.options = options;
		this.done = done;
		this.visible = options.items;
		this.pinned = options.pinned ?? new Set<string>();
	}

	invalidate(): void {
		this.cacheWidth = undefined;
		this.cacheSelected = undefined;
		this.cacheQuery = undefined;
		this.cacheRows = undefined;
		this.cacheLines = undefined;
	}

	private refresh(selectFirst: boolean): void {
		const previous = this.visible[this.selected];
		const matched = this.query
			? this.options.items.filter((item) => !this.pinned.has(item) && matchesQuery(item, this.query))
			: this.options.items.filter((item) => !this.pinned.has(item));
		// Collapse list when filter has no matches so Enter doesn't accidentally pick a pinned row.
		this.visible =
			matched.length === 0 && this.query !== ""
				? []
				: this.options.items.filter((item) => this.pinned.has(item) || matched.includes(item));
		const kept = selectFirst ? -1 : this.visible.indexOf(previous);
		if (kept >= 0) this.selected = kept;
		else {
			const firstMatch = this.query ? this.visible.findIndex((item) => !this.pinned.has(item)) : -1;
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

	render(width: number): readonly string[] {
		const panelWidth = Math.min(Math.max(4, width), this.options.maxWidth ?? 96);
		const terminalRows = this.tui.terminal?.rows ?? 24;
		if (
			this.cacheLines &&
			this.cacheWidth === width &&
			this.cacheSelected === this.selected &&
			this.cacheQuery === this.query &&
			this.cacheRows === terminalRows
		) {
			return this.cacheLines;
		}

		const innerWidth = Math.max(1, panelWidth - 2);
		const side = this.theme.fg("borderMuted", "│");
		const row = (text: string, selected = false) => {
			const padded = padVisible(text, innerWidth);
			return side + (selected ? this.theme.bg("selectedBg", padded) : padded) + side;
		};
		const rule = () => row(this.theme.fg("borderMuted", "─".repeat(innerWidth)));

		const lines: string[] = [frameTitle(this.theme, this.options.title, panelWidth), row("")];
		const cursor = this.theme.fg("accent", "▏");
		const query = this.query ? this.theme.fg("text", this.query) : "";
		lines.push(row(`  ${this.theme.fg("dim", "Filter:")} ${query}${cursor}`));
		lines.push(rule());

		this.rows = [];
		if (this.visible.length === 0) {
			lines.push(
				row(
					`  ${this.theme.fg("dim", this.options.emptyText ?? "no matches — keep typing, ctrl+u clears, esc cancels")}`,
				),
			);
		}
		const maxRows = Math.max(4, Math.min(14, terminalRows - 10));
		const start = Math.max(0, Math.min(this.selected - Math.floor(maxRows / 2), this.visible.length - maxRows));
		const end = Math.min(this.visible.length, start + maxRows);
		for (let index = start; index < end; index++) {
			const selected = index === this.selected;
			const value = this.visible[index] ?? "";
			const prefix = selected ? `${this.theme.fg("accent", "▸")} ` : "  ";
			this.rows.push({ y: lines.length, value });
			lines.push(row(`${prefix}${this.theme.fg(selected ? "text" : "muted", value)}`, selected));
		}
		if (this.visible.length > maxRows) {
			lines.push(row(`  ${this.theme.fg("dim", `↕ ${this.selected + 1}/${this.visible.length}`)}`));
		}
		lines.push(rule());
		const hint = `${this.visible.length}/${this.options.items.length} choices · ↑↓/click choose · type to filter · ctrl+u clear · enter select · esc cancel`;
		lines.push(row(`  ${this.theme.fg("dim", hint)}`));
		lines.push(this.theme.fg("borderMuted", `╰${"─".repeat(innerWidth)}╯`));

		const leftPad = Math.max(0, Math.floor((width - panelWidth) / 2));
		this.panelLeft = leftPad;
		this.panelRight = leftPad + panelWidth;
		const padded = leftPad > 0 ? lines.map((line) => " ".repeat(leftPad) + line) : lines;

		this.cacheWidth = width;
		this.cacheSelected = this.selected;
		this.cacheQuery = this.query;
		this.cacheRows = terminalRows;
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
		const printable = extractPrintableInput(data);
		if (!printable) return;
		this.query += printable;
		this.refresh(true);
	}

	handleMouse(event: TuiMouseEvent): { handled: boolean } | undefined {
		if (event.type === "wheel" && typeof event.wheelDelta === "number" && event.wheelDelta !== 0) {
			this.move(event.wheelDelta > 0 ? 1 : -1);
			return { handled: true };
		}
		if (event.type !== "click" || event.button !== "left") return undefined;
		if (event.x < this.panelLeft || event.x >= this.panelRight) return undefined;
		const row = this.rows.find((item) => item.y === event.y);
		if (!row) return undefined;
		this.done(row.value);
		return { handled: true };
	}
}
