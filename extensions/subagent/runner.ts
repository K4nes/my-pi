import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import type { Usage as PiUsage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { clipTaskOutput } from "./artifacts.ts";
import { type AgentName, loadConfigs, maxConcurrency, type Profile } from "./config.ts";
import { type Invocation, resolveInvocation, resolvePermissionMode } from "./invocation.ts";
import { loadAgents } from "./registry.ts";
import { createIdleWatchdog, formatIdleStallError, resolveSubagentIdleMs } from "./watchdog.ts";

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	cacheWrite1h?: number;
	reasoning?: number;
	imageOutput?: number;
}

/** Where a delegate runs: the parent tree, or its own detached git worktree. */
export type Isolation = "shared" | "worktree";

export interface WorktreeSummary {
	dir: string;
	/** `git diff --stat` of the delegate's tree; empty when nothing changed. */
	diffstat: string;
	patchPath?: string;
	applied?: { ok: boolean; conflict?: string };
}

export interface AgentResult {
	agent: AgentName;
	model: string | undefined;
	/** Provider reported on the child's messages; used to attribute usage, not for display. */
	provider?: string;
	/** Model reported on the child's messages; the configured name may be an alias. */
	responseModel?: string;
	task: string;
	status: "running" | "completed" | "failed" | "skipped" | "aborted" | "timeout" | "budget";
	output: string;
	error: string | undefined;
	toolCalls: number;
	lastTool?: string;
	usage: Usage;
	durationMs: number;
	exitCode: number | null;
	/** Attempts spent once a retrying scheduler is in play. */
	attempts?: number;
	retried?: boolean;
	/** Full output, saved under the runs directory. */
	artifactPath?: string;
	worktree?: WorktreeSummary;
}

export interface AsyncDetails {
	id: string;
	agent: string;
}

export interface SubagentDetails {
	results: AgentResult[];
	isError: boolean;
	/** Present when the call dispatched async work instead of waiting for it. */
	async?: AsyncDetails[];
}

export interface TaskRequest {
	agent: AgentName;
	task: string;
	context?: string;
	/** Overrides the session cwd, which is how a worktree delegate is pointed at its tree. */
	cwd?: string;
	isolation?: Isolation;
	/** Land the worktree patch in the parent tree once the delegate finishes. */
	applyPatch?: boolean;
	/** JSON Schema the delegate's output must satisfy. */
	outputSchema?: Record<string, unknown>;
}

export function clip(text: string, limit: number): string {
	if (text.length <= limit) return text;
	return `${text.slice(0, limit)}\n\n[truncated ${text.length - limit} chars]`;
}

export function invocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	const virtual =
		!script ||
		script.startsWith("/$bunfs/root/") ||
		/^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(script);
	if (script && !virtual && existsSync(script)) {
		return { command: process.execPath, args: [script, ...args] };
	}
	const executable = basename(process.execPath).toLowerCase();
	if (/^(node|bun)(\.exe)?$/.test(executable)) return { command: "pi", args };
	return { command: process.execPath, args };
}

/**
 * Build CLI arguments for the child Pi process. The prompt itself is piped via
 * stdin rather than passed in argv to avoid `E2BIG` on large diffs and leaking
 * repository contents into `ps` output.
 */
export function childArgs(invocation: Invocation): string[] {
	const args = [
		"--mode",
		"json",
		"-p",
		"--no-session",
		"--no-extensions",
		"--no-mcp",
		"--no-approve",
		"--no-skills",
		"--tools",
		invocation.tools.join(","),
		"--append-system-prompt",
		invocation.systemPrompt,
	];
	if (invocation.model) args.push("--model", invocation.model);
	if (invocation.thinking) args.push("--thinking", invocation.thinking);
	return args;
}

export function buildPrompt(profile: Profile, request: TaskRequest, cwd: string): string {
	const sections = [
		`You are the "${request.agent}" subagent working in ${cwd}.`,
		request.context ? `Parent context:\n${request.context}` : "",
		`Task:\n${request.task}`,
		profile.writes
			? "Rules: work only in the current repository; never touch secrets or VCS internals; run focused checks; return the final result, not progress narration."
			: "Rules: read-only. Do not modify files or run mutating commands. Return the final result, not progress narration.",
	];
	return sections.filter(Boolean).join("\n\n");
}

function gitErrorLine(result: { code: number; stderr: string }, fallback: string): string {
	const line = result.stderr
		.split("\n")
		.map((entry) => entry.trim())
		.find(Boolean);
	return (line ?? fallback).replace(/^(fatal|error|warning):\s*/i, "");
}

async function workingTreeDiff(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	signal: AbortSignal | undefined,
): Promise<string> {
	const status = await pi.exec("git", ["status", "--short"], { cwd: ctx.cwd, timeout: 5_000, signal });
	if (status.code !== 0) {
		return `(no working-tree snapshot: ${gitErrorLine(status, `git status exited with code ${status.code}`)})`;
	}
	const diffOptions = { cwd: ctx.cwd, timeout: 15_000, signal };
	let diff = await pi.exec("git", ["diff", "--no-color", "--no-ext-diff", "HEAD"], diffOptions);
	const warnings: string[] = [];
	if (diff.code !== 0) {
		warnings.push(
			`Warning: \`git diff HEAD\` failed with code ${diff.code}: ${gitErrorLine(diff, "unknown error")}`,
		);
		diff = await pi.exec("git", ["diff", "--no-color", "--no-ext-diff"], diffOptions);
		if (diff.code !== 0) {
			warnings.push(`Warning: \`git diff\` failed with code ${diff.code}: ${gitErrorLine(diff, "unknown error")}`);
		}
	}
	const body = [
		warnings.join("\n"),
		status.stdout.trim() ? `Status:\n${status.stdout.trim()}` : "",
		diff.stdout.trim(),
	]
		.filter(Boolean)
		.join("\n\n");
	return body ? clip(body, 30_000) : "(working tree is clean)";
}

export interface PartialState {
	text: string;
	toolCalls: number;
	lastTool: string | undefined;
	usage: Usage;
	provider?: string;
	responseModel?: string;
	stopReason: string | undefined;
	error: string | undefined;
}

export function parseEventLine(line: string, result: PartialState): boolean {
	if (!line.trim()) return false;
	let event: unknown;
	try {
		event = JSON.parse(line);
	} catch {
		return false;
	}
	if (typeof event !== "object" || event === null) return false;
	const type = "type" in event ? event.type : undefined;

	if (type === "tool_execution_start" && "toolName" in event && typeof event.toolName === "string") {
		result.lastTool = event.toolName;
		return true;
	}

	if (type !== "message_end" || !("message" in event)) return false;
	const message = event.message;
	if (typeof message !== "object" || message === null) return false;
	if (!("role" in message) || message.role !== "assistant") return false;

	if ("provider" in message && typeof message.provider === "string") result.provider = message.provider;
	if ("responseModel" in message && typeof message.responseModel === "string") {
		result.responseModel = message.responseModel;
	} else if ("model" in message && typeof message.model === "string") {
		result.responseModel = message.model;
	}

	const usage = "usage" in message ? message.usage : undefined;
	if (typeof usage === "object" && usage !== null) {
		if ("input" in usage && typeof usage.input === "number") result.usage.input += usage.input;
		if ("output" in usage && typeof usage.output === "number") result.usage.output += usage.output;
		if ("cacheRead" in usage && typeof usage.cacheRead === "number") result.usage.cacheRead += usage.cacheRead;
		if ("cacheWrite" in usage && typeof usage.cacheWrite === "number") result.usage.cacheWrite += usage.cacheWrite;
		if ("cacheWrite1h" in usage && typeof usage.cacheWrite1h === "number") {
			result.usage.cacheWrite1h = (result.usage.cacheWrite1h ?? 0) + usage.cacheWrite1h;
		}
		if ("reasoning" in usage && typeof usage.reasoning === "number") {
			result.usage.reasoning = (result.usage.reasoning ?? 0) + usage.reasoning;
		}
		if ("imageOutput" in usage && typeof usage.imageOutput === "number") {
			result.usage.imageOutput = (result.usage.imageOutput ?? 0) + usage.imageOutput;
		}
		if ("cost" in usage && typeof usage.cost === "object" && usage.cost !== null) {
			if ("total" in usage.cost && typeof usage.cost.total === "number") result.usage.cost += usage.cost.total;
		}
	}
	if ("stopReason" in message && typeof message.stopReason === "string") result.stopReason = message.stopReason;
	if ("errorMessage" in message && typeof message.errorMessage === "string") result.error = message.errorMessage;

	const content = "content" in message ? message.content : undefined;
	if (!Array.isArray(content)) return true;
	let text = "";
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		if ("type" in block && block.type === "toolCall") {
			result.toolCalls++;
			if ("name" in block && typeof block.name === "string") result.lastTool = block.name;
		}
		if ("type" in block && block.type === "text" && "text" in block && typeof block.text === "string") {
			text += block.text;
		}
	}
	if (text.trim()) result.text = text;
	return true;
}

export function killProcessTree(proc: ChildProcess, signal: NodeJS.Signals): void {
	if (proc.exitCode !== null || proc.signalCode !== null) return;
	const pid = proc.pid;
	if (pid && process.platform !== "win32") {
		try {
			// Negative PID kills the entire process group created by detached: true.
			process.kill(-pid, signal);
			return;
		} catch {
			// Fall back to direct child kill.
		}
	}
	try {
		proc.kill(signal);
	} catch {
		// Already exited.
	}
}

export interface PreparedTask {
	request: TaskRequest;
	profile: Profile;
	cwd: string;
	model: string | undefined;
	thinking: string | undefined;
	systemPrompt: string;
	invocation: Invocation;
	args: string[];
	prompt: string;
	started: number;
	partial: PartialState;
	snapshot: (status: AgentResult["status"], error?: string, exitCode?: number | null, output?: string) => AgentResult;
}

/**
 * Resolve one task against the profiles, the per-agent config, and the working tree.
 * Shared by the blocking `runTask` path and the in-process async path.
 */
export async function prepareTask(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	request: TaskRequest,
	signal: AbortSignal | undefined,
	onProgress?: (snapshot: AgentResult) => void,
): Promise<{ ok: true; task: PreparedTask } | { ok: false; result: AgentResult }> {
	// Always read latest config from disk so edits in other sessions take effect immediately.
	const configs = loadConfigs();
	const definition = loadAgents().agents.find((agent) => agent.name === request.agent);
	if (!definition) {
		return {
			ok: false,
			result: {
				agent: request.agent,
				model: undefined,
				task: request.task,
				status: "failed",
				output: "",
				error: `Unknown subagent: ${request.agent}. Run /subagents or /reload.`,
				toolCalls: 0,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
				durationMs: 0,
				exitCode: null,
			},
		};
	}
	const profile: Profile = {
		description: definition.description,
		tools: definition.tools,
		writes: definition.writes,
		systemPrompt: definition.body,
	};
	const config = configs[request.agent];
	const cwd = request.cwd ?? ctx.cwd;
	const configuredThinking = config?.thinking?.trim() || definition.thinking?.trim();
	const resolution = resolveInvocation({
		systemPrompt: profile.systemPrompt,
		...(config?.prompt?.trim() ? { extraPrompt: config.prompt.trim() } : {}),
		...(config?.model?.trim() || definition.model?.trim()
			? { model: config?.model?.trim() || definition.model?.trim() }
			: {}),
		...(ctx.model ? { sessionModel: `${ctx.model.provider}/${ctx.model.id}` } : {}),
		...(configuredThinking && configuredThinking !== "inherit" ? { thinking: configuredThinking } : {}),
		parentThinking: pi.getThinkingLevel(),
		tools: profile.tools,
		writes: profile.writes,
		permissionMode: resolvePermissionMode(ctx),
	});
	const model = resolution.ok ? resolution.invocation.model : undefined;
	const started = Date.now();
	const partial: PartialState = {
		text: "",
		toolCalls: 0,
		lastTool: undefined,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
		stopReason: undefined,
		error: undefined,
	};

	const snapshot = (
		status: AgentResult["status"],
		error: string | undefined = undefined,
		exitCode: number | null = null,
		output = partial.text,
	): AgentResult => ({
		agent: request.agent,
		model,
		...(partial.provider ? { provider: partial.provider } : {}),
		...(partial.responseModel ? { responseModel: partial.responseModel } : {}),
		task: request.task,
		status,
		output,
		error,
		toolCalls: partial.toolCalls,
		lastTool: partial.lastTool,
		usage: { ...partial.usage },
		durationMs: Date.now() - started,
		exitCode,
	});

	if (!resolution.ok) return { ok: false, result: snapshot("failed", resolution.error) };
	const invocation = resolution.invocation;
	const { thinking, systemPrompt } = invocation;

	if (signal?.aborted) return { ok: false, result: snapshot("aborted", "Subagent was aborted before starting.") };
	onProgress?.(snapshot("running"));

	let prompt = buildPrompt(profile, request, cwd);
	if (definition.diff) {
		try {
			prompt = `Working tree snapshot:\n${await workingTreeDiff(pi, ctx, signal)}\n\n${prompt}`;
		} catch (error) {
			return {
				ok: false,
				result: snapshot(
					"failed",
					`Could not capture the working-tree diff: ${error instanceof Error ? error.message : String(error)}`,
				),
			};
		}
		if (signal?.aborted) {
			return { ok: false, result: snapshot("aborted", "Subagent was aborted before starting.") };
		}
	}

	return {
		ok: true,
		task: {
			request,
			profile,
			cwd,
			model,
			thinking,
			systemPrompt,
			invocation,
			args: childArgs(invocation),
			prompt,
			started,
			partial,
			snapshot,
		},
	};
}

export async function runTask(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	request: TaskRequest,
	signal: AbortSignal | undefined,
	onProgress?: (snapshot: AgentResult) => void,
): Promise<AgentResult> {
	const prepared = await prepareTask(pi, ctx, request, signal, onProgress);
	if (!prepared.ok) return prepared.result;
	const { cwd, args, prompt, partial, snapshot, invocation } = prepared.task;
	const childEnv = Object.keys(invocation.env).length > 0 ? { ...process.env, ...invocation.env } : undefined;
	const child = invocation(args);
	const controller = new AbortController();
	let timedOut = false;
	let stalled = false;
	let stderr = "";
	let buffer = "";
	let killTimer: NodeJS.Timeout | undefined;
	const idleMs = resolveSubagentIdleMs();
	const timeout = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, 10 * 60_000);
	timeout.unref?.();
	const idleWatchdog = createIdleWatchdog(idleMs, () => {
		if (timedOut) return;
		stalled = true;
		controller.abort();
	});

	const abort = () => {
		if (timedOut || stalled) return;
		controller.abort();
	};

	const { promise, resolve } = Promise.withResolvers<AgentResult>();
	let settled = false;
	const finish = (result: AgentResult) => {
		if (settled) return;
		settled = true;
		clearTimeout(timeout);
		idleWatchdog.stop();
		clearTimeout(killTimer);
		signal?.removeEventListener("abort", abort);
		onProgress?.(result);
		resolve(result);
	};

	let proc: ChildProcess;
	try {
		proc = spawn(child.command, child.args, {
			cwd,
			shell: false,
			detached: process.platform !== "win32",
			stdio: ["pipe", "pipe", "pipe"],
			...(childEnv ? { env: childEnv } : {}),
		});
	} catch (error) {
		finish(snapshot("failed", error instanceof Error ? error.message : String(error)));
		return promise;
	}

	// Pipe prompt over stdin and close immediately.
	proc.stdin?.on("error", () => {
		// Ignore EPIPE if child exits before consuming stdin.
	});
	proc.stdin?.end(prompt);

	const kill = () => {
		killProcessTree(proc, "SIGTERM");
		killTimer = setTimeout(() => killProcessTree(proc, "SIGKILL"), 3_000);
		killTimer.unref?.();
	};
	controller.signal.addEventListener("abort", kill, { once: true });

	proc.stdout?.on("data", (data: Buffer) => {
		idleWatchdog.touch();
		const lines = data.toString().split("\n");
		lines[0] = buffer + (lines[0] ?? "");
		buffer = lines.pop() ?? "";
		let progressed = false;
		for (const line of lines) {
			if (parseEventLine(line, partial)) progressed = true;
		}
		if (progressed) onProgress?.(snapshot("running"));
	});
	proc.stderr?.on("data", (data: Buffer) => {
		idleWatchdog.touch();
		if (stderr.length < 12_000) stderr += data.toString().slice(0, 12_000 - stderr.length);
	});
	proc.on("error", (error) => finish(snapshot("failed", error.message)));
	proc.on("close", (code, terminationSignal) => {
		if (buffer.trim()) parseEventLine(buffer, partial);
		if (timedOut) {
			finish(snapshot("timeout", "Subagent timed out after 10 minutes.", code));
			return;
		}
		if (stalled && idleMs !== undefined) {
			finish(snapshot("timeout", formatIdleStallError(idleMs, partial.lastTool), code));
			return;
		}
		if (controller.signal.aborted) {
			finish(snapshot("aborted", "Subagent was aborted by the parent.", code));
			return;
		}
		if (terminationSignal) {
			finish(snapshot("failed", `Subagent terminated by ${terminationSignal}.`, code));
			return;
		}
		if (code !== 0) {
			finish(snapshot("failed", partial.error || stderr.trim() || `Subagent exited with code ${code}.`, code));
			return;
		}
		if (partial.stopReason === "error" || partial.stopReason === "aborted") {
			finish(snapshot("failed", partial.error || `Subagent stopped with reason ${partial.stopReason}.`, code));
			return;
		}
		const output = partial.text || "(no final text)";
		const truncated =
			partial.stopReason === "length"
				? "\n\n[output truncated: the subagent reached its output token limit]"
				: "";
		finish(snapshot("completed", undefined, code, `${clip(output, 24_000)}${truncated}`));
	});

	if (signal) {
		if (signal.aborted) abort();
		else signal.addEventListener("abort", abort, { once: true });
	}
	return promise;
}

export async function runPool<T>(
	items: T[],
	concurrency: number,
	run: (item: T, index: number) => Promise<AgentResult>,
): Promise<AgentResult[]> {
	const results = new Array<AgentResult>(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (true) {
			const index = next++;
			if (index >= items.length) return;
			results[index] = await run(items[index], index);
		}
	});
	await Promise.all(workers);
	return results;
}

/** `budget` clips this section and points at `artifactPath` for the rest. */
export function formatResult(result: AgentResult, budget?: number): string {
	const seconds = (result.durationMs / 1_000).toFixed(1);
	const usage =
		result.usage.input + result.usage.output > 0 ? ` · ↑${result.usage.input} ↓${result.usage.output}` : "";
	const retried = (result.attempts ?? 1) > 1 ? ` · ↻${result.attempts}` : "";
	const where = result.artifactPath ? ` · ${result.artifactPath}` : "";
	const header = `## ${result.agent}${result.model ? ` · ${result.model}` : ""} · ${result.status}${retried} · ${seconds}s${usage}${where}`;
	const raw =
		result.status === "completed"
			? result.output || "(no output)"
			: [result.error, result.output].filter(Boolean).join("\n\n") || "(no output)";
	const body = budget === undefined ? raw : clipTaskOutput(raw, budget, result.artifactPath).text;
	return `${header}\n\n${body}`;
}

export function aggregateUsage(results: AgentResult[]): PiUsage | undefined {
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let costTotal = 0;
	let cacheWrite1h: number | undefined;
	let reasoning: number | undefined;
	let imageOutput: number | undefined;
	for (const item of results) {
		input += item.usage.input;
		output += item.usage.output;
		cacheRead += item.usage.cacheRead;
		cacheWrite += item.usage.cacheWrite;
		costTotal += item.usage.cost;
		if (item.usage.cacheWrite1h !== undefined) cacheWrite1h = (cacheWrite1h ?? 0) + item.usage.cacheWrite1h;
		if (item.usage.reasoning !== undefined) reasoning = (reasoning ?? 0) + item.usage.reasoning;
		if (item.usage.imageOutput !== undefined) imageOutput = (imageOutput ?? 0) + item.usage.imageOutput;
	}
	const totalTokens = input + output + cacheRead + cacheWrite;
	if (totalTokens === 0 && costTotal === 0) return undefined;
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
		...(reasoning !== undefined ? { reasoning } : {}),
		...(imageOutput !== undefined ? { imageOutput } : {}),
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: costTotal },
	};
}

/**
 * One `pi.appendUsage()` record per result that spent tokens, attributed to the child's own provider and
 * model. The child runs with `--no-session`, so these totals reach the parent session only through here.
 */
export interface SubagentUsage {
	result: AgentResult;
	record: {
		kind: "subagent";
		provider: string;
		model: string;
		usage: PiUsage;
		note: string;
	};
}

export function usageRecords(
	results: AgentResult[],
	fallback: { provider: string; model: string } | undefined,
): SubagentUsage[] {
	const records: SubagentUsage[] = [];
	for (const result of results) {
		const usage = aggregateUsage([result]);
		if (!usage) continue;
		const slash = result.model?.indexOf("/") ?? -1;
		const configuredProvider = slash > 0 ? result.model?.slice(0, slash) : undefined;
		const configuredModel = slash > 0 ? result.model?.slice(slash + 1) : undefined;
		const provider = result.provider ?? configuredProvider ?? fallback?.provider;
		const model = result.responseModel ?? configuredModel ?? fallback?.model;
		if (!provider || !model) continue;
		records.push({
			result,
			record: { kind: "subagent", provider, model, usage, note: result.agent },
		});
	}
	return records;
}

/**
 * Credit each attributed result through `append`, stopping at the first failure. A stale extension runtime
 * (for example during `/reload`) must not discard the batch: the caller keeps tool-result usage for every
 * result that was not credited.
 */
export function creditUsage(
	results: AgentResult[],
	append: (record: SubagentUsage["record"]) => void,
	fallback: { provider: string; model: string } | undefined,
): SubagentUsage[] {
	const credited: SubagentUsage[] = [];
	for (const item of usageRecords(results, fallback)) {
		try {
			append(item.record);
			credited.push(item);
		} catch {
			break;
		}
	}
	return credited;
}

/** Unknown agents count as writers. */
export function agentWrites(agent: string): boolean {
	return loadAgents().agents.find((entry) => entry.name === agent)?.writes ?? true;
}

/** True when any task in the batch can write files; unknown agents count as writers. */
export function hasWriter(requests: TaskRequest[]): boolean {
	const known = new Map(loadAgents().agents.map((agent) => [agent.name, agent]));
	return requests.some((request) => known.get(request.agent)?.writes ?? true);
}

/**
 * Determine safe concurrency for a batch: up to 4 read-only tasks run in
 * parallel, while any batch containing a writer (`worker`) serializes so
 * readers never observe half-written files.
 */
export function batchConcurrency(requests: TaskRequest[], cap = maxConcurrency()): number {
	return hasWriter(requests) ? 1 : Math.min(cap, requests.length);
}
