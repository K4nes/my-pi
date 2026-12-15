import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { type Checkpoint, readSessionStateFromBranch } from "../extensions/shared/session-state.ts";
import { sumUsage } from "../extensions/shared/usage.ts";
import {
	captureCheckpoint,
	checkpointCompletions,
	checkpointId,
	describeDrift,
	findCheckpoint,
	listCheckpointRefs,
	parseRewindArgs,
	readHead,
	recordRewind,
	restoreCheckpoint,
	stepBack,
	stepForward,
} from "../extensions/workbench/checkpoints.ts";
import { runDoctor } from "../extensions/workbench/doctor.ts";
import workbench, { sanitizeOsc } from "../extensions/workbench/index.ts";
import { buildRecap } from "../extensions/workbench/recap.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
	});
}

function makeRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-dev-workbench-"));
	git(dir, ["init", "-q"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	writeFileSync(join(dir, "tracked.txt"), "one\n");
	writeFileSync(join(dir, "staged.txt"), "base\n");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-qm", "init"]);
	return dir;
}

function porcelain(cwd: string): string[] {
	return git(cwd, ["status", "--porcelain"]).split("\n").filter(Boolean).sort();
}

let snapshotClock = 1_700_000_000_000;

async function snapshot(cwd: string, label: string): Promise<Checkpoint> {
	snapshotClock += 1_000;
	const outcome = await captureCheckpoint({ cwd, label, now: snapshotClock });
	assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.reason);
	return (outcome as { ok: true; checkpoint: Checkpoint }).checkpoint;
}

test("workbench: checkpoint ids stay unique inside one millisecond", () => {
	const now = 1_700_000_000_000;
	const ids = new Set(Array.from({ length: 200 }, () => checkpointId(now)));
	assert.equal(ids.size, 200);
	assert.match([...ids][0], /^cp-[0-9a-z]+-[0-9a-f]{6}$/);
	assert.notEqual(checkpointId(now, () => "000001"), checkpointId(now, () => "000002"));
});

test("workbench: a snapshot keeps tracked, staged, and untracked files with the exact split", async () => {
	const repo = makeRepo();
	try {
		writeFileSync(join(repo, "tracked.txt"), "two\n");
		writeFileSync(join(repo, "staged.txt"), "changed\n");
		git(repo, ["add", "staged.txt"]);
		writeFileSync(join(repo, "untracked.txt"), "new\n");
		const first = await snapshot(repo, "first");

		writeFileSync(join(repo, "tracked.txt"), "three\n");
		git(repo, ["add", "tracked.txt"]);
		rmSync(join(repo, "untracked.txt"));
		writeFileSync(join(repo, "fresh.txt"), "later\n");
		await snapshot(repo, "second");

		const restored = await restoreCheckpoint(repo, first);
		assert.deepEqual(restored, { ok: true });

		assert.equal(readFileSync(join(repo, "tracked.txt"), "utf8"), "two\n");
		assert.equal(readFileSync(join(repo, "staged.txt"), "utf8"), "changed\n");
		assert.equal(readFileSync(join(repo, "untracked.txt"), "utf8"), "new\n");
		assert.equal(existsSync(join(repo, "fresh.txt")), true, "untracked files created after the snapshot are kept");

		assert.deepEqual(git(repo, ["diff", "--name-only"]).trim().split("\n"), ["tracked.txt"]);
		assert.deepEqual(git(repo, ["diff", "--cached", "--name-only"]).trim().split("\n"), ["staged.txt"]);
		assert.deepEqual(porcelain(repo), [" M tracked.txt", "?? fresh.txt", "?? untracked.txt", "M  staged.txt"]);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("workbench: HEAD and branch drift block a rewind until it is forced", async () => {
	const repo = makeRepo();
	try {
		writeFileSync(join(repo, "tracked.txt"), "two\n");
		const checkpoint = await snapshot(repo, "before commit");
		const clean = await readHead(repo);
		assert.equal(describeDrift(checkpoint, clean), undefined);
		assert.equal(describeDrift(checkpoint, { ...clean, branch: "other" }), `checkpoint was taken on ${clean.branch} but HEAD is on other`);

		writeFileSync(join(repo, "tracked.txt"), "three\n");
		git(repo, ["commit", "-qam", "second"]);
		const moved = await readHead(repo);
		assert.match(describeDrift(checkpoint, moved) ?? "", /HEAD is/);
		assert.equal(parseRewindArgs(`${checkpoint.id} --force`).force, true);
		assert.equal(parseRewindArgs(checkpoint.id).force, false);
		assert.deepEqual(parseRewindArgs(`${checkpoint.id} --with-session`), {
			query: checkpoint.id,
			force: false,
			withSession: true,
		});
		assert.deepEqual(parseRewindArgs(`--to ${checkpoint.id} --with-session --force`), {
			query: checkpoint.id,
			force: true,
			withSession: true,
		});
		assert.equal(parseRewindArgs(`--to=${checkpoint.id}`).query, checkpoint.id);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("workbench: rewind, undo, and redo round-trip the working tree", async () => {
	const repo = makeRepo();
	try {
		writeFileSync(join(repo, "tracked.txt"), "A\n");
		const stateA = await snapshot(repo, "state A");

		writeFileSync(join(repo, "tracked.txt"), "B\n");
		git(repo, ["add", "tracked.txt"]);
		const stateB = await snapshot(repo, "state B");

		const applied = await restoreCheckpoint(repo, stateA);
		assert.deepEqual(applied, { ok: true });
		let journal = recordRewind({ undo: [], redo: [] }, stateB);
		assert.equal(readFileSync(join(repo, "tracked.txt"), "utf8"), "A\n");
		assert.deepEqual(porcelain(repo), [" M tracked.txt"]);

		const back = stepBack(journal, await snapshot(repo, "before undo"));
		assert.ok(back);
		assert.equal(back.target.id, stateB.id);
		assert.deepEqual(await restoreCheckpoint(repo, back.target), { ok: true });
		journal = back.journal;
		assert.equal(readFileSync(join(repo, "tracked.txt"), "utf8"), "B\n");
		assert.deepEqual(porcelain(repo), ["M  tracked.txt"]);

		const forward = stepForward(journal, await snapshot(repo, "before redo"));
		assert.ok(forward);
		assert.equal(forward.target.label, "before undo");
		assert.deepEqual(await restoreCheckpoint(repo, forward.target), { ok: true });
		assert.equal(readFileSync(join(repo, "tracked.txt"), "utf8"), "A\n");
		assert.deepEqual(porcelain(repo), [" M tracked.txt"]);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("workbench: /rewind, /undo, and /redo round-trip through the command wiring", async () => {
	const repo = makeRepo();
	try {
		const session = harness(repo, true);
		writeFileSync(join(repo, "tracked.txt"), "before\n");
		await session.run("checkpoint", "captured");
		const target = (await listCheckpointRefs(repo)).at(-1);
		assert.ok(target);

		writeFileSync(join(repo, "tracked.txt"), "after\n");
		await session.run("rewind", target.id);
		assert.equal(readFileSync(join(repo, "tracked.txt"), "utf8"), "before\n");

		await session.run("undo", "");
		assert.equal(readFileSync(join(repo, "tracked.txt"), "utf8"), "after\n");

		await session.run("redo", "");
		assert.equal(readFileSync(join(repo, "tracked.txt"), "utf8"), "before\n");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("workbench: checkpoints resolve by stable id and complete by id, not index", async () => {
	const repo = makeRepo();
	try {
		writeFileSync(join(repo, "tracked.txt"), "one more\n");
		const first = await snapshot(repo, "first");
		writeFileSync(join(repo, "tracked.txt"), "another\n");
		const second = await snapshot(repo, "second");

		const listed = await listCheckpointRefs(repo);
		assert.deepEqual(
			listed.map((checkpoint) => checkpoint.id),
			[first.id, second.id],
		);
		assert.equal(findCheckpoint("", listed)?.id, second.id);
		assert.equal(findCheckpoint("latest", listed)?.id, second.id);
		assert.equal(findCheckpoint(first.id, listed)?.id, first.id);
		assert.equal(findCheckpoint(first.id.slice(0, 12), listed)?.id, first.id);
		assert.equal(findCheckpoint("not-a-checkpoint", listed), undefined, "an unknown id resolves to nothing");

		const completions = checkpointCompletions("", listed);
		assert.deepEqual(
			completions.map((item) => item.value),
			[first.id, second.id],
		);
		assert.equal(completions[0]?.description, "first");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

interface Harness {
	completions: (name: string, prefix: string) => Array<{ value: string; label: string }> | null;
	notices: string[];
	run: (name: string, args: string) => Promise<void>;
}

function harness(cwd: string, hasUI: boolean, confirmResult = true): Harness {
	interface CommandDefinition {
		handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
		getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null;
	}
	const commands = new Map<string, CommandDefinition>();
	const notices: string[] = [];
	const pi = {
		on: () => {},
		registerCommand: (name: string, definition: CommandDefinition) => commands.set(name, definition),
		appendEntry: () => {},
		events: { emit: () => {} },
		exec: async () => ({ code: 0, stdout: "", stderr: "", killed: false, truncated: false }),
		getSettings: () => ({ theme: "pi-dev" }),
		getAllTools: () => [],
		getCommands: () => [],
	} as unknown as ExtensionAPI;
	const ctx = {
		cwd,
		hasUI,
		mode: hasUI ? "tui" : "print",
		ui: {
			notify: (message: string, type?: string) => notices.push(`${type ?? "info"}: ${message}`),
			confirm: async () => confirmResult,
			custom: async () => undefined,
			theme: { fg: (_role: string, text: string) => text, bold: (text: string) => text },
		},
		sessionManager: { getBranch: () => [] },
		modelRegistry: { getAvailable: () => [] },
		waitForIdle: async () => {},
		navigateTree: async () => ({ cancelled: false }),
	} as unknown as ExtensionCommandContext;

	workbench(pi);

	return {
		notices,
		completions: (name, prefix) => commands.get(name)?.getArgumentCompletions?.(prefix) ?? null,
		run: async (name, args) => {
			const command = commands.get(name);
			assert.ok(command, `command /${name} is registered`);
			await command.handler(args, ctx);
		},
	};
}

test("workbench: a headless prune refuses without --yes", async () => {
	const repo = makeRepo();
	try {
		for (const value of ["one", "two", "three"]) {
			writeFileSync(join(repo, "tracked.txt"), `${value}\n`);
			await snapshot(repo, value);
		}
		const session = harness(repo, false);

		await session.run("checkpoints", "prune 0");
		assert.equal((await listCheckpointRefs(repo)).length, 3);
		assert.match(session.notices.at(-1) ?? "", /^error: .*--yes/);

		await session.run("checkpoints", "prune 0 --yes");
		assert.equal((await listCheckpointRefs(repo)).length, 0);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("workbench: rewind completions offer stable checkpoint ids", async () => {
	const repo = makeRepo();
	try {
		writeFileSync(join(repo, "tracked.txt"), "one\n");
		const checkpoint = await snapshot(repo, "only");
		const session = harness(repo, true);
		await session.run("checkpoints", "");
		assert.deepEqual(session.completions("rewind", ""), [{ value: checkpoint.id, label: checkpoint.id, description: "only" }]);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

function assistantTurn(calls: Array<{ name: string; path: string }>, usage: Record<string, unknown>): SessionEntry {
	return {
		type: "message",
		timestamp: new Date(1_700_000_000_000).toISOString(),
		message: {
			role: "assistant",
			content: calls.map((call) => ({ type: "toolCall", name: call.name, arguments: { path: call.path } })),
			usage,
		},
	} as unknown as SessionEntry;
}

function codemodeResult(calls: Array<{ name: string; path: string; status?: string }>): SessionEntry {
	return {
		type: "message",
		timestamp: new Date(1_700_000_060_000).toISOString(),
		message: {
			role: "toolResult",
			toolCallId: "call_codemode",
			toolName: "codemode",
			details: {
				calls: calls.map((call) => ({
					name: call.name,
					status: call.status ?? "ok",
					args: JSON.stringify({ path: call.path }),
				})),
			},
		},
	} as unknown as SessionEntry;
}

test("workbench: /recap spend matches sumUsage and counts codemode edits", () => {
	const entries = [
		assistantTurn([{ name: "write", path: "src/direct.ts" }], { input: 100, output: 20, cacheRead: 300, cost: { total: 0.01 } }),
		codemodeResult([
			{ name: "edit", path: "src/codemode.ts" },
			{ name: "edit", path: "src/skipped.ts", status: "error" },
			{ name: "bash", path: "src/not-a-write.ts" },
		]),
		{
			type: "usage",
			kind: "subagent",
			provider: "p",
			model: "m",
			usage: { input: 0, output: 0, cacheRead: 1000, cost: { total: 0.02 } },
		} as unknown as SessionEntry,
		{
			type: "custom",
			customType: "pi-ask",
			data: { question: "Ship it?", answer: "Yes" },
		} as unknown as SessionEntry,
	];

	const recap = buildRecap(entries, [{ id: 1, text: "task", status: "done", phase: "Tasks" }]);
	assert.equal(recap.cost, sumUsage(entries).cost);
	assert.ok(Math.abs(recap.cost - 0.03) < 1e-9, `cost ${recap.cost}`);
	assert.equal(recap.input, 100);
	assert.equal(recap.output, 20);
	assert.deepEqual(recap.files, ["src/direct.ts", "src/codemode.ts"]);
	assert.deepEqual(recap.decisions, [{ question: "Ship it?", answer: "Yes" }]);
	assert.equal(recap.todosDone, 1);
	assert.equal(recap.todosTotal, 1);
	assert.deepEqual(recap.tools, [{ name: "codemode", count: 1 }]);
});

test("workbench: /doctor never reports a green install for an empty agent dir", () => {
	const empty = runDoctor({
		agentDir: "/agent",
		features: [
			{ name: "todos", path: "/agent/extensions/todos/index.ts", expectedTools: ["todo"] },
			{ name: "workbench", path: "/agent/extensions/workbench/index.ts" },
		],
		settings: {},
		tools: [],
		promptCount: 0,
		skillCount: 0,
		providerCount: 0,
		modelCount: 0,
		sessionDir: "/sessions",
		exists: () => false,
		readFile: () => undefined,
	});

	assert.equal(empty.ok, false);
	const extensionsRow = empty.rows.find((row) => row.label === "extensions");
	assert.equal(extensionsRow?.status, "error");
	assert.match(extensionsRow?.detail ?? "", /shared\/ is missing/);
	const toolsRow = empty.rows.find((row) => row.label === "tools");
	assert.equal(toolsRow?.status, "info", "no expected tools is not a success");
	assert.deepEqual(empty.missing, ["todos", "workbench"]);
});

test("workbench: /doctor verifies the install manifest and fails on a missing file", () => {
	const hash = (content: string) => createHash("sha256").update(content).digest("hex");
	const todosSource = "export default function todos() {}\n";
	const files = new Map<string, string>([
		["/agent/extensions/shared/session-state.ts", "shared\n"],
		["/agent/extensions/todos/index.ts", todosSource],
		["/agent/extensions/workbench/index.ts", "workbench\n"],
		["/agent/themes/pi-dev.json", "{}\n"],
	]);
	const manifest = {
		version: 1,
		installedAt: "2024-01-01T00:00:00Z",
		files: {
			"extensions/todos/index.ts": hash(todosSource),
			"extensions/workbench/index.ts": hash("workbench\n"),
		},
		folders: ["extensions/todos", "extensions/workbench"],
	};
	const input = {
		agentDir: "/agent",
		features: [
			{ name: "todos", path: "/agent/extensions/todos/index.ts", expectedTools: ["todo"] },
			{ name: "workbench", path: "/agent/extensions/workbench/index.ts" },
		],
		settings: { theme: "pi-dev" },
		tools: ["todo"],
		promptCount: 1,
		skillCount: 1,
		providerCount: 1,
		modelCount: 2,
		sessionDir: "/sessions",
		gitVersion: "git version 2.43.0",
		exists: (path: string) => files.has(path) || path === "/agent/.my-pi-manifest.json",
		readFile: (path: string) =>
			path === "/agent/.my-pi-manifest.json" ? JSON.stringify(manifest) : files.get(path),
	};

	const healthy = runDoctor(input);
	assert.equal(healthy.ok, true);
	assert.equal(healthy.manifestPresent, true);
	assert.deepEqual(healthy.manifestProblems, []);
	assert.equal(healthy.rows.find((row) => row.label === "manifest")?.status, "ok");

	const broken = runDoctor({
		...input,
		readFile: (path: string) =>
			path === "/agent/.my-pi-manifest.json"
				? JSON.stringify({ ...manifest, files: { ...manifest.files, "extensions/open/index.ts": "deadbeef" } })
				: files.get(path),
	});
	assert.equal(broken.ok, false);
	assert.equal(broken.rows.find((row) => row.label === "manifest")?.status, "error");
	assert.deepEqual(broken.manifestProblems, ["missing extensions/open/index.ts"]);
});

test("workbench: sanitizeOsc strips every control character and never splits a surrogate pair", () => {
	assert.equal(sanitizeOsc("a\x07b\x1bc\x9cd\x7fe\x00f\x1b]0;title", 100), "a b c d e f ]0;title");
	assert.equal(sanitizeOsc("hello", 3), "hel");
	assert.equal(sanitizeOsc("hello", 0), "");

	const family = "👨‍👩‍👧‍👦";
	const cut = sanitizeOsc(family.repeat(20), 5);
	assert.equal(Array.from(cut).length, 5);
	assert.equal(/(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/.test(cut), false);
	assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(family.repeat(20).slice(0, 1)), true);
});

test("workbench: session replay reads legacy checkpoints and the undo journal", () => {
	const legacy = {
		type: "custom",
		customType: "pi-dev-checkpoint",
		data: { id: "cp-legacy", label: "legacy", sha: "abc1234", ref: "refs/pi-dev/checkpoints/cp-legacy", createdAt: 1 },
	};
	const current = {
		type: "custom",
		customType: "pi-checkpoint",
		data: {
			id: "cp-current",
			label: "current",
			sha: "def5678",
			ref: "refs/pi-dev/checkpoints/cp-current",
			createdAt: 2,
			kind: "snapshot",
			base: "base-sha",
			branch: "main",
			indexTree: "index-tree",
			workTree: "work-tree",
			sessionEntryId: "entry-1"
		},
	};
	const journal = {
		type: "custom",
		customType: "pi-checkpoint-journal",
		data: { version: 1, undo: [current.data], redo: [] },
	};

	const state = readSessionStateFromBranch([legacy, current, journal]);
	assert.equal(state.checkpoints.length, 2);
	assert.equal(state.checkpoints[1]?.workTree, "work-tree");
	assert.equal(state.journal.undo.length, 1);
	assert.equal(state.journal.undo[0]?.id, "cp-current");
	assert.deepEqual(state.journal.redo, []);

	const broken = readSessionStateFromBranch([{ type: "custom", customType: "pi-checkpoint-journal", data: { version: 2 } }]);
	assert.deepEqual(broken.journal, { undo: [], redo: [] });
});
