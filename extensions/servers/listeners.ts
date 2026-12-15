import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

export interface Listener {
	pid: number | null;
	port: number;
	name: string;
	readOnly?: boolean;
	socketInode?: number;
}

export interface ProcListener {
	localIp: string;
	port: number;
	inode: number;
}

export interface SocketOwner {
	pid: number;
	inode: number;
	name: string;
	command: string;
	cwd: string;
	starttime?: number;
}

export interface DiscoveredListener extends Listener {
	cwd: string;
	command: string;
	starttime?: number;
}

export interface Discovery {
	listeners: DiscoveredListener[];
	error?: string;
}

export interface DiscoverOptions {
	platform?: NodeJS.Platform;
	includeUnowned?: boolean;
	run?: (command: string, args: string[]) => string | null;
}

export function run(command: string, args: string[]): string | null {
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

function readIfPresent(path: string): string | null {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
}

export function canonicalPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

function isInside(base: string, path: string): boolean {
	if (!path) return false;
	if (path === base) return true;
	const rel = relative(base, path);
	return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function isProjectServer(base: string, server: { cwd: string; command: string }): boolean {
	return isInside(base, server.cwd) || isProjectCommand(base, server.command);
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

export function shouldArmServerTouched(input: {
	isError: boolean;
	before: ReadonlySet<number>;
	current: readonly { pid: number | null; project: boolean }[];
}): boolean {
	if (input.isError) return false;
	return input.current.some((item) => item.project && item.pid !== null && !input.before.has(item.pid));
}

export function parseSs(text: string, options: { includeUnowned?: boolean } = {}): Listener[] | null {
	const listeners: Listener[] = [];
	let sawUsersColumn = false;
	for (const line of text.split("\n")) {
		const headerMatch = /^\S+\s+\d+\s+\d+\s+(\S+):(\d+)\s+\S+\s+(.*)$/.exec(line);
		if (!headerMatch) continue;
		const port = Number(headerMatch[2]);
		if (!Number.isSafeInteger(port) || port <= 0) continue;
		const rest = headerMatch[3] ?? "";
		if (!rest.includes("users:(")) {
			if (!options.includeUnowned) continue;
			listeners.push({ pid: null, port, name: "?", readOnly: true });
			continue;
		}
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

function bsdPort(local: string): number {
	const port = Number(local.slice(local.lastIndexOf(".") + 1));
	return Number.isSafeInteger(port) && port > 0 ? port : 0;
}

export function parseNetstatBsd(text: string): Listener[] {
	const listeners: Listener[] = [];
	for (const line of text.split("\n")) {
		const columns = line.trim().split(/\s+/);
		if (columns.length < 5 || !/^tcp/i.test(columns[0] ?? "")) continue;
		if (!columns.some((column) => /^LISTEN$/i.test(column))) continue;
		const port = bsdPort(columns[3] ?? "");
		if (port === 0) continue;
		listeners.push({ pid: null, port, name: "?", readOnly: true });
	}
	return listeners;
}

interface NetTcpConnection {
	LocalAddress?: unknown;
	LocalPort?: unknown;
	OwningProcess?: unknown;
}

function netTcpRows(value: unknown): NetTcpConnection[] {
	if (Array.isArray(value)) return value.filter((item): item is NetTcpConnection => typeof item === "object" && item !== null);
	if (typeof value === "object" && value !== null) return [value as NetTcpConnection];
	return [];
}

function listenerFromConnection(connection: NetTcpConnection): Listener | null {
	const pid = Number(connection.OwningProcess);
	const port = Number(connection.LocalPort);
	if (!Number.isSafeInteger(pid) || pid <= 0) return null;
	if (!Number.isSafeInteger(port) || port <= 0 || port > 65_535) return null;
	return { pid, port, name: "?" };
}

function parseWindowsNetTcpTable(text: string): Listener[] {
	const listeners: Listener[] = [];
	const lines = text.split("\n").map((line) => line.trimEnd());
	const headerIndex = lines.findIndex((line) => /LocalPort/i.test(line) && /OwningProcess/i.test(line));
	if (headerIndex < 0) return listeners;
	const headers = lines[headerIndex].trim().split(/\s+/);
	const portIndex = headers.findIndex((header) => /^LocalPort$/i.test(header));
	const pidIndex = headers.findIndex((header) => /^OwningProcess$/i.test(header));
	if (portIndex < 0 || pidIndex < 0) return listeners;
	for (const line of lines.slice(headerIndex + 1)) {
		const columns = line.trim().split(/\s+/);
		if (columns.length !== headers.length) continue;
		const listener = listenerFromConnection({
			LocalPort: columns[portIndex],
			OwningProcess: columns[pidIndex],
		});
		if (listener) listeners.push(listener);
	}
	return listeners;
}

export function parseWindowsNetTcp(text: string): Listener[] {
	const trimmed = text.trim();
	if (!trimmed) return [];
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		const listeners = netTcpRows(parsed)
			.map(listenerFromConnection)
			.filter((listener): listener is Listener => listener !== null);
		if (listeners.length > 0) return listeners;
	} catch {
		// Not JSON, fall through to the table layout.
	}
	return parseWindowsNetTcpTable(trimmed);
}

export function parseNetstatWindows(text: string): Listener[] {
	const listeners: Listener[] = [];
	for (const line of text.split("\n")) {
		const columns = line.trim().split(/\s+/);
		if (columns.length < 5 || !/^tcp/i.test(columns[0] ?? "")) continue;
		if (!/LISTENING/i.test(line)) continue;
		const port = Number((columns[1] ?? "").slice((columns[1] ?? "").lastIndexOf(":") + 1));
		const pid = Number(columns.at(-1));
		if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(port) || port <= 0) continue;
		listeners.push({ pid, port, name: "?" });
	}
	return listeners;
}

function compressIpv6(hextets: number[]): string {
	const parts = hextets.map((hextet) => hextet.toString(16));
	let bestStart = -1;
	let bestLength = 0;
	let start = -1;
	for (let index = 0; index <= parts.length; index++) {
		if (index < parts.length && parts[index] === "0") {
			if (start < 0) start = index;
			continue;
		}
		if (start >= 0) {
			const length = index - start;
			if (length > bestLength) {
				bestLength = length;
				bestStart = start;
			}
			start = -1;
		}
	}
	if (bestLength < 2) return parts.join(":");
	return `${parts.slice(0, bestStart).join(":")}::${parts.slice(bestStart + bestLength).join(":")}`;
}

/** `/proc/net/tcp` stores each 32-bit word little-endian, so bytes reverse within words. */
function formatHexAddress(hex: string): string {
	if (hex.length === 8) {
		const bytes: number[] = [];
		for (let offset = 6; offset >= 0; offset -= 2) bytes.push(Number.parseInt(hex.slice(offset, offset + 2), 16));
		return bytes.every(Number.isInteger) ? bytes.join(".") : "";
	}
	if (hex.length !== 32) return "";
	const words: number[] = [];
	for (let offset = 0; offset < 32; offset += 8) {
		const word = hex.slice(offset, offset + 8);
		for (let byte = 6; byte >= 0; byte -= 2) {
			const value = Number.parseInt(word.slice(byte, byte + 2), 16);
			if (!Number.isInteger(value)) return "";
			words.push(value);
		}
	}
	const hextets: number[] = [];
	for (let index = 0; index < words.length; index += 2) hextets.push((words[index] << 8) | words[index + 1]);
	return compressIpv6(hextets);
}

const PROC_STATE_LISTEN = "0A";

export function parseProcNetTcp(text: string): ProcListener[] {
	const listeners: ProcListener[] = [];
	for (const line of text.split("\n")) {
		const columns = line.trim().split(/\s+/);
		if (columns.length < 10 || !(columns[0] ?? "").endsWith(":")) continue;
		if (columns[3] !== PROC_STATE_LISTEN) continue;
		const local = columns[1] ?? "";
		const separator = local.lastIndexOf(":");
		if (separator < 0) continue;
		const localIp = formatHexAddress(local.slice(0, separator));
		const port = Number.parseInt(local.slice(separator + 1), 16);
		const inode = Number(columns[9]);
		if (!localIp) continue;
		if (!Number.isSafeInteger(port) || port <= 0) continue;
		if (!Number.isSafeInteger(inode) || inode < 0) continue;
		listeners.push({ localIp, port, inode });
	}
	return listeners;
}

/** `/proc/<pid>/stat` field 22 is `starttime`; `comm` may contain spaces and parentheses. */
export function parseProcStat(text: string): { pid: number; comm: string; starttime: number } | null {
	const open = text.indexOf("(");
	const close = text.lastIndexOf(")");
	if (open < 0 || close <= open) return null;
	const pid = Number(text.slice(0, open).trim());
	if (!Number.isSafeInteger(pid) || pid <= 0) return null;
	const fields = text.slice(close + 1).trim().split(/\s+/);
	const starttime = Number(fields[19]);
	if (!Number.isSafeInteger(starttime) || starttime < 0) return null;
	return { pid, comm: text.slice(open + 1, close), starttime };
}

export function procListeners(
	input: { tcp?: string | null; tcp6?: string | null },
	owners: ReadonlyMap<number, SocketOwner>,
): Listener[] {
	const sockets = [...parseProcNetTcp(input.tcp ?? ""), ...parseProcNetTcp(input.tcp6 ?? "")];
	const seen = new Set<string>();
	const listeners: Listener[] = [];
	for (const socket of sockets) {
		const owner = socket.inode > 0 ? owners.get(socket.inode) : undefined;
		const key = `${owner?.pid ?? "none"}:${socket.port}`;
		if (seen.has(key)) continue;
		seen.add(key);
		if (owner) {
			listeners.push({ pid: owner.pid, port: socket.port, name: owner.name, socketInode: socket.inode });
			continue;
		}
		listeners.push({ pid: null, port: socket.port, name: "?", readOnly: true, socketInode: socket.inode });
	}
	return listeners;
}

export function processInfo(pid: number): { name: string; command: string; cwd: string; starttime?: number } {
	let name = "";
	let command = "";
	let cwd = "";
	let starttime: number | undefined;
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
	const stat = readIfPresent(`/proc/${pid}/stat`);
	const parsed = stat ? parseProcStat(stat) : null;
	if (parsed) starttime = parsed.starttime;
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
	if (!name) name = command.split(/\s+/)[0] || "?";
	return starttime === undefined ? { name, command, cwd } : { name, command, cwd, starttime };
}

function ownersFor(inodes: readonly number[]): Map<number, SocketOwner> {
	const wanted = new Set(inodes.filter((inode) => inode > 0));
	const owners = new Map<number, SocketOwner>();
	if (wanted.size === 0) return owners;
	let entries: string[] = [];
	try {
		entries = readdirSync("/proc");
	} catch {
		return owners;
	}
	for (const entry of entries) {
		const pid = Number(entry);
		if (!Number.isSafeInteger(pid) || pid <= 0) continue;
		let fds: string[] = [];
		try {
			fds = readdirSync(`/proc/${pid}/fd`);
		} catch {
			continue;
		}
		for (const fd of fds) {
			let target = "";
			try {
				target = readlinkSync(`/proc/${pid}/fd/${fd}`);
			} catch {
				continue;
			}
			const match = /^socket:\[(\d+)\]$/.exec(target);
			if (!match) continue;
			const inode = Number(match[1]);
			if (!wanted.has(inode) || owners.has(inode)) continue;
			const info = processInfo(pid);
			owners.set(inode, { pid, inode, name: info.name, command: info.command, cwd: info.cwd, starttime: info.starttime });
		}
	}
	return owners;
}

function enrich(listeners: readonly Listener[]): DiscoveredListener[] {
	return listeners.map((listener) => {
		if (listener.pid === null) return { ...listener, cwd: "", command: "" };
		const info = processInfo(listener.pid);
		return { ...listener, ...info };
	});
}

function procDiscovery(includeUnowned: boolean): Discovery | null {
	const tcp = readIfPresent("/proc/net/tcp");
	const tcp6 = readIfPresent("/proc/net/tcp6");
	if (tcp === null && tcp6 === null) return null;
	const sockets = [...parseProcNetTcp(tcp ?? ""), ...parseProcNetTcp(tcp6 ?? "")];
	const owners = ownersFor(sockets.map((socket) => socket.inode));
	const listeners = procListeners({ tcp, tcp6 }, owners).map((listener) => {
		if (listener.pid === null) return { ...listener, cwd: "", command: "" };
		const owner = listener.socketInode === undefined ? undefined : owners.get(listener.socketInode);
		return { ...listener, cwd: owner?.cwd ?? "", command: owner?.command ?? "", starttime: owner?.starttime };
	});
	return { listeners: listeners.filter((listener) => includeUnowned || !listener.readOnly) };
}

const WINDOWS_LISTEN_COMMAND =
	"$ErrorActionPreference='SilentlyContinue'; Get-NetTCPConnection -State Listen | Select-Object LocalAddress,LocalPort,OwningProcess | ConvertTo-Json -Compress";

export function discoverListeners(options: DiscoverOptions = {}): Discovery {
	const platform = options.platform ?? process.platform;
	const runCommand = options.run ?? run;
	const includeUnowned = options.includeUnowned ?? false;

	if (platform === "linux") {
		const proc = procDiscovery(includeUnowned);
		if (proc) return proc;
	}

	if (platform === "win32") {
		const powerShell = runCommand("powershell", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_LISTEN_COMMAND]);
		const native = powerShell === null ? [] : enrich(parseWindowsNetTcp(powerShell));
		if (native.length > 0) return { listeners: native };
		const netstat = runCommand("netstat", ["-ano"]);
		if (netstat === null) {
			return { listeners: [], error: "Cannot list listening ports. netstat and Get-NetTCPConnection both failed." };
		}
		return { listeners: enrich(parseNetstatWindows(netstat)) };
	}

	const ss = runCommand("ss", ["-ltnp"]);
	if (ss !== null) {
		const parsed = parseSs(ss, { includeUnowned });
		if (parsed !== null) return { listeners: enrich(parsed) };
	}
	const lsof = runCommand("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"]);
	if (lsof !== null) {
		const parsed = parseLsof(lsof);
		if (parsed.length > 0) return { listeners: enrich(parsed) };
	}
	const bsd = platform === "darwin" || platform.endsWith("bsd");
	const netstat = runCommand("netstat", bsd ? ["-an", "-p", "tcp"] : ["-ltnp"]);
	if (netstat !== null) {
		const parsed = bsd ? parseNetstatBsd(netstat) : parseNetstat(netstat);
		return { listeners: enrich(parsed) };
	}
	return { listeners: [], error: "Cannot list listening ports. Install iproute2 (ss) or lsof." };
}

export function displayPath(base: string, cwd: string, home: string): string {
	if (!cwd) return "?";
	const shown = cwd === home ? "~" : cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd;
	if (isInside(base, cwd)) {
		const rel = relative(base, cwd);
		return rel || ".";
	}
	return shown;
}
