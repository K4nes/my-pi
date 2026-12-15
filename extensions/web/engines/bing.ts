import {
	parseBingResults,
	withSearchOperators,
	type EngineSelfTest,
	type SearchEngine,
	type SearchFreshness,
	type SearchQuery,
	type SearchResult,
} from "../web-utils.ts";

export const name = "bing" as const;

const FRESHNESS: Record<SearchFreshness, string> = {
	day: "+filterui:age-lt1440",
	week: "+filterui:age-lt10080",
	month: "+filterui:age-lt43200",
	year: "+filterui:age-lt525600",
};

export const GOLDEN_HTML = `<html><body><ol>
<li class="b_algo">
<h2><a href="https://www.bing.com/ck/a?u=a1aHR0cHM6Ly9kb2NzLmV4YW1wbGUuY29tL3JlZmVyZW5jZQ&amp;ntb=1">Bing Docs</a></h2>
<div class="b_caption"><p>Reference documentation from Bing.</p></div>
</li>
<li class="b_algo">
<h2><a href="https://example.org/bing-guide">Bing Guide</a></h2>
<p>Guide snippet from Bing.</p>
</li>
</ol></body></html>`;

export function buildUrl(query: SearchQuery): string {
	const url = new URL("https://www.bing.com/search");
	url.searchParams.set("q", withSearchOperators(query));
	if (query.freshness) url.searchParams.set("qft", FRESHNESS[query.freshness]);
	if (query.lang) url.searchParams.set("setlang", query.lang.trim().toLowerCase());
	return url.toString();
}

export function parse(html: string, limit = 6): SearchResult[] {
	return parseBingResults(html, limit);
}

export function selfTest(html = GOLDEN_HTML): EngineSelfTest {
	const results = parse(html, 5);
	const ok =
		results.length === 2 &&
		results.every((result) => result.title && /^https?:\/\//i.test(result.url) && result.snippet);
	if (ok) return { engine: name, ok: true, count: results.length };
	return { engine: name, ok: false, count: results.length, error: `expected 2 complete results, parsed ${results.length}` };
}

export const bingEngine: SearchEngine = { name, buildUrl, parse, GOLDEN_HTML, selfTest };
