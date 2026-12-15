# my-pi

Makes Pi 1.8.0 look better: a startup panel, a status footer, one-line tool
rows, and a dark theme.

It also adds a task list, subagents, and a few small helpers.

One folder per feature. Delete a folder, and only that feature goes away. The
folder names are the ones to use when you ask for a change.

The code is local TypeScript and JSON. It installs no npm packages.

## What it looks like

Pi starts with the panel:

![Startup panel](docs/startup.png)

A run shows one line per tool call, then the answer:

![Tool rows and footer](docs/tool-rows.png)

## What you get

| Part | Folder | What it does |
| --- | --- | --- |
| Startup panel | `startup-panel.ts` | Loaded resources as short rows with counts in the `pi-dev` palette (`PI_STARTUP_PALETTE=neon` for neon). `ctrl+o` shows every name. |
| Status footer | `footer/` | Two lines under the editor: speed, tasks, branch, folder, model, cost, context use, cache hit. |
| Tool rows | `tool-rows/` | One line per tool call. Click a line to open its output. |
| Tasks | `todos/` | A `todo` tool, a live list, and `/todos`. The list clears itself when all items are done. |
| Subagents | `subagent/` | Built-ins plus your own agents from `~/.pi/agent/agents/*.md`, managed in `/subagents`. `scout` can search and fetch the web. Blocking by default; `mode: "async"` runs delegates in-process with a dependency graph, live status, and a concurrency cap. |
| Servers | `servers/` | `/servers` shows and stops local dev servers. |
| Permissions | `permissions/` | `/permissions full`, `ask`, `auto`, or `strict`. |
| Web | `web/` | `web_search` and `web_fetch`. Subagents with those tools load this extension in their child session. |
| Ask | `ask-user/` | The `ask_user` tool. |
| Open | `open/` | `/open` and `ctrl+alt+o` open a URL or a file outside Pi. |
| Images | `image-paste/` | `ctrl+v` pastes a clipboard image. |
| Workbench | `workbench/` | Git checkpoints and session summaries. |
| Shared code | `shared/` | Not an extension. Types and helpers the folders import. |
| Streaming perf | `stream-perf/` | Incremental streaming syntax highlighting, LRU wrapped-line cache, and optional repaint throttle (pure runtime, automatic across Pi updates). |
| Theme | `themes/pi-dev.json` | A dark theme with teal, violet, and amber colors. |

## Requirements

- Pi 1.8.0
- A terminal with true color
- `git`

## Install

1. Clone this repository:

   ```bash
   git clone https://github.com/K4nes/my-pi.git ~/my-pi
   ```

2. Run the installer:

   ```bash
   ~/my-pi/install.sh
   ```

3. Start Pi again. Run `/doctor` to check the install.

Already have this folder? Run `./install.sh` inside it. The installer copies
every feature folder, `shared/`, the startup panel, and the theme, then sets
`theme` and `quietStartup`. It keeps your other settings. Run it again after
`git pull` to update.

Upgrading from the old single folder? The installer removes
`extensions/pi-dev` for you. Old sessions still work: the task, permission, and
checkpoint entries written by that folder are still read.

## Commands

| Command | Folder | What it does |
| --- | --- | --- |
| `/pi-dev` | `workbench/` | Shows every command and shortcut. |
| `/todos [list\|add\|start\|done\|update\|remove\|clear]` | `todos/` | Interactive task manager or quick task updates. |
| `/subagents` | `subagent/` | Chooses the model (type to filter) and the effort for each subagent. |
| `/permissions [full\|ask\|auto\|strict\|reset]` | `permissions/` | Shows or changes the command guard. |
| `/checkpoint [label]` | `workbench/` | Saves a snapshot of tracked files. |
| `/checkpoints [prune [keep]]` | `workbench/` | Lists snapshots or prunes older refs (default keeps 10). |
| `/rewind [n]` | `workbench/` | Stashes your work, then applies a snapshot. |
| `/undo` | `workbench/` | Applies the newest snapshot. |
| `/diff` | `workbench/` | Shows git status and a diff summary. |
| `/recap` | `workbench/` | Summarizes this session: turns, tools, files, git. |
| `/doctor` | `workbench/` | Checks the theme, the folders, the tools, and git. |
| `/open [url\|path]` | `open/` | Opens a link or a file. Shortcut: `ctrl+alt+o`. |
| `/servers [all]` | `servers/` | Shows or stops local dev servers. |

## Turn one feature off

Remove its folder from `~/.pi/agent/extensions/`, then run `/reload` or start Pi
again. Keep `shared/` while any other folder remains.

```bash
rm -rf ~/.pi/agent/extensions/footer      # Pi's own footer comes back
rm -rf ~/.pi/agent/extensions/tool-rows   # Pi's own tool boxes come back
```

`footer/`, `tool-rows/`, and `stream-perf/` change how Pi draws. If a Pi
upgrade breaks a message, remove `tool-rows/` or `stream-perf/` first.

## Docs

[docs/extensions.md](docs/extensions.md) lists each folder, its commands and
tools, how the folders share session state, and how to add a new feature folder.

## Remove

```bash
~/my-pi/uninstall.sh
```

It deletes every folder it copied and sets `"theme"` back to `"system"` and
`"quietStartup"` back to `false`.

## License

MIT. See [LICENSE](LICENSE).
