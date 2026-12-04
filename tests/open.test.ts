import test from "node:test";
import assert from "node:assert/strict";
import { resolveTarget, stripUrlPunctuation } from "../extensions/open/index.ts";

test("open: resolves localhost:port and host:port shorthands", () => {
	const local = resolveTarget("localhost:3000", process.cwd());
	assert.deepEqual(local, { kind: "url", target: "http://localhost:3000/", display: "http://localhost:3000/" });

	const localPath = resolveTarget("localhost:5173/dashboard?tab=1", process.cwd());
	assert.equal(localPath?.target, "http://localhost:5173/dashboard?tab=1");

	const hostPort = resolveTarget("example.com:8080/api", process.cwd());
	assert.equal(hostPort?.target, "https://example.com:8080/api");

	// Unknown schemes still rejected.
	assert.equal(resolveTarget("javascript:alert(1)", process.cwd()), null);
	assert.equal(resolveTarget("mailto:user@example.com", process.cwd()), null);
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
	const readme = resolveTarget("README.md", process.cwd());
	assert.equal(readme?.kind, "file");
	assert.ok(readme?.target.endsWith("/README.md"));
});
