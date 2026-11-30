import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	matchesKey,
	stripTerminalSequences,
	type Component,
	type TUI,
	type TuiMouseEvent,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";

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
}

/** An option's first line is the choice; the remaining lines describe it. */
function optionView(raw: string): OptionView {
	const lines = stripTerminalSequences(raw).split(/\r?\n/);
	const label = (lines.shift() ?? "").trim();
	const description = lines
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
		.join(" ");
	return { label, description };
}

function wrapPlain(text: string, width: number): string[] {
	const wrapped = wrapTextWithAnsi(stripTerminalSequences(text), Math.max(1, width));
	return wrapped.map((line) => line.replace(/\s+$/, ""));
}

class QuestionPanel implements Component {
	private selected = 0;
	private cacheWidth: number | undefined;
	private cacheSelected: number | undefined;
	private cacheLines: readonly string[] | undefined;
	private rows: Array<{ y: number; index: number }> = [];
	private readonly options: OptionView[];
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly question: string;
	private readonly done: (value: string | undefined) => void;

	constructor(
		tui: TUI,
		theme: Theme,
		question: string,
		rawOptions: string[],
		done: (value: string | undefined) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.question = question;
		this.options = rawOptions.map(optionView);
		this.done = done;
	}

	invalidate(): void {
		this.cacheWidth = undefined;
		this.cacheSelected = undefined;
		this.cacheLines = undefined;
	}

	render(width: number): readonly string[] {
		const panelWidth = Math.max(1, Math.min(width, PANEL_MAX_WIDTH));
		if (this.cacheLines && this.cacheWidth === width && this.cacheSelected === this.selected) {
			return this.cacheLines;
		}

		const { theme } = this;
		const innerWidth = Math.max(1, panelWidth - 2);
		const contentWidth = Math.max(1, innerWidth - 2);
		const side = theme.fg("borderMuted", "│");
		const row = (text: string, selected = false) => {
			const room = innerWidth - visibleWidth(text);
			const padded = room > 0 ? text + " ".repeat(room) : truncateToWidth(text, innerWidth, "…");
			return side + (selected ? theme.bg("selectedBg", padded) : padded) + side;
		};
		const blank = () => row("");
		const hang = "    ";

		const lines: string[] = [
			theme.fg("borderMuted", `╭${"─".repeat(innerWidth)}╮`),
			blank(),
		];
		for (const line of wrapPlain(this.question, contentWidth - 2)) {
			lines.push(row(`  ${theme.fg("accent", theme.bold(line))}`));
		}
		lines.push(blank());

		this.rows = [];
		this.options.forEach((option, index) => {
			if (index > 0) lines.push(blank());
			const selected = index === this.selected;
			const marker = selected ? theme.fg("accent", "▸") : " ";
			const labelLines = wrapPlain(option.label || OTHER, contentWidth - hang.length);
			labelLines.forEach((line, lineIndex) => {
				const prefix = lineIndex === 0 ? `  ${marker} ` : hang;
				const text = selected ? theme.fg("accent", line) : theme.fg("text", line);
				this.rows.push({ y: lines.length, index });
				lines.push(row(prefix + text, selected));
			});
			if (option.description) {
				for (const line of wrapPlain(option.description, contentWidth - hang.length)) {
					this.rows.push({ y: lines.length, index });
					lines.push(row(hang + theme.fg("muted", line), selected));
				}
			}
		});

		lines.push(blank());
		lines.push(row(`  ${theme.fg("dim", "↑↓ navigate  enter select  esc/ctrl+c cancel")}`));
		lines.push(theme.fg("borderMuted", `╰${"─".repeat(innerWidth)}╯`));

		const leftPad = Math.max(0, Math.floor((width - panelWidth) / 2));
		const padded = leftPad > 0 ? lines.map((line) => " ".repeat(leftPad) + line) : lines;
		this.cacheWidth = width;
		this.cacheSelected = this.selected;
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
		if (matchesKey(data, "up") || data === "k") this.select(this.selected - 1);
		else if (matchesKey(data, "down") || data === "j") this.select(this.selected + 1);
		else if (matchesKey(data, "enter")) this.done(this.options[this.selected]?.label);
		else if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) this.done(undefined);
	}

	handleMouse(event: TuiMouseEvent): { handled: boolean } | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		const row = this.rows.find((item) => item.y === event.y);
		if (!row) return undefined;
		this.done(this.options[row.index]?.label);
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

	const choices = allowOther ? [...options, OTHER] : [...options];
	let choice: string | undefined;
	if (ctx.mode === "tui") {
		choice = await ctx.ui.custom<string | undefined>(
			(tui, theme, _keybindings, done) => new QuestionPanel(tui, theme, question, choices, done),
			{ blocked: { kind: "question", message: question } },
		);
	} else {
		choice = await ctx.ui.select(question, choices, { blockedKind: "question" });
	}
	if (choice === undefined) return undefined;
	return choice === OTHER ? await ctx.ui.input(question, "Your answer") : choice;
}

export function registerQuestions(pi: ExtensionAPI): void {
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
