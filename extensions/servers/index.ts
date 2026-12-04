import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import { isToolCallEventType, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MenuPanel, type MenuAction, type MenuItem } from "../shared/menu.ts";

export interface Listener {
	pid: number;
	port: number;
	name: string;
}

interface Server extends Listener {
	cwd: string;
	command: string;
	project: boolean;
}

const DEV_SERVER_COMMAND =
	/\b(?:npm|pnpm|yarn|bun)\b[^\n;&|]*\b(?:dev|start|serve)\b|\b(?:vite|next\s+dev|nuxt\s+dev|svelte-kit\s+dev|astro\s+dev|webpack\s+serve|http-server|uvicorn|flask\s+run|rails\s+server|php\s+-S|python(?:3)?\s+-m\s+http\.server|deno\s+task\s+dev|nx\s+serve|turbo\s+dev)\b/i;

function run(command: string, args: string[]): string | null {
	try {
		return execFileSync(command, args, {
			encoding: "utf8",
			timeout: 2_000,
			stdio: ["ignore", "pipe", "ignore"],
		});
	} catch {
		return null;
	}
}

export function parseSs(text: string): Listener[] | null {
	const listeners: Listener[] = [];
	let sawUsersColumn = false;
	for (const line of text.split("\n")) {
		const headerMatch = /^\S+\s+\d+\s+\d+\s+(\S+):(\d+)\s+\S+\s+(.*)$/.exec(line);
		if (!headerMatch) continue;
		const port = Number(headerMatch[2]);
		if (!Number.isSafeInteger(port) || port <= 0) continue;
		const rest = headerMatch[3] ?? "";
		if (!rest.includes("users:(")) continue;
		sawUsersColumn = true;
		for (const proc of rest.matchAll(/\("([^"]+)",pid=(\d+)/g)) {
			const pid = Number(proc[2]);
			if (!Number.isSafeInteger(pid) || pid <= 0) continue;
			listeners.push({ pid, port, name: proc[1] });
		}
	}
	if (listeners.length === 0 && sawUsersColumn) return null;
	return listeners;
}

export function parseLsof(text: string): Listener[] {
	const listeners: Listener[] = [];
	for (const line of text.split("\n").slice(1)) {
		const columns = line.trim().split(/\s+/);
		if (columns.length < 9) continue;
		const pid = Number(columns[1]);
		const address = columns[8] ?? "";
		const port = Number(address.slice(address.lastIndexOf(":") + 1));
		if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(port) || port <= 0) continue;
		listeners.push({ pid, port, name: columns[0] });
	}
	return listeners;
}

export function parseNetstat(text: string): Listener[] {
	const listeners: Listener[] = [];
	for (const line of text.split("\n")) {
		const columns = line.trim().split(/\s+/);
		if (columns.length < 5 || !/^tcp/i.test(columns[0] ?? "")) continue;
		if (!/LISTEN(?:ING)?/i.test(line)) continue;
		const local = columns[3] ?? "";
		const port = Number(local.slice(local.lastIndexOf(":") + 1));
		const owner = columns.find((column) => /^\d+\//.test(column));
		const pid = owner ? Number(owner.split("/")[0]) : Number(columns.at(-1));
		const name = owner ? owner.split("/")[1] ?? "?" : "?";
		if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(port) || port <= 0) continue;
		listeners.push({ pid, port, name });
	}
	return listeners;
}

function listeners(): { values: Listener[]; error?: string } {
	const ss = run("ss", ["-ltnp"]);
	if (ss !== null) {
		const parsed = parseSs(ss);
		if (parsed !== null) return { values: parsed };
	}
	const lsof = run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"]);
	if (lsof !== null) return { values: parseLsof(lsof) };
	const netstat = run("netstat", ["-ltnp"]);
	if (netstat !== null) return { values: parseNetstat(netstat) };
	return { values: [], error: "Cannot list listening ports. Install iproute2 (ss) or lsof." };
}

function processInfo(pid: number): { name: string; command: string; cwd: string } {
	let name = "";
	let command = "";
	let cwd = "";
	try {
		name = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
	} catch {
		// Not Linux or the process exited.
	}
	try {
		command = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ");
	} catch {
		// Not Linux or the process exited.
	}
	try {
		cwd = readlinkSync(`/proc/${pid}/cwd`);
	} catch {
		// Not Linux, permission denied, or the process exited.
	}
	if (!name || !command) {
		const ps = run("ps", ["-p", String(pid), "-o", "comm=", "-o", "args="]);
		if (ps) {
			const line = ps.trim();
			name ||= line.split(/\s+/)[0] ?? "";
			command ||= line;
		}
	}
	if (!cwd && process.platform === "darwin") {
		const result = run("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]);
		const match = result?.split("\n").find((line) => line.startsWith("n"));
		cwd = match?.slice(1) ?? "";
	}
	if (!name) name = command.split(/\s+/)[0] ?? "?";
	return { name, command, cwd };
}

function isInside(base: string, path: string): boolean {
	if (!path) return false;
	if (path === base) return true;
	const rel = relative(base, path);
	return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Check whether `command` references `base` at a real path boundary so
 * `/home/me/app-v2` does not falsely match `/home/me/app`.
 */
export function isProjectCommand(base: string, command: string): boolean {
	if (!base || !command) return false;
	const normalizedBase = base.endsWith(sep) && base.length > 1 ? base.slice(0, -1) : base;
	let from = 0;
	while (true) {
		const at = command.indexOf(normalizedBase, from);
		if (at < 0) return false;
		const before = at === 0 ? "" : command[at - 1];
		const after = command[at + normalizedBase.length] ?? "";
		const validBefore = !before || /[\s"'=:]/.test(before);
		const validAfter = !after || after === "/" || after === "\\" || /[\s"'=:]/.test(after);
		if (validBefore && validAfter) return true;
		from = at + normalizedBase.length;
	}
}

function displayPath(base: string, cwd: string): string {
	if (!cwd) return "?";
	const home = homedir();
	const shown = cwd === home ? "~" : cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd;
	if (isInside(base, cwd)) {
		const rel = relative(base, cwd);
		return rel || ".";
	}
	return shown;
}

function discover(base: string, all: boolean): { servers: Server[]; error?: string } {
	const found = listeners();
	const seen = new Set<string>();
	const servers: Server[] = [];
	for (const listener of found.values) {
		if (listener.pid === process.pid || listener.pid === process.ppid) continue;
		const key = `${listener.pid}:${listener.port}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const info = processInfo(listener.pid);
		const project = isInside(base, info.cwd) || isProjectCommand(base, info.command);
		if (!all && !project) continue;
		servers.push({ ...listener, ...info, project });
	}
	servers.sort((a, b) => (a.project === b.project ? a.port - b.port : a.project ? -1 : 1));
	return { servers, error: found.error };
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

function descendants(pid: number): number[] {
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

async function stopPid(pid: number): Promise<void> {
	if (pid <= 1 || pid === process.pid || pid === process.ppid) {
		throw new Error(`Refusing to stop protected PID ${pid}.`);
	}
	if (process.platform === "win32") {
		execFileSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore" });
		return;
	}
	const tree = descendants(pid);
	let lastError: NodeJS.ErrnoException | undefined;
	const send = (target: number, sig: NodeJS.Signals) => {
		try {
			process.kill(target, sig);
		} catch (error) {
			const err = error as NodeJS.ErrnoException;
			if (err.code !== "ESRCH") lastError = err;
		}
	};

	for (const child of [...tree].reverse()) send(child, "SIGTERM");
	send(pid, "SIGTERM");
	await delay(500);
	for (const target of [...tree, pid]) {
		if (!isAlive(target)) continue;
		send(target, "SIGKILL");
	}
	await delay(100);
	if (isAlive(pid)) {
		const reason = lastError?.code === "EPERM" ? "permission denied (owned by another user)" : (lastError?.message ?? "process still alive");
		throw new Error(`PID ${pid} could not be stopped: ${reason}.`);
	}
}

async function chooseServer(
	ctx: ExtensionContext,
	servers: Server[],
	all: boolean,
): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
		const items: MenuItem[] = servers.map((server) => ({
			value: `stop:${server.pid}:${server.port}`,
			cells: [
				`${theme.fg(server.project ? "success" : "dim", server.project ? "●" : "○")} ${theme.fg("accent", `:${server.port}`)}`,
				theme.fg("muted", String(server.pid)),
				theme.fg("text", server.name),
				theme.fg(server.project ? "muted" : "dim", displayPath(ctx.cwd, server.cwd)),
			],
		}));
		const actions: MenuAction[] = [];
		if (servers.some((server) => server.project)) {
			actions.push({ value: "killAll", label: theme.fg("warning", "■ Kill all project servers") });
		}
		actions.push({
			value: "toggleAll",
			label: theme.fg("muted", all ? "◐ Show project only" : "◐ Show all listeners"),
		});
		actions.push({ value: "refresh", label: theme.fg("muted", "↻ Refresh") });
		actions.push({ value: "done", label: theme.fg("success", "✓ Done") });

		return new MenuPanel(
			tui,
			theme,
			{
				title: "Dev servers",
				subtitle: `${ctx.cwd} · ${servers.length} listener${servers.length === 1 ? "" : "s"}${all ? " (all)" : " (project)"}`,
				headers: ["Port", "PID", "Process", "CWD"].map((header) => theme.fg("dim", header)),
				widths: [10, 8, 12, 0],
				maxFlex: 48,
				maxWidth: 100,
				emptyText: all ? "No listening TCP servers." : "No project servers listening. Toggle all listeners or refresh.",
				hint: "  ↑↓/click select · enter stop · esc close",
				items,
				actions,
			},
			done,
		);
	});
}

async function confirmStop(ctx: ExtensionContext, server: Server): Promise<boolean> {
	return ctx.ui.confirm(
		"Stop server?",
		`PID ${server.pid} · ${server.name} · :${server.port}\n${server.cwd || "cwd unknown"}`,
	);
}

async function manageServers(ctx: ExtensionContext, all: boolean): Promise<void> {
	let openedOnce = false;
	while (true) {
		const { servers, error } = discover(ctx.cwd, all);
		if (error) {
			ctx.ui.notify(error, "error");
			return;
		}
		if (servers.length === 0 && !openedOnce) {
			ctx.ui.notify(
				all ? "No listening TCP servers." : "No project servers listening. Try /servers all.",
				"info",
			);
			return;
		}
		openedOnce = true;
		const choice = await chooseServer(ctx, servers, all);
		if (!choice || choice === "done") return;
		if (choice === "refresh") continue;
		if (choice === "toggleAll") {
			all = !all;
			continue;
		}
		if (choice === "killAll") {
			const project = servers.filter((server) => server.project);
			if (project.length === 0) continue;
			const ok = await ctx.ui.confirm("Stop project servers?", `Stop ${project.length} server(s)?`);
			if (!ok) continue;
			const pids = [...new Set(project.map((server) => server.pid))];
			const results = await Promise.allSettled(pids.map((pid) => stopPid(pid)));
			const failed = results.filter((result) => result.status === "rejected").length;
			ctx.ui.notify(
				failed === 0
					? `Stopped ${pids.length} project server(s).`
					: `Stopped ${pids.length - failed}; failed ${failed}.`,
				failed === 0 ? "info" : "warning",
			);
			await delay(300);
			continue;
		}
		const match = /^stop:(\d+):(\d+)$/.exec(choice);
		if (!match) continue;
		const pid = Number(match[1]);
		const port = Number(match[2]);
		const server = servers.find((item) => item.pid === pid && item.port === port);
		if (!server) continue;
		if (!(await confirmStop(ctx, server))) continue;
		try {
			await stopPid(server.pid);
			ctx.ui.notify(`Stopped :${server.port} · PID ${server.pid}`, "info");
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`Could not stop PID ${server.pid}: ${message}`, "error");
		}
		await delay(300);
	}
}

export default function servers(pi: ExtensionAPI): void {
	let serverTouched = false;

	pi.on("before_agent_start", async (event) => {
		if (event.messageType === "user") serverTouched = false;
	});

	pi.on("tool_call", async (event) => {
		if (isToolCallEventType("bash", event) || isToolCallEventType("powershell", event)) {
			if (DEV_SERVER_COMMAND.test(event.input.command)) serverTouched = true;
		}
	});

	pi.on("agent_settled", async (_event, ctx) => {
		if (!serverTouched) return;
		serverTouched = false;
		if (!ctx.hasUI) return;
		const { servers } = discover(ctx.cwd, false);
		if (servers.length === 0) return;
		const summary = servers
			.slice(0, 3)
			.map((server) => `:${server.port} ${server.name}`)
			.join(" · ");
		const extra = servers.length > 3 ? ` +${servers.length - 3}` : "";
		ctx.ui.notify(`Dev server still running: ${summary}${extra} · /servers`, "warning");
	});

	pi.registerCommand("servers", {
		description: "Inspect and stop project dev servers; /servers all shows every listener",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("/servers needs the interactive TUI.", "warning");
				return;
			}
			await manageServers(ctx, args.trim() === "all");
		},
	});
}
