import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type TUI,
	type TuiMouseEvent,
	matchesKey,
	stripTerminalSequences,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { extractPrintableInput } from "../shared/menu.ts";
import { fit, frameTitle, isPrintable } from "../shared/ui.ts";

const NUMBER_KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];
const PANEL_MAX_WIDTH = 100;
export const OTHER_LABEL = "Other…";

export interface OptionView {
	label: string;
	description: string;
	isOther: boolean;
}

export interface QuestionSpec {
	id?: string;
	question: string;
	options: string[];
	allowOther?: boolean;
}

export interface PanelQuestion {
	id?: string;
	question: string;
	options: OptionView[];
	allowOther: boolean;
}

export interface PanelAnswer {
	id?: string;
	question: string;
	answer: string;
}

export interface PanelResult {
	answers: PanelAnswer[];
}

export interface LayoutInput {
	width: number;
	terminalRows: number;
	headerLines: number;
	optionCount: number;
	hasOtherInput: boolean;
	stepLabel?: string;
}

export interface PanelLayout {
	width: number;
	terminalRows: number;
	panelWidth: number;
	innerWidth: number;
	contentWidth: number;
	leftPad: number;
	rightPad: number;
	title: string;
	stepLabel?: string;
	headerCap: number;
	headerLines: number;
	visibleHeaderLines: number;
	headerIndicator: boolean;
	headerTruncated: boolean;
	maxBodyRows: number;
	maxOptionRows: number;
	otherInputRows: number;
	totalRows: number;
}

/** An option's first line is the choice; the remaining lines describe it. */
export function optionView(raw: string, isOther = false): OptionView {
	const lines = stripTerminalSequences(raw).split(/\r?\n/);
	const label = (lines.shift() ?? "").trim();
	const description = lines
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
		.join(" ");
	return { label, description, isOther };
}

export function buildQuestion(spec: QuestionSpec): PanelQuestion {
	const options = spec.options
		.filter((raw) => optionView(raw).label.length > 0)
		.map((raw) => optionView(raw, false));
	if (spec.allowOther !== false && options.length > 0) {
		options.push({ label: OTHER_LABEL, description: "", isOther: true });
	}
	return {
		...(spec.id !== undefined ? { id: spec.id } : {}),
		question: spec.question,
		options,
		allowOther: spec.allowOther !== false,
	};
}

function wrapPlain(text: string, width: number): string[] {
	const wrapped = wrapTextWithAnsi(stripTerminalSequences(text), Math.max(1, width));
	return wrapped.map((line) => line.replace(/\s+$/, ""));
}

function tailToWidth(text: string, width: number): string {
	if (width <= 0) return "";
	if (visibleWidth(text) <= width) return text;
	const chars = Array.from(text);
	let out = "";
	for (let index = chars.length - 1; index >= 0; index--) {
		const next = chars[index] + out;
		if (visibleWidth(`…${next}`) > width) break;
		out = next;
	}
	return `…${out}`;
}

export function computeLayout(input: LayoutInput): PanelLayout {
	const width = Math.max(0, Math.floor(input.width));
	const terminalRows = Math.max(1, Math.floor(input.terminalRows));
	const panelWidth = width <= 0 ? 0 : Math.max(1, Math.min(width, PANEL_MAX_WIDTH));
	const innerWidth = Math.max(1, panelWidth - 2);
	const contentWidth = Math.max(1, innerWidth - 2);
	const leftPad = Math.max(0, Math.floor((width - panelWidth) / 2));
	const rightPad = Math.max(0, width - panelWidth - leftPad);
	const stepLabel = input.stepLabel?.trim() || undefined;
	const title = stepLabel ?? "Question";
	const headerCap = Math.max(1, Math.floor(terminalRows / 3));
	const requestedHeader = Math.max(0, Math.floor(input.headerLines));
	const headerTruncated = requestedHeader > headerCap;
	let visibleHeaderLines = headerTruncated ? Math.max(0, headerCap - 1) : Math.min(requestedHeader, headerCap);
	let headerIndicator = headerTruncated;
	let totalHeaderRows = visibleHeaderLines + (headerIndicator ? 1 : 0);
	const chromeRows = 5;
	let maxBodyRows = terminalRows - chromeRows - totalHeaderRows;
	if (maxBodyRows < 1) {
		headerIndicator = false;
		totalHeaderRows = visibleHeaderLines;
		maxBodyRows = terminalRows - chromeRows - totalHeaderRows;
		if (maxBodyRows < 1) {
			const trim = 1 - maxBodyRows;
			visibleHeaderLines = Math.max(0, visibleHeaderLines - trim);
			totalHeaderRows = visibleHeaderLines;
			maxBodyRows = terminalRows - chromeRows - totalHeaderRows;
		}
	}
	maxBodyRows = Math.max(0, maxBodyRows);
	const optionCount = Math.max(0, Math.floor(input.optionCount));
	const otherInputRows = input.hasOtherInput && maxBodyRows > 1 ? 1 : 0;
	const maxOptionRows = Math.max(0, maxBodyRows - otherInputRows);
	return {
		width,
		terminalRows,
		panelWidth,
		innerWidth,
		contentWidth,
		leftPad,
		rightPad,
		title,
		...(stepLabel ? { stepLabel } : {}),
		headerCap,
		headerLines: totalHeaderRows,
		visibleHeaderLines,
		headerIndicator,
		headerTruncated,
		maxBodyRows,
		maxOptionRows,
		otherInputRows,
		totalRows: chromeRows + totalHeaderRows + maxBodyRows,
	};
}

export class QuestionPanel implements Component {
	readonly capturesViewportInput = true;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly questions: PanelQuestion[];
	private readonly done: (result: PanelResult | undefined) => void;
	private readonly legacyDone: ((value: OptionView | undefined) => void) | undefined;
	private step = 0;
	private readonly selections: number[];
	private readonly others: string[];
	private readonly cursors: number[];
	private readonly answers: Array<string | undefined>;
	private editingOther = false;
	private questionScroll = 0;
	private maxHeaderScroll = 0;
	private headerPage = 1;
	private settled = false;
	private version = 0;
	private cacheWidth: number | undefined;
	private cacheRows: number | undefined;
	private cacheVersion = -1;
	private cacheLines: readonly string[] | undefined;
	private rows: Array<{ y: number; index: number }> = [];
	private panelLeft = 0;
	private panelRight = 0;

	constructor(
		tui: TUI,
		theme: Theme,
		questions: PanelQuestion[] | string,
		done: ((result: PanelResult | undefined) => void) | OptionView[],
		legacyDone?: (value: OptionView | undefined) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		if (typeof questions === "string") {
			const options = Array.isArray(done) ? done : [];
			this.questions = [{ question: questions, options, allowOther: options.some((option) => option.isOther) }];
			this.done = () => {};
			this.legacyDone = typeof legacyDone === "function" ? legacyDone : undefined;
		} else {
			this.questions = questions.length > 0 ? questions : [{ question: "", options: [], allowOther: false }];
			this.done = typeof done === "function" ? done : () => {};
			this.legacyDone = undefined;
		}
		this.selections = this.questions.map(() => 0);
		this.others = this.questions.map(() => "");
		this.cursors = this.questions.map(() => 0);
		this.answers = this.questions.map(() => undefined);
	}

	invalidate(): void {
		this.version++;
		this.cacheLines = undefined;
	}

	private touch(): void {
		this.version++;
		this.cacheLines = undefined;
		this.tui.requestRender();
	}

	private current(): PanelQuestion {
		return this.questions[Math.min(this.step, this.questions.length - 1)]!;
	}

	private selectedIndex(): number {
		const count = this.current().options.length;
		if (count === 0) return -1;
		return Math.max(0, Math.min(count - 1, this.selections[this.step] ?? 0));
	}

	private isFreeText(): boolean {
		return this.current().options.length === 0;
	}

	private isEditingText(): boolean {
		return this.isFreeText() || this.editingOther;
	}

	private select(index: number): void {
		const count = this.current().options.length;
		if (count === 0) return;
		const next = Math.max(0, Math.min(count - 1, index));
		if (next === this.selections[this.step] && !this.editingOther) return;
		this.selections[this.step] = next;
		this.editingOther = false;
		this.touch();
	}

	private setCurrentText(chars: string[], cursor: number): void {
		this.others[this.step] = chars.join("");
		this.cursors[this.step] = Math.max(0, Math.min(chars.length, cursor));
		this.touch();
	}

	private insertText(text: string): void {
		const chars = Array.from(this.others[this.step] ?? "");
		const cursor = Math.max(0, Math.min(chars.length, this.cursors[this.step] ?? chars.length));
		const insert = Array.from(text);
		chars.splice(cursor, 0, ...insert);
		this.setCurrentText(chars, cursor + insert.length);
	}

	private deleteBack(): void {
		const chars = Array.from(this.others[this.step] ?? "");
		const cursor = Math.max(0, Math.min(chars.length, this.cursors[this.step] ?? chars.length));
		if (cursor <= 0) return;
		chars.splice(cursor - 1, 1);
		this.setCurrentText(chars, cursor - 1);
	}

	private deleteForward(): void {
		const chars = Array.from(this.others[this.step] ?? "");
		const cursor = Math.max(0, Math.min(chars.length, this.cursors[this.step] ?? chars.length));
		if (cursor >= chars.length) return;
		chars.splice(cursor, 1);
		this.setCurrentText(chars, cursor);
	}

	private moveCursor(delta: number): void {
		const length = Array.from(this.others[this.step] ?? "").length;
		const current = Math.max(0, Math.min(length, this.cursors[this.step] ?? length));
		const next = Math.max(0, Math.min(length, current + delta));
		if (next === current) return;
		this.cursors[this.step] = next;
		this.touch();
	}

	private setCursor(position: "home" | "end"): void {
		const length = Array.from(this.others[this.step] ?? "").length;
		const next = position === "home" ? 0 : length;
		if (next === (this.cursors[this.step] ?? 0)) return;
		this.cursors[this.step] = next;
		this.touch();
	}

	private submitText(): void {
		const text = (this.others[this.step] ?? "").trim();
		if (!text) return;
		this.answers[this.step] = text;
		this.editingOther = false;
		this.advance();
	}

	private confirmCurrent(): void {
		const question = this.current();
		if (question.options.length === 0) {
			this.submitText();
			return;
		}
		const option = question.options[this.selectedIndex()];
		if (!option) return;
		if (option.isOther) {
			if (!this.editingOther) {
				this.editingOther = true;
				this.cursors[this.step] = Array.from(this.others[this.step] ?? "").length;
				this.touch();
				return;
			}
			this.submitText();
			return;
		}
		this.answers[this.step] = option.label;
		this.advance();
	}

	private advance(): void {
		if (this.step < this.questions.length - 1) {
			this.step++;
			this.editingOther = false;
			this.questionScroll = 0;
			this.touch();
			return;
		}
		this.finish();
	}

	private back(): void {
		if (this.step <= 0) return;
		this.step--;
		this.editingOther = false;
		this.questionScroll = 0;
		this.touch();
	}

	private finish(): void {
		if (this.settled) return;
		this.settled = true;
		if (this.legacyDone) {
			const option = this.current().options[this.selectedIndex()];
			const answer = this.answers[this.step] ?? "";
			this.legacyDone(option?.isOther ? { label: answer, description: "", isOther: true } : option);
			return;
		}
		this.done({
			answers: this.questions.map((question, index) => ({
				...(question.id !== undefined ? { id: question.id } : {}),
				question: question.question,
				answer: this.answers[index] ?? "",
			})),
		});
	}

	private dismiss(): void {
		if (this.settled) return;
		this.settled = true;
		if (this.legacyDone) {
			this.legacyDone(undefined);
			return;
		}
		this.done(undefined);
	}

	private scrollHeader(delta: number): void {
		if (this.maxHeaderScroll <= 0) return;
		const next = Math.max(0, Math.min(this.maxHeaderScroll, this.questionScroll + delta));
		if (next === this.questionScroll) return;
		this.questionScroll = next;
		this.touch();
	}

	private handleTextInput(data: string): void {
		const freeText = this.isFreeText();
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			if (!freeText && this.editingOther) {
				this.editingOther = false;
				this.touch();
				return;
			}
			this.dismiss();
			return;
		}
		if (matchesKey(data, "enter")) {
			this.submitText();
			return;
		}
		if (matchesKey(data, "backspace")) {
			this.deleteBack();
			return;
		}
		if (matchesKey(data, "delete") || matchesKey(data, "ctrl+d")) {
			this.deleteForward();
			return;
		}
		if (matchesKey(data, "left")) {
			this.moveCursor(-1);
			return;
		}
		if (matchesKey(data, "right")) {
			this.moveCursor(1);
			return;
		}
		if (matchesKey(data, "home") || matchesKey(data, "ctrl+a")) {
			this.setCursor("home");
			return;
		}
		if (matchesKey(data, "end") || matchesKey(data, "ctrl+e")) {
			this.setCursor("end");
			return;
		}
		if (matchesKey(data, "ctrl+u")) {
			this.setCurrentText([], 0);
			return;
		}
		if (matchesKey(data, "shift+tab") && freeText && this.step > 0) {
			this.back();
			return;
		}
		const printable = extractPrintableInput(data);
		if (printable) this.insertText(printable);
	}

	handleInput(data: string): void {
		if (this.settled) return;
		if (this.isEditingText()) {
			this.handleTextInput(data);
			return;
		}
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.dismiss();
			return;
		}
		if (matchesKey(data, "enter")) {
			this.confirmCurrent();
			return;
		}
		if (matchesKey(data, "pageUp")) {
			this.scrollHeader(-this.headerPage);
			return;
		}
		if (matchesKey(data, "pageDown")) {
			this.scrollHeader(this.headerPage);
			return;
		}
		if (matchesKey(data, "backspace") || matchesKey(data, "left")) {
			if (this.step > 0) this.back();
			return;
		}
		if (matchesKey(data, "shift+tab")) {
			if (this.step > 0) this.back();
			return;
		}
		if (matchesKey(data, "up")) {
			this.select(this.selectedIndex() - 1);
			return;
		}
		if (matchesKey(data, "down")) {
			this.select(this.selectedIndex() + 1);
			return;
		}
		const digitIndex = NUMBER_KEYS.findIndex((digit) => isPrintable(data, digit));
		if (digitIndex >= 0) {
			if (digitIndex < this.current().options.length) this.select(digitIndex);
			return;
		}
		const selectedOption = this.current().options[this.selectedIndex()];
		if (selectedOption?.isOther) {
			const printable = extractPrintableInput(data);
			if (printable) {
				if (!this.editingOther) {
					this.editingOther = true;
					this.cursors[this.step] = Array.from(this.others[this.step] ?? "").length;
				}
				this.insertText(printable);
			}
			return;
		}
		if (isPrintable(data, "k")) {
			this.select(this.selectedIndex() - 1);
			return;
		}
		if (isPrintable(data, "j")) {
			this.select(this.selectedIndex() + 1);
			return;
		}
		if (matchesKey(data, "tab") || matchesKey(data, "right")) {
			if (this.step < this.questions.length - 1 && this.answers[this.step] !== undefined) this.advance();
		}
	}

	render(width: number): readonly string[] {
		const terminalRows = Math.max(1, this.tui.terminal?.rows ?? 28);
		if (
			this.cacheLines &&
			this.cacheWidth === width &&
			this.cacheRows === terminalRows &&
			this.cacheVersion === this.version
		) {
			return this.cacheLines;
		}
		if (width <= 0) {
			this.cacheWidth = width;
			this.cacheRows = terminalRows;
			this.cacheVersion = this.version;
			this.cacheLines = [];
			return [];
		}

		const { theme } = this;
		const question = this.current();
		const selected = this.selectedIndex();
		const freeText = question.options.length === 0;
		const editing = freeText || this.editingOther;
		const otherText = this.others[this.step] ?? "";
		const stepLabel = this.questions.length > 1 ? `Question ${this.step + 1}/${this.questions.length}` : undefined;
		const base = computeLayout({
			width,
			terminalRows,
			headerLines: 1,
			optionCount: question.options.length,
			hasOtherInput: editing,
		});
		const questionLines = wrapPlain(question.question, Math.max(1, base.contentWidth - 2));
		const layout = computeLayout({
			width,
			terminalRows,
			headerLines: Math.max(1, questionLines.length),
			optionCount: question.options.length,
			hasOtherInput: editing,
			...(stepLabel ? { stepLabel } : {}),
		});
		const { panelWidth, innerWidth, contentWidth } = layout;

		const side = theme.fg("borderMuted", "│");
		const row = (text: string, isSelected = false) => {
			const padded = fit(text, innerWidth);
			const body = isSelected ? theme.bg("selectedBg", padded) : padded;
			return fit(side + body + side, panelWidth);
		};
		const blank = () => row("");
		const rule = () => row(theme.fg("borderMuted", "─".repeat(innerWidth)));
		const hang = "      ";

		const lines: string[] = [frameTitle(theme, layout.title, panelWidth)];
		this.maxHeaderScroll = Math.max(0, questionLines.length - layout.visibleHeaderLines);
		this.headerPage = Math.max(1, layout.visibleHeaderLines);
		const headerStart = Math.max(0, Math.min(this.questionScroll, this.maxHeaderScroll));
		this.questionScroll = headerStart;
		const visibleQuestion = questionLines.slice(headerStart, headerStart + layout.visibleHeaderLines);
		for (const line of visibleQuestion) {
			lines.push(row(`  ${theme.fg("accent", theme.bold(line))}`));
		}
		if (layout.headerIndicator) {
			const first = headerStart + 1;
			const last = Math.min(questionLines.length, headerStart + Math.max(1, layout.visibleHeaderLines));
			const indicator =
				layout.visibleHeaderLines > 0
					? `↕ lines ${first}-${last} of ${questionLines.length} · pgup/pgdn`
					: `↕ ${questionLines.length} lines · pgup/pgdn`;
			lines.push(row(`  ${theme.fg("dim", indicator)}`));
		}
		lines.push(rule());

		this.rows = [];
		if (freeText) {
			const chars = Array.from(otherText);
			const cursor = Math.max(0, Math.min(chars.length, this.cursors[this.step] ?? chars.length));
			const raw = chars.slice(0, cursor).join("") + "▏" + chars.slice(cursor).join("");
			const shown = tailToWidth(raw, Math.max(1, contentWidth - 12));
			if (layout.maxBodyRows > 0) {
				lines.push(row(`  ${theme.fg("accent", "Answer:")} ${theme.fg("text", shown)}`, true));
			}
		} else {
			const blocks: Array<{ index: number; lines: string[] }> = question.options.map((option, index) => {
				const isSelected = index === selected;
				const marker = isSelected ? theme.fg("accent", "▸") : " ";
				const num = theme.fg("dim", `${index + 1}.`);
				const optionLines: string[] = [];
				const labelLines = wrapPlain(option.label || OTHER_LABEL, Math.max(1, contentWidth - hang.length));
				labelLines.forEach((line, lineIndex) => {
					const prefix = lineIndex === 0 ? `  ${marker} ${num} ` : hang;
					const text = isSelected ? theme.fg("accent", line) : theme.fg("text", line);
					optionLines.push(row(prefix + text, isSelected));
				});
				if (option.description) {
					for (const line of wrapPlain(option.description, Math.max(1, contentWidth - hang.length))) {
						optionLines.push(row(hang + theme.fg("muted", line), isSelected));
					}
				}
				if (option.isOther && (editing || otherText.length > 0)) {
					const chars = Array.from(otherText);
					const cursor = Math.max(0, Math.min(chars.length, this.cursors[this.step] ?? chars.length));
					const raw = chars.slice(0, cursor).join("") + (editing ? "▏" : "") + chars.slice(cursor).join("");
					const shown = tailToWidth(raw, Math.max(1, contentWidth - hang.length - 3));
					optionLines.push(row(hang + theme.fg(isSelected ? "accent" : "muted", `✎ ${shown}`), isSelected));
				}
				return { index, lines: optionLines };
			});

			const bodyRows: Array<{ line: string; index?: number }> = [];
			let selectedRowStart = 0;
			let selectedRowEnd = 0;
			blocks.forEach((block, blockIndex) => {
				if (blockIndex > 0) bodyRows.push({ line: blank() });
				if (block.index === selected) selectedRowStart = bodyRows.length;
				for (const line of block.lines) bodyRows.push({ line, index: block.index });
				if (block.index === selected) selectedRowEnd = bodyRows.length;
			});

			const overflow = bodyRows.length > layout.maxBodyRows;
			const showBodyIndicator = overflow && layout.maxBodyRows >= 4 && !editing;
			const capacity = Math.max(1, layout.maxBodyRows - (showBodyIndicator ? 1 : 0));
			let startRow = 0;
			if (bodyRows.length > capacity) {
				const maxStart = Math.max(0, bodyRows.length - capacity);
				if (selectedRowEnd > capacity) {
					if (selectedRowEnd - selectedRowStart > capacity) {
						startRow = Math.min(maxStart, Math.max(0, selectedRowEnd - capacity));
					} else {
						startRow = Math.min(maxStart, Math.max(0, selectedRowStart - 1));
						if (selectedRowEnd > startRow + capacity) {
							startRow = Math.min(maxStart, Math.max(0, selectedRowEnd - capacity));
						}
					}
				}
			}
			const visible = bodyRows.slice(startRow, startRow + capacity);
			for (const entry of visible) {
				if (entry.index !== undefined) this.rows.push({ y: lines.length, index: entry.index });
				lines.push(entry.line);
			}
			if (showBodyIndicator) {
				lines.push(row(`  ${theme.fg("dim", `↕ option ${selected + 1}/${question.options.length}`)}`));
			}
		}

		lines.push(rule());
		const hint = editing
			? "type answer · Enter submit · Esc leave · ←→ move · Backspace delete"
			: this.questions.length > 1
				? "1-9 select · Enter confirm · Esc cancel · Backspace back"
				: "1-9 select · Enter confirm · Esc cancel";
		lines.push(row(`  ${theme.fg("dim", hint)}`));
		lines.push(fit(theme.fg("borderMuted", `╰${"─".repeat(innerWidth)}╯`), panelWidth));
		if (lines.length > layout.terminalRows) lines.length = layout.terminalRows;

		const leftPad = " ".repeat(layout.leftPad);
		const output = lines.map((line) => fit(leftPad + fit(line, panelWidth), width));
		this.panelLeft = layout.leftPad;
		this.panelRight = layout.leftPad + panelWidth;
		this.cacheWidth = width;
		this.cacheRows = terminalRows;
		this.cacheVersion = this.version;
		this.cacheLines = output;
		return output;
	}

	handleMouse(event: TuiMouseEvent): { handled: boolean } | undefined {
		if (event.type === "wheel" && typeof event.wheelDelta === "number" && event.wheelDelta !== 0) {
			this.select(this.selectedIndex() + (event.wheelDelta > 0 ? 1 : -1));
			return { handled: true };
		}
		if (event.type !== "click" || event.button !== "left") return undefined;
		if (event.x < this.panelLeft || event.x >= this.panelRight) return undefined;
		const row = this.rows.find((item) => item.y === event.y);
		if (!row) return undefined;
		if (row.index === this.selectedIndex()) this.confirmCurrent();
		else this.select(row.index);
		return { handled: true };
	}
}
