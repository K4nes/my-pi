import test from "node:test";
import assert from "node:assert/strict";
import {
	credentialUrlReason,
	harvestTargets,
	isNumericHost,
	osc8Link,
	parseFileJump,
	planOpenCommand,
	requiresConfirmation,
	resolveTarget,
	stripUrlPunctuation,
	type OpenTarget,
} from "../extensions/open/index.ts";

const cwd = process.cwd();

test("open: resolves localhost:port and host:port shorthands", () => {
	const local = resolveTarget("localhost:3000", cwd);
	assert.deepEqual(local, { kind: "url", target: "http://localhost:3000/", display: "http://localhost:3000/" });

	const localPath = resolveTarget("localhost:5173/dashboard?tab=1", cwd);
	assert.equal(localPath?.target, "http://localhost:5173/dashboard?tab=1");

	const hostPort = resolveTarget("example.com:8080/api", cwd);
	assert.equal(hostPort?.target, "https://example.com:8080/api");

	// Unknown schemes still rejected.
	assert.equal(resolveTarget("javascript:alert(1)", cwd), null);
	assert.equal(resolveTarget("mailto:user@example.com", cwd), null);
});

test("open: preserves balanced parentheses in URLs while trimming sentence punctuation", () => {
	assert.equal(
		stripUrlPunctuation("https://en.wikipedia.org/wiki/Foo_(bar)."),
		"https://en.wikipedia.org/wiki/Foo_(bar)",
	);
	assert.equal(
		stripUrlPunctuation("https://en.wikipedia.org/wiki/Foo_(bar))"),
		"https://en.wikipedia.org/wiki/Foo_(bar)",
	);
	assert.equal(stripUrlPunctuation("https://example.com/path,"), "https://example.com/path");
});

test("open: resolves existing repo files", () => {
	const readme = resolveTarget("README.md", cwd);
	assert.equal(readme?.kind, "file");
	assert.ok(readme?.target.endsWith("/README.md"));
});

test("open: resolves numeric hosts and bracketed IPv6 literals over http", () => {
	assert.equal(isNumericHost("127.0.0.1:3000"), true);
	assert.equal(isNumericHost("192.168.1.5:8080/api"), true);
	assert.equal(isNumericHost("[::1]:3000"), true);
	assert.equal(isNumericHost("[::1]:8080/path"), true);
	assert.equal(isNumericHost("example.com:3000"), false);
	assert.equal(isNumericHost("README.md"), false);

	assert.deepEqual(resolveTarget("127.0.0.1:3000", cwd), {
		kind: "url",
		target: "http://127.0.0.1:3000/",
		display: "http://127.0.0.1:3000/",
	});
	assert.equal(resolveTarget("127.0.0.1:3000/health", cwd)?.target, "http://127.0.0.1:3000/health");
	assert.equal(resolveTarget("192.168.1.5:8080/api", cwd)?.target, "http://192.168.1.5:8080/api");
	assert.equal(resolveTarget("[::1]:3000", cwd)?.target, "http://[::1]:3000/");
	assert.equal(resolveTarget("[::1]:8080/api", cwd)?.target, "http://[::1]:8080/api");
});

test("open: parses path:line and path:line:col without breaking Windows drives", () => {
	assert.deepEqual(parseFileJump("src/app.ts:42"), { path: "src/app.ts", line: 42 });
	assert.deepEqual(parseFileJump("src/app.ts:42:5"), { path: "src/app.ts", line: 42, col: 5 });
	assert.deepEqual(parseFileJump("C:\\Users\\dev\\app.ts:42:5"), { path: "C:\\Users\\dev\\app.ts", line: 42, col: 5 });
	assert.equal(parseFileJump("https://example.com:8080"), null);
	assert.equal(parseFileJump("127.0.0.1:3000"), null);
	assert.equal(parseFileJump("src/app.ts"), null);

	const line = resolveTarget("README.md:10", cwd);
	assert.equal(line?.kind, "file");
	assert.ok(line?.target.endsWith("/README.md"));
	assert.equal(line?.line, 10);
	assert.equal(line?.col, undefined);

	const col = resolveTarget("README.md:10:2", cwd);
	assert.equal(col?.line, 10);
	assert.equal(col?.col, 2);

	assert.equal(parseFileJump("README.md:0"), null);
	assert.equal(resolveTarget("src/missing-file.ts:10", cwd), null);
	// A bare `name.tld:port` stays a URL when no such file exists.
	assert.equal(resolveTarget("missing-file.md:10", cwd)?.kind, "url");
});

test("open: refuses URLs that embed credentials", () => {
	const url = "https://user:password@example.com/path";
	assert.match(credentialUrlReason(url) ?? "", /credential-bearing/i);
	assert.equal(resolveTarget(url, cwd), null);
	assert.equal(credentialUrlReason("https://user@example.com/path") !== null, true);
	assert.equal(credentialUrlReason("https://example.com/path"), null);
	assert.equal(resolveTarget("https://example.com/path", cwd)?.target, "https://example.com/path");
});

test("open: plans editor jumps and falls back to the OS opener", () => {
	const file: OpenTarget = { kind: "file", target: "/repo/src/app.ts", display: "/repo/src/app.ts", line: 42 };

	assert.deepEqual(planOpenCommand(file, "linux", { EDITOR: "code" }), {
		command: "code",
		args: ["-g", "/repo/src/app.ts:42"],
	});
	assert.deepEqual(planOpenCommand({ ...file, col: 5 }, "linux", { EDITOR: "code" }), {
		command: "code",
		args: ["-g", "/repo/src/app.ts:42:5"],
	});
	assert.deepEqual(planOpenCommand(file, "linux", { VISUAL: "/usr/bin/nvim", EDITOR: "code" }), {
		command: "/usr/bin/nvim",
		args: ["+42", "/repo/src/app.ts"],
	});
	assert.deepEqual(planOpenCommand(file, "linux", { EDITOR: "subl" }), {
		command: "subl",
		args: ["/repo/src/app.ts:42"],
	});
	assert.deepEqual(planOpenCommand(file, "linux", { EDITOR: "zed" }), {
		command: "zed",
		args: ["/repo/src/app.ts:42"],
	});
	assert.deepEqual(planOpenCommand(file, "linux", { EDITOR: "ed" }), {
		command: "xdg-open",
		args: ["/repo/src/app.ts"],
	});
	assert.deepEqual(planOpenCommand(file, "linux", {}), { command: "xdg-open", args: ["/repo/src/app.ts"] });
});

test("open: plans OS launchers, Windows through verified PowerShell Start-Process", () => {
	const url: OpenTarget = { kind: "url", target: "https://example.com/docs", display: "https://example.com/docs" };

	const windows = planOpenCommand(url, "win32", {});
	assert.equal(windows.command, "powershell");
	const script = windows.args.join(" ");
	assert.match(script, /Start-Process -FilePath 'https:\/\/example\.com\/docs'/);
	assert.match(script, /-PassThru/);
	assert.ok(!script.includes("rundll32"));

	assert.deepEqual(planOpenCommand(url, "darwin", {}), { command: "open", args: ["https://example.com/docs"] });
	assert.deepEqual(planOpenCommand(url, "linux", {}), { command: "xdg-open", args: ["https://example.com/docs"] });
	assert.deepEqual(planOpenCommand(url, "linux", { TERMUX_VERSION: "1" }), {
		command: "termux-open-url",
		args: ["https://example.com/docs"],
	});
});

test("open: harvests structured tool results with provenance and trust", () => {
	const branch = [
		{ type: "message", message: { role: "user", content: "compare https://user.example.com/report" } },
		{ type: "message", message: { role: "assistant", content: "fetched https://assistant.example.com/doc" } },
		{
			type: "message",
			message: {
				role: "toolResult",
				content: [{ type: "text", text: "ok" }],
				details: {
					url: "https://tool.example.com/api",
					results: [{ url: "https://tool.example.com/one" }, { url: "https://user.example.com/report" }],
				},
			},
		},
	];

	const targets = harvestTargets(branch, cwd);
	const byTarget = new Map(targets.map((target) => [target.target, target]));

	assert.equal(byTarget.get("https://tool.example.com/api")?.provenance, "tool");
	assert.equal(byTarget.get("https://tool.example.com/one")?.provenance, "tool");
	assert.equal(byTarget.get("https://assistant.example.com/doc")?.provenance, "assistant");
	// The user mentioned this URL first; highest-trust provenance wins the dedupe.
	assert.equal(byTarget.get("https://user.example.com/report")?.provenance, "user");

	assert.equal(requiresConfirmation(byTarget.get("https://tool.example.com/one")!), true);
	assert.equal(requiresConfirmation(byTarget.get("https://assistant.example.com/doc")!), false);
	assert.equal(requiresConfirmation(byTarget.get("https://user.example.com/report")!), false);
	assert.equal(requiresConfirmation({ kind: "url", target: "https://typed.example.com/", display: "" }), false);
	assert.equal(requiresConfirmation({ kind: "file", target: "/repo/README.md", display: "" }), false);
});

test("open: harvests existing repo files and skips missing ones", () => {
	const branch = [
		{ type: "message", message: { role: "user", content: "read README.md and src/missing-thing.ts" } },
		{ type: "message", message: { role: "toolResult", content: [], details: { path: "docs/extensions.md" } } },
	];

	const files = harvestTargets(branch, cwd)
		.filter((target) => target.kind === "file")
		.map((target) => target.target);

	assert.ok(files.some((file) => file.endsWith("/README.md")));
	assert.ok(files.some((file) => file.endsWith("/docs/extensions.md")));
	assert.ok(!files.some((file) => file.includes("missing-thing")));
});

test("open: formats OSC-8 links with sanitized targets", () => {
	assert.equal(osc8Link("docs", "https://example.com/docs"), "\x1b]8;;https://example.com/docs\x1b\\docs\x1b]8;;\x1b\\");

	const injected = osc8Link("x", "https://example.com/\x1b]8;;evil");
	assert.ok(!injected.includes("\x1b]8;;evil"));

	const fileLink = osc8Link("readme", "/repo/README.md");
	assert.match(fileLink, /^\x1b]8;;file:\/\/\/repo\/README\.md\x1b\\readme\x1b]8;;\x1b\\$/);
});
