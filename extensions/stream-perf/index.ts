import {
	AssistantMessageComponent,
	VERSION,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	Markdown,
	type MarkdownTheme,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

/**
 * Runtime streaming render optimizations for Pi's Markdown & AssistantMessageComponent.
 *
 * Replaces the old disk bundle patcher with a pure in-memory extension:
 *   1. Incremental syntax highlighting while a code block is streaming (reuses already
 *      highlighted prefix lines, highlights only a trailing window, refreshes periodically,
 *      and always runs full exact highlighting when streaming finishes).
 *   2. Bounded LRU cache of wrapped & padded lines inside Markdown.renderBlock.
 *   3. Optional streaming update throttle (PI_STREAM_TEXT_INTERVAL_MS, default 0 / off).
 *
 * Survives every `pi update` automatically, probes all required prototype methods before
 * installing, and falls back to Pi's untouched renderer on any throw. Delete this folder
 * to disable it completely.
 */

const PATCH_SLOT = "__piDevStreamPerfPatches";
const DEFAULT_WRAP_CACHE_BYTES = 8 * 1024 * 1024;
const HIGHLIGHT_CACHE_BLOCKS = 8;
const PI_THEME_KEYS = [
	Symbol.for("@earendil-works/pi-coding-agent:theme"),
	Symbol.for("@mariozechner/pi-coding-agent:theme"),
];

function envNumber(name: string, fallback: number, min = 0): number {
	const raw = process.env[name];
	if (raw === undefined || raw === "") return fallback;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

export interface StreamPerfConfig {
	codeWindow: number;
	codeRefreshMs: number;
	wrapCacheSize: number;
	wrapCacheBytes: number;
	textIntervalMs: number;
}

export function readConfig(): StreamPerfConfig {
	return {
		codeWindow: Math.max(1, Math.round(envNumber("PI_STREAM_CODE_WINDOW", 120, 1))),
		codeRefreshMs: envNumber("PI_STREAM_CODE_REFRESH_MS", 1_000, 0),
		wrapCacheSize: Math.round(envNumber("PI_WRAP_CACHE_SIZE", 4_000, 0)),
		wrapCacheBytes: Math.round(envNumber("PI_WRAP_CACHE_BYTES", DEFAULT_WRAP_CACHE_BYTES, 0)),
		textIntervalMs: envNumber("PI_STREAM_TEXT_INTERVAL_MS", 0, 0),
	};
}

const themeEpochs = new WeakMap<object, number>();
let nextThemeEpoch = 1;

function epochFor(value: object): number {
	let epoch = themeEpochs.get(value);
	if (epoch === undefined) {
		epoch = nextThemeEpoch++;
		themeEpochs.set(value, epoch);
	}
	return epoch;
}

function activeThemeObject(fallback: object): object {
	const globals = globalThis as Record<symbol, unknown>;
	for (const key of PI_THEME_KEYS) {
		const candidate = globals[key];
		if (candidate !== null && (typeof candidate === "object" || typeof candidate === "function")) {
			return candidate as object;
		}
	}
	return fallback;
}

function hashCode(value: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < value.length; i++) {
		hash ^= value.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return `${value.length}:${(hash >>> 0).toString(16)}`;
}

export interface HighlightCacheEntry {
	lang: string | undefined;
	themeEpoch: number;
	grammarCount: number;
	code: string;
	lines: string[];
	highlighted: number;
	covered: number;
	at: number;
}

function highlightCacheKey(lang: string | undefined, themeEpoch: number, grammarCount: number, code: string): string {
	return `${lang ?? ""}\u0000${themeEpoch}\u0000${grammarCount}\u0000${hashCode(code)}`;
}

/** Bounded LRU cache for highlighted code blocks keyed by language, theme epoch, grammar count, and code. */
export class HighlightCache {
	private readonly maxBlocks: number;
	private readonly map = new Map<string, HighlightCacheEntry>();

	constructor(maxBlocks = HIGHLIGHT_CACHE_BLOCKS) {
		this.maxBlocks = Math.max(1, Math.round(maxBlocks));
	}

	get size(): number {
		return this.map.size;
	}

	clear(): void {
		this.map.clear();
	}

	find(code: string, lang: string | undefined, themeEpoch: number, grammarCount: number): HighlightCacheEntry | undefined {
		const key = highlightCacheKey(lang, themeEpoch, grammarCount, code);
		const exact = this.map.get(key);
		if (
			exact &&
			exact.code === code &&
			exact.lang === lang &&
			exact.themeEpoch === themeEpoch &&
			exact.grammarCount === grammarCount
		) {
			this.map.delete(key);
			this.map.set(key, exact);
			return exact;
		}
		let matchKey: string | undefined;
		let match: HighlightCacheEntry | undefined;
		for (const [candidateKey, entry] of this.map) {
			if (entry.lang !== lang || entry.themeEpoch !== themeEpoch || entry.grammarCount !== grammarCount) continue;
			if (!code.startsWith(entry.code)) continue;
			if (!match || entry.code.length > match.code.length) {
				match = entry;
				matchKey = candidateKey;
			}
		}
		if (!match || matchKey === undefined) return undefined;
		this.map.delete(matchKey);
		this.map.set(matchKey, match);
		return match;
	}

	set(entry: HighlightCacheEntry, previous?: HighlightCacheEntry): void {
		if (previous) {
			const previousKey = highlightCacheKey(previous.lang, previous.themeEpoch, previous.grammarCount, previous.code);
			if (this.map.get(previousKey) === previous) this.map.delete(previousKey);
		}
		const key = highlightCacheKey(entry.lang, entry.themeEpoch, entry.grammarCount, entry.code);
		this.map.delete(key);
		this.map.set(key, entry);
		while (this.map.size > this.maxBlocks) {
			const oldest = this.map.keys().next();
			if (oldest.done) break;
			this.map.delete(oldest.value);
		}
	}
}

export interface StreamingProxyOptions {
	now?: () => number;
	themeEpoch?: () => number;
	grammarCount?: () => number;
	maxBlocks?: number;
	cache?: HighlightCache;
}

/**
 * Wraps a MarkdownTheme with incremental code-block highlighting while `isStreaming()`
 * returns true. When streaming ends, always delegates to the full exact highlighter.
 */
export function createStreamingThemeProxy(
	base: MarkdownTheme,
	isStreaming: () => boolean,
	config: Pick<StreamPerfConfig, "codeWindow" | "codeRefreshMs">,
	nowOrOptions: (() => number) | StreamingProxyOptions = {},
): MarkdownTheme {
	if (typeof base.highlightCode !== "function") return base;
	const options = typeof nowOrOptions === "function" ? { now: nowOrOptions } : nowOrOptions;
	const nowFn = options.now ?? (() => performance.now());
	const themeEpochFn = options.themeEpoch ?? (() => epochFor(activeThemeObject(base)));
	const grammarCountFn = options.grammarCount ?? (() => 0);
	const cache = options.cache ?? new HighlightCache(options.maxBlocks ?? HIGHLIGHT_CACHE_BLOCKS);
	const proxy = Object.create(base) as MarkdownTheme;

	proxy.highlightCode = (code: string, lang?: string): string[] => {
		const origHighlight = base.highlightCode;
		if (!origHighlight) return code.split("\n");
		const now = nowFn();
		const streaming = isStreaming();
		const themeEpoch = themeEpochFn();
		const grammarCount = grammarCountFn();
		const cached = cache.find(code, lang, themeEpoch, grammarCount);

		if (cached && cached.code === code && streaming && now - cached.at < config.codeRefreshMs) {
			return cached.lines;
		}

		if (cached && cached.code !== code && streaming && now - cached.at < config.codeRefreshMs && code.startsWith(cached.code)) {
			const all = code.split("\n");
			const reusable = Math.min(cached.highlighted, (cached.code.match(/\n/g) ?? []).length, all.length - 1);
			const out = cached.lines.slice(0, reusable);
			let rest = all.slice(reusable);
			let skipped = 0;
			if (rest.length > config.codeWindow) {
				skipped = rest.length - config.codeWindow;
				for (const line of rest.slice(0, skipped)) {
					out.push(base.codeBlock ? base.codeBlock(line) : line);
				}
				rest = rest.slice(skipped);
			}
			let highlighted = reusable;
			if (rest.length > 0) {
				out.push(...origHighlight.call(base, rest.join("\n"), lang));
				if (skipped === 0) highlighted = out.length;
			}
			const next: HighlightCacheEntry = {
				lang,
				themeEpoch,
				grammarCount,
				code,
				lines: out,
				highlighted,
				covered: out.length,
				at: cached.at,
			};
			cache.set(next, cached);
			return out;
		}

		const lines = origHighlight.call(base, code, lang);
		const entry: HighlightCacheEntry = {
			lang,
			themeEpoch,
			grammarCount,
			code,
			lines,
			highlighted: lines.length,
			covered: lines.length,
			at: now,
		};
		cache.set(entry, cached);
		return lines;
	};

	return proxy;
}

interface WrappedLineEntry {
	lines: readonly string[];
	bytes: number;
}

export interface WrappedLineCacheOptions {
	maxBytes?: number;
}

/** Bounded LRU cache for wrapped & width-padded Markdown lines. */
export class WrappedLineCache {
	private readonly maxEntries: number;
	private readonly maxBytes: number;
	private readonly map = new Map<string, WrappedLineEntry>();
	private totalBytes = 0;

	constructor(maxEntries: number, maxBytesOrOptions: number | WrappedLineCacheOptions = {}) {
		this.maxEntries = Math.max(0, maxEntries);
		const maxBytes = typeof maxBytesOrOptions === "number" ? maxBytesOrOptions : maxBytesOrOptions.maxBytes;
		this.maxBytes = Math.max(0, maxBytes ?? envNumber("PI_WRAP_CACHE_BYTES", DEFAULT_WRAP_CACHE_BYTES, 0));
	}

	get size(): number {
		return this.map.size;
	}

	get bytes(): number {
		return this.totalBytes;
	}

	clear(): void {
		this.map.clear();
		this.totalBytes = 0;
	}

	wrapAndPad(line: string, width: number, paddingX: number): readonly string[] {
		const contentWidth = Math.max(1, width - paddingX * 2);
		const compute = (): readonly string[] => {
			const margin = paddingX > 0 ? " ".repeat(paddingX) : "";
			const wrapped = wrapTextWithAnsi(line, contentWidth);
			const padded: string[] = new Array(wrapped.length);
			for (let i = 0; i < wrapped.length; i++) {
				const withMargins = margin ? margin + wrapped[i] + margin : wrapped[i];
				const needed = Math.max(0, width - visibleWidth(withMargins));
				padded[i] = needed > 0 ? withMargins + " ".repeat(needed) : withMargins;
			}
			return padded;
		};

		if (this.maxEntries <= 0 || this.maxBytes <= 0) return compute();
		const key = `${width}\u0000${paddingX}\u0000${line}`;
		const hit = this.map.get(key);
		if (hit !== undefined) {
			this.map.delete(key);
			this.map.set(key, hit);
			return hit.lines;
		}
		const result = compute();
		let bytes = key.length;
		for (let i = 0; i < result.length; i++) bytes += result[i].length * 2;
		if (bytes > this.maxBytes) return result;
		while (this.map.size >= this.maxEntries || this.totalBytes + bytes > this.maxBytes) {
			const oldest = this.map.keys().next();
			if (oldest.done) break;
			const entry = this.map.get(oldest.value);
			this.map.delete(oldest.value);
			if (entry) this.totalBytes -= entry.bytes;
		}
		this.map.set(key, { lines: result, bytes });
		this.totalBytes += bytes;
		return result;
	}
}

function isImageLine(line: string): boolean {
	return line.includes("\x1b_G") || line.includes("\x1b]1337;File=");
}

interface AssistantInternals {
	isStreaming: boolean;
	markdownTheme: MarkdownTheme;
	lastMessage?: { content?: Array<{ type?: string }>; stopReason?: string };
	updateContent(message: unknown, isStreaming?: boolean): void;
	invalidate(): void;
}

interface MarkdownBlock {
	width: number;
	nextTokenType: string | undefined;
	lines: string[];
	highlightedCode: Map<string, string[]>;
}

interface MarkdownInternals {
	paddingX: number;
	defaultTextStyle?: { bgColor?: (text: string) => string };
	blockHighlightedCode?: Map<string, string[]>;
	renderToken(token: unknown, width: number, nextTokenType?: string): string[];
	renderBlock(
		block: MarkdownBlock,
		token: unknown,
		nextTokenType: string | undefined,
		width: number,
		contentWidth: number,
	): void;
}

export interface PatchProblem {
	id: string;
	detail: string;
}

/** Verify all prototype methods exist before installing runtime hooks. */
export function probe(): PatchProblem[] {
	const problems: PatchProblem[] = [];
	const need = (id: string, value: unknown) => {
		if (typeof value !== "function") problems.push({ id, detail: "method missing" });
	};
	const assistantProto = AssistantMessageComponent?.prototype as unknown as Record<string, unknown> | undefined;
	const markdownProto = Markdown?.prototype as unknown as Record<string, unknown> | undefined;
	need("AssistantMessageComponent.updateContent", assistantProto?.updateContent);
	need("AssistantMessageComponent.invalidate", assistantProto?.invalidate);
	need("Markdown.renderBlock", markdownProto?.renderBlock);
	need("Markdown.renderToken", markdownProto?.renderToken);
	return problems;
}

export interface InstallOptions {
	config?: StreamPerfConfig;
	onFallback?(message: string): void;
}

export function install(options: InstallOptions = {}): () => void {
	const globals = globalThis as unknown as { [PATCH_SLOT]?: { restore(): void } };
	globals[PATCH_SLOT]?.restore();

	const config = options.config ?? readConfig();
	const wrapCache = new WrappedLineCache(config.wrapCacheSize, config.wrapCacheBytes);
	const themeProxies = new WeakMap<
		AssistantMessageComponent,
		{ base: MarkdownTheme; proxy: MarkdownTheme; cache: HighlightCache }
	>();
	const invalidated = new WeakSet<AssistantMessageComponent>();
	const lastThrottle = new WeakMap<AssistantMessageComponent, { at: number; contentLen: number; stopReason: string | undefined }>();

	let fallbackReported = false;
	const report = (where: string, error: unknown) => {
		if (fallbackReported || !options.onFallback) return;
		fallbackReported = true;
		const detail = error instanceof Error ? error.message : String(error);
		setTimeout(() => options.onFallback?.(`${where}: ${detail}`), 0);
	};

	const assistantProto = AssistantMessageComponent.prototype as unknown as AssistantInternals;
	const markdownProto = Markdown.prototype as unknown as MarkdownInternals;

	const originalUpdateContent = assistantProto.updateContent;
	const originalInvalidate = assistantProto.invalidate;
	const originalRenderBlock = markdownProto.renderBlock;

	assistantProto.updateContent = function (this: AssistantMessageComponent, message: unknown, isStreaming?: boolean) {
		try {
			const self = this as unknown as AssistantInternals;
			const streaming = isStreaming ?? self.isStreaming;
			const dirty = invalidated.delete(this);

			// Wrap this component's markdownTheme once (and re-wrap if theme changes).
			if (self.markdownTheme && typeof self.markdownTheme.highlightCode === "function") {
				const existing = themeProxies.get(this);
				if (!existing || (existing.proxy !== self.markdownTheme && existing.base !== self.markdownTheme)) {
					const base = self.markdownTheme;
					const cache = existing?.cache ?? new HighlightCache();
					const proxy = createStreamingThemeProxy(base, () => self.isStreaming === true, config, { cache });
					themeProxies.set(this, { base, proxy, cache });
					self.markdownTheme = proxy;
				} else if (existing.base === self.markdownTheme) {
					self.markdownTheme = existing.proxy;
				}
			}

			// Optional streaming repaint throttle (PI_STREAM_TEXT_INTERVAL_MS).
			if (!dirty && streaming && config.textIntervalMs > 0 && message && typeof message === "object") {
				const msg = message as { content?: Array<{ type?: string }>; stopReason?: string };
				const contentLen = Array.isArray(msg.content) ? msg.content.length : 0;
				const prev = lastThrottle.get(this);
				const now = performance.now();
				const sameStructure =
					prev !== undefined &&
					prev.contentLen === contentLen &&
					prev.stopReason === msg.stopReason &&
					contentLen > 0;
				if (sameStructure && now - prev.at < config.textIntervalMs) {
					self.lastMessage = msg;
					self.isStreaming = true;
					return;
				}
				lastThrottle.set(this, { at: now, contentLen, stopReason: msg.stopReason });
			} else {
				lastThrottle.delete(this);
			}

			return originalUpdateContent.call(this, message, isStreaming);
		} catch (error) {
			report("assistant updateContent", error);
			return originalUpdateContent.call(this, message, isStreaming);
		}
	};

	assistantProto.invalidate = function (this: AssistantMessageComponent) {
		try {
			invalidated.add(this);
			themeProxies.get(this)?.cache.clear();
			wrapCache.clear();
			lastThrottle.delete(this);
			return originalInvalidate.call(this);
		} catch (error) {
			report("assistant invalidate", error);
			return originalInvalidate.call(this);
		}
	};

	markdownProto.renderBlock = function (
		this: Markdown,
		block: MarkdownBlock,
		token: unknown,
		nextTokenType: string | undefined,
		width: number,
		contentWidth: number,
	) {
		if (config.wrapCacheSize <= 0) {
			return originalRenderBlock.call(this, block, token, nextTokenType, width, contentWidth);
		}
		const self = this as unknown as MarkdownInternals;
		if (self.defaultTextStyle?.bgColor) {
			return originalRenderBlock.call(this, block, token, nextTokenType, width, contentWidth);
		}

		try {
			self.blockHighlightedCode = block.highlightedCode;
			const tokenLines = self.renderToken(token, contentWidth, nextTokenType);
			if (tokenLines.some(isImageLine)) {
				self.blockHighlightedCode = undefined;
				return originalRenderBlock.call(this, block, token, nextTokenType, width, contentWidth);
			}

			const paddingX = typeof self.paddingX === "number" ? self.paddingX : 0;
			const lines: string[] = [];
			for (let i = 0; i < tokenLines.length; i++) {
				const cached = wrapCache.wrapAndPad(tokenLines[i], width, paddingX);
				for (let j = 0; j < cached.length; j++) {
					lines.push(cached[j]);
				}
			}
			self.blockHighlightedCode = undefined;
			block.lines = lines;
			block.width = width;
			block.nextTokenType = nextTokenType;
		} catch (error) {
			self.blockHighlightedCode = undefined;
			report("markdown renderBlock", error);
			return originalRenderBlock.call(this, block, token, nextTokenType, width, contentWidth);
		}
	};

	const restore = () => {
		assistantProto.updateContent = originalUpdateContent;
		assistantProto.invalidate = originalInvalidate;
		markdownProto.renderBlock = originalRenderBlock;
		wrapCache.clear();
		if (globals[PATCH_SLOT]?.restore === restore) delete globals[PATCH_SLOT];
	};

	globals[PATCH_SLOT] = { restore };
	return restore;
}

let restorePatches: (() => void) | undefined;
let notice: string | undefined;
let ui: ExtensionContext["ui"] | undefined;

function ensureInstalled(): void {
	if (restorePatches) return;
	const problems = probe();
	if (problems.length > 0) {
		notice = `stream-perf off: Pi ${VERSION} is missing ${problems.map((p) => p.id).join(", ")}.`;
		return;
	}
	restorePatches = install({
		onFallback: (detail) => {
			ui?.notify(`stream-perf fell back to Pi's renderer: ${detail}`, "warning");
		},
	});
}

export default function streamPerf(pi: ExtensionAPI): void {
	ensureInstalled();

	pi.on("session_start", async (_event, ctx) => {
		ui = ctx.ui;
		ensureInstalled();
		if (!notice) return;
		const msg = notice;
		notice = undefined;
		ctx.ui.notify(msg, "warning");
	});

	pi.on("session_shutdown", async () => {
		restorePatches?.();
		restorePatches = undefined;
	});
}
