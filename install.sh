#!/bin/sh
# Copies my-pi into the Pi agent folder and sets the two settings it needs.
# Each copied file is hashed into .my-pi-manifest.json, so --verify, --rollback,
# and uninstall.sh touch only files my-pi owns.
set -eu

usage() {
	cat <<'EOF'
usage: install.sh [--force] [--dry-run] [--verify] [--rollback]
  --force     replace folders and files my-pi does not own (they are backed up first)
  --dry-run   print the plan and change nothing
  --verify    check installed files against .my-pi-manifest.json
  --rollback  restore the backup taken before the last install
EOF
}

action=install
force=0
dry_run=0
for arg in "$@"; do
	case $arg in
		--force) force=1 ;;
		--dry-run) dry_run=1 ;;
		--verify) action=verify ;;
		--rollback) action=rollback ;;
		-h|--help) usage; exit 0 ;;
		*)
			usage >&2
			echo "unknown argument: $arg" >&2
			exit 2
			;;
	esac
done
if [ "$action" != install ] && [ "$dry_run" = 1 ]; then
	echo "--dry-run applies only to a normal install." >&2
	exit 2
fi

# A symlinked install.sh must still find the repo it lives in.
script=$0
script_dir=$(dirname -- "$script")
hops=0
while [ -L "$script" ]; do
	hops=$((hops + 1))
	if [ "$hops" -gt 40 ]; then
		echo "too many symlinks to follow from $0" >&2
		exit 1
	fi
	link=$(readlink "$script")
	case $link in
		/*) script=$link ;;
		*) script=$script_dir/$link ;;
	esac
	script_dir=$(dirname -- "$script")
done
root=$(CDPATH= cd -- "$script_dir" && pwd -P)

agent_dir=${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}
install_root=${PI_INSTALL_ROOT:-$agent_dir/install}
settings=$agent_dir/settings.json
manifest=$agent_dir/.my-pi-manifest.json
state=$agent_dir/.my-pi
backup=$state/backup
staging=$state/staging.$$

if [ ! -d "$agent_dir" ]; then
	echo "Pi agent folder not found: $agent_dir" >&2
	echo "Start Pi once, or set PI_CODING_AGENT_DIR." >&2
	exit 1
fi
if ! command -v node >/dev/null 2>&1; then
	echo "node is required: install.sh reads and writes JSON and hashes files with it." >&2
	exit 1
fi

tmp=$(mktemp -d "${TMPDIR:-/tmp}/my-pi-install.XXXXXX")
cleanup() {
	rm -rf "$tmp" "$staging" "$state/backup.new.$$"
	rm -f "$manifest.tmp"
}
trap cleanup EXIT

cat >"$tmp/helper.mjs" <<'NODE'
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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

function hashFile(file) {
	return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function collectFiles(dir, prefix, files) {
	const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
	for (const entry of entries) {
		const rel = `${prefix}${entry.name}`;
		if (entry.isDirectory()) collectFiles(join(dir, entry.name), `${rel}/`, files);
		else files[rel] = hashFile(join(dir, entry.name));
	}
	return files;
}

function describe(value) {
	return value === null ? "(unset)" : JSON.stringify(value);
}

if (command === "plan-settings") {
	const [settingsPath, outPath] = args;
	const current = readJson(settingsPath);
	const settings = current ?? {};
	const prior = {
		existed: current !== undefined,
		theme: settings.theme === undefined ? null : settings.theme,
		quietStartup: settings.quietStartup === undefined ? null : settings.quietStartup,
	};
	writeJson(outPath, prior);
	process.stdout.write(`theme ${describe(prior.theme)} -> "pi-dev", quietStartup ${describe(prior.quietStartup)} -> "header"\n`);
} else if (command === "prior-settings") {
	const [manifestPath, outPath] = args;
	const owned = readJson(manifestPath);
	const priorSettings = owned && owned.priorSettings;
	if (priorSettings && typeof priorSettings === "object") writeJson(outPath, priorSettings);
} else if (command === "apply-settings") {
	const settingsPath = args[0];
	const settings = readJson(settingsPath) ?? {};
	settings.theme = "pi-dev";
	settings.quietStartup = "header";
	writeJson(settingsPath, settings);
} else if (command === "manifest") {
	const [stagingPath, outPath, folders, priorPath, installedAt] = args;
	const prior = readJson(priorPath) ?? {};
	writeFileSync(
		outPath,
		`${JSON.stringify(
			{
				version: 1,
				installedAt,
				files: collectFiles(stagingPath, "", {}),
				folders: folders.split(" ").filter(Boolean),
				priorSettings: {
					existed: prior.existed === true,
					theme: prior.theme ?? null,
					quietStartup: prior.quietStartup ?? null,
				},
			},
			null,
			2,
		)}\n`,
	);
} else if (command === "owned") {
	const owned = readJson(args[0]);
	if (!owned) process.exit(0);
	const files = Object.keys(owned.files ?? {}).sort();
	const folders = [...(owned.folders ?? [])].sort().reverse();
	process.stdout.write(`${[...files, ...folders].join("\n")}\n`);
} else if (command === "verify") {
	const [agentDir, manifestPath] = args;
	const owned = readJson(manifestPath);
	if (!owned) fail(`no manifest at ${manifestPath}`);
	const entries = Object.entries(owned.files ?? {});
	if (entries.length === 0) fail(`${manifestPath} lists no files`);
	let bad = 0;
	for (const [rel, expected] of entries) {
		const file = join(agentDir, rel);
		if (!existsSync(file)) {
			process.stdout.write(`missing ${rel}\n`);
			bad += 1;
		} else if (hashFile(file) !== expected) {
			process.stdout.write(`changed ${rel}\n`);
			bad += 1;
		}
	}
	if (bad > 0) {
		process.stdout.write(`${bad} of ${entries.length} files are missing or changed\n`);
		process.exit(1);
	}
	process.stdout.write(`${entries.length} files match ${manifestPath}\n`);
} else {
	fail(`unknown helper command: ${command}`);
}
NODE

# shared/ is first: a reload mid-swap pairs new feature code with new shared code.
extensions="shared ask-user footer image-paste open permissions servers shell-timeout stream-perf subagent todos tool-rows web workbench"
rels=""
folders=""
for name in $extensions; do
	rels="$rels extensions/$name"
	folders="$folders extensions/$name"
done
rels="$rels extensions/startup-panel.ts themes/pi-dev.json"
folders=${folders# }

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

if [ "$action" = verify ]; then
	if [ ! -f "$manifest" ]; then
		echo "No manifest at $manifest. Run install.sh first." >&2
		exit 1
	fi
	if node "$tmp/helper.mjs" verify "$agent_dir" "$manifest"; then
		exit 0
	fi
	echo "installed files do not match $manifest" >&2
	exit 1
fi

if [ "$action" = rollback ]; then
	if [ ! -d "$backup" ]; then
		echo "Nothing to roll back to: $backup is missing." >&2
		exit 1
	fi
	drop_owned
	mkdir -p "$agent_dir/extensions" "$agent_dir/themes"
	if [ -d "$backup/extensions" ]; then cp -R "$backup/extensions/." "$agent_dir/extensions/"; fi
	if [ -d "$backup/themes" ]; then cp -R "$backup/themes/." "$agent_dir/themes/"; fi
	if [ -f "$backup/settings.json" ]; then cp "$backup/settings.json" "$settings"; fi
	if [ -f "$backup/.my-pi-manifest.json" ]; then
		cp "$backup/.my-pi-manifest.json" "$manifest"
	else
		rm -f "$manifest"
	fi
	echo "restored the install saved in $backup"
	exit 0
fi

if ! settings_plan=$(node "$tmp/helper.mjs" plan-settings "$settings" "$tmp/prior.json"); then
	echo "install.sh stopped before changing anything in $agent_dir" >&2
	exit 1
fi
# An upgrade keeps the settings recorded before my-pi first ran, so uninstall still restores them.
node "$tmp/helper.mjs" prior-settings "$manifest" "$tmp/prior.json"
node "$tmp/helper.mjs" owned "$manifest" >"$tmp/owned"

conflicts=""
for rel in $rels; do
	target=$agent_dir/$rel
	[ -e "$target" ] || continue
	if grep -Fxq "$rel" "$tmp/owned"; then
		continue
	fi
	if [ -d "$target" ] && [ -z "$(ls -A "$target")" ]; then
		continue
	fi
	conflicts="$conflicts $rel"
done

if [ -n "$conflicts" ] && [ "$force" = 0 ]; then
	echo "install.sh found paths in $agent_dir that my-pi does not own:" >&2
	for rel in $conflicts; do
		echo "  $agent_dir/$rel" >&2
	done
	echo "Move them aside, or run install.sh --force to replace them (they are backed up first)." >&2
	exit 1
fi

if [ "$dry_run" = 1 ]; then
	echo "dry run: nothing is written"
	echo "agent folder: $agent_dir"
	for rel in $rels; do
		if grep -Fxq "$rel" "$tmp/owned"; then
			echo "replace $rel (owned by my-pi)"
		else
			echo "add     $rel"
		fi
	done
	if [ -n "$conflicts" ]; then
		echo "back up and replace paths my-pi does not own (--force):"
		for rel in $conflicts; do
			echo "  $rel"
		done
	fi
	if [ -d "$agent_dir/extensions/pi-dev" ]; then
		echo "remove legacy extensions/pi-dev"
	fi
	if [ -d "$agent_dir/patches" ]; then
		echo "remove deprecated $agent_dir/patches"
	fi
	echo "settings: $settings_plan"
	echo "backup:   $backup (replaces the previous backup)"
	echo "manifest: $manifest (written last)"
	exit 0
fi

mkdir -p "$agent_dir/extensions" "$agent_dir/themes" "$state"

mkdir -p "$staging/extensions" "$staging/themes"
for name in $extensions; do
	cp -R "$root/extensions/$name" "$staging/extensions/$name"
done
cp "$root/extensions/startup-panel.ts" "$staging/extensions/startup-panel.ts"
cp "$root/themes/pi-dev.json" "$staging/themes/pi-dev.json"

if [ -d "$agent_dir/extensions/pi-dev" ]; then
	rm -rf "$agent_dir/extensions/pi-dev"
	echo "removed legacy $agent_dir/extensions/pi-dev"
fi

backup_new=$state/backup.new.$$
mkdir -p "$backup_new"
for rel in $rels; do
	[ -e "$agent_dir/$rel" ] || continue
	mkdir -p "$backup_new/$(dirname "$rel")"
	cp -R "$agent_dir/$rel" "$backup_new/$rel"
done
if [ -f "$settings" ]; then cp "$settings" "$backup_new/settings.json"; fi
if [ -f "$manifest" ]; then cp "$manifest" "$backup_new/.my-pi-manifest.json"; fi
rm -rf "$backup"
mv "$backup_new" "$backup"

installed_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
node "$tmp/helper.mjs" manifest "$staging" "$manifest.tmp" "$folders" "$tmp/prior.json" "$installed_at"

for rel in $rels; do
	rm -rf "$agent_dir/$rel"
	mkdir -p "$agent_dir/$(dirname "$rel")"
	mv "$staging/$rel" "$agent_dir/$rel"
done

# Migrate away from the deprecated disk bundle patcher (replaced by stream-perf/).
for restored in "$install_root"/releases/*/node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks/*.pre-stream-perf; do
	[ -e "$restored" ] || continue
	mv "$restored" "${restored%.pre-stream-perf}"
	echo "restored ${restored%.pre-stream-perf}"
done
if [ -d "$agent_dir/patches" ]; then
	rm -rf "$agent_dir/patches"
	echo "removed deprecated $agent_dir/patches (replaced by extensions/stream-perf/)"
fi

node "$tmp/helper.mjs" apply-settings "$settings"
mv "$manifest.tmp" "$manifest"

echo "installed my-pi into $agent_dir"
echo "settings: $settings_plan"
echo "manifest: $manifest"
echo
echo "Done. Start Pi again, then run /doctor."
