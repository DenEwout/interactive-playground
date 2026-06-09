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
| `server.json` | server | `{port, pid, startedAt, dir}` — written after listen, used for discovery and staleness checks. |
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
| `GET /api/status` | `200 {"ok":true,"htmlVersion":<mtimeMs of playground.html, 0 if absent>,"lastMessageId":<int>}` |
| `GET /api/health` | `200 {"ok":true,"app":"playgrounds","protocol":1,"pid":<int>,"port":<int>,"dir":"<session dir, forward slashes>"}` |
| `POST /api/message` | See below. |
| `POST /api/shutdown` | `200 {"ok":true}`, then `process.exit(0)` after ~250 ms. |
| anything else | `404 {"ok":false,"error":"not_found"}` |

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
   reply `200 {"ok":true,"id":<id>}`.

## Watcher

Start: `node watch.js --dir <abs path> [--timeout <seconds, default 600>]`

Blocking process; its exit code is the signal Claude reacts to:

| Exit | Meaning | Behavior |
|---|---|---|
| `0` | New message(s) | Polls `messages.jsonl` every 500 ms for `id > cursor`. On hit: prints each new message as a JSON line, writes the highest `id` to `cursor`, exits. |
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
- Live reload: poll `/api/status` every 1000 ms; when `htmlVersion` changes,
  save scroll position and in-progress input values to `sessionStorage`,
  `location.reload()`, restore on load.
- ES5-friendly browser JS, no external resources.

## Limits & safeguards (summary)

- Loopback-only bind; `/api/shutdown` is acceptable solely because of it.
- 64 KiB body cap, 5000 messages/session cap, 20-nonce dedup LRU.
- Watcher idle timeout (default 600 s) plus a 30-watch-cycle check-in rule in
  LOOP.md guarantee periodic human decision points.
- Pages must never embed secrets, tokens, or env values: they travel over plain
  loopback HTTP and the file may be shared standalone.
