import {
	ddgLocale,
	parseSearchResults,
	withSearchOperators,
	type EngineSelfTest,
	type SearchEngine,
	type SearchFreshness,
	type SearchQuery,
	type SearchResult,
} from "../web-utils.ts";

export const name = "ddg" as const;

const FRESHNESS: Record<SearchFreshness, string> = { day: "d", week: "w", month: "m", year: "y" };

export const GOLDEN_HTML = `<html><body>
<a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs">Example Docs</a>
<a class="result__snippet" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs">Official documentation for Example.</a>
<a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fguide">Example Guide</a>
<div class="result__snippet">Step-by-step guide to using Example.</div>
</body></html>`;

export function buildUrl(query: SearchQuery): string {
	const url = new URL("https://html.duckduckgo.com/html/");
	url.searchParams.set("q", withSearchOperators(query));
	if (query.freshness) url.searchParams.set("df", FRESHNESS[query.freshness]);
	if (query.lang) url.searchParams.set("kl", ddgLocale(query.lang));
	return url.toString();
}

export function parse(html: string, limit = 6): SearchResult[] {
	return parseSearchResults(html, limit);
}

export function selfTest(html = GOLDEN_HTML): EngineSelfTest {
	const results = parse(html, 5);
	const ok =
		results.length === 2 &&
		results.every((result) => result.title && /^https?:\/\//i.test(result.url) && result.snippet);
	if (ok) return { engine: name, ok: true, count: results.length };
	return { engine: name, ok: false, count: results.length, error: `expected 2 complete results, parsed ${results.length}` };
}

export const ddgEngine: SearchEngine = { name, buildUrl, parse, GOLDEN_HTML, selfTest };
