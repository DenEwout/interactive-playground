# Playground Protocol (normative contract reference)

Source of truth for the runtime. Change this first, then the implementations
(`server.js`, `playground.js`, `shell.html`, `snippet.html`), then run
`node scripts/smoke-test.js` — ALL GREEN before committing. Runtime Claude
sessions read `LOOP.md` only; this document is dev-facing. The server binds
`127.0.0.1` on an OS-assigned port — **loopback-only is the security boundary**
(no tokens; any local process can reach the API, accepted). Node >= 18,
CommonJS, no package.json; dependencies exist only as pinned single files in
`runtime/vendor/`, inlined at assembly.

## Session directory (`--dir <abs path>`, conventionally `<project>/.playground/`)

| File | Owner | Purpose |
|---|---|---|
| `content.html` or `content.md` | Claude | The page content. `.md` is rendered with vendored marked at assembly (inline HTML passes through) and wins if both exist — delete the twin when switching formats. |
| `diff.patch` | Claude (optional, pr-playground) | Raw unified diff; injected as `window.PG_DIFF` for diff2html. |
| `playground.html` | server | Assembled page, published atomically on every rebuild; doubles as the shareable standalone artifact. |
| `messages.jsonl` | server (append-only) | One JSON message per line, server-assigned `id` (1-based, increasing; boot continues from the highest parseable id after truncating a partial trailing line). |
| `cursor` | watcher | Highest `id` already delivered to Claude. |
| `cycles` | watcher (reset by `start`) | Delivery count driving the 30-cycle check-in. |
| `server.json` | server | `{port, pid, dir}` written after listen. |
| `server.log` | `start` | Detached server stdio. |
| `lesson.json` | Claude (teach-me) | Lesson state. |

## Server — `node server.js --dir <abs> [--title "<page title>"]`

Prints `PLAYGROUND READY http://127.0.0.1:<port>/` after writing `server.json`.
Every response sets `Cache-Control: no-store`. Routes (nothing path-derived,
no static serving):

| Route | Behavior |
|---|---|
| `GET /` | `playground.html` verbatim (read per request); plain-text 404 if absent. |
| `GET /api/status` | `{ok, app:"playgrounds", pid, dir, htmlVersion:<mtimeMs or 0>, lastMessageId, claude}` — polled by the browser (~500 ms) and probed by `start` for reuse (`app` + `dir` match). |
| `POST /api/message` | See schemas below. |
| `POST /api/claude-status` | Claude→browser status; posted by `playground.js watch`. |
| `POST /api/shutdown` | `{ok:true}`, exits ~250 ms later. |

**POST /api/message** — exactly two types, no nonce:

```json
{"type":"user-input", "text":"<required, non-empty>", "target":<optional id or {file,...}>}
{"type":"action", "action":"<required, non-empty; stored truncated to 50>", "data":{}}
```

Processing: body > **65536** bytes → `413 too_large` (Content-Length and a hard
read cap); bad JSON → `400 bad_json`; unknown type → `400 bad_type`; missing
text/action → `400 bad_text` / `400 bad_action`; > **5000** messages →
`429 too_many_messages`. Otherwise assign `id` + `ts`, append synchronously,
echo the JSON line to stdout, reply `{ok, id}`, and auto-set the Claude status
to `{state:"working"}` (failed append → `500 write_failed`, nothing echoed).
Reserved action names: `regenerate` (Claude confirms first), `done` (ends the
session; optional `data`). Unknown extra fields are persisted verbatim.

**POST /api/claude-status** — body `{state, note?, choices?}`. `state` not
`working|idle` → `400 bad_state` (the only rejection). Everything else is
**sanitized server-side**: note → 300 chars; choices → first 4 valid entries
(string `label` ≤ 60 + exactly one of `action` ≤ 50 (+ optional object `data`)
or `text` ≤ 300; invalid entries silently dropped). Stored in memory only as
`{state, note, choices, seq:<monotonic>, ts}`, embedded as `claude` in
`/api/status`. Each accepted browser message resets it to working/empty.

## Assembly (server-side, in server.js)

A **300 ms ticker** stats `content.html`/`content.md`/`diff.patch`; any change
schedules a **150 ms debounced** rebuild. Empty/unreadable content → skip
(torn-write guard). Boot: rebuild if any input — content sources, `shell.html`
or `snippet.html` — is newer than `playground.html` (runtime upgrades apply on
restart).
Page construction (shell + vendors read once at boot):

1. `shell.html` must contain exactly one `<!-- PG:CONTENT -->` (inside
   `<div id="pg-content-root">` — the morph boundary) and one
   `<!-- PG:SNIPPET -->`; `<!-- PG:TITLE -->` is filled from `--title`
   (HTML-escaped, default `Playground`).
2. The **vendor block** is injected immediately before the content-root
   opening tag (OUTSIDE the morph boundary, so morphs never touch it). Order:
   pico.classless.min.css, diff2html.min.css, highlight-theme.min.css (as
   `<style>`), then alpine, idiomorph, highlight, mermaid, chart.umd, d3.v7,
   diff2html (as `<script>`) — scripts precede content so content scripts see
   the globals; Alpine auto-initializes on DOMContentLoaded. `PG:CONTENT` ←
   optional PG_DIFF script + content (both inside the boundary).
3. If `diff.patch` exists, a script setting `window.PG_DIFF` to the diff as a
   JSON string, with every left angle bracket    `\u003c` so an embedded closing script tag cannot break out of the tag.
4. `content.md` → `marked.parse()` output; `content.html` → verbatim.
5. After the snippet splice and **before** content insertion the page must
   contain `BEGIN PG RUNTIME` exactly once (content may mention it freely).
6. Atomic publish: write `.tmp`, rename with brief EPERM/EACCES retry and a
   plain-write fallback (Windows); failure keeps the previous page (stderr →
   `server.log`).

## CLI — `node playground.js <start|watch|end> --dir <abs> ...`

- **`start [--title "..."]`**: Node >= 18 check; `.playground/` gitignore line
  (conventional layout only); reset `cycles`; reuse a healthy same-dir server
  (status probe) or spawn `server.js` detached (stdio → `server.log`), wait
  for readiness; print `PLAYGROUND READY|REUSED <url>`. Reuse keeps the
  original title. Exit 1 with a reason (+ `server.log` tail) on failure.
- **`watch [--timeout <s, default 600>] [--note "..."] [--choices '<json>']`**:
  if note/choices present, first POST `{state:"idle", note, choices}` (raw —
  the server sanitizes; unparseable `--choices` JSON → exit 1 `WATCH ERROR`,
  nothing posted; a failed post only warns). Then poll `messages.jsonl` every
  500 ms (full read, filter `id > cursor`) with a 5 s pid liveness check:

  | Exit | Line | Meaning |
  |---|---|---|
  | 0 | message JSON lines (+ `WATCH CHECKIN 30 cycles - ask the user before continuing` when `cycles` hits 30, then resets) | delivered; cursor + cycles updated |
  | 2 | `WATCH IDLE_TIMEOUT - ask the user: keep watching or finish` | no messages in `--timeout` s |
  | 3 | `WATCH SERVER_DEAD - tell the user; offer to restart or finish` | missing `server.json` or dead pid (`EPERM` = alive) |
  | 1 | `WATCH ERROR <reason>` (stderr) | usage error |

- **`end`**: POST `/api/shutdown`, poll the pid ≤ 2 s, `process.kill` if still
  alive, delete `server.json`, print `PLAYGROUND ENDED`. Exit 1 only when
  there is no usable `server.json`.

## Browser helper (snippet.html) — summary

Inlined at `PG:SNIPPET`. Modes: `file:` → fallback (sidebar never built; CSS
hides `#pg-actions`, `[data-pg-action]`, `[data-pg-claude]`; shell-delegate
widgets keep local behavior); `http:` → API mode after a status probe, with
5 consecutive poll failures degrading to fallback (sends copy a
`formatForPrompt` block to the clipboard via `navigator.clipboard`).

- `pg.input(text, target?)` / `pg.action(name, data?)` mirror the wire 1:1;
  `pg.send` is the low-level call. A delegated click on any
  `[data-pg-action]` element (nearest ancestor wins) sends
  `pg.action(name, JSON.parse(data-pg-data || none))`.
- The left sidebar is an Alpine component over `/api/status` polls (~500 ms):
  working strip, latest idle note, choice chips (`action` choice →
  `pg.action`; `text` choice → `pg.input`), adopted `#pg-actions` buttons,
  one amend input. **Not a chat.** After sending `action:"done"` it stops
  polling and shows a calm ended state.
- On `htmlVersion` change: fetch `/`, morph `#pg-content-root` with Idiomorph
  (scroll/inputs survive), then re-execute the root's `<script>`s,
  `Alpine.destroyTree`+`initTree` it, and re-run hljs/mermaid/diff glue.
- Theming: Pico `data-theme` (dark default) + a small warm-palette override;
  toggle in the sidebar head (floats top-right in file mode); persisted in
  `localStorage pg-theme`. The shared palette vars
  (`--bg --panel --border --text --muted --accent --accent-2 --good --bad`)
  remain available to content/shell CSS.

Shell glue (in `shell.html`): quiz delegate (`.pg-quiz-opt` local reveal +
`pg.action('answer', ...)`, send skipped in file mode), variant-note delegate,
`window.PG_DIFF` → diff2html render into `#pg-diff` + per-FILE comment box
(`pg.input(text, {file})`) + relocation of `<template data-pg-note
data-file="...">` Claude notes under their file headers, hljs + mermaid passes.

## Limits

64 KiB request bodies, 5000 messages/session, note ≤ 300, ≤ 4 choices
(label ≤ 60, action ≤ 50, text ≤ 300) — all enforced/sanitized server-side.
Pages are fully self-contained (inline vendors, data URIs, no external URLs)
and must never embed secrets or environment values.
