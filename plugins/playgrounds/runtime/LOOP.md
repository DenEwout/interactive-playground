# Playground session lifecycle (shared by all playground skills)

You run an interactive playground session: the user works with a generated HTML
page in their browser, and their clicks and feedback flow back to you as
messages. Follow this lifecycle exactly. Wire format: `PROTOCOL.md` (same dir).

Throughout: `RUNTIME` = `${CLAUDE_PLUGIN_ROOT}/runtime`, `SESSION` = the
absolute path of `<project>/.playground`. Always double-quote both in commands.

## 1. Session start

1. **Bootstrap** (one Bash call):

   ```
   node "RUNTIME/start.js" --dir "SESSION"
   ```

   It checks Node >= 14, gitignores `.playground/`, reuses a healthy server or
   spawns a fresh one, and prints
   `PLAYGROUND READY|REUSED http://127.0.0.1:<port>/` plus `TOKEN <token>` (the
   control token for step 3 — no need to read `server.json`). On exit 1 it
   prints why (with the server log tail): report that to the user and stop.

2. **Generate the page**: read the skill's `template.html` (NOT `snippet.html` —
   the assembler owns that), fill in the skill content, and Write the result to
   `SESSION/draft.html` keeping every `<!-- PG:* -->` marker intact, especially
   `<!-- PG:SNIPPET -->`. Then assemble:

   ```
   node "RUNTIME/build-page.js" --dir "SESSION"
   ```

   It splices the browser runtime into the draft, publishes
   `SESSION/playground.html` atomically, and deletes the draft. Content rules:

   - **Fully self-contained**: inline CSS/JS, data-URI images, no external
     URLs. Never embed secrets, tokens, or environment values.
   - For data-driven charts put `<!-- PG:VENDOR:D3 -->` where the d3 `<script>`
     belongs (at most once) — the assembler inlines the vendored build; never
     emit or link d3 yourself. Hand-rolled inline SVG/canvas costs nothing and
     is preferred for simple visuals.
   - Put `data-pg-claude` on every control you generate (outside `#pg-actions`)
     whose sole purpose is talking to Claude — file mode hides them. The
     runtime sidebar provides the free-text input and adopts the `#pg-actions`
     buttons; never add your own chat box or feedback bar.
   - **Communicate visually, optimize for engagement**: visible state changes
     on every click, progress that fills, results that animate in.
   - Code samples: `<pre data-pg-code="js|html|css">` with plain escaped text —
     the runtime highlights and numbers them. Never hand-roll span coloring.
   - Color through the shared variables (`--bg --panel --border --text --muted
     --accent --accent-2 --good --bad`); pair extra colors with an
     `html.pg-light { ... }` override; never add your own theme switch.

3. **Print the URL** on its own line, nothing else on it:

   ```
   http://127.0.0.1:<port>/
   ```

   Tell the user to open it; you will watch for their browser feedback — no
   typing needed here.

4. **Start the watcher** (section 2) and end your turn.

## 2. The watch loop

Start the watcher in the background (Bash `run_in_background: true`), then end
your turn — you are re-invoked when it exits:

```
node "RUNTIME/watch.js" --dir "SESSION" --timeout 600
```

| Watcher result | What you do |
|---|---|
| exit 0 + JSON message lines | Handle each message (section 3), restart the watcher, end your turn. |
| exit 2, `WATCH IDLE_TIMEOUT` | Ask (AskUserQuestion): "Keep watching the playground?" — *Keep watching* (restart watcher) / *Finish session* (section 4). |
| exit 3, `WATCH SERVER_DEAD` | Tell the user the server stopped; offer restart (section 1) or finish. |

**Runaway protection**: count your watch cycles. After **30** in one session,
check in (AskUserQuestion: continue / finish). Never restart the watcher in a
tight loop — exit 0 with no parseable messages twice in a row means something
is wrong: stop and tell the user.

## 3. Handling messages

Process in `id` order. Collapse consecutive `feedback` into one edit pass. A
`done` anywhere in the batch wins after the others are acknowledged in the
summary.

| `type` | What you do |
|---|---|
| `feedback` | Small, targeted **Edit** to `SESSION/playground.html` addressing `text` (scoped to `target` when present). The browser live-reloads on its own. Never a full rewrite. Skills may override (e.g. PR review records comments instead of editing). |
| `action` | Run the skill's handler for `data.action`. Bounded edits or state updates only. |
| `answer` | Update the skill's state file, edit the page to show the explanation and reveal the way forward. |
| `regenerate` | **Safeguard — never regenerate silently.** Ask first (AskUserQuestion): "Regenerate the whole playground?" — *Regenerate* / *Just tweak instead* / *Cancel*. Only on *Regenerate*: write a fresh `SESSION/draft.html` and rerun `build-page.js`. Same rule when YOU judge a `feedback` really needs a structural rewrite. |
| `done` | Finish the session (section 4). |

After handling a batch (except `done`), post your status + next-step choices —
the server flipped the sidebar to `working` on the user's message; you turn it
off. `port`/`token` come from the start.js output (or `SESSION/server.json`):

```
curl -s -X POST http://127.0.0.1:<port>/api/claude-status \
  -H "Content-Type: application/json" -H "X-PG-Token: <token>" \
  --data '{"state":"idle","note":"<one line: what changed>","choices":[
    {"label":"Make the header bolder","action":"amend-header"},
    {"label":"Try a light variant","text":"show me a light-theme variant"}]}'
```

(`Invoke-RestMethod -Headers @{'X-PG-Token'='<token>'}` works too.) Rules:

- **Always offer 2–4 choices** — concrete next steps that make sense right now.
  An `action` choice returns as an `action` message (you invented the name, you
  own it); a `text` choice returns as plain `feedback`. Field caps: PROTOCOL.md.
- During long work (>~15 s) post intermediate `{"state":"working","note":"..."}`
  updates so the strip says what you are doing.

Then restart the watcher and end your turn with a one-line note of what changed.

## 4. Session end

On `done`, the user saying stop, or a check-in choice:

1. POST `/api/shutdown` with the `X-PG-Token` header.
2. Verify the pid (from `server.json`) is gone; if still alive after ~2 s,
   kill it (`taskkill /PID <pid> /F` on Windows, `kill <pid>` elsewhere).
3. Delete `SESSION/server.json`.
4. Give the skill's **session summary** and mention `SESSION/playground.html`
   still works standalone (opened as a file, all Claude controls are hidden —
   a pure content artifact, ready to share).

## 5. Notes

- One server per project; a second skill in the same project just replaces
  `playground.html` (live reload swaps it into the user's open tab).
- Every edit must keep the embedded PG RUNTIME block intact — it is what makes
  the page talk back.
- CLI input mid-session takes priority over pending browser messages, but never
  lose the browser messages: the watcher cursor only advances when they are
  delivered to you.
