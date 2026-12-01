#!/usr/bin/env node
// Applies the edits in manifest.json to the installed Pi release and records the
// result in state.json, which /doctor reads. `pi update` replaces the release
// directory, so run this again after updating Pi.
//
//   node streaming-perf.mjs           apply, write state.json
//   node streaming-perf.mjs --check   report only, write nothing
import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdtempSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(join(here, "manifest.json"), "utf8"));
const statePath = join(here, "state.json");
const checkOnly = process.argv.includes("--check");

const agentDir = process.env.PI_CODING_AGENT_DIR || join(process.env.HOME, ".pi", "agent");
const root = process.env.PI_INSTALL_ROOT || join(agentDir, "install");
const versionFile = join(root, "current-version");

function currentVersion() {
	if (!existsSync(versionFile)) {
		throw new Error(`no ${versionFile}. Is Pi installed with the managed installer?`);
	}
	return readFileSync(versionFile, "utf8").trim();
}

let version;
try {
	version = currentVersion();
} catch (error) {
	console.error(error.message);
	process.exit(1);
}
const chunks = join(root, "releases", version, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "chunks");

function writeState(state) {
	writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

function sha256(text) {
	return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

// Chunk names carry a content hash, so locate code by shape: one chunk must hold
// every needle, or the port is ambiguous and must be done by hand.
function findChunk(selector) {
	const files = existsSync(chunks) ? readdirSync(chunks).filter((name) => name.endsWith(".js")) : [];
	const hits = files
		.map((name) => join(chunks, name))
		.filter((file) => selector.every((needle) => readFileSync(file, "utf8").includes(needle)));
	if (hits.length !== 1) {
		throw new Error(`expected one chunk containing ${selector.join(", ")}, found ${hits.length}`);
	}
	return hits[0];
}

function snippet(name) {
	const text = manifest.snippets[name];
	if (typeof text !== "string") throw new Error(`manifest has no snippet "${name}"`);
	return text;
}

function applyOps(source, edit) {
	let text = source;
	edit.ops.forEach((op, index) => {
		const label = `edit "${edit.id}" op ${index + 1}`;
		if (typeof op.find === "string") {
			if (!text.includes(op.find)) throw new Error(`${label}: text not found. Port the edit by hand.`);
			text = text.replace(op.find, op.with.replace(/\{\{([^}]+)\}\}/g, (_, name) => snippet(name.trim())));
			return;
		}
		if (typeof op.append === "string") {
			text += snippet(op.append);
			return;
		}
		if (op.insertBefore) {
			const at = text.indexOf(op.insertBefore.anchor);
			if (at < 0) throw new Error(`${label}: anchor "${op.insertBefore.anchor}" not found.`);
			text = text.slice(0, at) + snippet(op.insertBefore.snippet) + text.slice(at);
			return;
		}
		throw new Error(`${label}: no find, append, or insertBefore.`);
	});
	return text;
}

function syntaxOk(file) {
	const tmp = join(mkdtempSync(join(tmpdir(), "pi-patch-")), "check.mjs");
	copyFileSync(file, tmp);
	try {
		execFileSync(process.execPath, ["--check", tmp], { stdio: "pipe" });
		return true;
	} catch (error) {
		console.error(String(error.stderr || error));
		return false;
	}
}

const state = {
	piVersion: version,
	validatedFor: manifest.validatedFor,
	appliedAt: new Date().toISOString(),
	status: "applied",
	edits: [],
	error: undefined,
};

if (version !== manifest.validatedFor) {
	console.log(`note: manifest was validated for Pi ${manifest.validatedFor}, applying to Pi ${version}`);
}

const pending = new Map();
const failures = [];

for (const edit of manifest.edits) {
	let file;
	try {
		file = findChunk(edit.selector);
	} catch (error) {
		failures.push({ id: edit.id, message: error.message });
		console.log(`✗ ${edit.name}: ${error.message}`);
		continue;
	}
	const current = pending.get(file) ?? readFileSync(file, "utf8");
	if (current.includes(edit.marker)) {
		console.log(`✓ ${edit.name}: already applied in ${file.split("/").pop()}`);
		state.edits.push({ id: edit.id, chunk: file.split("/").pop(), result: "already", sha256: sha256(current) });
		continue;
	}
	try {
		pending.set(file, applyOps(current, edit));
		console.log(`${checkOnly ? "~" : "+"} ${edit.name}: ${checkOnly ? "would apply to" : "applied to"} ${file.split("/").pop()}`);
		state.edits.push({ id: edit.id, chunk: file.split("/").pop(), result: "applied", sha256: "" });
	} catch (error) {
		failures.push({ id: edit.id, message: error.message });
		console.log(`✗ ${edit.name}: ${error.message}`);
	}
}

if (checkOnly) {
	const applied = state.edits.length === manifest.edits.length;
	state.status = applied ? "applied" : "unported";
	state.error = failures[0]?.message;
	console.log(`\n${applied ? "all edits are in place" : "edits are missing"} for Pi ${version}`);
	process.exit(applied ? 0 : 1);
}

if (failures.length === 0) {
	for (const [file, content] of pending) {
		const backup = `${file}.pre-stream-perf`;
		if (!existsSync(backup)) copyFileSync(file, backup);
		writeFileSync(file, content);
		if (!syntaxOk(file)) {
			writeFileSync(file, readFileSync(backup, "utf8"));
			failures.push({ id: file.split("/").pop(), message: "syntax check failed; rolled back" });
			console.error(`rolled back ${file}`);
			break;
		}
	}
	for (const entry of state.edits) {
		if (entry.result !== "applied") continue;
		const file = join(chunks, entry.chunk);
		entry.sha256 = sha256(readFileSync(file, "utf8"));
	}
}

if (failures.length > 0) {
	state.status = failures.length === manifest.edits.length ? "unported" : "partial";
	state.error = failures.map((item) => `${item.id}: ${item.message}`).join("; ");
	writeState(state);
	console.error(`\nPatch state: ${state.status}. ${state.error}`);
	console.error("The release is unchanged for the failed edits. Port the manifest by hand.");
	process.exit(1);
}

writeState(state);
console.log(`\nStreaming render patches are active for Pi ${version}.`);
console.log(`state: ${statePath}`);
