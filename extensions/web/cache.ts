import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CacheEntry {
	url: string;
	etag: string;
	lastModified: string;
	contentType: string;
	body: string;
	storedAt: number;
	accessedAt: number;
}

export type CacheWrite = Omit<CacheEntry, "storedAt" | "accessedAt">;

export interface WebCacheOptions {
	dir?: string;
	maxEntries?: number;
	maxBytes?: number;
}

export interface WebCache {
	get(url: string): CacheEntry | undefined;
	put(input: CacheWrite): CacheEntry;
	remove(url: string): void;
	entries(): CacheEntry[];
}

const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const ENTRY_OVERHEAD_BYTES = 256;

export function cacheDir(): string {
	const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	return join(agentDir, "web-cache");
}

function entrySize(entry: CacheEntry): number {
	return Buffer.byteLength(entry.body) + entry.url.length + entry.contentType.length + ENTRY_OVERHEAD_BYTES;
}

function parseEntry(text: string): CacheEntry | undefined {
	try {
		const value = JSON.parse(text) as Partial<CacheEntry> | null;
		if (!value || typeof value.url !== "string" || typeof value.body !== "string") return undefined;
		return {
			url: value.url,
			etag: typeof value.etag === "string" ? value.etag : "",
			lastModified: typeof value.lastModified === "string" ? value.lastModified : "",
			contentType: typeof value.contentType === "string" ? value.contentType : "",
			body: value.body,
			storedAt: typeof value.storedAt === "number" ? value.storedAt : 0,
			accessedAt: typeof value.accessedAt === "number" ? value.accessedAt : 0,
		};
	} catch {
		return undefined;
	}
}

export function createWebCache(options: WebCacheOptions = {}): WebCache {
	const dir = options.dir ?? cacheDir();
	const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const recent = new Map<string, number>();
	let stamp = 0;
	let sequence = 0;

	// Monotonic so entries written inside one millisecond still order deterministically.
	const touch = () => {
		stamp = Math.max(Date.now(), stamp + 1);
		return stamp;
	};
	const fileFor = (url: string) => join(dir, `${createHash("sha256").update(url).digest("hex")}.json`);

	const read = (file: string): CacheEntry | undefined => {
		try {
			return parseEntry(readFileSync(file, "utf8"));
		} catch {
			return undefined;
		}
	};

	const write = (entry: CacheEntry) => {
		mkdirSync(dir, { recursive: true });
		const file = fileFor(entry.url);
		const temp = `${file}.${process.pid}.${(sequence += 1)}.tmp`;
		writeFileSync(temp, JSON.stringify(entry));
		renameSync(temp, file);
	};

	const entries = (): CacheEntry[] => {
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			return [];
		}
		const found: CacheEntry[] = [];
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			const entry = read(join(dir, name));
			if (entry) found.push(entry);
		}
		return found;
	};

	const lastUsed = (entry: CacheEntry) => recent.get(entry.url) ?? entry.accessedAt;

	const evict = () => {
		const all = entries().sort((left, right) => lastUsed(left) - lastUsed(right));
		let bytes = all.reduce((total, entry) => total + entrySize(entry), 0);
		let count = all.length;
		for (const entry of all) {
			if (count <= maxEntries && bytes <= maxBytes) break;
			rmSync(fileFor(entry.url), { force: true });
			recent.delete(entry.url);
			count -= 1;
			bytes -= entrySize(entry);
		}
	};

	return {
		get(url) {
			const entry = read(fileFor(url));
			if (!entry || entry.url !== url) return undefined;
			recent.set(url, touch());
			return entry;
		},
		put(input) {
			mkdirSync(dir, { recursive: true });
			const entry: CacheEntry = { ...input, storedAt: touch(), accessedAt: stamp };
			write(entry);
			recent.set(entry.url, entry.accessedAt);
			evict();
			return entry;
		},
		remove(url) {
			rmSync(fileFor(url), { force: true });
			recent.delete(url);
		},
		entries,
	};
}
