import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { promises as fs } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { classifyBashCommand } from "../shared/shell-utils.ts";
import { readSessionState, savePermissions, type PermissionMode } from "../shared/session-state.ts";
import { showPanel } from "../shared/ui.ts";

let permissionMode: PermissionMode = "full";

const SENSITIVE_PATHS = [
	/(^|\/)\.env(\.|$)/i,
	/(^|\/)\.npmrc$/i,
	/(^|\/)\.pypirc$/i,
	/(^|\/)\.netrc$/i,
	/(^|\/)id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
	/\.(?:pem|key|p12|pfx|jks)$/i,
	/(^|\/)\.ssh(\/|$)/i,
	/(^|\/)\.git(\/|$)/i,
	/(^|\/)(?:secrets?|credentials?)\.(?:json|ya?ml|toml|env)$/i,
];

const SAFE_ENV_NAMES = /\.(?:example|sample|template)$/i;

function isSensitivePath(path: string): boolean {
	if (SAFE_ENV_NAMES.test(path)) return false;
	return SENSITIVE_PATHS.some((pattern) => pattern.test(path));
}

async function canonicalPath(cwd: string, rawPath: string): Promise<string> {
	const absolute = resolve(cwd, rawPath.replace(/^@/, ""));
	try {
		return await fs.realpath(absolute);
	} catch {
		try {
			return resolve(await fs.realpath(dirname(absolute)), basename(absolute));
		} catch {
			return absolute;
		}
	}
}

function outsideWorkspace(cwd: string, absolute: string): boolean {
	const rel = relative(cwd, absolute);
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

async function confirmBash(
	ctx: ExtensionContext,
	command: string,
	allowForSession: Set<string>,
): Promise<boolean> {
	if (!ctx.hasUI) return false;
	const key = normalizeCommand(command);
	if (allowForSession.has(key)) return true;
	const choice = await ctx.ui.select(
		"Dangerous command",
		["Allow once", "Allow this command for the session", "Block"],
		{ blockedKind: "permission" },
	);
	if (choice === "Allow this command for the session") {
		allowForSession.add(key);
		return true;
	}
	return choice === "Allow once";
}

const MODE_DESCRIPTIONS: Record<PermissionMode, string> = {
	full: "Pi default: full permissions, no prompts and no command blocking",
	ask: "confirm dangerous bash, sensitive writes, and writes outside the workspace",
	auto: "allow dangerous bash and outside-workspace writes; secrets and catastrophic commands stay blocked",
	strict: "block dangerous bash, sensitive writes, and outside-workspace writes",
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
		permissionMode = readSessionState(ctx).permissionMode;
	});

	pi.on("session_tree", async (_event, ctx) => {
		permissionMode = readSessionState(ctx).permissionMode;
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
			const absolute = await canonicalPath(ctx.cwd, rawPath);
			const rel = relative(ctx.cwd, absolute) || basename(absolute);
			const sensitive = isSensitivePath(rel) || isSensitivePath(rawPath);
			const outside = outsideWorkspace(ctx.cwd, absolute);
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

		if (!isToolCallEventType("bash", event)) return;
		const command = event.input.command ?? "";
		const risk = classifyBashCommand(command);
		if (risk === "catastrophic") {
			return {
				block: true,
				reason: `pi-dev blocked a catastrophic command. Review it manually: ${command.slice(0, 300)}`,
			};
		}
		if (risk !== "dangerous") return;
		if (permissionMode === "auto") return;
		if (permissionMode === "strict") {
			return {
				block: true,
				reason: `Strict mode blocks dangerous bash. Use /permissions ask or auto to allow it: ${command.slice(0, 300)}`,
			};
		}
		const allowed = await confirmBash(ctx, command, allowForSession);
		if (!allowed) return { block: true, reason: `User denied dangerous command: ${command.slice(0, 300)}` };
	});
}
