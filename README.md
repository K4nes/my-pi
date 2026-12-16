# my-pi

An all-in-one extension suite and dark theme for the [Pi](https://pi.dev) coding agent.

`my-pi` turns a stock Pi setup into a complete terminal engineering environment — compact tool rows, a responsive status bar, streaming render acceleration, sync/async subagent orchestration with git worktree isolation, snapshot checkpoints, local server supervision, web search/fetch, clipboard image attachments, and an `okhsl` dark theme. Everything is plain TypeScript and JSON with zero npm dependencies, tracking the latest Pi release.

---

## Install

**Requirements:** Pi (latest), a true-color terminal, and `git`.

```bash
git clone https://github.com/K4nes/my-pi.git ~/my-pi
~/my-pi/install.sh
```

Restart Pi and run `/doctor` to verify the install. Run `./install.sh` again after `git pull` to update.

The installer stages an atomic copy into `~/.pi/agent/`, records SHA-256 hashes in `.my-pi-manifest.json`, backs up prior files, and sets `theme: "pi-dev"` and `quietStartup: "header"` while preserving your other settings.

| Flag | Action |
| --- | --- |
| `./install.sh --dry-run` | Preview planned changes without writing to disk |
| `./install.sh --verify` | Verify installed files against `.my-pi-manifest.json` |
| `./install.sh --force` | Replace unowned folders after backing them up |
| `./install.sh --rollback` | Restore the backup and `settings.json` from before the last install |

---

## What's Included

### Interface & Performance

| Module | What it adds |
| --- | --- |
| `startup-panel.ts` | Resource header showing live context files, grouped skills, prompt templates, and extensions (`ctrl+o` expands all). |
| `footer/` | Priority-packed 2-line status bar keeping the context gauge visible down to 20 columns, plus per-turn cost delta, 16-turn `tok/s` sparkline, cache hit rate, git branch, cwd, and badges. |
| `tool-rows/` | Single-line tool rows with micro-result summaries (`+38 −4`, `7 matches`), click-to-expand detail frames with head-20/tail-10 budgeting, and automatic fail-open fallback. |
| `stream-perf/` | In-memory streaming renderer acceleration: theme- and grammar-aware 8-block `HighlightCache`, byte-capped `WrappedLineCache`, and `invalidate()`-aware throttling. |
| `themes/pi-dev.json` | Dark `okhsl` theme with teal accents, violet code/skill tokens, amber headings, and a 7-step thinking intensity ramp. |

### Agent Workflows & Orchestration

| Module | What it adds |
| --- | --- |
| `subagent/` | Sync subprocesses and async in-process `AgentSession` DAGs (`scout`, `planner`, `worker`, `reviewer`, plus custom `~/.pi/agent/agents/*.md`). Features `BatchRegistry` JSONL journals, failure-aware DAG policies (`skip`/`continue`/`fail-fast`, `retries`), `ResourceScheduler` locks, `isolation: "worktree"` parallel writers, `BudgetGovernor`, artifact outputs, `outputSchema`, idle watchdog, and `/subagents` live **Runs** view. |
| `todos/` | Event-sourced `todo` journal with immutable IDs, completed archiving, `dependsOn` blocking, width-clamped live widget, `/todos` manager, and unsettled-todo watchdog. |
| `ask-user/` | Single- and multi-question `ask_user` clarification forms with clamped scrollable headers, digit-select + Enter confirmation, inline `Other…`, and `pi-ask` session logging. |
| `workbench/` | Content-addressed git snapshot checkpoints (tracked + staged + untracked), `/undo` and `/redo` rewind journal, session-entry rewind (`--with-session`), `/recap`, `/diff`, manifest-aware `/doctor`, and OSC notifications. |

### System, Web & Safety

| Module | What it adds |
| --- | --- |
| `servers/` | Cross-platform listener discovery (`/proc/net/tcp{,6}` + socket inodes on Linux, PowerShell/`netstat -ano` on Windows, `lsof`/BSD `netstat` on macOS), TOCTOU-proof kill verification, HTTP/TCP health probes, restart, and `/servers attach :port`. |
| `web/` | Pinned-IP SSRF-guarded `web_fetch` and `web_fetch_many` with linear HTML-to-Markdown extraction, charset sniffing, and disk LRU `304` cache; parallel 3-engine `web_search` (DDG HTML, DDG Lite, Bing) with RRF rank fusion and parser self-tests. |
| `open/` | Provenance-aware `/open`, `ctrl+alt+o`, and `open_target` supporting numeric IPv4/IPv6 `host:port`, `path:line[:col]` editor jumps, and credential-URL blocking. |
| `image-paste/` | `ctrl+v` clipboard image paste with a 1-line interactive chip tray (`ctrl+←/→`, `ctrl+x`), 5 MiB and vision guards, Windows space/UNC paths, and guaranteed Kitty graphics cleanup. |
| `shell-timeout/` | Applies a default timeout to `bash`/`powershell` calls omitting `timeout` so hung commands and test runs stop cleanly via Pi's process-tree killer. |
| `permissions/` | Lightweight opt-in guardrail (`full` by default with zero overhead; `ask`, `auto`, and `strict` modes covering writes, common shell write targets, and sensitive paths). |

---

## Commands & Tools

### Slash Commands & Shortcuts

| Command | Description |
| --- | --- |
| `/pi-dev` | Show all commands and shortcuts |
| `/todos [list\|add\|start\|done\|update\|remove\|clear [--yes]]` | Interactive task panel or quick task updates |
| `/subagents` | Configure agent models/prompts, concurrency cap (`4\|8\|16\|32`), and live **Runs** |
| `/permissions [full\|ask\|auto\|strict\|reset]` | Inspect or change the opt-in write/shell guard |
| `/checkpoint [label]` | Snapshot tracked, staged, and untracked changes |
| `/checkpoints [prune [keep] [--yes]]` | List snapshots or prune old refs (default keeps 10) |
| `/rewind [--to] <id\|entry> [--force] [--with-session]` | Restore a snapshot while preserving staged/unstaged split |
| `/undo` · `/redo` | Step backward or forward through the rewind journal |
| `/diff` | Show git status and diff summary |
| `/recap` | Summarize session turns, spend, tools, touched files, decisions, and git state |
| `/doctor` | Verify theme, extensions, manifest hashes, tools, providers, and git |
| `/open [url\|path[:line[:col]]]` (`ctrl+alt+o`) | Open a URL or jump to a file/line outside Pi |
| `/servers [all\|attach :port]` | Discover, probe, attach to, restart, or stop local servers |
| `/web [status\|debug <query>]` | Run search parser self-tests or inspect engine timings and RRF scores |

### Agent Tools

| Tool | Purpose |
| --- | --- |
| `subagent` · `subagent_cancel` | Run sync or async DAG delegates (with optional git worktrees, budgets, schemas) and cancel active batches |
| `todo` | Sequential event-sourced task management (`list`, `add`, `start`, `done`, `update`, `remove`, `clear`) |
| `ask_user` | Prompt for single- or multi-question user input with inline `Other…` |
| `web_fetch` · `web_fetch_many` · `web_search` | Fetch pages as Markdown with `304` caching or run parallel multi-engine searches |
| `open_target` | Open a verified URL or local `path:line[:col]` target with provenance checks |

---

## Development

No `package.json`, `node_modules`, or build step — run tests directly against your installed Pi release:

```bash
node --import ./tests/pi-loader.mjs --test --test-timeout=15000 tests/
```

- [docs/extensions.md](docs/extensions.md) — Architecture, session-state schema, and extension guide
- [docs/async-subagents.html](docs/async-subagents.html) — Async subagent execution timeline and DAG walkthrough
- [AGENTS.md](AGENTS.md) — Repo context and invariants for coding agents

---

## Uninstall

```bash
~/my-pi/uninstall.sh
```

Removes only manifest-owned files (leaving unrelated extensions untouched), cleans legacy `extensions/pi-dev`, and restores your prior `theme` and `quietStartup` settings.

## License

MIT — see [LICENSE](LICENSE).
