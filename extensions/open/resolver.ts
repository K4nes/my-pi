import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type Provenance = "user" | "assistant" | "tool";

export interface OpenTarget {
	kind: "url" | "file";
	target: string;
	display: string;
	line?: number;
	col?: number;
	provenance?: Provenance;
}

export interface LaunchCommand {
	command: string;
	args: string[];
}

export interface FileJump {
	path: string;
	line: number;
	col?: number;
}

const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/gi;
const IPV4_HOST = /^\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?(?:[/?#]\S*)?$/;
const IPV6_HOST = /^\[[0-9a-f:.]+\](?::\d{1,5})?(?:[/?#]\S*)?$/i;
const LINE_COL = /^(.+?):(\d{1,7})(?::(\d{1,7}))?$/;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const SCHEME_URL = /^[a-z][a-z0-9+.-]*:\/\//i;
const FILE_LIKE = /\.(?:html?|xhtml|png|jpe?g|gif|webp|svg|pdf)$/i;
const CREDENTIALS = /^[a-z][a-z0-9+.-]*:\/\/[^/?#\s]*@/i;
const URL_REMOVAL = /https?:\/\/[^\s<>"'`]+/gi;
const TOKEN_LEAD = /^[("'`[<{*_]+/;
const TOKEN_TRAIL = /[)"'`\]>}.,;:!?*_]+$/;
const TRUST: Record<Provenance, number> = { user: 3, assistant: 2, tool: 1 };
const HARVEST_LIMIT = 20;

type AddTarget = (target: OpenTarget, provenance: Provenance) => void;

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

export function isNumericHost(value: string): boolean {
	return IPV4_HOST.test(value) || IPV6_HOST.test(value);
}

export function credentialUrlReason(value: string): string | null {
	if (!CREDENTIALS.test(value.trim())) return null;
	return "URL embeds a username or password; credential-bearing URLs are never opened.";
}

/** Parse `path:line[:col]`, keeping Windows drive letters (`C:\\dir\\file.ts:42:5`) intact. */
export function parseFileJump(value: string): FileJump | null {
	if (SCHEME_URL.test(value) || isNumericHost(value)) return null;
	const match = LINE_COL.exec(value);
	if (!match) return null;
	const line = Number(match[2]);
	const col = match[3] === undefined ? undefined : Number(match[3]);
	if (line < 1) return null;
	if (col !== undefined && col < 1) return null;
	const jump: FileJump = { path: match[1], line };
	if (col !== undefined) jump.col = col;
	return jump;
}

export function resolveTarget(raw: string, cwd: string): OpenTarget | null {
	let value = normalizeInput(raw);
	if (!value) return null;
	if (/^file:\/\//i.test(value)) {
		try {
			const path = existingPath(fileURLToPath(value), cwd);
			if (path) return fileTarget(path);
		} catch {
			return null;
		}
	}
	if (/^https?:\/\//i.test(value)) return httpTarget(value);
	if (/^[a-z]:[\\/]/i.test(value)) {
		const file = resolveFile(value, cwd);
		if (file) return file;
	}
	if (isNumericHost(value)) return httpTarget(`http://${value}`);

	// Resolved before the scheme guard: `README.md:42` otherwise reads as a `README.md:` scheme.
	const file = resolveFile(value, cwd);
	if (file) return file;

	const isLocalhost = /^localhost(?::\d+)?(?:[/?#].*)?$/i.test(value);
	const isBareDomain = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?::\d+)?(?:[/?#].*)?$/i.test(value);
	if (!isLocalhost && !isBareDomain && SCHEME.test(value)) return null;
	if (FILE_LIKE.test(value)) return null;

	if (/^www\./i.test(value)) value = `https://${value}`;
	else if (isLocalhost) value = `http://${value}`;
	else if (isBareDomain) value = `https://${value}`;
	return httpTarget(value);
}

export function harvestTargets(entries: readonly unknown[], cwd: string, limit = HARVEST_LIMIT): OpenTarget[] {
	const best = new Map<string, { target: OpenTarget; trust: number; seq: number }>();
	let seq = 0;
	const add: AddTarget = (found, provenance) => {
		seq += 1;
		const trust = TRUST[provenance];
		const seen = best.get(found.target);
		if (seen && seen.trust > trust) return;
		best.set(found.target, { target: { ...found, provenance }, trust, seq });
	};
	for (const entry of entries) harvestEntry(entry, cwd, add);
	return [...best.values()]
		.sort((left, right) => right.seq - left.seq)
		.slice(0, limit)
		.map((item) => item.target);
}

export function requiresConfirmation(target: OpenTarget): boolean {
	return target.kind === "url" && target.provenance === "tool";
}

export function osc8Link(label: string, target: string): string {
	return `\x1b]8;;${linkUri(target)}\x1b\\${label}\x1b]8;;\x1b\\`;
}

export function planOpenCommand(
	target: OpenTarget,
	platform: NodeJS.Platform,
	env: Readonly<Record<string, string | undefined>>,
): LaunchCommand {
	if (target.kind === "file" && target.line !== undefined) {
		const editor = planEditor(target, env);
		if (editor) return editor;
	}
	if (env.TERMUX_VERSION) {
		return target.kind === "url"
			? { command: "termux-open-url", args: [target.target] }
			: { command: "termux-open", args: [target.target] };
	}
	if (platform === "darwin") return { command: "open", args: [target.target] };
	if (platform === "win32") return planWindowsOpen(target.target);
	return { command: "xdg-open", args: [target.target] };
}

const EDITORS: Record<string, (path: string, line: number, col?: number) => string[]> = {
	code: (path, line, col) => ["-g", jumpArg(path, line, col)],
	"code-insiders": (path, line, col) => ["-g", jumpArg(path, line, col)],
	"code-oss": (path, line, col) => ["-g", jumpArg(path, line, col)],
	cursor: (path, line, col) => ["-g", jumpArg(path, line, col)],
	windsurf: (path, line, col) => ["-g", jumpArg(path, line, col)],
	codium: (path, line, col) => ["-g", jumpArg(path, line, col)],
	subl: (path, line, col) => [jumpArg(path, line, col)],
	sublime_text: (path, line, col) => [jumpArg(path, line, col)],
	zed: (path, line, col) => [jumpArg(path, line, col)],
	atom: (path, line, col) => [jumpArg(path, line, col)],
	vim: (path, line) => [`+${line}`, path],
	nvim: (path, line) => [`+${line}`, path],
	vi: (path, line) => [`+${line}`, path],
	nano: (path, line) => [`+${line}`, path],
	emacs: (path, line) => [`+${line}`, path],
};

function jumpArg(path: string, line: number, col?: number): string {
	return col === undefined ? `${path}:${line}` : `${path}:${line}:${col}`;
}

function planEditor(target: OpenTarget, env: Readonly<Record<string, string | undefined>>): LaunchCommand | null {
	const configured = (env.VISUAL || env.EDITOR || "").trim();
	if (!configured) return null;
	const command = configured.split(/\s+/)[0];
	const name = basename(command)
		.replace(/\.(?:exe|cmd|bat)$/i, "")
		.toLowerCase();
	const plan = EDITORS[name];
	if (!plan) return null;
	const line = target.line ?? 1;
	return { command, args: plan(target.target, line, target.col) };
}

function planWindowsOpen(target: string): LaunchCommand {
	// rundll32 url.dll,FileProtocolHandler exits 0 on failure; Start-Process reports it.
	const script = `$ErrorActionPreference = 'Stop'; Start-Process -FilePath ${powerShellQuote(target)} -PassThru | Out-Null`;
	return { command: "powershell", args: ["-NoProfile", "-NonInteractive", "-Command", script] };
}

function powerShellQuote(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

function linkUri(target: string): string {
	const clean = target.replace(/[\u0000-\u001f\u007f]/g, "");
	if (SCHEME.test(clean)) return clean;
	try {
		return pathToFileURL(clean).href;
	} catch {
		return clean;
	}
}

function normalizeInput(raw: string): string {
	let value = raw.trim();
	if (!value) return "";
	const markdownLink = /^\[[^\]]*\]\(([^)]+)\)$/.exec(value);
	if (markdownLink) value = markdownLink[1].trim();
	if ((value.startsWith("<") && value.endsWith(">")) || (value.startsWith("`") && value.endsWith("`"))) {
		value = value.slice(1, -1).trim();
	}
	return value.replace(/^@/, "");
}

function expandHome(value: string): string {
	if (value === "~") return homedir();
	if (value.startsWith("~/")) return resolve(homedir(), value.slice(2));
	return value;
}

function existingPath(value: string, cwd: string): string | null {
	const expanded = expandHome(value);
	const path = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
	try {
		statSync(path);
		return path;
	} catch {
		return null;
	}
}

function fileTarget(path: string, line?: number, col?: number): OpenTarget {
	const target: OpenTarget = { kind: "file", target: path, display: path };
	if (line !== undefined) target.line = line;
	if (col !== undefined) target.col = col;
	return target;
}

function resolveFile(value: string, cwd: string): OpenTarget | null {
	const direct = existingPath(value, cwd);
	if (direct) return fileTarget(direct);
	const jump = parseFileJump(value);
	if (!jump) return null;
	const base = existingPath(jump.path, cwd);
	if (!base) return null;
	return fileTarget(base, jump.line, jump.col);
}

function httpTarget(value: string): OpenTarget | null {
	try {
		const url = new URL(value);
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		if (url.username || url.password) return null;
		return { kind: "url", target: url.href, display: url.href };
	} catch {
		return null;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function arrayOf(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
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

function structuredValues(details: unknown): string[] {
	const values: string[] = [];
	if (!isRecord(details)) return values;
	const push = (value: unknown) => {
		if (typeof value === "string" && value.trim()) values.push(value.trim());
	};
	for (const key of ["url", "path", "file", "filePath", "artifactPath", "patchPath"]) push(details[key]);
	for (const value of arrayOf(details.urls)) push(value);
	for (const value of arrayOf(details.files)) push(value);
	for (const item of arrayOf(details.results)) {
		if (!isRecord(item)) continue;
		push(item.url);
		push(item.path);
		push(item.file);
	}
	return values;
}

function attachmentValues(content: unknown): string[] {
	const values: string[] = [];
	for (const part of arrayOf(content)) {
		if (!isRecord(part) || (part.type !== "file" && part.type !== "image")) continue;
		if (typeof part.path === "string") values.push(part.path);
		else if (isRecord(part.source) && typeof part.source.path === "string") values.push(part.source.path);
	}
	return values;
}

function harvestEntry(entry: unknown, cwd: string, add: AddTarget): void {
	if (!isRecord(entry)) return;
	const message = isRecord(entry.message) ? entry.message : undefined;
	const role = typeof message?.role === "string" ? message.role : undefined;
	const provenance: Provenance =
		entry.type === "message" && role === "user"
			? "user"
			: role === "toolResult" || role === "tool"
				? "tool"
				: "assistant";

	for (const value of structuredValues(message?.details ?? entry.details)) {
		const resolved = resolveTarget(value, cwd);
		if (resolved) add(resolved, provenance);
	}
	for (const value of attachmentValues(message?.content ?? entry.content)) {
		const resolved = resolveTarget(value, cwd);
		if (resolved) add(resolved, provenance);
	}
	const text =
		entry.type === "custom_message" && typeof entry.content === "string" ? entry.content : messageText(message);
	harvestText(text, cwd, provenance, add);
}

function harvestText(text: string, cwd: string, provenance: Provenance, add: AddTarget): void {
	if (!text) return;
	for (const match of text.matchAll(URL_PATTERN)) {
		const resolved = resolveTarget(stripUrlPunctuation(match[0]), cwd);
		if (resolved) add(resolved, provenance);
	}
	for (const token of text.replace(URL_REMOVAL, " ").match(/\S+/g) ?? []) {
		const candidate = stripToken(token);
		if (candidate.length < 2 || !looksLikePath(candidate)) continue;
		const resolved = resolveTarget(candidate, cwd);
		if (resolved) add(resolved, provenance);
	}
}

function stripToken(token: string): string {
	const trimmed = stripUrlPunctuation(token);
	if (isNumericHost(trimmed)) return trimmed;
	const candidate = stripUrlPunctuation(trimmed.replace(TOKEN_LEAD, ""));
	return candidate.replace(TOKEN_TRAIL, "");
}

function looksLikePath(value: string): boolean {
	return /[\\/]/.test(value) || /\.[A-Za-z0-9]{1,8}$/.test(value) || /^[~.]/.test(value);
}
