import { spawn } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	credentialUrlReason,
	harvestTargets,
	osc8Link,
	planOpenCommand,
	requiresConfirmation,
	resolveTarget,
	type OpenTarget,
} from "./resolver.ts";

export {
	credentialUrlReason,
	harvestTargets,
	isNumericHost,
	osc8Link,
	parseFileJump,
	planOpenCommand,
	requiresConfirmation,
	resolveTarget,
	stripUrlPunctuation,
} from "./resolver.ts";
export type { FileJump, LaunchCommand, OpenTarget, Provenance } from "./resolver.ts";

interface TargetRefusal {
	content: { type: "text"; text: string }[];
	details: { opened: false; kind: OpenTarget["kind"]; target: string; reason: string };
}

function refusal(target: OpenTarget, reason: string): TargetRefusal {
	return { content: [{ type: "text", text: `Not opened: ${reason}` }], details: { opened: false, kind: target.kind, target: target.target, reason } };
}

function targetWithPosition(target: OpenTarget): string {
	if (target.line === undefined) return target.display;
	const line = `:${target.line}`;
	return target.col === undefined ? `${target.display}${line}` : `${target.display}${line}:${target.col}`;
}

function targetHost(target: OpenTarget): string {
	if (target.kind !== "url") return target.target;
	try {
		return new URL(target.target).host;
	} catch {
		return target.target;
	}
}

async function chooseTarget(ctx: ExtensionContext): Promise<OpenTarget | undefined> {
	const targets = harvestTargets(ctx.sessionManager.getBranch(), ctx.cwd);
	if (targets.length === 1) return targets[0];
	if (targets.length > 1 && ctx.hasUI) {
		const labels = targets.map(
			(target, index) => `${index + 1}. ${target.kind === "url" ? "URL" : "File"} · ${target.display}`,
		);
		const choice = await ctx.ui.select("Open URL or file", labels);
		if (!choice) return undefined;
		const index = labels.indexOf(choice);
		return index >= 0 ? targets[index] : undefined;
	}
	if (!ctx.hasUI) return undefined;
	const value = await ctx.ui.input("Open URL or file", "https://… or /path/to/file");
	if (!value) return undefined;
	const reason = credentialUrlReason(value);
	if (reason) {
		ctx.ui.notify(reason, "error");
		return undefined;
	}
	const resolved = resolveTarget(value, ctx.cwd);
	if (!resolved) ctx.ui.notify(`Cannot open: ${value}`, "error");
	return resolved ?? undefined;
}

async function confirmTarget(target: OpenTarget, ctx: ExtensionContext): Promise<boolean> {
	if (!requiresConfirmation(target)) return true;
	if (!ctx.hasUI) return false;
	return ctx.ui.confirm(`Open ${targetHost(target)}?`, `${target.target}\nSource: tool output, not verified by you.`);
}

async function openExternal(target: OpenTarget): Promise<void> {
	const { command, args } = planOpenCommand(target, process.platform, process.env);
	const { promise, resolve: done, reject } = Promise.withResolvers<void>();
	const child = spawn(command, args, {
		stdio: "ignore",
		detached: true,
		cwd: process.platform === "win32" ? process.cwd() : "/",
	});
	let timer: NodeJS.Timeout | undefined;
	const settle = (error?: Error) => {
		if (timer) clearTimeout(timer);
		child.unref();
		if (error) reject(error);
		else done();
	};
	// Some launchers stay attached to the app they start; report a failure fast, then stop waiting.
	timer = setTimeout(() => settle(), 3_000);
	child.once("error", (error) => settle(error));
	child.once("exit", (code, signal) => {
		if (code === 0) settle();
		else settle(new Error(`${command} exited with ${signal ?? `code ${code}`}`));
	});
	await promise;
}

async function openAndNotify(target: OpenTarget, ctx: ExtensionContext): Promise<void> {
	try {
		await openExternal(target);
		ctx.ui.notify(`Opened ${osc8Link(targetWithPosition(target), target.target)}`, "info");
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		ctx.ui.notify(`Could not open ${target.display}: ${message}`, "error");
	}
}

export default function open(pi: ExtensionAPI): void {
	pi.registerShortcut("ctrl+alt+o", {
		description: "Open the latest URL or file in the system browser/default app",
		handler: async (ctx) => {
			const target = await chooseTarget(ctx);
			if (!target) return;
			if (!(await confirmTarget(target, ctx))) {
				ctx.ui.notify(`Skipped ${target.display}`, "warning");
				return;
			}
			await openAndNotify(target, ctx);
		},
	});

	pi.registerCommand("open", {
		description: "Open a URL, HTML file, or image from the conversation",
		handler: async (args, ctx) => {
			const raw = args.trim();
			if (raw) {
				const reason = credentialUrlReason(raw);
				if (reason) {
					ctx.ui.notify(reason, "error");
					return;
				}
				const target = resolveTarget(raw, ctx.cwd);
				if (!target) {
					ctx.ui.notify(`Cannot open: ${raw}`, "error");
					return;
				}
				await openAndNotify(target, ctx);
				return;
			}
			const target = await chooseTarget(ctx);
			if (!target) {
				if (!ctx.hasUI) ctx.ui.notify("No URL or file found to open.", "warning");
				return;
			}
			if (!(await confirmTarget(target, ctx))) {
				ctx.ui.notify(`Skipped ${target.display}`, "warning");
				return;
			}
			await openAndNotify(target, ctx);
		},
	});

	pi.registerTool({
		name: "open_target",
		label: "Open target",
		description:
			"Open a URL or local file in the system handler. Accepts host:port, [::1]:port, file paths, and path:line[:col]. Confirms external URLs, refuses credential-bearing URLs, and jumps to a line in $VISUAL/$EDITOR when one is configured.",
		promptSnippet: "Open a URL or local file in the OS handler, confirming external URLs",
		promptGuidelines: [
			"Use open_target only when the user asks to open something; a URL needs user approval or confirm: true.",
			"Pass path:line or path:line:col to jump to a line in the user's editor.",
		],
		parameters: Type.Object({
			target: Type.String({ description: "URL, host:port, file path, or path:line[:col]" }),
			confirm: Type.Optional(
				Type.Boolean({ description: "The user already approved opening this external URL." }),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const raw = params.target.trim();
			if (!raw) throw new Error("No target provided.");
			const blocked = credentialUrlReason(raw);
			if (blocked) throw new Error(blocked);
			const target = resolveTarget(raw, ctx.cwd);
			if (!target) throw new Error(`Cannot open: ${raw}`);
			if (target.kind === "url" && params.confirm !== true) {
				if (!ctx.hasUI) {
					return refusal(
						target,
						`opening ${target.target} needs user approval and no UI is attached. Ask the user, then call open_target with confirm: true.`,
					);
				}
				if (!(await ctx.ui.confirm(`Open ${targetHost(target)}?`, target.target))) {
					return refusal(target, "the user declined to open it.");
				}
			}
			try {
				await openExternal(target);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				throw new Error(`Could not open ${target.display}: ${message}`);
			}
			return {
				content: [{ type: "text", text: `Opened ${targetWithPosition(target)}` }],
				details: { opened: true, kind: target.kind, target: target.target, line: target.line, col: target.col },
			};
		},
	});
}
