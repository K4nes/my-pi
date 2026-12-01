#!/bin/sh
# Copies my-pi into the Pi agent folder and sets the two settings it needs.
# Safe to run again: it replaces the files and keeps your other settings.
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
agent_dir=${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}
settings=$agent_dir/settings.json

if [ ! -d "$agent_dir" ]; then
	echo "Pi agent folder not found: $agent_dir" >&2
	echo "Start Pi once, or set PI_CODING_AGENT_DIR." >&2
	exit 1
fi

mkdir -p "$agent_dir/extensions" "$agent_dir/themes"

# Folder per feature. shared/ is not an extension: the others import it.
extensions="ask-user footer image-paste open permissions servers subagent todos tool-rows web workbench shared"

rm -rf "$agent_dir/extensions/pi-dev"
for name in $extensions; do
	rm -rf "$agent_dir/extensions/$name"
	cp -R "$root/extensions/$name" "$agent_dir/extensions/$name"
done
cp "$root/extensions/startup-panel.ts" "$agent_dir/extensions/startup-panel.ts"
cp "$root/themes/pi-dev.json" "$agent_dir/themes/pi-dev.json"
echo "copied $extensions and the theme to $agent_dir"

# The streaming patch is data plus an applier. state.json is left alone: it records
# what the last run did, and install.sh must not claim a patch it did not apply.
mkdir -p "$agent_dir/patches"
cp "$root"/patches/manifest.json "$root"/patches/streaming-perf.mjs "$root"/patches/README.md "$agent_dir/patches/"
echo "copied the optional streaming patch to $agent_dir/patches (not applied)"

if command -v node >/dev/null 2>&1; then
	AGENT_SETTINGS=$settings node -e '
const fs = require("fs");
const path = process.env.AGENT_SETTINGS;
const settings = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, "utf8")) : {};
settings.theme = "pi-dev";
settings.quietStartup = "header";
fs.writeFileSync(path, JSON.stringify(settings, null, 2) + "\n");
'
	echo "set theme and quietStartup in $settings"
elif command -v python3 >/dev/null 2>&1; then
	AGENT_SETTINGS=$settings python3 -c '
import json, os, pathlib
path = pathlib.Path(os.environ["AGENT_SETTINGS"])
settings = json.loads(path.read_text()) if path.exists() else {}
settings.update({"theme": "pi-dev", "quietStartup": "header"})
path.write_text(json.dumps(settings, indent=2) + "\n")
'
	echo "set theme and quietStartup in $settings"
else
	echo "node and python3 are missing. Add these keys to $settings by hand:" >&2
	echo '  "theme": "pi-dev",' >&2
	echo '  "quietStartup": "header"' >&2
fi

echo
echo "Done. Start Pi again, then run /doctor."
echo
echo "Optional: the streaming patch is copied but not applied. It edits Pi's"
echo "own bundle and must be reapplied after every pi update. Read"
echo "$agent_dir/patches/README.md, then run:"
echo "  node $agent_dir/patches/streaming-perf.mjs"
