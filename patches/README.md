# Local Pi patches

Optional. Skip this folder unless streaming large code blocks feels slow: it
edits Pi's own JavaScript bundle, so it is the one part of this repository that
touches something other than an extension.

The installer copies these files and does not run them. Apply by hand when you
want the speed-up, and expect to port the manifest after a Pi update.

Pi re-lexes and re-wraps a streaming code block on every frame. This folder
patches that in the installed release. `pi update` replaces the release
directory, so reapply after every update:

```sh
node ~/.pi/agent/patches/streaming-perf.mjs
```

Restart Pi afterwards. `/doctor` shows the recorded state, so a patch lost to an
update is visible instead of silent.

## Files

| File | Role |
| --- | --- |
| `manifest.json` | The edits as data: selector, marker, ops, snippets. Port a new Pi version by editing this file. |
| `streaming-perf.mjs` | Applier: finds each chunk, applies the ops, syntax-checks, rolls back on failure, writes `state.json`. |
| `state.json` | Written by the applier: Pi version, per-chunk hash, `applied` / `partial` / `unported`. `/doctor` reads it. |

`node streaming-perf.mjs --check` reports without writing.

## What it changes

- Code blocks highlight only a trailing window while streaming; the whole block
  refreshes once a second and always at message end.
- `wrapTextWithAnsi` memoizes wrapped lines (bounded at 4000 entries). Callers
  must treat the array as read-only.
- The assistant text block can skip repaints while streaming (opt-in interval).

## Knobs

| Variable | Default | Effect |
| --- | --- | --- |
| `PI_STREAM_TEXT_INTERVAL_MS` | `0` | Minimum gap between streamed text repaints. `33` caps the transcript at ~30 fps and halves terminal writes |
| `PI_STREAM_CODE_WINDOW` | `120` | Lines re-highlighted per streaming frame |
| `PI_STREAM_CODE_REFRESH_MS` | `1000` | Interval for a full highlight pass while streaming |
| `PI_WRAP_CACHE_SIZE` | `4000` | Memoized wrapped lines; `0` disables |

Backups are written next to each patched chunk as `*.pre-stream-perf`.

## After a Pi update

1. Run the applier.
2. If it prints `unported`, a needle moved. Fix the `selector`, `find`, or anchor
   for that edit in `manifest.json` and run again. The release is left unchanged
   for a failed edit.
3. `/doctor` should print `✓ patches applied for <version>`.
