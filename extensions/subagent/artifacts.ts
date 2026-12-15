/**
 * Full delegate output on disk plus a fair per-task share inline. Concatenating
 * every output and slicing the sum drops the last tasks entirely, so each task
 * gets its own budget and a pointer to the file that holds the rest.
 */

import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import { runsDir } from "./registry-batches.ts";

/** Inline characters a whole batch may add to its tool result. */
export const INLINE_BUDGET = 60_000;

/** Smallest share a task keeps, so a wide batch still shows every task. */
export const INLINE_FLOOR = 1_000;

const MAX_ID = 80;

export function safeTaskId(id: string): string {
	const cleaned = id.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+/, "").slice(0, MAX_ID);
	return cleaned || "task";
}

export function artifactDir(batchId: string, base = runsDir()): string {
	return join(base, safeTaskId(batchId));
}

export function writeArtifact(input: {
	batchId: string;
	taskId: string;
	text: string;
	ext?: string;
	runsDir?: string;
}): string | undefined {
	const dir = artifactDir(input.batchId, input.runsDir);
	const path = join(dir, `${safeTaskId(input.taskId)}.${input.ext ?? "md"}`);
	const tmp = `${path}.${process.pid}.tmp`;
	try {
		mkdirSync(dir, { recursive: true });
		writeFileSync(tmp, input.text, "utf8");
		renameSync(tmp, path);
		return path;
	} catch {
		// A read-only agent dir must not fail a delegate that already ran.
		try {
			rmSync(tmp, { force: true });
		} catch {
			// Nothing to clean up.
		}
		return undefined;
	}
}

/** What a full-output artifact holds for one settled result. */
export function artifactBody(result: { output: string; error?: string; status?: string }): string {
	if (result.status === "completed" || !result.error) return result.output || "(no output)";
	return `${result.error}${result.output ? `\n\n${result.output}` : ""}`;
}

export function inlineBudget(count: number, total = INLINE_BUDGET, floor = INLINE_FLOOR): number {
	if (count <= 0) return total;
	return Math.max(floor, Math.floor(total / count));
}

export interface ClippedOutput {
	text: string;
	truncated: boolean;
}

export function clipTaskOutput(output: string, budget: number, artifactPath?: string): ClippedOutput {
	if (output.length <= budget) return { text: output, truncated: false };
	const marker = artifactPath ? `[truncated — full output: ${artifactPath}]` : "[truncated — full output was not saved]";
	const head = output.slice(0, budget);
	return { text: `${head.trimEnd()}\n\n${marker}`, truncated: true };
}

function between(text: string, open: string, close: string): string | undefined {
	const start = text.indexOf(open);
	const end = text.lastIndexOf(close);
	return start >= 0 && end > start ? text.slice(start, end + 1) : undefined;
}

/** JSON from a bare body, a fenced block, or the first balanced object or array. */
export function extractJson(output: string): unknown {
	const trimmed = output.trim();
	const fenced = /```(?:json)?\s*\n?([\s\S]*?)```/i.exec(trimmed)?.[1]?.trim();
	const candidates = [trimmed, fenced, between(trimmed, "{", "}"), between(trimmed, "[", "]")];
	for (const candidate of candidates) {
		if (!candidate) continue;
		try {
			return JSON.parse(candidate);
		} catch {
			// Try the next shape.
		}
	}
	return undefined;
}

export interface SchemaCheck {
	ok: boolean;
	error?: string;
	value?: unknown;
}

/** Validate the delegate's JSON against the task's `outputSchema`. */
export function checkOutputSchema(output: string, schema: unknown): SchemaCheck {
	const value = extractJson(output);
	if (value === undefined) return { ok: false, error: "no JSON value found in the delegate output" };
	try {
		const typed = schema as TSchema;
		if (Value.Check(typed, value)) return { ok: true, value };
		const first = [...Value.Errors(typed, value)][0];
		return {
			ok: false,
			error: first ? `${first.instancePath || "/"} ${first.message}` : "output does not match the schema",
			value,
		};
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return { ok: false, error: `invalid outputSchema: ${detail}`, value };
	}
}
