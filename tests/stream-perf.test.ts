import test from "node:test";
import assert from "node:assert/strict";
import { AssistantMessageComponent } from "@earendil-works/pi-coding-agent";
import { Markdown, type MarkdownTheme, visibleWidth } from "@earendil-works/pi-tui";
import {
	createStreamingThemeProxy,
	HighlightCache,
	install,
	probe,
	readConfig,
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

test("stream-perf: theme epoch and grammar count changes invalidate cached highlights", () => {
	let epoch = 1;
	let grammarCount = 1;
	let color = "red";
	const calls: string[] = [];
	const base = makeTheme().theme;
	base.highlightCode = (code, lang) => {
		calls.push(`${code}\u0000${lang ?? ""}`);
		return code
			.split("\n")
			.map((line) =>
				lang === "ts" && grammarCount >= 2 ? `[${color}:hl:${line}]` : `[${color}:plain:${line}]`,
			);
	};
	const proxy = createStreamingThemeProxy(
		base,
		() => true,
		{ codeWindow: 4, codeRefreshMs: 10_000 },
		{ now: () => 100, themeEpoch: () => epoch, grammarCount: () => grammarCount },
	);

	const first = proxy.highlightCode?.("const x = 1;", "ts");
	assert.deepEqual(first, ["[red:plain:const x = 1;]"]);
	assert.equal(calls.length, 1);
	assert.deepEqual(proxy.highlightCode?.("const x = 1;", "ts"), first);
	assert.equal(calls.length, 1);

	color = "blue";
	epoch = 2;
	const themed = proxy.highlightCode?.("const x = 1;", "ts");
	assert.deepEqual(themed, ["[blue:plain:const x = 1;]"]);
	assert.equal(calls.length, 2);

	grammarCount = 2;
	const highlighted = proxy.highlightCode?.("const x = 1;", "ts");
	assert.deepEqual(highlighted, ["[blue:hl:const x = 1;]"]);
	assert.equal(calls.length, 3);
});

test("stream-perf: 8-block HighlightCache serves alternating code blocks without re-highlighting", () => {
	const { theme, calls } = makeTheme();
	const cache = new HighlightCache(8);
	const proxy = createStreamingThemeProxy(
		theme,
		() => true,
		{ codeWindow: 4, codeRefreshMs: 10_000 },
		{ now: () => 100, cache, themeEpoch: () => 1, grammarCount: () => 1 },
	);

	const a = proxy.highlightCode?.("a1\na2", "ts");
	const b = proxy.highlightCode?.("b1\nb2", "py");
	assert.equal(calls.length, 2);

	assert.deepEqual(proxy.highlightCode?.("a1\na2", "ts"), a);
	assert.deepEqual(proxy.highlightCode?.("b1\nb2", "py"), b);
	assert.equal(calls.length, 2);
	assert.equal(cache.size, 2);
});

test("stream-perf: skipped streaming lines stay out of the reusable highlighted prefix and repair on refresh or finish", () => {
	const { theme, calls } = makeTheme();
	let streaming = true;
	let clock = 100;
	const cache = new HighlightCache(8);
	const proxy = createStreamingThemeProxy(
		theme,
		() => streaming,
		{ codeWindow: 2, codeRefreshMs: 1_000 },
		{ now: () => clock, cache, themeEpoch: () => 1, grammarCount: () => 1 },
	);

	const burstCode = "line1\nline2\nline3\nline4\nline5\nline6";
	proxy.highlightCode?.("line1\nline2", "ts");
	const burst = proxy.highlightCode?.(burstCode, "ts");
	assert.deepEqual(burst, [
		"[hl:line1]",
		"[plain:line2]",
		"[plain:line3]",
		"[plain:line4]",
		"[hl:line5]",
		"[hl:line6]",
	]);
	const entry = cache.find(burstCode, "ts", 1, 1);
	assert.ok(entry);
	assert.equal(entry.highlighted, 1);
	assert.equal(entry.covered, 6);

	clock = 1_200;
	const refreshed = proxy.highlightCode?.(burstCode, "ts");
	assert.deepEqual(refreshed, [
		"[hl:line1]",
		"[hl:line2]",
		"[hl:line3]",
		"[hl:line4]",
		"[hl:line5]",
		"[hl:line6]",
	]);
	assert.equal(calls.length, 3);

	clock = 1_250;
	const grownCode = `${burstCode}\nline7\nline8\nline9`;
	const grown = proxy.highlightCode?.(grownCode, "ts");
	assert.ok(grown?.includes("[plain:line6]"));
	assert.ok(grown?.includes("[plain:line7]"));

	streaming = false;
	clock = 1_260;
	const finished = proxy.highlightCode?.(grownCode, "ts");
	const expectedFinished = Array.from({ length: 9 }, (_, i) => `[hl:line${i + 1}]`);
	assert.deepEqual(finished, expectedFinished);
	assert.equal(calls.length, 5);
});

test("stream-perf: WrappedLineCache enforces byte budget, skips oversized entries, and reads PI_WRAP_CACHE_BYTES", () => {
	const previous = process.env.PI_WRAP_CACHE_BYTES;
	try {
		delete process.env.PI_WRAP_CACHE_BYTES;
		assert.equal(readConfig().wrapCacheBytes, 8 * 1024 * 1024);
		process.env.PI_WRAP_CACHE_BYTES = "4096";
		assert.equal(readConfig().wrapCacheBytes, 4096);
	} finally {
		if (previous === undefined) delete process.env.PI_WRAP_CACHE_BYTES;
		else process.env.PI_WRAP_CACHE_BYTES = previous;
	}

	const cache = new WrappedLineCache(100, { maxBytes: 60 });
	const first = cache.wrapAndPad("aaa", 10, 0);
	const second = cache.wrapAndPad("bbb", 10, 0);
	assert.equal(cache.size, 2);
	assert.ok(cache.bytes <= 60);

	cache.wrapAndPad("ccc", 10, 0);
	assert.equal(cache.size, 2);
	assert.ok(cache.bytes <= 60);
	assert.equal(cache.wrapAndPad("bbb", 10, 0), second);
	assert.notEqual(cache.wrapAndPad("aaa", 10, 0), first);

	const bytesBefore = cache.bytes;
	const sizeBefore = cache.size;
	const oversized = cache.wrapAndPad("x".repeat(200), 10, 0);
	assert.ok(oversized.length > 0);
	assert.equal(cache.size, sizeBefore);
	assert.equal(cache.bytes, bytesBefore);
});

test("stream-perf: invalidate() bypasses the stream throttle and restore clears the patch slot", () => {
	const { theme } = makeTheme();
	const beforeUpdate = AssistantMessageComponent.prototype.updateContent;
	const beforeInvalidate = AssistantMessageComponent.prototype.invalidate;
	const restore = install({
		config: {
			codeWindow: 4,
			codeRefreshMs: 1_000,
			wrapCacheSize: 100,
			wrapCacheBytes: 1024 * 1024,
			textIntervalMs: 60_000,
		},
	});
	try {
		assert.ok((globalThis as Record<string, unknown>).__piDevStreamPerfPatches);
		assert.notEqual(AssistantMessageComponent.prototype.updateContent, beforeUpdate);
		assert.notEqual(AssistantMessageComponent.prototype.invalidate, beforeInvalidate);

		const firstMessage = { content: [{ type: "text", text: "first" }], stopReason: undefined };
		const secondMessage = { content: [{ type: "text", text: "second" }], stopReason: undefined };
		const thirdMessage = { content: [{ type: "text", text: "third" }], stopReason: undefined };
		const component = new AssistantMessageComponent(firstMessage, false, theme);
		component.updateContent(secondMessage as never, true);
		component.updateContent(thirdMessage as never, true);
		const throttled = component.render(40).join("\n");
		assert.ok(throttled.includes("second"));
		assert.ok(!throttled.includes("third"));

		component.invalidate();
		const repainted = component.render(40).join("\n");
		assert.ok(repainted.includes("third"));
	} finally {
		restore();
	}

	assert.equal((globalThis as Record<string, unknown>).__piDevStreamPerfPatches, undefined);
	assert.equal(AssistantMessageComponent.prototype.updateContent, beforeUpdate);
	assert.equal(AssistantMessageComponent.prototype.invalidate, beforeInvalidate);
});
