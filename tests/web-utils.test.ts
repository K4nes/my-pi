import test from "node:test";
import assert from "node:assert/strict";
import {
	htmlToText,
	isPrivateIp,
	isSupportedContentType,
	parseBingResults,
	parseSearchResults,
} from "../extensions/web/web-utils.ts";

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
