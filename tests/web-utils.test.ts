import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cacheDir, createWebCache } from "../extensions/web/cache.ts";
import { createPinnedLookup, fetchPublic, loadDocument, resolvePublicAddress } from "../extensions/web/index.ts";
import {
	decodeBytes,
	extractHtml,
	htmlToText,
	isPrivateIp,
	isSupportedContentType,
	parseBingResults,
	parseSearchResults,
	sniffCharset,
} from "../extensions/web/web-utils.ts";

function bytes(...values: Array<number[] | Buffer | string>): Uint8Array {
	return new Uint8Array(Buffer.concat(values.map((value) => Buffer.from(value))));
}

test("web-utils: isSupportedContentType allows structured JSON/XML and rejects binaries", () => {
	assert.equal(isSupportedContentType("text/html; charset=utf-8"), true);
	assert.equal(isSupportedContentType("application/json"), true);
	assert.equal(isSupportedContentType("application/ld+json"), true);
	assert.equal(isSupportedContentType("application/rss+xml"), true);
	assert.equal(isSupportedContentType("application/problem+json; charset=utf-8"), true);
	assert.equal(isSupportedContentType("application/pdf"), false);
	assert.equal(isSupportedContentType("image/png"), false);
	assert.equal(isSupportedContentType("application/zip"), false);
});

test("web-utils: htmlToText preserves indentation inside <pre> blocks", () => {
	const html = `<p>Example:</p><pre><code>function hi() {\n  return 42;\n}</code></pre>`;
	const text = htmlToText(html);
	assert.ok(text.includes("  return 42;"), `expected preserved indentation, got:\n${text}`);
});

test("web-utils: extraction renders headings, GFM tables, lists, links, and code", () => {
	const html = `<h1>Title</h1>
<p>Intro <a href="/docs">link</a> text.</p>
<ul><li>One</li><li>Two</li></ul>
<ol><li>First</li><li>Second</li></ol>
<table><tr><th>Name</th><th>Value</th></tr><tr><td>a</td><td>b</td></tr></table>
<pre><code>line 1
    indented</code></pre>
<script>var secret = 1;</script>`;
	const text = htmlToText(html);
	assert.match(text, /^# Title$/m);
	assert.ok(text.includes("Intro [link](/docs) text."), text);
	assert.match(text, /^- One$/m);
	assert.match(text, /^- Two$/m);
	assert.match(text, /^1\. First$/m);
	assert.match(text, /^2\. Second$/m);
	assert.match(text, /^\| Name \| Value \|$/m);
	assert.match(text, /^\| --- \| --- \|$/m);
	assert.match(text, /^\| a \| b \|$/m);
	assert.ok(text.includes("    indented"), text);
	assert.ok(!text.includes("secret"), text);
});

test("web-utils: section code and links extract separately", () => {
	const html = `<p>Body</p><pre><code>const a = 1;</code></pre><a href="https://a.test/1">A</a><a href="https://a.test/1">A again</a><a href="https://b.test/2">B</a>`;
	assert.equal(extractHtml(html, "code"), "```\nconst a = 1;\n```");
	assert.equal(extractHtml(html, "links"), "[A](https://a.test/1)\n[B](https://b.test/2)");
});

test("web-utils: link targets resolve against the page URL", () => {
	assert.ok(htmlToText(`<a href="../guide">Guide</a>`).includes("[Guide](../guide)"));
	assert.equal(
		extractHtml(`<a href="../guide">Guide</a>`, "links", "https://docs.test/api/v1"),
		"[Guide](https://docs.test/guide)",
	);
});

test("web-utils: literal NUL sentinel text survives extraction", () => {
	const text = htmlToText(`<p>before \u0000PRE_0\u0000 after</p>`);
	assert.equal(text, "before \u0000PRE_0\u0000 after");
});

test("web-utils: 1.2 MB of unclosed script and pre tags extracts in under 50 ms", () => {
	extractHtml("<p>warm up the tokenizer</p>");
	const scripts = "<script>".repeat(150_000);
	const pres = "<pre>".repeat(150_000);
	assert.equal(scripts.length, 1_200_000);

	// Best of three: a parallel test file or a GC pause can steal one slice, not all three.
	const best = (html: string) => {
		let fastest = Number.POSITIVE_INFINITY;
		for (let attempt = 0; attempt < 3; attempt++) {
			const started = performance.now();
			assert.equal(extractHtml(html), "");
			fastest = Math.min(fastest, performance.now() - started);
		}
		return fastest;
	};

	const scriptMs = best(scripts);
	const preMs = best(pres);
	assert.ok(scriptMs < 50, `unclosed <script> scan took ${scriptMs.toFixed(1)} ms`);
	assert.ok(preMs < 50, `unclosed <pre> scan took ${preMs.toFixed(1)} ms`);
});

test("web-utils: charset sniffing prefers BOM, XML declaration, meta tag, then HTTP header", () => {
	assert.equal(sniffCharset(bytes([0xef, 0xbb, 0xbf], "<p>hi</p>")), "utf-8");
	assert.equal(sniffCharset(bytes([0xff, 0xfe], Buffer.from("hi", "utf16le"))), "utf-16le");
	assert.equal(sniffCharset(bytes([0xfe, 0xff], Buffer.from("hi", "utf16le"))), "utf-16be");
	assert.equal(sniffCharset(bytes(`<?xml version="1.0" encoding="ISO-8859-1"?><a/>`)), "iso-8859-1");
	assert.equal(sniffCharset(bytes(`<html><head><meta charset="iso-8859-1"></head>`)), "iso-8859-1");
	assert.equal(
		sniffCharset(bytes(`<meta http-equiv="content-type" content="text/html; charset=windows-1252">`), "text/html"),
		"windows-1252",
	);
	assert.equal(sniffCharset(bytes("<p>hi</p>"), "text/html; charset=windows-1252"), "windows-1252");
	assert.equal(sniffCharset(bytes("<p>hi</p>")), "utf-8");
	assert.equal(sniffCharset(bytes(`<meta charset="x-not-a-charset">`)), "utf-8");
});

test("web-utils: decodeBytes honours a latin1 meta charset and falls back to UTF-8", () => {
	const latin1 = bytes(`<meta charset="iso-8859-1"><p>caf`, [0xe9], `</p>`);
	assert.equal(decodeBytes(latin1, "text/html").includes("caf\u00e9"), true);
	assert.equal(decodeBytes(bytes("<p>naïve — dash</p>"), "text/html"), "<p>naïve — dash</p>");
});

test("web-utils: parseBingResults handles nested sitelink <li> items without truncating snippets", () => {
	const html = `
		<ol>
			<li class="b_algo">
				<h2><a href="https://example.com/docs">Example Docs</a></h2>
				<ul class="b_sitelinks"><li><a href="https://example.com/a">Sub A</a></li></ul>
				<div class="b_caption"><p>Full snippet after nested sitelinks.</p></div>
			</li>
			<li class="b_algo">
				<h2><a href='https://example.org/guide'>Second Result</a></h2>
				<p>Second snippet.</p>
			</li>
		</ol>
	`;
	const results = parseBingResults(html, 5);
	assert.equal(results.length, 2);
	assert.equal(results[0].url, "https://example.com/docs");
	assert.equal(results[0].snippet, "Full snippet after nested sitelinks.");
	assert.equal(results[1].url, "https://example.org/guide");
	assert.equal(results[1].snippet, "Second snippet.");
});

test("web-utils: parseSearchResults deduplicates URLs without losing snippets", () => {
	const html = `
		<a class="result__a" href="https://example.com/a">Title A</a>
		<a class="result__a" href="https://example.com/a">Duplicate A</a>
		<div class="result__snippet">Snippet for A</div>
	`;
	const results = parseSearchResults(html, 5);
	assert.equal(results.length, 1);
	assert.equal(results[0].snippet, "Snippet for A");
});

test("web-utils: isPrivateIp blocks private, loopback, multicast, broadcast, 6to4, and Teredo", () => {
	assert.equal(isPrivateIp("127.0.0.1"), true);
	assert.equal(isPrivateIp("10.0.0.1"), true);
	assert.equal(isPrivateIp("224.0.0.1"), true);
	assert.equal(isPrivateIp("255.255.255.255"), true);
	assert.equal(isPrivateIp("::1"), true);
	assert.equal(isPrivateIp("::ffff:127.0.0.1"), true);
	assert.equal(isPrivateIp("2002:7f00:1::"), true);
	assert.equal(isPrivateIp("2001:db8::1"), true);
	assert.equal(isPrivateIp("1.1.1.1"), false);
	assert.equal(isPrivateIp("2606:4700:4700::1111"), false);
});

test("web: the resolver runs once and the pinned lookup never re-queries DNS", async () => {
	let calls = 0;
	const rebinding = async () => {
		calls += 1;
		return calls === 1 ? [{ address: "93.184.216.34", family: 4 }] : [{ address: "127.0.0.1", family: 4 }];
	};
	const pin = await resolvePublicAddress(new URL("http://rebind.example/"), rebinding);
	assert.deepEqual(pin, { address: "93.184.216.34", family: 4 });
	assert.equal(calls, 1);

	const lookup = createPinnedLookup(pin);
	const single = await new Promise<{ address: string; family: number }>((done, fail) => {
		lookup("rebind.example", {}, (error, address, family) => {
			if (error) fail(error);
			else done({ address: String(address), family: Number(family) });
		});
	});
	assert.deepEqual(single, { address: "93.184.216.34", family: 4 });

	const all = await new Promise<unknown>((done, fail) => {
		lookup("rebind.example", { all: true }, (error, addresses) => {
			if (error) fail(error);
			else done(addresses);
		});
	});
	assert.deepEqual(all, [{ address: "93.184.216.34", family: 4 }]);
	assert.equal(calls, 1, "pinned transport must not resolve again");
});

test("web: a host resolving to loopback is rejected before any connection", async () => {
	let connections = 0;
	const server = createServer((_request, response) => {
		connections += 1;
		response.end("secret");
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const { port } = server.address() as AddressInfo;
	try {
		await assert.rejects(
			fetchPublic(new URL(`http://rebind.example:${port}/`), {
				resolve: async () => [{ address: "127.0.0.1", family: 4 }],
			}),
			/private or loopback/,
		);
		assert.equal(connections, 0);
	} finally {
		await new Promise<void>((done) => server.close(() => done()));
	}
});

test("web: private, credentialed, and non-http URLs are rejected", async () => {
	const resolve = async () => [{ address: "93.184.216.34", family: 4 }];
	await assert.rejects(resolvePublicAddress(new URL("http://127.0.0.1/"), resolve), /Private and loopback/);
	await assert.rejects(resolvePublicAddress(new URL("http://localhost/"), resolve), /Local and private/);
	const credentialed = new URL("http://a.test/");
	credentialed.username = "user";
	credentialed.password = "secret";
	await assert.rejects(resolvePublicAddress(credentialed, resolve), /credentials/);
	await assert.rejects(resolvePublicAddress(new URL("ftp://a.test/"), resolve), /Unsupported URL scheme/);
	await assert.rejects(resolvePublicAddress(new URL("http://a.test/"), async () => []), /Could not resolve/);
});

test("web: cache revalidates with 304 and returns the stored body without a network body", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-web-cache-"));
	try {
		const cache = createWebCache({ dir });
		cache.put({
			url: "https://cache.test/page",
			etag: '"v1"',
			lastModified: "Wed, 21 Oct 2015 07:28:00 GMT",
			contentType: "text/html; charset=utf-8",
			body: "<p>cached body</p>",
		});

		const captured: { headers?: Record<string, string> } = {};
		const document = await loadDocument(new URL("https://cache.test/page"), {
			cache,
			resolve: async () => [{ address: "93.184.216.34", family: 4 }],
			send: async (_url, _pin, options) => {
				captured.headers = options.headers;
				return { status: 304, statusText: "Not Modified", headers: {}, body: Buffer.alloc(0) };
			},
		});

		assert.equal(captured.headers?.["if-none-match"], '"v1"');
		assert.equal(captured.headers?.["if-modified-since"], "Wed, 21 Oct 2015 07:28:00 GMT");
		assert.equal(document.text, "<p>cached body</p>");
		assert.equal(document.fromCache, true);
		assert.equal(document.status, 200);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("web: cache stores atomically and evicts the least recently used entry", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-web-cache-"));
	try {
		const write = (cache: ReturnType<typeof createWebCache>, url: string, body: string) =>
			cache.put({ url, etag: "", lastModified: "", contentType: "text/html", body });
		const cache = createWebCache({ dir, maxEntries: 2 });
		write(cache, "https://a.test/", "page a");
		write(cache, "https://b.test/", "page b");
		assert.equal(readdirSync(dir).filter((name) => name.endsWith(".tmp")).length, 0);

		assert.equal(cache.get("https://a.test/")?.body, "page a");
		write(cache, "https://c.test/", "page c");

		assert.equal(cache.get("https://b.test/"), undefined);
		assert.equal(cache.get("https://a.test/")?.body, "page a");
		assert.equal(cache.get("https://c.test/")?.body, "page c");
		assert.equal(readdirSync(dir).filter((name) => name.endsWith(".tmp")).length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("web: cache honours a byte budget", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-web-cache-"));
	try {
		const cache = createWebCache({ dir, maxEntries: 10, maxBytes: 1_000 });
		cache.put({ url: "https://a.test/", etag: "", lastModified: "", contentType: "", body: "x".repeat(600) });
		cache.put({ url: "https://b.test/", etag: "", lastModified: "", contentType: "", body: "y".repeat(600) });
		assert.equal(cache.get("https://b.test/")?.body.length, 600);
		assert.equal(cache.get("https://a.test/"), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("web: cache dir follows PI_CODING_AGENT_DIR", () => {
	const previous = process.env.PI_CODING_AGENT_DIR;
	try {
		process.env.PI_CODING_AGENT_DIR = join(tmpdir(), "pi-agent-home");
		assert.equal(cacheDir(), join(tmpdir(), "pi-agent-home", "web-cache"));
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	}
});
