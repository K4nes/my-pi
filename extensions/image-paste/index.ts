import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ImageContent } from "@earendil-works/pi-ai";
import { Image, deleteKittyImage, getCapabilities, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";

const IMAGE_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
};

// Matches both Unix (/tmp/pi-clipboard-...) and Windows (C:\...\pi-clipboard-...) temp paths.
const TEMP_IMAGE_PATH = /((?:[A-Za-z]:[\\/]|\/)[^\s]*?pi-clipboard-[A-Za-z0-9-]+\.(?:png|jpe?g|webp|gif))/gi;

const PREVIEW_GAP = 2;

interface PastedImage {
	path: string;
}

export interface PreviewBlock {
	label: string;
	imageLines: string[];
	width: number;
	kitty: boolean;
}

const pastedImages = new Map<string, PastedImage>();
let nextImageId = 1;

function isTempImagePath(text: string): string | null {
	const path = text.trim();
	if (!/[/\\]pi-clipboard-[A-Za-z0-9-]+\.(?:png|jpe?g|webp|gif)$/i.test(path)) return null;
	try {
		return statSync(path).isFile() ? path : null;
	} catch {
		return null;
	}
}

function readImage(path: string): { data: string; mimeType: string } | null {
	const mimeType = IMAGE_MIME[extname(path).toLowerCase()];
	if (!mimeType) return null;
	try {
		return { data: readFileSync(path).toString("base64"), mimeType };
	} catch {
		return null;
	}
}

function supportsImages(ctx: ExtensionContext): boolean {
	return ctx.model?.input.includes("image") === true;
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

class ImagePasteEditor extends CustomEditor {
	private readonly previews = new Map<string, Image>();

	insertTextAtCursor(text: string): void {
		const path = isTempImagePath(text);
		if (!path) {
			super.insertTextAtCursor(text);
			return;
		}
		const token = `[image #${nextImageId++}]`;
		pastedImages.set(token, { path });
		const cursor = this.getCursor();
		const line = this.getLines()[cursor.line] ?? "";
		const before = cursor.col > 0 ? line[cursor.col - 1] : "";
		const after = line[cursor.col] ?? "";
		const leading = before && !/\s/.test(before) ? " " : "";
		const trailing = !after || !/\s/.test(after) ? " " : "";
		super.insertTextAtCursor(`${leading}${token}${trailing}`);
	}

	/** Drop a stale preview and its Kitty placement, which the TUI only tracks for the first image in a line. */
	private forget(token: string): void {
		const image = this.previews.get(token);
		const imageId = image?.getImageId();
		if (imageId !== undefined && getCapabilities().images === "kitty") {
			this.tui.terminal.write(deleteKittyImage(imageId));
		}
		this.previews.delete(token);
	}

	private previewBlocks(width: number): PreviewBlock[] {
		const text = this.getText();
		for (const token of [...this.previews.keys()]) {
			if (!text.includes(token)) this.forget(token);
		}
		const blocks: PreviewBlock[] = [];
		for (const [token, pasted] of pastedImages) {
			if (!text.includes(token)) continue;
			let image = this.previews.get(token);
			if (!image) {
				const data = readImage(pasted.path);
				if (!data) continue;
				image = new Image(
					data.data,
					data.mimeType,
					{ fallbackColor: (value) => this.borderColor(value) },
					{ maxWidthCells: 48, maxHeightCells: 6, filename: "pasted image" },
				);
				this.previews.set(token, image);
			}
			const imageLines = [...image.render(width)];
			const columns = kittyColumns(imageLines[0] ?? "");
			const label = truncateToWidth(this.borderColor(` ${token}`), width, "…");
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
		return preview.length > 0 ? [...preview, ...lines] : lines;
	}
}

function transformInput(
	text: string,
	images: ImageContent[],
	ctx: ExtensionContext,
): { text: string; images: ImageContent[]; changed: boolean } {
	let changed = false;
	const attachedPaths = new Set<string>();
	const skippedPaths = new Set<string>();
	const imagesOut = [...images];

	const attach = (path: string): boolean => {
		if (!supportsImages(ctx)) return false;
		const image = readImage(path);
		if (!image) return false;
		if (attachedPaths.has(path)) return true;
		attachedPaths.add(path);
		imagesOut.push({ type: "image", data: image.data, mimeType: image.mimeType });
		return true;
	};

	for (const [token, image] of [...pastedImages.entries()]) {
		if (!text.includes(token)) continue;
		pastedImages.delete(token);
		if (attach(image.path)) {
			changed = true;
		} else {
			skippedPaths.add(image.path);
			text = text.replaceAll(token, image.path);
			changed = true;
		}
	}

	text = text.replace(TEMP_IMAGE_PATH, (match, path: string) => {
		if (skippedPaths.has(path) || !attach(path)) return match;
		changed = true;
		const token = `[image #${nextImageId++}]`;
		return match.replace(path, token);
	});

	return { text, images: imagesOut, changed };
}

export default function imagePaste(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		pastedImages.clear();
		nextImageId = 1;
		if (ctx.mode === "tui") {
			ctx.ui.setEditorComponent((tui, theme, keybindings) => new ImagePasteEditor(tui, theme, keybindings));
		}
	});

	pi.on("session_shutdown", async () => {
		pastedImages.clear();
	});

	pi.on("input", async (event, ctx) => {
		const result = transformInput(event.text, event.images ?? [], ctx);
		if (!result.changed) return { action: "continue" };
		return { action: "transform", text: result.text, images: result.images };
	});
}
