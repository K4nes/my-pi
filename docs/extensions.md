# Extensions

my-pi is a set of Pi 1.10.0+ extensions, one folder per feature. Each folder is
a Pi extension on its own: delete its folder from `~/.pi/agent/extensions/` and
only that feature goes away.

The code is local TypeScript. It uses Pi modules and Node built-ins only. It
installs no npm packages.

## Install

Run the installer in the my-pi repository root:

```bash
./install.sh
```

It stages an atomic copy (`shared/` first), writes `.my-pi-manifest.json` with
SHA-256 hashes, backs up prior files, removes the old single `pi-dev` folder,
and sets `theme: "pi-dev"` and `quietStartup: "header"` in `settings.json`.

Flags: `--dry-run`, `--verify`, `--force`, and `--rollback`. `uninstall.sh`
removes only manifest-owned paths and restores prior settings.

To install one feature by hand, copy its folder to
`~/.pi/agent/extensions/<name>/` and keep `shared/` next to it, because the
folders import it.

## Folders

| Folder | Commands | Tools | Hooks and UI |
| --- | --- | --- | --- |
| `footer/` | — | — | Priority-packed responsive footer, per-turn cost delta, 16-turn `tok/s` sparkline, window title; uses shared `sumUsage`. |
| `tool-rows/` | — | — | One line per tool call with micro-result summaries and budgeted `planDetail()` expansion. Per-patch `probePatches()` in `compact-thinking.ts`. |
| `stream-perf/` | — | — | Theme-/grammar-aware 8-block `HighlightCache`, byte-capped `WrappedLineCache`, and `invalidate()`-aware throttling. |
| `todos/` | `/todos` | `todo` | Width-clamped widget above the editor, event-sourced journal, `dependsOn` blocking, completed archiving, todo watchdog. |
| `subagent/` | `/subagents` | `subagent`, `subagent_cancel` | Sync subprocesses or async in-process `AgentSession` DAGs with `BatchRegistry` journals, `ResourceScheduler`, `isolation: "worktree"`, `BudgetGovernor`, artifacts, and `outputSchema`. |
| `servers/` | `/servers` | — | Cross-platform listener discovery (`/proc` socket inodes, Win32, macOS), TOCTOU-proof kill, HTTP/TCP health probes, attach/restart, `tool_result` PID-delta warnings. |
| `shell-timeout/` | — | — | Sets a default `timeout` (`PI_SHELL_DEFAULT_TIMEOUT_S`, default `180`s; `0`/`off` disables) on `bash`/`powershell` `tool_call` events that omit `timeout`. |
| `permissions/` | `/permissions` | — | Lightweight opt-in guardrail (`full` default zero-overhead; `ask`/`auto`/`strict` gate writes and common shell write targets; seeds from `PI_DEV_PERMISSION_MODE`). |
| `web/` | `/web` | `web_search`, `web_fetch`, `web_fetch_many` | Pinned-IP fetch + linear HTML-to-Markdown + disk LRU 304 cache; parallel 3-engine search with RRF and golden self-tests. |
| `ask-user/` | — | `ask_user` | Clamped single/multi-question panel, digit-select + Enter confirm, inline `Other…`, `pi-ask` session logging. |
| `open/` | `/open` | `open_target` | Provenance-aware opener with numeric IPv4/IPv6 `host:port`, `path:line[:col]` editor jumps, OSC-8 links, and shortcut `ctrl+alt+o`. |
| `image-paste/` | — | — | Replaces the editor to paste clipboard images with an interactive 1-line chip tray (`ctrl+←/→`, `ctrl+x`), size/vision guards, and guaranteed Kitty cleanup. |
| `workbench/` | `/checkpoint`, `/checkpoints`, `/rewind`, `/undo`, `/redo`, `/diff`, `/recap`, `/doctor`, `/pi-dev` | — | Content-addressed snapshot checkpoints, rewind journal, session recap, manifest-aware doctor, and OSC notifications. |
| `startup-panel.ts` | — | — | One file, not a folder. |

`shared/` is not an extension. It holds `session-state.ts` (validated branch
replay), `todo-reducer.ts` (event-sourced todo state machine), `ui.ts` (boxed
scrollable panels and exact-width `fit()`), `menu.ts` (`MenuPanel` and
`FilterList`), `shell-utils.ts` (command classification and shell write-target
extraction), and `usage.ts` (`sumUsage`). Do not add `index.ts` or a
`package.json` to `shared/` — Pi would then load it as an extension.

## How the folders share state

They do not share memory. Each folder restores its own part of the session from
the branch in `session_start` / `session_tree`, and each write appends a session
entry:

| Fact | Written by | Entry | Read by |
| --- | --- | --- | --- |
| Tasks (event journal) | `todos/` | `pi-todos` | `todos/`, `footer/`, `workbench/` |
| Permission mode | `permissions/` | `pi-permissions` | `permissions/`, `footer/`, `subagent/`, `workbench/` |
| Checkpoints & rewind journal | `workbench/` | `pi-checkpoint`, `pi-checkpoint-journal` | `workbench/` |
| User decisions | `ask-user/` | `pi-ask` | `workbench/` (`/recap`) |

Old sessions still work: `shared/session-state.ts` also reads legacy `pi-dev-*`
entries and legacy whole-list todo snapshots without duplicating nested codemode
calls.

## Commands

| Command | Folder | What it does |
| --- | --- | --- |
| `/pi-dev` | `workbench/` | Shows every command and shortcut. |
| `/todos [list\|add\|start\|done\|update\|remove\|clear [--yes]]` | `todos/` | Interactive task manager or quick task updates (`--yes` required headless). |
| `/subagents` | `subagent/` | Manage agent models/prompts, concurrency cap, and live async **Runs**. |
| `/permissions [full\|ask\|auto\|strict\|reset]` | `permissions/` | Changes the opt-in command/write guard. |
| `/checkpoint [label]` | `workbench/` | Snapshots tracked, staged, and untracked changes. |
| `/checkpoints [prune [keep] [--yes]]` | `workbench/` | Lists snapshots or prunes older refs (`--yes` required headless). |
| `/rewind [--to] <id\|entry> [--force] [--with-session]` | `workbench/` | Restores a snapshot with HEAD-drift protection and exact index split. |
| `/undo` / `/redo` | `workbench/` | Reverts or reapplies a rewind via the rewind journal. |
| `/diff` | `workbench/` | Shows git status and a diff summary. |
| `/recap` | `workbench/` | Summarizes turns, spend (matching footer), tools, files (incl. codemode), decisions, and git. |
| `/doctor` | `workbench/` | Checks the theme, extensions, `.my-pi-manifest.json` hashes, tools, providers, and git. |
| `/open [url\|path[:line[:col]]]` | `open/` | Opens a link or jumps to a file/line. Shortcut: `ctrl+alt+o`. |
| `/servers [all\|attach :port]` | `servers/` | Shows, probes, attaches to, restarts, or safely stops local servers. |
| `/web [status\|debug <query>]` | `web/` | Runs search parser self-tests or inspects per-engine timings and RRF scores. |

## Environment variables

| Variable | Effect |
| --- | --- |
| `PI_STARTUP_PALETTE=neon` | Switches `startup-panel.ts` to the neon palette. |
| `PI_DEV_PERMISSION_MODE` | Seeds initial permission mode (`full\|ask\|auto\|strict`) when no branch entry exists (propagated to child subagents when parent is restricted). |
| `PI_DEV_AUTO_CHECKPOINT=1` | Opt-in automatic snapshot checkpoint at `agent_start`. |
| `PI_DEV_NOTIFY=0` | Disables long-turn terminal OSC notifications in `workbench/`. |
| `PI_WRAP_CACHE_BYTES` | Byte cap for `stream-perf` `WrappedLineCache` (default 8 MiB). |
| `PI_DEV_STRICT_WIDTH=1` | Dev canary warning on stderr if `fit()` ever misses exact cell width. |

## Tool rows

![Two tool rows and the status footer](tool-rows.png)

Each tool call takes one line with micro-result summaries:

```text
  ▸   thinking   1.8k chars
  ▸ ✓ bash       $ npm test · 12ms
  ▸ ✗ read       src/missing.ts · 2ms
  ▸ ✓ edit       src/app.ts · +38 −4 · 8ms
```

- A click on the row header opens or closes the output under that line (long outputs budget to head 20 + `⋯ expand all` + tail 10 lines; click or scroll to expand).
- `ctrl+o` expands or collapses every row cleanly in unison.
- `compact-thinking.ts` probes each patch (`skill`, `thinking`, `tool`) independently so one Pi internal change leaves healthy patches active, and cleans up its global slot on shutdown.

## Tasks

The `todo` tool maintains an append-only event journal (`pi-todos`) with immutable
IDs:

- Completed lists move to `archived` instead of wiping history or recycling IDs.
- Optional `dependsOn` blocks starting a task until all prerequisites are `done`.
- The widget above the editor clamps every line to exact terminal width.
- Headless `/todos clear` requires `--yes`.

## Subagents

See [async-subagents.html](async-subagents.html) for the full architecture.

| Agent | Tools | Use it for |
| --- | --- | --- |
| `scout` | read only | Finds the files and symbols that matter. |
| `planner` | read only | Turns a task into a numbered plan. |
| `worker` | all tools | Changes files and runs checks. |
| `reviewer` | read only | Reads a diff and reports defects. |

- Sync (default) runs isolated `pi --mode json -p` children; `mode: "async"` runs in-process `AgentSession` DAGs tracked in `BatchRegistry` with JSONL journals under `~/.pi/agent/subagent-runs/`.
- Same-tree writers serialize automatically on `fs:write` while readers fill the concurrency cap; set `isolation: "worktree"` (with optional `applyPatch: true`) to run writing delegates in parallel git worktrees.
- Configure per-task `onFailure` (`skip` | `continue` | `fail-fast`), `retries` (`0..3`), `outputSchema`, and per-delegate/batch token or USD caps (`maxTokens`, `maxCostUsd`, `maxBatchTokens`, `maxBatchCostUsd`).
- Every delegate saves its full output to `~/.pi/agent/subagent-runs/<batch>/<id>.md` and returns a fair per-task inline share.
- Cancel live async runs via `subagent_cancel` or the **Runs** view in `/subagents`.

## Turn a folder off

Remove the folder from `~/.pi/agent/extensions/`, then run `/reload` or start Pi
again. Nothing else breaks. Keep `shared/` while any other folder remains.

## Add a feature folder

1. Create `extensions/<name>/index.ts` with a default export.
2. Import shared code with a relative `.ts` path (e.g. `../shared/session-state.ts`).
3. Add the folder name to `install.sh` and `uninstall.sh`.
4. Update `DOCTOR_FEATURES` in `extensions/workbench/index.ts`, `README.md`, `docs/extensions.md`, and `AGENTS.md`.
5. Run `./install.sh --verify` and `node --import ./tests/pi-loader.mjs --test tests/`.

## Verify the install

Run `./install.sh --verify` from the repo or `/doctor` inside Pi. From a shell,
list loaded extension commands:

```bash
{ printf '%s\n' '{"id":"c","type":"get_commands"}'; sleep 3; } \
| pi --mode rpc --no-session \
| jq -r 'select(.id=="c") | .data.commands[] | select(.source=="extension") | "\(.name)\t\(.sourceInfo.path)"'
```
