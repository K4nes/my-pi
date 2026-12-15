/**
 * Git worktree isolation, so two writing delegates can edit the same repository
 * at once. Each delegate sees its own detached tree; the parent only ever
 * receives a patch. Setup, capture, apply, and teardown take the `git` lock, so
 * the parent's index is never touched while another writer is preparing.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { writeArtifact } from "./artifacts.ts";
import type { WorktreeSummary } from "./runner.ts";
import { GIT_RESOURCE, type Release, type ResourceScheduler, WRITE_RESOURCE } from "./scheduler.ts";

export interface WorktreeInput {
	repoDir: string;
	batchId: string;
	taskId: string;
	/** Apply the captured patch to `repoDir` after the delegate finishes. Default false. */
	apply?: boolean;
	scheduler?: ResourceScheduler;
	signal?: AbortSignal;
	runsDir?: string;
}

export interface WorktreeOutcome extends WorktreeSummary {
	patch: string;
}

interface GitResult {
	code: number;
	stdout: string;
	stderr: string;
}

function git(cwd: string, args: string[]): GitResult {
	const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	return {
		code: result.status ?? 1,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? (result.error ? result.error.message : ""),
	};
}

function detail(result: GitResult): string {
	const lines = `${result.stderr}\n${result.stdout}`
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.slice(0, 3);
	return lines.join("; ") || `git exited with code ${result.code}`;
}

function touchedPaths(repoDir: string, patchPath: string): string[] {
	const stat = git(repoDir, ["apply", "--numstat", patchPath]);
	if (stat.code !== 0) return [];
	const paths = new Set<string>();
	for (const line of stat.stdout.split("\n")) {
		const parts = line.split("\t");
		const file = parts[2]?.trim();
		if (file) paths.add(file);
	}
	return [...paths];
}

/**
 * Land a patch in the parent tree without ever leaving conflict markers or an
 * unmerged index behind on failure.
 */
export function applyPatch(repoDir: string, patchPath: string): { ok: boolean; conflict?: string } {
	const plainCheck = git(repoDir, ["apply", "--check", "--whitespace=nowarn", patchPath]);
	if (plainCheck.code === 0) {
		const applied = git(repoDir, ["apply", "--whitespace=nowarn", patchPath]);
		if (applied.code === 0) return { ok: true };
		return { ok: false, conflict: detail(applied) };
	}

	const paths = touchedPaths(repoDir, patchPath);
	const indexPathResult = git(repoDir, ["rev-parse", "--git-path", "index"]);
	const indexPath =
		indexPathResult.code === 0 && indexPathResult.stdout.trim()
			? resolve(repoDir, indexPathResult.stdout.trim())
			: undefined;
	const savedIndex = indexPath && existsSync(indexPath) ? readFileSync(indexPath) : undefined;
	const savedFiles = new Map<string, Buffer | null>();
	for (const rel of paths) {
		const full = join(repoDir, rel);
		savedFiles.set(full, existsSync(full) ? readFileSync(full) : null);
	}

	const threeWay = git(repoDir, ["apply", "--3way", "--whitespace=nowarn", patchPath]);
	if (threeWay.code === 0) return { ok: true };

	if (indexPath && savedIndex) writeFileSync(indexPath, savedIndex);
	for (const [full, content] of savedFiles) {
		if (content === null) {
			rmSync(full, { force: true });
		} else {
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, content);
		}
	}
	return { ok: false, conflict: detail(threeWay) };
}

function capture(input: WorktreeInput, dir: string): WorktreeOutcome {
	// Intent-to-add, so files the delegate created show up in `diff HEAD`.
	git(dir, ["add", "-N", "--all"]);
	const stat = git(dir, ["diff", "HEAD", "--stat"]);
	const diff = git(dir, ["diff", "HEAD", "--binary", "--no-color", "--no-ext-diff"]);
	const patch = diff.code === 0 ? diff.stdout : "";
	const patchPath = patch.trim()
		? writeArtifact({
				batchId: input.batchId,
				taskId: input.taskId,
				text: patch,
				ext: "patch",
				...(input.runsDir ? { runsDir: input.runsDir } : {}),
			})
		: undefined;
	const summary: WorktreeSummary = {
		dir,
		diffstat: stat.code === 0 ? stat.stdout.trim() : "",
		...(patchPath ? { patchPath } : {}),
	};
	if (!input.apply || !patchPath) return { ...summary, patch };
	return { ...summary, patch, applied: applyPatch(input.repoDir, patchPath) };
}

export async function withWorktree<T>(
	input: WorktreeInput,
	run: (dir: string) => Promise<T>,
): Promise<{ delegate: T; tree: WorktreeOutcome }> {
	const root = mkdtempSync(join(tmpdir(), "my-pi-wt-"));
	const dir = join(root, "tree");

	const locked = async <R>(task: () => R | Promise<R>, signal?: AbortSignal): Promise<R> => {
		const release: Release | undefined = input.scheduler
			? await input.scheduler.acquire({
					resource: GIT_RESOURCE,
					mode: "exclusive",
					...(signal ? { signal } : {}),
				})
			: undefined;
		try {
			return await task();
		} finally {
			release?.();
		}
	};

	try {
		if (input.signal?.aborted) throw new Error("Aborted before the worktree was created.");
		await locked(() => {
			const added = git(input.repoDir, ["worktree", "add", "--detach", dir, "HEAD"]);
			if (added.code !== 0) throw new Error(`git worktree add failed: ${detail(added)}`);
		}, input.signal);

		const delegate = await run(dir);
		const tree = await locked(async () => {
			const writeRelease =
				input.apply && input.scheduler
					? await input.scheduler.acquire({
							resource: WRITE_RESOURCE,
							mode: "exclusive",
							...(input.signal ? { signal: input.signal } : {}),
						})
					: undefined;
			try {
				return capture(input, dir);
			} finally {
				writeRelease?.();
			}
		}, input.signal);
		return { delegate, tree };
	} finally {
		try {
			// Teardown ignores the delegate's signal: a cancelled run still owns its tree.
			await locked(() => {
				git(input.repoDir, ["worktree", "remove", "--force", dir]);
				git(input.repoDir, ["worktree", "prune"]);
			});
		} catch {
			// A worktree git already dropped is not an error.
		}
		rmSync(root, { recursive: true, force: true });
	}
}
