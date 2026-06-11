# Playground Protocol (normative)

This document is the single source of truth for the playground runtime. The server
(`server.js`), the assembler (`assemble.js`), the watcher (`watch.js`), the status
helper (`status.js`), the bootstrap (`start.js`), the inline browser helper
(`snippet.html`) and all skills implement **this** spec. Change the spec first, then
the implementations, then run `node scripts/smoke-test.js`.

**Audience note**: runtime Claude sessions read `LOOP.md` only — everything they
need (including every numeric limit that matters to them) is inlined there. This
document is the dev-facing spec.

## Session directory

All session state lives in one directory, passed to every script as `--dir <absolute path>`.
By convention this is `<project>/.playground/` (gitignored):

| File | Owner | Purpose |
|---|---|---|
| `content.html` | Claude (Write/Edit) | **The only file Claude writes.** An HTML fragment (no `<html>/<head>/<body>`) — the page content. The server wraps and publishes it automatically on every change. |
| `shell.html` | start.js (copy) | The skill's page chrome (head, CSS, `#pg-actions`, delegates) copied from `skills/<name>/shell.html` at bootstrap, with `<!-- PG:TITLE -->` filled. Claude never reads or edits it. |
| `playground.html` | server (assemble + atomic publish) | The full assembled page: shell + snippet + content (+ auto-detected d3). Fully self-contained (inline CSS/JS, data URIs). Persisted on every rebuild so it doubles as the shareable standalone artifact. |
| `messages.jsonl` | server (append-only) | One JSON object per line, server-assigned `id`. |
| `cursor` | watcher | Highest message `id` already delivered to Claude (plain integer). |
| `cycles` | watcher (reset by start.js) | Count of watcher deliveries since session start — drives the 30-cycle check-in. |
| `server.json` | server | `{port, pid, startedAt, dir, token}` — written after listen, used for discovery and staleness checks. `token` (32 hex chars, fresh per boot) authorizes the control routes; the helpers read it from here, Claude never handles it. |
| `server.log` | start.js | Server stdout/stderr when the server is booted detached via `start.js`. |
| `lesson.json` | Claude (teach-me only) | Lesson plan state. |

## Bootstrap (start.js)

```
node start.js --dir <abs path> [--shell <abs path to skill shell.html>] [--title "<page title>"]
```

Lifecycle orchestration, not wire protocol (Claude-facing contract in LOOP.md):

- Checks Node >= 14; ensures the conventional `.playground/` gitignore line.
- **Shell copy**: with `--shell`, copies the file to `SESSION/shell.html`
  (overwriting — this is how a second skill takes over a reused server), replacing
  every `<!-- PG:TITLE -->` with the HTML-escaped `--title` value (default
  `Playground`). Without `--shell`: an existing `SESSION/shell.html` is kept (the
  resume case); if none exists either → exit 1.
- Resets `cycles` to 0.
- Reuses a healthy server (`GET /api/health` is `ok` with `app: "playgrounds"` and
  a matching `dir`) or spawns a detached one (stdio → `server.log`) and waits for
  readiness.
- Prints exactly `PLAYGROUND READY|REUSED http://127.0.0.1:<port>/` on success;
  exit 1 prints why (with a `server.log` tail). It does **not** print the token —
  no Claude-facing consumer needs it.

## Server

Start: `node server.js --dir <abs path>` (normally via `start.js`).

- Binds `127.0.0.1` explicitly (never `localhost`, never `0.0.0.0`) on an
  OS-assigned port (`0`).
- After listening: writes `server.json`, then prints exactly one line:
  `PLAYGROUND READY http://127.0.0.1:<port>/`
- On boot, an existing `messages.jsonl` is repaired and re-anchored: a trailing
  partial line (crash mid-append) is truncated away, and the next message `id`
  continues from the highest *parseable* `id` in the log (ids are 1-based and
  strictly increasing; a failed append may leave a gap).
- Every response sets `Cache-Control: no-store`.

### Routes

| Method & path | Behavior |
|---|---|
| `GET /` | Serve `playground.html` verbatim, `text/html; charset=utf-8`. If missing: friendly HTML 404 ("Claude has not generated the playground yet"). The bytes may be served from an in-memory cache invalidated by the same `fs.watch` that tracks `htmlVersion` (responses are byte-identical to a disk read). |
| `GET /api/status` | `200 {"ok":true,"htmlVersion":<mtimeMs of playground.html, 0 if absent>,"lastMessageId":<int>,"claude":<Claude status object, see below>}`. `htmlVersion` is cached and refreshed via `fs.watch` on the session dir (stat-per-request only if `fs.watch` is unavailable). Optional long-poll form: `?wait=1&since=<htmlVersion>:<claudeSeq>` — see **Long-poll** below. |
| `GET /api/health` | `200 {"ok":true,"app":"playgrounds","pid":<int>,"port":<int>,"dir":"<session dir, forward slashes>"}` |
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
token-free. The Claude-side helpers (`watch.js`, `status.js`) read the token
from `server.json` themselves.

No other filesystem path is ever served, and no served path is derived from the
request URL — path traversal is eliminated by construction.

### Assembly (server-side)

The server owns page assembly; Claude never emits the shell, snippet or vendored
bytes and never runs a build command. The pure assembly function lives in
`assemble.js` (required by the server; also runnable standalone:
`node assemble.js --dir <abs path>` reads `shell.html` + `content.html` and
publishes — used by tests and as a manual export).

Inputs and rules:

1. `shell.html` must contain exactly **one** `<!-- PG:CONTENT -->` and exactly
   **one** `<!-- PG:SNIPPET -->` marker. Zero or multiple of either → assembly
   fails (CLI: exit 1; server: keep the previous page, log to stderr →
   `server.log`).
2. `<!-- PG:SNIPPET -->` is replaced with the contents of `runtime/snippet.html`
   (resolved relative to `assemble.js`, never the request or the session dir).
3. **d3 auto-detection**: the *`<script>` blocks* of `content.html` are scanned
   for `/\bd3\s*\./`. On a hit, a `<script>` whose body is
   `runtime/vendor/d3.v7.min.js` verbatim is injected immediately **before** the
   content at the `PG:CONTENT` slot, so `d3` is defined before content scripts
   run. Prose mentions of d3 outside script blocks never trigger injection.
   There is no marker and no flag.
4. `<!-- PG:CONTENT -->` is replaced with (optional d3 script +) the content
   fragment.
5. Any leftover `<!-- PG:TITLE -->` (normally filled by start.js) is replaced
   with `Playground` — a comment inside `<title>` would render as literal text.
6. After the snippet splice and **before** the content is inserted, the page
   must contain `BEGIN PG RUNTIME` exactly once; otherwise assembly fails as
   in rule 1. The count deliberately excludes the content: content is free to
   mention the runtime-block banner (a PR review of this repo, a lesson about
   the runtime) without breaking assembly.
7. **Atomic publish**: write `playground.html.tmp`, rename over
   `playground.html` (short EPERM/EACCES retry plus a plain-write fallback for
   Windows), so the browser never reloads into a half-written page and the
   mtime bumps once.

Server-side triggering:

- The session-dir `fs.watch` (the same one that tracks `htmlVersion`) also
  reacts to `content.html` and `shell.html` events: debounce **150 ms**
  (coalesces editor truncate+write and rapid edit bursts), then assemble and
  publish. The resulting `playground.html` change is picked up by the existing
  `htmlVersion` machinery — cache invalidation, long-poll wake, browser reload.
- **Torn-write guard**: if `content.html` reads back empty or unreadable, the
  rebuild is skipped (the next event retries); the previous page stays live.
- **Boot-time assembly**: on server start, if `content.html` exists and
  `playground.html` is missing or older than `content.html`/`shell.html`,
  assemble once (crash/resume recovery).
- When `fs.watch` is unavailable, a 500 ms mtime poll on
  `content.html`/`shell.html` replaces the event trigger (same debounce).

### Long-poll (GET /api/status?wait=1&since=...)

Event-driven status delivery without changing the response shape: the body is
**identical** to a plain `GET /api/status`, only the timing differs. The plain
(no `wait`) form keeps its instant-response behavior unchanged.

- `since` is `<htmlVersion>:<claudeSeq>`, the client's last-seen values. The
  server splits on the **last** `:` (htmlVersion is a float mtimeMs, compared
  as a string; seq as an integer).
- If the current state already differs from `since`, or `since` is absent or
  unparseable, or the parked-connection cap is hit → respond immediately.
- Otherwise the response is **parked** and flushed by the first of:
  1. `htmlVersion` change (via the session-dir `fs.watch`), **debounced
     150 ms** and only when the value actually changed;
  2. any Claude-status bump (a `POST /api/claude-status`, or an accepted
     browser message auto-flipping the status to `working`);
  3. a **25 s** server-side timeout → respond with the current (unchanged)
     status, HTTP 200;
  4. shutdown → all parked responses are flushed with the current status
     before the process exits.
- At most **32** parked connections; beyond that, requests are answered
  immediately (graceful degradation to fast polling, never an error). A closed
  client connection releases its slot.
- Test hook: env `PG_TEST_WAIT_MS` overrides the 25 s timeout (test suites
  only, not part of the public contract).

### POST /api/message

Request body (JSON, `Content-Type: application/json`). Exactly **two** types:

```json
{
  "type": "user-input",
  "text": "free-form user text (required, non-empty string)",
  "target": "widget id / variant id / {file, hunk} object (optional)",
  "nonce": "client-generated random string (required, dedup key)"
}
```

```json
{
  "type": "action",
  "action": "named action (required, non-empty string; stored truncated to 50 chars)",
  "data": {},
  "nonce": "client-generated random string (required, dedup key)"
}
```

Server processing, in order:

1. Body larger than **65536 bytes** (checked via `Content-Length` *and* a hard
   read cap, against lying headers) → `413 {"ok":false,"error":"too_large"}`.
2. Unparseable JSON → `400 {"ok":false,"error":"bad_json"}`.
3. `type` not one of the two → `400 {"ok":false,"error":"bad_type"}`. Never persisted.
4. `user-input` without a non-empty string `text` →
   `400 {"ok":false,"error":"bad_text"}`. Never persisted.
5. `action` without a non-empty string `action` →
   `400 {"ok":false,"error":"bad_action"}`. Never persisted.
6. `nonce` missing or not a non-empty string →
   `400 {"ok":false,"error":"bad_nonce"}`. Never persisted.
7. `nonce` matches one of the last **20** accepted nonces →
   `200 {"ok":true,"deduped":true}`. Not persisted, not echoed.
8. More than **5000** messages this session → `429 {"ok":false,"error":"too_many_messages"}`.
9. Otherwise: assign `id` (monotonic int) and `ts` (ISO-8601), append the full
   object as one line to `messages.jsonl`, **print the same JSON line to stdout**,
   reply `200 {"ok":true,"id":<id>}`. Appends are asynchronous but serialized
   through a single in-process queue, so file order always matches `id` order
   (the watcher's cursor depends on this); a failed append replies
   `500 {"ok":false,"error":"write_failed"}` and is not echoed to stdout.
   The nonce joins the dedup LRU only on a successful append — a `write_failed`
   message was never accepted, so the client may retry with the same nonce.
   Accepting a message (persisted, not deduped) also sets the Claude status to
   `{"state":"working","note":"","choices":[]}` — the browser shows its
   progress indicator immediately, before Claude does anything.

**Reserved action names** (wired by shells/snippet, behavior in LOOP.md):
`regenerate` (Claude must confirm with the user first) and `done` (ends the
session; may carry `data`, e.g. a review verdict). Skills define the rest.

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
  an `action` message; Claude handles it like any skill action.
- `"text": "<string, ≤300>"` — clicking sends a `user-input` message.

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

Who posts what (Claude side is mediated by helpers, never raw HTTP):

- The **server** auto-posts `{"state":"working","note":"","choices":[]}` on
  every accepted browser message — the indicator starts and stale choices
  disappear the moment the user acts.
- **watch.js** posts `{"state":"idle","note":...,"choices":...}` when started
  with `--note`/`--choices` — the standard "reply, then wait" turn ending.
- **status.js** posts intermediate `{"state":"working","note":"..."}` updates
  during long work, and performs the shutdown for `--end`.
- Both helpers **clamp client-side** (note → 300, label → 60, action → 50,
  choice text → 300, choices → first 4) and warn on stderr, so an oversize
  value degrades instead of erroring; the server still validates as the
  authority.

## Watcher (watch.js)

```
node watch.js --dir <abs path> [--timeout <seconds, default 600>]
              [--note "<one line>"] [--choices '<json array of choice objects>']
```

If `--note` and/or `--choices` is present, the watcher first posts
`{"state":"idle","note":<note or "">,"choices":<choices or []>}` to
`/api/claude-status` (token from `server.json`, clamped as above). Unparseable
`--choices` JSON → usage error, exit 1, nothing posted. A failed post (server
unreachable) warns on stderr and continues — the liveness check decides.

Then it blocks; its exit code plus a self-describing final stdout line is the
signal Claude reacts to:

| Exit | Final line | Meaning |
|---|---|---|
| `0` | (message JSON lines) | New message(s): polls `messages.jsonl` every 500 ms for `id > cursor`, with an `fs.watch` fast path on the session dir (the 500 ms poll is the normative fallback). Reads are incremental (stat-size check; an incomplete trailing line is buffered until its newline arrives). On hit: prints each new message as a JSON line, writes the highest `id` to `cursor`, exits. A failed cursor write is reported on stderr but still exits 0 — delivery is at-least-once. |
| `0` | `WATCH CHECKIN ...` (after the messages) | Appended when the persisted `cycles` count reaches **30**: `WATCH CHECKIN 30 cycles - ask the user before continuing`. The counter resets to 0 (next check-in 30 cycles later). `cycles` is incremented on every exit-0 delivery. |
| `2` | `WATCH IDLE_TIMEOUT - ask the user: keep watching or finish` | No messages for `--timeout` seconds. |
| `3` | `WATCH SERVER_DEAD - tell the user; offer to restart or finish` | Every 5 s checks the `server.json` pid (on Windows, `EPERM` from `kill(pid,0)` means *alive*). Missing `server.json` or dead pid. |
| `1` | `WATCH ERROR <reason>` (stderr) | Usage/configuration error (missing `--dir`, invalid `--choices` JSON). Nothing was watched. |

The watcher owns `cursor` and `cycles`; Claude never tracks ids or counts
cycles itself.

## Status helper (status.js)

```
node status.js --dir <abs path> --state working --note "<one line>"   # progress during long work
node status.js --dir <abs path> --end                                  # end the session
```

- Progress form: posts `{"state":"working","note":...}` (clamped) with the
  token from `server.json`. Prints `STATUS POSTED seq=<n>`.
- `--end`: POST `/api/shutdown` with the token; poll the `server.json` pid for
  up to ~2 s; if still alive, `process.kill(pid)`; delete `server.json`;
  print `PLAYGROUND ENDED`. A dead pid behind an existing `server.json` still
  ends cleanly (cleanup is the goal); exit 1 only when there is no usable
  `server.json` to act on.

## Message types — required Claude behavior

| `type` | Sent by | Claude must |
|---|---|---|
| `user-input` | amend box, text choices, per-hunk comment boxes, quiz free-text | Make a small, targeted **Edit** to `content.html` addressing `text` (scoped to `target` when present). Never a full rewrite. Skills may override the effect (e.g. pr-playground records review comments instead of editing the deliverable). |
| `action` | buttons (`data-pg-action`), action choices, shell delegates | Run the skill's handler for `msg.action` with `msg.data`. Bounded edit or state update. Reserved: `regenerate` → **ask the user for confirmation first** (also when Claude itself judges that a `user-input` requires a structural rewrite); `done` → end the session (`status.js --end`, summary). |

Batch rule: when one watcher exit delivers several messages, process in `id`
order, collapse consecutive `user-input` into one edit pass, and let a `done`
anywhere in the batch win after the others are acknowledged in the summary.

## Browser helper (snippet.html)

Embedded verbatim into every assembled page (the shell carries the
`<!-- PG:SNIPPET -->` marker), so the page stays fully self-contained and works
without the server:

- `pg.send(type, payload)` — low level; adds a random `nonce`. In **API mode**
  POSTs to `/api/message`; in **fallback mode** formats a readable "paste this
  to Claude" block (including the `action` name for action messages) and copies
  it to the clipboard.
- `pg.input(text, target)` — sends `{type:"user-input", text, target}`.
- `pg.action(name, data)` — sends `{type:"action", action:name, data}`.
- **Declarative wiring**: one delegated click listener handles any element
  carrying `data-pg-action="<name>"` (nearest such ancestor of the click
  target wins): it sends `pg.action(name, JSON.parse(data-pg-data))`
  (`data-pg-data` optional; invalid JSON → `{}` plus a console warning).
  Clicks are ignored while a send is in flight. This is how generated content
  wires custom controls — no inline JS needed.
- Mode detection at load: `file:` protocol → fallback immediately; otherwise
  probe `GET /api/status` — success → API mode + live-reload polling; repeated
  failures mid-session (5 consecutive) → degrade to fallback and show a banner.

### The Claude sidebar

Over `http:` the snippet builds a fixed **left sidebar** (~280 px; it sets class
`pg-sidebar-on` plus `--pg-sidebar-w` on `<body>`, and pads `body` left so
shell content shifts right). **It is deliberately not a chat** — no message
history, no transcript. Top to bottom:

1. **Status strip** — an animated gradient bar + dot, running while
   `state === "working"` (with the working `note` when present), collapsing
   into a brief "✓" flash on the working→idle transition.
2. **Latest from Claude** — a single card with the latest idle `note`. Each new
   note replaces the previous one with a pop-in animation.
3. **Choices** — one tappable chip per `claude.choices` entry, staggered
   slide-in. Click → `pg.action(action, data)` or `pg.input(text)`; all
   chips disable instantly and the working strip starts (optimistically — the
   server clears choices on the next accepted message anyway).
4. **Skill actions** — shells provide their skill-specific buttons in a
   `<div id="pg-actions" hidden>` container anywhere in the body; the snippet
   moves its children here. Shells must NOT render their own feedback bar.
5. **Amend input** — one small single-line input ("Amend anything…") that sends
   `pg.input(text)`. This is the only free-text affordance; steering is
   primarily by clicking.

Rendering is driven by `claude.seq` on every poll: on change, re-render strip,
note card and chips from the **current** object only. While `working`, a
non-empty `note` renders in the full-width note card as well as the header
label, so progress stays readable. The very first status after a page load
renders silently (no transition animations) so live reloads do not replay
celebrations.

Additional sidebar contract:

- **Graceful ending**: after the page sends `{type:"action", action:"done"}`,
  the snippet stops polling and renders a calm "session ended" state (choices
  cleared, amend disabled) — it must NOT degrade into the dead-server warning,
  because the server exiting is the expected outcome of `done`.
- **Accessibility**: the note card carries `role="status"` and
  `aria-live="polite"`; the decorative strip and dot are `aria-hidden="true"`.
- **Responsive**: below 760 px the sidebar docks off-canvas and a fixed edge
  tab toggles it (`pg-open` class); body padding collapses so content gets the
  full width.

- **File mode hides all Claude interaction**: when the page is opened via
  `file:`, the sidebar is never built, and the snippet adds class `pg-file` to
  `<body>`; snippet CSS hides `#pg-actions`, every element carrying
  `data-pg-action` (a purely declarative control has no local behavior to
  lose), and every element carrying the `data-pg-claude` attribute (the escape
  hatch for non-button Claude-only elements) — a shared standalone file shows
  content only. Shell-delegate widgets (quiz options, comment boxes, variant
  notes) keep their local behavior in file mode; only the send is skipped.
  In the *dead-server* case (server vanishes mid-session over `http:`) the
  sidebar stays, shows an offline notice, and sends copy to the clipboard.
- Live reload & status: a **visible** tab in API mode holds exactly one
  long-poll (`GET /api/status?wait=1&since=<htmlVersion>:<claudeSeq>`,
  `since` omitted while either value is unknown) with a client-side
  `xhr.timeout` of **35 s** (above the server's 25 s park timeout; an XHR
  timeout counts as a poll failure), and re-issues immediately on every
  response. A **hidden** tab plain-polls (no `wait`) every 5000 ms, with an
  immediate long-poll on return to visibility. A failed poll retries after
  1000 ms; **5 consecutive** failures still degrade to fallback mode, and any
  successful response (including a server-side timeout response, which is a
  200) resets the counter. When `htmlVersion` changes, save scroll position
  and in-progress input values to `sessionStorage`, `location.reload()`,
  restore on load.
- Shared base styles: the snippet declares the palette
  (`--bg --panel --border --text --muted --accent --accent-2 --good --bad`) and
  `* { box-sizing: border-box }` on the `html` selector — shells do not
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
  themes work; shells may pair their extra variables (e.g. diff colors)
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
data-driven graphics, `runtime/vendor/` ships UMD builds that are inlined
verbatim into a page (a `<script>` whose body is the file's contents — never a
URL, the page must stay self-contained):

| File | Use for |
|---|---|
| `vendor/d3.v7.min.js` (~273 KB) | data-driven charts, force graphs, transitions |

Inlining is automatic: `assemble.js` injects d3 when the content's `<script>`
blocks reference `d3.` (see **Assembly**). At most once per page, never
hand-emitted by Claude, no marker, no flag.

## Limits & safeguards (summary)

- Loopback-only bind; the control routes additionally require the per-session
  `X-PG-Token` (see Routes), so other local processes cannot shut sessions
  down or spoof Claude notes/choices. The token stays inside the session dir
  and the helpers; Claude never sees or sends it.
- 64 KiB body cap, 5000 messages/session cap, 20-nonce dedup LRU, 300-char
  Claude status note cap (status is in-memory only, never persisted). The
  helpers clamp client-side, so the caps are invisible to Claude.
- Watcher idle timeout (default 600 s) plus the watcher-owned 30-cycle
  check-in guarantee periodic human decision points without Claude counting
  anything.
- Pages must never embed secrets, tokens, or env values: they travel over plain
  loopback HTTP and the file may be shared standalone.
