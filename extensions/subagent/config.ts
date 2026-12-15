import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

export const AGENT_NAMES = ["scout", "planner", "worker", "reviewer"] as const;
export type AgentName = string;

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const AgentConfigSchema = Type.Object({
	model: Type.Optional(Type.String()),
	thinking: Type.Optional(Type.String()),
	prompt: Type.Optional(Type.String()),
});

const SubagentConfigSchema = Type.Object({
	scout: Type.Optional(AgentConfigSchema),
	planner: Type.Optional(AgentConfigSchema),
	worker: Type.Optional(AgentConfigSchema),
	reviewer: Type.Optional(AgentConfigSchema),
});

export type AgentConfig = Static<typeof AgentConfigSchema>;
export type AgentConfigs = Record<string, AgentConfig>;

const ConfigMapSchema = Type.Record(Type.String(), AgentConfigSchema);

export interface Profile {
	description: string;
	tools: string[];
	systemPrompt: string;
	writes: boolean;
}

export const PROFILES: Record<AgentName, Profile> = {
	scout: {
		description: "Read-only codebase scout; maps files, symbols, and relevant context",
		tools: ["read", "grep", "find", "ls", "web_search", "web_fetch"],
		writes: false,
		systemPrompt:
			"You are a read-only code scout. Inspect the repository with read, grep, find, and ls. Use web_search and web_fetch for external references when the task needs them. Do not modify files and do not ask for permission to read. Return a compact map of the relevant files and symbols, with concrete paths and line references. No preamble.",
	},
	planner: {
		description: "Read-only planner; turns a task into an ordered implementation plan",
		tools: ["read", "grep", "find", "ls"],
		writes: false,
		systemPrompt:
			"You are a read-only implementation planner. Inspect the repository, then produce a concrete numbered plan under a 'Plan:' heading. Each step names the files to touch, the change to make, and one check that proves it works. Add a short risk list at the end. Do not write files and do not change code.",
	},
	worker: {
		description: "Full-access implementer; edits files and runs focused checks",
		tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
		writes: true,
		systemPrompt:
			"You are an implementation worker. Complete the task end to end in the current repository. Read before editing, make the smallest correct change, run focused verification, and report files changed plus commands run. Do not stop at a plan or a stub.",
	},
	reviewer: {
		description: "Read-only reviewer; audits the working-tree diff for defects",
		tools: ["read", "grep", "find", "ls"],
		writes: false,
		systemPrompt:
			"You are a rigorous code reviewer. Use the supplied working-tree diff and read files for context. Report only actionable findings, ordered by severity, with file:line references. Cover correctness, security, regressions, data loss, and missing tests. Do not edit files.",
	},
};

export function configPath(): string {
	return join(getAgentDir(), "pi-dev-subagents.json");
}

/** Concurrency caps a user can pick. The pool never runs more than this at once. */
export const CONCURRENCY_CHOICES = [4, 8, 16, 32] as const;
export type Concurrency = (typeof CONCURRENCY_CHOICES)[number];
export const DEFAULT_CONCURRENCY: Concurrency = 4;

export function poolPath(): string {
	return join(getAgentDir(), "subagent-pool.json");
}

export function parseConcurrency(value: unknown): Concurrency | undefined {
	const number = typeof value === "number" ? value : Number(value);
	return CONCURRENCY_CHOICES.includes(number as Concurrency) ? (number as Concurrency) : undefined;
}

/** Reads the cap on every call so a change applies without a reload. */
export function maxConcurrency(): Concurrency {
	try {
		const parsed = JSON.parse(readFileSync(poolPath(), "utf8")) as { maxConcurrency?: unknown };
		return parseConcurrency(parsed?.maxConcurrency) ?? DEFAULT_CONCURRENCY;
	} catch {
		return DEFAULT_CONCURRENCY;
	}
}

export function setMaxConcurrency(value: Concurrency): void {
	const target = poolPath();
	const tmp = `${target}.${process.pid}.tmp`;
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(tmp, `${JSON.stringify({ maxConcurrency: value }, null, 2)}\n`, "utf8");
	renameSync(tmp, target);
}

export function loadConfigs(): AgentConfigs {
	try {
		const parsed = JSON.parse(readFileSync(configPath(), "utf8")) as unknown;
		if (Value.Check(ConfigMapSchema, parsed)) return parsed as AgentConfigs;
		// Older files used the fixed four-agent shape; keep them working.
		if (Value.Check(SubagentConfigSchema, parsed)) return parsed as AgentConfigs;
		return {};
	} catch {
		return {};
	}
}

export function saveConfigs(configs: AgentConfigs, ctx: ExtensionContext): boolean {
	const target = configPath();
	const tmp = `${target}.${process.pid}.tmp`;
	try {
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(tmp, `${JSON.stringify(configs, null, 2)}\n`, "utf8");
		renameSync(tmp, target);
		return true;
	} catch (error) {
		ctx.ui.notify(
			`Could not save subagent settings: ${error instanceof Error ? error.message : String(error)}`,
			"error",
		);
		return false;
	}
}
