const NAMED_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	hellip: "…",
	mdash: "—",
	ndash: "–",
	rsquo: "’",
	lsquo: "‘",
	rdquo: "”",
	ldquo: "“",
	middot: "·",
	bull: "•",
	copy: "©",
	reg: "®",
	trade: "™",
};

export function decodeEntities(text: string): string {
	return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (entity, body: string) => {
		if (body.startsWith("#")) {
			const hex = body[1]?.toLowerCase() === "x";
			const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
			const isSurrogate = code >= 0xd800 && code <= 0xdfff;
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff && !isSurrogate
				? String.fromCodePoint(code)
				: entity;
		}
		return NAMED_ENTITIES[body.toLowerCase()] ?? entity;
	});
}

export function isSupportedContentType(contentType: string): boolean {
	if (!contentType) return true;
	const mime = contentType.split(";")[0].trim().toLowerCase();
	if (!mime) return true;
	if (mime.startsWith("text/")) return true;
	if (/^application\/(?:json|xml|javascript|ecmascript|xhtml\+xml|x-yaml|yaml|toml)$/.test(mime)) return true;
	return /^application\/[a-z0-9.+-]+\+(?:json|xml)$/.test(mime);
}

export function htmlToText(html: string): string {
	// Preserve indentation inside <pre> blocks by swapping them out before whitespace normalization.
	const preBlocks: string[] = [];
	let text = html.replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, " ");
	text = text.replace(/<!--[\s\S]*?-->/g, " ");
	text = text.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_match, inner: string) => {
		const cleaned = decodeEntities(inner.replace(/<[^>]+>/g, ""))
			.replace(/\r\n/g, "\n")
			.replace(/\n{3,}/g, "\n\n")
			.trimEnd();
		const index = preBlocks.push(cleaned) - 1;
		return `\n\n\u0000PRE_${index}\u0000\n\n`;
	});
	text = text.replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article|\/header|\/footer)[^>]*>/gi, "\n");
	text = text.replace(/<[^>]+>/g, " ");
	text = decodeEntities(text);
	text = text
		.split("\n")
		.map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
		.join("\n");
	text = text.replace(/\u0000PRE_(\d+)\u0000/g, (_match, id: string) => preBlocks[Number(id)] ?? "");
	return text.replace(/\n{3,}/g, "\n\n").trim();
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
