# Playground session lifecycle (shared by all playground skills)

You are running an interactive playground session. The user interacts with a
generated HTML page in their browser; their clicks and feedback flow back to you
as messages. Follow this lifecycle exactly. The wire format is defined in
`PROTOCOL.md` (same directory); this file tells you what to *do*.

Throughout: `RUNTIME` = `${CLAUDE_PLUGIN_ROOT}/runtime`, `SESSION` = the
absolute path of `<project>/.playground`. Always double-quote both in commands.

## 1. Session start

1. **Check Node**: run `node --version`. Requires v14+. If Node is missing,
   tell the user this plugin needs Node >= 14 and stop.
2. **Gitignore**: if the project is a git repo and `.playground/` is not
   ignored, append `.playground/` to `.gitignore` (create it if needed).
3. **Reuse or start the server**:
   - If `SESSION/server.json` exists, GET `http://127.0.0.1:<port>/api/health`
     (use `curl -s` or `Invoke-RestMethod`). If it responds with `ok: true` and
     its `dir` matches `SESSION` → **reuse** the running server; skip to step 4.
   - Otherwise delete the stale `server.json` (if any) and start fresh:
     run `node "RUNTIME/server.js" --dir "SESSION"` **in the background**
     (Bash `run_in_background: true`). Then poll for `SESSION/server.json`
     (every ~500 ms, give up after 5 s and report the failure). Read the `port`
     from it.
4. **Generate the page** (skill-specific content):
   - Read the skill's `template.html` and `RUNTIME/snippet.html`.
   - Replace the `<!-- PG:SNIPPET -->` marker in the template with the entire
     contents of `snippet.html`.
   - Fill in the skill's content. The page must be **fully self-contained**:
     inline CSS/JS only, images as data URIs, no external URLs. Never embed
     secrets, tokens, or environment values - the page travels over plain
     loopback HTTP and the file may be shared standalone.
   - Put the `data-pg-claude` attribute on every control you generate whose
     sole purpose is talking to Claude (anything wired to `pg.*`) outside the
     template's `#pg-actions` container. When the page is opened as a plain
     `file://`, the runtime hides `#pg-actions` and all `[data-pg-claude]`
     elements so the standalone file shows content only. (The runtime sidebar
     provides the free-text input and adopts the `#pg-actions` buttons - never
     add your own chat box or feedback bar.)
   - **Communicate visually, optimize for engagement.** Prefer showing over
     telling: hand-rolled inline SVG or canvas drawings cost nothing - use them
     freely for diagrams, timelines, comparisons. For data-driven charts inline
     `RUNTIME/vendor/d3.v7.min.js` (insert the file's contents as a `<script>`
     body, at most once per page - never a URL). Make interactions immediately
     rewarding: visible state changes on every click, progress that fills,
     results that animate in.
   - Mark every code sample as `<pre data-pg-code="js">` (or `html`/`css`) with
     plain escaped text inside - the runtime adds syntax highlighting and line
     numbers. Never hand-roll per-token span coloring.
   - **Color through the shared variables** (`--bg --panel --border --text
     --muted --accent --accent-2 --good --bad`): the runtime ships dark and
     light themes plus a user toggle, and only variable-driven content follows
     it. Pair any extra colors you introduce with an `html.pg-light { ... }`
     override; never add your own theme switch.
   - Write the result to `SESSION/playground.html`.
5. **Print the URL** so the terminal makes it clickable - on its own line,
   nothing else on that line:

   ```
   http://127.0.0.1:<port>/
   ```

   Tell the user to open it, and that you will keep watching for their feedback
   in the browser; they do not need to type anything here.
6. **Start the watcher** (step 2 below) and end your turn.

## 2. The watch loop

Start the watcher **in the background** (Bash `run_in_background: true`):

```
node "RUNTIME/watch.js" --dir "SESSION" --timeout 600
```

End your turn after starting it. You will be re-invoked when it exits:

| Watcher result | What you do |
|---|---|
| exit 0, printed JSON message lines | Handle each message (section 3), then restart the watcher and end your turn. |
| exit 2, `WATCH IDLE_TIMEOUT` | Ask the user (AskUserQuestion): "Keep watching the playground?" with options *Keep watching* (restart watcher) / *Finish session* (section 4). |
| exit 3, `WATCH SERVER_DEAD` | Tell the user the playground server stopped. Offer to restart the session (section 1, step 3) or finish. |

**Runaway protection**: count your watch cycles. After **30** cycles in one
session, check in with the user before continuing (AskUserQuestion: continue /
finish). Never restart the watcher in a tight loop - if it exits 0 with no
parseable message lines twice in a row, something is wrong: stop and tell the user.

## 3. Handling messages

Process messages **in id order**. Collapse consecutive `feedback` messages into
a single edit pass. If a `done` appears anywhere in the batch, acknowledge the
other messages in the session summary and then finish (section 4).

| `type` | What you do |
|---|---|
| `feedback` | Make a **small, targeted Edit** to `SESSION/playground.html` that addresses `text` (scoped to `target` when present). The browser live-reloads on its own (~1 s). Do not rewrite the page. Skills may override this (e.g. PR review records comments instead of editing). |
| `action` | Look up `data.action` in the skill's handler table and do exactly that. Bounded edits or state updates only. |
| `answer` | Update the skill's state file, then edit the page to show the explanation for the chosen answer and reveal the way forward. |
| `regenerate` | **Safeguard - never regenerate silently.** Ask first (AskUserQuestion): "Regenerate the whole playground?" with options *Regenerate* / *Just tweak instead* / *Cancel*. Only on *Regenerate*: Write a fresh page (template + snippet again). This rule also applies when YOU judge that a `feedback` message really needs a structural rewrite - ask the same question first. |
| `done` | Finish the session (section 4). |

**Choices back to the browser**: the page has a Claude sidebar — a working
strip, your latest note, and tappable next-step **choices**. It is deliberately
not a chat: every post replaces the previous one, and the user steers primarily
by *clicking*, not typing. The server flips the indicator to `working`
automatically the moment a message arrives; you turn it off. After handling a
batch (except `done`), POST to `/api/claude-status`:

```json
{"state": "idle",
 "note": "<one line: what you changed>",
 "choices": [
   {"label": "Make the header bolder", "action": "amend-header"},
   {"label": "Try a light variant", "text": "show me a light-theme variant"}
 ]}
```

(via `curl -s -X POST http://127.0.0.1:<port>/api/claude-status -H "Content-Type: application/json" -H "X-PG-Token: <token>" --data "..."`
or `Invoke-RestMethod -Headers @{'X-PG-Token'='<token>'} ...` — both `port` and
`token` come from `SESSION/server.json`; without the token the server replies
403.) Rules:

- **Always offer 2–4 choices** — concrete next steps that make sense right now.
  An `action` choice comes back to you as an `action` message (handle it even
  if you invented the action name on the spot — you wrote it, you own it); a
  `text` choice comes back as plain `feedback`.
- Stay within the field caps defined in PROTOCOL.md (the server truncates or
  rejects; PROTOCOL.md is the single source for the numbers).
- During long work (>~15 s, e.g. a regenerate) post intermediate
  `{"state":"working","note":"..."}` updates so the strip says what you are doing.

After handling a batch (except `done`): post the idle status with fresh choices
as above, restart the watcher, end your turn with a one-line note of what you
changed.

## 4. Session end

Triggered by a `done` message, the user saying stop, or their choice at a check-in:

1. POST to `http://127.0.0.1:<port>/api/shutdown` with the `X-PG-Token` header
   (token from `SESSION/server.json`; curl or Invoke-RestMethod).
2. Verify the server pid (from `server.json`) is gone; if still alive after ~2 s,
   kill it (`taskkill /PID <pid> /F` on Windows, `kill <pid>` elsewhere).
3. Delete `SESSION/server.json`.
4. Give the skill's **session summary** (each skill defines what that is).
   Mention that `SESSION/playground.html` still works standalone: opened as a
   file, all Claude controls are hidden and the page is a pure content artifact,
   ready to share.

## 5. Notes

- One server per project directory. Two skills in the same project share the
  server: the second skill just replaces `playground.html` (live reload swaps
  the page in the user's open tab).
- All edits to the page must keep the PG RUNTIME block (the embedded snippet)
  intact - it is what makes the page talk back.
- If the user also types in the CLI mid-session, treat their typed message as
  taking priority over pending browser messages, but do not lose the browser
  messages: the watcher cursor only advances when messages are delivered to you.
