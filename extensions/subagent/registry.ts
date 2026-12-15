import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { AGENT_NAMES, PROFILES } from "./config.ts";

export const TOOL_NAMES = [
	"read",
	"bash",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
	"web_search",
	"web_fetch",
] as const;
export const WEB_TOOL_NAMES = ["web_search", "web_fetch"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export type AgentSource = "builtin" | "user" | "pstack";

export interface AgentDefinition {
	name: string;
	description: string;
	tools: ToolName[];
	writes: boolean;
	diff: boolean;
	model?: string;
	thinking?: string;
	body: string;
	source: AgentSource;
	path?: string;
}

export interface RegistryResult {
	agents: AgentDefinition[];
	warnings: string[];
}

export interface ParseResult {
	agent?: AgentDefinition;
	error?: string;
}

const DEFAULT_TOOLS: ToolName[] = ["read", "grep", "find", "ls"];

function frontmatter(text: string): { meta: Map<string, string>; body: string } {
	const normalized = text.replaceAll("\r\n", "\n");
	if (!normalized.startsWith("---\n")) return { meta: new Map(), body: normalized.trim() };
	const end = normalized.indexOf("\n---", 4);
	if (end === -1) return { meta: new Map(), body: normalized.trim() };
	const meta = new Map<string, string>();
	const lines = normalized.slice(4, end).split("\n");
	for (let i = 0; i < lines.length; i++) {
		const match = /^([a-z0-9_-]+):[ \t]*(.*)$/i.exec(lines[i]!);
		if (!match) continue;
		const value = match[2]!.trim();
		if (value) {
			meta.set(match[1]!.toLowerCase(), value);
			continue;
		}
		const items: string[] = [];
		for (let j = i + 1; j < lines.length; j++) {
			const item = /^[ \t]+-[ \t]+(.*)$/.exec(lines[j]!);
			if (!item) break;
			items.push(item[1]!.trim());
			i = j;
		}
		if (items.length) meta.set(match[1]!.toLowerCase(), items.join(","));
	}
	return { meta, body: normalized.slice(normalized.indexOf("\n", end + 1) + 1).trim() };
}

function listValue(value: string | undefined): string[] | undefined {
	if (!value) return undefined;
	const items = value
		.trim()
		.replace(/^\[|\]$/g, "")
		.split(",")
		.map((item) => item.trim().replace(/^["']|["']$/g, ""))
		.filter(Boolean);
	return items.length ? items : undefined;
}

function booleanValue(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	if (value === "true") return true;
	if (value === "false") return false;
	return undefined;
}

export function validAgentName(name: string): boolean {
	return /^[a-z0-9][a-z0-9-]*$/.test(name) && name.length <= 64;
}

export function parseAgentDefinition(text: string, path: string, source: AgentSource = "user"): ParseResult {
	const { meta, body } = frontmatter(text);
	const name = meta.get("name")?.replace(/^["']|["']$/g, "").trim();
	if (!name) return { error: `${path}: missing name` };
	if (!validAgentName(name)) return { error: `${path}: invalid name "${name}"` };
	const description = meta.get("description")?.replace(/^["']|["']$/g, "").trim();
	if (!description) return { error: `${path}: missing description` };
	if (!body) return { error: `${path}: empty system prompt` };

	const toolsRaw = listValue(meta.get("tools")) ?? DEFAULT_TOOLS;
	const unknown = toolsRaw.filter((tool) => !TOOL_NAMES.includes(tool as ToolName));
	if (unknown.length) return { error: `${path}: unknown tools ${unknown.join(", ")}` };
	const tools = [...new Set(toolsRaw)] as ToolName[];
	const writes = booleanValue(meta.get("writes")) ?? tools.some((tool) => tool === "edit" || tool === "write");
	if ((tools.includes("edit") || tools.includes("write")) && !writes) {
		return { error: `${path}: edit/write tools require writes: true` };
	}

	const declaredSource = meta.get("source")?.replace(/^["']|["']$/g, "").trim();
	const finalSource: AgentSource =
		declaredSource === "pstack" || declaredSource === "builtin" || declaredSource === "user" ? declaredSource : source;

	return {
		agent: {
			name,
			description: description.length > 180 ? `${description.slice(0, 177)}...` : description,
			tools,
			writes,
			diff: booleanValue(meta.get("diff")) ?? false,
			...(meta.get("model")?.trim() ? { model: meta.get("model")!.trim() } : {}),
			...(meta.get("thinking")?.trim() ? { thinking: meta.get("thinking")!.trim() } : {}),
			body,
			source: finalSource,
			path,
		},
	};
}

/** The four built-ins come from config.ts so their prompts stay in one place. */
export function builtinDefinitions(): AgentDefinition[] {
	return AGENT_NAMES.map((name) => {
		const profile = PROFILES[name];
		return {
			name,
			description: profile.description,
			tools: [...profile.tools] as ToolName[],
			writes: profile.writes,
			diff: name === "reviewer",
			body: profile.systemPrompt,
			source: "builtin" as const,
		};
	});
}

export function agentsDir(): string {
	return join(getAgentDir(), "agents");
}

export function loadAgents(): RegistryResult {
	return loadAgentRegistry(agentsDir());
}

export function loadAgentRegistry(agentsDir: string): RegistryResult {
	const agents: AgentDefinition[] = builtinDefinitions();
	const warnings: string[] = [];
	const names = new Set(agents.map((agent) => agent.name));
	if (!existsSync(agentsDir)) return { agents, warnings };

	let entries: string[];
	try {
		entries = readdirSync(agentsDir)
			.filter((name) => name.endsWith(".md"))
			.sort();
	} catch (error) {
		warnings.push(`Cannot read ${agentsDir}: ${error instanceof Error ? error.message : String(error)}`);
		return { agents, warnings };
	}

	for (const entry of entries) {
		const path = join(agentsDir, entry);
		let text: string;
		try {
			text = readFileSync(path, "utf8");
		} catch (error) {
			warnings.push(`Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
			continue;
		}
		const parsed = parseAgentDefinition(text, path);
		if (!parsed.agent) {
			warnings.push(parsed.error!);
			continue;
		}
		if (names.has(parsed.agent.name)) {
			warnings.push(`${path}: duplicate agent "${parsed.agent.name}" ignored`);
			continue;
		}
		names.add(parsed.agent.name);
		agents.push(parsed.agent);
	}
	return { agents, warnings };
}

export function serializeAgentDefinition(agent: AgentDefinition): string {
	const lines = [
		"---",
		`name: ${agent.name}`,
		`description: ${agent.description}`,
		`tools: [${agent.tools.join(", ")}]`,
		`writes: ${agent.writes}`,
		`diff: ${agent.diff}`,
		...(agent.model ? [`model: ${agent.model}`] : []),
		...(agent.thinking ? [`thinking: ${agent.thinking}`] : []),
		`source: ${agent.source}`,
		"---",
		"",
		agent.body.trim(),
		"",
	];
	return lines.join("\n");
}

export function writeAgentDefinition(agentsDir: string, agent: AgentDefinition): string {
	mkdirSync(agentsDir, { recursive: true });
	const target = join(agentsDir, `${agent.name}.md`);
	const tmp = `${target}.${process.pid}.tmp`;
	writeFileSync(tmp, serializeAgentDefinition(agent), "utf8");
	renameSync(tmp, target);
	return target;
}

export function deleteAgentDefinition(agentsDir: string, name: string): void {
	const target = join(agentsDir, `${name}.md`);
	if (!existsSync(target)) throw new Error(`No user agent file for ${name}`);
	rmSync(target);
}
