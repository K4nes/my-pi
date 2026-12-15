import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteKittyImage, visibleWidth } from "@earendil-works/pi-tui";
import {
	AttachmentRegistry,
	MAX_IMAGE_BYTES,
	extractClipboardImagePaths,
	replaceClipboardImagePaths,
} from "../extensions/image-paste/index.ts";

function writePng(path: string, width: number, height: number): void {
	const buffer = Buffer.alloc(33);
	buffer.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
	buffer.writeUInt32BE(width, 16);
	buffer.writeUInt32BE(height, 20);
	writeFileSync(path, buffer);
}

test("image-paste: extracts Unix, Windows drive, and UNC clipboard paths", () => {
	assert.deepEqual(extractClipboardImagePaths("/tmp/pi-clipboard-123.png"), ["/tmp/pi-clipboard-123.png"]);
	assert.deepEqual(extractClipboardImagePaths("/var/folders/ab/cd/T/pi-clipboard-abc.png"), [
		"/var/folders/ab/cd/T/pi-clipboard-abc.png",
	]);
	assert.deepEqual(extractClipboardImagePaths("/tmp/my dir/pi-clipboard-1.png"), ["/tmp/my dir/pi-clipboard-1.png"]);
	assert.deepEqual(
		extractClipboardImagePaths("C:\\Users\\John Smith\\AppData\\Local\\Temp\\pi-clipboard-123.png"),
		["C:\\Users\\John Smith\\AppData\\Local\\Temp\\pi-clipboard-123.png"],
	);
	assert.deepEqual(extractClipboardImagePaths("C:/Users/John Smith/AppData/Local/Temp/pi-clipboard-123.png"), [
		"C:/Users/John Smith/AppData/Local/Temp/pi-clipboard-123.png",
	]);
	assert.deepEqual(extractClipboardImagePaths("\\\\fileserver\\shared docs\\pi-clipboard-2.webp"), [
		"\\\\fileserver\\shared docs\\pi-clipboard-2.webp",
	]);
});

test("image-paste: quoted paths drop quotes and multiple paths extract in order", () => {
	assert.deepEqual(extractClipboardImagePaths('"/tmp/my dir/pi-clipboard-1.png"'), [
		"/tmp/my dir/pi-clipboard-1.png",
	]);
	assert.deepEqual(extractClipboardImagePaths("'C:\\Users\\John Smith\\Temp\\pi-clipboard-3.jpeg'"), [
		"C:\\Users\\John Smith\\Temp\\pi-clipboard-3.jpeg",
	]);
	const text =
		"first /tmp/a/pi-clipboard-1.png then C:\\Temp\\pi-clipboard-2.jpg and \\\\srv\\share\\pi-clipboard-3.gif";
	assert.deepEqual(extractClipboardImagePaths(text), [
		"/tmp/a/pi-clipboard-1.png",
		"C:\\Temp\\pi-clipboard-2.jpg",
		"\\\\srv\\share\\pi-clipboard-3.gif",
	]);
	assert.equal(
		replaceClipboardImagePaths('see "/tmp/my dir/pi-clipboard-1.png" now', () => "[image #1]"),
		"see [image #1] now",
	);
});

test("image-paste: non-clipboard paths stay untouched", () => {
	const text = "photo /tmp/photo.png and C:\\Users\\John Smith\\photo.jpg and https://example.com/pi-clipboard-1.png";
	assert.deepEqual(extractClipboardImagePaths(text), []);
	assert.equal(replaceClipboardImagePaths(text, () => "[image #1]"), text);
});

test("image-paste: registry classifies ok, missing, too-big, and unsupported-model", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-image-paste-"));
	try {
		const okPath = join(dir, "pi-clipboard-ok.png");
		writePng(okPath, 412, 220);
		const bigPath = join(dir, "pi-clipboard-big.png");
		writePng(bigPath, 10, 10);
		truncateSync(bigPath, MAX_IMAGE_BYTES + 1);

		const registry = new AttachmentRegistry({ model: { input: ["text", "image"] } });
		const ok = registry.add(okPath);
		assert.equal(ok.status, "ok");
		assert.equal(ok.bytes, 33);
		assert.equal(ok.width, 412);
		assert.equal(ok.height, 220);

		const missing = registry.add(join(dir, "pi-clipboard-missing.png"));
		assert.equal(missing.status, "missing");

		const tooBig = registry.add(bigPath);
		assert.equal(tooBig.status, "too-big");
		assert.equal(tooBig.bytes, MAX_IMAGE_BYTES + 1);

		const noVision = new AttachmentRegistry({ model: { input: ["text"] } });
		const unsupported = noVision.add(okPath);
		assert.equal(unsupported.status, "unsupported-model");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("image-paste: registry selection navigation and removeSelected", () => {
	const registry = new AttachmentRegistry();
	for (const id of [1, 2, 3]) {
		registry.add(`/tmp/pi-clipboard-${id}.png`);
	}
	assert.equal(registry.length, 3);
	assert.equal(registry.selectedIndex, 0);
	assert.equal(registry.selected?.id, 1);

	registry.selectNext();
	assert.equal(registry.selected?.id, 2);
	registry.selectNext();
	assert.equal(registry.selected?.id, 3);
	registry.selectNext();
	assert.equal(registry.selected?.id, 1);
	registry.selectPrev();
	assert.equal(registry.selected?.id, 3);

	registry.selectPrev();
	assert.equal(registry.selected?.id, 2);
	const removed = registry.removeSelected();
	assert.equal(removed?.id, 2);
	assert.equal(registry.length, 2);
	assert.deepEqual(
		registry.all.map((item) => item.id),
		[1, 3],
	);
	assert.equal(registry.selected?.id, 3);
});

test("image-paste: forget and forgetAll emit Kitty deletes for every preview id", () => {
	const registry = new AttachmentRegistry();
	const first = registry.add("/tmp/pi-clipboard-1.png");
	const second = registry.add("/tmp/pi-clipboard-2.png");
	const third = registry.add("/tmp/pi-clipboard-3.png");
	registry.setKittyId(first.id, 101);
	registry.setKittyId(second.id, 202);
	registry.setKittyId(third.id, 303);

	const forgotten: string[] = [];
	registry.setWriter((sequence) => forgotten.push(sequence));
	registry.forget(first.id);
	assert.deepEqual(forgotten, [deleteKittyImage(101)]);
	assert.equal(registry.length, 2);

	const cleared: string[] = [];
	registry.forgetAll((sequence) => cleared.push(sequence));
	assert.deepEqual(cleared, [deleteKittyImage(202), deleteKittyImage(303)]);
	assert.equal(registry.length, 0);
	assert.deepEqual(registry.all, []);
});

test("image-paste: chip tray clamps to width and shows status icons", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-image-paste-"));
	try {
		const okPath = join(dir, "pi-clipboard-ok.png");
		writePng(okPath, 412, 220);
		const bigPath = join(dir, "pi-clipboard-big.png");
		writePng(bigPath, 10, 10);
		truncateSync(bigPath, Math.round(6.2 * 1024 * 1024));

		const registry = new AttachmentRegistry({ model: { input: ["text", "image"] } });
		registry.add(okPath);
		registry.add(join(dir, "pi-clipboard-missing.png"));
		registry.add(bigPath);
		registry.add(okPath, { model: { input: ["text"] } });

		for (const width of [20, 40, 80]) {
			assert.equal(visibleWidth(registry.renderTray(width)), width);
		}
		const wide = registry.renderTray(120);
		assert.equal(visibleWidth(wide), 120);
		assert.ok(wide.includes("✓"));
		assert.ok(wide.includes("412×220"));
		assert.ok(wide.includes("⚠ missing"));
		assert.ok(wide.includes("✕ too big (6.2 MB)"));
		assert.ok(wide.includes("✕ no vision"));

		registry.selectNext();
		const highlighted = registry.renderTray(120, { selected: (text) => `**${text}**` });
		assert.equal(visibleWidth(highlighted), 120);
		assert.ok(highlighted.includes("**▣2 ⚠ missing**"));

		assert.equal(new AttachmentRegistry().renderTray(40), "");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
