import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	matchesKey,
	stripTerminalSequences,
	type Component,
	type TUI,
	type TuiMouseEvent,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { frameTitle, isPrintable, padVisible } from "../shared/ui.ts";

const NUMBER_KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];

const AskParams = Type.Object({
	question: Type.String({ description: "A single, concrete question for the user" }),
	options: Type.Optional(
		Type.Array(Type.String(), {
			description: "Two to six short choices; omit for a free-text answer",
			maxItems: 6,
		}),
	),
	allow_other: Type.Optional(
		Type.Boolean({ description: "Append an Other… free-text choice when options are provided", default: true }),
	),
});

const PANEL_MAX_WIDTH = 100;
const OTHER = "Other…";

interface OptionView {
	label: string;
	description: string;
	isOther: boolean;
}

/** An option's first line is the choice; the remaining lines describe it. */
function optionView(raw: string, isOther = false): OptionView {
	const lines = stripTerminalSequences(raw).split(/\r?\n/);
	const label = (lines.shift() ?? "").trim();
	const description = lines
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
		.join(" ");
	return { label, description, isOther };
}

function wrapPlain(text: string, width: number): string[] {
	const wrapped = wrapTextWithAnsi(stripTerminalSequences(text), Math.max(1, width));
	return wrapped.map((line) => line.replace(/\s+$/, ""));
}

class QuestionPanel implements Component {
	readonly capturesViewportInput = true;
	private selected = 0;
	private cacheWidth: number | undefined;
	private cacheSelected: number | undefined;
	private cacheRows: number | undefined;
	private cacheLines: readonly string[] | undefined;
	private rows: Array<{ y: number; index: number }> = [];
	private panelLeft = 0;
	private panelRight = 0;
	private readonly options: OptionView[];
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly question: string;
	private readonly done: (value: OptionView | undefined) => void;

	constructor(
		tui: TUI,
		theme: Theme,
		question: string,
		options: OptionView[],
		done: (value: OptionView | undefined) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.question = question;
		this.options = options;
		this.done = done;
	}

	invalidate(): void {
		this.cacheWidth = undefined;
		this.cacheSelected = undefined;
		this.cacheRows = undefined;
		this.cacheLines = undefined;
	}

	render(width: number): readonly string[] {
		const panelWidth = Math.max(4, Math.min(width, PANEL_MAX_WIDTH));
		const terminalRows = this.tui.terminal?.rows ?? 28;
		if (
			this.cacheLines &&
			this.cacheWidth === width &&
			this.cacheSelected === this.selected &&
			this.cacheRows === terminalRows
		) {
			return this.cacheLines;
		}

		const { theme } = this;
		const innerWidth = Math.max(1, panelWidth - 2);
		const contentWidth = Math.max(1, innerWidth - 2);
		const side = theme.fg("borderMuted", "│");
		const row = (text: string, selected = false) => {
			const padded = padVisible(text, innerWidth);
			return side + (selected ? theme.bg("selectedBg", padded) : padded) + side;
		};
		const blank = () => row("");
		const rule = () => row(theme.fg("borderMuted", "─".repeat(innerWidth)));
		const hang = "      ";

		const headerLines: string[] = [frameTitle(theme, "Question", panelWidth), blank()];
		for (const line of wrapPlain(this.question, Math.max(1, contentWidth - 2))) {
			headerLines.push(row(`  ${theme.fg("accent", theme.bold(line))}`));
		}
		headerLines.push(rule());

		// Render each option block first so we can scroll cleanly on short terminals.
		const blocks: Array<{ index: number; lines: string[] }> = this.options.map((option, index) => {
			const selected = index === this.selected;
			const marker = selected ? theme.fg("accent", "▸") : " ";
			const num = theme.fg("dim", `${index + 1}.`);
			const optionLines: string[] = [];
			const labelLines = wrapPlain(option.label || OTHER, Math.max(1, contentWidth - hang.length));
			labelLines.forEach((line, lineIndex) => {
				const prefix = lineIndex === 0 ? `  ${marker} ${num} ` : hang;
				const text = selected ? theme.fg("accent", line) : theme.fg("text", line);
				optionLines.push(row(prefix + text, selected));
			});
			if (option.description) {
				for (const line of wrapPlain(option.description, Math.max(1, contentWidth - hang.length))) {
					optionLines.push(row(hang + theme.fg("muted", line), selected));
				}
			}
			return { index, lines: optionLines };
		});

		const maxBodyRows = Math.max(6, terminalRows - headerLines.length - 5);
		const allBodyRows: Array<{ line: string; index?: number }> = [];
		let selectedRowStart = 0;
		let selectedRowEnd = 0;
		blocks.forEach((block, idx) => {
			if (idx > 0) allBodyRows.push({ line: blank() });
			if (block.index === this.selected) selectedRowStart = allBodyRows.length;
			for (const line of block.lines) allBodyRows.push({ line, index: block.index });
			if (block.index === this.selected) selectedRowEnd = allBodyRows.length;
		});

		let startRow = 0;
		if (allBodyRows.length > maxBodyRows) {
			if (selectedRowEnd > maxBodyRows) {
				startRow = Math.min(allBodyRows.length - maxBodyRows, Math.max(0, selectedRowStart - 2));
			}
		}
		const visibleBody = allBodyRows.slice(startRow, startRow + maxBodyRows);

		const lines = [...headerLines];
		this.rows = [];
		for (const entry of visibleBody) {
			if (entry.index !== undefined) this.rows.push({ y: lines.length, index: entry.index });
			lines.push(entry.line);
		}
		if (allBodyRows.length > maxBodyRows) {
			lines.push(row(`  ${theme.fg("dim", `↕ option ${this.selected + 1}/${this.options.length}`)}`));
		}

		lines.push(rule());
		lines.push(row(`  ${theme.fg("dim", "↑↓/1-9/click select · enter confirm · esc cancel")}`));
		lines.push(theme.fg("borderMuted", `╰${"─".repeat(innerWidth)}╯`));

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

	private select(index: number): void {
		const next = Math.max(0, Math.min(this.options.length - 1, index));
		if (next === this.selected) return;
		this.selected = next;
		this.invalidate();
		this.tui.requestRender();
	}

	handleInput(data: string): void {
		if (matchesKey(data, "up") || isPrintable(data, "k")) this.select(this.selected - 1);
		else if (matchesKey(data, "down") || isPrintable(data, "j")) this.select(this.selected + 1);
		else if (matchesKey(data, "enter")) this.done(this.options[this.selected]);
		else if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) this.done(undefined);
		else {
			const index = NUMBER_KEYS.findIndex((digit) => isPrintable(data, digit));
			if (index >= 0 && index < this.options.length) this.done(this.options[index]);
		}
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
		this.done(this.options[row.index]);
		return { handled: true };
	}
}

async function ask(
	ctx: ExtensionContext,
	question: string,
	options: string[],
	allowOther: boolean,
): Promise<string | undefined> {
	if (options.length === 0) return ctx.ui.input(question, "Your answer");

	const views: OptionView[] = options.map((raw) => optionView(raw, false));
	if (allowOther) views.push({ label: OTHER, description: "", isOther: true });

	let picked: OptionView | undefined;
	if (ctx.mode === "tui") {
		picked = await ctx.ui.custom<OptionView | undefined>(
			(tui, theme, _keybindings, done) => new QuestionPanel(tui, theme, question, views, done),
			{ blocked: { kind: "question", message: question } },
		);
	} else {
		const labels = views.map((view) => (view.description ? `${view.label} — ${view.description}` : view.label));
		const chosen = await ctx.ui.select(question, labels, { blockedKind: "question" });
		const idx = chosen ? labels.indexOf(chosen) : -1;
		picked = idx >= 0 ? views[idx] : undefined;
	}
	if (!picked) return undefined;
	return picked.isOther ? await ctx.ui.input(question, "Your answer") : picked.label;
}

export default function askUser(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "ask_user",
		label: "Ask user",
		description:
			"Ask the user one clarifying question. Use options for a quick choice, or omit options for free text. Returns the answer or a cancellation notice.",
		promptSnippet: "Ask one clarifying question with optional choices",
		promptGuidelines: [
			"Use ask_user only when a choice materially changes the implementation and the repository cannot answer it.",
			"Ask one question at a time; batch independent context into the question text.",
			"Do not ask for confirmation of an obvious next step; proceed with the safest reasonable assumption instead.",
		],
		parameters: AskParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const options = (params.options ?? [])
				.filter((option) => optionView(option).label.length > 0)
				.map((option) => option.trim());
			const details = { question: params.question, options, answer: undefined as string | undefined };

			if (!ctx.hasUI) {
				return {
					content: [
						{
							type: "text",
							text: "No interactive UI is available. State your assumption explicitly and continue.",
						},
					],
					details,
				};
			}

			const answer = await ask(ctx, params.question, options, params.allow_other !== false);

			if (!answer?.trim()) {
				return {
					content: [{ type: "text", text: "The user dismissed the question. Ask again only if it blocks progress." }],
					details,
				};
			}

			details.answer = answer.trim();
			return {
				content: [{ type: "text", text: `User answered: ${details.answer}` }],
				details,
			};
		},
	});
}
