#!/bin/sh
# Removes what install.sh installed. Only paths listed in .my-pi-manifest.json are
# removed, so folders and files you added to the agent folder stay untouched.
set -eu

usage() {
	cat <<'EOF'
usage: uninstall.sh [--force]
  --force  remove the my-pi extension folders when no manifest exists (ownership unknown)
EOF
}

force=0
for arg in "$@"; do
	case $arg in
		--force) force=1 ;;
		-h|--help) usage; exit 0 ;;
		*)
			usage >&2
			echo "unknown argument: $arg" >&2
			exit 2
			;;
	esac
done

agent_dir=${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}
install_root=${PI_INSTALL_ROOT:-$agent_dir/install}
settings=$agent_dir/settings.json
manifest=$agent_dir/.my-pi-manifest.json
state=$agent_dir/.my-pi

extensions="shared ask-user footer image-paste open permissions servers shell-timeout stream-perf subagent todos tool-rows web workbench"

if [ ! -d "$agent_dir" ]; then
	echo "Pi agent folder not found: $agent_dir" >&2
	exit 1
fi
if ! command -v node >/dev/null 2>&1; then
	echo "node is required: uninstall.sh reads and writes JSON with it." >&2
	exit 1
fi

tmp=$(mktemp -d "${TMPDIR:-/tmp}/my-pi-uninstall.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

cat >"$tmp/helper.mjs" <<'NODE'
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const [command, ...args] = process.argv.slice(2);

function fail(message) {
	process.stderr.write(`${message}\n`);
	process.exit(3);
}

function readJson(file) {
	if (!existsSync(file)) return undefined;
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		fail(`${file} is not valid JSON: ${error.message}`);
	}
}

function writeJson(file, value) {
	writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
	renameSync(`${file}.tmp`, file);
}

function restore(settings, key, installed, prior) {
	if (settings[key] !== installed) return false;
	if (prior && key in prior) {
		if (prior[key] === null) delete settings[key];
		else settings[key] = prior[key];
	} else {
		settings[key] = key === "theme" ? "system" : false;
	}
	return true;
}

if (command === "check-settings") {
	readJson(args[0]);
} else if (command === "restore-settings") {
	const [settingsPath, manifestPath] = args;
	const settings = readJson(settingsPath);
	if (settings === undefined) process.exit(0);
	const prior = (readJson(manifestPath) ?? {}).priorSettings;
	const changed = [
		restore(settings, "theme", "pi-dev", prior),
		restore(settings, "quietStartup", "header", prior),
	];
	if (changed.includes(true)) writeJson(settingsPath, settings);
} else if (command === "owned") {
	const owned = readJson(args[0]);
	if (!owned) process.exit(0);
	const files = Object.keys(owned.files ?? {}).sort();
	const folders = [...(owned.folders ?? [])].sort().reverse();
	process.stdout.write(`${[...files, ...folders].join("\n")}\n`);
} else {
	fail(`unknown helper command: ${command}`);
}
NODE

drop_owned() {
	node "$tmp/helper.mjs" owned "$manifest" >"$tmp/owned"
	while IFS= read -r rel; do
		[ -n "$rel" ] || continue
		[ -e "$agent_dir/$rel" ] || continue
		if [ -d "$agent_dir/$rel" ]; then
			rmdir "$agent_dir/$rel" 2>/dev/null || true
		else
			rm -f "$agent_dir/$rel"
		fi
	done <"$tmp/owned"
}

if [ -f "$manifest" ]; then
	node "$tmp/helper.mjs" check-settings "$settings"
	drop_owned
	node "$tmp/helper.mjs" restore-settings "$settings" "$manifest"
	echo "removed the files listed in $manifest"
elif [ "$force" = 1 ]; then
	node "$tmp/helper.mjs" check-settings "$settings"
	for name in $extensions; do
		rm -rf "$agent_dir/extensions/$name"
	done
	rm -f "$agent_dir/extensions/startup-panel.ts" "$agent_dir/themes/pi-dev.json"
	node "$tmp/helper.mjs" restore-settings "$settings" "$manifest"
	echo "removed the my-pi extension folders from $agent_dir"
else
	echo "No manifest at $manifest, so uninstall.sh cannot tell my-pi files from yours." >&2
	echo "Re-run with --force to remove these paths from $agent_dir:" >&2
	for name in $extensions; do
		echo "  extensions/$name" >&2
	done
	echo "  extensions/startup-panel.ts" >&2
	echo "  themes/pi-dev.json" >&2
	exit 1
fi

if [ -d "$agent_dir/extensions/pi-dev" ]; then
	rm -rf "$agent_dir/extensions/pi-dev"
	echo "removed legacy $agent_dir/extensions/pi-dev"
fi

# Restore any legacy bundle backups left from older my-pi installs.
for restored in "$install_root"/releases/*/node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks/*.pre-stream-perf; do
	[ -e "$restored" ] || continue
	mv "$restored" "${restored%.pre-stream-perf}"
	echo "restored ${restored%.pre-stream-perf}"
done
if [ -d "$agent_dir/patches" ]; then
	rm -rf "$agent_dir/patches"
	echo "removed deprecated $agent_dir/patches"
fi

rm -f "$manifest"
rm -rf "$state"

echo
echo "Done. Start Pi again."
