import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface OpenTarget {
	kind: "url" | "file";
	target: string;
	display: string;
}

const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/gi;
const FILE_PATTERN =
	/(?:^|[\s"'`(])((?:~\/|\/|\.{1,2}\/|[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-][^\s<>"'`]*?\.(?:html?|xhtml|png|jpe?g|gif|webp|svg|pdf))(?=$|[\s.,;:!?)\]])/gim;

/** Trim trailing sentence punctuation while preserving balanced parentheses in URLs (e.g. Wikipedia). */
export function stripUrlPunctuation(value: string): string {
	let out = value;
	while (out.length > 0) {
		const last = out[out.length - 1];
		if (/[.,;:!?'"}>]/.test(last)) {
			out = out.slice(0, -1);
			continue;
		}
		if (last === ")") {
			const opens = (out.match(/\(/g) ?? []).length;
			const closes = (out.match(/\)/g) ?? []).length;
			if (closes > opens) {
				out = out.slice(0, -1);
				continue;
			}
		}
		if (last === "]") {
			const opens = (out.match(/\[/g) ?? []).length;
			const closes = (out.match(/\]/g) ?? []).length;
			if (closes > opens) {
				out = out.slice(0, -1);
				continue;
			}
		}
		break;
	}
	return out;
}

function expandHome(value: string): string {
	if (value === "~") return homedir();
	if (value.startsWith("~/")) return resolve(homedir(), value.slice(2));
	return value;
}

function existingFile(value: string, cwd: string): string | null {
	const expanded = expandHome(value);
	const path = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
	try {
		statSync(path);
		return path;
	} catch {
		return null;
	}
}

export function resolveTarget(raw: string, cwd: string): OpenTarget | null {
	let value = raw.trim();
	if (!value) return null;
	const markdownLink = /^\[[^\]]*\]\(([^)]+)\)$/.exec(value);
	if (markdownLink) value = markdownLink[1].trim();
	if ((value.startsWith("<") && value.endsWith(">")) || (value.startsWith("`") && value.endsWith("`"))) {
		value = value.slice(1, -1).trim();
	}
	value = value.replace(/^@/, "");

	if (/^file:\/\//i.test(value)) {
		try {
			const filePath = fileURLToPath(value);
			const path = existingFile(filePath, cwd);
			if (path) return { kind: "file", target: path, display: path };
		} catch {
			return null;
		}
	}
	if (/^https?:\/\//i.test(value)) {
		try {
			const url = new URL(value);
			if (url.protocol === "http:" || url.protocol === "https:") {
				return { kind: "url", target: url.href, display: url.href };
			}
		} catch {
			return null;
		}
	}
	if (/^[a-z]:[\\/]/i.test(value)) {
		const path = existingFile(value, cwd);
		if (path) return { kind: "file", target: path, display: path };
	}

	// Check host:port shorthands BEFORE rejecting unknown URI schemes, because
	// `localhost:3000` and `example.com:8080` match `[a-z][a-z0-9+.-]*:`.
	const isLocalhost = /^localhost(?::\d+)?(?:[/?#].*)?$/i.test(value);
	const isBareDomain = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?::\d+)?(?:[/?#].*)?$/i.test(value);
	if (!isLocalhost && !isBareDomain && /^[a-z][a-z0-9+.-]*:/i.test(value)) return null;

	const path = existingFile(value, cwd);
	if (path) return { kind: "file", target: path, display: path };

	if (/\.(?:html?|xhtml|png|jpe?g|gif|webp|svg|pdf)$/i.test(value)) return null;
	if (/^www\./i.test(value)) value = `https://${value}`;
	else if (isLocalhost) value = `http://${value}`;
	else if (isBareDomain) value = `https://${value}`;
	try {
		const url = new URL(value);
		if (url.protocol === "http:" || url.protocol === "https:") {
			return { kind: "url", target: url.href, display: url.href };
		}
	} catch {
		return null;
	}
	return null;
}

function messageText(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const record = part as { type?: unknown; text?: unknown };
		if (record.type === "text" && typeof record.text === "string") parts.push(record.text);
	}
	return parts.join("\n");
}

function collectTargets(ctx: ExtensionContext): OpenTarget[] {
	const targets: OpenTarget[] = [];
	const seen = new Set<string>();
	const entries = ctx.sessionManager.getBranch();
	for (const entry of [...entries].reverse()) {
		if (!entry || typeof entry !== "object") continue;
		const record = entry as { type?: unknown; message?: unknown; content?: unknown };
		let text = "";
		if (record.type === "message") text = messageText(record.message);
		else if (record.type === "custom_message" && typeof record.content === "string") text = record.content;
		if (!text) continue;

		const withoutUrls = text.replace(URL_PATTERN, " ");
		for (const match of text.matchAll(URL_PATTERN)) {
			const target = stripUrlPunctuation(match[0]);
			const resolved = resolveTarget(target, ctx.cwd);
			if (!resolved || seen.has(resolved.target)) continue;
			seen.add(resolved.target);
			targets.push(resolved);
			if (targets.length >= 20) return targets;
		}
		for (const match of withoutUrls.matchAll(FILE_PATTERN)) {
			const resolved = resolveTarget(match[1], ctx.cwd);
			if (!resolved || seen.has(resolved.target)) continue;
			seen.add(resolved.target);
			targets.push(resolved);
			if (targets.length >= 20) return targets;
		}
	}
	return targets;
}

async function chooseTarget(ctx: ExtensionContext): Promise<OpenTarget | undefined> {
	const targets = collectTargets(ctx);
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
	const resolved = resolveTarget(value, ctx.cwd);
	if (!resolved) ctx.ui.notify(`Cannot open: ${value}`, "error");
	return resolved ?? undefined;
}

function launcher(target: OpenTarget): { command: string; args: string[] } {
	if (process.env.TERMUX_VERSION) {
		return target.kind === "url"
			? { command: "termux-open-url", args: [target.target] }
			: { command: "termux-open", args: [target.target] };
	}
	if (process.platform === "darwin") return { command: "open", args: [target.target] };
	if (process.platform === "win32") {
		return { command: "rundll32", args: ["url.dll,FileProtocolHandler", target.target] };
	}
	return { command: "xdg-open", args: [target.target] };
}

async function openExternal(target: OpenTarget): Promise<void> {
	const { command, args } = launcher(target);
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
		ctx.ui.notify(`Opened ${target.display}`, "info");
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
			if (target) await openAndNotify(target, ctx);
		},
	});

	pi.registerCommand("open", {
		description: "Open a URL, HTML file, or image from the conversation",
		handler: async (args, ctx) => {
			const raw = args.trim();
			if (raw) {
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
			await openAndNotify(target, ctx);
		},
	});
}
