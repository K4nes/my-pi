import { CustomEditor, type EditorTheme, type ExtensionAPI, type ExtensionContext, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
	Image,
	type TUI,
	deleteKittyImage,
	getCapabilities,
	getImageDimensions,
	matchesKey,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { extname } from "node:path";
import { fit } from "../shared/ui.ts";

const IMAGE_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
};

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const FILENAME_ANCHOR = /pi-clipboard-[A-Za-z0-9-]+\.(?:png|jpe?g|webp|gif)/gi;
const PATH_BODY_CHAR = /[A-Za-z0-9._~\-+@%/:\\ ]/;
const PATH_STOP_CHARS = new Set(["\n", "\r", '"', "'", "<", ">", "|", "?", "*"]);
const ROOT_BOUNDARY_CHAR = /[A-Za-z0-9._~\-+@%/:\\]/;
const HEADER_BYTES = 256 * 1024;

const PREVIEW_GAP = 2;

export interface PreviewBlock {
	label: string;
	imageLines: string[];
	width: number;
	kitty: boolean;
}

export interface ClipboardImageMatch {
	path: string;
	start: number;
	end: number;
}

export type AttachmentStatus = "ok" | "missing" | "too-big" | "unsupported-model";

export interface Attachment {
	id: number;
	token: string;
	path: string;
	status: AttachmentStatus;
	bytes?: number;
	width?: number;
	height?: number;
	kittyId?: number;
}

export interface AttachmentRegistryOptions {
	model?: ImageCapableModel;
	acceptsImages?: () => boolean;
	write?: (sequence: string) => void;
	maxBytes?: number;
}

export interface TrayStyle {
	selected?: (text: string) => string;
}

export interface ImageCapableModel {
	input?: readonly string[];
}

export function modelSupportsImages(model: ImageCapableModel | undefined): boolean {
	return !(model && !model.input?.includes("image"));
}

function isRootBoundary(text: string, index: number): boolean {
	if (index === 0) return true;
	const previous = text[index - 1] ?? "";
	return !ROOT_BOUNDARY_CHAR.test(previous);
}

function isValidPathCandidate(text: string, root: number, anchorEnd: number): boolean {
	const body = text.slice(root, anchorEnd);
	if (body.includes("://")) return false;
	const head = body.startsWith("\\\\") ? body.slice(2) : body;
	return !head.includes("//") && !head.includes("\\\\");
}

function findPathStart(text: string, anchorStart: number, anchorEnd: number): number | null {
	let scan = anchorStart;
	while (scan > 0) {
		const ch = text[scan - 1] ?? "";
		if (PATH_STOP_CHARS.has(ch) || !PATH_BODY_CHAR.test(ch)) break;
		scan -= 1;
	}
	const roots: number[] = [];
	for (let index = scan; index < anchorStart; index++) {
		const ch = text[index] ?? "";
		if (ch === "\\" && text[index + 1] === "\\" && isRootBoundary(text, index)) {
			roots.push(index);
		} else if (ch === "/" && text[index + 1] !== "/" && isRootBoundary(text, index)) {
			roots.push(index);
		} else if (
			/[A-Za-z]/.test(ch) &&
			text[index + 1] === ":" &&
			(text[index + 2] === "\\" || text[index + 2] === "/") &&
			isRootBoundary(text, index)
		) {
			roots.push(index);
		}
	}
	for (let index = roots.length - 1; index >= 0; index--) {
		const root = roots[index];
		if (root !== undefined && isValidPathCandidate(text, root, anchorEnd)) return root;
	}
	return null;
}

export function extractClipboardImageMatches(text: string): ClipboardImageMatch[] {
	const matches: ClipboardImageMatch[] = [];
	FILENAME_ANCHOR.lastIndex = 0;
	let lastEnd = 0;
	for (let match = FILENAME_ANCHOR.exec(text); match !== null; match = FILENAME_ANCHOR.exec(text)) {
		const filenameStart = match.index;
		const filenameEnd = filenameStart + match[0].length;
		const separator = filenameStart > 0 ? (text[filenameStart - 1] ?? "") : "";
		if (separator !== "/" && separator !== "\\") continue;
		const pathStart = findPathStart(text, filenameStart, filenameEnd);
		if (pathStart === null || pathStart < lastEnd) continue;
		const path = text.slice(pathStart, filenameEnd);
		if (!/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(path)) continue;
		let start = pathStart;
		let end = filenameEnd;
		const quoteBefore = pathStart > 0 ? (text[pathStart - 1] ?? "") : "";
		const quoteAfter = text[filenameEnd] ?? "";
		if ((quoteBefore === '"' || quoteBefore === "'") && quoteAfter === quoteBefore) {
			start = pathStart - 1;
			end = filenameEnd + 1;
		}
		matches.push({ path, start, end });
		lastEnd = end;
	}
	return matches;
}

export function extractClipboardImagePaths(text: string): string[] {
	return extractClipboardImageMatches(text).map((match) => match.path);
}

export function replaceClipboardImagePaths(
	text: string,
	replacer: (path: string, match: ClipboardImageMatch) => string,
): string {
	const matches = extractClipboardImageMatches(text);
	if (matches.length === 0) return text;
	let out = "";
	let cursor = 0;
	for (const match of matches) {
		out += text.slice(cursor, match.start) + replacer(match.path, match);
		cursor = match.end;
	}
	return out + text.slice(cursor);
}

/** Cell count encoded in a Kitty graphics command (`c=`), or undefined for text and iTerm2 lines. */
export function kittyColumns(line: string): number | undefined {
	const start = line.indexOf("\x1b_G");
	if (start === -1) return undefined;
	const controls = /\x1b_G([^;]*);/.exec(line.slice(start))?.[1] ?? "";
	const match = /(?:^|,)c=(\d+)(?:,|$)/.exec(controls);
	if (!match) return undefined;
	const columns = Number.parseInt(match[1] ?? "", 10);
	return Number.isFinite(columns) && columns > 0 ? columns : undefined;
}

/** Greedy row packing: place previews side by side until the next block would overflow. */
export function packPreviewRows(
	blocks: readonly { width: number }[],
	width: number,
	gap = PREVIEW_GAP,
): number[][] {
	const rows: number[][] = [];
	let row: number[] = [];
	let used = 0;
	for (let index = 0; index < blocks.length; index++) {
		const blockWidth = Math.max(1, Math.min(blocks[index]?.width ?? 1, width));
		const next = row.length === 0 ? blockWidth : used + gap + blockWidth;
		if (row.length > 0 && next > width) {
			rows.push(row);
			row = [index];
			used = blockWidth;
			continue;
		}
		row.push(index);
		used = next;
	}
	if (row.length > 0) rows.push(row);
	return rows;
}

/**
 * Join one row of previews. Text blocks are padded to their column; after a Kitty image the cursor
 * stays put (`C=1`), so a cursor-forward puts the next image beside it.
 */
export function joinPreviewRow(blocks: PreviewBlock[], gap = PREVIEW_GAP): string[] {
	if (blocks.length === 0) return [];
	const height = Math.max(...blocks.map((block) => 1 + block.imageLines.length));
	const lines: string[] = [];
	for (let index = 0; index < height; index++) {
		let line = "";
		for (let column = 0; column < blocks.length; column++) {
			const block = blocks[column];
			if (!block) continue;
			if (column > 0) {
				const previous = blocks[column - 1];
				const previousRaw = previous ? (index === 0 ? previous.label : (previous.imageLines[index - 1] ?? "")) : "";
				line +=
					previous?.kitty && index > 0 && previousRaw !== ""
						? `\x1b[${previous.width + gap}C`
						: " ".repeat(gap);
			}
			const raw = index === 0 ? block.label : (block.imageLines[index - 1] ?? "");
			line += raw;
			if (!block.kitty || index === 0) line += " ".repeat(Math.max(0, block.width - visibleWidth(raw)));
		}
		lines.push(line);
	}
	return lines;
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	const mb = bytes / (1024 * 1024);
	return `${mb.toFixed(1).replace(/\.0$/, "")} MB`;
}

export function skipReason(item: Pick<Attachment, "status" | "bytes">): string {
	switch (item.status) {
		case "missing":
			return "missing";
		case "too-big":
			return `too big (${formatBytes(item.bytes ?? 0)} > ${formatBytes(MAX_IMAGE_BYTES)})`;
		case "unsupported-model":
			return "model does not support image input";
		default:
			return "";
	}
}

function chipLabel(item: Attachment): string {
	switch (item.status) {
		case "ok": {
			const dimensions =
				item.width !== undefined && item.height !== undefined ? ` ${item.width}×${item.height}` : "";
			const size = item.bytes !== undefined ? ` ${formatBytes(item.bytes)}` : "";
			return `▣${item.id} ✓${dimensions}${size}`;
		}
		case "missing":
			return `▣${item.id} ⚠ missing`;
		case "too-big":
			return `▣${item.id} ✕ too big (${formatBytes(item.bytes ?? 0)})`;
		case "unsupported-model":
			return `▣${item.id} ✕ no vision`;
	}
}

function readImageHeader(path: string, mimeType: string): { width?: number; height?: number } {
	try {
		const fd = openSync(path, "r");
		try {
			const buffer = Buffer.alloc(HEADER_BYTES);
			const size = readSync(fd, buffer, 0, buffer.length, 0);
			const data = buffer.subarray(0, size).toString("base64");
			const dimensions = getImageDimensions(data, mimeType);
			return dimensions ? { width: dimensions.widthPx, height: dimensions.heightPx } : {};
		} finally {
			closeSync(fd);
		}
	} catch {
		return {};
	}
}

function classifyAttachment(path: string, supportsImages: boolean, maxBytes: number): Omit<Attachment, "id" | "token"> {
	const mimeType = IMAGE_MIME[extname(path).toLowerCase()];
	let stats: ReturnType<typeof statSync>;
	try {
		stats = statSync(path);
	} catch {
		return { path, status: "missing" };
	}
	if (!stats.isFile()) return { path, status: "missing" };
	const bytes = stats.size;
	if (bytes > maxBytes) return { path, status: "too-big", bytes };
	if (!supportsImages) return { path, status: "unsupported-model", bytes };
	if (!mimeType) return { path, status: "missing", bytes };
	const dimensions = readImageHeader(path, mimeType);
	return { path, status: "ok", bytes, ...dimensions };
}

export class AttachmentRegistry {
	private items: Attachment[] = [];
	private cursor = 0;
	private nextId = 1;
	private model: ImageCapableModel | undefined;
	private readonly acceptsImagesOverride: (() => boolean) | undefined;
	private write: ((sequence: string) => void) | undefined;
	private readonly maxBytes: number;

	constructor(options: AttachmentRegistryOptions = {}) {
		this.model = options.model;
		this.acceptsImagesOverride = options.acceptsImages;
		this.write = options.write;
		this.maxBytes = options.maxBytes ?? MAX_IMAGE_BYTES;
	}

	get all(): readonly Attachment[] {
		return this.items;
	}

	get length(): number {
		return this.items.length;
	}

	get selectedIndex(): number {
		return this.cursor;
	}

	get selected(): Attachment | undefined {
		return this.items[this.cursor];
	}

	setModel(model: ImageCapableModel | undefined): void {
		this.model = model;
	}

	setWriter(write: ((sequence: string) => void) | undefined): void {
		this.write = write;
	}

	supportsImages(): boolean {
		if (this.acceptsImagesOverride) return this.acceptsImagesOverride();
		return modelSupportsImages(this.model);
	}

	add(path: string, options?: { model?: ImageCapableModel }): Attachment {
		const supportsImages =
			options && "model" in options ? modelSupportsImages(options.model) : this.supportsImages();
		const classified = classifyAttachment(path, supportsImages, this.maxBytes);
		const id = this.nextId++;
		const item: Attachment = { id, token: `[image #${id}]`, ...classified };
		this.items.push(item);
		return item;
	}

	get(id: number): Attachment | undefined {
		return this.items.find((item) => item.id === id);
	}

	setKittyId(id: number, kittyId: number): void {
		const item = this.get(id);
		if (item) item.kittyId = kittyId;
	}

	selectNext(): void {
		if (this.items.length === 0) {
			this.cursor = 0;
			return;
		}
		this.cursor = (this.cursor + 1) % this.items.length;
	}

	selectPrev(): void {
		if (this.items.length === 0) {
			this.cursor = 0;
			return;
		}
		this.cursor = (this.cursor - 1 + this.items.length) % this.items.length;
	}

	forget(id: number): void {
		const index = this.items.findIndex((item) => item.id === id);
		if (index === -1) return;
		const [item] = this.items.splice(index, 1);
		if (item?.kittyId !== undefined) this.write?.(deleteKittyImage(item.kittyId));
		if (this.items.length === 0) {
			this.cursor = 0;
		} else if (index < this.cursor) {
			this.cursor -= 1;
		} else if (this.cursor >= this.items.length) {
			this.cursor = this.items.length - 1;
		}
	}

	removeSelected(): Attachment | undefined {
		const item = this.selected;
		if (!item) return undefined;
		this.forget(item.id);
		return item;
	}

	forgetAll(write?: (sequence: string) => void): void {
		const sink = write ?? this.write;
		for (const item of this.items) {
			if (item.kittyId !== undefined) sink?.(deleteKittyImage(item.kittyId));
		}
		this.items = [];
		this.cursor = 0;
	}

	renderTray(width: number, style: TrayStyle = {}): string {
		if (width <= 0 || this.items.length === 0) return "";
		const chips = this.items.map((item, index) => {
			const label = chipLabel(item);
			return index === this.cursor && style.selected ? style.selected(label) : label;
		});
		return fit(chips.join(" · "), width);
	}
}

let activeRegistry = new AttachmentRegistry();

function readImage(path: string): { data: string; mimeType: string } | null {
	const mimeType = IMAGE_MIME[extname(path).toLowerCase()];
	if (!mimeType) return null;
	try {
		if (statSync(path).size > MAX_IMAGE_BYTES) return null;
		return { data: readFileSync(path).toString("base64"), mimeType };
	} catch {
		return null;
	}
}

function removeTokenFromText(text: string, token: string): string {
	return text
		.replaceAll(token, "")
		.replace(/[ \t]{2,}/g, " ")
		.replace(/^ +| +$/g, "");
}

class ImagePasteEditor extends CustomEditor {
	private readonly previews = new Map<number, Image>();
	private readonly registry: AttachmentRegistry;
	private readonly editorTheme: EditorTheme;

	constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, registry: AttachmentRegistry) {
		super(tui, theme, keybindings);
		this.registry = registry;
		this.editorTheme = theme;
		registry.setWriter((sequence) => {
			if (getCapabilities().images === "kitty") this.tui.terminal.write(sequence);
		});
	}

	insertTextAtCursor(text: string): void {
		const matches = extractClipboardImageMatches(text);
		if (matches.length === 0) {
			super.insertTextAtCursor(text);
			return;
		}
		let replacement = "";
		let cursor = 0;
		for (const match of matches) {
			const attachment = this.registry.add(match.path);
			replacement += text.slice(cursor, match.start) + attachment.token;
			cursor = match.end;
		}
		replacement += text.slice(cursor);
		const position = this.getCursor();
		const line = this.getLines()[position.line] ?? "";
		const before = position.col > 0 ? line[position.col - 1] : "";
		const after = line[position.col] ?? "";
		const leading = before && !/\s/.test(before) ? " " : "";
		const trailing = !after || !/\s/.test(after) ? " " : "";
		super.insertTextAtCursor(`${leading}${replacement}${trailing}`);
	}

	handleInput(data: string): void {
		if (this.registry.length > 0) {
			if (matchesKey(data, "ctrl+left")) {
				this.registry.selectPrev();
				return;
			}
			if (matchesKey(data, "ctrl+right")) {
				this.registry.selectNext();
				return;
			}
			if (matchesKey(data, "ctrl+x")) {
				this.removeSelectedAttachment();
				return;
			}
		}
		super.handleInput(data);
	}

	private removeSelectedAttachment(): void {
		const item = this.registry.selected;
		if (!item) return;
		this.previews.delete(item.id);
		this.registry.removeSelected();
		this.setText(removeTokenFromText(this.getText(), item.token));
	}

	private previewBlocks(width: number): PreviewBlock[] {
		const text = this.getText();
		for (const item of [...this.registry.all]) {
			if (!text.includes(item.token)) {
				this.previews.delete(item.id);
				this.registry.forget(item.id);
			}
		}
		for (const id of [...this.previews.keys()]) {
			const item = this.registry.get(id);
			if (!item || item.status !== "ok") this.previews.delete(id);
		}
		const blocks: PreviewBlock[] = [];
		for (const item of this.registry.all) {
			if (item.status !== "ok" || !text.includes(item.token)) continue;
			let image = this.previews.get(item.id);
			if (!image) {
				const data = readImage(item.path);
				if (!data) continue;
				image = new Image(
					data.data,
					data.mimeType,
					{ fallbackColor: (value) => this.borderColor(value) },
					{ maxWidthCells: 48, maxHeightCells: 6, filename: "pasted image" },
				);
				this.previews.set(item.id, image);
			}
			const imageLines = [...image.render(width)];
			const kittyId = image.getImageId();
			if (kittyId !== undefined) this.registry.setKittyId(item.id, kittyId);
			const columns = kittyColumns(imageLines[0] ?? "");
			const label = truncateToWidth(this.borderColor(` ${item.token}`), width, "…");
			const imageWidth = columns ?? Math.max(0, ...imageLines.map((line) => visibleWidth(line)));
			blocks.push({
				label,
				imageLines,
				width: Math.min(width, Math.max(visibleWidth(label), imageWidth, 1)),
				kitty: columns !== undefined,
			});
		}
		return blocks;
	}

	private previewLines(width: number): string[] {
		const blocks = this.previewBlocks(width);
		if (blocks.length === 0) return [];
		// Side by side needs explicit Kitty placement; other protocols draw an image at the cursor, so
		// composing two on one line would overlap them.
		const rows = blocks.every((block) => block.kitty)
			? packPreviewRows(blocks, width)
			: blocks.map((_block, index) => [index]);
		const lines: string[] = [];
		for (const row of rows) {
			if (lines.length > 0) lines.push("");
			const rowBlocks = row
				.map((index) => blocks[index])
				.filter((block): block is PreviewBlock => block !== undefined);
			lines.push(...joinPreviewRow(rowBlocks));
		}
		lines.push("");
		return lines;
	}

	render(width: number): string[] {
		const lines = super.render(width);
		const preview = this.previewLines(width);
		const tray = this.registry.renderTray(width, {
			selected: (text) => this.editorTheme.selectList.selectedText(text),
		});
		const above = tray ? [...preview, tray] : preview;
		return above.length > 0 ? [...above, ...lines] : lines;
	}
}

function transformInput(
	text: string,
	images: ImageContent[],
	ctx: ExtensionContext,
	registry: AttachmentRegistry,
): { text: string; images: ImageContent[]; changed: boolean; skipped: Attachment[] } {
	let changed = false;
	const imagesOut = [...images];
	const attachedPaths = new Set<string>();
	const skipped: Attachment[] = [];
	registry.setModel(ctx.model);

	const rawMatches = extractClipboardImageMatches(text);
	if (rawMatches.length > 0) {
		let out = "";
		let cursor = 0;
		for (const match of rawMatches) {
			const attachment = registry.add(match.path);
			out += text.slice(cursor, match.start) + attachment.token;
			cursor = match.end;
		}
		text = out + text.slice(cursor);
		changed = true;
	}

	for (const attachment of [...registry.all]) {
		if (!text.includes(attachment.token)) {
			registry.forget(attachment.id);
			continue;
		}
		if (attachment.status !== "ok") {
			skipped.push(attachment);
			text = removeTokenFromText(text, attachment.token);
			changed = true;
			continue;
		}
		const image = readImage(attachment.path);
		if (!image) {
			skipped.push({ ...attachment, status: "missing" });
			text = removeTokenFromText(text, attachment.token);
			changed = true;
			continue;
		}
		if (!attachedPaths.has(attachment.path)) {
			attachedPaths.add(attachment.path);
			imagesOut.push({ type: "image", data: image.data, mimeType: image.mimeType });
			changed = true;
		}
	}

	registry.forgetAll();
	return { text, images: imagesOut, changed, skipped };
}

export default function imagePaste(pi: ExtensionAPI): void {
	const installEditor = (ctx: ExtensionContext): void => {
		activeRegistry.forgetAll();
		activeRegistry = new AttachmentRegistry({ model: ctx.model });
		if (ctx.mode === "tui") {
			const registry = activeRegistry;
			ctx.ui.setEditorComponent((tui, theme, keybindings) => new ImagePasteEditor(tui, theme, keybindings, registry));
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		installEditor(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		installEditor(ctx);
	});

	pi.on("model_select", async (event) => {
		activeRegistry.setModel(event.model);
	});

	pi.on("session_shutdown", async () => {
		activeRegistry.forgetAll();
		activeRegistry = new AttachmentRegistry();
	});

	pi.on("input", async (event, ctx) => {
		const result = transformInput(event.text, event.images ?? [], ctx, activeRegistry);
		for (const item of result.skipped) {
			ctx.ui.notify(`image-paste: skipped ${item.path} (${skipReason(item)})`, "warning");
		}
		if (!result.changed) return { action: "continue" };
		return { action: "transform", text: result.text, images: result.images };
	});
}
