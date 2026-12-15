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

export type ExtractSection = "main" | "code" | "links";

interface Tag {
	name: string;
	closing: boolean;
	selfClosing: boolean;
	attrsStart: number;
	attrsEnd: number;
}

type Block = { kind: "text"; text: string; quote: number } | { kind: "code"; text: string };

interface LinkRef {
	label: string;
	url: string;
}

interface Scan {
	blocks: Block[];
	code: string[];
	links: LinkRef[];
}

const SUPPRESSED_TAGS = new Set(["script", "style", "noscript", "template", "svg"]);
const BLOCK_TAGS = new Set([
	"p",
	"div",
	"section",
	"article",
	"header",
	"footer",
	"main",
	"nav",
	"aside",
	"form",
	"figure",
	"fieldset",
	"details",
	"summary",
	"dl",
	"dt",
	"dd",
	"hr",
]);
const MAX_TAGS = 4_000_000;
const MAIN_REGION_MIN_CHARS = 200;

function isSpace(char: string): boolean {
	return char === " " || char === "\t" || char === "\n" || char === "\r" || char === "\f";
}

function isTagNameChar(char: string): boolean {
	const code = char.charCodeAt(0);
	return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 58;
}

function isLetter(char: string): boolean {
	const code = char.charCodeAt(0);
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/** Quote-aware scan from the `<` at `start`; returns the tag and the index to resume at. */
function readTag(html: string, start: number): { tag: Tag; end: number } | null {
	let close = start + 1;
	let quote = "";
	for (; close < html.length; close++) {
		const char = html[close];
		if (quote) {
			if (char === quote) quote = "";
			continue;
		}
		if (char === '"' || char === "'") {
			quote = char;
			continue;
		}
		if (char === ">") break;
	}
	if (close >= html.length) return null;

	let cursor = start + 1;
	const closing = html[cursor] === "/";
	if (closing) cursor += 1;
	while (cursor < close && isSpace(html[cursor])) cursor++;
	const nameStart = cursor;
	while (cursor < close && isTagNameChar(html[cursor])) cursor++;
	if (cursor === nameStart) return null;

	let tail = close - 1;
	while (tail > cursor && isSpace(html[tail])) tail--;
	return {
		tag: {
			name: html.slice(nameStart, cursor).toLowerCase(),
			closing,
			selfClosing: html[tail] === "/",
			attrsStart: cursor,
			attrsEnd: close,
		},
		end: close + 1,
	};
}

function attribute(attrs: string, name: string): string {
	const match = new RegExp(`(?:^|[\\s/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(attrs);
	return match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
}

function tidy(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function resolveLink(href: string, baseUrl?: string): string {
	const trimmed = decodeEntities(href.trim());
	if (!trimmed || trimmed === "#" || /^javascript:/i.test(trimmed)) return "";
	if (!baseUrl) return trimmed;
	try {
		return new URL(trimmed, baseUrl).href;
	} catch {
		return trimmed;
	}
}

/** One pass capped at MAX_TAGS; the perf test holds 1.2 MB of unclosed tags under 50 ms. */
function scan(html: string, baseUrl?: string): Scan {
	const blocks: Block[] = [];
	const code: string[] = [];
	const links: LinkRef[] = [];
	const lists: Array<{ ordered: boolean; index: number }> = [];
	let flow = "";
	let quote = 0;
	let suppressed: { name: string; depth: number } | null = null;
	let pre: { depth: number; text: string } | null = null;
	let link: { url: string; label: string } | null = null;
	let table: { rows: number; cells: number; header: boolean } | null = null;

	const emit = (text: string) => {
		if (!text) return;
		if (pre) {
			pre.text += text;
			return;
		}
		if (suppressed) return;
		if (link) {
			link.label += text;
			return;
		}
		flow += text;
	};

	const flush = () => {
		if (flow.trim()) blocks.push({ kind: "text", text: flow, quote });
		flow = "";
	};

	const closePre = () => {
		if (!pre) return;
		const value = pre.text
			.replace(/\r\n?/g, "\n")
			.replace(/[ \t]+$/gm, "")
			.replace(/^\n+/, "")
			.replace(/\n+$/, "");
		pre = null;
		flush();
		if (!value) return;
		code.push(value);
		blocks.push({ kind: "code", text: value });
	};

	let index = 0;
	let tags = 0;
	while (index < html.length && tags < MAX_TAGS) {
		const next = html.indexOf("<", index);
		if (next === -1) {
			emit(decodeEntities(html.slice(index)));
			break;
		}
		if (next > index) emit(decodeEntities(html.slice(index, next)));
		index = next;

		if (html.startsWith("<!--", index)) {
			const close = html.indexOf("-->", index + 4);
			index = close === -1 ? html.length : close + 3;
			continue;
		}

		const lead = html[index + 1] ?? "";
		if (lead === "!" || lead === "?") {
			const close = html.indexOf(">", index + 1);
			index = close === -1 ? html.length : close + 1;
			continue;
		}
		if (lead !== "/" && !isLetter(lead)) {
			emit("<");
			index += 1;
			continue;
		}

		const parsed = readTag(html, index);
		if (!parsed) {
			emit(decodeEntities(html.slice(index)));
			break;
		}
		index = parsed.end;
		tags += 1;
		const tag = parsed.tag;

		if (suppressed) {
			if (tag.name === suppressed.name) {
				if (tag.closing) {
					suppressed.depth -= 1;
					if (suppressed.depth <= 0) suppressed = null;
				} else if (!tag.selfClosing) {
					suppressed.depth += 1;
				}
			}
			continue;
		}

		if (pre) {
			if (tag.name === "pre") {
				if (tag.closing) {
					pre.depth -= 1;
					if (pre.depth <= 0) closePre();
				} else if (!tag.selfClosing) {
					pre.depth += 1;
				}
			} else if (!tag.closing && tag.name === "br") {
				pre.text += "\n";
			}
			continue;
		}

		if (tag.name === "pre") {
			if (!tag.closing) {
				flush();
				pre = { depth: 1, text: "" };
			}
			continue;
		}

		if (SUPPRESSED_TAGS.has(tag.name) && !tag.selfClosing) {
			suppressed = { name: tag.name, depth: 1 };
			continue;
		}

		if (tag.name === "br") {
			flow += "\n";
			continue;
		}

		if (tag.name === "table") {
			if (tag.closing) table = null;
			else if (!tag.selfClosing) table = { rows: 0, cells: 0, header: false };
			flow += "\n\n";
			continue;
		}

		if (tag.name === "tr") {
			if (tag.closing) {
				if (table) {
					if (table.rows === 0 && table.header) flow += `\n|${" --- |".repeat(table.cells)}`;
					table.rows += 1;
				}
			} else {
				flow += "\n|";
				if (table) {
					table.cells = 0;
					table.header = false;
				}
			}
			continue;
		}

		if (tag.name === "td" || tag.name === "th") {
			if (tag.closing) {
				flow += " |";
			} else {
				flow += " ";
				if (table) {
					table.cells += 1;
					if (tag.name === "th" && table.rows === 0) table.header = true;
				}
			}
			continue;
		}

		if (tag.name === "blockquote") {
			flush();
			if (tag.closing) quote = Math.max(0, quote - 1);
			else if (!tag.selfClosing) quote += 1;
			continue;
		}

		const heading = tag.name.length === 2 && tag.name[0] === "h" ? Number(tag.name[1]) : 0;
		if (heading >= 1 && heading <= 6) {
			flow += tag.closing ? "\n\n" : `\n\n${"#".repeat(heading)} `;
			continue;
		}

		if (tag.name === "ul" || tag.name === "ol") {
			if (tag.closing) {
				lists.pop();
				flow += "\n\n";
			} else if (!tag.selfClosing) {
				lists.push({ ordered: tag.name === "ol", index: 0 });
				flow += "\n\n";
			}
			continue;
		}

		if (tag.name === "li") {
			if (!tag.closing) {
				const top = lists.at(-1);
				flow += top?.ordered ? `\n${(top.index += 1)}. ` : "\n- ";
			}
			continue;
		}

		if (tag.name === "a") {
			if (tag.closing) {
				if (!link) continue;
				const label = tidy(link.label);
				flow += label && label !== link.url ? `[${label}](${link.url})` : link.url;
				links.push({ label, url: link.url });
				link = null;
				continue;
			}
			if (link) continue;
			const href = attribute(html.slice(tag.attrsStart, tag.attrsEnd), "href");
			const url = href ? resolveLink(href, baseUrl) : "";
			if (url) link = { url, label: "" };
			continue;
		}

		if (BLOCK_TAGS.has(tag.name)) flow += "\n\n";
	}

	if (pre) closePre();
	flush();
	return { blocks, code, links };
}

function fence(code: string): string {
	let longest = 0;
	let run = 0;
	for (let index = 0; index < code.length; index++) {
		if (code[index] === "`") {
			run += 1;
			if (run > longest) longest = run;
		} else {
			run = 0;
		}
	}
	const marker = "`".repeat(Math.max(3, longest + 1));
	return `${marker}\n${code}\n${marker}`;
}

function normalizeFlow(text: string, quote: number): string {
	const lines: string[] = [];
	for (const raw of text.split("\n")) {
		const line = raw.replace(/[ \t\r\f\v]+/g, " ").trim();
		if (!line && (!lines.length || lines[lines.length - 1] === "")) continue;
		lines.push(line);
	}
	while (lines.length && lines[lines.length - 1] === "") lines.pop();
	if (!quote) return lines.join("\n");
	const prefix = "> ".repeat(quote);
	return lines.map((line) => (line ? prefix + line : ">")).join("\n");
}

function renderBlocks(blocks: Block[]): string {
	const parts: string[] = [];
	for (const block of blocks) {
		if (block.kind === "code") {
			parts.push(fence(block.text));
			continue;
		}
		const text = normalizeFlow(block.text, block.quote);
		if (text) parts.push(text);
	}
	return parts.join("\n\n").trim();
}

function renderLinks(links: LinkRef[]): string {
	const seen = new Set<string>();
	const lines: string[] = [];
	for (const link of links) {
		if (!link.url || seen.has(link.url)) continue;
		seen.add(link.url);
		lines.push(link.label && link.label !== link.url ? `[${link.label}](${link.url})` : link.url);
	}
	return lines.join("\n");
}

/** First `<main>` or `<article>` that clears MAIN_REGION_MIN_CHARS, else null. */
function mainRegion(html: string): string | null {
	const lower = html.toLowerCase();
	for (const name of ["main", "article"]) {
		const open = new RegExp(`<${name}(?:\\s[^>]*)?>`, "i").exec(html);
		if (!open) continue;
		const start = open.index + open[0].length;
		const close = lower.indexOf(`</${name}`, start);
		if (close === -1) continue;
		if (close - start >= MAIN_REGION_MIN_CHARS) return html.slice(start, close);
	}
	return null;
}

export function extractHtml(html: string, section: ExtractSection = "main", baseUrl?: string): string {
	if (section === "code") return scan(html, baseUrl).code.map(fence).join("\n\n");
	if (section === "links") return renderLinks(scan(html, baseUrl).links);
	const full = renderBlocks(scan(html, baseUrl).blocks);
	const region = mainRegion(html);
	if (!region) return full;
	const preferred = renderBlocks(scan(region, baseUrl).blocks);
	return preferred.length >= MAIN_REGION_MIN_CHARS ? preferred : full;
}
