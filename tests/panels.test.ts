import test from "node:test";
import assert from "node:assert/strict";
import type { ExtensionAPI, ExtensionContext, SessionEntry, Theme } from "@earendil-works/pi-coding-agent";
import { type TUI, visibleWidth } from "@earendil-works/pi-tui";
import askUser from "../extensions/ask-user/index.ts";
import {
	QuestionPanel,
	buildQuestion,
	computeLayout,
	type PanelResult,
} from "../extensions/ask-user/panel.ts";
import { readSessionStateFromBranch, saveAskDecision } from "../extensions/shared/session-state.ts";
import { buildRecap } from "../extensions/workbench/recap.ts";

const theme = {
	fg: (_role: string, text: string) => `\x1b[36m${text}\x1b[39m`,
	bg: (_role: string, text: string) => `\x1b[48;5;236m${text}\x1b[49m`,
	bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
} as unknown as Theme;

function plain(text: string): string {
	return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function makeTui(rows: number): TUI {
	return { terminal: { rows }, requestRender() {} } as unknown as TUI;
}

interface PanelQuestionSpec {
	id?: string;
	question: string;
	options: string[];
	allowOther?: boolean;
}

function createPanel(questions: PanelQuestionSpec[], rows = 24) {
	let result: PanelResult | undefined | "pending" = "pending";
	const panel = new QuestionPanel(
		makeTui(rows),
		theme,
		questions.map((question) => buildQuestion(question)),
		(value) => {
			result = value;
		},
	);
	return { panel, result: () => result };
}

interface AskToolResult {
	content: Array<{ type: string; text?: string }>;
	details?: Record<string, unknown>;
}

interface ToolHarnessOptions {
	hasUI?: boolean;
	mode?: string;
	rows?: number;
	select?: (title: string, options: string[]) => Promise<string | undefined>;
	input?: (title: string, placeholder?: string) => Promise<string | undefined>;
}

function createToolHarness(options: ToolHarnessOptions = {}) {
	const entries: Array<{ customType: string; data: unknown }> = [];
	let captured: { component: QuestionPanel } | undefined;
	let customSettled = false;
	let registered: {
		execute: (
			toolCallId: string,
			params: unknown,
			signal: unknown,
			onUpdate: unknown,
			ctx: ExtensionContext,
		) => Promise<unknown>;
	} | undefined;

	const pi = {
		registerTool(definition: typeof registered) {
			registered = definition;
		},
		appendEntry(customType: string, data: unknown) {
			entries.push({ customType, data });
		},
		events: { emit() {} },
	} as unknown as ExtensionAPI;

	askUser(pi);
	assert.ok(registered, "ask_user tool is registered");

	const ctx = {
		hasUI: options.hasUI ?? true,
		mode: options.mode ?? "tui",
		ui: {
			custom(factory: (tui: TUI, theme: Theme, keybindings: unknown, done: (value: PanelResult | undefined) => void) => QuestionPanel) {
				return new Promise<PanelResult | undefined>((resolve) => {
					const component = factory(makeTui(options.rows ?? 24), theme, {}, (result) => {
						customSettled = true;
						resolve(result);
					});
					captured = { component };
				});
			},
			select: options.select ?? (async () => undefined),
			input: options.input ?? (async () => undefined),
			notify() {},
		},
	} as unknown as ExtensionContext;

	const execute = async (params: unknown): Promise<AskToolResult> => {
		const result = await registered!.execute("call-ask", params, undefined, undefined, ctx);
		return result as AskToolResult;
	};

	return {
		execute,
		entries,
		get captured() {
			return captured;
		},
		get customSettled() {
			return customSettled;
		},
	};
}

const QUESTIONS = [
	{ name: "1-line", text: "Choose a direction?" },
	{
		name: "3-line",
		text: Array.from({ length: 3 }, (_, index) => `Line ${index + 1} of the prompt`).join("\n"),
	},
	{
		name: "6-line",
		text: Array.from({ length: 6 }, (_, index) => `Requirement ${index + 1}: keep options visible`).join("\n"),
	},
	{
		name: "12-line",
		text: Array.from({ length: 12 }, (_, index) => `Paragraph ${index + 1} explains the tradeoff`).join("\n"),
	},
	{
		name: "24-line",
		text: Array.from({ length: 24 }, (_, index) => `Detail ${index + 1}: 日本語 and 🚀 context`).join("\n"),
	},
	{
		name: "40-line CJK/emoji",
		text: Array.from({ length: 40 }, (_, index) => `第${index + 1}行 日本語テスト 🚀 选项说明`).join("\n"),
	},
];

const TERMINAL_SIZES = [
	{ width: 40, rows: 12 },
	{ width: 60, rows: 18 },
	{ width: 80, rows: 24 },
	{ width: 120, rows: 40 },
];

for (const question of QUESTIONS) {
	for (const size of TERMINAL_SIZES) {
		test(`ask-user panel: ${question.name} fits ${size.width}x${size.rows}`, () => {
			const { panel } = createPanel(
				[
					{
						question: question.text,
						options: [
							"OPTION_ALPHA first\nFirst choice details",
							"OPTION_BETA second",
							"OPTION_GAMMA third",
						],
						allowOther: true,
					},
				],
				size.rows,
			);
			const lines = panel.render(size.width);
			assert.ok(lines.length > 0);
			assert.ok(lines.length <= size.rows, `rendered ${lines.length} rows for ${size.rows}`);
			for (const line of lines) {
				assert.equal(visibleWidth(line), size.width, `line width mismatch: ${JSON.stringify(line)}`);
			}
			const rendered = lines.map(plain).join("\n");
			assert.ok(rendered.includes("OPTION_ALPHA"), "options stay visible");
			assert.ok(rendered.includes("▸"), "selection marker stays visible");
			assert.ok(rendered.includes("1-9 select"), "footer hint mentions digit selection");
		});
	}
}

test("ask-user layout: computeLayout clamps header height and total rows", () => {
	for (const terminalRows of [12, 18, 24, 40]) {
		const cap = Math.max(1, Math.floor(terminalRows / 3));
		for (const headerLines of [1, 3, 6, 12, 24, 40]) {
			const layout = computeLayout({
				width: 80,
				terminalRows,
				headerLines,
				optionCount: 4,
				hasOtherInput: false,
				stepLabel: "Question 1/3",
			});
			assert.ok(layout.headerLines <= cap, `header ${layout.headerLines} > cap ${cap} at rows ${terminalRows}`);
			assert.ok(layout.totalRows <= terminalRows, `total ${layout.totalRows} > ${terminalRows}`);
			assert.ok(layout.maxBodyRows >= 1, `body rows missing at ${terminalRows} rows`);
			assert.equal(layout.title, "Question 1/3");
		}
	}
});

test("ask-user panel: digit selects without submitting and Enter confirms", async () => {
	const harness = createToolHarness({ rows: 24 });
	const running = harness.execute({ question: "Pick one", options: ["Alpha", "Beta", "Gamma"] });
	const panel = harness.captured!.component;

	panel.handleInput("2");
	assert.equal(harness.customSettled, false, "digit must only select");
	const rendered = panel.render(60).map(plain);
	const betaLine = rendered.find((line) => line.includes("Beta")) ?? "";
	assert.ok(betaLine.includes("▸"), "option 2 is highlighted");
	assert.equal(harness.entries.length, 0);

	panel.handleInput("\r");
	const result = await running;
	assert.equal(result.details?.answer, "Beta");
	assert.equal(result.content[0]?.text, "User answered: Beta");
	assert.deepEqual(harness.entries, [
		{ customType: "pi-ask", data: { question: "Pick one", answer: "Beta" } },
	]);
});

test("ask-user panel: inline Other editing returns typed text", async () => {
	const harness = createToolHarness({ rows: 24 });
	const running = harness.execute({ question: "Pick one", options: ["Alpha", "Beta"] });
	const panel = harness.captured!.component;

	panel.handleInput("3");
	assert.equal(harness.customSettled, false);
	for (const char of "custom answer") panel.handleInput(char);
	assert.ok(panel.render(60).map(plain).join("\n").includes("custom answer"));
	panel.handleInput("\r");

	const result = await running;
	assert.equal(result.details?.answer, "custom answer");
	assert.deepEqual(harness.entries, [
		{ customType: "pi-ask", data: { question: "Pick one", answer: "custom answer" } },
	]);
});

test("ask-user panel: Other editing supports Enter to start, Esc to leave, and cursor edits", async () => {
	const harness = createToolHarness({ rows: 24 });
	const running = harness.execute({ question: "Pick one", options: ["Alpha", "Beta"] });
	const panel = harness.captured!.component;

	panel.handleInput("3");
	panel.handleInput("\r");
	assert.equal(harness.customSettled, false, "Enter on Other starts editing");
	for (const char of "custom anser") panel.handleInput(char);
	panel.handleInput("\x1b[D");
	panel.handleInput("\x1b[D");
	panel.handleInput("w");
	panel.handleInput("\x1b[C");
	panel.handleInput("\x1b[C");
	assert.ok(panel.render(60).map(plain).join("\n").includes("custom answer"));
	panel.handleInput("\x7f");
	for (const char of "r") panel.handleInput(char);
	assert.ok(panel.render(60).map(plain).join("\n").includes("custom answer"));
	panel.handleInput("\x1b");
	assert.equal(harness.customSettled, false, "Esc leaves Other editing");
	panel.handleInput("\r");
	panel.handleInput("\r");

	const result = await running;
	assert.equal(result.details?.answer, "custom answer");
});

test("ask-user panel: Esc on a normal option dismisses the question", async () => {
	const harness = createToolHarness({ rows: 24 });
	const running = harness.execute({ question: "Pick one", options: ["Alpha", "Beta"] });
	const panel = harness.captured!.component;
	panel.handleInput("\x1b");
	const result = await running;
	assert.equal(result.details?.answer, undefined);
	assert.match(result.content[0]?.text ?? "", /dismissed/);
	assert.equal(harness.entries.length, 0);
});

test("ask-user panel: multi-question form navigates back and returns all answers", async () => {
	const harness = createToolHarness({ rows: 24 });
	const running = harness.execute({
		questions: [
			{ id: "scope", question: "Scope?", options: ["Minimal", "Full"] },
			{ id: "mode", question: "Mode?", options: ["Fast", "Safe"] },
			{ id: "note", question: "Note?", options: ["None", "Extra"] },
		],
	});
	const panel = harness.captured!.component;

	panel.handleInput("2");
	panel.handleInput("\r");
	assert.equal(harness.customSettled, false);
	assert.ok(panel.render(80).map(plain).join("\n").includes("Question 2/3"));

	panel.handleInput("2");
	panel.handleInput("\r");
	assert.ok(panel.render(80).map(plain).join("\n").includes("Question 3/3"));

	panel.handleInput("\x7f");
	assert.ok(panel.render(80).map(plain).join("\n").includes("Question 2/3"));
	panel.handleInput("\x1b[Z");
	assert.ok(panel.render(80).map(plain).join("\n").includes("Question 1/3"));

	panel.handleInput("1");
	panel.handleInput("\r");
	panel.handleInput("\r");
	panel.handleInput("1");
	panel.handleInput("\r");

	const result = await running;
	assert.deepEqual(result.details?.answers, [
		{ id: "scope", question: "Scope?", answer: "Minimal" },
		{ id: "mode", question: "Mode?", answer: "Safe" },
		{ id: "note", question: "Note?", answer: "None" },
	]);
	assert.equal(harness.entries.length, 3);
	const recap = buildRecap(
		harness.entries.map((entry, index) => ({
			type: "custom",
			timestamp: new Date(1_700_000_000_000 + index * 1000).toISOString(),
			customType: entry.customType,
			data: entry.data,
		})) as unknown as SessionEntry[],
	);
	assert.deepEqual(recap.decisions, [
		{ question: "Scope?", answer: "Minimal" },
		{ question: "Mode?", answer: "Safe" },
		{ question: "Note?", answer: "None" },
	]);
});

test("ask-user panel: multi-question form supports free-text questions", async () => {
	const harness = createToolHarness({ rows: 24 });
	const running = harness.execute({
		questions: [
			{ id: "pick", question: "Pick?", options: ["A", "B"] },
			{ id: "note", question: "Describe?", options: [] },
		],
	});
	const panel = harness.captured!.component;

	panel.handleInput("1");
	panel.handleInput("\r");
	const rendered = panel.render(80).map(plain).join("\n");
	assert.ok(rendered.includes("Question 2/2"));
	assert.ok(rendered.includes("Answer:"));
	for (const char of "custom note") panel.handleInput(char);
	panel.handleInput("\r");

	const result = await running;
	assert.deepEqual(result.details?.answers, [
		{ id: "pick", question: "Pick?", answer: "A" },
		{ id: "note", question: "Describe?", answer: "custom note" },
	]);
});

test("ask-user: headless execution returns an assumption notice and writes no entries", async () => {
	const harness = createToolHarness({ hasUI: false });
	const result = await harness.execute({ question: "Proceed?", options: ["Yes", "No"] });
	assert.match(result.content[0]?.text ?? "", /No interactive UI/);
	assert.equal(harness.entries.length, 0);
});

test("ask-user: non-TUI mode falls back to sequential select and input", async () => {
	const calls: string[] = [];
	const harness = createToolHarness({
		mode: "rpc",
		select: async (title, options) => {
			calls.push(`select:${title}`);
			return options[1];
		},
		input: async (title) => {
			calls.push(`input:${title}`);
			return "manual";
		},
	});
	const result = await harness.execute({
		questions: [
			{ id: "q1", question: "Pick?", options: ["First", "Second"] },
			{ id: "q2", question: "Detail?" },
		],
	});
	assert.deepEqual(result.details?.answers, [
		{ id: "q1", question: "Pick?", answer: "Second" },
		{ id: "q2", question: "Detail?", answer: "manual" },
	]);
	assert.deepEqual(calls, ["select:Pick?", "input:Detail?"]);
	assert.equal(harness.entries.length, 2);
});

test("session-state: saveAskDecision round-trips through replay and /recap", () => {
	const written: Array<{ customType: string; data: unknown }> = [];
	const fakePi = {
		appendEntry(customType: string, data: unknown) {
			written.push({ customType, data });
		},
		events: { emit() {} },
	} as unknown as ExtensionAPI;

	saveAskDecision(fakePi, { question: "Ship it?", answer: "Yes" });
	assert.deepEqual(written, [{ customType: "pi-ask", data: { question: "Ship it?", answer: "Yes" } }]);

	const branch = written.map((entry) => ({ type: "custom", ...entry }));
	assert.deepEqual(readSessionStateFromBranch(branch).decisions, [{ question: "Ship it?", answer: "Yes" }]);
	const recap = buildRecap(branch as unknown as SessionEntry[]);
	assert.deepEqual(recap.decisions, [{ question: "Ship it?", answer: "Yes" }]);
});

test("session-state: malformed and legacy ask entries replay safely", () => {
	const branch = [
		{ type: "custom", customType: "pi-ask", data: null },
		{ type: "custom", customType: "pi-ask", data: { answer: "No question" } },
		{ type: "custom", customType: "pi-ask", data: { question: 123, answer: "x" } },
		{ type: "custom", customType: "pi-dev-ask", data: { question: "Legacy?", answer: "Yes" } },
		{ type: "custom", customType: "pi-ask", data: { question: "Dismissed?" } },
	];
	assert.deepEqual(readSessionStateFromBranch(branch).decisions, [
		{ question: "Legacy?", answer: "Yes" },
		{ question: "Dismissed?" },
	]);
});
