# Extensions

my-pi is a set of Pi 1.8.0 extensions, one folder per feature. Each folder is a
Pi extension on its own: delete its folder from `~/.pi/agent/extensions/` and
only that feature goes away.

The code is local TypeScript. It uses Pi modules and Node built-ins only. It
installs no npm packages.

## Install

Run the installer in the my-pi repository root:

```bash
./install.sh
```

It copies every folder and the theme, removes the old single `pi-dev` folder,
and sets the theme for you.

To install one feature by hand, copy its folder to
`~/.pi/agent/extensions/<name>/` and keep `shared/` next to it, because the
folders import it.

## Folders

| Folder | Commands | Tools | Hooks and UI |
| --- | --- | --- | --- |
| `footer/` | — | — | Replaces the footer and the window title; counts model, tool, compaction, and subagent spend. |
| `tool-rows/` | — | — | One line per tool call. Two files draw, one file patches. |
| `stream-perf/` | — | — | Runtime incremental streaming highlight, LRU wrap cache, and optional repaint throttle. |
| `todos/` | `/todos` | `todo` | List above the editor; todo watchdog. |
| `subagent/` | `/subagents` | `subagent` | Runs a second Pi process; records its spend with `pi.appendUsage()`. |
| `servers/` | `/servers` | — | Tracks dev servers on `tool_call` and `agent_settled`. |
| `permissions/` | `/permissions` | — | Guards `tool_call`. |
| `web/` | — | `web_search`, `web_fetch` | — |
| `ask-user/` | — | `ask_user` | — |
| `open/` | `/open` | — | Shortcut `ctrl+alt+o`. |
| `image-paste/` | — | — | Replaces the editor to accept `ctrl+v` images. |
| `workbench/` | `/checkpoint`, `/checkpoints`, `/rewind`, `/undo`, `/diff`, `/recap`, `/doctor`, `/pi-dev` | — | Git checkpoints and session helpers. |
| `startup-panel.ts` | — | — | One file, not a folder. |

`shared/` is not an extension. It holds `session-state.ts` (types and branch
readers), `todo-reducer.ts` (shared pure todo state machine), `ui.ts` (boxed
scrollable panels and text helpers), `menu.ts` (`MenuPanel` and `FilterList`
used by `subagent/`, `servers/`, `todos/`, and `permissions/`), and
`shell-utils.ts`. Do not add `index.ts` or a `package.json` to `shared/` — Pi
would then load it as an extension.

## How the folders share state

They do not share memory. Each folder restores its own part of the session from
the branch in `session_start`, and each write appends a session entry:

| Fact | Written by | Entry | Read by |
| --- | --- | --- | --- |
| Tasks | `todos/` | `pi-todos` | `todos/`, `footer/`, `workbench/` |
| Permission mode | `permissions/` | `pi-permissions` | `permissions/`, `footer/`, `workbench/` |
| Checkpoints | `workbench/` | `pi-checkpoint` | `workbench/` |

Old sessions still work: `shared/session-state.ts` also reads the `pi-dev-*`
entry names written by the single-folder layout.

The footer caches its task and permission badges by leaf id, so it re-reads only
when the branch moved.

## What it adds

| Part | What it does |
| --- | --- |
| Footer | Two lines under the editor: speed, tasks, permission mode, branch, folder, model, cost, context use. |
| Tool rows | One line per tool call. Click to open the output. Click again to close it. |
| Skill rows | Shows skill use in violet. |
| Tasks | A `todo` tool, a live list, and `/todos`. |
| Subagents | Runs a second Pi process for one task. |
| Small tools | `web_search`, `web_fetch`, and `ask_user`. |
| Permissions | Optional guard for risky commands and protected paths. |
| Git | Checkpoints, rewind, undo, and diff. |
| Open | `/open` opens a link or a file. |
| Images | `ctrl+v` pastes a clipboard image. |
| Servers | `/servers` shows and stops local dev servers. |

## Commands

| Command | Folder | What it does |
| --- | --- | --- |
| `/pi-dev` | `workbench/` | Shows every command and shortcut. |
| `/todos [list\|add\|start\|done\|update\|remove\|clear]` | `todos/` | Interactive task manager or quick task updates. |
| `/subagents` | `subagent/` | Chooses the model (type to filter) and the effort for each subagent. |
| `/permissions [full\|ask\|auto\|strict\|reset]` | `permissions/` | Changes the command guard. |
| `/checkpoint [label]` | `workbench/` | Saves a snapshot of tracked files. |
| `/checkpoints [prune [keep]]` | `workbench/` | Lists snapshots or prunes older refs. |
| `/rewind [n]` | `workbench/` | Saves your current work, then applies a snapshot. |
| `/undo` | `workbench/` | Applies the newest snapshot. |
| `/diff` | `workbench/` | Shows git status and a diff summary. |
| `/recap` | `workbench/` | Shows a short summary of this session. |
| `/doctor` | `workbench/` | Checks the install, the folders, and the tools. |
| `/open [url\|path]` | `open/` | Opens a link or a file. Shortcut: `ctrl+alt+o`. |
| `/servers [all]` | `servers/` | Shows or stops local dev servers. |

## Tool rows

![Two tool rows and the status footer](tool-rows.png)

Each tool call takes one line:

```text
  ▸   thinking   1.8k chars
  ▸ ✓ bash       $ npm test · 12ms
  ▸ ✗ read       src/missing.ts · 2ms
  ▸ ✓ edit       src/app.ts · 8ms
```

- A click on the row header opens or closes the full output under that line (clicking inside output never collapses it).
- `ctrl+o` expands or collapses every row cleanly in unison.
- Text that answers a question stays readable when the same message calls a
  tool. Only a thinking-only step collapses into a row.
- A long command is cut with `…`. The row never wraps.
- A failed tool keeps a red `✗`.

Skill use has its own row, so it does not look like a file read:

```text
  ◆ skill planning · 1.4k chars · ctrl+o expand
  ▸ ◆ skill      testing · 4ms
```

The first row comes from a `/skill-name` command. The second row means the agent
read a `SKILL.md` file. The row shows the skill name, not the file path.

`tool-rows/` has three files:

| File | Role |
| --- | --- |
| `index.ts` | Resolver, load order, one-time notices. Public API only. |
| `render.ts` | Row geometry, summaries, expanded detail. No Pi classes. |
| `compact-thinking.ts` | Three prototype patches, plus `probe()` and `install()`/restore. |

`compact-thinking.ts` probes every prototype method it needs at startup and
falls back automatically with a one-time warning if a future Pi release moves or
removes one. Delete that one file and rows keep drawing; only click-to-collapse
goes away and Pi's own `ctrl+o` takes over. This is the first folder to remove
if a Pi upgrade changes how a message renders.

## Tasks

The `todo` tool keeps a task list. Each task has an id, a phase, and a status.

- The list shows above the editor while tasks are open.
- `/todos` shows the full list and lets you change it.
- The list clears itself when every task is done.

## Subagents

A subagent is a second Pi process with its own context. Use it for work that
would fill your chat with a lot of text.

| Agent | Tools | Use it for |
| --- | --- | --- |
| `scout` | read only + web | Finds the files, symbols, and external references that matter. |
| `planner` | read only | Turns a task into a numbered plan. |
| `worker` | all tools | Changes files and runs checks. |
| `reviewer` | read only | Reads a diff and reports defects. |

- `scout`, `planner`, and `reviewer` cannot change files.
- `scout` and user agents that list `web_search` or `web_fetch` load the `web/` extension in their child session even though other extensions stay off. MCP namespaces such as `mcp__executor` remain parent-only.
- Up to four read-only tasks run in parallel; any batch containing a `worker`
  runs sequentially so readers never observe half-written files.
- Prompts are piped over `stdin` and progress streams live as tools run.
- A subagent cannot see this chat. Give it all the paths and details it needs.
- A planner returns the plan in its reply. Give that text to a `worker` to
  carry it out, or ask the agent to save it as a file such as `plan.md`.

By default, a subagent uses the model and the effort of the parent. Run
`/subagents` to change the model, the effort, or an extra prompt for one agent.
Type in the model list to filter it. `ctrl+u` clears the filter and `esc`
cancels. The first matching model is selected, so `enter` picks it. These
settings are stored in `~/.pi/agent/pi-dev-subagents.json`.

## Turn a folder off

Remove the folder from `~/.pi/agent/extensions/`, then run `/reload` or start Pi
again. Nothing else breaks:

- Removing `footer/` restores Pi's own footer.
- Removing `tool-rows/` restores Pi's own tool boxes.
- Removing `tool-rows/compact-thinking.ts` keeps the rows, drops the patches.
- Removing `stream-perf/` restores Pi's untouched Markdown streaming render loop.
- Removing `image-paste/` restores Pi's own editor.
- Removing `todos/` leaves the footer without task badges.
- Removing `workbench/` removes the git commands and `/doctor`.

Keep `shared/` while any other folder remains.

## Add a feature folder

1. Create `extensions/<name>/index.ts` with a default export:

   ```ts
   import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

   export default function name(pi: ExtensionAPI): void {
   	pi.registerCommand("name", { description: "…", handler: async (_args, ctx) => {} });
   }
   ```

2. Import shared code with a relative path, for example
   `import { readSessionState } from "../shared/session-state.ts";`.
3. Add the folder name to `extensions=...` in `install.sh` and `uninstall.sh`.
4. Add a row to the tables in this file and in `README.md`.
5. Install it: `./install.sh`, then `/reload`.

Rules that keep the folders independent:

- Do not keep session-visible state only in memory. Persist it with
  `pi.appendEntry()` and restore it from the branch in `session_start`, or the
  next reader (footer, `/recap`, `/doctor`) will not see it.
- Do not rely on another folder's load order. `session_start` runs after every
  factory returns, so each folder can restore its own slice there.
- One `pi.events` channel is available for push-style updates, but the folders
  here do not need it: they read from the branch.

## Verify the install

Run `/doctor` inside Pi. It checks the theme, that every folder is present, that
the tools registered, and that git answers.

From a shell, list what loaded and which file registered it:

```bash
{ printf '%s\n' '{"id":"c","type":"get_commands"}'; sleep 3; } \
| pi --mode rpc --no-session \
| jq -r 'select(.id=="c") | .data.commands[] | select(.source=="extension") | "\(.name)\t\(.sourceInfo.path)"'
```

Expected paths: `open/index.ts`, `permissions/index.ts`, `servers/index.ts`,
`subagent/index.ts`, `todos/index.ts`, and `workbench/index.ts` for
`checkpoint`, `checkpoints`, `diff`, `doctor`, `pi-dev`, `recap`, `rewind`, and
`undo`.

A broken folder does not stop Pi. It fails on its own, and its commands and tools
are the ones that disappear from `/doctor`.
