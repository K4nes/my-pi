# my-pi

Makes Pi 1.10.0+ look better: a startup panel, a responsive status footer,
one-line tool rows, and a dark theme.

It also adds an event-sourced task list, sync/async subagents with git worktree
isolation, local server supervision, snapshot checkpoints, web fetch/search,
and clipboard image previews.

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
| Status footer | `footer/` | Priority-packed responsive 2-line footer (context gauge down to 20 cols), per-turn cost delta, 16-turn `tok/s` sparkline, tasks, permissions, branch, folder, model, cache hit. |
| Tool rows | `tool-rows/` | One line per tool call with micro-result summaries (`+38 −4`, `7 matches`). Click to expand with head-20/tail-10 budgeting and `⋯ expand all`. |
| Tasks | `todos/` | Event-sourced `todo` tool with immutable IDs, completed archiving, `dependsOn` blocking, a width-clamped live widget, and `/todos`. |
| Subagents | `subagent/` | Built-ins plus `~/.pi/agent/agents/*.md`, managed in `/subagents` (including a live **Runs** view). Blocking or `mode: "async"` with `BatchRegistry` journals, failure-aware DAG (`skip`/`continue`/`fail-fast`, `retries`), `ResourceScheduler` locks, `isolation: "worktree"` parallel writers, `BudgetGovernor`, artifact outputs, `outputSchema`, and `subagent_cancel`. |
| Servers | `servers/` | `/servers` discovers listeners via `/proc/net/tcp{,6}` + socket inodes (Linux), PowerShell/`netstat -ano` (Windows), and `lsof`/BSD `netstat` (macOS), with TOCTOU-proof kill verification, HTTP/TCP health probes, restart, and `/servers attach :port`. |
| Shell timeout | `shell-timeout/` | Applies a default timeout (`PI_SHELL_DEFAULT_TIMEOUT_S`, default `180`s; `0`/`off` disables) to `bash`/`powershell` calls that omit `timeout`, stopping hung commands via Pi's process-tree killer. |
| Permissions | `permissions/` | Lightweight opt-in guardrail: `full` (default, zero overhead), `ask`, `auto`, or `strict`, covering tool writes, common shell write targets, sensitive paths, and `PI_DEV_PERMISSION_MODE` inheritance. |
| Web | `web/` | Pinned-IP `web_fetch` + `web_fetch_many` with linear HTML-to-Markdown extraction, charset sniffing, and disk LRU 304 cache; parallel multi-engine `web_search` (DDG HTML, DDG Lite, Bing) with RRF fusion, filters, and `/web status \| debug`. |
| Ask | `ask-user/` | Single or multi-question `ask_user` form with clamped header height, digit-select + Enter confirm, inline `Other…`, and `pi-ask` session logging. |
| Open | `open/` | Provenance-aware `/open`, `ctrl+alt+o`, and `open_target` supporting numeric IPv4/IPv6 `host:port`, `path:line[:col]` editor jumps, and credential-URL blocking. |
| Images | `image-paste/` | `ctrl+v` clipboard image paste with a 1-line interactive chip tray (`ctrl+←/→`, `ctrl+x`), 5 MiB / vision guards, Windows space/UNC paths, and guaranteed Kitty cleanup. |
| Workbench | `workbench/` | Content-addressed git snapshot checkpoints (tracked + untracked + staged/unstaged split), `/undo` + `/redo`, `/recap`, `/doctor`, `/diff`, and OSC notifications. |
| Shared code | `shared/` | Not an extension. Shared UI (`fit()`), menus, session replay, todo reducer, shell helpers, and `sumUsage`. |
| Streaming perf | `stream-perf/` | Theme- & grammar-aware 8-block `HighlightCache`, byte-capped `WrappedLineCache` (`PI_WRAP_CACHE_BYTES`), and `invalidate()`-aware throttling. |
| Theme | `themes/pi-dev.json` | A dark theme with teal, violet, and amber colors. |

## Requirements

- Pi 1.10.0+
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

The installer resolves symlinks, stages an atomic copy (`shared/` first), writes
`~/.pi/agent/.my-pi-manifest.json` with SHA-256 hashes, backs up prior files,
and refuses to clobber foreign extension folders unless `--force` is passed. It
sets `theme: "pi-dev"` and `quietStartup: "header"` while preserving your other
settings.

Installer flags:

- `./install.sh --dry-run` — preview planned actions without writing anything
- `./install.sh --verify` — verify every manifest-listed file matches its SHA-256 hash
- `./install.sh --force` — replace unowned folders (backing them up first)
- `./install.sh --rollback` — restore the previous backup and `settings.json`

Upgrading from the old single folder? The installer removes
`extensions/pi-dev` for you. Old sessions still work: the task, permission, and
checkpoint entries written by that folder are still read.

## Commands

| Command | Folder | What it does |
| --- | --- | --- |
| `/pi-dev` | `workbench/` | Shows every command and shortcut. |
| `/todos [list\|add\|start\|done\|update\|remove\|clear [--yes]]` | `todos/` | Interactive task manager or quick task updates. |
| `/subagents` | `subagent/` | Manage agent models/prompts, concurrency cap, and live async **Runs**. |
| `/permissions [full\|ask\|auto\|strict\|reset]` | `permissions/` | Shows or changes the opt-in command/write guard. |
| `/checkpoint [label]` | `workbench/` | Snapshots tracked, staged, and untracked changes. |
| `/checkpoints [prune [keep] [--yes]]` | `workbench/` | Lists snapshots or prunes older refs (default keeps 10). |
| `/rewind [--to] <id\|entry> [--force] [--with-session]` | `workbench/` | Restores a snapshot while preserving staged/unstaged split. |
| `/undo` / `/redo` | `workbench/` | Steps backward or forward through the rewind journal. |
| `/diff` | `workbench/` | Shows git status and a diff summary. |
| `/recap` | `workbench/` | Summarizes this session: turns, spend, tools, files, decisions, git. |
| `/doctor` | `workbench/` | Checks the theme, extensions, manifest hashes, tools, providers, and git. |
| `/open [url\|path[:line[:col]]]` | `open/` | Opens a link or jumps to a file/line. Shortcut: `ctrl+alt+o`. |
| `/servers [all\|attach :port]` | `servers/` | Shows, probes, attaches to, restarts, or safely stops local servers. |
| `/web [status\|debug <query>]` | `web/` | Runs search parser self-tests or inspects per-engine search timings and RRF scores. |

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

- [docs/extensions.md](docs/extensions.md) lists each folder, its commands, tools, environment variables, session state model, and how to add a new feature folder.
- [docs/async-subagents.html](docs/async-subagents.html) explains the async subagent architecture, DAG execution, and lifecycle.

## Remove

```bash
~/my-pi/uninstall.sh
```

It removes only manifest-owned files and folders (leaving unrelated user
extensions intact), cleans legacy `extensions/pi-dev`, and restores your prior
`"theme"` and `"quietStartup"` values in `settings.json`. Pass `--force` to
uninstall a legacy pre-manifest copy.

## License

MIT. See [LICENSE](LICENSE).
