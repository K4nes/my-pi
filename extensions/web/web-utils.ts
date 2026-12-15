import { decodeEntities, extractHtml, type ExtractSection } from "./extract.ts";

export { decodeEntities, extractHtml, type ExtractSection };

export function isSupportedContentType(contentType: string): boolean {
	if (!contentType) return true;
	const mime = contentType.split(";")[0].trim().toLowerCase();
	if (!mime) return true;
	if (mime.startsWith("text/")) return true;
	if (/^application\/(?:json|xml|javascript|ecmascript|xhtml\+xml|x-yaml|yaml|toml)$/.test(mime)) return true;
	return /^application\/[a-z0-9.+-]+\+(?:json|xml)$/.test(mime);
}

export function htmlToText(html: string): string {
	return extractHtml(html, "main");
}

const CHARSET_SNIFF_BYTES = 2048;
const XML_DECL_BYTES = 1024;
const CHARSET_LABEL = /^[\w.:-]+$/;

function usableCharset(label: string): string {
	const charset = label.trim().toLowerCase();
	if (!CHARSET_LABEL.test(charset)) return "utf-8";
	try {
		new TextDecoder(charset);
		return charset;
	} catch {
		return "utf-8";
	}
}

/** Byte-order mark, XML declaration, `<meta>` tag, HTTP header, then UTF-8. */
export function sniffCharset(bytes: Uint8Array, contentType = ""): string {
	if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
	if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
	if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";

	const head = Buffer.from(bytes.subarray(0, CHARSET_SNIFF_BYTES)).toString("latin1");
	const declared = /<\?xml\b[^>]*\bencoding\s*=\s*["']([^"']+)/i.exec(head.slice(0, XML_DECL_BYTES));
	if (declared?.[1]) return usableCharset(declared[1]);

	const metaCharset = /<meta\b[^>]*\bcharset\s*=\s*["']?\s*([^\s"'>;]+)/i.exec(head);
	if (metaCharset?.[1]) return usableCharset(metaCharset[1]);

	const metaContent = /<meta\b[^>]*\bcontent\s*=\s*["'][^"']*charset\s*=\s*([^\s"';]+)/i.exec(head);
	if (metaContent?.[1]) return usableCharset(metaContent[1]);

	const header = /;\s*charset\s*=\s*["']?([^\s"';]+)/i.exec(contentType);
	if (header?.[1]) return usableCharset(header[1]);

	return "utf-8";
}

export function decodeBytes(bytes: Uint8Array, contentType = ""): string {
	return new TextDecoder(sniffCharset(bytes, contentType), { fatal: false }).decode(bytes);
}

export function extractTitle(html: string): string {
	const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
	return match ? decodeEntities(match[1]).replace(/\s+/g, " ").trim() : "";
}

export interface SearchResult {
	title: string;
	url: string;
	snippet: string;
}

export type SearchFreshness = "day" | "week" | "month" | "year";
export type SearchEngineName = "ddg" | "ddglite" | "bing";

export interface SearchQuery {
	query: string;
	freshness?: SearchFreshness;
	site?: string;
	filetype?: string;
	lang?: string;
}

export interface EngineSelfTest {
	engine: SearchEngineName;
	ok: boolean;
	count: number;
	error?: string;
}

export interface SearchEngine {
	name: SearchEngineName;
	buildUrl(query: SearchQuery): string;
	parse(html: string, limit?: number): SearchResult[];
	GOLDEN_HTML: string;
	selfTest(html?: string): EngineSelfTest;
}

export function withSearchOperators(query: SearchQuery): string {
	const parts = [query.query.trim()];
	const site = query.site?.trim();
	if (site) parts.push(`site:${site}`);
	const filetype = query.filetype?.trim().replace(/^\./, "");
	if (filetype) parts.push(`filetype:${filetype}`);
	return parts.filter(Boolean).join(" ");
}

const DEFAULT_DDG_REGION: Record<string, string> = { en: "us", pt: "pt", zh: "cn" };

export function ddgLocale(lang: string): string {
	const normalized = lang.trim().toLowerCase().replace(/_/g, "-");
	const [language, explicitRegion] = normalized.split("-");
	if (!language) return "";
	const region = explicitRegion ?? DEFAULT_DDG_REGION[language] ?? language;
	return `${region}-${language}`;
}

function cleanSearchUrl(href: string): string {
	try {
		const url = new URL(href, "https://duckduckgo.com");
		if (url.hostname.endsWith("duckduckgo.com") && url.pathname.startsWith("/l/")) {
			const target = url.searchParams.get("uddg");
			if (target) return target;
		}
		return url.toString();
	} catch {
		return href;
	}
}

/** Read a class attribute written with double quotes, single quotes, or none. */
function classNameOf(attrs: string): string {
	const match = attrs.match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
	return match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
}

/** Parse both html.duckduckgo.com and lite.duckduckgo.com result markup. */
export function parseSearchResults(html: string, limit = 6): SearchResult[] {
	const links: Array<{ title: string; url: string; at: number }> = [];
	const snippets: Array<{ text: string; at: number }> = [];

	for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
		const attrs = match[1];
		if (!/result__a|result-link/i.test(classNameOf(attrs))) continue;
		const href = attrs.match(/\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
		const raw = href?.[1] ?? href?.[2];
		if (!raw) continue;
		const url = cleanSearchUrl(decodeEntities(raw));
		if (!/^https?:\/\//i.test(url)) continue;
		const title = htmlToText(match[2]).replace(/\s+/g, " ");
		if (title) links.push({ title, url, at: match.index ?? 0 });
	}

	// Scan opening tags only: matching whole elements would swallow a snippet nested
	// inside a result container before the scan reaches it.
	for (const tag of html.matchAll(/<(a|div|td)\b([^>]*)>/gi)) {
		if (!/result__snippet|result-snippet/i.test(classNameOf(tag[2]))) continue;
		const start = (tag.index ?? 0) + tag[0].length;
		const close = new RegExp(`</${tag[1]}\\s*>`, "gi");
		close.lastIndex = start;
		const end = close.exec(html)?.index;
		if (end === undefined) continue;
		const text = htmlToText(html.slice(start, end)).replace(/\s+/g, " ");
		if (text) snippets.push({ text, at: tag.index ?? 0 });
	}

	const uniqueLinks: Array<{ title: string; url: string; at: number }> = [];
	const seen = new Set<string>();
	for (const link of links) {
		if (seen.has(link.url)) continue;
		seen.add(link.url);
		uniqueLinks.push(link);
	}

	const results: SearchResult[] = [];
	for (let index = 0; index < uniqueLinks.length && results.length < limit; index++) {
		const link = uniqueLinks[index];
		const nextAt = uniqueLinks[index + 1]?.at ?? Number.POSITIVE_INFINITY;
		const snippet = snippets.find((entry) => entry.at > link.at && entry.at < nextAt)?.text ?? "";
		results.push({ title: link.title, url: link.url, snippet });
	}
	return results;
}

function decodeBingUrl(href: string): string {
	try {
		const url = new URL(href, "https://www.bing.com");
		if (!url.hostname.endsWith("bing.com") || url.pathname !== "/ck/a") return url.toString();
		const encoded = url.searchParams.get("u");
		if (!encoded?.startsWith("a1")) return url.toString();
		const target = Buffer.from(encoded.slice(2), "base64url").toString("utf8");
		return /^https?:\/\//i.test(target) ? target : url.toString();
	} catch {
		return href;
	}
}

export function parseBingResults(html: string, limit = 6): SearchResult[] {
	const results: SearchResult[] = [];
	const seen = new Set<string>();
	// Split by opening `<li class="...b_algo...">` boundaries so nested sitelink `<li>`
	// elements inside a result do not prematurely close the match.
	const starts = [...html.matchAll(/<li\b[^>]*\bclass=(?:"[^"]*\bb_algo\b[^"]*"|'[^']*\bb_algo\b[^']*')[^>]*>/gi)];
	for (let i = 0; i < starts.length && results.length < limit; i++) {
		const start = starts[i].index ?? 0;
		const end = starts[i + 1]?.index ?? html.length;
		const block = html.slice(start, end);
		const anchor = block.match(/<h2[^>]*>[\s\S]*?<a[^>]*\bhref=(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)<\/a>/i);
		if (!anchor) continue;
		const rawHref = anchor[1] ?? anchor[2];
		if (!rawHref) continue;
		const url = decodeBingUrl(decodeEntities(rawHref));
		if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
		const title = htmlToText(anchor[3]).replace(/\s+/g, " ");
		if (!title) continue;
		const paragraph = block.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i);
		const snippet = paragraph ? htmlToText(paragraph[1]).replace(/\s+/g, " ") : "";
		seen.add(url);
		results.push({ title, url, snippet });
	}
	return results;
}

export function isPrivateIp(address: string): boolean {
	const ip = address.toLowerCase().split("%")[0] ?? "";
	if (ip.includes(":")) {
		// Only global unicast (2000::/3) is routable, excluding 6to4 (2002::/16),
		// Teredo (2001:0000::/32), and documentation (2001:db8::/32).
		const groups = ip.split(":");
		const first = Number.parseInt(groups[0] || "0", 16);
		const second = Number.parseInt(groups[1] || "0", 16);
		if (!(Number.isFinite(first) && first >= 0x2000 && first <= 0x3fff)) return true;
		if (first === 0x2002) return true;
		if (first === 0x2001 && (second === 0x0000 || second === 0x0db8)) return true;
		return false;
	}

	const parts = ip.split(".");
	if (parts.length !== 4) return false;
	const octets = parts.map(Number);
	if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return false;
	const [a, b] = octets;
	return (
		a === 0 ||
		a === 10 ||
		a === 127 ||
		a >= 224 ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 198 && (b === 18 || b === 19))
	);
}

export function truncateText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const cut = text.slice(0, maxChars);
	const lastBreak = cut.lastIndexOf("\n");
	return `${lastBreak > maxChars * 0.7 ? cut.slice(0, lastBreak) : cut}\n\n[truncated]`;
}
