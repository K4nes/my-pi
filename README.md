# my-pi

Makes Pi 1.7.0 look better: a startup panel, a status footer, one-line tool
rows, and a dark theme.

It also adds a task list, subagents, and a few small helpers.

The code is local TypeScript and JSON. It installs no npm packages. One folder
per feature, so you can name the feature you mean and turn off only that one.
See [docs/extensions.md](docs/extensions.md).

## What it looks like

Pi starts with the panel:

![Startup panel](docs/startup.png)

A run shows one line per tool call, then the answer:

![Tool rows and footer](docs/tool-rows.png)

## What you get

| Part | Folder | What it does |
| --- | --- | --- |
| Startup panel | `startup-panel.ts` | Shows loaded resources as short rows with counts. `ctrl+o` shows every name. |
| Status footer | `footer/` | Two lines under the editor: speed, tasks, branch, folder, model, cost, context use. |
| Tool rows | `tool-rows/` | One line per tool call. Click a line to open the full output. |
| Tasks | `todos/` | A `todo` tool, a live list, and `/todos`. The list clears itself when all items are done. |
| Subagents | `subagent/` | Runs a second Pi process for one task. |
| Servers | `servers/` | `/servers` shows and stops local dev servers. |
| Permissions | `permissions/` | `/permissions full\|ask\|auto\|strict`. |
| Web | `web/` | `web_search` and `web_fetch`. |
| Ask | `ask-user/` | The `ask_user` tool. |
| Open | `open/` | `/open` and `ctrl+alt+o` open a URL or file outside Pi. |
| Images | `image-paste/` | `ctrl+v` pastes a clipboard image. |
| Workbench | `workbench/` | `/checkpoint`, `/rewind`, `/diff`, `/recap`, `/doctor`, `/pi-dev`. |
| Shared code | `shared/` | Not an extension. Types and helpers imported by the folders above. |
| Theme | `themes/pi-dev.json` | A dark theme with teal, violet, and amber colors. |

## Install

Needs Pi 1.7.0, a terminal with true color, and git.

1. Clone this repository:

   ```bash
   git clone https://github.com/K4nes/my-pi.git ~/my-pi
   ```

2. Run the installer:

   ```bash
   ~/my-pi/install.sh
   ```

3. Start Pi again. Run `/doctor` to check the install.

Already have this folder? Run `./install.sh` inside it. The installer copies the
extensions and the theme, then adds two settings. It keeps your other settings.
Run it again after `git pull` to update.

## Commands

| Command | What it does |
| --- | --- |
| `/pi-dev` | Shows every command and shortcut. |
| `/todos` | Shows the task list. |
| `/doctor` | Checks the theme, the extension, the tools, and git. |

## Remove

```bash
~/my-pi/uninstall.sh
```

It deletes the files it copied and sets `"theme"` back to `"system"` and
`"quietStartup"` back to `false`.

## License

MIT. See [LICENSE](LICENSE).
