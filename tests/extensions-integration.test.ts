import test from "node:test";
import assert from "node:assert/strict";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isProjectCommand, parseLsof, parseNetstat, parseSs } from "../extensions/servers/index.ts";
import { sumUsage } from "../extensions/footer/index.ts";
import { readSessionStateFromBranch } from "../extensions/shared/session-state.ts";
import { resolveToolExpanded, skillFromReadPath, toggleToolDetail, toolDetailOverride } from "../extensions/tool-rows/render.ts";
import { type AgentResult, batchConcurrency, creditUsage, usageRecords } from "../extensions/subagent/runner.ts";
import { isChatModel } from "../extensions/subagent/ui.ts";
import { Image, resetCapabilitiesCache, setCapabilities, visibleWidth } from "@earendil-works/pi-tui";
import { extractPrintableInput, formatCells } from "../extensions/shared/menu.ts";
import { isPrintable } from "../extensions/shared/ui.ts";
import {
	type PreviewBlock,
	joinPreviewRow,
	kittyColumns,
	packPreviewRows,
} from "../extensions/image-paste/index.ts";

test("servers: parseSs captures multiple PIDs per socket and ignores unowned LISTEN lines", () => {
	const ss = [
		"State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process",
		'LISTEN 0      511    127.0.0.1:3000     0.0.0.0:*         users:(("node",pid=101,fd=20),("node",pid=102,fd=20))',
		"LISTEN 0      128    0.0.0.0:22         0.0.0.0:*",
	].join("\n");
	assert.deepEqual(parseSs(ss), [
		{ pid: 101, port: 3000, name: "node" },
		{ pid: 102, port: 3000, name: "node" },
	]);
	// Root-only LISTEN lines without users:(...) return [] rather than null fallback.
	assert.deepEqual(parseSs("LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\n"), []);
});

test("servers: parseLsof and parseNetstat parse standard output", () => {
	const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\nnode 4321 me 22u IPv4 0x1 0t0 TCP 127.0.0.1:5173 (LISTEN)\n";
	assert.deepEqual(parseLsof(lsof), [{ pid: 4321, port: 5173, name: "node" }]);

	const netstat = "tcp 0 0 127.0.0.1:8000 0.0.0.0:* LISTEN 999/uvicorn\n";
	assert.deepEqual(parseNetstat(netstat), [{ pid: 999, port: 8000, name: "uvicorn" }]);
});

test("servers: isProjectCommand respects path boundaries", () => {
	assert.equal(isProjectCommand("/home/me/app", "node /home/me/app/server.js"), true);
	assert.equal(isProjectCommand("/home/me/app", "node /home/me/app"), true);
	assert.equal(isProjectCommand("/home/me/app", "node /home/me/app-v2/server.js"), false);
	assert.equal(isProjectCommand("/home/me/app", "node /home/me/my-app/server.js"), false);
});

test("tool-rows: skillFromReadPath handles Unix, Windows, and rejects bare/non-skill files", () => {
	assert.equal(skillFromReadPath("read", { path: "/home/me/.agents/skills/planning/SKILL.md" }), "planning");
	assert.equal(skillFromReadPath("read", { path: "C:\\skills\\testing\\SKILL.md" }), "testing");
	assert.equal(skillFromReadPath("read", { path: "SKILL.md" }), undefined);
	assert.equal(skillFromReadPath("read", { path: "notes-SKILL.md" }), undefined);
	assert.equal(skillFromReadPath("write", { path: "/skills/planning/SKILL.md" }), undefined);
});

test("tool-rows: ctrl+o and per-row click overrides compose cleanly", () => {
	toolDetailOverride.clear();
	assert.equal(resolveToolExpanded("tc-1", false), false);
	assert.equal(resolveToolExpanded("tc-1", true), true);

	toggleToolDetail("tc-1", false);
	assert.equal(resolveToolExpanded("tc-1", false), true);

	// Clearing override restores global ctrl+o control.
	toolDetailOverride.delete("tc-1");
	assert.equal(resolveToolExpanded("tc-1", false), false);
	assert.equal(resolveToolExpanded("tc-1", true), true);
});

function codemodeEntry(calls: Array<{ id: string; args: string }>, toolCallId = "cm-1") {
	return {
		type: "message",
		message: {
			role: "toolResult",
			toolCallId,
			toolName: "codemode",
			details: { calls: calls.map((call) => ({ ...call, name: "todo", status: "ok" })) },
		},
	};
}

test("session-state: replays legacy pi-dev entries and codemode nested todo calls", () => {
	const branch = [
		{ type: "custom", customType: "pi-dev-permissions", data: { mode: "ask" } },
		codemodeEntry([
			{ id: "c1", args: JSON.stringify({ action: "add", text: "From codemode" }) },
			{ id: "c2", args: JSON.stringify({ action: "start", id: 1 }) },
		]),
	];
	const state = readSessionStateFromBranch(branch);
	assert.equal(state.permissionMode, "ask");
	assert.deepEqual(
		state.todos.map((todo) => [todo.id, todo.text, todo.status]),
		[[1, "From codemode", "in_progress"]],
	);
	assert.equal(state.nextTodoId, 2);
});

test("session-state: a journal event covers its own codemode call once", () => {
	const branch = [
		{ type: "custom", customType: "pi-todos", data: { version: 2, event: { action: "add", items: [{ text: "Journaled", phase: "Tasks" }] } } },
		{
			type: "custom",
			customType: "pi-todos",
			data: {
				version: 2,
				event: { action: "add", items: [{ text: "From codemode", phase: "Tasks" }] },
				toolCallId: "cm-1/1",
			},
		},
		codemodeEntry([{ id: "cm-1/1", args: JSON.stringify({ action: "add", text: "From codemode" }) }]),
	];
	const state = readSessionStateFromBranch(branch);
	assert.deepEqual(
		state.todos.map((todo) => todo.text),
		["Journaled", "From codemode"],
	);
});

test("subagent: batchConcurrency runs up to 4 readers in parallel and serializes any writer batch", () => {
	assert.equal(
		batchConcurrency([
			{ agent: "scout", task: "a" },
			{ agent: "scout", task: "b" },
			{ agent: "planner", task: "c" },
			{ agent: "reviewer", task: "d" },
		]),
		4,
	);
	assert.equal(
		batchConcurrency([
			{ agent: "scout", task: "a" },
			{ agent: "worker", task: "b" },
		]),
		1,
	);
});

test("shared/menu: extractPrintableInput unwraps bracketed paste and drops raw escapes", () => {
	assert.equal(extractPrintableInput("\x1b[200~claude-sonnet-4\x1b[201~"), "claude-sonnet-4");
	assert.equal(extractPrintableInput("\x1b[A"), "");
	assert.equal(extractPrintableInput("gpt-5"), "gpt-5");
});

test("shared/menu: formatCells distributes width across multiple flex columns without resetting bg", () => {
	const line = formatCells(["alpha-very-long", "beta-very-long"], [0, 0], 22);
	assert.equal(visibleWidth(line), 22);
	assert.ok(line.includes("alpha-"));
	assert.ok(line.includes("beta-"));
	assert.equal(line.includes("\x1b[0m"), false);
});

function assistantEntry(usage: Record<string, unknown>, durationMs?: number): SessionEntry {
	return { type: "message", message: { role: "assistant", usage, durationMs } } as unknown as SessionEntry;
}

function usageEntry(usage: Record<string, unknown>, kind = "subagent"): SessionEntry {
	return { type: "usage", kind, provider: "p", model: "m", usage } as unknown as SessionEntry;
}

test("footer: sumUsage counts assistant, tool-result, appended, and compaction usage", () => {
	const entries = [
		assistantEntry({ input: 100, output: 20, cacheRead: 300, cacheWrite: 0, cost: { total: 0.01 } }, 1000),
		{
			type: "message",
			message: {
				role: "toolResult",
				usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0.005 } },
			},
		} as unknown as SessionEntry,
		usageEntry({ input: 0, output: 0, cacheRead: 1000, cacheWrite: 0, totalTokens: 1000, cost: { total: 0.02 } }),
		{
			type: "compaction",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.003 } },
		} as unknown as SessionEntry,
	];

	const usage = sumUsage(entries);
	assert.ok(Math.abs(usage.cost - 0.038) < 1e-9, `cost ${usage.cost}`);
	assert.equal(usage.input, 150);
	assert.equal(usage.output, 30);
	assert.equal(usage.cacheRead, 1300);
	assert.equal(usage.cacheWrite, 0);
	// Cache hit rate comes from assistant turns only, so appended cache-warm usage cannot fake it.
	assert.equal(usage.cacheHitRate, 75);
	assert.equal(usage.rate, 20);
});

test("footer: cache-warm usage entries never set the cache hit badge", () => {
	const usage = sumUsage([
		usageEntry({ input: 0, output: 0, cacheRead: 500, cacheWrite: 0, totalTokens: 500, cost: { total: 0.01 } }, "cache_warm"),
	]);
	assert.equal(usage.cacheHitRate, undefined);
	assert.equal(usage.cost, 0.01);
	assert.equal(usage.cacheRead, 500);
});

function agentResult(overrides: Partial<AgentResult> = {}): AgentResult {
	return {
		agent: "scout",
		model: "openrouter/foo",
		task: "t",
		status: "completed",
		output: "",
		error: undefined,
		toolCalls: 0,
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.25 },
		durationMs: 1000,
		exitCode: 0,
		...overrides,
	};
}

test("subagent: usageRecords attributes the child's own provider and model", () => {
	const [first] = usageRecords(
		[agentResult({ provider: "anthropic", responseModel: "claude-sonnet-4-5" })],
		undefined,
	);
	assert.equal(first.record.kind, "subagent");
	assert.equal(first.record.provider, "anthropic");
	assert.equal(first.record.model, "claude-sonnet-4-5");
	assert.equal(first.record.note, "scout");
	assert.equal(first.record.usage.input, 10);
	assert.equal(first.record.usage.output, 5);
	assert.equal(first.record.usage.cost.total, 0.25);

	// No message metadata: fall back to the configured provider/model string.
	const [configured] = usageRecords([agentResult()], undefined);
	assert.equal(configured.record.provider, "openrouter");
	assert.equal(configured.record.model, "foo");

	// No configured model either: use the parent's model.
	const [inherited] = usageRecords([agentResult({ model: undefined })], { provider: "p", model: "m" });
	assert.equal(inherited.record.provider, "p");
	assert.equal(inherited.record.model, "m");
});

test("subagent: usageRecords skips free runs and records with no attribution", () => {
	const free = agentResult({ usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } });
	const unattributed = agentResult({ model: undefined });
	assert.deepEqual(usageRecords([free, unattributed], undefined), []);
});

test("shared/ui: isPrintable accepts kitty CSI-u and modifyOtherKeys printable keys", () => {
	assert.equal(isPrintable("k", "k"), true);
	assert.equal(isPrintable("\x1b[107u", "k"), true);
	assert.equal(isPrintable("\x1b[97:65;2u", "A"), true);
	assert.equal(isPrintable("\x1b[27;2;65~", "A"), true);
	assert.equal(isPrintable("\x1b[32u", " "), true);
	// Control and navigation keys must not read as text.
	assert.equal(isPrintable("\x1b[107;5u", "k"), false);
	assert.equal(isPrintable("\x1b[1;5A", "A"), false);
	assert.equal(isPrintable("\x1b[A", "A"), false);
	assert.equal(isPrintable("\x1b[27;5;97~", "a"), false);
});

test("shared/menu: extractPrintableInput decodes CSI-u text instead of dropping it", () => {
	assert.equal(extractPrintableInput("\x1b[97u"), "a");
	assert.equal(extractPrintableInput("\x1b[97:65;2u"), "A");
	assert.equal(extractPrintableInput("\x1b[27;2;65~"), "A");
	assert.equal(extractPrintableInput("\x1b[107;5u"), "");
});

test("footer: branch summary usage counts like compaction usage", () => {
	const usage = sumUsage([
		{
			type: "branch_summary",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.004 } },
		} as unknown as SessionEntry,
	]);
	assert.equal(usage.cost, 0.004);
});

test("subagent: usageRecords keeps optional token splits for pi.appendUsage", () => {
	const [first] = usageRecords(
		[
			agentResult({
				provider: "anthropic",
				responseModel: "claude-sonnet-4-5",
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 100,
					cacheWrite1h: 80,
					reasoning: 3,
					imageOutput: 0,
					cost: 0.25,
				},
			}),
		],
		undefined,
	);
	assert.equal(first.record.usage.cacheWrite1h, 80);
	assert.equal(first.record.usage.reasoning, 3);
	assert.equal(first.record.usage.imageOutput, 0);
});

test("subagent: creditUsage credits every attributed result", () => {
	const written: string[] = [];
	const results = [agentResult({ agent: "scout" }), agentResult({ agent: "planner" })];
	const credited = creditUsage(
		results,
		(record) => written.push(`${record.note}:${record.provider}/${record.model}`),
		undefined,
	);
	assert.equal(credited.length, 2);
	assert.deepEqual(written, ["scout:openrouter/foo", "planner:openrouter/foo"]);
	assert.deepEqual(
		credited.map((item) => item.result),
		results,
	);
});

test("subagent: creditUsage stops at the first failure so uncredited results keep tool usage", () => {
	const written: string[] = [];
	const results = [agentResult({ agent: "scout" }), agentResult({ agent: "planner" })];
	const credited = creditUsage(
		results,
		(record) => {
			if (written.length === 1) throw new Error("stale extension runtime");
			written.push(record.note);
		},
		undefined,
	);
	assert.equal(credited.length, 1);
	assert.equal(credited[0]?.result, results[0]);
	assert.deepEqual(written, ["scout"]);
});

test("subagent: isChatModel rejects image and classifier models", () => {
	assert.equal(isChatModel({ type: undefined, provider: "p", id: "m" } as never), true);
	assert.equal(isChatModel({ type: "chat", provider: "p", id: "m" } as never), true);
	assert.equal(isChatModel({ type: "image", provider: "p", id: "m" } as never), false);
	assert.equal(isChatModel({ type: "classifier", provider: "p", id: "m" } as never), false);
});

function previewBlock(label: string, imageLines: string[], width: number): PreviewBlock {
	return { label, imageLines, width, kitty: kittyColumns(imageLines[0] ?? "") !== undefined };
}

test("image-paste: kittyColumns reads the c= control from a graphics command", () => {
	assert.equal(kittyColumns("\x1b_Ga=T,f=100,q=2,C=1,c=28,r=5;AAAA\x1b\\"), 28);
	assert.equal(kittyColumns("plain text"), undefined);
	assert.equal(kittyColumns("\x1b_Ga=T,f=100;AAAA\x1b\\"), undefined);
	assert.equal(kittyColumns("\x1b]1337;File=;width=20:AAAA\x07"), undefined);
});

test("image-paste: packPreviewRows puts pasted previews side by side when they fit", () => {
	assert.deepEqual(packPreviewRows([{ width: 28 }, { width: 28 }], 100), [[0, 1]]);
	assert.deepEqual(packPreviewRows([{ width: 48 }, { width: 48 }], 90), [[0], [1]]);
	assert.deepEqual(packPreviewRows([{ width: 40 }, { width: 40 }, { width: 40 }], 100), [[0, 1], [2]]);
	assert.deepEqual(packPreviewRows([{ width: 30 }, { width: 30 }, { width: 30 }], 100), [[0, 1, 2]]);
	assert.deepEqual(packPreviewRows([], 80), []);
});

test("image-paste: joinPreviewRow places Kitty images on one line with a cursor move", () => {
	const seqA = "\x1b_Ga=T,f=100,q=2,C=1,c=4,r=2;AAAA\x1b\\";
	const seqB = "\x1b_Ga=T,f=100,q=2,C=1,c=4,r=2;BBBB\x1b\\";
	const lines = joinPreviewRow([
		previewBlock(" [1]  ", [seqA, ""], 6),
		previewBlock(" [2]   ", [seqB, ""], 7),
	]);
	assert.equal(lines.length, 3);
	assert.ok(lines[1]?.includes(seqA) && lines[1]?.includes(seqB), "both images share the image row");
	assert.ok(lines[1]?.includes("\x1b[8C"), "cursor moves past the first column and the gap");
	assert.equal(lines[1]?.startsWith(seqA), true);
	assert.ok(lines[1]?.endsWith(seqB));
	assert.equal(lines[2]?.trim(), "");
});

test("image-paste: joinPreviewRow pads text previews so columns line up", () => {
	const lines = joinPreviewRow([
		previewBlock("A   ", ["img ", "img2"], 4),
		previewBlock("B  ", ["x  "], 3),
	]);
	assert.deepEqual(lines, ["A     B  ", "img   x  ", "img2     "]);
});

test("image-paste: a real Kitty render packs side by side with the parsed column width", () => {
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
	try {
		const png =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
		const image = new Image(png, "image/png", { fallbackColor: (value) => value }, { maxWidthCells: 20, maxHeightCells: 4 });
		const lines = [...image.render(100)];
		const columns = kittyColumns(lines[0] ?? "");
		assert.ok(columns !== undefined && columns > 0, "render encodes c=");
		const row = joinPreviewRow([previewBlock(" [1] ", lines, columns!), previewBlock(" [2] ", lines, columns!)]);
		assert.ok(row[1]?.includes(`\x1b[${columns + 2}C`));
		assert.equal(row[1]?.split("\x1b_G").length, 3, "one graphics command per image");
	} finally {
		resetCapabilitiesCache();
	}
});
