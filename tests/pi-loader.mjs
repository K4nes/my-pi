import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const agentDir = process.env.PI_CODING_AGENT_DIR || join(process.env.HOME ?? "", ".pi", "agent");
const installRoot = process.env.PI_INSTALL_ROOT || join(agentDir, "install");
const versionFile = join(installRoot, "current-version");
const hint =
	"Point PI_INSTALL_ROOT at the Pi install directory (the one holding current-version and releases/), or PI_CODING_AGENT_DIR at the agent directory.";

function fail(detail) {
	throw new Error(`pi-loader: ${detail}\n${hint}`);
}

let version = "";
try {
	version = readFileSync(versionFile, "utf8").trim();
} catch (error) {
	fail(`cannot read ${versionFile} (${error.code ?? error.message}).`);
}
if (!version) fail(`${versionFile} is empty.`);

const releaseModules = join(installRoot, "releases", version, "node_modules");
if (!existsSync(releaseModules)) {
	fail(`${releaseModules} is missing, so ${versionFile} is stale (reinstall Pi or fix the version file).`);
}

const releaseAnchor = pathToFileURL(join(releaseModules, "_pi_loader_anchor.mjs")).href;
// Bare packages the repo takes from Pi's own dependency tree; everything else resolves normally.
const fromRelease = /^(?:@earendil-works\/pi-[a-z0-9-]+|typebox)(?:\/|$)/;

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (!fromRelease.test(specifier)) return nextResolve(specifier, context);
		try {
			return nextResolve(specifier, { ...context, parentURL: releaseAnchor });
		} catch (error) {
			fail(`cannot resolve "${specifier}" from ${releaseModules} (${error.message}).`);
		}
	},
});
