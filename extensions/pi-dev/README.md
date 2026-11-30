# Pi Dev

The extension behind my-pi. It adds a status footer, one-line tool rows, a task
list, subagents, and small helpers to Pi 1.7.0.

The code is local TypeScript. It uses Pi modules and Node built-ins only. It
installs no npm packages.

## Install

Run the installer in the my-pi repository root:

```bash
./install.sh
```

It copies this folder and the theme, and sets the theme for you.

To install only this extension, copy `extensions/pi-dev` to
`~/.pi/agent/extensions/`, copy `themes/pi-dev.json` to `~/.pi/agent/themes/`,
and set `"theme": "pi-dev"` in `~/.pi/agent/settings.json`.

## What it adds

| Part             | What it does                                                                                         |
| ---------------- | ---------------------------------------------------------------------------------------------------- |
| Footer           | Two lines under the editor: speed, tasks, permission mode, branch, folder, model, cost, context use. |
| Tool rows        | One line per tool call. Click to open the output. Click again to close it.                           |
| Skill rows       | Shows skill use in violet.                                                                           |
| Tasks            | A `todo` tool, a live list, and `/todos`.                                                            |
| Subagents        | Runs a second Pi process for one task.                                                               |
| Small tools      | Adds `web_search`, `web_fetch`, and `ask_user`.                                                      |
| Permissions      | Optional guard for risky commands and protected paths.                                               |
| Git              | Checkpoints, rewind, undo, and diff.                                                                 |
| Links and images | `/open` opens a link or a file. `ctrl+v` pastes an image.                                            |
| Servers          | `/servers` shows and stops local dev servers.                                                        |

## Commands

| Command                                         | What it does                                        |
| ----------------------------------------------- | --------------------------------------------------- |
| `/pi-dev`                                       | Shows every command and shortcut.                   |
| `/todos [add\|start\|done\|remove\|clear]`      | Shows or changes the task list.                     |
| `/subagents`                                    | Chooses the model and the effort for each subagent. |
| `/permissions [full\|ask\|auto\|strict\|reset]` | Changes the command guard.                          |
| `/checkpoint [label]`                           | Saves a snapshot of tracked files.                  |
| `/checkpoints`                                  | Lists the snapshots.                                |
| `/rewind [n]`                                   | Saves your current work, then applies a snapshot.   |
| `/undo`                                         | Applies the newest snapshot.                        |
| `/diff`                                         | Shows git status and a diff summary.                |
| `/open [url\|path]`                             | Opens a link or a file. Shortcut: `ctrl+alt+o`.     |
| `/servers [all]`                                | Shows or stops local dev servers.                   |
| `/recap`                                        | Shows a short summary of this session.              |
| `/doctor`                                       | Checks the install.                                 |

## Tool rows

![Two tool rows and the status footer](../../docs/tool-rows.png)

Each tool call takes one line:

```text
  ▸   thinking   1.8k chars
  ▸ ✓ bash       $ npm test · 12ms
  ▸ ✗ read       src/missing.ts · 2ms
  ▸ ✓ edit       src/app.ts · 8ms
```

- A click opens the full output under that line.
- A second click closes it.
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

## Tasks

The `todo` tool keeps a task list. Each task has an id, a phase, and a status.

- The list shows above the editor while tasks are open.
- `/todos` shows the full list and lets you change it.
- The list clears itself when every task is done.

## Subagents

A subagent is a second Pi process with its own context. Use it for work that
would fill your chat with a lot of text.

| Agent      | Tools     | Use it for                               |
| ---------- | --------- | ---------------------------------------- |
| `scout`    | read only | Finds the files and symbols that matter. |
| `planner`  | read only | Turns a task into a numbered plan.        |
| `worker`   | all tools | Changes files and runs checks.           |
| `reviewer` | read only | Reads a diff and reports defects.        |

- `scout`, `planner`, and `reviewer` cannot change files.
- Two or more `worker` tasks run one after the other, so they do not fight
  over files.
- You can send one task, or up to four tasks at the same time.
- A subagent cannot see this chat. Give it all the paths and details it needs.
- A planner returns the plan in its reply. Give that text to a `worker` to
  carry it out, or ask the agent to save it as a file such as `plan.md`.

By default, a subagent uses the model and the effort of the parent. Run
`/subagents` to change the model, the effort, or an extra prompt for one agent.
These settings are stored in `~/.pi/agent/pi-dev-subagents.json`.
