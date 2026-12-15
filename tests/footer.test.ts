import test from "node:test";
import assert from "node:assert/strict";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type TUI, visibleWidth } from "@earendil-works/pi-tui";
import footerExtension, {
	formatCostDelta,
	packSlots,
	renderFooterLines,
	sparkline,
	type FooterModel,
	type Slot,
} from "../extensions/footer/index.ts";

function plain(text: string): string {
	return text.replace(/\x1b\[[0-9;]*m/g, "");
}

const theme = {
	fg: (_role: string, text: string) => `\x1b[36m${text}\x1b[39m`,
	bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
} as unknown as Theme;

function footerModel(overrides: Partial<FooterModel> = {}): FooterModel {
	return {
		branch: "main",
		cwd: "/work/repo",
		model: "deepseek-v4.1-flash",
		thinking: "high",
		usage: {
			cost: 0.1234,
			input: 1000,
			output: 500,
			rate: 42.5,
			cacheRead: 800,
			cacheWrite: 200,
			cacheHitRate: 80,
		},
		costDelta: 0.03,
		speedSamples: [10, 20, 15, 30, 25, 40, 35, 50, 45, 60, 55, 70, 65, 80, 45, 42.5],
		context: { percent: 68, tokens: 136000, contextWindow: 200000 },
		todos: [
			{ id: 1, text: "done", status: "done", phase: "Tasks" },
			{ id: 2, text: "open", status: "pending", phase: "Tasks" },
		],
		permissionMode: "ask",
		extensionStatuses: ["agents 2", "web ok"],
		...overrides,
	};
}

for (const width of [0, 1, 4, 5, 12, 19, 20, 40, 47, 48, 80, 120]) {
	test(`footer: renderFooterLines fills every line exactly at ${width}`, () => {
		const model = footerModel({
			branch: "日本語ブランチ",
			cwd: "/work/日本語プロジェクト",
			extensionStatuses: ["ext: " + "x".repeat(200), "サーバー: とても長いステータス表示"],
		});
		const lines = renderFooterLines(theme, model, width);
		assert.ok(lines.length >= 1);
		for (const line of lines) {
			assert.equal(visibleWidth(line), width, `line at width ${width}: ${JSON.stringify(plain(line))}`);
		}
		if (width >= 20) {
			const text = plain(lines.join("\n"));
			assert.ok(text.includes("68%"), `expected 68% at ${width}: ${JSON.stringify(text)}`);
			assert.ok(text.includes("▮") || text.includes("█"), `expected gauge glyph at ${width}`);
		}
	});
}

test("footer: renderFooterLines keeps the compact context gauge at 20 columns", () => {
	const lines = renderFooterLines(theme, footerModel(), 20);
	const text = plain(lines.join("\n"));
	assert.ok(text.includes("▮ 68%"), `expected compact gauge: ${JSON.stringify(text)}`);
});

test("footer: renderFooterLines shows all slots at 120 and degrades by priority", () => {
	const wide = plain(renderFooterLines(theme, footerModel(), 120).join("\n"));
	for (const marker of [
		"68%",
		"ask",
		"☑ 1/2",
		"$0.123",
		"+$0.03",
		"deepseek-v4.1-flash",
		"42.5 tok/s",
		"▁",
		"agents 2",
		"web ok",
		"cache 80%",
		"⑂ main",
		"▸ repo",
	]) {
		assert.ok(wide.includes(marker), `expected ${marker} at 120: ${JSON.stringify(wide)}`);
	}

	const medium = plain(renderFooterLines(theme, footerModel(), 47).join("\n"));
	for (const marker of ["68%", "ask", "☑ 1/2"]) {
		assert.ok(medium.includes(marker), `expected ${marker} at 47: ${JSON.stringify(medium)}`);
	}
	assert.equal(medium.includes("▸ repo"), false);
});

test("footer: packSlots degrades full to compact to dropped by priority", () => {
	const slots: Slot[] = [
		{ id: "low", priority: 1, full: "LLLL", compact: "L" },
		{ id: "high", priority: 10, full: "HHHHHH", compact: "HH" },
	];

	const wide = plain(packSlots(slots, 30, 1)[0]);
	assert.equal(visibleWidth(packSlots(slots, 30, 1)[0]), 30);
	assert.ok(wide.includes("HHHHHH"));
	assert.ok(wide.includes("LLLL"));

	const mid = plain(packSlots(slots, 9, 1)[0]);
	assert.ok(mid.includes("HHHHHH"));
	assert.ok(mid.includes("L"));
	assert.equal(mid.includes("LLLL"), false);

	const narrow = plain(packSlots(slots, 8, 1)[0]);
	assert.ok(narrow.includes("HHHHHH"));
	assert.equal(narrow.includes("L"), false);

	const tiny = plain(packSlots(slots, 4, 1)[0]);
	assert.ok(tiny.includes("HH"));
	assert.equal(tiny.includes("L"), false);

	assert.equal(visibleWidth(packSlots(slots, 1, 1)[0]), 1);
});

test("footer: sparkline handles empty, flat, and varying 16-turn series", () => {
	assert.equal(sparkline([]), "");
	assert.equal(sparkline([5, 5, 5]), "▁▁▁");

	const series = Array.from({ length: 16 }, (_, index) => index + 1);
	const line = sparkline(series);
	assert.equal([...line].length, 16);
	assert.equal(line[0], "▁");
	assert.equal(line[15], "█");
	assert.ok([...line].every((char) => "▁▂▃▄▅▆▇█".includes(char)));

	assert.equal([...sparkline([10, 5, 20])].length, 3);
});

test("footer: formatCostDelta formats per-turn spend", () => {
	assert.equal(formatCostDelta(0), "");
	assert.equal(formatCostDelta(-0.01), "");
	assert.equal(formatCostDelta(0.0004), "+<$0.001");
	assert.equal(formatCostDelta(0.03), "+$0.03");
	assert.equal(formatCostDelta(0.1234), "+$0.1234");
});

test("footer: render shows per-turn cost delta beside total session cost", () => {
	const model = footerModel({
		usage: { ...footerModel().usage, cost: 0.5 },
		costDelta: 0.03,
	});
	const text = plain(renderFooterLines(theme, model, 120).join("\n"));
	assert.ok(text.includes("$0.500"));
	assert.ok(text.includes("+$0.03"));
});

type Handler = (event: any, ctx: any) => unknown | Promise<unknown>;

function makePi() {
	const handlers = new Map<string, Handler[]>();
	const pi = {
		events: { on: () => () => {}, emit: () => {} },
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
	};
	const dispatch = async (event: string, payload: any, ctx: any): Promise<void> => {
		for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
	};
	return { pi: pi as unknown as ExtensionAPI, dispatch };
}

function makeTui(onRender: () => void = () => {}): TUI {
	return { terminal: { rows: 24 }, requestRender: onRender } as unknown as TUI;
}

function makeFooterData(statuses: Array<[string, string]> = []) {
	return {
		getGitBranch: () => "main",
		getExtensionStatuses: () => new Map(statuses),
		getAvailableProviderCount: () => 1,
		onBranchChange: () => () => {},
	};
}

interface CtxOptions {
	mode?: "tui" | "print";
	hasUI?: boolean;
	entries?: unknown[];
	contextUsage?: { percent: number | null; tokens: number | null; contextWindow: number };
	throwContext?: boolean;
}

function makeCtx(options: CtxOptions = {}) {
	const state = {
		footerFactory: undefined as
			| ((tui: TUI, theme: Theme, footerData: ReturnType<typeof makeFooterData>) => any)
			| undefined,
		title: undefined as string | undefined,
	};
	const mode = options.mode ?? "tui";
	const ctx = {
		mode,
		hasUI: options.hasUI ?? mode === "tui",
		cwd: "/work/demo",
		model: { id: "test-model" },
		thinkingLevel: "high",
		ui: {
			setFooter(factory: typeof state.footerFactory) {
				state.footerFactory = factory;
			},
			setTitle(title: string) {
				state.title = title;
			},
		},
		getContextUsage() {
			if (options.throwContext) throw new Error("context boom");
			return options.contextUsage ?? { percent: 68, tokens: 12000, contextWindow: 200000 };
		},
		sessionManager: {
			getLeafId: () => "leaf-1",
			getBranch: () => [],
			getEntries: () => options.entries ?? [],
		},
	};
	return { ctx: ctx as unknown as ExtensionContext, state };
}

test("footer: render() fails open and keeps exact width when theme or context throws", async () => {
	for (const scenario of ["theme", "context"] as const) {
		const { pi, dispatch } = makePi();
		footerExtension(pi);
		const { ctx, state } = makeCtx({ throwContext: scenario === "context" });
		await dispatch("session_start", {}, ctx);
		assert.ok(state.footerFactory);

		const activeTheme =
			scenario === "theme"
				? ({
						fg() {
							throw new Error("theme boom");
						},
						bold() {
							throw new Error("theme boom");
						},
					} as unknown as Theme)
				: theme;

		const component = state.footerFactory(makeTui(), activeTheme, makeFooterData());
		for (const width of [20, 47, 80]) {
			const lines = component.render(width);
			assert.ok(lines.length >= 1);
			for (const line of lines) assert.equal(visibleWidth(line), width);
			assert.equal(lines.join("").includes("boom"), false);
		}
		component.dispose?.();
	}
});

test("footer: session_start outside TUI clears the previous refreshFooter callback", async () => {
	const { pi, dispatch } = makePi();
	footerExtension(pi);
	let renders = 0;

	const tui = makeCtx();
	await dispatch("session_start", {}, tui.ctx);
	const component = tui.state.footerFactory!(makeTui(() => renders++), theme, makeFooterData());

	const turn = {
		message: { role: "assistant", usage: { output: 10, cost: { total: 0.01 } }, durationMs: 1000 },
		toolResults: [],
	};
	await dispatch("turn_end", turn, tui.ctx);
	assert.equal(renders, 1);

	const nonTui = makeCtx({ mode: "print", hasUI: false });
	await dispatch("session_start", {}, nonTui.ctx);
	assert.equal(nonTui.state.footerFactory, undefined);

	renders = 0;
	await dispatch("turn_end", turn, tui.ctx);
	await dispatch("session_tree", {}, tui.ctx);
	await dispatch("model_select", {}, tui.ctx);
	await dispatch("thinking_level_select", {}, tui.ctx);
	assert.equal(renders, 0);
	component.dispose?.();
});

test("footer: turn_end records cost delta and 16-turn speed samples, session_tree clears them", async () => {
	const { pi, dispatch } = makePi();
	footerExtension(pi);
	const entries: unknown[] = [];
	const { ctx, state } = makeCtx({ entries });
	await dispatch("session_start", {}, ctx);
	const component = state.footerFactory!(makeTui(), theme, makeFooterData());
	const renderText = () => plain(component.render(120).join("\n"));

	assert.equal(renderText().includes("+$"), false);

	for (let index = 0; index < 18; index++) {
		const message = {
			role: "assistant",
			usage: { output: 100, cost: { total: 0.01 } },
			durationMs: 1000,
		};
		entries.push({ type: "message", message });
		await dispatch("turn_end", { message, toolResults: [] }, ctx);
	}

	const text = renderText();
	assert.ok(text.includes("+$0.01"), text);
	assert.ok(text.includes("100 tok/s"), text);
	assert.ok(text.includes("▁".repeat(16)), text);
	assert.equal(text.includes("▁".repeat(17)), false);

	await dispatch("session_tree", {}, ctx);
	const after = renderText();
	assert.equal(after.includes("+$"), false);
	component.dispose?.();
});
