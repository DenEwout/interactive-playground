# Playground Protocol — v1 (normative)

This document is the single source of truth for the playground runtime. The server
(`server.js`), the watcher (`watch.js`), the inline browser helper (`snippet.html`)
and all skills implement **this** spec. Change the spec first, then the
implementations, then run `node scripts/smoke-test.js`.

## Session directory

All session state lives in one directory, passed to every script as `--dir <absolute path>`.
By convention this is `<project>/.playground/` (gitignored):

| File | Owner | Purpose |
|---|---|---|
| `playground.html` | Claude (Write/Edit) | The page. Fully self-contained (inline CSS/JS, data URIs). |
| `messages.jsonl` | server (append-only) | One JSON object per line, server-assigned `id`. |
| `cursor` | watcher | Highest message `id` already delivered to Claude (plain integer). |
| `server.json` | server | `{port, pid, startedAt, dir, token}` — written after listen, used for discovery and staleness checks. `token` (32 hex chars, fresh per boot) authorizes the control routes. |
| `lesson.json` | Claude (teach-me only) | Lesson plan state. |

## Server

Start: `node server.js --dir <abs path>`

- Binds `127.0.0.1` explicitly (never `localhost`, never `0.0.0.0`) on an
  OS-assigned port (`0`).
- After listening: writes `server.json`, then prints exactly one line:
  `PLAYGROUND READY http://127.0.0.1:<port>/`
- On boot, the next message `id` continues from the number of lines in an
  existing `messages.jsonl` (ids are 1-based, strictly increasing).
- Every response sets `Cache-Control: no-store`.

### Routes

| Method & path | Behavior |
|---|---|
| `GET /` | Serve `playground.html` verbatim, `text/html; charset=utf-8`. If missing: friendly HTML 404 ("Claude has not generated the playground yet"). |
| `GET /api/status` | `200 {"ok":true,"htmlVersion":<mtimeMs of playground.html, 0 if absent>,"lastMessageId":<int>,"claude":<Claude status object, see below>}`. `htmlVersion` is cached and refreshed via `fs.watch` on the session dir (stat-per-request only if `fs.watch` is unavailable). |
| `GET /api/health` | `200 {"ok":true,"app":"playgrounds","protocol":1,"pid":<int>,"port":<int>,"dir":"<session dir, forward slashes>"}` |
| `POST /api/message` | See below. |
| `POST /api/claude-status` | See below. Claude→browser progress channel. **Control route: requires `X-PG-Token`.** |
| `POST /api/shutdown` | `200 {"ok":true}`, then `process.exit(0)` after ~250 ms. **Control route: requires `X-PG-Token`.** |
| anything else | `404 {"ok":false,"error":"not_found"}` |

**Control-route authorization**: the two control routes require an `X-PG-Token`
header equal to the `token` in `server.json`; anything else →
`403 {"ok":false,"error":"bad_token"}`, evaluated before the body is read.
Rationale: loopback-only binding still admits every local process — the token
limits session control (shutdown, fake Claude notes/choices) to whoever can
read the session dir. The token must never be embedded in the page: the
browser only uses `GET /api/status` and `POST /api/message`, which stay
token-free.

No other filesystem path is ever served, and no served path is derived from the
request URL — path traversal is eliminated by construction.

### POST /api/message

Request body (JSON, `Content-Type: application/json`):

```json
{
  "type": "feedback | action | answer | regenerate | done",
  "text": "free-form user text (optional)",
  "target": "widget id / variant id / {file, hunk} object (optional)",
  "data": {},
  "nonce": "client-generated random string (required, dedup key)"
}
```

Server processing, in order:

1. Body larger than **65536 bytes** (checked via `Content-Length` *and* a hard
   read cap, against lying headers) → `413 {"ok":false,"error":"too_large"}`.
2. Unparseable JSON → `400 {"ok":false,"error":"bad_json"}`.
3. `type` not one of the five → `400 {"ok":false,"error":"bad_type"}`. Never persisted.
4. `nonce` matches one of the last **20** accepted nonces →
   `200 {"ok":true,"deduped":true}`. Not persisted, not echoed.
5. More than **5000** messages this session → `429 {"ok":false,"error":"too_many_messages"}`.
6. Otherwise: assign `id` (monotonic int) and `ts` (ISO-8601), append the full
   object as one line to `messages.jsonl`, **print the same JSON line to stdout**,
   reply `200 {"ok":true,"id":<id>}`. Appends are asynchronous but serialized
   through a single in-process queue, so file order always matches `id` order
   (the watcher's cursor depends on this); a failed append replies
   `500 {"ok":false,"error":"write_failed"}` and is not echoed to stdout.
   Accepting a message (persisted, not deduped) also sets the Claude status to
   `{"state":"working","note":"","choices":[]}` — the browser shows its
   progress indicator immediately, before Claude does anything.

### Claude status channel (POST /api/claude-status)

A transient Claude→browser channel. **It is not a chat**: the server holds
exactly **one** in-memory status object — the latest note and the latest set of
clickable next-step choices. Each post replaces the whole object (never
persisted, reset to the initial value on every boot):

```json
{
  "state": "working" | "idle",
  "note": "<string, ≤300 chars>",
  "choices": [ {"label": "...", "action": "...", "data": {}} ],
  "seq": <int>,
  "ts": "<ISO-8601>" | null
}
```

Initial value: `{"state":"idle","note":"","choices":[],"seq":0,"ts":null}`.
Every change increments `seq` (monotonic) and stamps `ts`. The current object
is embedded as `claude` in every `GET /api/status` response.

Request body (JSON):
`{"state": "working"|"idle", "note": "optional", "choices": [optional, ≤4]}`.
Each choice is `{"label": "<string, ≤60>", ...}` plus **exactly one** of:

- `"action": "<string, ≤50>"` (+ optional `"data": {}` object) — clicking sends
  `pg.action(action, data)`; Claude handles it like any skill action.
- `"text": "<string, ≤300>"` — clicking sends `pg.feedback(text)`.

Processing, in order:

1. Body larger than **65536 bytes** (same dual check as `/api/message`) →
   `413 {"ok":false,"error":"too_large"}`.
2. Unparseable JSON → `400 {"ok":false,"error":"bad_json"}`.
3. `state` not `working`/`idle` → `400 {"ok":false,"error":"bad_state"}`.
4. `choices` present but not an array of at most **4** valid choice objects
   (string `label`, exactly one of string `action` / string `text`, `data` if
   present an object) → `400 {"ok":false,"error":"bad_choices"}`.
5. Otherwise: store `state`, `note` truncated to **300** chars (missing or
   non-string → `""`), `choices` with fields truncated to their caps (missing →
   `[]`), bump `seq`, reply `200 {"ok":true,"seq":<int>}`.
   Nothing is written to `messages.jsonl` or stdout.

Who posts what (also encoded in LOOP.md):

- The **server** auto-posts `{"state":"working","note":"","choices":[]}` on
  every accepted browser message — the indicator starts and stale choices
  disappear the moment the user acts.
- **Claude** posts after handling each batch:
  `{"state":"idle","note":"<one line: what changed>","choices":[2-4 suggested next steps]}`.
  The user's primary way of steering is **clicking a choice**, not typing.
  During long work Claude may post intermediate
  `{"state":"working","note":"..."}` updates to keep the indicator informative.

## Watcher

Start: `node watch.js --dir <abs path> [--timeout <seconds, default 600>]`

Blocking process; its exit code is the signal Claude reacts to:

| Exit | Meaning | Behavior |
|---|---|---|
| `0` | New message(s) | Polls `messages.jsonl` every 500 ms for `id > cursor`. Reads are incremental: only bytes appended since the last poll are read and parsed (a stat-size check makes the idle poll free; an incomplete trailing line is buffered until its newline arrives). On hit: prints each new message as a JSON line, writes the highest `id` to `cursor`, exits. |
| `2` | Idle timeout | Prints `WATCH IDLE_TIMEOUT`, exits after `--timeout` seconds without messages. |
| `3` | Server dead | Every 5 s checks the `server.json` pid (on Windows, `EPERM` from `kill(pid,0)` means *alive*). Missing `server.json` or dead pid: prints `WATCH SERVER_DEAD`, exits. |

The watcher owns `cursor`; Claude never tracks message ids itself.

## Message types — required Claude behavior

| `type` | Sent by | Claude must |
|---|---|---|
| `feedback` | free-text box, per-hunk comment box | Make a small, targeted **Edit** to `playground.html` addressing the text (pr-playground: record the comment instead of editing the deliverable). Never a full rewrite. |
| `action` | buttons | Run the skill's handler for `data.action`. Bounded edit or state update. |
| `answer` | quiz widgets | Update lesson state, edit the page to show the explanation and reveal "Next". |
| `regenerate` | "Regenerate" button, or self-judged | **Ask the user for confirmation first** (AskUserQuestion: Regenerate / Just tweak / Cancel). This also applies when Claude itself judges that a `feedback` message requires a structural rewrite. Only after explicit confirmation: Write a new page. |
| `done` | "Finish" button | POST `/api/shutdown`, verify the pid is gone, delete `server.json`, give the session summary, end. |

Batch rule: when one watcher exit delivers several messages, process in `id`
order, collapse consecutive `feedback` into one edit pass, and let a `done`
anywhere in the batch win after the others are acknowledged in the summary.

## Browser helper (snippet.html)

Embedded verbatim into every generated page (templates carry a
`<!-- PG:SNIPPET -->` marker that is replaced by the snippet's content), so the
page stays fully self-contained and works without the server:

- `pg.send(type, payload)` — payload may carry `text`, `target`, `data`. Adds a
  random `nonce`. In **API mode** POSTs to `/api/message`; in **fallback mode**
  formats a readable "paste this to Claude" block and copies it to the clipboard.
- `pg.answer(questionId, choice, correct)` — sugar for `pg.send('answer', ...)`.
- Mode detection at load: `file:` protocol → fallback immediately; otherwise
  probe `GET /api/status` — success → API mode + live-reload polling; repeated
  failures mid-session (5 consecutive) → degrade to fallback and show a banner.

### The Claude sidebar

Over `http:` the snippet builds a fixed **left sidebar** (~280 px; it sets class
`pg-sidebar-on` plus `--pg-sidebar-w` on `<body>`, and pads `body` left so
template content shifts right). **It is deliberately not a chat** — no message
history, no transcript. Top to bottom:

1. **Status strip** — an animated gradient bar + dot, running while
   `state === "working"` (with the working `note` when present), collapsing
   into a brief "✓" flash on the working→idle transition.
2. **Latest from Claude** — a single card with the latest idle `note`. Each new
   note replaces the previous one with a pop-in animation.
3. **Choices** — one tappable chip per `claude.choices` entry, staggered
   slide-in. Click → `pg.action(action, data)` or `pg.feedback(text)`; all
   chips disable instantly and the working strip starts (optimistically — the
   server clears choices on the next accepted message anyway).
4. **Skill actions** — templates provide their skill-specific buttons in a
   `<div id="pg-actions" hidden>` container anywhere in the body; the snippet
   moves its children here. Templates must NOT render their own feedback bar.
5. **Amend input** — one small single-line input ("Amend anything…") that sends
   `pg.feedback(text)`. This is the only free-text affordance; steering is
   primarily by clicking.

Rendering is driven by `claude.seq` on every poll: on change, re-render strip,
note card and chips from the **current** object only. While `working`, a
non-empty `note` renders in the full-width note card as well as the header
label, so progress stays readable. The very first status after a page load
renders silently (no transition animations) so live reloads do not replay
celebrations.

Additional sidebar contract:

- **Graceful ending**: after the page sends a `done` message, the snippet stops
  polling and renders a calm "session ended" state (choices cleared, amend
  disabled) — it must NOT degrade into the dead-server warning, because the
  server exiting is the expected outcome of `done`.
- **Accessibility**: the note card carries `role="status"` and
  `aria-live="polite"`; the decorative strip and dot are `aria-hidden="true"`.
- **Responsive**: below 760 px the sidebar docks off-canvas and a fixed edge
  tab toggles it (`pg-open` class); body padding collapses so content gets the
  full width.

- **File mode hides all Claude interaction**: when the page is opened via
  `file:`, the sidebar is never built, and the snippet adds class `pg-file` to
  `<body>`; snippet CSS hides `#pg-actions` and every element carrying the
  `data-pg-claude` attribute — a shared standalone file shows content only.
  Templates and skills must put `data-pg-claude` on any control whose sole
  purpose is talking to Claude (anything wired to `pg.*`) outside `#pg-actions`.
  In the *dead-server* case (server vanishes mid-session over `http:`) the
  sidebar stays, shows an offline notice, and sends copy to the clipboard.
- Live reload: poll `/api/status` every 1000 ms (5000 ms while the tab is
  hidden, with an immediate poll on return to visibility); when `htmlVersion`
  changes, save scroll position and in-progress input values to
  `sessionStorage`, `location.reload()`, restore on load.
- Shared base styles: the snippet declares the palette
  (`--bg --panel --border --text --muted --accent --accent-2 --good --bad`) and
  `* { box-sizing: border-box }` on the `html` selector — templates do not
  repeat them. Because `html` has lower specificity than `:root`, a page (or a
  restyle edit) overrides the palette with a plain `:root { ... }` block — such
  a page opts out of theming.
- **Themes**: two paired palettes ship in the snippet — warm dark (default) and
  warm light, switched by toggling class `pg-light` on `<html>`. A toggle
  button lives in the sidebar head (or floats top-right in file mode, where
  there is no sidebar — theming is content chrome, not Claude interaction).
  Choice persists in `localStorage` key `pg-theme` (`"light"`/`"dark"`); with
  no stored choice, `prefers-color-scheme` decides. `pg.theme(light)` switches
  programmatically. Skill content must color via the shared variables so both
  themes work; templates may pair their extra variables (e.g. diff colors)
  with `html.pg-light { ... }` overrides.
- `pg.takeText(id)` — utility: returns the trimmed value of the input with that
  id and clears it (`''` when missing/empty).
- Code blocks: at load (every mode, including `file:`) the snippet enhances each
  `<pre data-pg-code="js|html|css">` element (any other value → plain): the
  text content is HTML-escaped, tokens get `pg-kw`/`pg-str`/`pg-cm`/`pg-num`
  spans, and every line gets a non-selectable `pg-lno` gutter number
  (`data-pg-start="<n>"` overrides the first number). Multi-line tokens are
  re-wrapped per line so each rendered line is self-contained. Skills write
  plain escaped code inside the `<pre>` — never hand-rolled span coloring.
  `pg.highlight()` re-runs the pass after dynamic DOM edits.
- ES5-friendly browser JS, no external resources.

## Enriched content (vendored libraries)

Generated pages should communicate visually: hand-rolled **inline SVG/canvas**
drawings cost nothing and are always preferred for simple visuals. For
data-driven graphics, `runtime/vendor/` ships UMD builds that skills may inline
verbatim into a page (a `<script>` whose body is the file's contents — never a
URL, the page must stay self-contained):

| File | Use for |
|---|---|
| `vendor/d3.v7.min.js` (~273 KB) | data-driven charts, force graphs, transitions |

Inline a library at most once per page, and only when actually used.

## Limits & safeguards (summary)

- Loopback-only bind; the control routes additionally require the per-session
  `X-PG-Token` (see Routes), so other local processes cannot shut sessions
  down or spoof Claude notes/choices.
- 64 KiB body cap, 5000 messages/session cap, 20-nonce dedup LRU, 300-char
  Claude status note cap (status is in-memory only, never persisted).
- Watcher idle timeout (default 600 s) plus a 30-watch-cycle check-in rule in
  LOOP.md guarantee periodic human decision points.
- Pages must never embed secrets, tokens, or env values: they travel over plain
  loopback HTTP and the file may be shared standalone.
