import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, sep } from "node:path";
import {
	type Checkpoint,
	type CheckpointJournal,
	type CheckpointKind,
	readSessionState,
	saveCheckpoint,
	saveCheckpointJournal,
} from "../shared/session-state.ts";
import { formatDuration, showPanel } from "../shared/ui.ts";
import {
	captureCheckpoint,
	checkpointCompletions,
	deleteCheckpoint,
	describeDrift,
	findCheckpoint,
	listCheckpointRefs,
	parseRewindArgs,
	readHead,
	recordRewind,
	restoreCheckpoint,
	stepBack,
	stepForward,
} from "./checkpoints.ts";
import { type DoctorStatus, runDoctor } from "./doctor.ts";
import { buildRecap } from "./recap.ts";

let checkpoints: Checkpoint[] = [];
let journal: CheckpointJournal = { undo: [], redo: [] };
let agentStartedAt: number | undefined;

function restoreCheckpoints(ctx: ExtensionContext): void {
	const state = readSessionState(ctx);
	checkpoints = state.checkpoints.filter((checkpoint) => checkpoint.kind !== "journal");
	journal = state.journal;
}

function currentEntryId(ctx: ExtensionContext): string | undefined {
	const last = ctx.sessionManager.getBranch().at(-1);
	return last && typeof last.id === "string" ? last.id : undefined;
}

async function git(pi: ExtensionAPI, ctx: ExtensionContext, args: string[], timeout = 15_000) {
	return pi.exec("git", args, { cwd: ctx.cwd, timeout });
}

function addBlock(lines: string[], text: string, style: (line: string) => string): void {
	for (const line of text.trim().split("\n")) {
		if (line.trim()) lines.push(`  ${style(line)}`);
	}
}

export function sanitizeOsc(value: string, maxLen: number): string {
	const clean = value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
	return Array.from(clean).slice(0, Math.max(0, maxLen)).join("");
}

function writeOsc(sequence: string): void {
	if (process.env.TMUX) {
		const escaped = sequence.replaceAll("\x1b", "\x1b\x1b");
		process.stdout.write(`\x1bPtmux;${escaped}\x1b\\`);
	} else {
		process.stdout.write(sequence);
	}
}

function terminalNotify(title: string, body: string): void {
	const cleanTitle = sanitizeOsc(title, 60);
	const cleanBody = sanitizeOsc(body, 160);
	if (process.env.KITTY_WINDOW_ID) {
		writeOsc(`\x1b]99;i=pi-dev:d=0;${cleanTitle}\x1b\\`);
		writeOsc(`\x1b]99;i=pi-dev:p=body;${cleanBody}\x1b\\`);
	} else {
		writeOsc(`\x1b]777;notify;${cleanTitle};${cleanBody}\x07`);
	}
}

async function syncCheckpoints(ctx: ExtensionContext): Promise<void> {
	const live = await listCheckpointRefs(ctx.cwd);
	checkpoints = live.filter((checkpoint) => checkpoint.kind !== "journal");
}

async function createCheckpoint(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	label: string,
	kind: CheckpointKind = "snapshot",
): Promise<Checkpoint | undefined> {
	const entryId = currentEntryId(ctx);
	const outcome = await captureCheckpoint({
		cwd: ctx.cwd,
		label: label || "checkpoint",
		kind,
		...(entryId ? { sessionEntryId: entryId } : {}),
	});
	if (!outcome.ok) {
		const outsideRepo = outcome.reason === "Not inside a git work tree.";
		ctx.ui.notify(
			outsideRepo ? "Not inside a git work tree; checkpoint skipped." : `Checkpoint failed: ${outcome.reason}`,
			outsideRepo ? "warning" : "error",
		);
		return undefined;
	}
	const { checkpoint, changed } = outcome;
	saveCheckpoint(pi, checkpoint);
	if (checkpoint.kind !== "journal") {
		checkpoints = [...checkpoints, checkpoint].sort((a, b) => a.createdAt - b.createdAt);
	}
	ctx.ui.notify(
		`Checkpoint ${checkpoint.id} created (${checkpoint.sha.slice(0, 8)})${changed ? "" : ", working tree unchanged"}.`,
		"info",
	);
	return checkpoint;
}

async function pruneCheckpoints(ctx: ExtensionContext, args: string): Promise<void> {
	await syncCheckpoints(ctx);
	let keep = 10;
	let confirmed = false;
	for (const token of args.trim().split(/\s+/).filter(Boolean)) {
		if (token === "--yes" || token === "-y") confirmed = true;
		else if (/^\d+$/.test(token)) keep = Number(token);
		else {
			ctx.ui.notify("Usage: /checkpoints prune [keep>=0] [--yes]", "warning");
			return;
		}
	}
	if (!Number.isSafeInteger(keep) || keep < 0) {
		ctx.ui.notify("Usage: /checkpoints prune [keep>=0] [--yes]", "warning");
		return;
	}
	if (checkpoints.length <= keep) {
		ctx.ui.notify(`Nothing to prune (${checkpoints.length} checkpoint(s), keeping ${keep}).`, "info");
		return;
	}
	const toDelete = checkpoints.slice(0, checkpoints.length - keep);
	if (!confirmed) {
		if (!ctx.hasUI) {
			ctx.ui.notify(`Prune needs --yes when there is no UI: /checkpoints prune ${keep} --yes`, "error");
			return;
		}
		const ok = await ctx.ui.confirm(
			"Prune checkpoints?",
			`Delete ${toDelete.length} older checkpoint ref(s) and keep the latest ${keep}?`,
		);
		if (!ok) return;
	}
	let deleted = 0;
	for (const checkpoint of toDelete) {
		if (await deleteCheckpoint(ctx.cwd, checkpoint)) deleted++;
	}
	await syncCheckpoints(ctx);
	ctx.ui.notify(`Pruned ${deleted} checkpoint(s); ${checkpoints.length} remaining.`, "info");
}

async function checkpointPanel(ctx: ExtensionContext): Promise<void> {
	await syncCheckpoints(ctx);
	const { theme } = ctx.ui;
	const lines: string[] = [];
	if (checkpoints.length === 0) {
		lines.push(theme.fg("dim", "No checkpoints. Run /checkpoint [label] before a risky change."));
	} else {
		for (const checkpoint of checkpoints) {
			const time = new Date(checkpoint.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
			lines.push(
				`${theme.fg("accent", checkpoint.id)} ${theme.fg("muted", checkpoint.label)} ${theme.fg("dim", `${checkpoint.sha.slice(0, 8)} ${time}`)}`,
			);
		}
		lines.push(
			"",
			theme.fg("dim", "/rewind <id> [--force] [--with-session] · /undo · /redo · /checkpoints prune [keep] [--yes]"),
		);
	}
	await showPanel(ctx, "Checkpoints", lines);
}

async function restoreLegacyStash(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	target: Checkpoint,
): Promise<{ ok: true } | { ok: false; reason: string }> {
	const applied = await git(pi, ctx, ["stash", "apply", target.sha], 60_000);
	return applied.code === 0 ? { ok: true } : { ok: false, reason: applied.stderr.trim() || applied.stdout.trim() };
}

async function applyCheckpoint(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	target: Checkpoint,
): Promise<{ ok: true } | { ok: false; reason: string }> {
	const restored = await restoreCheckpoint(ctx.cwd, target);
	if (restored.ok || (target.workTree && target.indexTree)) return restored;
	return restoreLegacyStash(pi, ctx, target);
}

async function jumpSession(ctx: ExtensionCommandContext, checkpoint: Checkpoint): Promise<void> {
	if (!checkpoint.sessionEntryId) {
		ctx.ui.notify("This checkpoint records no session entry; the session branch was left alone.", "warning");
		return;
	}
	if (typeof ctx.navigateTree !== "function") {
		ctx.ui.notify("Session navigation is unavailable here; the files were restored without moving the branch.", "warning");
		return;
	}
	try {
		const result = await ctx.navigateTree(checkpoint.sessionEntryId);
		ctx.ui.notify(
			result.cancelled ? "Session jump cancelled." : `Session moved to entry ${checkpoint.sessionEntryId}.`,
			result.cancelled ? "warning" : "info",
		);
	} catch (error) {
		ctx.ui.notify(`Session jump unavailable: ${error instanceof Error ? error.message : String(error)}`, "warning");
	}
}

async function rewind(pi: ExtensionAPI, ctx: ExtensionCommandContext, args: string): Promise<void> {
	await syncCheckpoints(ctx);
	const options = parseRewindArgs(args);
	if (checkpoints.length === 0) {
		ctx.ui.notify("No checkpoints available. Run /checkpoint first.", "warning");
		return;
	}
	const target = findCheckpoint(options.query, checkpoints);
	if (!target) {
		ctx.ui.notify(
			`Unknown checkpoint "${options.query}". Known: ${checkpoints.map((checkpoint) => checkpoint.id).join(", ")}`,
			"warning",
		);
		return;
	}

	const drift = describeDrift(target, await readHead(ctx.cwd));
	if (drift && !options.force) {
		ctx.ui.notify(`Rewind refused: ${drift}. Re-run with --force to rewind across commits.`, "warning");
		return;
	}
	if (ctx.hasUI && !options.force) {
		const ok = await ctx.ui.confirm(
			"Restore checkpoint?",
			`${target.id} · ${target.label}\n\nCurrent changes are snapshotted first, so /undo brings them back.${drift ? `\n\nWarning: ${drift}.` : ""}`,
			{ blockedKind: "permission" },
		);
		if (!ok) return;
	}

	await ctx.waitForIdle();
	const previous = await captureCheckpoint({ cwd: ctx.cwd, label: `before ${target.id}`, kind: "journal" });
	if (!previous.ok) {
		ctx.ui.notify(`Could not snapshot the current state: ${previous.reason}`, "error");
		return;
	}
	const applied = await applyCheckpoint(pi, ctx, target);
	if (!applied.ok) {
		ctx.ui.notify(`Restore failed: ${applied.reason}`, "error");
		return;
	}
	journal = recordRewind(journal, previous.checkpoint);
	saveCheckpointJournal(pi, journal);
	ctx.ui.notify(`Restored ${target.id}. /undo returns to the state before this rewind.`, "info");

	if (options.withSession) await jumpSession(ctx, target);
}

async function stepJournal(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	direction: "back" | "forward",
): Promise<void> {
	const stack = direction === "back" ? journal.undo : journal.redo;
	if (stack.length === 0) {
		ctx.ui.notify(direction === "back" ? "Nothing to undo." : "Nothing to redo.", "info");
		return;
	}
	await ctx.waitForIdle();
	const current = await captureCheckpoint({
		cwd: ctx.cwd,
		label: direction === "back" ? "redo step" : "undo step",
		kind: "journal",
	});
	if (!current.ok) {
		ctx.ui.notify(`Could not snapshot the current state: ${current.reason}`, "error");
		return;
	}
	const step = direction === "back" ? stepBack(journal, current.checkpoint) : stepForward(journal, current.checkpoint);
	if (!step) return;
	const applied = await applyCheckpoint(pi, ctx, step.target);
	if (!applied.ok) {
		ctx.ui.notify(`${direction === "back" ? "Undo" : "Redo"} failed: ${applied.reason}`, "error");
		return;
	}
	journal = step.journal;
	saveCheckpointJournal(pi, journal);
	ctx.ui.notify(
		direction === "back"
			? `Undone: restored ${step.target.label}. /redo re-applies the rewind.`
			: `Redone: restored ${step.target.label}.`,
		"info",
	);
}

async function diffPanel(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	const { theme } = ctx.ui;
	const [status, unstaged, staged] = await Promise.all([
		git(pi, ctx, ["status", "--short"], 5_000),
		git(pi, ctx, ["diff", "--stat", "--no-color"], 15_000),
		git(pi, ctx, ["diff", "--cached", "--stat", "--no-color"], 15_000),
	]);
	const lines: string[] = [];
	if (status.code !== 0) {
		lines.push(theme.fg("warning", "Not inside a git work tree."));
	} else {
		lines.push(theme.fg("accent", "Status"));
		if (status.stdout.trim()) addBlock(lines, status.stdout, (line) => theme.fg("muted", line));
		else lines.push(theme.fg("dim", "  clean"));
		lines.push("", theme.fg("accent", "Unstaged"));
		if (unstaged.code !== 0) {
			lines.push(theme.fg("warning", `  ${unstaged.stderr.trim().split("\n")[0] || `git diff exited with ${unstaged.code}`}`));
		} else if (unstaged.stdout.trim()) addBlock(lines, unstaged.stdout, (line) => theme.fg("muted", line));
		else lines.push(theme.fg("dim", "  none"));
		if (staged.stdout.trim()) {
			lines.push("", theme.fg("accent", "Staged"));
			addBlock(lines, staged.stdout, (line) => theme.fg("muted", line));
		}
	}
	await showPanel(ctx, "Diff", lines);
}

async function recapPanel(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	const session = readSessionState(ctx);
	const recap = buildRecap(ctx.sessionManager.getBranch(), session.todos);
	const [status, diff] = await Promise.all([
		git(pi, ctx, ["status", "--short"], 5_000),
		git(pi, ctx, ["diff", "--stat", "--no-color", "HEAD"], 15_000),
	]);

	const { theme } = ctx.ui;
	const lines = [
		theme.fg("accent", "Session"),
		`  ${theme.fg("muted", "model")}   ${ctx.model?.id ?? "none"}`,
		`  ${theme.fg("muted", "turns")}   ${recap.userTurns} user · ${recap.assistantTurns} assistant`,
		`  ${theme.fg("muted", "time")}    ${formatDuration(Math.max(0, Date.now() - recap.startedAt))}`,
		`  ${theme.fg("muted", "usage")}   ↑${recap.input} ↓${recap.output} · $${recap.cost.toFixed(4)}`,
		`  ${theme.fg("muted", "tasks")}   ${recap.todosDone}/${recap.todosTotal} done`,
		"",
		theme.fg("accent", "Tools"),
	];
	if (recap.tools.length === 0) lines.push(theme.fg("dim", "  none"));
	for (const tool of recap.tools.slice(0, 12)) {
		lines.push(`  ${theme.fg("muted", tool.name)} ${theme.fg("dim", `×${tool.count}`)}`);
	}
	lines.push("", theme.fg("accent", "Files touched"));
	if (recap.files.length === 0) lines.push(theme.fg("dim", "  none"));
	for (const file of recap.files.slice(0, 20)) lines.push(`  ${theme.fg("muted", file)}`);
	if (recap.files.length > 20) lines.push(theme.fg("dim", `  … ${recap.files.length - 20} more`));
	if (recap.decisions.length > 0) {
		lines.push("", theme.fg("accent", "Decisions"));
		for (const decision of recap.decisions.slice(0, 8)) {
			lines.push(`  ${theme.fg("muted", decision.question)}${decision.answer ? theme.fg("dim", ` → ${decision.answer}`) : ""}`);
		}
	}
	lines.push("", theme.fg("accent", "Working tree"));
	if (status.code !== 0) lines.push(theme.fg("dim", "  not a git repository"));
	else {
		if (status.stdout.trim()) addBlock(lines, status.stdout, (line) => theme.fg("muted", line));
		else lines.push(theme.fg("dim", "  clean"));
		if (diff.code !== 0) {
			lines.push("", theme.fg("warning", diff.stderr.trim().split("\n")[0] || `git diff exited with ${diff.code}`));
		} else if (diff.stdout.trim()) {
			lines.push("");
			addBlock(lines, diff.stdout, (line) => theme.fg("dim", line));
		}
	}
	await showPanel(ctx, "Recap", lines);
}

const DOCTOR_FEATURES = (agentDir: string) => [
	{ name: "startup-panel", path: join(agentDir, "extensions", "startup-panel.ts") },
	{ name: "footer", path: join(agentDir, "extensions", "footer", "index.ts") },
	{ name: "tool-rows", path: join(agentDir, "extensions", "tool-rows", "index.ts") },
	{ name: "stream-perf", path: join(agentDir, "extensions", "stream-perf", "index.ts") },
	{ name: "todos", path: join(agentDir, "extensions", "todos", "index.ts"), expectedTools: ["todo"] },
	{
		name: "subagent",
		path: join(agentDir, "extensions", "subagent", "index.ts"),
		expectedTools: ["subagent", "subagent_cancel"],
	},
	{ name: "servers", path: join(agentDir, "extensions", "servers", "index.ts") },
	{ name: "shell-timeout", path: join(agentDir, "extensions", "shell-timeout", "index.ts") },
	{ name: "permissions", path: join(agentDir, "extensions", "permissions", "index.ts") },
	{ name: "ask-user", path: join(agentDir, "extensions", "ask-user", "index.ts"), expectedTools: ["ask_user"] },
	{
		name: "web",
		path: join(agentDir, "extensions", "web", "index.ts"),
		expectedTools: ["web_fetch", "web_fetch_many", "web_search"],
	},
	{ name: "open", path: join(agentDir, "extensions", "open", "index.ts"), expectedTools: ["open_target"] },
	{ name: "image-paste", path: join(agentDir, "extensions", "image-paste", "index.ts") },
	{ name: "workbench", path: join(agentDir, "extensions", "workbench", "index.ts") },
];

function readTextFile(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

async function doctorPanel(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	const session = readSessionState(ctx);
	const { theme } = ctx.ui;
	const agentDir = getAgentDir();
	const settings = pi.getSettings();
	const availableModels = ctx.modelRegistry.getAvailable();
	const commands = pi.getCommands();
	const gitVersion = await pi.exec("git", ["--version"], { timeout: 5_000 });
	const sessionDir = ctx.sessionManager.getSessionDir();
	const home = homedir();
	const shownDir = sessionDir === home || sessionDir.startsWith(`${home}${sep}`) ? `~${sessionDir.slice(home.length)}` : sessionDir;

	const report = runDoctor({
		agentDir,
		features: DOCTOR_FEATURES(agentDir),
		settings: { theme: settings.theme, quietStartup: settings.quietStartup },
		tools: pi.getAllTools().map((tool) => tool.name),
		promptCount: commands.filter((command) => command.source === "prompt").length,
		skillCount: commands.filter((command) => command.source === "skill").length,
		providerCount: new Set(availableModels.map((model) => model.provider)).size,
		modelCount: availableModels.length,
		sessionDir: shownDir,
		gitVersion: gitVersion.code === 0 ? gitVersion.stdout.trim() : undefined,
		exists: existsSync,
		readFile: readTextFile,
	});

	const marks: Record<DoctorStatus, string> = {
		ok: theme.fg("success", "✓"),
		warn: theme.fg("warning", "!"),
		error: theme.fg("error", "✗"),
		info: theme.fg("dim", "–"),
	};
	const details: Record<DoctorStatus, string> = {
		ok: "muted",
		warn: "warning",
		error: "error",
		info: "dim",
	};
	const lines = [theme.fg("accent", `pi dev · pi ${VERSION}`), ""];
	for (const row of report.rows) {
		lines.push(`${marks[row.status]} ${row.label} ${theme.fg(details[row.status], row.detail)}`);
	}
	lines.push(
		"",
		`${theme.fg("muted", "mode")} ${session.permissionMode} · ${theme.fg("muted", "tasks")} ${session.todos.length} · ${theme.fg("muted", "checkpoints")} ${checkpoints.length} · ${theme.fg("muted", "undo")} ${journal.undo.length}`,
	);
	await showPanel(ctx, "Doctor", lines);
}

function helpPanel(ctx: ExtensionContext): Promise<void> {
	const session = readSessionState(ctx);
	const { theme } = ctx.ui;
	const lines = [
		theme.fg("dim", "Lightweight agent workbench built from local extensions. No npm packages."),
		"",
		theme.fg("accent", "Workflow"),
		`  ${theme.fg("text", "/todos")}       interactive task manager`,
		`  ${theme.fg("text", "/recap")}       local session summary`,
		`  ${theme.fg("text", "/checkpoint")}  snapshot tracked and untracked changes`,
		`  ${theme.fg("text", "/checkpoints")} list snapshots · ${theme.fg("text", "/checkpoints prune [keep] [--yes]")}`,
		`  ${theme.fg("text", "/rewind")}      restore a snapshot by id · ${theme.fg("dim", "--force · --with-session")}`,
		`  ${theme.fg("text", "/undo")}        revert the last rewind · ${theme.fg("text", "/redo")} reapplies it`,
		`  ${theme.fg("text", "/diff")}        working-tree status, unstaged, and staged stats`,
		`  ${theme.fg("text", "/permissions")} full · ask · auto · strict`,
		`  ${theme.fg("text", "/subagents")}   subagent models · concurrency · live runs`,
		`  ${theme.fg("text", "/open")}        open a URL or path[:line[:col]] · ${theme.fg("dim", "ctrl+alt+o")}`,
		`  ${theme.fg("text", "/servers")}     inspect, probe, attach, restart, or stop local servers`,
		`  ${theme.fg("text", "/web")}         ${theme.fg("text", "/web status")} parser self-test · ${theme.fg("text", "/web debug <query>")}`,
		`  ${theme.fg("text", "/doctor")}      resource, manifest, and provider checks`,
		"",
		theme.fg("accent", "Agent tools"),
		`  ${theme.fg("text", "todo")}           plan and track multi-step work with dependencies`,
		`  ${theme.fg("text", "subagent")}       isolated sync/async delegates + git worktrees`,
		`  ${theme.fg("text", "subagent_cancel")} cancel running async subagent batches`,
		`  ${theme.fg("text", "web_search")}     parallel DDG + Bing search with RRF`,
		`  ${theme.fg("text", "web_fetch")}      pinned-IP fetch to GFM Markdown (cached)`,
		`  ${theme.fg("text", "web_fetch_many")} parallel batch URL fetch`,
		`  ${theme.fg("text", "ask_user")}       single or multi-question clarification form`,
		`  ${theme.fg("text", "open_target")}    open a URL or file with provenance checks`,
		"",
		theme.fg("accent", "Resources"),
		`  ${theme.fg("muted", "theme")} pi-dev`,
		"",
		theme.fg("dim", `${session.todos.length} tasks · permission ${session.permissionMode} · ${checkpoints.length} checkpoints`),
	];
	return showPanel(ctx, "Pi Dev", lines);
}

export default function workbench(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		restoreCheckpoints(ctx);
		await syncCheckpoints(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		restoreCheckpoints(ctx);
		await syncCheckpoints(ctx);
	});

	pi.registerCommand("pi-dev", {
		description: "Show Pi Dev features and shortcuts",
		handler: async (_args, ctx) => helpPanel(ctx),
	});

	pi.registerCommand("checkpoint", {
		description: "Snapshot tracked and untracked changes before a risky edit",
		handler: async (args, ctx) => {
			await createCheckpoint(pi, ctx, args.trim());
		},
	});

	pi.registerCommand("checkpoints", {
		description: "List git checkpoints, or prune old refs (/checkpoints prune [keep] [--yes])",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (trimmed === "prune" || trimmed.startsWith("prune ")) {
				await pruneCheckpoints(ctx, trimmed.slice("prune".length).trim());
				return;
			}
			await checkpointPanel(ctx);
		},
	});

	pi.registerCommand("rewind", {
		description: "Restore a checkpoint by id (/rewind [--to] <id|entry> [--force] [--with-session])",
		getArgumentCompletions: (prefix) => {
			const items = checkpointCompletions(prefix, checkpoints);
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => rewind(pi, ctx, args),
	});

	pi.registerCommand("undo", {
		description: "Revert the last rewind",
		handler: async (_args, ctx) => stepJournal(pi, ctx, "back"),
	});

	pi.registerCommand("redo", {
		description: "Reapply a reverted rewind",
		handler: async (_args, ctx) => stepJournal(pi, ctx, "forward"),
	});

	pi.registerCommand("diff", {
		description: "Show git status and diff stats",
		handler: async (_args, ctx) => diffPanel(pi, ctx),
	});

	pi.registerCommand("recap", {
		description: "Summarize this session locally: turns, spend, tools, files, git",
		handler: async (_args, ctx) => recapPanel(pi, ctx),
	});

	pi.registerCommand("doctor", {
		description: "Check Pi Dev resources, manifest, tools, and providers",
		handler: async (_args, ctx) => doctorPanel(pi, ctx),
	});

	pi.on("agent_start", async (_event, ctx) => {
		agentStartedAt = Date.now();
		if (process.env.PI_DEV_AUTO_CHECKPOINT !== "1") return;
		const outcome = await captureCheckpoint({ cwd: ctx.cwd, label: "auto", kind: "snapshot" });
		if (!outcome.ok) return;
		saveCheckpoint(pi, outcome.checkpoint);
		checkpoints = [...checkpoints, outcome.checkpoint].sort((a, b) => a.createdAt - b.createdAt);
	});

	pi.on("session_shutdown", async () => {
		agentStartedAt = undefined;
	});

	pi.on("agent_settled", async (event, ctx) => {
		const started = agentStartedAt;
		agentStartedAt = undefined;
		if (!started || event.aborted || ctx.mode !== "tui") return;
		if (process.env.PI_DEV_NOTIFY === "0") return;
		const elapsed = Date.now() - started;
		if (elapsed < 12_000) return;
		terminalNotify("π dev", `Ready after ${formatDuration(elapsed)} in ${basename(ctx.cwd)}`);
	});
}
