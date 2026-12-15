import { createHash } from "node:crypto";
import { dirname, join, relative } from "node:path";

export interface DoctorFeature {
	name: string;
	path: string;
	expectedTools?: readonly string[];
}

export type DoctorStatus = "ok" | "warn" | "error" | "info";

export interface DoctorRow {
	status: DoctorStatus;
	label: string;
	detail: string;
}

export interface DoctorInput {
	agentDir: string;
	features: readonly DoctorFeature[];
	settings: { theme?: string; quietStartup?: string };
	tools: readonly string[];
	promptCount: number;
	skillCount: number;
	providerCount: number;
	modelCount: number;
	sessionDir: string;
	gitVersion?: string;
	exists?: (path: string) => boolean;
	readFile?: (path: string) => string | undefined;
	hash?: (content: string) => string;
}

export interface DoctorReport {
	ok: boolean;
	rows: DoctorRow[];
	installed: string[];
	missing: string[];
	missingTools: string[];
	manifestPresent: boolean;
	manifestProblems: string[];
}

interface Manifest {
	version?: unknown;
	files?: Record<string, string>;
	folders?: string[];
}

function parseManifest(text: string): Manifest | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const candidate = parsed as Manifest;
	if (typeof candidate.files !== "object" || candidate.files === null) return undefined;
	const files: Record<string, string> = {};
	for (const [key, value] of Object.entries(candidate.files)) {
		if (typeof value === "string") files[key] = value;
	}
	return {
		version: candidate.version,
		files,
		folders: Array.isArray(candidate.folders) ? candidate.folders.filter((folder): folder is string => typeof folder === "string") : [],
	};
}

function extensionFolder(agentDir: string, feature: DoctorFeature): string | undefined {
	const rel = relative(agentDir, dirname(feature.path)).split("\\").join("/");
	return rel.startsWith("extensions/") ? rel : undefined;
}

/** A missing extension, a missing tool, or a broken manifest is an error, never a green row. */
export function runDoctor(input: DoctorInput): DoctorReport {
	const exists = input.exists ?? (() => false);
	const readFile = input.readFile ?? (() => undefined);
	const hash = input.hash ?? ((content: string) => createHash("sha256").update(content).digest("hex"));

	const sharedPresent = exists(join(input.agentDir, "extensions", "shared", "session-state.ts"));
	const installedFeatures = input.features.filter((feature) => exists(feature.path));
	const missingFeatures = input.features.filter((feature) => !exists(feature.path));
	const installed = installedFeatures.map((feature) => feature.name);
	const missing = missingFeatures.map((feature) => feature.name);
	const expectedTools = installedFeatures.flatMap((feature) => [...(feature.expectedTools ?? [])]);
	const missingTools = expectedTools.filter((name) => !input.tools.includes(name));

	const manifestPath = join(input.agentDir, ".my-pi-manifest.json");
	const manifestText = exists(manifestPath) ? readFile(manifestPath) : undefined;
	const manifest = manifestText ? parseManifest(manifestText) : undefined;
	const manifestProblems: string[] = [];
	if (manifestText !== undefined) {
		if (!manifest) {
			manifestProblems.push("manifest is not valid JSON");
		} else {
			for (const [rel, expected] of Object.entries(manifest.files ?? {})) {
				const content = readFile(join(input.agentDir, rel));
				if (content === undefined) manifestProblems.push(`missing ${rel}`);
				else if (hash(content) !== expected) manifestProblems.push(`changed ${rel}`);
			}
			const folders = new Set(manifest.folders ?? []);
			if (folders.size === 0) manifestProblems.push("manifest lists no extension folders");
			for (const feature of input.features) {
				const folder = extensionFolder(input.agentDir, feature);
				if (!folder || folders.size === 0) continue;
				if (!folders.has(folder)) manifestProblems.push(`manifest is missing ${folder}`);
			}
		}
	}

	const rows: DoctorRow[] = [];

	const themePresent = exists(join(input.agentDir, "themes", "pi-dev.json"));
	const themeOk = themePresent && input.settings.theme === "pi-dev";
	rows.push({
		status: themeOk ? "ok" : "warn",
		label: "theme",
		detail: themeOk
			? "pi-dev active"
			: !themePresent
				? "themes/pi-dev.json is missing"
				: `settings.theme is ${input.settings.theme ?? "unset"}, expected pi-dev`,
	});

	const extensionsBroken = !sharedPresent || installed.length === 0 || missing.length > 0;
	rows.push({
		status: extensionsBroken ? "error" : "ok",
		label: "extensions",
		detail: !sharedPresent
			? "extensions/shared/ is missing"
			: installed.length === 0
				? `none installed (expected ${input.features.length} in ${input.agentDir})`
				: missing.length > 0
					? `${installed.length}/${input.features.length} installed, missing ${missing.join(", ")}`
					: `${installed.length}/${input.features.length} installed`,
	});

	rows.push({
		status: missingTools.length > 0 ? "error" : expectedTools.length === 0 ? "info" : "ok",
		label: "tools",
		detail:
			missingTools.length > 0
				? `missing ${missingTools.join(", ")}`
				: expectedTools.length === 0
					? "no expected tools declared by the installed extensions"
					: expectedTools.join(", "),
	});

	if (manifestText === undefined) {
		rows.push({ status: "info", label: "manifest", detail: `no manifest at ${manifestPath}` });
	} else {
		rows.push({
			status: manifestProblems.length > 0 ? "error" : "ok",
			label: "manifest",
			detail:
				manifestProblems.length > 0
					? manifestProblems.slice(0, 4).join(", ")
					: `${Object.keys(manifest?.files ?? {}).length} files match`,
		});
	}

	rows.push({ status: input.promptCount > 0 ? "ok" : "info", label: "prompts", detail: `${input.promptCount} loaded` });
	rows.push({ status: input.skillCount > 0 ? "ok" : "info", label: "skills", detail: `${input.skillCount} loaded` });
	rows.push({
		status: input.providerCount > 0 ? "ok" : "error",
		label: "providers",
		detail:
			input.providerCount > 0
				? `${input.providerCount} provider(s) · ${input.modelCount} model(s)`
				: "none — run /login",
	});
	rows.push({
		status: input.gitVersion ? "ok" : "error",
		label: "git",
		detail: input.gitVersion || "missing",
	});
	rows.push({ status: "info", label: "sessions", detail: input.sessionDir });

	return {
		ok: rows.every((row) => row.status !== "error"),
		rows,
		installed,
		missing,
		missingTools,
		manifestPresent: manifestText !== undefined,
		manifestProblems,
	};
}
