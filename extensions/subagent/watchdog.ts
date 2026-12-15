export const DEFAULT_SUBAGENT_IDLE_MS = 180_000;
export const SUBAGENT_IDLE_ENV = "PI_SUBAGENT_IDLE_MS";
const MAX_SUBAGENT_IDLE_MS = 2_147_483_647;

export interface IdleWatchdog {
	touch(): void;
	stop(): void;
}

export function resolveSubagentIdleMs(
	env: Record<string, string | undefined> = process.env,
): number | undefined {
	const raw = env[SUBAGENT_IDLE_ENV]?.trim();
	if (!raw) return DEFAULT_SUBAGENT_IDLE_MS;
	const lower = raw.toLowerCase();
	if (lower === "0" || lower === "off" || lower === "false" || lower === "none") return undefined;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed)) return DEFAULT_SUBAGENT_IDLE_MS;
	if (parsed <= 0) return undefined;
	return Math.min(Math.floor(parsed), MAX_SUBAGENT_IDLE_MS);
}

/**
 * Fires `onStall` once if `touch()` is not called within `idleMs`.
 * Timer is unref'd so it never keeps Node alive past a normal exit.
 */
export function createIdleWatchdog(idleMs: number | undefined, onStall: () => void): IdleWatchdog {
	if (idleMs === undefined || !Number.isFinite(idleMs) || idleMs <= 0) {
		return { touch() {}, stop() {} };
	}
	let stopped = false;
	let timer: NodeJS.Timeout | undefined;
	const arm = () => {
		if (stopped) return;
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => {
			if (stopped) return;
			stopped = true;
			timer = undefined;
			onStall();
		}, idleMs);
		timer.unref?.();
	};
	arm();
	return {
		touch() {
			arm();
		},
		stop() {
			stopped = true;
			if (timer) {
				clearTimeout(timer);
				timer = undefined;
			}
		},
	};
}

export function formatIdleStallError(idleMs: number, lastTool?: string): string {
	const duration = idleMs >= 1_000 ? `${Math.round(idleMs / 1_000)}s` : `${Math.round(idleMs)}ms`;
	return lastTool
		? `Subagent stalled: no activity for ${duration} while running ${lastTool}.`
		: `Subagent stalled: no activity for ${duration}.`;
}
