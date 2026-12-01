#!/bin/sh
# Removes the files install.sh copied and puts the two settings back.
set -eu

agent_dir=${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}
settings=$agent_dir/settings.json

for name in ask-user footer image-paste open permissions servers subagent todos tool-rows web workbench shared; do
	rm -rf "$agent_dir/extensions/$name"
done
rm -f "$agent_dir/extensions/startup-panel.ts"
rm -f "$agent_dir/themes/pi-dev.json"
echo "removed extensions and theme from $agent_dir"

# Put the release back before deleting the patch tooling, so Pi is not left
# running patched chunks with no manifest that explains them.
for backup in "$agent_dir"/install/releases/*/node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks/*.pre-stream-perf; do
	[ -e "$backup" ] || continue
	mv "$backup" "${backup%.pre-stream-perf}"
done
rm -rf "$agent_dir/patches"
echo "restored the patched Pi chunks and removed $agent_dir/patches"

if command -v node >/dev/null 2>&1; then
	AGENT_SETTINGS=$settings node -e '
const fs = require("fs");
const path = process.env.AGENT_SETTINGS;
if (!fs.existsSync(path)) process.exit(0);
const settings = JSON.parse(fs.readFileSync(path, "utf8"));
settings.theme = "system";
settings.quietStartup = false;
fs.writeFileSync(path, JSON.stringify(settings, null, 2) + "\n");
'
	echo "set theme to system and quietStartup to false"
elif command -v python3 >/dev/null 2>&1; then
	AGENT_SETTINGS=$settings python3 -c '
import json, os, pathlib
path = pathlib.Path(os.environ["AGENT_SETTINGS"])
if not path.exists():
    raise SystemExit(0)
settings = json.loads(path.read_text())
settings.update({"theme": "system", "quietStartup": False})
path.write_text(json.dumps(settings, indent=2) + "\n")
'
	echo "set theme to system and quietStartup to false"
else
	echo "node and python3 are missing. Set \"theme\": \"system\" and \"quietStartup\": false by hand." >&2
fi

echo
echo "Done. Start Pi again."
