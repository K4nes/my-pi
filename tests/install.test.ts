import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = dirname(dirname(fileURLToPath(import.meta.url)));

const EXTENSIONS = [
	"shared",
	"ask-user",
	"footer",
	"image-paste",
	"open",
	"permissions",
	"servers",
	"shell-timeout",
	"stream-perf",
	"subagent",
	"todos",
	"tool-rows",
	"web",
	"workbench",
];

function sandbox(t: { after: (fn: () => void) => void }): string {
	const dir = mkdtempSync(join(tmpdir(), "my-pi-install-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function env(agentDir: string) {
	return { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_INSTALL_ROOT: join(agentDir, "install") };
}

function run(script: string, agentDir: string, args: string[] = []) {
	return spawnSync("sh", [join(repo, script), ...args], { env: env(agentDir), encoding: "utf8" });
}

function runPath(scriptPath: string, agentDir: string, args: string[] = []) {
	return spawnSync("sh", [scriptPath, ...args], { env: env(agentDir), encoding: "utf8" });
}

function json(file: string) {
	return JSON.parse(readFileSync(file, "utf8"));
}

function sha256(file: string) {
	return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function walk(dir: string, prefix = ""): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const rel = `${prefix}${entry.name}`;
		if (entry.isDirectory()) out.push(...walk(join(dir, entry.name), `${rel}/`));
		else out.push(rel);
	}
	return out;
}

function sourceFiles(): string[] {
	const files = ["extensions/startup-panel.ts", "themes/pi-dev.json"];
	for (const name of EXTENSIONS) files.push(...walk(join(repo, "extensions", name), `extensions/${name}/`));
	return files.sort();
}

function tree(dir: string): string[] {
	return existsSync(dir) ? walk(dir).sort() : [];
}

function install(agentDir: string): void {
	const result = run("install.sh", agentDir);
	assert.equal(result.status, 0, result.stderr);
}

test("install: a fresh install copies every feature folder, the theme, and a valid manifest", (t) => {
	const agentDir = sandbox(t);
	writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify({ theme: "system", quietStartup: true, model: "x/y" }, null, 2)}\n`);

	install(agentDir);

	for (const name of EXTENSIONS) {
		const dir = join(agentDir, "extensions", name);
		assert.ok(existsSync(dir), `${name} was not installed`);
		assert.ok(readdirSync(dir).length > 0, `${name} was installed empty`);
	}

	const manifest = json(join(agentDir, ".my-pi-manifest.json"));
	const expected = sourceFiles();
	assert.equal(manifest.version, 1);
	assert.equal(typeof manifest.installedAt, "string");
	assert.match(manifest.installedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
	assert.deepEqual(Object.keys(manifest.files).sort(), expected);
	for (const rel of expected) assert.equal(manifest.files[rel], sha256(join(agentDir, rel)), rel);
	assert.deepEqual(
		[...manifest.folders].sort(),
		EXTENSIONS.map((name) => `extensions/${name}`).sort(),
	);
	assert.deepEqual(manifest.priorSettings, { existed: true, theme: "system", quietStartup: true });

	assert.deepEqual(json(join(agentDir, "settings.json")), {
		theme: "pi-dev",
		quietStartup: "header",
		model: "x/y",
	});
});

test("install --verify: passes on a clean install and reports changed or missing files", (t) => {
	const agentDir = sandbox(t);
	assert.notEqual(run("install.sh", agentDir, ["--verify"]).status, 0, "verify must fail without a manifest");

	install(agentDir);
	const clean = run("install.sh", agentDir, ["--verify"]);
	assert.equal(clean.status, 0, clean.stderr);
	assert.match(clean.stdout, /files match/);

	writeFileSync(join(agentDir, "extensions/todos/index.ts"), "// drift\n");
	const changed = run("install.sh", agentDir, ["--verify"]);
	assert.notEqual(changed.status, 0);
	assert.match(changed.stdout, /changed extensions\/todos\/index\.ts/);

	rmSync(join(agentDir, "extensions/web/web-utils.ts"));
	const missing = run("install.sh", agentDir, ["--verify"]);
	assert.notEqual(missing.status, 0);
	assert.match(missing.stdout, /missing extensions\/web\/web-utils\.ts/);
});

test("install --dry-run: an empty agent folder is left byte for byte unchanged", (t) => {
	const agentDir = sandbox(t);
	const before = tree(agentDir);

	const result = run("install.sh", agentDir, ["--dry-run"]);

	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(tree(agentDir), before);
	assert.deepEqual(readdirSync(agentDir), []);
	assert.match(result.stdout, /^add {5}extensions\/shared$/m);
	assert.match(result.stdout, /^add {5}themes\/pi-dev\.json$/m);
	assert.match(result.stdout, /theme \(unset\) -> "pi-dev"/);
});

test("install: refuses to overwrite a folder my-pi does not own, and --force backs it up", (t) => {
	const agentDir = sandbox(t);
	mkdirSync(join(agentDir, "extensions", "web"), { recursive: true });
	writeFileSync(join(agentDir, "extensions", "web", "custom.ts"), "export const mine = true;\n");

	const refused = run("install.sh", agentDir);
	assert.notEqual(refused.status, 0);
	assert.match(refused.stderr, /extensions\/web/);
	assert.match(refused.stderr, /--force/);
	assert.equal(readFileSync(join(agentDir, "extensions", "web", "custom.ts"), "utf8"), "export const mine = true;\n");
	assert.equal(existsSync(join(agentDir, ".my-pi")), false, "a refused install must not leave state behind");
	assert.equal(existsSync(join(agentDir, "extensions", "ask-user")), false);

	const forced = run("install.sh", agentDir, ["--force"]);
	assert.equal(forced.status, 0, forced.stderr);
	assert.ok(existsSync(join(agentDir, "extensions", "web", "index.ts")));
	assert.equal(readFileSync(join(agentDir, ".my-pi", "backup", "extensions", "web", "custom.ts"), "utf8"), "export const mine = true;\n");
});

test("install: running a symlinked copy of install.sh still finds the repo", (t) => {
	const agentDir = sandbox(t);
	const linkDir = sandbox(t);
	const first = join(linkDir, "first-link");
	const second = join(linkDir, "second-link");
	symlinkSync(join(repo, "install.sh"), first);
	symlinkSync(first, second);

	const result = runPath(second, agentDir);

	assert.equal(result.status, 0, result.stderr);
	assert.ok(existsSync(join(agentDir, "extensions", "shared", "ui.ts")));
	assert.ok(existsSync(join(agentDir, ".my-pi-manifest.json")));
});

test("install: an unreadable settings.json fails before anything is installed", (t) => {
	const agentDir = sandbox(t);
	const broken = '{ "theme": ';
	writeFileSync(join(agentDir, "settings.json"), broken);

	const result = run("install.sh", agentDir);

	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /settings\.json/);
	assert.match(result.stderr, /stopped before changing anything/);
	assert.equal(readFileSync(join(agentDir, "settings.json"), "utf8"), broken);
	assert.deepEqual(readdirSync(agentDir), ["settings.json"]);
});

test("install --rollback: restores the files and settings from before the last install", (t) => {
	const agentDir = sandbox(t);
	const settings = join(agentDir, "settings.json");
	const todos = join(agentDir, "extensions", "todos", "index.ts");
	writeFileSync(settings, '{ "theme": "system" }\n');
	install(agentDir);

	writeFileSync(todos, "// hand edited\n");
	writeFileSync(settings, '{ "theme": "light" }\n');
	install(agentDir);

	assert.notEqual(readFileSync(todos, "utf8"), "// hand edited\n", "the second install replaces the edited file");

	const rollback = run("install.sh", agentDir, ["--rollback"]);

	assert.equal(rollback.status, 0, rollback.stderr);
	assert.equal(readFileSync(todos, "utf8"), "// hand edited\n");
	assert.equal(readFileSync(settings, "utf8"), '{ "theme": "light" }\n');
	assert.equal(json(join(agentDir, ".my-pi-manifest.json")).priorSettings.theme, "system");

	const empty = sandbox(t);
	const none = run("install.sh", empty, ["--rollback"]);
	assert.notEqual(none.status, 0);
	assert.match(none.stderr, /Nothing to roll back to/);
});

test("uninstall: removes manifest-owned paths, keeps foreign ones, and restores settings", (t) => {
	const agentDir = sandbox(t);
	const settings = join(agentDir, "settings.json");
	writeFileSync(settings, `${JSON.stringify({ theme: "system", quietStartup: true, model: "x/y" })}\n`);
	install(agentDir);

	mkdirSync(join(agentDir, "extensions", "my-custom"), { recursive: true });
	writeFileSync(join(agentDir, "extensions", "my-custom", "index.ts"), "export const mine = true;\n");
	writeFileSync(join(agentDir, "extensions", "web", "custom.ts"), "export const also = true;\n");
	mkdirSync(join(agentDir, "extensions", "pi-dev"), { recursive: true });
	writeFileSync(join(agentDir, "extensions", "pi-dev", "index.ts"), "legacy\n");

	const result = run("uninstall.sh", agentDir);

	assert.equal(result.status, 0, result.stderr);
	assert.equal(existsSync(join(agentDir, "extensions", "shared")), false);
	assert.equal(existsSync(join(agentDir, "extensions", "startup-panel.ts")), false);
	assert.equal(existsSync(join(agentDir, "themes", "pi-dev.json")), false);
	assert.equal(existsSync(join(agentDir, "extensions", "pi-dev")), false);
	assert.equal(readFileSync(join(agentDir, "extensions", "my-custom", "index.ts"), "utf8"), "export const mine = true;\n");
	assert.equal(readFileSync(join(agentDir, "extensions", "web", "custom.ts"), "utf8"), "export const also = true;\n");
	assert.equal(existsSync(join(agentDir, "extensions", "web", "index.ts")), false);
	assert.deepEqual(json(settings), { theme: "system", quietStartup: true, model: "x/y" });
	assert.equal(existsSync(join(agentDir, ".my-pi-manifest.json")), false);
	assert.equal(existsSync(join(agentDir, ".my-pi")), false);
});

test("uninstall: an unreadable settings.json is left untouched and nothing is removed", (t) => {
	const agentDir = sandbox(t);
	install(agentDir);
	const broken = '{ "theme": ';
	writeFileSync(join(agentDir, "settings.json"), broken);

	const result = run("uninstall.sh", agentDir);

	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /settings\.json/);
	assert.equal(readFileSync(join(agentDir, "settings.json"), "utf8"), broken);
	assert.ok(existsSync(join(agentDir, "extensions", "shared")));
});

test("uninstall: an upgrade keeps the settings recorded before the first install", (t) => {
	const agentDir = sandbox(t);
	const settings = join(agentDir, "settings.json");
	writeFileSync(settings, '{ "theme": "system" }\n');
	install(agentDir);
	install(agentDir);

	assert.equal(json(join(agentDir, ".my-pi-manifest.json")).priorSettings.theme, "system");

	const result = run("uninstall.sh", agentDir);

	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(json(settings), { theme: "system" });
});

test("uninstall: without a manifest it refuses to guess, and --force keeps foreign folders", (t) => {
	const agentDir = sandbox(t);
	const foreign = join(agentDir, "extensions", "my-custom", "index.ts");
	mkdirSync(join(agentDir, "extensions", "my-custom"), { recursive: true });
	writeFileSync(foreign, "export const mine = true;\n");

	const refused = run("uninstall.sh", agentDir);
	assert.notEqual(refused.status, 0);
	assert.match(refused.stderr, /--force/);
	assert.equal(readFileSync(foreign, "utf8"), "export const mine = true;\n");

	const forced = run("uninstall.sh", agentDir, ["--force"]);
	assert.equal(forced.status, 0, forced.stderr);
	assert.equal(readFileSync(foreign, "utf8"), "export const mine = true;\n");
});
