import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME, VERSION, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	backgroundAnsi,
	foregroundAnsi,
	isAppleTerminalSession,
	rgbColor,
	truncateToWidth,
	visibleWidth,
	type Color,
} from "@earendil-works/pi-tui";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";

const LABEL_WIDTH = "EXTENSIONS".length;
const GUTTER = 2 + LABEL_WIDTH + 1;
/** Prefixes with fewer skills than this stay in "other" instead of getting their own line. */
const FAMILY_MIN = 3;
const SEP = " · ";

interface Resources {
	context: string[];
	skills: string[];
	prompts: string[];
	extensions: string[];
}

interface Family {
	name: string;
	items: string[];
}

interface HeaderComponent {
	render(width: number): readonly string[];
	invalidate(): void;
	setExpanded(expanded: boolean): void;
}

// Pi brand pixels for the small 2-row mark.
const CORAL = rgbColor(228, 138, 122);
const LOGO_BLUE = rgbColor(79, 142, 179);
const LOGO_YELLOW = rgbColor(234, 182, 93);
// Opt-in Cyberpunk neon palette via PI_STARTUP_PALETTE=neon.
const HUD_YELLOW = rgbColor(252, 238, 10);
const HUD_CYAN = rgbColor(0, 240, 255);
const HUD_RED = rgbColor(255, 0, 60);
const RESET = "\x1b[0m";

function decodeXml(value: string): string {
	return value
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&");
}

function readPromptNames(dir: string, into: Set<string>): void {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (entry.name.startsWith(".")) continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) readPromptNames(full, into);
		else if (extname(entry.name) === ".md") into.add(basename(entry.name, ".md"));
	}
}

/** A folder counts only when it holds an entry Pi's loader would load. */
function hasExtensionEntry(dir: string): boolean {
	for (const name of ["index.ts", "index.js"]) {
		if (existsSync(join(dir, name))) return true;
	}
	try {
		const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
		return Array.isArray(manifest?.pi?.extensions) && manifest.pi.extensions.length > 0;
	} catch {
		return false;
	}
}

function readExtensionNames(dir: string, into: Set<string>): void {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (hasExtensionEntry(full)) into.add(entry.name);
		} else if ([".ts", ".js"].includes(extname(entry.name))) {
			into.add(basename(entry.name, extname(entry.name)));
		}
	}
}

// Skills and context files come from the live system prompt, so the panel shows what the model got.
// Prompt templates and extensions have no such channel and are read from the directories Pi scans.
function collectResources(systemPrompt: string, cwd: string): Resources {
	const context = [...systemPrompt.matchAll(/<project_instructions path="([^"]*)"/g)].map((m) => decodeXml(m[1] ?? ""));
	const skills = [...systemPrompt.matchAll(/<skill>\s*<name>([^<]*)<\/name>/g)].map((m) => decodeXml(m[1] ?? ""));

	const agentDir = getAgentDir();
	const promptSet = new Set<string>();
	readPromptNames(join(agentDir, "prompts"), promptSet);
	readPromptNames(join(cwd, CONFIG_DIR_NAME, "prompts"), promptSet);

	const extensionSet = new Set<string>();
	readExtensionNames(join(agentDir, "extensions"), extensionSet);
	readExtensionNames(join(cwd, CONFIG_DIR_NAME, "extensions"), extensionSet);

	return {
		context,
		skills,
		prompts: [...promptSet].sort((a, b) => a.localeCompare(b)),
		extensions: [...extensionSet].sort((a, b) => a.localeCompare(b)),
	};
}

function logoLines(theme: Theme): string[] | undefined {
	if (isAppleTerminalSession()) return undefined;
	const mode = theme.getColorMode();
	const fg = (color: Color) => foregroundAnsi(color, mode);
	const top = `${fg(CORAL)}${backgroundAnsi(LOGO_BLUE, mode)}▀${RESET}${fg(CORAL)}▀█${RESET} `;
	const bottom = `${fg(LOGO_BLUE)}█▀${RESET} ${fg(LOGO_YELLOW)}█${RESET}`;
	return [top, bottom];
}

function wordmark(theme: Theme): string {
	const mode = theme.getColorMode();
	return `${foregroundAnsi(CORAL, mode)}P${RESET}${foregroundAnsi(LOGO_YELLOW, mode)}i${RESET}`;
}

function shortenPath(path: string, cwd: string): string {
	const home = process.env.HOME ?? "";
	if (path.startsWith(`${cwd}/`)) return path.slice(cwd.length + 1);
	if (home && path.startsWith(`${home}/`)) return `~/${path.slice(home.length + 1)}`;
	return path;
}

/** Groups skills by the prefix before the first dash, so 37 opengame skills take one line. */
function skillFamilies(skills: string[]): Family[] {
	const byPrefix = new Map<string, string[]>();
	for (const skill of skills) {
		const dash = skill.indexOf("-");
		const key = dash > 0 ? skill.slice(0, dash) : "other";
		const list = byPrefix.get(key) ?? [];
		list.push(skill);
		byPrefix.set(key, list);
	}
	const families: Family[] = [];
	const claimed = new Set<string>();
	for (const [name, items] of byPrefix) {
		if (name === "other" || items.length < FAMILY_MIN) continue;
		claimed.add(name);
		families.push({ name, items: items.sort((a, b) => a.localeCompare(b)) });
	}
	families.sort((a, b) => b.items.length - a.items.length || a.name.localeCompare(b.name));
	const rest = skills.filter((skill) => {
		const dash = skill.indexOf("-");
		return !claimed.has(dash > 0 ? skill.slice(0, dash) : "other");
	});
	if (rest.length > 0) families.push({ name: "other", items: rest.sort((a, b) => a.localeCompare(b)) });
	return families;
}

/** Joins styled tokens with separators, wrapping onto new lines. `indent` holds continuation width. */
function joinTokens(tokens: string[], indent: number, width: number, sep: string): string[] {
	const lines: string[] = [];
	let current = "";
	for (const token of tokens) {
		if (!current) {
			current = token;
			continue;
		}
		const candidate = current + sep + token;
		if (indent + visibleWidth(candidate) > width) {
			lines.push(current);
			current = token;
		} else {
			current = candidate;
		}
	}
	if (current) lines.push(current);
	return lines;
}

function createHeader(theme: Theme, resources: Resources, cwd: string): HeaderComponent {
	let expanded = false;
	let cacheWidth: number | undefined;
	let cacheExpanded: boolean | undefined;
	let cacheLines: readonly string[] | undefined;

	const neon = process.env.PI_STARTUP_PALETTE === "neon";
	const families = skillFamilies(resources.skills);

	const mode = () => theme.getColorMode();
	const paint = (color: Color, text: string) => `${foregroundAnsi(color, mode())}${text}${RESET}`;

	const primary = (text: string) => (neon ? paint(HUD_YELLOW, text) : theme.fg("mdHeading", text));
	const accent = (text: string) => (neon ? paint(HUD_CYAN, text) : theme.fg("accent", text));
	const bullet = (text: string) => (neon ? paint(HUD_RED, text) : theme.fg("customMessageLabel", text));
	const sep = neon ? " ▪ " : theme.fg("borderMuted", SEP);
	const subSep = neon ? " ▫ " : theme.fg("borderMuted", " · ");
	const label = (text: string) => primary(text.toUpperCase().padEnd(LABEL_WIDTH));

	const rows = (name: string, width: number, tokens: string[]): string[] => {
		if (tokens.length === 0) return [];
		const head = `${bullet("▸")} ${label(name)} `;
		const indent = " ".repeat(GUTTER);
		return joinTokens(tokens, GUTTER, width, sep).map((line, index) => (index === 0 ? head : indent) + line);
	};

	const collapsedSkills = (): string[] => {
		const tokens = [accent(String(resources.skills.length))];
		for (const family of families) {
			tokens.push(`${theme.fg("muted", family.name)} ${accent(String(family.items.length))}`);
		}
		return tokens;
	};

	const expandedSkills = (width: number): string[] => {
		const nameWidth = Math.max(1, ...families.map((family) => family.name.length)) + 2;
		const nameGutter = GUTTER + nameWidth;
		const lines = [`${bullet("▸")} ${label("skills")} ${accent(String(resources.skills.length))}`];
		for (const family of families) {
			const prefix = family.name === "other" ? "" : `${family.name}-`;
			const tokens = family.items.map((item) =>
				theme.fg("muted", prefix && item.startsWith(prefix) ? item.slice(prefix.length) : item),
			);
			joinTokens(tokens, nameGutter, width, subSep).forEach((line, index) => {
				const lead =
					index === 0 ? `${" ".repeat(GUTTER)}${primary(family.name.padEnd(nameWidth))}` : " ".repeat(nameGutter);
				lines.push(lead + line);
			});
		}
		return lines;
	};

	const hint = (key: string, action: string) => `${accent(key)} ${theme.fg("dim", action)}`;

	const invalidate = () => {
		cacheWidth = undefined;
		cacheExpanded = undefined;
		cacheLines = undefined;
	};

	return {
		setExpanded(value: boolean) {
			if (expanded === value) return;
			expanded = value;
			invalidate();
		},
		invalidate,
		render(width: number): readonly string[] {
			if (cacheLines && cacheWidth === width && cacheExpanded === expanded) {
				return cacheLines;
			}

			const logo = logoLines(theme);
			const version = primary(`v${VERSION}`);
			const lines: string[] = [logo ? `${logo[0]} ${version}` : `${wordmark(theme)} ${version}`];
			if (logo) lines.push(logo[1]);

			lines.push(
				...rows(
					"context",
					width,
					resources.context.map((path) => theme.fg("muted", shortenPath(path, cwd))),
				),
			);
			if (resources.skills.length > 0) {
				lines.push(...(expanded ? expandedSkills(width) : rows("skills", width, collapsedSkills())));
			}
			const withCount = (size: number, tokens: string[]) =>
				size > 0 ? [accent(String(size)), ...tokens] : tokens;
			lines.push(
				...rows(
					"prompts",
					width,
					withCount(
						resources.prompts.length,
						resources.prompts.map((name) => accent(`/${name}`)),
					),
				),
			);
			lines.push(
				...rows(
					"extensions",
					width,
					withCount(
						resources.extensions.length,
						resources.extensions.map((name) => theme.fg("muted", name)),
					),
				),
			);

			lines.push(
				[
					hint("ctrl+o", expanded ? "collapse" : "expand"),
					hint("/", "cmd"),
					hint("!", "shell"),
					hint("ctrl+c", "abort"),
				].join(theme.fg("borderMuted", " · ")),
			);

			const clipped = lines.map((line) => truncateToWidth(line, width, "…"));
			cacheWidth = width;
			cacheExpanded = expanded;
			cacheLines = clipped;
			return clipped;
		},
	};
}

export default function startupPanel(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		const resources = collectResources(ctx.getSystemPrompt() ?? "", ctx.cwd);
		ctx.ui.setHeader((_tui, theme) => createHeader(theme, resources, ctx.cwd));
	});
}
