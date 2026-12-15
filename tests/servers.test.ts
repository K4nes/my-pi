import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	canonicalPath,
	isProjectServer,
	parseNetstatBsd,
	parseNetstatWindows,
	parseProcNetTcp,
	parseProcStat,
	parseWindowsNetTcp,
	procListeners,
	type SocketOwner,
	shouldArmServerTouched,
} from "../extensions/servers/index.ts";
import {
	formatHealth,
	type HealthResult,
	probeServerHealth,
	type ProcProbe,
	RECYCLED_REASON,
	stopPid,
} from "../extensions/servers/supervise.ts";

const TCP_HEADER =
	"  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";

function procLine(local: string, state: string, inode: number): string {
	return `   0: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0 100 0 0`;
}

function owner(inode: number, pid: number, name: string): SocketOwner {
	return { pid, inode, name, command: `/usr/bin/${name} /app/server.js`, cwd: "/app", starttime: 900 };
}

test("servers: parseProcNetTcp reads LISTEN sockets from /proc/net/tcp and tcp6", () => {
	const tcp = [
		TCP_HEADER,
		procLine("0100007F:1F90", "0A", 11111),
		procLine("0100007F:0016", "01", 22222),
		procLine("00000000:0BB8", "0A", 33333),
	].join("\n");
	assert.deepEqual(parseProcNetTcp(tcp), [
		{ localIp: "127.0.0.1", port: 8080, inode: 11111 },
		{ localIp: "0.0.0.0", port: 3000, inode: 33333 },
	]);

	const tcp6 = [
		TCP_HEADER,
		procLine("00000000000000000000000001000000:1F90", "0A", 44444),
		procLine("00000000000000000000000000000000:0016", "0A", 0),
	].join("\n");
	assert.deepEqual(parseProcNetTcp(tcp6), [
		{ localIp: "::1", port: 8080, inode: 44444 },
		{ localIp: "::", port: 22, inode: 0 },
	]);
});

test("servers: procListeners maps socket inodes to owners and keeps ownerless rows read-only", () => {
	const tcp = [TCP_HEADER, procLine("0100007F:1F90", "0A", 11111), procLine("00000000:0BB8", "0A", 33333)].join(
		"\n",
	);
	const owners = new Map<number, SocketOwner>([[11111, owner(11111, 4242, "node")]]);
	assert.deepEqual(procListeners({ tcp }, owners), [
		{ pid: 4242, port: 8080, name: "node", socketInode: 11111 },
		{ pid: null, port: 3000, name: "?", readOnly: true, socketInode: 33333 },
	]);
});

test("servers: parseProcStat reads starttime after a comm that contains spaces and parentheses", () => {
	const tail = [
		"S",
		"1",
		"4242",
		"4242",
		"0",
		"-1",
		"4194560",
		"100",
		"0",
		"0",
		"0",
		"1",
		"2",
		"3",
		"4",
		"20",
		"0",
		"1",
		"0",
		"987654",
		"1",
		"0",
		"0",
	];
	assert.deepEqual(parseProcStat(`4242 (node (worker)) ${tail.join(" ")}`), {
		pid: 4242,
		comm: "node (worker)",
		starttime: 987654,
	});
	assert.equal(parseProcStat("garbage"), null);
});

test("servers: parseWindowsNetTcp reads PowerShell JSON and table output", () => {
	const json = JSON.stringify([
		{ LocalAddress: "0.0.0.0", LocalPort: 3000, OwningProcess: 1234 },
		{ LocalAddress: "127.0.0.1", LocalPort: 5173, OwningProcess: 4242 },
	]);
	assert.deepEqual(parseWindowsNetTcp(json), [
		{ pid: 1234, port: 3000, name: "?" },
		{ pid: 4242, port: 5173, name: "?" },
	]);
	assert.deepEqual(parseWindowsNetTcp(JSON.stringify({ LocalAddress: "::", LocalPort: 8080, OwningProcess: 777 })), [
		{ pid: 777, port: 8080, name: "?" },
	]);

	const table = [
		"LocalAddress LocalPort OwningProcess",
		"------------ --------- -------------",
		"0.0.0.0           3000          1234",
		"127.0.0.1         5173          4242",
	].join("\n");
	assert.deepEqual(parseWindowsNetTcp(table), [
		{ pid: 1234, port: 3000, name: "?" },
		{ pid: 4242, port: 5173, name: "?" },
	]);
});

test("servers: parseNetstatWindows reads netstat -ano LISTENING lines only", () => {
	const netstat = [
		"Active Connections",
		"",
		"  Proto  Local Address          Foreign Address        State           PID",
		"  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1024",
		"  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       4242",
		"  TCP    127.0.0.1:5173         127.0.0.1:52000        ESTABLISHED     4242",
		"  TCP    [::]:8080              [::]:0                 LISTENING       777",
		"  UDP    0.0.0.0:500            *:*                                    99",
	].join("\n");
	assert.deepEqual(parseNetstatWindows(netstat), [
		{ pid: 1024, port: 135, name: "?" },
		{ pid: 4242, port: 5173, name: "?" },
		{ pid: 777, port: 8080, name: "?" },
	]);
});

test("servers: BSD netstat reports ownerless listeners as read-only rows", () => {
	const netstat = [
		"Active Internet connections (including servers)",
		"Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)",
		"tcp4       0      0  127.0.0.1.5173         *.*                    LISTEN",
		"tcp46      0      0  *.3000                 *.*                    LISTEN",
		"tcp4       0      0  127.0.0.1.5173         127.0.0.1.52000        ESTABLISHED",
	].join("\n");
	assert.deepEqual(parseNetstatBsd(netstat), [
		{ pid: null, port: 5173, name: "?", readOnly: true },
		{ pid: null, port: 3000, name: "?", readOnly: true },
	]);
});

test("servers: a symlinked workspace attributes the real cwd", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-servers-symlink-"));
	try {
		const real = join(root, "app");
		mkdirSync(real);
		const link = join(root, "link");
		symlinkSync(real, link, "dir");
		const base = canonicalPath(link);
		assert.equal(base, canonicalPath(real));
		assert.equal(isProjectServer(base, { cwd: real, command: "" }), true);
		assert.equal(isProjectServer(base, { cwd: join(root, "other"), command: "" }), false);
		assert.equal(isProjectServer(base, { cwd: "", command: `node ${base}/server.js` }), true);
		assert.equal(isProjectServer(base, { cwd: "", command: `node ${base}-v2/server.js` }), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

function probe(overrides: Partial<ProcProbe> = {}): ProcProbe {
	return {
		exists: () => true,
		starttime: () => 900,
		socketInodes: () => [555],
		...overrides,
	};
}

function recorder() {
	const sent: Array<{ pid: number; signal: NodeJS.Signals }> = [];
	return {
		sent,
		signal: (pid: number, signal: NodeJS.Signals) => {
			sent.push({ pid, signal });
		},
	};
}

test("servers: stopPid aborts without signalling when the PID starttime changed", async () => {
	const { sent, signal } = recorder();
	const outcome = await stopPid(
		{ pid: 999_999, starttime: 900, socketInode: 555 },
		{ probe: probe({ starttime: () => 901 }), signal, descendants: () => [], wait: async () => {} },
	);
	assert.deepEqual(outcome, { ok: false, reason: RECYCLED_REASON });
	assert.equal(sent.length, 0);
});

test("servers: stopPid aborts without signalling when the socket inode moved", async () => {
	const { sent, signal } = recorder();
	const outcome = await stopPid(
		{ pid: 999_999, starttime: 900, socketInode: 555 },
		{ probe: probe({ socketInodes: () => [777] }), signal, descendants: () => [], wait: async () => {} },
	);
	assert.deepEqual(outcome, { ok: false, reason: RECYCLED_REASON });
	assert.equal(sent.length, 0);
});

test("servers: stopPid refuses protected and ownerless targets", async () => {
	const { sent, signal } = recorder();
	const options = { probe: probe(), signal, descendants: () => [], wait: async () => {} };
	for (const target of [0, 1, process.pid, process.ppid]) {
		const outcome = await stopPid(target, options);
		assert.equal(outcome.ok, false);
	}
	const ownerless = await stopPid({ pid: null }, options);
	assert.deepEqual(ownerless, { ok: false, reason: "Ownerless listener, nothing to stop." });
	assert.equal(sent.length, 0);
});

test("servers: stopPid signals a verified identity", async () => {
	const { sent, signal } = recorder();
	const outcome = await stopPid(
		{ pid: 999_999, starttime: 900, socketInode: 555 },
		{ probe: probe(), signal, descendants: () => [], wait: async () => {} },
	);
	assert.deepEqual(outcome, { ok: true });
	assert.deepEqual(sent, [{ pid: 999_999, signal: "SIGTERM" }]);
});

function listen(server: ReturnType<typeof createServer>): Promise<number> {
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			resolve(typeof address === "object" && address ? address.port : 0);
		});
	});
}

function close(server: ReturnType<typeof createServer>): Promise<void> {
	return new Promise((resolve) => {
		server.close(() => resolve());
	});
}

test("servers: probeServerHealth reports HTTP status and latency", async () => {
	const server = createServer((_request, response) => {
		response.writeHead(200, { "content-type": "text/plain" });
		response.end("ok");
	});
	const port = await listen(server);
	try {
		const health = await probeServerHealth("127.0.0.1", port);
		assert.equal(health.status, "http");
		assert.equal(health.httpCode, 200);
		assert.match(formatHealth(health), /^HTTP 200 · \d+ ms$/);
	} finally {
		await close(server);
	}
});

test("servers: probeServerHealth reports unreachable after the listener closes", async () => {
	const server = createServer((_request, response) => response.end("ok"));
	const port = await listen(server);
	await close(server);
	const health = await probeServerHealth("127.0.0.1", port, 300);
	assert.equal(health.status, "unreachable");
	assert.equal(formatHealth(health), "unreachable");
});

test("servers: health formatting covers TCP-only listeners", () => {
	const sample: HealthResult = { status: "tcp", latencyMs: 3 };
	assert.equal(formatHealth(sample), "TCP · 3 ms");
});

test("servers: serverTouched arms only on a successful command that added a project PID", () => {
	const current: Array<{ pid: number | null; project: boolean }> = [
		{ pid: 4242, project: true },
		{ pid: 999, project: false },
	];
	assert.equal(shouldArmServerTouched({ isError: true, before: new Set<number>(), current }), false);
	assert.equal(shouldArmServerTouched({ isError: false, before: new Set([4242]), current }), false);
	assert.equal(shouldArmServerTouched({ isError: false, before: new Set<number>(), current }), true);
	assert.equal(
		shouldArmServerTouched({ isError: false, before: new Set<number>(), current: [{ pid: null, project: true }] }),
		false,
	);
	assert.equal(
		shouldArmServerTouched({ isError: false, before: new Set<number>(), current: [{ pid: 4242, project: false }] }),
		false,
	);
});
