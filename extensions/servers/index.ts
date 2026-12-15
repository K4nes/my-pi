import { homedir } from "node:os";
import {
	type ExtensionAPI,
	type ExtensionContext,
	isBashToolResult,
	isPowerShellToolResult,
} from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { MenuPanel, type MenuAction, type MenuItem } from "../shared/menu.ts";
import {
	canonicalPath,
	type DiscoveredListener,
	discoverListeners,
	displayPath,
	isProjectServer,
	shouldArmServerTouched,
} from "./listeners.ts";
import {
	describeServer,
	RECYCLED_REASON,
	restartCommand,
	startDetached,
	stopPid,
} from "./supervise.ts";

export {
	canonicalPath,
	isProjectCommand,
	isProjectServer,
	parseLsof,
	parseNetstat,
	parseNetstatBsd,
	parseNetstatWindows,
	parseProcNetTcp,
	parseProcStat,
	parseSs,
	parseWindowsNetTcp,
	procListeners,
	shouldArmServerTouched,
} from "./listeners.ts";

interface Server extends DiscoveredListener {
	project: boolean;
}

const DEV_SERVER_COMMAND =
	/\b(?:npm|pnpm|yarn|bun)\b[^\n;&|]*\b(?:dev|start|serve)\b|\b(?:vite|next\s+dev|nuxt\s+dev|svelte-kit\s+dev|astro\s+dev|webpack\s+serve|http-server|uvicorn|flask\s+run|rails\s+server|php\s+-S|python(?:3)?\s+-m\s+http\.server|deno\s+task\s+dev|nx\s+serve|turbo\s+dev)\b/i;

function delay(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

function discoverServers(cwd: string, all: boolean): { servers: Server[]; base: string; error?: string } {
	const base = canonicalPath(cwd);
	const { listeners, error } = discoverListeners({ includeUnowned: all });
	const seen = new Set<string>();
	const servers: Server[] = [];
	for (const listener of listeners) {
		if (listener.pid !== null && (listener.pid === process.pid || listener.pid === process.ppid)) continue;
		const key = `${listener.pid ?? "none"}:${listener.port}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const project = isProjectServer(base, listener);
		if (!all && !project) continue;
		servers.push({ ...listener, project });
	}
	servers.sort((a, b) => (a.project === b.project ? a.port - b.port : a.project ? -1 : 1));
	return { servers, base, error };
}

function projectPids(servers: readonly Server[]): Set<number> {
	const pids = new Set<number>();
	for (const server of servers) {
		if (server.project && server.pid !== null) pids.add(server.pid);
	}
	return pids;
}

function serverIdentity(server: Server) {
	return { pid: server.pid, starttime: server.starttime, socketInode: server.socketInode };
}

function parseRowValue(value: string, action: string): { pid: number | null; port: number } | null {
	const match = new RegExp(`^${action}:(none|\\d+):(\\d+)$`).exec(value);
	if (!match) return null;
	const port = Number(match[2]);
	if (!Number.isSafeInteger(port) || port <= 0) return null;
	return { pid: match[1] === "none" ? null : Number(match[1]), port };
}

async function showServer(ctx: ExtensionContext, server: Server): Promise<void> {
	const lines = await describeServer(server);
	ctx.ui.notify(lines.join("\n"), "info");
}

async function chooseServer(
	ctx: ExtensionContext,
	servers: Server[],
	base: string,
	all: boolean,
): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
		const items: MenuItem[] = servers.map((server) => ({
			value: `stop:${server.pid ?? "none"}:${server.port}`,
			cells: [
				`${theme.fg(server.project ? "success" : "dim", server.project ? "●" : "○")} ${theme.fg("accent", `:${server.port}`)}`,
				theme.fg("muted", server.pid === null ? "root" : String(server.pid)),
				theme.fg("text", server.name),
				theme.fg(server.project ? "muted" : "dim", displayPath(base, server.cwd, homedir())),
			],
		}));
		const actions: MenuAction[] = [];
		if (servers.some((server) => server.project && server.pid !== null)) {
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
				subtitle: `${base} · ${servers.length} listener${servers.length === 1 ? "" : "s"}${all ? " (all)" : " (project)"}`,
				headers: ["Port", "PID", "Process", "CWD"].map((header) => theme.fg("dim", header)),
				widths: [10, 8, 12, 0],
				maxFlex: 48,
				maxWidth: 100,
				emptyText: all ? "No listening TCP servers." : "No project servers listening. Toggle all listeners or refresh.",
				hint: "  ↑↓/click select · enter stop · a attach · r restart · esc close",
				items,
				actions,
				onKey: (data, selectedValue) => {
					if (!selectedValue) return undefined;
					const row = parseRowValue(selectedValue, "stop");
					if (!row) return undefined;
					if (matchesKey(data, "a")) return `attach:${row.port}`;
					if (matchesKey(data, "r")) return `restart:${row.pid ?? "none"}:${row.port}`;
					return undefined;
				},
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

async function killServer(ctx: ExtensionContext, server: Server): Promise<boolean> {
	const outcome = await stopPid(serverIdentity(server));
	if (outcome.ok) {
		ctx.ui.notify(`Stopped :${server.port} · PID ${server.pid}`, "info");
		return true;
	}
	const stale = outcome.reason === RECYCLED_REASON;
	ctx.ui.notify(
		stale
			? `Did not stop :${server.port}. ${outcome.reason}. Refreshing the list.`
			: `Could not stop PID ${server.pid}: ${outcome.reason}`,
		stale ? "warning" : "error",
	);
	return false;
}

async function restartServer(ctx: ExtensionContext, server: Server): Promise<void> {
	if (server.pid === null) {
		ctx.ui.notify(`No PID for :${server.port}. Nothing to restart.`, "warning");
		return;
	}
	const plan = restartCommand(server);
	if (!plan) {
		ctx.ui.notify(`Cannot restart :${server.port}: the command line is unknown or not a plain executable.`, "warning");
		return;
	}
	const ok = await ctx.ui.confirm("Restart server?", `PID ${server.pid} · ${server.command}\n${server.cwd}`);
	if (!ok) return;
	const outcome = await stopPid(serverIdentity(server));
	if (!outcome.ok) {
		ctx.ui.notify(`Did not restart :${server.port}. ${outcome.reason}`, "warning");
		return;
	}
	await delay(300);
	const pid = startDetached(plan);
	ctx.ui.notify(
		pid === null ? `Restart failed for :${server.port}.` : `Restarted ${plan.file} on :${server.port} · PID ${pid}`,
		pid === null ? "error" : "info",
	);
	await delay(300);
}

async function manageServers(ctx: ExtensionContext, all: boolean): Promise<void> {
	let openedOnce = false;
	while (true) {
		const { servers, base, error } = discoverServers(ctx.cwd, all);
		if (error) {
			ctx.ui.notify(error, "error");
			return;
		}
		if (servers.length === 0 && !openedOnce) {
			ctx.ui.notify(all ? "No listening TCP servers." : "No project servers listening. Try /servers all.", "info");
			return;
		}
		openedOnce = true;
		const choice = await chooseServer(ctx, servers, base, all);
		if (!choice || choice === "done") return;
		if (choice === "refresh") continue;
		if (choice === "toggleAll") {
			all = !all;
			continue;
		}
		if (choice === "killAll") {
			const reachable = servers.filter((server) => server.project && server.pid !== null);
			if (reachable.length === 0) continue;
			const ok = await ctx.ui.confirm("Stop project servers?", `Stop ${reachable.length} server(s)?`);
			if (!ok) continue;
			const results = await Promise.all(reachable.map((server) => stopPid(serverIdentity(server))));
			const failed = results.filter((result) => !result.ok).length;
			const stale = results.some((result) => !result.ok && result.reason === RECYCLED_REASON);
			ctx.ui.notify(
				failed === 0
					? `Stopped ${reachable.length} project server(s).`
					: `Stopped ${reachable.length - failed}; failed ${failed}${stale ? " · list changed, refreshed" : ""}.`,
				failed === 0 ? "info" : "warning",
			);
			await delay(300);
			continue;
		}
		if (choice.startsWith("attach:")) {
			const port = Number(choice.slice("attach:".length));
			const server = servers.find((item) => item.port === port);
			if (server) await showServer(ctx, server);
			continue;
		}
		if (choice.startsWith("restart:")) {
			const row = parseRowValue(choice, "restart");
			const server = row && servers.find((item) => item.pid === row.pid && item.port === row.port);
			if (server) await restartServer(ctx, server);
			continue;
		}
		const row = parseRowValue(choice, "stop");
		if (!row) continue;
		const server = servers.find((item) => item.pid === row.pid && item.port === row.port);
		if (!server) continue;
		if (server.pid === null) {
			ctx.ui.notify(`:${server.port} is ownerless (root or kernel). Nothing to stop.`, "warning");
			continue;
		}
		if (!(await confirmStop(ctx, server))) continue;
		await killServer(ctx, server);
		await delay(300);
	}
}

export default function servers(pi: ExtensionAPI): void {
	let serverTouched = false;
	let knownProjectPids = new Set<number>();

	pi.on("before_agent_start", async (event, ctx) => {
		if (event.messageType !== "user") return;
		serverTouched = false;
		knownProjectPids = projectPids(discoverServers(ctx.cwd, false).servers);
	});

	pi.on("tool_result", async (event, ctx) => {
		if (!isBashToolResult(event) && !isPowerShellToolResult(event)) return;
		const command = typeof event.input.command === "string" ? event.input.command : "";
		if (!DEV_SERVER_COMMAND.test(command)) return;
		if (event.isError) return;
		const { servers: current } = discoverServers(ctx.cwd, false);
		if (shouldArmServerTouched({ isError: event.isError, before: knownProjectPids, current })) serverTouched = true;
		knownProjectPids = projectPids(current);
	});

	pi.on("agent_settled", async (_event, ctx) => {
		if (!serverTouched) return;
		serverTouched = false;
		if (!ctx.hasUI) return;
		const { servers: running } = discoverServers(ctx.cwd, false);
		if (running.length === 0) return;
		const summary = running
			.slice(0, 3)
			.map((server) => `:${server.port} ${server.name}`)
			.join(" · ");
		const extra = running.length > 3 ? ` +${running.length - 3}` : "";
		ctx.ui.notify(`Dev server still running: ${summary}${extra} · /servers`, "warning");
	});

	pi.registerCommand("servers", {
		description: "Inspect, stop, restart and attach to project servers; /servers all shows every listener",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("/servers needs the interactive TUI.", "warning");
				return;
			}
			const target = args.trim();
			if (target.startsWith("attach")) {
				const port = Number(target.replace(/^attach:?\s*/, "").replace(/^:/, ""));
				if (!Number.isSafeInteger(port) || port <= 0) {
					ctx.ui.notify("Usage: /servers attach :<port>", "warning");
					return;
				}
				const { servers: running } = discoverServers(ctx.cwd, true);
				const server = running.find((item) => item.port === port);
				if (!server) {
					ctx.ui.notify(`No listener on :${port}. Try /servers all.`, "warning");
					return;
				}
				await showServer(ctx, server);
				return;
			}
			await manageServers(ctx, target === "all");
		},
	});
}
