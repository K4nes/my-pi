import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const agentDir = process.env.PI_CODING_AGENT_DIR || join(process.env.HOME ?? "", ".pi", "agent");
const installRoot = process.env.PI_INSTALL_ROOT || join(agentDir, "install");
const versionFile = join(installRoot, "current-version");

if (existsSync(versionFile)) {
	const version = readFileSync(versionFile, "utf8").trim();
	const parentURL = pathToFileURL(
		join(installRoot, "releases", version, "node_modules", "_virtual_anchor.mjs"),
	).href;
	registerHooks({
		resolve(specifier, context, nextResolve) {
			try {
				return nextResolve(specifier, context);
			} catch (error) {
				if (!specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("node:")) {
					return nextResolve(specifier, { ...context, parentURL });
				}
				throw error;
			}
		},
	});
}
