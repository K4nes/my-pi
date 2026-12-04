import test from "node:test";
import assert from "node:assert/strict";
import { isProjectCommand, parseLsof, parseNetstat, parseSs } from "../extensions/servers/index.ts";
import { readSessionStateFromBranch } from "../extensions/shared/session-state.ts";
import { resolveToolExpanded, skillFromReadPath, toggleToolDetail, toolDetailOverride } from "../extensions/tool-rows/render.ts";
import { batchConcurrency } from "../extensions/subagent/runner.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { extractPrintableInput, formatCells } from "../extensions/shared/menu.ts";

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

test("session-state: replays legacy pi-dev entries and codemode nested todo calls", () => {
	const branch = [
		{ type: "custom", customType: "pi-dev-permissions", data: { mode: "ask" } },
		{
			type: "message",
			message: {
				role: "toolResult",
				toolName: "codemode",
				details: {
					calls: [
						{ id: "c1", name: "todo", status: "ok", args: { action: "add", text: "From codemode" } },
						{ id: "c2", name: "todo", status: "ok", args: { action: "start", id: 1 } },
					],
				},
			},
		},
	];
	const state = readSessionStateFromBranch(branch);
	assert.equal(state.permissionMode, "ask");
	assert.equal(state.todos.length, 1);
	assert.equal(state.todos[0].text, "From codemode");
	assert.equal(state.todos[0].status, "in_progress");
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
