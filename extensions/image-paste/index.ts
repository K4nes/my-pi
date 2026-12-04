import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ImageContent } from "@earendil-works/pi-ai";
import { Image, truncateToWidth } from "@earendil-works/pi-tui";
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

interface PastedImage {
	path: string;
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

	private previewLines(width: number): string[] {
		const text = this.getText();
		for (const token of this.previews.keys()) {
			if (!text.includes(token)) this.previews.delete(token);
		}
		const lines: string[] = [];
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
			lines.push(truncateToWidth(this.borderColor(` ${token}`), width, "…"));
			lines.push(...image.render(width));
		}
		if (lines.length > 0) lines.push("");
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
