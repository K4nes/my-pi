import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { promises as fs } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { MenuPanel } from "../shared/menu.ts";
import { classifyBashCommandWithReason } from "../shared/shell-utils.ts";
import { readSessionState, savePermissions, type PermissionMode } from "../shared/session-state.ts";
import { showPanel } from "../shared/ui.ts";

let permissionMode: PermissionMode = "full";

const ENV_PATH = /(^|\/)\.env(\.|$)/i;
const SAFE_ENV_NAMES = /\.(?:example|sample|template)$/i;

const SENSITIVE_PATHS = [
	/(^|\/)\.npmrc$/i,
	/(^|\/)\.pypirc$/i,
	/(^|\/)\.netrc$/i,
	/(^|\/)id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
	/\.(?:pem|key|p12|pfx|jks)$/i,
	/(^|\/)\.ssh(\/|$)/i,
	/(^|\/)\.git(\/|$)/i,
	/(^|\/)(?:secrets?|credentials?)\.(?:json|ya?ml|toml|env)$/i,
];

function isSensitivePath(path: string): boolean {
	if (ENV_PATH.test(path)) return !SAFE_ENV_NAMES.test(path);
	return SENSITIVE_PATHS.some((pattern) => pattern.test(path));
}

/**
 * Resolve symlinks by walking up to the deepest existing ancestor so non-existent
 * nested paths beneath a symlink still canonicalize accurately.
 */
async function canonicalPath(cwd: string, rawPath: string): Promise<string> {
	const absolute = resolve(cwd, rawPath.replace(/^@/, ""));
	const tail: string[] = [];
	let current = absolute;
	while (true) {
		try {
			const real = await fs.realpath(current);
			return tail.length > 0 ? join(real, ...tail.reverse()) : real;
		} catch {
			const parent = dirname(current);
			if (parent === current) return absolute;
			tail.push(basename(current));
			current = parent;
		}
	}
}

function outsideWorkspace(canonicalCwd: string, canonicalTarget: string): boolean {
	const rel = relative(canonicalCwd, canonicalTarget);
	return rel.startsWith("..") || isAbsolute(rel);
}

function normalizeCommand(command: string): string {
	return command.replace(/\s+/g, " ").trim();
}

async function confirmWrite(
	ctx: ExtensionContext,
	displayPath: string,
	reason: string,
): Promise<boolean> {
	if (!ctx.hasUI) return false;
	return ctx.ui.confirm(
		"Protected write",
		`Allow the agent to modify this path?\n\n${displayPath}\n\n${reason}`,
		{ blockedKind: "permission" },
	);
}

async function confirmShell(
	ctx: ExtensionContext,
	command: string,
	reason: string | undefined,
	allowForSession: Set<string>,
): Promise<boolean> {
	if (!ctx.hasUI) return false;
	const key = normalizeCommand(command);
	if (allowForSession.has(key)) return true;

	let choice: string | undefined;
	if (ctx.mode === "tui") {
		choice = await ctx.ui.custom<string | undefined>(
			(tui, theme, _keybindings, done) => {
				const clipped = command.trim().slice(0, 400);
				const wrappedCmd = wrapTextWithAnsi(`$ ${clipped}`, 84)
					.slice(0, 6)
					.map((line) => theme.fg("text", line));
				const bodyLines = [
					...wrappedCmd,
					...(reason ? ["", `${theme.fg("warning", "Reason:")} ${theme.fg("muted", reason)}`] : []),
				];
				return new MenuPanel(
					tui,
					theme,
					{
						title: `Dangerous command · ${permissionMode} mode`,
						bodyLines,
						widths: [0],
						maxWidth: 96,
						hint: "  ↑↓/click choose · enter confirm · esc block",
						items: [
							{ value: "once", cells: [theme.fg("text", "Allow once")] },
							{ value: "session", cells: [theme.fg("accent", "Allow this command for the session")] },
							{ value: "block", cells: [theme.fg("warning", "Block")] },
						],
						actions: [],
					},
					done,
				);
			},
			{ blocked: { kind: "permission", message: `Approve command: ${key.slice(0, 120)}` } },
		);
	} else {
		const prompt = `Dangerous command (${reason ?? "risky"}):\n$ ${key.slice(0, 200)}`;
		const picked = await ctx.ui.select(
			prompt,
			["Allow once", "Allow this command for the session", "Block"],
			{ blockedKind: "permission" },
		);
		choice =
			picked === "Allow once"
				? "once"
				: picked === "Allow this command for the session"
					? "session"
					: "block";
	}

	if (choice === "session") {
		allowForSession.add(key);
		return true;
	}
	return choice === "once";
}

const MODE_DESCRIPTIONS: Record<PermissionMode, string> = {
	full: "Pi default: full permissions, no prompts and no command blocking",
	ask: "confirm dangerous shell commands, sensitive writes, and writes outside the workspace",
	auto: "allow dangerous shell commands and outside-workspace writes; secrets and catastrophic commands stay blocked",
	strict: "block dangerous shell commands, sensitive writes, and outside-workspace writes",
};

async function permissionsPanel(
	ctx: ExtensionContext,
	allowForSession: Set<string>,
): Promise<void> {
	const { theme } = ctx.ui;
	const lines = [
		`${theme.fg("accent", permissionMode)} ${theme.fg("muted", "·")} ${MODE_DESCRIPTIONS[permissionMode]}`,
		"",
		theme.fg("accent", "Modes"),
		`  ${theme.fg("text", "full")}    ${theme.fg("dim", MODE_DESCRIPTIONS.full)}`,
		`  ${theme.fg("text", "ask")}     ${theme.fg("dim", MODE_DESCRIPTIONS.ask)}`,
		`  ${theme.fg("text", "auto")}    ${theme.fg("dim", MODE_DESCRIPTIONS.auto)}`,
		`  ${theme.fg("text", "strict")}  ${theme.fg("dim", MODE_DESCRIPTIONS.strict)}`,
		"",
		theme.fg("accent", "Protected paths (ask/auto/strict only)"),
		theme.fg("dim", "  .env*, .npmrc, .netrc, .ssh/, .git/, private keys, secrets/credentials files"),
		theme.fg("dim", "  Note: subagent workers run in isolated Pi processes with default full permissions."),
		"",
		theme.fg("accent", "Session command allowlist"),
	];
	if (allowForSession.size === 0) lines.push(theme.fg("dim", "  empty"));
	else for (const command of allowForSession) lines.push(`  ${theme.fg("muted", command)}`);
	lines.push("", theme.fg("dim", "/permissions full|ask|auto|strict · /permissions reset"));
	await showPanel(ctx, "Permissions", lines);
}

export default function permissions(pi: ExtensionAPI): void {
	const allowForSession = new Set<string>();

	pi.on("session_start", async (_event, ctx) => {
		allowForSession.clear();
		permissionMode = readSessionState(ctx).permissionMode;
	});

	pi.on("session_tree", async (_event, ctx) => {
		permissionMode = readSessionState(ctx).permissionMode;
	});

	pi.on("session_shutdown", async () => {
		allowForSession.clear();
	});

	pi.registerCommand("permissions", {
		description: "Show or set the tool permission mode (full, ask, auto, strict)",
		getArgumentCompletions: (prefix) => {
			const values = ["full", "ask", "auto", "strict", "reset", "status"];
			const filtered = values.filter((value) => value.startsWith(prefix));
			return filtered.length > 0 ? filtered.map((value) => ({ value, label: value })) : null;
		},
		handler: async (args, ctx) => {
			const action = args.trim().toLowerCase();
			if (!action || action === "status") {
				await permissionsPanel(ctx, allowForSession);
				return;
			}
			if (action === "reset") {
				allowForSession.clear();
				ctx.ui.notify("Session command allowlist cleared.", "info");
				return;
			}
			if (action !== "full" && action !== "ask" && action !== "auto" && action !== "strict") {
				ctx.ui.notify("Usage: /permissions [full|ask|auto|strict|reset|status]", "warning");
				return;
			}
			permissionMode = action;
			savePermissions(pi, permissionMode);
			ctx.ui.notify(`Permission mode: ${action}. ${MODE_DESCRIPTIONS[action]}.`, "info");
		},
	});

	pi.on("tool_call", async (event, ctx) => {
		if (permissionMode === "full") return;

		if (isToolCallEventType("write", event) || isToolCallEventType("edit", event)) {
			const rawPath = event.input.path;
			if (!rawPath) return;
			const [canonicalCwd, absolute] = await Promise.all([
				canonicalPath(ctx.cwd, "."),
				canonicalPath(ctx.cwd, rawPath),
			]);
			const rel = relative(canonicalCwd, absolute) || basename(absolute);
			const sensitive = isSensitivePath(rel) || isSensitivePath(rawPath);
			const outside = outsideWorkspace(canonicalCwd, absolute);
			if (!sensitive && !outside) return;

			if (sensitive) {
				if (permissionMode === "strict" || permissionMode === "auto") {
					return {
						block: true,
						reason: `Protected path "${rel}" cannot be written in ${permissionMode} mode. Use /permissions ask to confirm manually.`,
					};
				}
				const allowed = await confirmWrite(ctx, rel, "This looks like a secret or version-control file.");
				if (!allowed) return { block: true, reason: `User denied write to protected path "${rel}".` };
				return;
			}

			if (permissionMode === "strict") {
				return { block: true, reason: `Path "${rel}" is outside the workspace; strict mode blocks it.` };
			}
			if (permissionMode === "ask") {
				const allowed = await confirmWrite(ctx, rel, "The path is outside the current workspace.");
				if (!allowed) return { block: true, reason: `User denied write outside the workspace: "${rel}".` };
			}
			return;
		}

		if (!isToolCallEventType("bash", event) && !isToolCallEventType("powershell", event)) return;
		const command = event.input.command ?? "";
		const { risk, reason } = classifyBashCommandWithReason(command);
		if (risk === "catastrophic") {
			return {
				block: true,
				reason: `pi-dev blocked a catastrophic command (${reason ?? "high risk"}). Review it manually: ${command.slice(0, 300)}`,
			};
		}
		if (risk !== "dangerous") return;
		if (permissionMode === "auto") return;
		if (permissionMode === "strict") {
			return {
				block: true,
				reason: `Strict mode blocks dangerous shell command (${reason ?? "risky"}). Use /permissions ask or auto to allow it: ${command.slice(0, 300)}`,
			};
		}
		const allowed = await confirmShell(ctx, command, reason, allowForSession);
		if (!allowed) return { block: true, reason: `User denied dangerous command: ${command.slice(0, 300)}` };
	});
}
