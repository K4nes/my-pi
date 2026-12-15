import { lookup as dnsLookup } from "node:dns/promises";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { cacheDir, createWebCache, type WebCache } from "./cache.ts";
import { bingEngine } from "./engines/bing.ts";
import { ddgEngine } from "./engines/ddg.ts";
import { ddgliteEngine } from "./engines/ddglite.ts";
import { fuseResults, type RankedResult } from "./rank.ts";
import { decodeBytes, extractHtml, extractTitle, isPrivateIp, isSupportedContentType } from "./web-utils.ts";
import {
	truncateText,
	type SearchEngine,
	type SearchEngineName,
	type SearchQuery,
	type SearchResult,
} from "./web-utils.ts";

const USER_AGENT = "pi-dev/1.0 (local coding agent; +https://pi.dev)";
const MAX_BODY = 3 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const MAX_BATCH_URLS = 10;
const BATCH_CONCURRENCY = 4;
const DOCUMENT_ACCEPT =
	"text/html,application/xhtml+xml,text/plain,application/json,application/xml;q=0.9,*/*;q=0.5";
const SEARCH_ACCEPT = "text/html,application/xhtml+xml";
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

export const ENGINE_DEADLINE_MS = 6_000;
const SEARCH_ENGINES: SearchEngine[] = [ddgEngine, ddgliteEngine, bingEngine];

export interface ResolvedAddress {
	address: string;
	family: number;
}

export type ResolveHost = (host: string) => Promise<ResolvedAddress[]>;

export interface RawResponse {
	status: number;
	statusText: string;
	headers: IncomingHttpHeaders;
	body: Buffer;
}

export interface PublicResponse extends RawResponse {
	finalUrl: URL;
}

export interface SendOptions {
	headers: Record<string, string>;
	signal: AbortSignal;
}

export type SendRequest = (url: URL, pin: ResolvedAddress, options: SendOptions) => Promise<RawResponse>;

export interface FetchOptions {
	signal?: AbortSignal;
	accept?: string;
	headers?: Record<string, string>;
	resolve?: ResolveHost;
	send?: SendRequest;
}

export interface LoadOptions extends FetchOptions {
	cache?: WebCache;
}

export interface LoadedDocument {
	status: number;
	contentType: string;
	text: string;
	finalUrl: URL;
	fromCache: boolean;
}

type DnsCallback = (error: Error | null, address?: string | ResolvedAddress[], family?: number) => void;

export type PinnedLookup = (
	hostname: string,
	options: { all?: boolean } | DnsCallback,
	callback?: DnsCallback,
) => void;

async function defaultResolve(host: string): Promise<ResolvedAddress[]> {
	const addresses = await dnsLookup(host, { all: true, verbatim: true });
	return addresses.map((entry) => ({ address: entry.address, family: entry.family }));
}

/**
 * Resolve once and pin the address the connection must use, so a second lookup
 * during connect cannot swap in a private address.
 */
export async function resolvePublicAddress(url: URL, resolve: ResolveHost = defaultResolve): Promise<ResolvedAddress> {
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error(`Unsupported URL scheme: ${url.protocol}`);
	}
	if (url.username || url.password) throw new Error("URLs with embedded credentials are not allowed.");
	const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
		throw new Error("Local and private hosts are blocked.");
	}
	const literal = isIP(host);
	if (literal) {
		if (isPrivateIp(host)) throw new Error("Private and loopback addresses are blocked.");
		return { address: host, family: literal };
	}
	const addresses = await resolve(host);
	if (addresses.length === 0) throw new Error(`Could not resolve ${host}.`);
	if (addresses.some((entry) => isPrivateIp(entry.address))) {
		throw new Error("Host resolves to a private or loopback address.");
	}
	return addresses.find((entry) => entry.family === 4) ?? addresses[0];
}

export function createPinnedLookup(pin: ResolvedAddress): PinnedLookup {
	return (_hostname, options, callback) => {
		const done = typeof options === "function" ? options : callback;
		const wantsAll = typeof options === "object" && options !== null && options.all === true;
		if (!done) return;
		setImmediate(() => {
			if (wantsAll) done(null, [{ address: pin.address, family: pin.family }]);
			else done(null, pin.address, pin.family);
		});
	};
}

function tooLarge(): Error {
	return new Error(`Response is too large (limit ${MAX_BODY} bytes).`);
}

function decompressorFor(encoding: string) {
	if (encoding === "gzip" || encoding === "x-gzip") return createGunzip();
	if (encoding === "deflate") return createInflate();
	if (encoding === "br") return createBrotliDecompress();
	return null;
}

async function readBody(response: IncomingMessage): Promise<Buffer> {
	const declared = Number(response.headers["content-length"] ?? 0);
	if (declared > MAX_BODY) {
		response.destroy();
		throw tooLarge();
	}

	const decompressor = decompressorFor(String(response.headers["content-encoding"] ?? "").toLowerCase().trim());
	const chunks: Buffer[] = [];
	let received = 0;
	let decoded = 0;
	// Both caps matter: compressed bytes bound the download, decoded bytes bound a zip bomb.
	const meter = new Transform({
		transform(chunk: Buffer, _encoding, done) {
			received += chunk.length;
			if (received > MAX_BODY) {
				done(tooLarge());
				return;
			}
			done(null, chunk);
		},
	});
	const sink = new Writable({
		write(chunk: Buffer, _encoding, done) {
			decoded += chunk.length;
			if (decoded > MAX_BODY) {
				done(tooLarge());
				return;
			}
			chunks.push(chunk);
			done();
		},
	});

	if (decompressor) await pipeline(response, meter, decompressor, sink);
	else await pipeline(response, meter, sink);
	return Buffer.concat(chunks);
}

function requestHeaders(url: URL, options: FetchOptions): Record<string, string> {
	return {
		host: url.host,
		"user-agent": USER_AGENT,
		accept: options.accept ?? DOCUMENT_ACCEPT,
		"accept-language": "en-US,en;q=0.8",
		"accept-encoding": "gzip, deflate, br",
		...options.headers,
	};
}

async function defaultSend(url: URL, pin: ResolvedAddress, options: SendOptions): Promise<RawResponse> {
	const secure = url.protocol === "https:";
	const hostname = url.hostname.replace(/^\[|\]$/g, "");
	const request = (secure ? httpsRequest : httpRequest)({
		method: "GET",
		hostname,
		port: url.port || (secure ? 443 : 80),
		path: `${url.pathname}${url.search}`,
		headers: options.headers,
		lookup: createPinnedLookup(pin),
		servername: secure && !isIP(hostname) ? hostname : undefined,
		signal: options.signal,
	});

	return new Promise((settle, fail) => {
		request.on("error", fail);
		request.on("response", (response) => {
			const status = response.statusCode ?? 0;
			const headers = response.headers;
			if (status < 200 || status >= 300) {
				response.resume();
				settle({ status, statusText: response.statusMessage ?? "", headers, body: Buffer.alloc(0) });
				return;
			}
			readBody(response).then(
				(body) => settle({ status, statusText: response.statusMessage ?? "", headers, body }),
				(error) => {
					request.destroy();
					fail(error);
				},
			);
		});
		request.end();
	});
}

export async function fetchPublic(url: URL, options: FetchOptions = {}): Promise<PublicResponse> {
	const timeout = AbortSignal.timeout(20_000);
	const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
	const resolve = options.resolve ?? defaultResolve;
	const send = options.send ?? defaultSend;
	let current = url;

	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const pin = await resolvePublicAddress(current, resolve);
		const response = await send(current, pin, { headers: requestHeaders(current, options), signal });
		const location = response.headers.location;
		if (REDIRECT_STATUS.has(response.status) && location) {
			current = new URL(location, current);
			continue;
		}
		if (response.status >= 300 && response.status < 400 && response.status !== 304) {
			throw new Error(`Redirect ${response.status} without a location.`);
		}
		return { ...response, finalUrl: current };
	}
	throw new Error("Too many redirects.");
}

/** Transport plus decode, with conditional revalidation against the disk cache. */
export async function loadDocument(url: URL, options: LoadOptions = {}): Promise<LoadedDocument> {
	const cache = options.cache;
	const cached = cache?.get(url.href);
	const headers: Record<string, string> = { ...options.headers };
	if (cached?.etag) headers["if-none-match"] = cached.etag;
	if (cached?.lastModified) headers["if-modified-since"] = cached.lastModified;

	const response = await fetchPublic(url, { ...options, headers });
	const contentType = String(response.headers["content-type"] ?? "").toLowerCase();
	if (response.status === 304 && cached) {
		return { status: 200, contentType: cached.contentType || contentType, text: cached.body, finalUrl: url, fromCache: true };
	}
	if (!isSupportedContentType(contentType)) {
		throw new Error(`Unsupported content type: ${contentType.split(";")[0]}`);
	}
	const text = decodeBytes(response.body, contentType);
	if (response.status === 200 && text && cache) {
		cache.put({
			url: url.href,
			etag: String(response.headers.etag ?? ""),
			lastModified: String(response.headers["last-modified"] ?? ""),
			contentType,
			body: text,
		});
	}
	return { status: response.status, contentType, text, finalUrl: response.finalUrl, fromCache: false };
}

function parseUrl(value: string): URL {
	try {
		return new URL(value.trim());
	} catch {
		throw new Error(`Invalid URL: ${value}`);
	}
}

function isMarkup(contentType: string, text: string): boolean {
	return /html|xml/.test(contentType) || /<html[\s>]/i.test(text.slice(0, 1_000));
}

interface FetchedPage {
	title: string;
	body: string;
}

function renderPage(document: LoadedDocument, section: "main" | "code" | "links", maxChars: number): FetchedPage {
	const markup = isMarkup(document.contentType, document.text);
	if (!markup) return { title: "", body: truncateText(document.text, maxChars) };
	const title = extractTitle(document.text);
	const text = extractHtml(document.text, section, document.finalUrl.href);
	return { title, body: truncateText(text || "(no readable text extracted)", maxChars) };
}

function failureMessage(document: LoadedDocument): string {
	const body = document.text.trim();
	return `HTTP ${document.status} from ${document.finalUrl.href}${body ? `\n\n${truncateText(body, 2_000)}` : ""}`;
}

async function mapLimit<T, R>(items: T[], limit: number, run: (item: T, index: number) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	let cursor = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (cursor < items.length) {
			const index = cursor;
			cursor += 1;
			results[index] = await run(items[index], index);
		}
	});
	await Promise.all(workers);
	return results;
}

export type EngineFailureKind = "network" | "http" | "timeout" | "parsed-0";

export interface SearchPageResponse {
	status: number;
	contentType?: string;
	text: string;
}

export type FetchSearchPage = (url: URL, signal: AbortSignal) => Promise<SearchPageResponse>;

export interface EngineSuccess {
	engine: SearchEngineName;
	ok: true;
	results: SearchResult[];
	durationMs: number;
}

export interface EngineFailure {
	engine: SearchEngineName;
	ok: false;
	kind: EngineFailureKind;
	status?: number;
	error: string;
	durationMs: number;
}

export type EngineOutcome = EngineSuccess | EngineFailure;

export interface RunParallelSearchOptions {
	fetchPage?: FetchSearchPage;
	maxResults?: number;
	signal?: AbortSignal;
	engineDeadlineMs?: number;
	engines?: SearchEngine[];
	now?: () => number;
}

export interface ParallelSearchRun {
	results: RankedResult[];
	outcomes: EngineOutcome[];
}

async function defaultFetchPage(url: URL, signal: AbortSignal): Promise<SearchPageResponse> {
	const response = await fetchPublic(url, { signal, accept: SEARCH_ACCEPT });
	const contentType = String(response.headers["content-type"] ?? "");
	return { status: response.status, contentType, text: decodeBytes(response.body, contentType) };
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

async function runEngine(
	engine: SearchEngine,
	query: SearchQuery,
	fetchPage: FetchSearchPage,
	parentSignal: AbortSignal | undefined,
	deadlineMs: number,
	maxResults: number,
	clock: () => number,
): Promise<EngineOutcome> {
	const started = clock();
	const controller = new AbortController();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort(new Error(`timeout after ${deadlineMs}ms`));
	}, deadlineMs);
	const onParentAbort = () => controller.abort(parentSignal?.reason ?? new Error("aborted"));
	if (parentSignal) {
		if (parentSignal.aborted) controller.abort(parentSignal.reason);
		else parentSignal.addEventListener("abort", onParentAbort, { once: true });
	}
	const duration = () => Math.max(0, Math.round(clock() - started));
	try {
		const url = new URL(engine.buildUrl(query));
		const response = await raceAbort(fetchPage(url, controller.signal), controller.signal);
		if (response.status < 200 || response.status >= 300) {
			return {
				engine: engine.name,
				ok: false,
				kind: "http",
				status: response.status,
				error: `HTTP ${response.status}`,
				durationMs: duration(),
			};
		}
		const results = engine.parse(response.text, maxResults);
		if (results.length === 0) {
			return {
				engine: engine.name,
				ok: false,
				kind: "parsed-0",
				error: "no results parsed",
				durationMs: duration(),
			};
		}
		return { engine: engine.name, ok: true, results, durationMs: duration() };
	} catch (error) {
		if (parentSignal?.aborted) throw error instanceof Error ? error : new Error(String(error));
		const message = error instanceof Error ? error.message : String(error);
		return {
			engine: engine.name,
			ok: false,
			kind: timedOut ? "timeout" : "network",
			error: message,
			durationMs: duration(),
		};
	} finally {
		clearTimeout(timer);
		parentSignal?.removeEventListener("abort", onParentAbort);
	}
}

export async function runParallelSearch(
	input: string | SearchQuery,
	options: RunParallelSearchOptions = {},
): Promise<ParallelSearchRun> {
	const query: SearchQuery = typeof input === "string" ? { query: input } : input;
	const engines = options.engines ?? SEARCH_ENGINES;
	const fetchPage = options.fetchPage ?? defaultFetchPage;
	const maxResults = options.maxResults ?? 5;
	const deadlineMs = options.engineDeadlineMs ?? ENGINE_DEADLINE_MS;
	const clock = options.now ?? (() => performance.now());
	const settled = await Promise.allSettled(
		engines.map((engine) => runEngine(engine, query, fetchPage, options.signal, deadlineMs, maxResults, clock)),
	);
	if (options.signal?.aborted) throw new Error("Search aborted.");
	const outcomes: EngineOutcome[] = settled.map((entry, index) => {
		if (entry.status === "fulfilled") return entry.value;
		return {
			engine: engines[index].name,
			ok: false,
			kind: "network",
			error: entry.reason instanceof Error ? entry.reason.message : String(entry.reason),
			durationMs: 0,
		};
	});
	const runs = outcomes
		.filter((outcome): outcome is EngineSuccess => outcome.ok)
		.map((outcome) => ({ engine: outcome.engine, results: outcome.results }));
	return { results: fuseResults(runs, maxResults), outcomes };
}

export function formatEngineFailure(outcome: EngineFailure): string {
	if (outcome.kind === "http") return `http ${outcome.status ?? 0}`;
	if (outcome.kind === "timeout") return "timeout";
	if (outcome.kind === "parsed-0") return "parsed-0";
	return `network (${outcome.error})`;
}

export function buildAllFailedMessage(query: string, outcomes: EngineOutcome[]): string {
	const lines = outcomes.map((outcome) =>
		outcome.ok
			? `- ${outcome.engine}: ok (${outcome.results.length} results)`
			: `- ${outcome.engine}: ${formatEngineFailure(outcome)}`,
	);
	return `Search failed for "${query}" on all engines:\n${lines.join("\n")}`;
}

const SECTION_PARAM = Type.Optional(
	Type.Union([Type.Literal("main"), Type.Literal("code"), Type.Literal("links")], {
		description: 'Extraction target: "main" readable text (default), "code" fenced code blocks, "links" deduplicated links',
	}),
);

const MAX_CHARS_PARAM = Type.Optional(
	Type.Number({ description: "Maximum characters to return, 1000-30000 (default 8000)", minimum: 1_000, maximum: 30_000 }),
);

export default function web(pi: ExtensionAPI): void {
	const cache = createWebCache();

	pi.registerTool({
		name: "web_fetch",
		label: "Web fetch",
		description:
			"Fetch a public HTTP(S) URL and return readable text or Markdown. Blocks localhost, private networks, credentials in URLs, and responses over 3 MB. Revalidates cached pages with ETag and Last-Modified.",
		promptSnippet: "Fetch a public URL and convert it to readable text",
		promptGuidelines: [
			"Use web_fetch for documentation or a known URL; use web_search when the URL is unknown.",
			"Do not fetch private, localhost, or authenticated URLs; the tool blocks them.",
			'Use section: "code" to keep code blocks and section: "links" to list links only.',
		],
		parameters: Type.Object({
			url: Type.String({ description: "Public http(s) URL" }),
			section: SECTION_PARAM,
			max_chars: MAX_CHARS_PARAM,
		}),
		async execute(_toolCallId, params, signal) {
			const url = parseUrl(params.url);
			const section = params.section ?? "main";
			const maxChars = Math.round(params.max_chars ?? 8_000);
			const document = await loadDocument(url, { signal, cache });
			if (document.status >= 400) throw new Error(failureMessage(document));
			const page = renderPage(document, section, maxChars);
			return {
				content: [
					{
						type: "text",
						text: `${page.title || document.finalUrl.hostname}\n${document.finalUrl.href}\n\n${page.body}`,
					},
				],
				details: {
					url: document.finalUrl.href,
					status: document.status,
					contentType: document.contentType,
					title: page.title,
					section,
					characters: page.body.length,
					cached: document.fromCache,
				},
			};
		},
	});

	pi.registerTool({
		name: "web_fetch_many",
		label: "Web fetch many",
		description:
			"Fetch up to 10 public HTTP(S) URLs in parallel with the same SSRF guards and cache as web_fetch; return each page or its error.",
		promptSnippet: "Fetch several public URLs at once and return readable text for each",
		promptGuidelines: [
			"Use web_fetch_many instead of repeated web_fetch calls when comparing several known URLs.",
			"Each URL is guarded and cached like web_fetch; a failing URL does not fail the batch.",
		],
		parameters: Type.Object({
			urls: Type.Array(Type.String({ description: "Public http(s) URL" }), {
				minItems: 1,
				maxItems: MAX_BATCH_URLS,
			}),
			section: SECTION_PARAM,
			max_chars: MAX_CHARS_PARAM,
		}),
		async execute(_toolCallId, params, signal) {
			const urls = params.urls.map((value) => value.trim()).filter(Boolean).slice(0, MAX_BATCH_URLS);
			if (!urls.length) throw new Error("No URLs provided.");
			const section = params.section ?? "main";
			const maxChars = Math.round(params.max_chars ?? 8_000);

			const results = await mapLimit(urls, BATCH_CONCURRENCY, async (raw) => {
				try {
					const document = await loadDocument(parseUrl(raw), { signal, cache });
					if (document.status >= 400) return { url: raw, ok: false as const, error: failureMessage(document) };
					const page = renderPage(document, section, maxChars);
					return {
						url: document.finalUrl.href,
						ok: true as const,
						status: document.status,
						contentType: document.contentType,
						title: page.title,
						characters: page.body.length,
						cached: document.fromCache,
						body: page.body,
					};
				} catch (error) {
					return { url: raw, ok: false as const, error: error instanceof Error ? error.message : String(error) };
				}
			});

			const text = results
				.map((result, index) =>
					result.ok
						? `${index + 1}. ${result.title || result.url}\n${result.url}\n\n${result.body}`
						: `${index + 1}. ${result.url}\nFailed: ${result.error}`,
				)
				.join("\n\n");
			const failed = results.filter((result) => !result.ok).length;
			return {
				content: [{ type: "text", text }],
				details: {
					section,
					failed,
					results: results.map((result) =>
						result.ok
							? {
									url: result.url,
									ok: true,
									status: result.status,
									contentType: result.contentType,
									title: result.title,
									characters: result.characters,
									cached: result.cached,
								}
							: { url: result.url, ok: false, error: result.error },
					),
				},
			};
		},
	});

	pi.registerTool({
		name: "web_search",
		label: "Web search",
		description:
			"Search the public web in parallel through DuckDuckGo HTML, DuckDuckGo Lite, and Bing with reciprocal-rank fusion; supports freshness, site, filetype, and lang filters. Network required.",
		promptSnippet: "Search the web and return fused result titles, URLs, and snippets",
		promptGuidelines: [
			"Use web_search when you need current external documentation or facts absent from the repository.",
			"Prefer official documentation and primary sources; follow up with web_fetch on the best result.",
			"Use site, filetype, freshness, and lang filters to narrow searches instead of post-filtering manually.",
		],
		parameters: Type.Object({
			query: Type.String({ description: "Search query" }),
			max_results: Type.Optional(
				Type.Number({ description: "1-10 results, default 5", minimum: 1, maximum: 10 }),
			),
			freshness: Type.Optional(
				Type.Union(
					[Type.Literal("day"), Type.Literal("week"), Type.Literal("month"), Type.Literal("year")],
					{ description: "Restrict results by age: day, week, month, or year" },
				),
			),
			site: Type.Optional(Type.String({ description: "Restrict results to a domain, e.g. docs.example.com" })),
			filetype: Type.Optional(Type.String({ description: "Restrict results to a file type, e.g. pdf" })),
			lang: Type.Optional(Type.String({ description: "Language or locale hint, e.g. en or en-US" })),
		}),
		async execute(_toolCallId, params, signal) {
			const query = params.query.trim();
			if (!query) throw new Error("Query is empty.");
			const maxResults = Math.round(params.max_results ?? 5);
			const run = await runParallelSearch(
				{
					query,
					freshness: params.freshness,
					site: params.site?.trim() || undefined,
					filetype: params.filetype?.trim() || undefined,
					lang: params.lang?.trim() || undefined,
				},
				{ maxResults, signal },
			);
			const failed = run.outcomes.filter((outcome): outcome is EngineFailure => !outcome.ok);
			const degraded = failed.map((outcome) => `${outcome.engine}: ${formatEngineFailure(outcome)}`);
			if (run.results.length === 0) {
				if (run.outcomes.every((outcome) => outcome.ok)) {
					return {
						content: [
							{
								type: "text",
								text: `No results for "${query}". All search engines returned no matches; use web_fetch with a known URL.`,
							},
						],
						details: { query, results: [], outcomes: run.outcomes },
					};
				}
				return {
					content: [{ type: "text", text: buildAllFailedMessage(query, run.outcomes) }],
					isError: true,
					details: { query, results: [], outcomes: run.outcomes, degraded },
				};
			}
			const text = run.results
				.map((result, index) => `${index + 1}. ${result.title}\n   ${result.url}${result.snippet ? `\n   ${result.snippet}` : ""}`)
				.join("\n\n");
			return {
				content: [{ type: "text", text: `Results for "${query}":\n\n${text}` }],
				details: { query, results: run.results, outcomes: run.outcomes, degraded },
			};
		},
	});

	pi.registerCommand("web", {
		description: "Web search status and debug: /web status | /web debug <query>",
		handler: async (args, ctx) => {
			const target = args.trim();
			if (!target || target === "status") {
				const tests = SEARCH_ENGINES.map((engine) => engine.selfTest());
				const entries = cache.entries();
				const bytes = entries.reduce((total, entry) => total + Buffer.byteLength(entry.body), 0);
				const lines = [
					"Web search status:",
					...tests.map((test) =>
						test.ok
							? `- ${test.engine}: ok (${test.count} results)`
							: `- ${test.engine}: drift (${test.error})`,
					),
					`Cache: ${entries.length} entries, ${bytes} bytes (${cacheDir()})`,
				];
				ctx.ui.notify(lines.join("\n"), tests.every((test) => test.ok) ? "info" : "warning");
				return;
			}
			if (target === "debug" || target.startsWith("debug ")) {
				const query = target.slice("debug".length).trim();
				if (!query) {
					ctx.ui.notify("Usage: /web debug <query>", "warning");
					return;
				}
				const run = await runParallelSearch({ query }, { maxResults: 5 });
				const outcomeLines = run.outcomes.map((outcome) =>
					outcome.ok
						? `- ${outcome.engine}: ok ${outcome.results.length} results ${outcome.durationMs}ms`
						: `- ${outcome.engine}: ${formatEngineFailure(outcome)} ${outcome.durationMs}ms`,
				);
				const resultLines = run.results.map(
					(result, index) =>
						`${index + 1}. [${result.score.toFixed(4)}] ${result.title} (${result.engines.join("+")})\n   ${result.url}`,
				);
				const lines = [
					`Web search debug for "${query}":`,
					...outcomeLines,
					run.results.length ? `Fused ${run.results.length} results:` : "No fused results.",
					...resultLines,
				];
				ctx.ui.notify(lines.join("\n"), run.results.length ? "info" : "warning");
				return;
			}
			ctx.ui.notify("Usage: /web status | /web debug <query>", "warning");
		},
	});
}
