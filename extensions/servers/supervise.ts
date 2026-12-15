import { execFileSync, spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, readdirSync, readlinkSync, readSync, statSync } from "node:fs";
import { connect } from "node:net";
import { isAbsolute } from "node:path";
import { type DiscoveredListener, parseProcStat, run } from "./listeners.ts";

export interface Identity {
	pid: number | null;
	starttime?: number;
	socketInode?: number;
}

export type StopOutcome = { ok: true } | { ok: false; reason: string };

export interface ProcProbe {
	exists(pid: number): boolean;
	starttime(pid: number): number | null;
	socketInodes(pid: number): number[] | null;
}

export const RECYCLED_REASON = "PID identity changed (process recycled)";

export interface HealthResult {
	status: "http" | "tcp" | "unreachable";
	httpCode?: number;
	latencyMs: number;
}

export interface RestartPlan {
	file: string;
	args: string[];
	cwd: string;
}

function delay(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// EPERM means the process exists, owned by another user.
		return code === "EPERM";
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function protectedPidReason(pid: number | null): string | null {
	if (pid === null) return "Ownerless listener, nothing to stop.";
	if (!Number.isSafeInteger(pid) || pid <= 1) return `Refusing to stop protected PID ${pid}.`;
	if (pid === process.pid) return "Refusing to stop this Pi process.";
	if (pid === process.ppid) return "Refusing to stop the parent shell process.";
	return null;
}

export function liveProcProbe(): ProcProbe {
	return {
		exists: isAlive,
		starttime(pid) {
			let stat = "";
			try {
				stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			} catch {
				return null;
			}
			return parseProcStat(stat)?.starttime ?? null;
		},
		socketInodes(pid) {
			let fds: string[] = [];
			try {
				fds = readdirSync(`/proc/${pid}/fd`);
			} catch {
				return null;
			}
			const inodes: number[] = [];
			for (const fd of fds) {
				try {
					const match = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`));
					if (match) inodes.push(Number(match[1]));
				} catch {
					// fd closed between readdir and readlink.
				}
			}
			return inodes;
		},
	};
}

export function verifyIdentity(target: Identity, probe: ProcProbe = liveProcProbe()): StopOutcome {
	if (target.pid === null) return { ok: false, reason: "Ownerless listener, nothing to stop." };
	if (!probe.exists(target.pid)) return { ok: false, reason: `PID ${target.pid} is no longer running.` };
	if (target.starttime !== undefined) {
		const current = probe.starttime(target.pid);
		if (current !== null && current !== target.starttime) return { ok: false, reason: RECYCLED_REASON };
	}
	if (target.socketInode !== undefined) {
		const inodes = probe.socketInodes(target.pid);
		if (inodes !== null && !inodes.includes(target.socketInode)) return { ok: false, reason: RECYCLED_REASON };
	}
	return { ok: true };
}

function childrenOf(pid: number): number[] {
	const children = new Set<number>();
	try {
		const tasks = readdirSync(`/proc/${pid}/task`);
		for (const tid of tasks) {
			try {
				const text = readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8");
				for (const value of text.trim().split(/\s+/)) {
					const child = Number(value);
					if (Number.isSafeInteger(child) && child > 0) children.add(child);
				}
			} catch {
				// Task exited.
			}
		}
		return [...children];
	} catch {
		// Fall back to pgrep on macOS/BSD.
	}
	const pgrep = run("pgrep", ["-P", String(pid)]);
	if (!pgrep) return [];
	for (const line of pgrep.trim().split(/\s+/)) {
		const child = Number(line);
		if (Number.isSafeInteger(child) && child > 0) children.add(child);
	}
	return [...children];
}

export function descendants(pid: number): number[] {
	const result: number[] = [];
	const visited = new Set<number>([pid]);
	const walk = (parent: number) => {
		for (const child of childrenOf(parent)) {
			if (visited.has(child)) continue;
			visited.add(child);
			result.push(child);
			walk(child);
		}
	};
	walk(pid);
	return result;
}

export interface StopOptions {
	probe?: ProcProbe;
	signal?: (pid: number, signal: NodeJS.Signals) => void;
	descendants?: (pid: number) => number[];
	wait?: (ms: number) => Promise<void>;
	platform?: NodeJS.Platform;
	taskkill?: (pid: number) => void;
}

export async function stopPid(target: Identity | number, options: StopOptions = {}): Promise<StopOutcome> {
	const identity: Identity = typeof target === "number" ? { pid: target } : target;
	const protectedReason = protectedPidReason(identity.pid);
	if (protectedReason) return { ok: false, reason: protectedReason };
	const pid = identity.pid as number;
	const verdict = verifyIdentity(identity, options.probe ?? liveProcProbe());
	if (!verdict.ok) return verdict;

	const platform = options.platform ?? process.platform;
	if (platform === "win32") {
		try {
			const taskkill =
				options.taskkill ??
				((value: number) => execFileSync("taskkill", ["/F", "/T", "/PID", String(value)], { stdio: "ignore" }));
			taskkill(pid);
			return { ok: true };
		} catch (error) {
			return { ok: false, reason: errorMessage(error) };
		}
	}

	const wait = options.wait ?? delay;
	const signal = options.signal ?? ((value: number, sig: NodeJS.Signals) => process.kill(value, sig));
	const tree = (options.descendants ?? descendants)(pid);
	let lastError: NodeJS.ErrnoException | undefined;
	const send = (target: number, sig: NodeJS.Signals) => {
		try {
			signal(target, sig);
		} catch (error) {
			const err = error as NodeJS.ErrnoException;
			if (err.code !== "ESRCH") lastError = err;
		}
	};

	for (const child of [...tree].reverse()) send(child, "SIGTERM");
	send(pid, "SIGTERM");
	await wait(500);
	for (const target of [...tree, pid]) {
		if (!isAlive(target)) continue;
		send(target, "SIGKILL");
	}
	await wait(100);
	if (isAlive(pid)) {
		const reason = lastError?.code === "EPERM" ? "permission denied (owned by another user)" : (lastError?.message ?? "process still alive");
		return { ok: false, reason };
	}
	return { ok: true };
}

export async function probeServerHealth(host: string, port: number, timeoutMs = 800): Promise<HealthResult> {
	if (!Number.isSafeInteger(port) || port <= 0 || port > 65_535) return { status: "unreachable", latencyMs: 0 };
	const started = process.hrtime.bigint();
	const elapsed = () => Number((process.hrtime.bigint() - started) / 1_000_000n);
	const socket = connect({ host, port });
	let connected = false;
	return await new Promise<HealthResult>((resolve) => {
		let settled = false;
		const finish = (result: HealthResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(result);
		};
		const timer = setTimeout(() => {
			finish(connected ? { status: "tcp", latencyMs: elapsed() } : { status: "unreachable", latencyMs: elapsed() });
		}, timeoutMs);
		socket.setNoDelay(true);
		socket.on("connect", () => {
			connected = true;
			socket.write(`HEAD / HTTP/1.1\r\nHost: ${host}:${port}\r\nConnection: close\r\n\r\n`);
		});
		let response = "";
		socket.on("data", (chunk) => {
			response += chunk.toString("latin1");
			const status = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(response);
			if (status) finish({ status: "http", httpCode: Number(status[1]), latencyMs: elapsed() });
		});
		socket.on("error", () => {
			finish(connected ? { status: "tcp", latencyMs: elapsed() } : { status: "unreachable", latencyMs: elapsed() });
		});
		socket.on("close", () => {
			finish(connected ? { status: "tcp", latencyMs: elapsed() } : { status: "unreachable", latencyMs: elapsed() });
		});
	});
}

export function formatHealth(result: HealthResult): string {
	if (result.status === "http") return `HTTP ${result.httpCode ?? "?"} · ${result.latencyMs} ms`;
	if (result.status === "tcp") return `TCP · ${result.latencyMs} ms`;
	return "unreachable";
}

export function readLogTail(path: string, lines = 20): string[] {
	try {
		const stats = statSync(path);
		if (!stats.isFile()) return [];
		const start = Math.max(0, stats.size - 64 * 1024);
		const length = stats.size - start;
		if (length <= 0) return [];
		const buffer = Buffer.alloc(length);
		const fd = openSync(path, "r");
		try {
			readSync(fd, buffer, 0, length, start);
		} finally {
			closeSync(fd);
		}
		return buffer
			.toString("utf8")
			.split("\n")
			.map((line) => line.trimEnd())
			.filter((line) => line.length > 0)
			.slice(-lines);
	} catch {
		return [];
	}
}

export interface DescribeOptions {
	probe?: (host: string, port: number) => Promise<HealthResult>;
	stdoutTarget?: (pid: number) => string | null;
	tailLines?: number;
}

function defaultStdoutTarget(pid: number): string | null {
	try {
		return readlinkSync(`/proc/${pid}/fd/1`);
	} catch {
		return null;
	}
}

export async function describeServer(server: DiscoveredListener, options: DescribeOptions = {}): Promise<string[]> {
	const probe = options.probe ?? ((host: string, port: number) => probeServerHealth(host, port));
	const health = await probe("127.0.0.1", server.port);
	const lines = [`Port :${server.port} · ${formatHealth(health)}`];
	if (server.pid === null) {
		lines.push("PID unknown · root or kernel owned, read-only", "Re-run with elevated rights to inspect the owner.");
		return lines;
	}
	lines.push(`PID ${server.pid} · ${server.name}`);
	lines.push(`Command ${server.command || "?"}`);
	lines.push(`CWD ${server.cwd || "?"}`);
	const target = (options.stdoutTarget ?? defaultStdoutTarget)(server.pid);
	if (!target) {
		lines.push("Stdout not readable (owned by another user).");
		return lines;
	}
	if (/^(?:pipe|socket|anon_inode):/.test(target) || target.startsWith("/dev/")) {
		lines.push(`Stdout ${target} · not a file, cannot tail`);
		return lines;
	}
	lines.push(`Stdout ${target}`);
	const tail = readLogTail(target, options.tailLines ?? 10);
	if (tail.length === 0) {
		lines.push("No readable log tail. Follow it with: tail -f <file>");
		return lines;
	}
	for (const line of tail) lines.push(`│ ${line}`);
	return lines;
}

export function restartCommand(server: { command: string; cwd: string }): RestartPlan | null {
	const command = server.command.trim();
	if (!command || /[;&|<>$`\n]/.test(command)) return null;
	if (!server.cwd || !isAbsolute(server.cwd)) return null;
	const [file, ...args] = command.split(/\s+/);
	if (!file) return null;
	return { file, args, cwd: server.cwd };
}

export function startDetached(plan: RestartPlan): number | null {
	try {
		const child = spawn(plan.file, plan.args, { cwd: plan.cwd, detached: true, stdio: "ignore" });
		child.unref();
		return child.pid ?? null;
	} catch {
		return null;
	}
}
