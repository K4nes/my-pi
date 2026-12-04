import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	extractTitle,
	htmlToText,
	isPrivateIp,
	isSupportedContentType,
	parseBingResults,
	parseSearchResults,
	truncateText,
	type SearchResult,
} from "./web-utils.ts";

const USER_AGENT = "pi-dev/1.0 (local coding agent; +https://pi.dev)";
const MAX_BODY = 3 * 1024 * 1024;

async function assertPublicUrl(url: URL): Promise<void> {
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error(`Unsupported URL scheme: ${url.protocol}`);
	}
	if (url.username || url.password) throw new Error("URLs with embedded credentials are not allowed.");
	const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
		throw new Error("Local and private hosts are blocked.");
	}
	if (isIP(host)) {
		if (isPrivateIp(host)) throw new Error("Private and loopback addresses are blocked.");
		return;
	}
	const addresses = await lookup(host, { all: true, verbatim: true });
	if (addresses.length === 0) throw new Error(`Could not resolve ${host}.`);
	if (addresses.some((entry) => isPrivateIp(entry.address))) {
		throw new Error("Host resolves to a private or loopback address.");
	}
}

async function fetchPublic(
	url: URL,
	signal: AbortSignal | undefined,
	accept: string,
): Promise<{ response: Response; finalUrl: URL }> {
	const timeout = AbortSignal.timeout(20_000);
	const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
	let current = url;
	for (let redirects = 0; redirects <= 4; redirects++) {
		await assertPublicUrl(current);
		const response = await fetch(current, {
			redirect: "manual",
			signal: combined,
			headers: {
				"user-agent": USER_AGENT,
				accept,
				"accept-language": "en-US,en;q=0.8",
			},
		});
		if (response.status >= 300 && response.status < 400) {
			const location = response.headers.get("location");
			await response.body?.cancel();
			if (!location) throw new Error(`Redirect ${response.status} without a location.`);
			current = new URL(location, current);
			continue;
		}
		return { response, finalUrl: current };
	}
	throw new Error("Too many redirects.");
}

function decoderFor(contentType: string): TextDecoder {
	const match = /;\s*charset=([^\s;]+)/i.exec(contentType);
	const charset = match?.[1]?.replace(/^["']|["']$/g, "");
	if (charset) {
		try {
			return new TextDecoder(charset, { fatal: false });
		} catch {
			// Unsupported label; fall back to UTF-8.
		}
	}
	return new TextDecoder("utf-8", { fatal: false });
}

async function readBody(response: Response): Promise<{ text: string; contentType: string }> {
	const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
	const length = Number(response.headers.get("content-length") ?? 0);
	if (length > MAX_BODY) {
		await response.body?.cancel();
		throw new Error(`Response is too large (${length} bytes; limit ${MAX_BODY}).`);
	}
	if (!response.body) return { text: "", contentType };

	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > MAX_BODY) {
			await reader.cancel();
			throw new Error(`Response is too large (over ${MAX_BODY} bytes).`);
		}
		chunks.push(value);
	}
	const buffer = Buffer.concat(chunks);
	return { text: decoderFor(contentType).decode(buffer), contentType };
}

async function search(query: string, maxResults: number, signal: AbortSignal | undefined): Promise<SearchResult[]> {
	const attempts = [
		{
			url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
			parse: parseSearchResults,
		},
		{
			url: `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`,
			parse: parseSearchResults,
		},
		{
			url: `https://www.bing.com/search?q=${encodeURIComponent(query)}&count=${maxResults}`,
			parse: parseBingResults,
		},
	];
	for (const attempt of attempts) {
		if (signal?.aborted) throw new Error("Search aborted.");
		try {
			const { response } = await fetchPublic(new URL(attempt.url), signal, "text/html,application/xhtml+xml");
			if (!response.ok) {
				await response.body?.cancel();
				continue;
			}
			const { text } = await readBody(response);
			const results = attempt.parse(text, maxResults);
			if (results.length > 0) return results;
		} catch (error) {
			if (signal?.aborted) throw error;
			// Try the next endpoint; the caller reports a single failure.
		}
	}
	return [];
}

export default function web(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "web_fetch",
		label: "Web fetch",
		description:
			"Fetch a public HTTP(S) URL and return readable text. Blocks localhost, private networks, credentials in URLs, and responses over 3 MB.",
		promptSnippet: "Fetch a public URL and convert it to readable text",
		promptGuidelines: [
			"Use web_fetch for documentation or a known URL; use web_search when the URL is unknown.",
			"Do not fetch private, localhost, or authenticated URLs; the tool blocks them.",
		],
		parameters: Type.Object({
			url: Type.String({ description: "Public http(s) URL" }),
			max_chars: Type.Optional(
				Type.Number({ description: "Maximum characters to return, 1000-30000 (default 8000)", minimum: 1_000, maximum: 30_000 }),
			),
		}),
		async execute(_toolCallId, params, signal) {
			let url: URL;
			try {
				url = new URL(params.url.trim());
			} catch {
				throw new Error(`Invalid URL: ${params.url}`);
			}
			const maxChars = Math.round(params.max_chars ?? 8_000);
			const { response, finalUrl } = await fetchPublic(
				url,
				signal,
				"text/html,application/xhtml+xml,text/plain,application/json,application/xml;q=0.9,*/*;q=0.5",
			);
			const headerContentType = response.headers.get("content-type")?.toLowerCase() ?? "";
			if (!isSupportedContentType(headerContentType)) {
				await response.body?.cancel();
				throw new Error(`Unsupported content type: ${headerContentType.split(";")[0]}`);
			}
			const { text: raw, contentType } = await readBody(response);
			const isMarkup = /html|xml/.test(contentType) || /<html[\s>]/i.test(raw.slice(0, 1_000));
			const title = isMarkup ? extractTitle(raw) : "";
			const text = isMarkup ? htmlToText(raw) : raw;
			if (!response.ok) {
				throw new Error(`HTTP ${response.status} ${response.statusText} from ${finalUrl.href}\n\n${truncateText(text, 2_000)}`);
			}
			const header = `${title || finalUrl.hostname}\n${finalUrl.href}\n\n`;
			const body = truncateText(text, maxChars);
			return {
				content: [{ type: "text", text: header + body }],
				details: {
					url: finalUrl.href,
					status: response.status,
					contentType,
					title,
					characters: body.length,
				},
			};
		},
	});

	pi.registerTool({
		name: "web_search",
		label: "Web search",
		description:
			"Search the public web through DuckDuckGo HTML with a Bing fallback; return titles, URLs, and snippets. Network required.",
		promptSnippet: "Search the web and return result titles, URLs, and snippets",
		promptGuidelines: [
			"Use web_search when you need current external documentation or facts absent from the repository.",
			"Prefer official documentation and primary sources; follow up with web_fetch on the best result.",
		],
		parameters: Type.Object({
			query: Type.String({ description: "Search query" }),
			max_results: Type.Optional(
				Type.Number({ description: "1-10 results, default 5", minimum: 1, maximum: 10 }),
			),
		}),
		async execute(_toolCallId, params, signal) {
			const query = params.query.trim();
			if (!query) throw new Error("Query is empty.");
			const maxResults = Math.round(params.max_results ?? 5);
			const results = await search(query, maxResults, signal);
			if (results.length === 0) {
				return {
					content: [
						{
							type: "text",
							text: `No results for "${query}". The search endpoint may be rate-limiting; use web_fetch with a known URL.`,
						},
					],
					details: { query, results: [] },
				};
			}
			const text = results
				.map((result, index) => `${index + 1}. ${result.title}\n   ${result.url}${result.snippet ? `\n   ${result.snippet}` : ""}`)
				.join("\n\n");
			return {
				content: [{ type: "text", text: `Results for "${query}":\n\n${text}` }],
				details: { query, results },
			};
		},
	});
}
