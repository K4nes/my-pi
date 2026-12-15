# AGENTS.md

Repository context and engineering rules for **`my-pi`** (`K4nes/my-pi`, MIT) — a modular customization pack of extensions and a dark theme for the [Pi](https://pi.dev) coding agent.

---

## 1. Runtime, Tooling & Commands

- **Language & packaging:** Plain TypeScript (`.ts`) loaded directly by Pi's runtime, plus `themes/pi-dev.json`. **No `package.json`, no `node_modules`, no `tsconfig.json`, no build step, no lockfile.**
- **Allowed imports:** Node built-ins (`node:*`), `typebox`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `@earendil-works/pi-ai`, and relative intra-repo files **with explicit `.ts` extensions** (e.g., `../shared/ui.ts`, `./render.ts`).
- **Target Pi version:** Pi `1.10.0+` on Node `v26` (native TS type-stripping). Because type-stripping runs without a typechecker, **type errors do not fail at runtime** — rely on tests and careful signature inspection.
- **Run test suite (the only test command):**
  ```bash
  node --import ./tests/pi-loader.mjs --test --test-timeout=15000 tests/
  ```
  `--import ./tests/pi-loader.mjs` is **mandatory**. It validates `$PI_INSTALL_ROOT/current-version` (default `~/.pi/agent/install/current-version`) and `$PI_INSTALL_ROOT/releases/<v>/node_modules`, and unconditionally resolves `@earendil-works/pi-*` and `typebox` against the installed Pi release. Without it, bare Pi imports fail with `ERR_MODULE_NOT_FOUND`.
- **Install / Uninstall:**
  ```bash
  ./install.sh [--dry-run|--verify|--force|--rollback]
  ./uninstall.sh [--force]
  ```
  `install.sh` resolves symlinks on `$0`, validates `settings.json` before mutating, checks ownership against `$agent_dir/.my-pi-manifest.json` (refusing to clobber foreign folders unless `--force`), stages an atomic copy into `$agent_dir/.my-pi/staging.$$/` (`shared/` moved first), backs up prior files to `$agent_dir/.my-pi/backup/`, writes `.my-pi-manifest.json` with SHA-256 hashes, cleans legacy `extensions/pi-dev` / `*.pre-stream-perf` / `patches`, and sets `theme: "pi-dev"` + `quietStartup: "header"` while inheriting prior settings on upgrades. `uninstall.sh` removes only manifest-owned paths and restores prior settings.

---

## 2. Repository Map

Every feature lives in its own deletable folder under `extensions/` (plus standalone `extensions/startup-panel.ts`).

| Path | Role | Registered Tools / Commands / Shortcuts | Key Hooks / Surfaces |
|---|---|---|---|
| `extensions/shared/` | Shared utilities (`ui.ts`, `menu.ts`, `session-state.ts`, `shell-utils.ts`, `todo-reducer.ts`, `usage.ts`) | **None — never add `index.ts` or `package.json` here** (Pi would load it as an extension) | Event bus `my-pi:state-changed`, exact-width `fit()`, `sumUsage` |
| `extensions/startup-panel.ts` | Hero header (logo, version, context files, grouped skills, prompts, extensions) | — | `session_start` → `ctx.ui.setHeader` (`PI_STARTUP_PALETTE=neon`) |
| `extensions/footer/index.ts` | Priority-packed responsive 2-line status bar (context gauge down to 20 cols, per-turn cost delta, 16-turn `tok/s` sparkline, badges, model, git branch, cwd, cache %) + window title | — | `session_start`, `session_tree`, `turn_end`, `model_select`, `thinking_level_select`, `session_shutdown` → `setFooter`, `setTitle` |
| `extensions/tool-rows/` | Compact 1-line tool rows with micro-summaries (`index.ts`, `render.ts` `planDetail()` budgeting) + per-patch `probePatches()` (`compact-thinking.ts`) | — | `registerToolRenderer`, `session_start`, `session_shutdown` |
| `extensions/ask-user/` | Single & multi-question clarification form (`index.ts`, `panel.ts` clamped layout + inline `Other…` + digit-select) | Tool `ask_user` | `QuestionPanel` via `ctx.ui.custom({ blocked: { kind: "question" } })`, `pi-ask` session log |
| `extensions/todos/index.ts` | Event-sourced session todo journal (immutable IDs, archiving, `dependsOn`), width-clamped widget, and unsettled-todo watchdog | Tool `todo` (`executionMode: "sequential"`), `/todos` | Widget `pi-dev-todos`, `session_start`, `session_tree`, `session_shutdown`, `context`, `before_agent_start`, `agent_before_settle` |
| `extensions/subagent/` | Sync subprocesses & async in-process `AgentSession` DAGs (`index`, `async`, `inprocess`, `runner`, `invocation`, `watchdog`, `registry`, `registry-batches`, `scheduler`, `worktree`, `budget`, `artifacts`, `config`, `mailbox`, `status`, `ui`) | Tools `subagent`, `subagent_cancel`; `/subagents` (incl. live **Runs** view) | Per-batch status slots + shared widget `"subagents"`, JSONL journals, idle-activity watchdog (`PI_SUBAGENT_IDLE_MS`), inline delegate shell timeout, `pi.sendMessage({ customType: "subagent-async" }, { triggerTurn: true })`, `pi.appendUsage`, `session_start`, `session_shutdown` |
| `extensions/permissions/index.ts` | Lightweight opt-in 4-mode (`full`, `ask`, `auto`, `strict`) write/shell guardrail + `PI_DEV_PERMISSION_MODE` seeding | `/permissions` | `session_start`, `session_tree`, `session_shutdown`, `tool_call` (`full` short-circuits line 1) |
| `extensions/servers/` | Cross-platform listener discovery (`/proc/net/tcp{,6}` + socket inodes, Win32, macOS), TOCTOU-proof kill, HTTP/TCP health probes, attach/restart (`index.ts`, `listeners.ts`, `supervise.ts`) | `/servers [all\|attach :port]` | `before_agent_start`, `tool_result` (PID-delta arming), `agent_settled` |
| `extensions/shell-timeout/index.ts` | Default `bash`/`powershell` timeout via `tool_call` (`PI_SHELL_DEFAULT_TIMEOUT_S`, default `180`s; `0`/`off` disables) | — | `tool_call` (mutates omitted `input.timeout` in place) |
| `extensions/workbench/` | Help, content-addressed git snapshot checkpoints + `/undo`/`/redo` journal, diff, session recap, manifest-aware doctor, OSC notifications (`index.ts`, `checkpoints.ts`, `recap.ts`, `doctor.ts`) | `/pi-dev`, `/checkpoint`, `/checkpoints`, `/rewind`, `/undo`, `/redo`, `/diff`, `/recap`, `/doctor` | `session_start`, `session_tree`, `agent_start` (`PI_DEV_AUTO_CHECKPOINT=1`), `agent_settled`, `session_shutdown` |
| `extensions/web/` | Pinned-IP SSRF-guarded fetch + linear HTML-to-Markdown + disk LRU 304 cache + parallel 3-engine RRF search (`index.ts`, `web-utils.ts`, `extract.ts`, `cache.ts`, `rank.ts`, `engines/{ddg,ddglite,bing}.ts`) | Tools `web_fetch`, `web_fetch_many`, `web_search`; `/web [status\|debug]` | — |
| `extensions/open/` | Provenance-aware opener with numeric IPv4/IPv6 `host:port`, `path:line[:col]` editor jumps, OSC-8 links, and verified Windows launcher (`index.ts`, `resolver.ts`) | Tool `open_target`; `/open [target]`, shortcut `ctrl+alt+o` | — |
| `extensions/image-paste/index.ts` | Clipboard image tokenizer (Unix, Windows spaces & UNC), `AttachmentRegistry` (5 MiB & vision guards), interactive 1-line chip tray (`ctrl+←/→`, `ctrl+x`), and guaranteed Kitty cleanup | — | `session_start` (`setEditorComponent`), `session_tree`, `session_shutdown`, `input` |
| `extensions/stream-perf/index.ts` | In-memory monkey-patch of `AssistantMessageComponent.{updateContent,invalidate}` & `Markdown.renderBlock`: theme-/grammar-aware 8-block `HighlightCache`, byte-capped `WrappedLineCache` (`PI_WRAP_CACHE_BYTES`), dirty-flag throttle | — | `session_start`, `session_shutdown` |
| `themes/pi-dev.json` | Dark theme (`okhsl` palette, 15 `vars`, ~65 semantic `colors`, 7-step thinking ramp) | — | Activated via `settings.json` `theme: "pi-dev"` |
| `tests/` | `node:test` suite (18 test files + `pi-loader.mjs`, 340 tests) | — | Direct relative imports into `extensions/` |
| `docs/` | `extensions.md`, `async-subagents.html`, screenshots (`startup.png`, `tool-rows.png`) | — | — |

---

## 3. Core Architecture & Invariants

### Extension Independence
- Feature folders **never import from other feature folders** — only from `../shared/*.ts`.
- Never rely on extension load order. Extensions stay independently deletable; deleting any folder degrades gracefully without breaking others.
- Never add `index.ts` or `package.json` inside `extensions/shared/`.

### Session State & Cross-Extension Bus (`extensions/shared/session-state.ts`)
- Durable state is stored on the active session branch via `pi.appendEntry(customType, data)` and reconstructed on `session_start` / `session_tree` via `readSessionState(ctx)` so `/tree` forks preserve state.
- Persisted entry types (both current and legacy `pi-dev-*` names **must** remain supported on read):
  - Todos: `pi-todos` v2 append-only `TodoEvent` journal + legacy snapshot `pi-todos`/`pi-dev-todos` adapter
  - Permissions: `pi-permissions` (legacy `pi-dev-permissions`)
  - Checkpoints: `pi-checkpoint` (legacy `pi-dev-checkpoint`) + `pi-checkpoint-journal` — git refs under `refs/pi-dev/checkpoints/*` are the source of truth
  - Ask decisions: `pi-ask` (legacy `pi-dev-ask`)
- **Deterministic replay:** Journal events are authoritative and deduplicated by `toolCallId`; nested codemode calls at or before legacy whole-list snapshots are absorbed so legacy branches never duplicate items; every persisted read is TypeBox `Value.Check`-validated and malformed entries are skipped silently.
- **Event bus:** `pi.events.emit("my-pi:state-changed", { kind, ... })` is notification-only. There is **no shared mutable store** across extensions.
- **Todo reducer (`extensions/shared/todo-reducer.ts`):** Pure event-sourced state machine (`foldTodoEvents` / `applyTodoEvent`). Invariants: monotonic `nextTodoId` (never recycled), completed lists move to `archived` instead of wiping history, at most one `in_progress` item, `dependsOn` blocks starting unmet prerequisites, no-op `update` returns an error.

### TUI, Rendering & Input Conventions (`extensions/shared/ui.ts`, `menu.ts`)
- **Key handling:** Always use `matchesKey(...)` and `isPrintable(data, char)` — never raw `data === "j"` checks.
- **Exact-width & selection-safe clipping:** Always route row clipping/padding through `fit(text, width)` (or `padVisible`/`padBetween`/`frameTitle`), which guarantees `visibleWidth(out) === width` across ASCII/CJK/emoji/ZWJ/ANSI and replaces trailing `\x1b[0m` with foreground/style-only `\x1b[22;23;24;29;39m` so `selectedBg` is preserved. `PI_DEV_STRICT_WIDTH=1` enables a stderr width canary.
- **Panel contract:** `capturesViewportInput = true`, `render(width)` (exact width, clamped to terminal height), `invalidate()`, `handleInput(data)`, and `handleMouse(event)` checking panel bounds.
- **Theming:** Use semantic roles (`accent`, `borderMuted`, `customMessageLabel`, `dim`, `error`, `mdHeading`, `muted`, `success`, `text`, `toolTitle`, `warning`, `selectedBg`).
- **Non-TUI degradation:** Every interactive panel/renderer degrades cleanly when `ctx.mode !== "tui"` or `!ctx.hasUI`; destructive headless commands (`/todos clear`, `/checkpoints prune`) fail closed unless `--yes` is passed.

### Prototype Patching Contract (`tool-rows/compact-thinking.ts`, `stream-perf/index.ts`)
1. **Per-patch `probe()` before `install()`:** Verify expected prototype methods before patching; `tool-rows` probes `skill`, `thinking`, and `tool` independently so one changed Pi internal leaves healthy patches active.
2. **Idempotent global slot:** Store `{ restore }` on `globalThis` (`__piDevToolRunsPatches`, `__piDevStreamPerfPatches`), restore prior install before re-installing, and **delete** the global slot inside `restore()`.
3. **Fail-open `try/catch`:** Patched methods and footer `render()` never throw into the TUI render loop.
4. **Clean `session_shutdown`:** Always invoke `restore()` on shutdown.
5. **One-way dependency in `tool-rows/`:** `render.ts` never imports Pi UI classes at runtime; deleting `compact-thinking.ts` leaves compact tool rows functional via `pi.registerToolRenderer`.

### Security & Safety Invariants
- **`permissions`:** `full` mode short-circuits on line 1 (zero overhead). In `ask`/`auto`/`strict`, fails closed when `!ctx.hasUI`, checks `outsideWorkspace` (`rel === ".." || rel.startsWith(".." + sep)` — allows `..notes.md`), checks `SENSITIVE_PATHS` (including `.envrc`, `.aws/`, `.kube/`, `.docker/config.json`, `*.tfvars`, `*.tfstate*`, excluding `*.pub`), and checks `extractShellWriteTargets(cmd)`. Seeds from `PI_DEV_PERMISSION_MODE` when no branch entry exists.
- **`web` (`web_fetch` / `web_fetch_many`):** Validates URLs and resolves DNS on **every redirect hop** (`redirect: "manual"`, max 4 hops), pinning the validated IP via custom `node:http`/`node:https` `lookup` + TLS `servername` to close DNS rebinding. Single-pass linear HTML-to-Markdown tokenizer (`<50 ms` on 1.2 MB hostile pages), BOM/XML/`<meta>` charset sniffing, 20 s timeout, 3 MiB cap, atomic disk LRU 304 cache.
- **`servers`:** Refuses killing `pid <= 1`, `process.pid`, `process.ppid`, or ownerless (`pid: null`) rows. Re-verifies `(pid, starttime, socketInode)` immediately before signalling (TOCTOU-proof). Canonicalizes `realpathSync(ctx.cwd)` for project attribution.
- **`open`:** Blocks credential-bearing URLs and confirms tool-scraped external URLs instead of auto-opening.

### Subagent Subsystem (`extensions/subagent/`)
- **Unified invocation (`invocation.ts`):** Shared `resolveInvocation()` ensures sync (`runner.ts`) and async (`inprocess.ts`) parity for appended system prompts, `AGENTS.md` context loading, strict explicit-model validation, and `PI_DEV_PERMISSION_MODE` propagation.
- **Lifecycle & scheduling (`registry-batches.ts`, `async.ts`, `scheduler.ts`, `worktree.ts`):** `BatchRegistry` tracks every async batch with JSONL journals under `$PI_CODING_AGENT_DIR/subagent-runs/`, flushes & cancels on `session_shutdown`, and reports interrupted runs on `session_start`. Failure-aware DAG supports `onFailure: "skip" | "continue" | "fail-fast"` and `retries: 0..3`. `ResourceScheduler` serializes same-tree `fs:write` delegates while readers fill the cap; `isolation: "worktree"` runs parallel writers in detached git worktrees with rollback-safe `--3way` patch application.
- **Spend & artifacts (`budget.ts`, `artifacts.ts`):** `BudgetGovernor` enforces per-delegate and per-batch token/USD caps on `message_end`. Full outputs save atomically to `<runsDir>/<batch>/<id>.md` with fair per-task inline budgets and optional TypeBox `outputSchema` checks.
- **Config (`registry.ts`, `config.ts`):** Builtins (`scout`, `planner`, `worker`, `reviewer`) + `~/.pi/agent/agents/*.md` (strict own-line frontmatter fences, case-insensitive booleans, path-verified deletion). Overrides in `~/.pi/agent/pi-dev-subagents.json` and concurrency cap (`4|8|16|32`) in `~/.pi/agent/subagent-pool.json` are re-read live on every task.

---

## 4. Adding or Modifying Extensions

When adding, renaming, or removing an extension folder, update **all 5 places**:
1. `extensions/<name>/index.ts` (extract pure logic into helper modules so tests can import them directly)
2. `install.sh` (folder copy list)
3. `uninstall.sh` (legacy fallback folder list)
4. `extensions/workbench/index.ts` (`DOCTOR_FEATURES` inventory and expected tools)
5. `README.md`, `docs/extensions.md`, and `AGENTS.md`

### Testing Conventions
- Framework: built-in `node:test` + `node:assert/strict` with `--test-timeout=15000` (no mock libraries, no live network in unit tests).
- Import internal helpers directly by relative `.ts` path.
- Isolate filesystem tests with `mkdtempSync(join(tmpdir(), "…-"))` and sandbox `process.env.PI_CODING_AGENT_DIR` (always restored in `finally`).
- Prefer dependency injection over monkey-patching globals.
- Keep `tests/stream-perf.test.ts`'s `probe()` and `tests/tool-rows.test.ts`'s `probePatches()` assertions passing as integration canaries against the installed Pi release.

---

## 5. Remaining Caveats

- **Single-process module globals:** `todos`, `permissions`, `workbench`, and `image-paste` keep active session state in module-level variables rehydrated on `session_start`/`session_tree` (safe for single-session TUI; concurrent in-process sessions would need per-session maps).
