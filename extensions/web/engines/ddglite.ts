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

export const name = "ddglite" as const;

const FRESHNESS: Record<SearchFreshness, string> = { day: "d", week: "w", month: "m", year: "y" };

export const GOLDEN_HTML = `<html><body><table>
<tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Flite.example.com%2Fstart" class='result-link'>Lite Start</a></td></tr>
<tr><td class='result-snippet'>First lite snippet text.</td></tr>
<tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Flite.example.org%2Fapi" class='result-link'>Lite API</a></td></tr>
<tr><td class='result-snippet'>Second lite snippet text.</td></tr>
</table></body></html>`;

export function buildUrl(query: SearchQuery): string {
	const url = new URL("https://lite.duckduckgo.com/lite/");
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

export const ddgliteEngine: SearchEngine = { name, buildUrl, parse, GOLDEN_HTML, selfTest };
