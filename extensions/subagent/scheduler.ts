/**
 * Named resource locks for concurrent delegates. A shared lock allows up to the
 * pool cap holders, an exclusive lock allows one. Waiters are served in FIFO
 * order, so a queued writer cannot be starved by later readers.
 */

import type { Isolation } from "./runner.ts";

export type LockMode = "shared" | "exclusive";

export const READ_RESOURCE = "read:only";
export const WRITE_RESOURCE = "fs:write";
export const GIT_RESOURCE = "git";

export interface LockRequest {
	resource: string;
	mode: LockMode;
	signal?: AbortSignal;
}

export type Release = () => void;

export class LockAbortedError extends Error {
	readonly resource: string;

	constructor(resource: string) {
		super(`Stopped while waiting for the "${resource}" lock.`);
		this.name = "LockAbortedError";
		this.resource = resource;
	}
}

interface Waiter {
	resource: string;
	mode: LockMode;
	grant: () => void;
	reject: (error: Error) => void;
	detach: () => void;
}

interface Lane {
	holders: number;
	queue: Waiter[];
}

/**
 * Which locks a delegate needs. Readers take none, so they fill the pool.
 * A same-tree writer must hold `fs:write` alone; a worktree writer is isolated by
 * git, so only its setup and teardown take the `git` lock (see `worktree.ts`).
 */
export function locksFor(spec: { isolation?: Isolation }, writes: boolean): LockRequest[] {
	if (!writes || spec.isolation === "worktree") return [];
	return [{ resource: WRITE_RESOURCE, mode: "exclusive" }];
}

export class ResourceScheduler {
	private readonly lanes = new Map<string, Lane>();
	private readonly limit: number;

	/** `limit` bounds shared holders, which is the delegate pool cap. */
	constructor(options: { limit?: number } = {}) {
		this.limit = Math.max(1, Math.trunc(options.limit ?? 1));
	}

	tryAcquire(request: LockRequest): Release | undefined {
		if (request.signal?.aborted) return undefined;
		const lane = this.laneFor(request.resource);
		if (!this.canGrant(lane, request.mode) || lane.queue.length > 0) return undefined;
		lane.holders += 1;
		return this.releaser(lane);
	}

	acquire(request: LockRequest): Promise<Release> {
		const lane = this.laneFor(request.resource);
		if (request.signal?.aborted) return Promise.reject(new LockAbortedError(request.resource));
		if (this.canGrant(lane, request.mode) && lane.queue.length === 0) {
			lane.holders += 1;
			return Promise.resolve(this.releaser(lane));
		}
		return new Promise<Release>((resolve, reject) => {
			const waiter: Waiter = {
				resource: request.resource,
				mode: request.mode,
				grant: () => resolve(this.releaser(lane)),
				reject,
				detach: () => request.signal?.removeEventListener("abort", onAbort),
			};
			const onAbort = () => {
				waiter.detach();
				const index = lane.queue.indexOf(waiter);
				if (index >= 0) lane.queue.splice(index, 1);
				reject(new LockAbortedError(request.resource));
				this.flush(lane);
			};
			lane.queue.push(waiter);
			request.signal?.addEventListener("abort", onAbort, { once: true });
			this.flush(lane);
		});
	}

	holders(resource: string): number {
		return this.lanes.get(resource)?.holders ?? 0;
	}

	pending(resource: string): number {
		return this.lanes.get(resource)?.queue.length ?? 0;
	}

	private laneFor(resource: string): Lane {
		const existing = this.lanes.get(resource);
		if (existing) return existing;
		const lane: Lane = { holders: 0, queue: [] };
		this.lanes.set(resource, lane);
		return lane;
	}

	private capacity(mode: LockMode): number {
		return mode === "shared" ? this.limit : 1;
	}

	private canGrant(lane: Lane, mode: LockMode): boolean {
		if (mode === "exclusive") return lane.holders === 0;
		return lane.holders < this.capacity(mode);
	}

	private releaser(lane: Lane): Release {
		let released = false;
		return () => {
			if (released) return;
			released = true;
			lane.holders = Math.max(0, lane.holders - 1);
			this.flush(lane);
		};
	}

	/** Grants from the front of the queue only, which keeps the order writers need. */
	private flush(lane: Lane): void {
		while (lane.queue.length > 0) {
			const next = lane.queue[0]!;
			if (!this.canGrant(lane, next.mode)) return;
			lane.queue.shift();
			lane.holders += 1;
			next.detach();
			next.grant();
		}
	}
}
