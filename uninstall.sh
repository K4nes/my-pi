#!/bin/sh
# Removes the files install.sh copied and puts the two settings back if they still match my-pi.
set -eu

agent_dir=${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}
install_root=${PI_INSTALL_ROOT:-$agent_dir/install}
settings=$agent_dir/settings.json

for name in ask-user footer image-paste open permissions servers stream-perf subagent todos tool-rows web workbench shared; do
	rm -rf "$agent_dir/extensions/$name"
done
rm -f "$agent_dir/extensions/startup-panel.ts"
rm -f "$agent_dir/themes/pi-dev.json"
echo "removed extensions and theme from $agent_dir"

# Restore any legacy bundle backups left from older my-pi installs.
for backup in "$install_root"/releases/*/node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks/*.pre-stream-perf; do
	[ -e "$backup" ] || continue
	mv "$backup" "${backup%.pre-stream-perf}"
done
rm -rf "$agent_dir/patches"

if command -v node >/dev/null 2>&1; then
	AGENT_SETTINGS=$settings node -e '
const fs = require("fs");
const path = process.env.AGENT_SETTINGS;
if (!fs.existsSync(path)) process.exit(0);
const settings = JSON.parse(fs.readFileSync(path, "utf8"));
if (settings.theme === "pi-dev") settings.theme = "system";
if (settings.quietStartup === "header") settings.quietStartup = false;
fs.writeFileSync(path, JSON.stringify(settings, null, 2) + "\n");
'
	echo "restored my-pi settings in $settings"
elif command -v python3 >/dev/null 2>&1; then
	AGENT_SETTINGS=$settings python3 -c '
import json, os, pathlib
path = pathlib.Path(os.environ["AGENT_SETTINGS"])
if not path.exists():
    raise SystemExit(0)
settings = json.loads(path.read_text())
if settings.get("theme") == "pi-dev":
    settings["theme"] = "system"
if settings.get("quietStartup") == "header":
    settings["quietStartup"] = False
path.write_text(json.dumps(settings, indent=2) + "\n")
'
	echo "restored my-pi settings in $settings"
else
	echo "node and python3 are missing. Reset \"theme\" and \"quietStartup\" in $settings by hand." >&2
fi

echo
echo "Done. Start Pi again."
