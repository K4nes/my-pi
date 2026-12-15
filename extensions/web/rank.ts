import type { SearchResult } from "./web-utils.ts";

export interface RankedResult extends SearchResult {
	engines: string[];
	score: number;
}

export interface EngineRun {
	engine: string;
	results: SearchResult[];
}

const TRACKING_PARAMS = new Set([
	"fbclid",
	"gclid",
	"dclid",
	"msclkid",
	"mc_cid",
	"mc_eid",
	"ref_src",
	"ref_url",
	"igshid",
	"yclid",
	"_hsenc",
	"_hsmi",
	"vero_id",
	"wickedid",
]);

function isTrackingParam(key: string): boolean {
	const lower = key.toLowerCase();
	return lower.startsWith("utm_") || TRACKING_PARAMS.has(lower);
}

export function canonicalizeUrl(raw: string): string {
	const trimmed = raw.trim();
	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		return trimmed;
	}
	if (url.hash === "#" || url.hash === "") url.hash = "";
	const params: Array<[string, string]> = [];
	for (const [key, value] of url.searchParams) {
		if (!isTrackingParam(key)) params.push([key, value]);
	}
	params.sort(([leftKey, leftValue], [rightKey, rightValue]) =>
		leftKey === rightKey ? leftValue.localeCompare(rightValue) : leftKey.localeCompare(rightKey),
	);
	const search = new URLSearchParams();
	for (const [key, value] of params) search.append(key, value);
	const encoded = search.toString();
	url.search = encoded ? `?${encoded}` : "";
	if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
		url.pathname = url.pathname.replace(/\/+$/, "") || "/";
	}
	return url.toString();
}

interface Bucket {
	url: string;
	title: string;
	snippet: string;
	engines: string[];
	score: number;
	bestRank: number;
}

export function fuseResults(engineRuns: EngineRun[], maxResults: number, k = 60): RankedResult[] {
	const buckets = new Map<string, Bucket>();
	for (const run of engineRuns) {
		const seenInEngine = new Set<string>();
		let rank = 0;
		for (const result of run.results) {
			const url = canonicalizeUrl(result.url);
			if (!url || seenInEngine.has(url)) continue;
			seenInEngine.add(url);
			const contribution = 1 / (k + rank + 1);
			rank += 1;
			const title = result.title.trim();
			const snippet = result.snippet.trim();
			const existing = buckets.get(url);
			if (!existing) {
				buckets.set(url, {
					url,
					title,
					snippet,
					engines: [run.engine],
					score: contribution,
					bestRank: rank - 1,
				});
				continue;
			}
			if (title && (!existing.title || title.length > existing.title.length)) existing.title = title;
			if (snippet && (!existing.snippet || snippet.length > existing.snippet.length)) existing.snippet = snippet;
			if (!existing.engines.includes(run.engine)) existing.engines.push(run.engine);
			existing.score += contribution;
			existing.bestRank = Math.min(existing.bestRank, rank - 1);
		}
	}
	const ranked = [...buckets.values()].sort((left, right) => {
		if (right.score !== left.score) return right.score - left.score;
		if (right.engines.length !== left.engines.length) return right.engines.length - left.engines.length;
		if (left.bestRank !== right.bestRank) return left.bestRank - right.bestRank;
		return left.url.localeCompare(right.url);
	});
	return ranked.slice(0, Math.max(0, maxResults)).map(({ title, snippet, url, engines, score }) => ({
		title,
		url,
		snippet,
		engines,
		score,
	}));
}
