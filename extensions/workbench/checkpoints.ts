import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { Checkpoint, CheckpointJournal, CheckpointKind } from "../shared/session-state.ts";

const execFileAsync = promisify(execFile);

export const CHECKPOINT_REF_PREFIX = "refs/pi-dev/checkpoints/";
/** Commit identity keeps `commit-tree` working on machines with no git user configured. */
const COMMIT_IDENTITY = ["-c", "user.name=pi-dev", "-c", "user.email=pi-dev@localhost"];
const JOURNAL_LIMIT = 10;

export interface GitOutput {
	code: number;
	stdout: string;
	stderr: string;
}

export interface GitOptions {
	cwd: string;
	env?: Record<string, string>;
	timeout?: number;
}

export async function runGit(args: string[], options: GitOptions): Promise<GitOutput> {
	try {
		const result = await execFileAsync("git", args, {
			cwd: options.cwd,
			env: options.env ? { ...process.env, ...options.env } : process.env,
			timeout: options.timeout ?? 30_000,
			maxBuffer: 32 * 1024 * 1024,
		});
		return { code: 0, stdout: result.stdout, stderr: result.stderr };
	} catch (error) {
		const failure = error as { code?: unknown; stdout?: unknown; stderr?: unknown; message?: unknown };
		return {
			code: typeof failure.code === "number" ? failure.code : 1,
			stdout: typeof failure.stdout === "string" ? failure.stdout : "",
			stderr: typeof failure.stderr === "string" ? failure.stderr : typeof failure.message === "string" ? failure.message : "",
		};
	}
}

export function checkpointId(
	now: number = Date.now(),
	suffix: () => string = () => randomBytes(3).toString("hex"),
): string {
	return `cp-${Math.max(0, Math.trunc(now)).toString(36)}-${suffix()}`;
}

export function checkpointRef(id: string): string {
	return `${CHECKPOINT_REF_PREFIX}${id}`;
}

const ManifestSchema = Type.Object({
	id: Type.String(),
	label: Type.String(),
	createdAt: Type.Number(),
	base: Type.String(),
	branch: Type.String(),
	indexTree: Type.String(),
	workTree: Type.String(),
	kind: Type.Optional(Type.Union([Type.Literal("snapshot"), Type.Literal("journal")])),
	sessionEntryId: Type.Optional(Type.String()),
});

export type CheckpointManifest = Omit<Checkpoint, "sha" | "ref">;

export function serializeManifest(checkpoint: CheckpointManifest): string {
	return JSON.stringify({
		id: checkpoint.id,
		label: checkpoint.label,
		createdAt: checkpoint.createdAt,
		base: checkpoint.base ?? "",
		branch: checkpoint.branch ?? "",
		indexTree: checkpoint.indexTree ?? "",
		workTree: checkpoint.workTree ?? "",
		...(checkpoint.kind ? { kind: checkpoint.kind } : {}),
		...(checkpoint.sessionEntryId ? { sessionEntryId: checkpoint.sessionEntryId } : {}),
	});
}

export function parseManifest(text: string): CheckpointManifest | undefined {
	const trimmed = text.trim();
	if (!trimmed.startsWith("{")) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return undefined;
	}
	if (!Value.Check(ManifestSchema, parsed)) return undefined;
	const data = parsed as Required<Pick<CheckpointManifest, "id" | "label" | "createdAt">> &
		Pick<CheckpointManifest, "base" | "branch" | "indexTree" | "workTree" | "kind" | "sessionEntryId">;
	if (!data.workTree || !data.indexTree) return undefined;
	return {
		id: data.id,
		label: data.label,
		createdAt: data.createdAt,
		base: data.base,
		branch: data.branch,
		indexTree: data.indexTree,
		workTree: data.workTree,
		...(data.kind ? { kind: data.kind } : {}),
		...(data.sessionEntryId ? { sessionEntryId: data.sessionEntryId } : {}),
	};
}

export type CaptureOutcome = { ok: true; checkpoint: Checkpoint; changed: boolean } | { ok: false; reason: string };

export interface CaptureOptions {
	cwd: string;
	label: string;
	kind?: CheckpointKind;
	sessionEntryId?: string;
	now?: number;
}

async function writeTree(indexFile: string, cwd: string): Promise<string | undefined> {
	const result = await runGit(["write-tree"], { cwd, env: { GIT_INDEX_FILE: indexFile } });
	return result.code === 0 ? result.stdout.trim() : undefined;
}

/**
 * Both trees are written through a scratch index, so the real index and the working tree are
 * never touched.
 */
export async function captureCheckpoint(options: CaptureOptions): Promise<CaptureOutcome> {
	const { cwd } = options;
	const inside = await runGit(["rev-parse", "--is-inside-work-tree"], { cwd });
	if (inside.code !== 0 || inside.stdout.trim() !== "true") {
		return { ok: false, reason: "Not inside a git work tree." };
	}
	const toplevel = await runGit(["rev-parse", "--show-toplevel"], { cwd });
	const root = toplevel.code === 0 ? toplevel.stdout.trim() : cwd;
	const gitDir = await runGit(["rev-parse", "--absolute-git-dir"], { cwd: root });
	if (gitDir.code !== 0) {
		return { ok: false, reason: gitDir.stderr.trim() || "git rev-parse failed." };
	}

	const headResult = await runGit(["rev-parse", "--verify", "HEAD"], { cwd: root });
	const base = headResult.code === 0 ? headResult.stdout.trim() : "";
	const branchResult = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: root });
	const branch = branchResult.code === 0 ? branchResult.stdout.trim() : "";

	const createdAt = options.now ?? Date.now();
	const id = checkpointId(createdAt);
	const scratch = mkdtempSync(join(tmpdir(), "pi-dev-checkpoint-"));
	try {
		const liveIndex = join(gitDir.stdout.trim(), "index");
		const stagedIndex = join(scratch, "staged");
		const workIndex = join(scratch, "work");
		if (existsSync(liveIndex)) {
			copyFileSync(liveIndex, stagedIndex);
			copyFileSync(liveIndex, workIndex);
		}

		const indexTree = await writeTree(stagedIndex, root);
		if (!indexTree) return { ok: false, reason: "Could not read the staged index." };

		const added = await runGit(["add", "-A", "--", "."], { cwd: root, env: { GIT_INDEX_FILE: workIndex } });
		if (added.code !== 0) {
			return { ok: false, reason: added.stderr.trim() || "Could not stage the working tree." };
		}
		const workTree = await writeTree(workIndex, root);
		if (!workTree) return { ok: false, reason: "Could not write the working tree." };

		const manifest: CheckpointManifest = {
			id,
			label: options.label,
			createdAt,
			base,
			branch,
			indexTree,
			workTree,
			...(options.kind ? { kind: options.kind } : {}),
			...(options.sessionEntryId ? { sessionEntryId: options.sessionEntryId } : {}),
		};
		const commit = await runGit(
			[...COMMIT_IDENTITY, "commit-tree", workTree, ...(base ? ["-p", base] : []), "-m", serializeManifest(manifest)],
			{ cwd: root },
		);
		if (commit.code !== 0) {
			return { ok: false, reason: commit.stderr.trim() || "Could not write the checkpoint commit." };
		}
		const sha = commit.stdout.trim();
		const ref = checkpointRef(id);
		const updated = await runGit(["update-ref", ref, sha], { cwd: root });
		if (updated.code !== 0) {
			return { ok: false, reason: updated.stderr.trim() || "Could not persist the checkpoint ref." };
		}

		let headTree = "";
		if (base) {
			const tree = await runGit(["rev-parse", `${base}^{tree}`], { cwd: root });
			if (tree.code === 0) headTree = tree.stdout.trim();
		}
		const changed = workTree !== indexTree || indexTree !== headTree;
		return { ok: true, checkpoint: { ...manifest, sha, ref }, changed };
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

export async function listCheckpointRefs(cwd: string): Promise<Checkpoint[]> {
	const result = await runGit(["for-each-ref", "--format=%(refname)%09%(objectname)%09%(contents)", CHECKPOINT_REF_PREFIX], { cwd });
	if (result.code !== 0) return [];
	const found: Checkpoint[] = [];
	for (const line of result.stdout.split("\n")) {
		if (!line.trim()) continue;
		const [ref, sha, ...rest] = line.split("\t");
		if (!ref || !sha) continue;
		const manifest = parseManifest(rest.join("\t"));
		if (!manifest) continue;
		found.push({ ...manifest, sha, ref });
	}
	found.sort((a, b) => a.createdAt - b.createdAt);
	return found;
}

export async function deleteCheckpoint(cwd: string, checkpoint: Checkpoint): Promise<boolean> {
	const result = await runGit(["update-ref", "-d", checkpoint.ref], { cwd });
	return result.code === 0;
}

export type RestoreOutcome = { ok: true } | { ok: false; reason: string };

async function trackedFiles(cwd: string): Promise<string[] | undefined> {
	const result = await runGit(["ls-files", "-z"], { cwd });
	if (result.code !== 0) return undefined;
	return result.stdout.split("\0").filter(Boolean);
}

/**
 * The working tree comes back first and the index second, so the staged/unstaged split survives.
 * Untracked files created after the snapshot stay; tracked files it does not contain are removed.
 */
export async function restoreCheckpoint(cwd: string, checkpoint: Checkpoint): Promise<RestoreOutcome> {
	if (!checkpoint.workTree || !checkpoint.indexTree) {
		return { ok: false, reason: "legacy checkpoint without snapshot trees" };
	}
	const toplevel = await runGit(["rev-parse", "--show-toplevel"], { cwd });
	if (toplevel.code !== 0) return { ok: false, reason: toplevel.stderr.trim() || "Not inside a git work tree." };
	const root = toplevel.stdout.trim();
	const before = await trackedFiles(root);
	if (!before) return { ok: false, reason: "Could not read the current index." };

	const readTree = await runGit(["read-tree", checkpoint.workTree], { cwd: root });
	if (readTree.code !== 0) return { ok: false, reason: readTree.stderr.trim() || "Could not read the snapshot tree." };

	const checkout = await runGit(["checkout-index", "-a", "-f"], { cwd: root });
	if (checkout.code !== 0) return { ok: false, reason: checkout.stderr.trim() || "Could not write the snapshot files." };

	const after = new Set((await trackedFiles(root)) ?? []);
	const stuck: string[] = [];
	for (const file of before) {
		if (after.has(file)) continue;
		try {
			unlinkSync(join(root, file));
		} catch {
			stuck.push(file);
		}
	}
	if (stuck.length > 0) {
		return { ok: false, reason: `Could not remove ${stuck.slice(0, 3).join(", ")}` };
	}

	const staged = await runGit(["read-tree", checkpoint.indexTree], { cwd: root });
	if (staged.code !== 0) return { ok: false, reason: staged.stderr.trim() || "Could not restore the staged index." };
	return { ok: true };
}

export interface HeadState {
	head: string;
	branch: string;
}

export async function readHead(cwd: string): Promise<HeadState> {
	const head = await runGit(["rev-parse", "--verify", "HEAD"], { cwd });
	const branch = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd });
	return {
		head: head.code === 0 ? head.stdout.trim() : "",
		branch: branch.code === 0 ? branch.stdout.trim() : "",
	};
}

export function describeDrift(checkpoint: Checkpoint, observed: HeadState): string | undefined {
	const base = checkpoint.base ?? "";
	if (base && observed.head !== base) {
		return `checkpoint was taken at ${base.slice(0, 8)} but HEAD is ${observed.head ? observed.head.slice(0, 8) : "unborn"}`;
	}
	const branch = checkpoint.branch ?? "";
	if (branch && observed.branch !== branch) {
		return `checkpoint was taken on ${branch} but HEAD is on ${observed.branch || "no branch"}`;
	}
	return undefined;
}

export interface RewindOptions {
	query: string;
	force: boolean;
	withSession: boolean;
}

export function parseRewindArgs(args: string): RewindOptions {
	let query = "";
	let force = false;
	let withSession = false;
	for (const token of args.trim().split(/\s+/).filter(Boolean)) {
		if (token === "--force" || token === "-f") force = true;
		else if (token === "--with-session") withSession = true;
		else if (token === "--to") continue;
		else if (token.startsWith("--to=")) query ||= token.slice("--to=".length);
		else if (!query) query = token;
	}
	return { query, force, withSession };
}

/** Positional indices are not accepted; a user who types `/rewind 1` gets whatever that prefix matches. */
export function findCheckpoint(query: string, checkpoints: readonly Checkpoint[]): Checkpoint | undefined {
	const value = query.trim();
	if (!value || value === "latest") return checkpoints.at(-1);
	const matches = checkpoints.filter(
		(checkpoint) =>
			checkpoint.id === value ||
			checkpoint.ref === value ||
			checkpoint.sha === value ||
			checkpoint.id.startsWith(value) ||
			checkpoint.sha.startsWith(value) ||
			(checkpoint.sessionEntryId ?? "").startsWith(value),
	);
	return matches.at(-1);
}

export function checkpointCompletions(
	prefix: string,
	checkpoints: readonly Checkpoint[],
): Array<{ value: string; label: string; description?: string }> {
	return checkpoints
		.filter((checkpoint) => checkpoint.id.startsWith(prefix))
		.map((checkpoint) => ({
			value: checkpoint.id,
			label: checkpoint.id,
			description: checkpoint.label,
		}));
}

export function recordRewind(journal: CheckpointJournal, previous: Checkpoint): CheckpointJournal {
	return { undo: [...journal.undo, previous].slice(-JOURNAL_LIMIT), redo: [] };
}

export interface JournalStep {
	journal: CheckpointJournal;
	target: Checkpoint;
}

export function stepBack(journal: CheckpointJournal, current: Checkpoint): JournalStep | undefined {
	const target = journal.undo.at(-1);
	if (!target) return undefined;
	return {
		journal: {
			undo: journal.undo.slice(0, -1),
			redo: [...journal.redo, current].slice(-JOURNAL_LIMIT),
		},
		target,
	};
}

export function stepForward(journal: CheckpointJournal, current: Checkpoint): JournalStep | undefined {
	const target = journal.redo.at(-1);
	if (!target) return undefined;
	return {
		journal: {
			undo: [...journal.undo, current].slice(-JOURNAL_LIMIT),
			redo: journal.redo.slice(0, -1),
		},
		target,
	};
}
