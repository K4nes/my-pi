# my-pi

Makes Pi 1.7.0 look better: a startup panel, a status footer, one-line tool
rows, and a dark theme.

It also adds a task list, subagents, and a few small helpers.

The code is local TypeScript and JSON. It installs no npm packages.

## What it looks like

Pi starts with the panel:

![Startup panel](docs/startup.png)

A run shows one line per tool call, then the answer:

![Tool rows and footer](docs/tool-rows.png)

## What you get

| Part | What it does |
| --- | --- |
| Startup panel | Shows loaded resources as short rows with counts. `ctrl+o` shows every name. |
| Status footer | Two lines under the editor: speed, tasks, branch, folder, model, cost, context use. |
| Tool rows | One line per tool call. Click a line to open the full output. |
| Skill rows | Shows skill use in violet, so it does not look like a file read. |
| Tasks | A `todo` tool and a `/todos` panel. The list clears itself when all items are done. |
| Subagents | Runs a second Pi process for one task. |
| Small tools | Adds `web_search`, `web_fetch`, and `ask_user`. |
| Theme | A dark theme with teal, violet, and amber colors. |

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
