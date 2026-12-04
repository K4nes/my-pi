import test from "node:test";
import assert from "node:assert/strict";
import { Markdown, type MarkdownTheme, visibleWidth } from "@earendil-works/pi-tui";
import {
	createStreamingThemeProxy,
	install,
	probe,
	WrappedLineCache,
} from "../extensions/stream-perf/index.ts";

function makeTheme(): { theme: MarkdownTheme; calls: string[] } {
	const calls: string[] = [];
	const id = (s: string) => s;
	const theme: MarkdownTheme = {
		heading: id,
		link: id,
		linkUrl: id,
		code: id,
		codeBlock: (s) => `[plain:${s}]`,
		codeBlockBorder: id,
		quote: id,
		quoteBorder: id,
		hr: id,
		listBullet: id,
		bold: id,
		italic: id,
		strikethrough: id,
		underline: id,
		highlightCode: (code) => {
			calls.push(code);
			return code.split("\n").map((line) => `[hl:${line}]`);
		},
	};
	return { theme, calls };
}

test("stream-perf: probe() passes cleanly against installed Pi", () => {
	assert.deepEqual(probe(), []);
});

test("stream-perf: incremental streaming highlight reuses prefix, refreshes on timer, and runs exact at finish", () => {
	const { theme, calls } = makeTheme();
	let streaming = true;
	let clock = 100;
	const proxy = createStreamingThemeProxy(
		theme,
		() => streaming,
		{ codeWindow: 2, codeRefreshMs: 1_000 },
		() => clock,
	);

	// Initial call highlights full 2 lines.
	const r1 = proxy.highlightCode?.("line1\nline2", "ts");
	assert.deepEqual(r1, ["[hl:line1]", "[hl:line2]"]);
	assert.equal(calls.length, 1);

	// Exact same code hits cache without calling base highlighter.
	const r1Again = proxy.highlightCode?.("line1\nline2", "ts");
	assert.deepEqual(r1Again, r1);
	assert.equal(calls.length, 1);

	// Growing code within refresh window reuses line1 and only highlights trailing lines.
	clock = 250;
	const r2 = proxy.highlightCode?.("line1\nline2\nline3", "ts");
	assert.deepEqual(r2, ["[hl:line1]", "[hl:line2]", "[hl:line3]"]);
	assert.equal(calls.length, 2);
	assert.equal(calls[1], "line2\nline3");

	// Burst exceeding codeWindow styles skipped middle lines with codeBlock and highlights trailing window.
	clock = 400;
	const r3 = proxy.highlightCode?.("line1\nline2\nline3\nline4\nline5\nline6", "ts");
	assert.deepEqual(r3, ["[hl:line1]", "[hl:line2]", "[plain:line3]", "[plain:line4]", "[hl:line5]", "[hl:line6]"]);
	assert.equal(calls.length, 3);
	assert.equal(calls[2], "line5\nline6");

	// Once refresh interval elapses, runs full highlight once (no wasted partial highlight).
	clock = 1_200;
	const r4 = proxy.highlightCode?.("line1\nline2\nline3\nline4\nline5\nline6\nline7", "ts");
	assert.deepEqual(r4, [
		"[hl:line1]",
		"[hl:line2]",
		"[hl:line3]",
		"[hl:line4]",
		"[hl:line5]",
		"[hl:line6]",
		"[hl:line7]",
	]);
	assert.equal(calls.length, 4);
	assert.equal(calls[3], "line1\nline2\nline3\nline4\nline5\nline6\nline7");

	// When streaming ends, always takes the exact full path immediately.
	streaming = false;
	clock = 1_250;
	const r5 = proxy.highlightCode?.("line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8", "ts");
	assert.equal(calls.length, 5);
	assert.equal(r5?.length, 8);
	assert.equal(r5?.[7], "[hl:line8]");
});

test("stream-perf: WrappedLineCache pads to exact width and evicts LRU entries", () => {
	const cache = new WrappedLineCache(2);
	const a = cache.wrapAndPad("hello world", 20, 1);
	assert.equal(a.length, 1);
	assert.equal(visibleWidth(a[0]), 20);
	assert.equal(cache.size, 1);

	cache.wrapAndPad("second line", 20, 1);
	assert.equal(cache.size, 2);

	// Touch first entry to refresh its LRU position, then insert third entry.
	const aHit = cache.wrapAndPad("hello world", 20, 1);
	assert.equal(aHit, a);
	cache.wrapAndPad("third line", 20, 1);
	assert.equal(cache.size, 2);
	// First entry must still be cached (reference identity preserved).
	assert.equal(cache.wrapAndPad("hello world", 20, 1), a);
});

test("stream-perf: install() renders Markdown identically to Pi default and restores cleanly", () => {
	const { theme } = makeTheme();
	const sample = "# Heading\n\nSome text with **bold**.\n\n```ts\nconst x = 1;\nconst y = 2;\n```\n";

	const baselineMd = new Markdown(sample, 1, 0, theme);
	const baseline = baselineMd.render(48);

	const restore = install();
	try {
		const patchedMd = new Markdown(sample, 1, 0, theme);
		const patched = patchedMd.render(48);
		assert.deepEqual(patched, baseline);
	} finally {
		restore();
	}

	// Verify restored Markdown still renders identically.
	const afterRestoreMd = new Markdown(sample, 1, 0, theme);
	assert.deepEqual(afterRestoreMd.render(48), baseline);
});
