/** One invocation contract for the sync child CLI and the in-process async session. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type PermissionMode, readSessionState } from "../shared/session-state.ts";

export const PERMISSION_ENV = "PI_DEV_PERMISSION_MODE";
const PERMISSION_MODES: readonly PermissionMode[] = ["full", "ask", "auto", "strict"];
const EXTRA_PROMPT_HEADER = "Additional instructions from the parent:";

function isPermissionMode(value: unknown): value is PermissionMode {
	return typeof value === "string" && PERMISSION_MODES.includes(value as PermissionMode);
}

/** The parent session's mode, or the env contract when this process is itself a delegate. */
export function resolvePermissionMode(ctx?: ExtensionContext): PermissionMode {
	if (ctx) {
		try {
			const mode = readSessionState(ctx).permissionMode;
			if (isPermissionMode(mode)) return mode;
		} catch {
			// A headless context without a session branch carries no persisted mode.
		}
	}
	const fromEnv = process.env[PERMISSION_ENV]?.trim();
	return isPermissionMode(fromEnv) ? fromEnv : "full";
}

export interface InvocationInput {
	systemPrompt: string;
	extraPrompt?: string;
	/** Model from agent config or frontmatter; wins over `sessionModel`. */
	model?: string;
	/** Parent session model, used when nothing else names one. */
	sessionModel?: string;
	/** Explicit thinking level from agent config or frontmatter. */
	thinking?: string;
	/** Parent thinking level, inherited when the invocation names none. */
	parentThinking?: string;
	/** Known `provider/model` ids; an explicit model outside the list fails fast. */
	availableModels?: readonly string[];
	permissionMode?: PermissionMode;
	tools: readonly string[];
	writes: boolean;
}

export interface Invocation {
	systemPrompt: string;
	model: string | undefined;
	/** True when config or frontmatter named the model, so an unknown name must fail fast. */
	modelExplicit: boolean;
	thinking: string | undefined;
	tools: string[];
	writes: boolean;
	permissionMode: PermissionMode;
	env: Record<string, string>;
}

export type InvocationResolution = { ok: true; invocation: Invocation } | { ok: false; error: string };

function composeSystemPrompt(systemPrompt: string, extraPrompt: string | undefined): string {
	const extra = extraPrompt?.trim();
	return extra ? `${systemPrompt.trimEnd()}\n\n${EXTRA_PROMPT_HEADER}\n${extra}` : systemPrompt;
}

/** Say why an explicit model cannot run here, or `undefined` when it is known or unverifiable. */
function validateModel(model: string | undefined, available: readonly string[] | undefined): string | undefined {
	if (!model || !available || available.length === 0) return undefined;
	if (available.includes(model)) return undefined;
	const sample = available.slice(0, 8).join(", ");
	const more = available.length > 8 ? "…" : "";
	return `Unknown model "${model}". Known models: ${sample}${more}. Set one in /subagents or omit it to inherit.`;
}

export function resolveInvocation(input: InvocationInput): InvocationResolution {
	const explicit = input.model?.trim();
	const model = explicit || input.sessionModel?.trim() || undefined;
	const problem = explicit ? validateModel(model, input.availableModels) : undefined;
	if (problem) return { ok: false, error: problem };
	const permissionMode = input.permissionMode ?? "full";
	const thinking = input.thinking?.trim();
	const level = thinking && thinking !== "inherit" ? thinking : input.parentThinking;
	return {
		ok: true,
		invocation: {
			systemPrompt: composeSystemPrompt(input.systemPrompt, input.extraPrompt),
			model,
			modelExplicit: Boolean(explicit),
			thinking: level,
			tools: [...input.tools],
			writes: input.writes,
			permissionMode,
			env: permissionMode === "full" ? {} : { [PERMISSION_ENV]: permissionMode },
		},
	};
}

export function batchLimitError(count: number, cap: number): string | undefined {
	if (count <= cap) return undefined;
	return `${count} tasks exceed the concurrency cap of ${cap}. Raise it in /subagents or split the batch.`;
}

export interface DispatchGate {
	allowed: boolean;
	reason?: string;
}

/** A delegate is not gated, so a restricted parent must confirm a writing batch. */
export function dispatchGate(mode: PermissionMode, writes: boolean): DispatchGate {
	if (mode === "full" || !writes) return { allowed: true };
	return {
		allowed: false,
		reason: `Permissions are "${mode}": a writing delegate runs isolated and cannot be gated mid-run.`,
	};
}

export interface DelegateResourceOptions {
	cwd: string;
	agentDir: string;
	noExtensions: boolean;
	noSkills: boolean;
	noPromptTemplates: boolean;
	noThemes: boolean;
	appendSystemPrompt: string[];
}

/** The async counterpart of `--append-system-prompt`: same base prompt, same AGENTS.md. */
export function delegateResourceOptions(
	invocation: Invocation,
	cwd: string,
	agentDir: string,
): DelegateResourceOptions {
	return {
		cwd,
		agentDir,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		appendSystemPrompt: [invocation.systemPrompt],
	};
}
