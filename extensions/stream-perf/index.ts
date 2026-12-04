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
	textIntervalMs: number;
}

export function readConfig(): StreamPerfConfig {
	return {
		codeWindow: Math.max(1, Math.round(envNumber("PI_STREAM_CODE_WINDOW", 120, 1))),
		codeRefreshMs: envNumber("PI_STREAM_CODE_REFRESH_MS", 1_000, 0),
		wrapCacheSize: Math.round(envNumber("PI_WRAP_CACHE_SIZE", 4_000, 0)),
		textIntervalMs: envNumber("PI_STREAM_TEXT_INTERVAL_MS", 0, 0),
	};
}

interface HighlightCacheEntry {
	lang: string | undefined;
	code: string;
	lines: string[];
	covered: number;
	at: number;
}

/**
 * Wraps a MarkdownTheme with incremental code-block highlighting while `isStreaming()`
 * returns true. When streaming ends, always delegates to the full exact highlighter.
 */
export function createStreamingThemeProxy(
	base: MarkdownTheme,
	isStreaming: () => boolean,
	config: Pick<StreamPerfConfig, "codeWindow" | "codeRefreshMs">,
	nowFn: () => number = () => performance.now(),
): MarkdownTheme {
	if (typeof base.highlightCode !== "function") return base;
	let cache: HighlightCacheEntry | undefined;
	const proxy = Object.create(base) as MarkdownTheme;

	proxy.highlightCode = (code: string, lang?: string): string[] => {
		const origHighlight = base.highlightCode;
		if (!origHighlight) return code.split("\n");
		const now = nowFn();
		const streaming = isStreaming();

		if (cache && cache.lang === lang) {
			if (cache.code === code) return cache.lines;
			if (streaming && now - cache.at < config.codeRefreshMs && code.startsWith(cache.code)) {
				const all = code.split("\n");
				const reusable = Math.min(cache.covered, all.length - 1);
				const out = cache.lines.slice(0, reusable);
				let rest = all.slice(reusable);
				if (rest.length > config.codeWindow) {
					const skipped = rest.length - config.codeWindow;
					for (const line of rest.slice(0, skipped)) {
						out.push(base.codeBlock ? base.codeBlock(line) : line);
					}
					rest = rest.slice(skipped);
				}
				if (rest.length > 0) {
					out.push(...origHighlight.call(base, rest.join("\n"), lang));
				}
				cache = { lang, code, lines: out, covered: all.length - 1, at: cache.at };
				return out;
			}
		}

		const lines = origHighlight.call(base, code, lang);
		cache = { lang, code, lines, covered: (code.match(/\n/g) ?? []).length, at: now };
		return lines;
	};

	return proxy;
}

/** Bounded LRU cache for wrapped & width-padded Markdown lines. */
export class WrappedLineCache {
	private readonly maxEntries: number;
	private readonly map = new Map<string, readonly string[]>();

	constructor(maxEntries: number) {
		this.maxEntries = Math.max(0, maxEntries);
	}

	get size(): number {
		return this.map.size;
	}

	clear(): void {
		this.map.clear();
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

		if (this.maxEntries <= 0) return compute();
		const key = `${width}\u0000${paddingX}\u0000${line}`;
		const hit = this.map.get(key);
		if (hit !== undefined) {
			// Refresh recency for true LRU eviction.
			this.map.delete(key);
			this.map.set(key, hit);
			return hit;
		}
		const result = compute();
		if (this.map.size >= this.maxEntries) {
			const oldest = this.map.keys().next();
			if (!oldest.done) this.map.delete(oldest.value);
		}
		this.map.set(key, result);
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
	const wrapCache = new WrappedLineCache(config.wrapCacheSize);
	const themeProxies = new WeakMap<AssistantMessageComponent, { base: MarkdownTheme; proxy: MarkdownTheme }>();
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
	const originalRenderBlock = markdownProto.renderBlock;

	assistantProto.updateContent = function (this: AssistantMessageComponent, message: unknown, isStreaming?: boolean) {
		try {
			const self = this as unknown as AssistantInternals;
			const streaming = isStreaming ?? self.isStreaming;

			// Wrap this component's markdownTheme once (and re-wrap if theme changes).
			if (self.markdownTheme && typeof self.markdownTheme.highlightCode === "function") {
				const existing = themeProxies.get(this);
				if (!existing || (existing.proxy !== self.markdownTheme && existing.base !== self.markdownTheme)) {
					const base = self.markdownTheme;
					const proxy = createStreamingThemeProxy(base, () => self.isStreaming === true, config);
					themeProxies.set(this, { base, proxy });
					self.markdownTheme = proxy;
				} else if (existing.base === self.markdownTheme) {
					self.markdownTheme = existing.proxy;
				}
			}

			// Optional streaming repaint throttle (PI_STREAM_TEXT_INTERVAL_MS).
			if (streaming && config.textIntervalMs > 0 && message && typeof message === "object") {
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
