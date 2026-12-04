import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, sep } from "node:path";
import {
	type Checkpoint,
	readSessionState,
	saveCheckpoint,
} from "../shared/session-state.ts";
import { formatDuration, showPanel } from "../shared/ui.ts";

let checkpoints: Checkpoint[] = [];
let agentStartedAt: number | undefined;

function restoreCheckpoints(ctx: ExtensionContext): void {
	checkpoints = readSessionState(ctx).checkpoints;
}

async function git(pi: ExtensionAPI, ctx: ExtensionContext, args: string[], timeout = 15_000) {
	return pi.exec("git", args, { cwd: ctx.cwd, timeout });
}

function addBlock(lines: string[], text: string, style: (line: string) => string): void {
	for (const line of text.trim().split("\n")) {
		if (line.trim()) lines.push(`  ${style(line)}`);
	}
}

function sanitizeOsc(value: string, maxLen: number): string {
	return value.replace(/[\x07\x1b;\r\n]/g, " ").slice(0, maxLen);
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

function labelFromStashSubject(subject: string): string {
	const match = /pi-dev:\s*(.+)$/.exec(subject);
	if (match?.[1]?.trim()) return match[1].trim();
	return "checkpoint";
}

function parseEntryTimestamp(raw: unknown): number | undefined {
	if (typeof raw === "number" && Number.isFinite(raw)) return raw;
	if (typeof raw === "string") {
		const parsed = Date.parse(raw);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

async function syncCheckpoints(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	const result = await git(pi, ctx, [
		"for-each-ref",
		"--format=%(refname)\t%(objectname)\t%(creatordate:unix)\t%(subject)",
		"refs/pi-dev/checkpoints",
	]);
	if (result.code !== 0) return;
	const liveRefs = new Set<string>();
	const known = new Map(checkpoints.map((checkpoint) => [checkpoint.ref, checkpoint]));
	for (const line of result.stdout.split("\n")) {
		if (!line.trim()) continue;
		const [ref, sha, created, subject = ""] = line.split("\t");
		if (!ref || !sha || !created) continue;
		liveRefs.add(ref);
		if (known.has(ref)) continue;
		const createdAt = Number(created) * 1_000;
		if (!Number.isFinite(createdAt)) continue;
		checkpoints.push({
			id: ref.split("/").pop() ?? ref,
			label: labelFromStashSubject(subject),
			sha,
			ref,
			createdAt,
		});
	}
	// Drop entries whose git ref was pruned externally.
	checkpoints = checkpoints.filter((checkpoint) => liveRefs.has(checkpoint.ref));
	checkpoints.sort((a, b) => a.createdAt - b.createdAt);
}

async function createCheckpoint(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	label: string,
): Promise<void> {
	await ctx.waitForIdle();
	const repo = await git(pi, ctx, ["rev-parse", "--is-inside-work-tree"], 5_000);
	if (repo.code !== 0 || repo.stdout.trim() !== "true") {
		ctx.ui.notify("Not inside a git work tree; checkpoint skipped.", "warning");
		return;
	}
	const created = await git(pi, ctx, ["stash", "create", label ? `pi-dev: ${label}` : "pi-dev checkpoint"]);
	const sha = created.stdout.trim();
	if (created.code !== 0) {
		ctx.ui.notify(`Could not create checkpoint: ${created.stderr.trim() || `git exited with ${created.code}`}`, "error");
		return;
	}
	if (!sha) {
		ctx.ui.notify("No tracked changes to checkpoint (untracked files are not captured).", "info");
		return;
	}
	const createdAt = Date.now();
	const id = `cp-${createdAt.toString(36)}`;
	const ref = `refs/pi-dev/checkpoints/${id}`;
	const updated = await git(pi, ctx, ["update-ref", ref, sha], 5_000);
	if (updated.code !== 0) {
		ctx.ui.notify(`Could not persist checkpoint ref: ${updated.stderr.trim()}`, "error");
		return;
	}
	const checkpoint: Checkpoint = { id, label: label || "checkpoint", sha, ref, createdAt };
	checkpoints.push(checkpoint);
	saveCheckpoint(pi, checkpoint);
	ctx.ui.notify(`Checkpoint ${id} created (${sha.slice(0, 8)}).`, "info");
}

async function pruneCheckpoints(pi: ExtensionAPI, ctx: ExtensionContext, keepRaw: string): Promise<void> {
	await syncCheckpoints(pi, ctx);
	const keep = keepRaw ? Number(keepRaw) : 10;
	if (!Number.isSafeInteger(keep) || keep < 0) {
		ctx.ui.notify("Usage: /checkpoints prune [keep>=0] (default 10)", "warning");
		return;
	}
	if (checkpoints.length <= keep) {
		ctx.ui.notify(`Nothing to prune (${checkpoints.length} checkpoint(s), keeping ${keep}).`, "info");
		return;
	}
	const toDelete = checkpoints.slice(0, checkpoints.length - keep);
	if (ctx.hasUI) {
		const ok = await ctx.ui.confirm(
			"Prune checkpoints?",
			`Delete ${toDelete.length} older checkpoint ref(s) and keep the latest ${keep}?`,
		);
		if (!ok) return;
	}
	let deleted = 0;
	for (const checkpoint of toDelete) {
		const res = await git(pi, ctx, ["update-ref", "-d", checkpoint.ref], 5_000);
		if (res.code === 0) deleted++;
	}
	await syncCheckpoints(pi, ctx);
	ctx.ui.notify(`Pruned ${deleted} checkpoint(s); ${checkpoints.length} remaining.`, "info");
}

async function checkpointPanel(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	await syncCheckpoints(pi, ctx);
	const { theme } = ctx.ui;
	const lines: string[] = [];
	if (checkpoints.length === 0) {
		lines.push(theme.fg("dim", "No checkpoints. Run /checkpoint [label] before a risky change."));
	} else {
		for (const [index, checkpoint] of checkpoints.entries()) {
			const time = new Date(checkpoint.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
			lines.push(
				`${theme.fg("dim", `[${index + 1}]`)} ${theme.fg("accent", checkpoint.sha.slice(0, 8))} ${theme.fg("muted", checkpoint.label)} ${theme.fg("dim", time)}`,
			);
		}
		lines.push("", theme.fg("dim", "/rewind <n> applies a checkpoint · /checkpoints prune [keep] cleans old refs."));
	}
	await showPanel(ctx, "Checkpoints", lines);
}

async function rewind(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	args: string,
): Promise<void> {
	await syncCheckpoints(pi, ctx);
	if (checkpoints.length === 0) {
		ctx.ui.notify("No checkpoints available.", "warning");
		return;
	}
	const raw = args.trim();
	const index = !raw || raw === "latest" ? checkpoints.length : /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
	if (!Number.isSafeInteger(index) || index < 1 || index > checkpoints.length) {
		ctx.ui.notify(`Usage: /rewind [1-${checkpoints.length}]`, "warning");
		return;
	}
	const checkpoint = checkpoints[index - 1];
	if (!ctx.hasUI) {
		ctx.ui.notify("Rewind needs interactive confirmation.", "warning");
		return;
	}
	const ok = await ctx.ui.confirm(
		"Restore checkpoint?",
		`Apply ${checkpoint.id} (${checkpoint.sha.slice(0, 8)})?\n\nCurrent tracked and untracked changes are stashed first, then the checkpoint is applied. Untracked files are not part of a checkpoint.`,
		{ blockedKind: "permission" },
	);
	if (!ok) return;

	await ctx.waitForIdle();
	const [status, beforeTop] = await Promise.all([
		git(pi, ctx, ["status", "--porcelain"], 10_000),
		git(pi, ctx, ["rev-parse", "-q", "--verify", "stash@{0}"], 5_000),
	]);
	const previousStash = beforeTop.code === 0 ? beforeTop.stdout.trim() : "";

	let preRewind: string | undefined;
	if (status.code === 0 && status.stdout.trim()) {
		const pushed = await git(
			pi,
			ctx,
			["stash", "push", "--include-untracked", "-m", `pi-dev: pre-rewind ${checkpoint.id}`],
			60_000,
		);
		if (pushed.code !== 0) {
			ctx.ui.notify(`Could not stash current changes:\n${pushed.stderr.trim()}`, "error");
			return;
		}
		const saved = await git(pi, ctx, ["rev-parse", "-q", "--verify", "stash@{0}"], 5_000);
		const afterStash = saved.code === 0 ? saved.stdout.trim() : "";
		// Only record preRewind when stash push actually created a new stash entry.
		if (afterStash && afterStash !== previousStash) {
			preRewind = afterStash;
		}
	}

	const applied = await git(pi, ctx, ["stash", "apply", checkpoint.sha], 60_000);
	if (applied.code !== 0) {
		let recovered = false;
		// Reset conflicted tracked files before restoring preRewind so stash apply succeeds cleanly.
		await git(pi, ctx, ["reset", "--hard", "HEAD"], 15_000);
		if (preRewind) {
			const restore = await git(pi, ctx, ["stash", "apply", preRewind], 60_000);
			recovered = restore.code === 0;
		}
		ctx.ui.notify(
			`Restore failed:\n${applied.stderr.trim() || applied.stdout.trim()}\n\n${
				recovered
					? "Your previous changes were restored."
					: preRewind
						? `Previous changes remain in the stash (${preRewind.slice(0, 8)}).`
						: "Working tree reset to HEAD."
			}`,
			"error",
		);
		return;
	}
	ctx.ui.notify(
		preRewind
			? `Applied checkpoint ${checkpoint.id}. Previous changes are saved in the stash (${preRewind.slice(0, 8)}).`
			: `Applied checkpoint ${checkpoint.id}.`,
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
	const branch = ctx.sessionManager.getBranch();
	const toolCounts = new Map<string, number>();
	const files = new Set<string>();
	let userTurns = 0;
	let assistantTurns = 0;
	let cost = 0;
	let input = 0;
	let output = 0;

	for (const entry of branch) {
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "user") {
			userTurns++;
			continue;
		}
		if (message.role === "toolResult") {
			toolCounts.set(message.toolName, (toolCounts.get(message.toolName) ?? 0) + 1);
			continue;
		}
		if (message.role !== "assistant") continue;
		assistantTurns++;
		cost += message.usage?.cost?.total ?? 0;
		input += message.usage?.input ?? 0;
		output += message.usage?.output ?? 0;
		for (const block of message.content) {
			if (block.type !== "toolCall") continue;
			if (!["edit", "write"].includes(block.name)) continue;
			if (typeof block.arguments !== "object" || block.arguments === null) continue;
			if ("path" in block.arguments && typeof block.arguments.path === "string") {
				files.add(block.arguments.path);
			}
		}
	}

	const startedAt = parseEntryTimestamp(branch[0]?.timestamp) ?? Date.now();
	const todoDone = session.todos.filter((todo) => todo.status === "done").length;
	const [status, diff] = await Promise.all([
		git(pi, ctx, ["status", "--short"], 5_000),
		git(pi, ctx, ["diff", "--stat", "--no-color", "HEAD"], 15_000),
	]);

	const { theme } = ctx.ui;
	const lines = [
		theme.fg("accent", "Session"),
		`  ${theme.fg("muted", "model")}   ${ctx.model?.id ?? "none"}`,
		`  ${theme.fg("muted", "turns")}   ${userTurns} user · ${assistantTurns} assistant`,
		`  ${theme.fg("muted", "time")}    ${formatDuration(Math.max(0, Date.now() - startedAt))}`,
		`  ${theme.fg("muted", "usage")}   ↑${input} ↓${output} · $${cost.toFixed(4)}`,
		`  ${theme.fg("muted", "tasks")}   ${todoDone}/${session.todos.length} done`,
		"",
		theme.fg("accent", "Tools"),
	];
	const sortedTools = [...toolCounts].sort((a, b) => b[1] - a[1]);
	if (sortedTools.length === 0) lines.push(theme.fg("dim", "  none"));
	for (const [name, count] of sortedTools.slice(0, 12)) {
		lines.push(`  ${theme.fg("muted", name)} ${theme.fg("dim", `×${count}`)}`);
	}
	lines.push("", theme.fg("accent", "Files touched"));
	if (files.size === 0) lines.push(theme.fg("dim", "  none"));
	for (const file of [...files].slice(0, 20)) lines.push(`  ${theme.fg("muted", file)}`);
	if (files.size > 20) lines.push(theme.fg("dim", `  … ${files.size - 20} more`));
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

async function doctorPanel(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	const session = readSessionState(ctx);
	const { theme } = ctx.ui;
	const settings = pi.getSettings();
	const tools = pi.getAllTools().map((tool) => tool.name);
	const commands = pi.getCommands();
	const agentDir = getAgentDir();

	const knownFeatures: Array<{ name: string; path: string; expectedTools?: string[] }> = [
		{ name: "startup-panel", path: join(agentDir, "extensions", "startup-panel.ts") },
		{ name: "footer", path: join(agentDir, "extensions", "footer", "index.ts") },
		{ name: "tool-rows", path: join(agentDir, "extensions", "tool-rows", "index.ts") },
		{ name: "stream-perf", path: join(agentDir, "extensions", "stream-perf", "index.ts") },
		{ name: "todos", path: join(agentDir, "extensions", "todos", "index.ts"), expectedTools: ["todo"] },
		{ name: "subagent", path: join(agentDir, "extensions", "subagent", "index.ts"), expectedTools: ["subagent"] },
		{ name: "servers", path: join(agentDir, "extensions", "servers", "index.ts") },
		{ name: "permissions", path: join(agentDir, "extensions", "permissions", "index.ts") },
		{ name: "ask-user", path: join(agentDir, "extensions", "ask-user", "index.ts"), expectedTools: ["ask_user"] },
		{ name: "web", path: join(agentDir, "extensions", "web", "index.ts"), expectedTools: ["web_fetch", "web_search"] },
		{ name: "open", path: join(agentDir, "extensions", "open", "index.ts") },
		{ name: "image-paste", path: join(agentDir, "extensions", "image-paste", "index.ts") },
		{ name: "workbench", path: join(agentDir, "extensions", "workbench", "index.ts") },
	];

	const sharedPresent = existsSync(join(agentDir, "extensions", "shared", "session-state.ts"));
	const installed = knownFeatures.filter((feature) => existsSync(feature.path));
	const inactive = knownFeatures.filter((feature) => !existsSync(feature.path)).map((feature) => feature.name);
	const expectedTools = installed.flatMap((feature) => feature.expectedTools ?? []);
	const missingTools = expectedTools.filter((name) => !tools.includes(name));

	const availableModels = ctx.modelRegistry.getAvailable();
	const providerCount = new Set(availableModels.map((model) => model.provider)).size;
	const promptCount = commands.filter((command) => command.source === "prompt").length;
	const skillCount = commands.filter((command) => command.source === "skill").length;
	const gitVersion = await pi.exec("git", ["--version"], { timeout: 5_000 });
	const sessionDir = ctx.sessionManager.getSessionDir();
	const home = homedir();
	const shownDir = sessionDir === home || sessionDir.startsWith(`${home}${sep}`) ? `~${sessionDir.slice(home.length)}` : sessionDir;

	const mark = (ok: boolean) => (ok ? theme.fg("success", "✓") : theme.fg("warning", "!"));
	const infoMark = theme.fg("dim", "–");

	const extSummary =
		inactive.length === 0
			? `${installed.length}/${knownFeatures.length} active`
			: `${installed.length}/${knownFeatures.length} active (off: ${inactive.join(", ")})`;

	const lines = [
		theme.fg("accent", `pi dev · pi ${VERSION}`),
		"",
		`${mark(existsSync(join(agentDir, "themes", "pi-dev.json")) && settings.theme === "pi-dev")} theme ${theme.fg("muted", String(settings.theme ?? "unset"))}`,
		`${mark(sharedPresent && installed.length > 0)} extensions ${theme.fg("muted", sharedPresent ? extSummary : "shared/ missing")}`,
		`${mark(missingTools.length === 0)} tools ${theme.fg("muted", missingTools.length ? `missing ${missingTools.join(", ")}` : expectedTools.join(", ") || "none installed")}`,
		`${promptCount > 0 ? mark(true) : infoMark} prompts ${theme.fg(promptCount > 0 ? "muted" : "dim", `${promptCount} loaded`)}`,
		`${skillCount > 0 ? mark(true) : infoMark} skills ${theme.fg(skillCount > 0 ? "muted" : "dim", `${skillCount} loaded`)}`,
		`${mark(providerCount > 0)} providers ${theme.fg("muted", providerCount > 0 ? `${providerCount} provider(s) · ${availableModels.length} model(s)` : "none — run /login")}`,
		`${mark(gitVersion.code === 0)} git ${theme.fg("muted", gitVersion.stdout.trim() || "missing")}`,
		`${infoMark} sessions ${theme.fg("dim", shownDir)}`,
		"",
		`${theme.fg("muted", "mode")} ${session.permissionMode} · ${theme.fg("muted", "tasks")} ${session.todos.length}`,
	];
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
		`  ${theme.fg("text", "/checkpoint")}  snapshot tracked changes · ${theme.fg("text", "/checkpoints prune")} · ${theme.fg("text", "/rewind")}`,
		`  ${theme.fg("text", "/diff")}        working-tree status, unstaged, and staged stats`,
		`  ${theme.fg("text", "/permissions")} full · ask · auto · strict`,
		`  ${theme.fg("text", "/subagents")}   subagent model · thinking · prompt`,
		`  ${theme.fg("text", "/open")}        open a URL, HTML, image, or PDF · ${theme.fg("dim", "ctrl+alt+o")}`,
		`  ${theme.fg("text", "/servers")}     inspect and stop project dev servers`,
		`  ${theme.fg("text", "/doctor")}      resource and provider checks`,
		"",
		theme.fg("accent", "Agent tools"),
		`  ${theme.fg("text", "todo")}         plan and track multi-step work`,
		`  ${theme.fg("text", "subagent")}     isolated scout · planner · worker · reviewer`,
		`  ${theme.fg("text", "web_search")}   DuckDuckGo with Bing fallback`,
		`  ${theme.fg("text", "web_fetch")}    public URL to readable text`,
		`  ${theme.fg("text", "ask_user")}     one material clarifying question`,
		"",
		theme.fg("accent", "Resources"),
		`  ${theme.fg("muted", "theme")} pi-dev`,
		"",
		theme.fg("dim", `${session.todos.length} tasks · permission ${session.permissionMode}`),
	];
	return showPanel(ctx, "Pi Dev", lines);
}

export default function workbench(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		restoreCheckpoints(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		restoreCheckpoints(ctx);
	});

	pi.registerCommand("pi-dev", {
		description: "Show Pi Dev features and shortcuts",
		handler: async (_args, ctx) => helpPanel(ctx),
	});

	pi.registerCommand("checkpoint", {
		description: "Snapshot tracked git changes before a risky edit",
		handler: async (args, ctx) => createCheckpoint(pi, ctx, args.trim()),
	});

	pi.registerCommand("checkpoints", {
		description: "List git checkpoints, or prune old refs (/checkpoints prune [keep])",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (trimmed === "prune" || trimmed.startsWith("prune ")) {
				await pruneCheckpoints(pi, ctx, trimmed.slice("prune".length).trim());
				return;
			}
			await checkpointPanel(pi, ctx);
		},
	});

	pi.registerCommand("rewind", {
		description: "Apply a checkpoint onto the working tree",
		getArgumentCompletions: (prefix) => {
			const values = checkpoints.map((_, index) => String(index + 1)).filter((value) => value.startsWith(prefix));
			return values.length > 0 ? values.map((value) => ({ value, label: value })) : null;
		},
		handler: async (args, ctx) => rewind(pi, ctx, args),
	});

	pi.registerCommand("undo", {
		description: "Apply the latest checkpoint",
		handler: async (_args, ctx) => rewind(pi, ctx, "latest"),
	});

	pi.registerCommand("diff", {
		description: "Show git status and diff stats",
		handler: async (_args, ctx) => diffPanel(pi, ctx),
	});

	pi.registerCommand("recap", {
		description: "Summarize this session locally: turns, tools, files, git",
		handler: async (_args, ctx) => recapPanel(pi, ctx),
	});

	pi.registerCommand("doctor", {
		description: "Check Pi Dev resources, tools, and providers",
		handler: async (_args, ctx) => doctorPanel(pi, ctx),
	});

	pi.on("agent_start", async () => {
		agentStartedAt = Date.now();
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
