import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	type CallContext,
	DETAIL_INDENT,
	type ResultContext,
	type RowState,
	type ToolInternals,
	type ToolResult,
	compactToolLines,
	planDetail,
	renderCompactCall,
	renderCompactResult,
	resultSummary,
	toolDetailOverride,
} from "../extensions/tool-rows/render.ts";
import { install, probe, probePatches, type PatchTargets } from "../extensions/tool-rows/compact-thinking.ts";

const plainTheme = {
	fg: (_role: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

const styledTheme = {
	fg: (_role: string, text: string) => `\x1b[36m${text}\x1b[39m`,
	bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
} as unknown as Theme;

function mouseEvent(partial: Partial<TuiMouseEvent>): TuiMouseEvent {
	return {
		type: "click",
		button: "left",
		x: 0,
		y: 0,
		screenX: 0,
		screenY: 0,
		width: 80,
		height: 24,
		shift: false,
		alt: false,
		ctrl: false,
		...partial,
	};
}

function makeToolHarness(
	detailLines: string[],
	options: { toolName?: string; expanded?: boolean; result?: ToolInternals["result"] } = {},
) {
	const calls = { mouse: [] as TuiMouseEvent[], renders: 0, renderWidths: [] as number[] };
	const toolProto = {
		render(this: unknown, width: number): readonly string[] {
			calls.renderWidths.push(width);
			return detailLines;
		},
		handleMouse(this: unknown, event: TuiMouseEvent) {
			calls.mouse.push(event);
			return { handled: true as const };
		},
		setExpanded(this: { expanded?: boolean }, expanded: boolean) {
			this.expanded = expanded;
		},
	};
	const targets: PatchTargets = {
		skill: { updateDisplay() {}, setExpanded() {} },
		thinking: {
			render() {
				return [];
			},
			handleMouse() {
				return undefined;
			},
			setHideThinkingBlock() {},
		},
		tool: toolProto,
	};
	const rendererState: Record<string, unknown> = {};
	const tool = {
		toolCallId: "tc-mouse",
		toolName: options.toolName ?? "bash",
		expanded: options.expanded ?? true,
		outputPad: 1,
		rendererState,
		ui: { requestRender: () => { calls.renders += 1; } },
		result: options.result,
	};
	Object.setPrototypeOf(tool, toolProto);
	const args = { command: "echo hi" };
	const context = {
		args,
		toolCallId: tool.toolCallId,
		state: rendererState,
		outputPad: 1,
		isError: false,
		isPartial: false,
		durationMs: 12,
	} as unknown as CallContext;
	renderCompactCall(tool.toolName, args, plainTheme, context);
	const row = rendererState.__toolRuns as RowState;
	toolDetailOverride.clear();
	const restore = install({ targets, onFallback() {} });
	return {
		tool: tool as unknown as {
			render(width: number): readonly string[];
			handleMouse(event: TuiMouseEvent): { handled?: boolean } | undefined;
			expanded: boolean;
		},
		row,
		calls,
		restore,
	};
}

test("tool-rows: probePatches passes on every installed Pi target", () => {
	const result = probePatches();
	assert.equal(result.skill.ok, true);
	assert.equal(result.thinking.ok, true);
	assert.equal(result.tool.ok, true);
	assert.deepEqual(probe(), []);
});

test("tool-rows: one missing method disables only its own patch and restore clears the slot", () => {
	const skill = { updateDisplay() {}, setExpanded() {} };
	const thinking = {
		render() {
			return [];
		},
		handleMouse() {
			return undefined;
		},
		setHideThinkingBlock() {},
	};
	const tool = {
		render() {
			return [];
		},
		handleMouse() {
			return undefined;
		},
	};
	const targets = { skill, thinking, tool } as unknown as PatchTargets;
	const originalSkill = skill.updateDisplay;
	const originalThinking = thinking.render;
	const originalTool = tool.render;

	const probed = probePatches(targets);
	assert.equal(probed.skill.ok, true);
	assert.equal(probed.thinking.ok, true);
	assert.equal(probed.tool.ok, false);
	assert.deepEqual(
		probed.tool.problems.map((problem) => problem.id),
		["ToolExecutionComponent.setExpanded"],
	);

	const restore = install({ targets, onFallback() {} });
	try {
		assert.notEqual(skill.updateDisplay, originalSkill);
		assert.notEqual(thinking.render, originalThinking);
		assert.equal(tool.render, originalTool);
		assert.ok("__piDevToolRunsPatches" in globalThis);
	} finally {
		restore();
	}

	assert.equal(skill.updateDisplay, originalSkill);
	assert.equal(thinking.render, originalThinking);
	assert.equal(tool.render, originalTool);
	assert.equal("__piDevToolRunsPatches" in globalThis, false);
});

test("tool-rows: restore on real Pi targets removes the global patch slot", () => {
	const restore = install({ onFallback() {} });
	try {
		assert.ok("__piDevToolRunsPatches" in globalThis);
	} finally {
		restore();
	}
	assert.equal("__piDevToolRunsPatches" in globalThis, false);
});

test("tool-rows: planDetail keeps exact width for framed, narrow, and image results", () => {
	const text = ["", "first line", "日本語の長いテキストと emoji 🚀 tail", "last line", ""];
	for (const width of [8, 12, 40, 80]) {
		const layout = planDetail(text, width, { toolName: "bash", theme: styledTheme, hasHeader: true });
		assert.equal(layout.framed, width >= 12, `framed at width ${width}`);
		for (const line of layout.lines) assert.equal(visibleWidth(line), width, `text line at width ${width}`);
	}

	const image = ["\x1b_Ga=T,f=100,q=2,C=1,c=28,r=5;AAAA\x1b\\", "caption"];
	for (const width of [8, 12, 40, 80]) {
		const layout = planDetail(image, width, { toolName: "read", theme: styledTheme, hasHeader: true });
		assert.equal(layout.framed, false, `image unframed at width ${width}`);
		for (const line of layout.lines) assert.equal(visibleWidth(line), width, `image line at width ${width}`);
	}
});

test("tool-rows: planDetail hit rows match framed and unframed geometry", () => {
	const lines = ["alpha", "beta", "gamma"];
	for (const width of [8, 40]) {
		const layout = planDetail(lines, width, { toolName: "bash", hasHeader: true });
		assert.equal(layout.hitRows.find((row) => row.kind === "header")?.y, 0);
		const content = layout.hitRows.filter((row) => row.kind === "content");
		assert.deepEqual(
			content.map((row) => row.innerY),
			[0, 1, 2],
		);
		assert.equal(content[0].y, layout.innerTop);
		if (layout.framed) {
			assert.equal(layout.innerTop, 2);
			assert.equal(layout.innerX, DETAIL_INDENT);
			assert.equal(layout.innerWidth, width - DETAIL_INDENT);
			assert.ok(layout.lines[1].includes("alpha"));
		} else {
			assert.equal(layout.innerTop, 1);
			assert.equal(layout.innerX, 0);
			assert.equal(layout.innerWidth, width);
			assert.ok(layout.lines[0].includes("alpha"));
		}
	}
});

test("tool-rows: planDetail budgets a 400-line result to head 20 plus expand row plus tail 10", () => {
	const lines = Array.from({ length: 400 }, (_, index) => `line-${index + 1}`);
	const layout = planDetail(lines, 80, { toolName: "bash", hasHeader: true });
	assert.equal(layout.truncated, true);
	assert.equal(layout.totalLines, 400);
	assert.equal(layout.innerHeight, 31);
	assert.equal(layout.lines.length, 33);
	assert.ok(layout.expandRow !== undefined);
	assert.ok(
		layout.lines[layout.expandRow - 1].includes("⋯ 370 lines hidden — click to expand all"),
		"expand hint sits between head and tail",
	);
	const content = layout.hitRows.filter((row) => row.kind === "content");
	assert.equal(content.length, 30);
	assert.deepEqual(
		content.slice(0, 20).map((row) => row.innerY),
		Array.from({ length: 20 }, (_, index) => index),
	);
	assert.deepEqual(
		content.slice(20).map((row) => row.innerY),
		Array.from({ length: 10 }, (_, index) => 390 + index),
	);

	const expanded = planDetail(lines, 80, { toolName: "bash", hasHeader: true, showAll: true });
	assert.equal(expanded.truncated, false);
	assert.equal(expanded.innerHeight, 400);
	assert.equal(expanded.expandRow, undefined);
});

test("tool-rows: compactToolMouse consumes layout geometry for framed, image, and narrow results", () => {
	const cases = [
		{ name: "framed", width: 40, lines: ["alpha", "beta", "gamma"], framed: true },
		{
			name: "image",
			width: 40,
			lines: ["\x1b_Ga=T,f=100,q=2,C=1,c=28,r=5;AAAA\x1b\\", "caption"],
			framed: false,
			hasImage: true,
		},
		{ name: "narrow", width: 8, lines: ["alpha", "beta", "gamma"], framed: false },
	];
	for (const item of cases) {
		const result = "hasImage" in item ? { content: [{ type: "image" }] } : undefined;
		const harness = makeToolHarness(item.lines, { result });
		try {
			const rendered = harness.tool.render(item.width);
			for (const line of rendered) assert.equal(visibleWidth(line), item.width, item.name);
			const layout = harness.row.layout;
			assert.ok(layout, `${item.name} layout stored on row`);
			assert.equal(layout.framed, item.framed, item.name);
			if (item.framed) assert.equal(harness.calls.renderWidths.at(-1), item.width - DETAIL_INDENT);
			else assert.equal(harness.calls.renderWidths.at(-1), item.width);

			const hit = layout.hitRows.find((row) => row.kind === "content");
			assert.ok(hit, `${item.name} content row`);
			const event = mouseEvent({
				x: layout.innerX + 2,
				y: hit.y,
				width: item.width,
				height: rendered.length,
			});
			const result = harness.tool.handleMouse(event);
			assert.equal(result?.handled, true, `${item.name} content click handled`);
			const forwarded = harness.calls.mouse.at(-1);
			assert.ok(forwarded, `${item.name} content click forwarded`);
			assert.equal(forwarded.x, 2, `${item.name} inner x offset`);
			assert.equal(forwarded.y, hit.innerY, `${item.name} inner y`);
			assert.equal(forwarded.width, layout.innerWidth, `${item.name} inner width`);
			assert.equal(forwarded.height, layout.innerHeight, `${item.name} inner height`);

			const collapse = harness.tool.handleMouse(
				mouseEvent({ x: layout.innerX + 2, y: 0, width: item.width, height: rendered.length }),
			);
			assert.equal(collapse?.handled, true, `${item.name} header click collapses`);
			assert.equal(harness.tool.expanded, false, `${item.name} expanded state toggled`);
		} finally {
			harness.restore();
			toolDetailOverride.clear();
		}
	}
});

test("tool-rows: clicking expandRow or wheeling a truncated detail toggles full expansion", () => {
	const lines = Array.from({ length: 400 }, (_, index) => `line-${index + 1}`);
	const harness = makeToolHarness(lines);
	try {
		const width = 80;
		const firstRender = harness.tool.render(width);
		let layout = harness.row.layout;
		assert.ok(layout?.truncated);
		assert.ok(layout.expandRow !== undefined);
		assert.equal(firstRender.length, 1 + 33);
		assert.ok(firstRender[layout.expandRow].includes("370 lines hidden — click to expand all"));

		const clicked = harness.tool.handleMouse(
			mouseEvent({ x: 10, y: layout.expandRow, width, height: firstRender.length }),
		);
		assert.equal(clicked?.handled, true);
		assert.equal(harness.calls.mouse.length, 0, "expand click is not forwarded inside");
		assert.equal(harness.row.showAll, true);

		const fullRender = harness.tool.render(width);
		layout = harness.row.layout;
		assert.ok(layout);
		assert.equal(layout.truncated, false);
		assert.equal(layout.expandRow, undefined);
		assert.equal(fullRender.length, 1 + 1 + 400 + 1);

		harness.row.showAll = false;
		harness.tool.render(width);
		layout = harness.row.layout;
		assert.ok(layout?.truncated);
		const wheeled = harness.tool.handleMouse(
			mouseEvent({
				type: "wheel",
				button: "none",
				wheelDelta: -3,
				x: layout.innerX + 2,
				y: layout.innerTop + 4,
				width,
				height: 34,
			}),
		);
		assert.equal(wheeled?.handled, true);
		assert.equal(harness.row.showAll, true);
	} finally {
		harness.restore();
		toolDetailOverride.clear();
	}
});

function toolResult(text: string, details?: unknown): ToolResult {
	return { content: [{ type: "text", text }], details } as unknown as ToolResult;
}

test("tool-rows: resultSummary produces terse micro-result summaries", () => {
	const patch = [
		"--- a/file.ts",
		"+++ b/file.ts",
		"@@ -1,4 +1,40 @@",
		...Array.from({ length: 38 }, (_, index) => `+added ${index}`),
		...Array.from({ length: 4 }, (_, index) => `-removed ${index}`),
	].join("\n");
	assert.equal(resultSummary("edit", toolResult("ok", { patch })), "+38 −4");
	assert.equal(resultSummary("write", toolResult("ok", { diff: "+one\n+two\n-three\n" })), "+2 −1");
	assert.equal(
		resultSummary("grep", toolResult("src/a.ts:1:foo\nsrc/a.ts:2:bar\nsrc/b.ts:5:foo")),
		"3 matches",
	);
	assert.equal(resultSummary("grep", toolResult("No matches found")), "0 matches");
	assert.equal(resultSummary("search", toolResult("one\ntwo")), "2 matches");
	const files = Array.from({ length: 12 }, (_, index) => `src/file-${index}.ts`).join("\n");
	assert.equal(resultSummary("find", toolResult(files)), "12 files");
	assert.equal(resultSummary("find", toolResult("No files found matching pattern")), "0 files");
	assert.equal(resultSummary("bash", toolResult("one\ntwo\nthree")), "3 lines");
	assert.equal(resultSummary("bash", toolResult("boom\n\nCommand exited with code 2")), "exit 2");
	assert.equal(resultSummary("bash", toolResult("failed", { exit_code: 7 })), "exit 7");
	assert.equal(resultSummary("bash", toolResult("ok")), "");
});

test("tool-rows: renderCompactResult appends the micro summary to the compact row", () => {
	const rendererState: Record<string, unknown> = {};
	const args = { path: "file.ts" };
	const context = {
		args,
		toolCallId: "tc-summary",
		state: rendererState,
		outputPad: 1,
		isError: false,
		isPartial: false,
		durationMs: 20,
	} as unknown as CallContext;
	renderCompactCall("edit", args, plainTheme, context);
	const patch = ["+++ b/file.ts", ...Array.from({ length: 38 }, (_, i) => `+${i}`), ...Array.from({ length: 4 }, (_, i) => `-${i}`)].join("\n");
	renderCompactResult(
		"edit",
		toolResult("ok", { patch }),
		{ expanded: false, isPartial: false },
		plainTheme,
		context as unknown as ResultContext,
	);
	const row = rendererState.__toolRuns as RowState;
	assert.ok(row.compactParts?.suffix.includes("+38 −4"));
	const line = compactToolLines(row, 80, 1)[0] ?? "";
	assert.equal(visibleWidth(line), 80);
	assert.ok(line.includes("+38 −4"));
});

test("tool-rows: render.ts has no runtime imports of Pi UI classes", () => {
	const source = readFileSync(fileURLToPath(new URL("../extensions/tool-rows/render.ts", import.meta.url)), "utf8");
	const banned = new Set([
		"AssistantMessageComponent",
		"ToolExecutionComponent",
		"SkillInvocationMessageComponent",
		"Container",
		"Text",
		"Box",
		"Image",
		"Markdown",
	]);
	for (const match of source.matchAll(/import\s+([\s\S]*?)\s+from\s+["'](@earendil-works\/pi-[^"']+)["']/g)) {
		const clause = match[1];
		const specifier = match[2];
		if (clause.trimStart().startsWith("type ")) continue;
		assert.notEqual(specifier, "@earendil-works/pi-coding-agent", "render.ts imports pi-coding-agent at runtime");
		const names = clause
			.replace(/^\{|\}$/g, "")
			.split(",")
			.map((part) => part.trim())
			.filter((part) => part.length > 0 && !part.startsWith("type "));
		for (const name of names) {
			const imported = name.split(/\s+as\s+/)[0];
			assert.equal(banned.has(imported), false, `render.ts imports UI class ${imported} at runtime`);
		}
	}
});
