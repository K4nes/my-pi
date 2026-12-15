import test from "node:test";
import assert from "node:assert/strict";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { fit, frameTitle, padBetween, padVisible } from "../extensions/shared/ui.ts";
import { FilterList, formatCells } from "../extensions/shared/menu.ts";
import { sumUsage as footerSumUsage } from "../extensions/footer/index.ts";
import { sumUsage } from "../extensions/shared/usage.ts";

const SAFE_RESET = "\x1b[22;23;24;29;39m";
const FULL_RESET = "\x1b[0m";

function plain(text: string): string {
	return text.replace(/\x1b\[[0-9;]*m/g, "");
}

const theme = {
	fg: (_role: string, text: string) => `\x1b[36m${text}\x1b[39m`,
	bg: (_role: string, text: string) => `\x1b[48;5;236m${text}\x1b[49m`,
	bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
} as unknown as Theme;

function makeTui(rows = 24): TUI {
	return { terminal: { rows }, requestRender: () => {} } as unknown as TUI;
}

const SAMPLES: Record<string, string> = {
	ascii: "the quick brown fox jumps over",
	cjk: "日本語テスト",
	emoji: "🚀🎉🚀🎉",
	zwj: "👨‍👩‍👧‍👦👨‍👩‍👧‍👦",
	ansi: "\x1b[36mabcdefghijklmnopqrstuvwxyz\x1b[39m",
	mixed: "ab日🚀本",
	empty: "",
};

const WIDTHS = [0, 1, 2, 4, 5, 6, 12, 40];

for (const [name, sample] of Object.entries(SAMPLES)) {
	test(`shared/ui: fit() keeps exact width for ${name}`, () => {
		for (const width of WIDTHS) {
			const out = fit(sample, width);
			assert.equal(visibleWidth(out), width, `${name} at width ${width}`);
			assert.equal(out.includes(FULL_RESET), false, `${name} at width ${width} leaked a full reset`);
		}
	});
}

for (const [name, sample] of Object.entries(SAMPLES)) {
	test(`shared/ui: padVisible() keeps exact width for ${name}`, () => {
		for (const width of WIDTHS) {
			assert.equal(visibleWidth(padVisible(sample, width)), width, `${name} at width ${width}`);
		}
	});
}

test("shared/ui: fit() clips with a custom ellipsis and pads short text", () => {
	assert.equal(plain(fit("abcdef", 4)), "abc…");
	assert.equal(plain(fit("abcdef", 4, "...")), "a...");
	assert.equal(fit("ab", 4), "ab  ");
	assert.equal(fit("", 3), "   ");
	assert.equal(fit("anything", 0), "");
	assert.equal(fit("anything", -2), "");
});

test("shared/ui: clipping replaces the full reset so row backgrounds survive", () => {
	const colored = `\x1b[36m${"x".repeat(40)}\x1b[39m`;
	const out = padVisible(colored, 9);
	assert.equal(visibleWidth(out), 9);
	assert.equal(out.includes(FULL_RESET), false);
	assert.ok(out.includes(SAFE_RESET), "expected the foreground-only reset");
});

test("shared/ui: a wide glyph beside the ellipsis still fills the row", () => {
	// 4 cells leave 3 for content plus the ellipsis, which no wide glyph can fill exactly.
	const out = fit("日本語テスト", 4);
	assert.equal(visibleWidth(out), 4);
	assert.ok(out.includes("日"));
});

for (const width of WIDTHS) {
	test(`shared/ui: padBetween() keeps exact width at ${width}`, () => {
		const pairs = [
			["left", "right"],
			["日本語のラベル", "🚀 right 🎉"],
			["ab", "right-hand-side-that-is-far-too-long-for-the-row"],
			["", ""],
			["\x1b[36mcolored left\x1b[39m", "\x1b[90mcolored right\x1b[39m"],
		];
		for (const [left, right] of pairs) {
			const out = padBetween(left, right, width);
			assert.equal(visibleWidth(out), width, `${JSON.stringify(left)} / ${JSON.stringify(right)}`);
		}
	});
}

test("shared/ui: padBetween() keeps one space between clipped labels", () => {
	const out = padBetween("left-label-long", "right-label", 16);
	assert.equal(visibleWidth(out), 16);
	assert.ok(out.endsWith("right-label"));
	assert.equal(plain(out), "lef… right-label");
});

for (const width of [0, 1, 2, 3, 4, 5, 6, 7, 12, 40]) {
	test(`shared/ui: frameTitle() never overflows at ${width}`, () => {
		for (const title of ["", "x", "Titles", "日本語テスト", "a very long panel title that must clip"]) {
			const out = frameTitle(theme, title, width);
			assert.equal(visibleWidth(out), width, `${JSON.stringify(title)} at width ${width}`);
			assert.equal(out.includes(FULL_RESET), false);
		}
	});
}

test("shared/ui: frameTitle() shows the title when there is room", () => {
	const out = frameTitle(theme, "Titles", 24);
	assert.equal(visibleWidth(out), 24);
	assert.ok(out.includes("Titles"));
});

test("shared/menu: formatCells keeps exact width for wide glyphs", () => {
	const line = formatCells(["日本語テスト", "🚀🎉"], [0, 0], 18);
	assert.equal(visibleWidth(line), 18);
	assert.equal(line.includes(FULL_RESET), false);
});

test("shared/menu: FilterList filters a large list and selects the first match", () => {
	const items = Array.from({ length: 4_000 }, (_, index) => `item-${index}`);
	const picked: Array<string | undefined> = [];
	const list = new FilterList(makeTui(), theme, { title: "Pick", items }, (value) => picked.push(value));

	list.handleInput("99");
	assert.equal(visibleWidth(list.render(60)[0] ?? ""), 60);
	list.handleInput("\r");
	assert.deepEqual(picked, ["item-99"]);
});

test("shared/menu: FilterList Enter on an empty result set is a no-op", () => {
	const picked: Array<string | undefined> = [];
	const list = new FilterList(makeTui(), theme, { title: "Pick", items: [] }, (value) => picked.push(value));
	list.handleInput("\r");

	const queried = new FilterList(makeTui(), theme, { title: "Pick", items: ["alpha", "beta"] }, (value) =>
		picked.push(value),
	);
	queried.handleInput("zzz");
	queried.handleInput("\r");

	assert.deepEqual(picked, []);
});

test("shared/menu: FilterList keeps pinned rows out of the filtered selection", () => {
	const picked: Array<string | undefined> = [];
	const list = new FilterList(
		makeTui(),
		theme,
		{ title: "Pick", items: ["pinned", "alpha", "beta"], pinned: new Set(["pinned"]) },
		(value) => picked.push(value),
	);
	list.handleInput("beta");
	list.handleInput("\r");
	assert.deepEqual(picked, ["beta"]);
});

test("shared/usage: sumUsage is the same function in the shared module and the footer", () => {
	assert.equal(footerSumUsage, sumUsage);
	const entries = [
		{
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 10, output: 4, cacheRead: 30, cacheWrite: 0, cost: { total: 0.5 } },
				durationMs: 2_000,
			},
		},
	] as never;
	assert.deepEqual(sumUsage(entries), {
		cost: 0.5,
		input: 10,
		output: 4,
		rate: 2,
		cacheRead: 30,
		cacheWrite: 0,
		cacheHitRate: 75,
	});
});
