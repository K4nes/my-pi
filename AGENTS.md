# AGENTS.md

Repository context and engineering rules for **`my-pi`** (`K4nes/my-pi`, MIT) — a modular customization pack of extensions and a dark theme for the [Pi](https://pi.dev) coding agent.

---

## 1. Runtime, Tooling & Commands

- **Language & packaging:** Plain TypeScript (`.ts`) loaded directly by Pi's runtime, plus `themes/pi-dev.json`. **No `package.json`, no `node_modules`, no `tsconfig.json`, no build step, no lockfile.**
- **Allowed imports:** Node built-ins (`node:*`), `typebox`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `@earendil-works/pi-ai`, and relative intra-repo files **with explicit `.ts` extensions** (e.g., `../shared/ui.ts`, `./render.ts`).
- **Target Pi version:** Docs reference Pi `1.8.0+`; local test environment runs Pi `1.10.0` on Node `v26` (native TS type-stripping). Because type-stripping runs without a typechecker, **type errors do not fail at runtime** — rely on tests and careful signature inspection.
- **Run test suite (the only test command):**
  ```bash
  node --import ./tests/pi-loader.mjs --test tests/
  ```
  `--import ./tests/pi-loader.mjs` is **mandatory**. It reads `$PI_INSTALL_ROOT/current-version` (default `~/.pi/agent/install/current-version`) and registers a `module.registerHooks` resolver hook so `@earendil-works/pi-*` imports resolve against the real installed Pi release. Without it, bare Pi imports fail with `ERR_MODULE_NOT_FOUND`.
- **Install / Uninstall:**
  ```bash
  ./install.sh    # Copies extensions/ + startup-panel.ts + themes/pi-dev.json into $PI_CODING_AGENT_DIR (~/.pi/agent)
  ./uninstall.sh  # Removes installed files and restores settings.json if unchanged
  ```
  Installer copies (does not symlink), cleans up legacy `extensions/pi-dev`, restores any `*.pre-stream-perf` release bundle backups, deletes deprecated `$agent_dir/patches`, and sets `theme: "pi-dev"` + `quietStartup: "header"` in `$agent_dir/settings.json` while preserving all other keys.

---

## 2. Repository Map

Every feature lives in its own deletable folder under `extensions/` (plus standalone `extensions/startup-panel.ts`).

| Path | Role | Registered Tools / Commands / Shortcuts | Key Hooks / Surfaces |
|---|---|---|---|
| `extensions/shared/` | Shared utilities (`ui.ts`, `menu.ts`, `session-state.ts`, `shell-utils.ts`, `todo-reducer.ts`) | **None — never add `index.ts` or `package.json` here** (Pi would load it as an extension) | Event bus `my-pi:state-changed` |
| `extensions/startup-panel.ts` | Hero header (logo, version, context files, grouped skills, prompts, extensions) | — | `session_start` → `ctx.ui.setHeader` (`PI_STARTUP_PALETTE=neon`) |
| `extensions/footer/index.ts` | 2-line status bar (tok/s, permissions/todos badges, model, cost, git branch, cwd, cache %, context gauge) + window title | — | `session_start`, `session_tree`, `turn_end`, `model_select`, `thinking_level_select`, `session_shutdown` → `setFooter`, `setTitle` |
| `extensions/tool-rows/` | Compact 1-line tool rows (`index.ts`, `render.ts`) + optional prototype patches (`compact-thinking.ts`) | — | `registerToolRenderer`, `session_start`, `session_shutdown` |
| `extensions/ask-user/index.ts` | Single clarification prompt with 2–6 options + optional free-text `Other…` | Tool `ask_user` | `QuestionPanel` via `ctx.ui.custom({ blocked: { kind: "question" } })` |
| `extensions/todos/index.ts` | Session todo list, live widget, and unsettled-todo watchdog | Tool `todo` (`executionMode: "sequential"`), `/todos` | Widget `pi-dev-todos`, `session_start`, `session_tree`, `session_shutdown`, `context`, `before_agent_start`, `agent_before_settle` |
| `extensions/subagent/` | Delegate tasks sync (child `pi` subprocess) or async (in-process `AgentSession` DAG + mailbox) across 9 files | Tool `subagent`, `/subagents` | Status + widget `"subagents"`, `pi.sendMessage({ customType: "subagent-async" }, { triggerTurn: true })`, `pi.appendUsage` |
| `extensions/permissions/index.ts` | 4-mode (`full`, `ask`, `auto`, `strict`) tool gate for `write`/`edit`/`bash`/`powershell` | `/permissions` | `session_start`, `session_tree`, `session_shutdown`, `tool_call` |
| `extensions/servers/index.ts` | Discover listening TCP ports (`ss`→`lsof`→`netstat`), attribute to project, kill process trees | `/servers [all]` | `before_agent_start`, `tool_call`, `agent_settled` |
| `extensions/workbench/index.ts` | Help, git stash-ref checkpoints, diff, session recap, health doctor, long-turn OSC notifications | `/pi-dev`, `/checkpoint`, `/checkpoints`, `/rewind`, `/undo`, `/diff`, `/recap`, `/doctor` | `session_start`, `session_tree`, `agent_start`, `agent_settled`, `session_shutdown` |
| `extensions/web/` | SSRF-guarded HTTP fetch + DDG/Bing search (`index.ts`, `web-utils.ts`) | Tools `web_fetch`, `web_search` | — |
| `extensions/open/index.ts` | Open latest URL or file from conversation in OS handler | `/open [target]`, shortcut `ctrl+alt+o` | — |
| `extensions/image-paste/index.ts` | Replace pasted `/pi-clipboard-*` paths with `[image #N]` tokens, base64 `ImageContent`, and Kitty/inline previews | — | `session_start` (`setEditorComponent`), `session_shutdown`, `input` |
| `extensions/stream-perf/index.ts` | In-memory monkey-patch of `AssistantMessageComponent.updateContent` & `Markdown.renderBlock` (windowed code highlight, LRU wrap cache, optional throttle) | — | `session_start`, `session_shutdown` |
| `themes/pi-dev.json` | Dark theme (`okhsl` palette, 15 `vars`, ~65 semantic `colors`, 7-step thinking ramp) | — | Activated via `settings.json` `theme: "pi-dev"` |
| `tests/` | `node:test` suite (8 test files + `pi-loader.mjs`, 62 tests) | — | Direct relative imports into `extensions/` |
| `docs/` | `extensions.md`, `async-subagents.html`, screenshots (`startup.png`, `tool-rows.png`) | — | — |

---

## 3. Core Architecture & Invariants

### Extension Independence
- Feature folders **never import from other feature folders** — only from `../shared/*.ts`.
- Never rely on extension load order. Extensions stay independently deletable; deleting any folder should degrade gracefully without breaking others.
- Never add `index.ts` or `package.json` inside `extensions/shared/`.

### Session State & Cross-Extension Bus (`extensions/shared/session-state.ts`)
- Durable state is stored on the active session branch via `pi.appendEntry(customType, data)` and reconstructed on `session_start` / `session_tree` via `readSessionState(ctx)` so `/tree` forks preserve state.
- Persisted entry types (both current and legacy names **must** remain supported on read):
  - Todos: `pi-todos` (legacy `pi-dev-todos`) + `todo` toolResult `details`
  - Permissions: `pi-permissions` (legacy `pi-dev-permissions`)
  - Checkpoints: `pi-checkpoint` (legacy `pi-dev-checkpoint`) — git refs under `refs/pi-dev/checkpoints/*` are the actual source of truth; entries are a cache.
- **Two-pass replay** (do not collapse): Pass 1 collects `toolCallId`s from persisted `pi-todos` entries; Pass 2 replays branch entries, `todo` tool results, and nested `codemode` `todo` calls whose `call.id` wasn't already persisted.
- Every persisted read is schema-validated with TypeBox `Value.Check`; malformed entries are silently skipped (never throw during replay).
- **Event bus:** `pi.events.emit("my-pi:state-changed", { kind, ... })` is notification-only (e.g., triggers footer re-render). There is **no shared mutable store** across extensions.
- **Todo reducer (`extensions/shared/todo-reducer.ts`):** Pure in-place state machine shared by the `todo` tool, `/todos`, and codemode replay. Invariants: at most one `in_progress` item at a time; auto-clears the list and resets `nextTodoId = 1` when all items become `done`.

### TUI, Rendering & Input Conventions (`extensions/shared/ui.ts`, `menu.ts`)
- **Key handling:** Always use `matchesKey(...)` and `isPrintable(data, char)` (from `shared/ui.ts`) — **never raw `data === "j"` checks**, which break under Kitty CSI-u / xterm `modifyOtherKeys`.
- **Selection-safe clipping:** `padVisible` replaces `truncateToWidth`'s trailing `\x1b[0m` with `\x1b[22;23;24;29;39m` (foreground/style-only reset) so row background (`selectedBg`) is preserved. Any custom clipping must preserve this.
- **Panel contract:** `capturesViewportInput = true`, `render(width)` (cached by width/selection/rows, clamped to `width`), `invalidate()` (clears caches on theme change), `handleInput(data)`, and `handleMouse(event)` checking `[panelLeft, panelRight)` bounds against a recorded `rows[{y, value}]` map (returning `undefined` outside the panel so Pi can scroll).
- **Theming:** Use semantic roles (`accent`, `borderMuted`, `customMessageLabel`, `dim`, `error`, `mdHeading`, `muted`, `success`, `text`, `toolTitle`, `warning`, `selectedBg`) — do not hardcode ANSI colors in panel bodies. Raw RGB is only used in `startup-panel.ts` via `foregroundAnsi(..., theme.getColorMode())`.
- **Non-TUI degradation:** Every interactive panel/renderer must degrade cleanly when `ctx.mode !== "tui"` or `!ctx.hasUI` (e.g., `showPanel` falls back to `ctx.ui.notify`, `ask_user` falls back to `select`/`input` or assumption text).

### Prototype Patching Contract (`tool-rows/compact-thinking.ts`, `stream-perf/index.ts`)
Both files patch internal Pi prototypes where no public API exists (`AssistantMessageComponent`, `ToolExecutionComponent`, `SkillInvocationMessageComponent`, `Markdown`). Maintain these invariants:
1. **`probe()` before `install()`:** Verify expected prototype methods exist before patching; bail cleanly with a one-time warning if Pi changed internals.
2. **Idempotent global slot:** Store `{ restore }` on `globalThis` (`__piDevToolRunsPatches`, `__piDevStreamPerfPatches`) and restore prior install before re-installing.
3. **Fail-open `try/catch`:** Patched methods must never throw into the TUI render loop — catch, notify once asynchronously (`setTimeout(..., 0)`), and delegate to the original method.
4. **Clean `session_shutdown`:** Always invoke `restore()` on shutdown.
5. **One-way dependency in `tool-rows/`:** `render.ts` must never import Pi UI classes at runtime; deleting `compact-thinking.ts` must leave compact tool rows functional via `pi.registerToolRenderer`.

### Security & Safety Invariants
- **`permissions`:** Must **fail closed** when `!ctx.hasUI` (`confirm` returns `false`). `catastrophic` shell commands are blocked in `ask`, `auto`, and `strict` modes. `canonicalPath` walks up to the deepest existing ancestor so symlinks on not-yet-created nested paths resolve safely.
- **`shared/shell-utils.ts`:** Joins line continuations (`\` + newline, `` ` `` + newline) **before** splitting lines so multi-line destructive commands cannot bypass rules. Checks `CATASTROPHIC_RULES` across all lines before `DANGEROUS_RULES`. Covers POSIX and PowerShell.
- **`web` (`web_fetch`):** Validates URLs and resolves DNS with `isPrivateIp` on **every redirect hop** (`redirect: "manual"`, max 4 hops). Blocks non-http(s), embedded credentials, `localhost`/`*.local`, IPv4 private/reserved ranges, and non-global IPv6 (including `2002::/16`, Teredo, `2001:db8::/32`). Enforces 20 s timeout and 3 MiB streaming cap.
- **`servers`:** Refuses killing `pid <= 1`, `process.pid`, or `process.ppid`. `isProjectCommand` enforces path boundary delimiters so `/app` does not match `/app-v2`.

### Subagent Subsystem (`extensions/subagent/`)
- **Two execution modes:**
  - `sync` (default): `runner.ts` spawns isolated `pi --mode json -p ...` child subprocesses (prompt piped over stdin, detached process group on POSIX for `kill(-pid)`, 10-min timeout). Concurrency uses `batchConcurrency()` = `1` if any task's agent has `writes: true`, else `min(cap, n)`.
  - `async` (`mode: "async"`): `async.ts` (`AsyncBatch` DAG) + `inprocess.ts` (shared `ModelRuntime`, in-memory `AgentSession`, 120k est. token budget + 10-min timeout) + `mailbox.ts` (250 ms burst-coalescing `pi.sendMessage` with `triggerTurn: true`).
- **Registry & Config (`registry.ts`, `config.ts`):** Builtins (`scout`, `planner`, `worker`, `reviewer`) + `~/.pi/agent/agents/*.md` (frontmatter parsed by hand-rolled parser; builtins win on duplicate names; `edit`/`write` requires `writes: true`). Per-agent overrides live in `~/.pi/agent/pi-dev-subagents.json` and concurrency cap (`4|8|16|32`) in `~/.pi/agent/subagent-pool.json` (atomic `.tmp` + `renameSync`, re-read live on every task — do not cache).
- **Usage accounting:** Credit usage via `pi.appendUsage` *before* pushing to mailbox (wrapped in `try/catch`); only report uncredited usage in sync tool results. Filter model pickers to chat models via `isChatModel`.

---

## 4. Adding or Modifying Extensions

When adding, renaming, or removing an extension folder, update **all 5 places**:
1. `extensions/<name>/index.ts` (extract pure logic into helper modules so tests can import them directly)
2. `install.sh` (folder copy list)
3. `uninstall.sh` (folder removal list)
4. `extensions/workbench/index.ts` (`/doctor` hardcoded extension inventory and expected tools)
5. `README.md` & `docs/extensions.md`

### Testing Conventions
- Framework: built-in `node:test` + `node:assert/strict` (no mock libraries, no Pi stubs, no network, no spawned child processes in unit tests).
- Import internal helpers directly by relative `.ts` path.
- Isolate filesystem tests with `mkdtempSync(join(tmpdir(), "…-"))` and sandbox `process.env.PI_CODING_AGENT_DIR` (always restored in `finally`).
- Prefer dependency injection (clock functions, `Launch` callbacks, `setCapabilities`/`resetCapabilitiesCache`) over monkey-patching globals.
- Keep `tests/stream-perf.test.ts`'s `probe()` assertion passing — it acts as an integration canary against the installed Pi release.

---

## 5. Known Landmines & Active Debt

- **`extensions/subagent/index.ts`:** `toSpec()` is dead code; async `params.tasks` bypasses it, so tasks missing `id` can crash inside `planAsync` instead of returning a clean validation error.
- **Async writer concurrency:** `AsyncBatch` uses `maxConcurrency()` directly rather than `batchConcurrency()`, so parallel async `worker` tasks do not auto-serialize writes.
- **Mailbox shutdown:** `ResultMailbox.flush()` is not wired to `session_shutdown`, so settlements buffered within the 250 ms coalesce window can drop on exit.
- **Docs/script drift:** `README.md` and `docs/extensions.md` still state Pi `1.8.0` (installed `1.10.0`); `docs/async-subagents.html` is unlinked from `README.md`; `uninstall.sh` does not clean legacy `extensions/pi-dev`.
- **Single-process module globals:** `todos`, `permissions`, and `image-paste` keep active state in module-level variables rehydrated on `session_start`/`session_tree` (safe for single-session TUI, fragile under concurrent sessions in one process).
