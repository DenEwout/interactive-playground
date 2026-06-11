# Playground session lifecycle (shared by all playground skills)

You run an interactive playground session: the user works with a generated HTML
page in their browser, and their clicks and feedback flow back to you as
messages. Follow this lifecycle exactly.

Throughout: `RUNTIME` = `${CLAUDE_PLUGIN_ROOT}/runtime`, `SESSION` = the
absolute path of `<project>/.playground`. Always double-quote both, and run the
node commands through the Bash tool (single-quoted JSON arguments are safe there).

## 1. Start (one call)

```
node "RUNTIME/start.js" --dir "SESSION" --shell "${CLAUDE_PLUGIN_ROOT}/skills/<skill>/shell.html" --title "<short page title>"
```

Prints `PLAYGROUND READY|REUSED http://127.0.0.1:<port>/`. On exit 1 it prints
why: report that to the user and stop.

## 2. Write the content

Write your page content to `SESSION/content.html` — an HTML **fragment**, no
`<html>/<head>/<body>`. The server wraps it in the skill's shell and hot-reloads
the user's browser on every save. There is no build command, ever: iterating
means a small, targeted **Edit** of `content.html`.

- Fully self-contained: inline CSS/JS, data-URI images, no external URLs.
  Never embed secrets, tokens, or environment values.
- Wire your own controls declaratively — no JS needed:
  `<button data-pg-action="<name>" data-pg-data='{"k":"v"}'>...</button>`
  sends you an `action` message on click. Anything else that exists only to
  talk to you gets `data-pg-claude`. (Both are hidden when the page is opened
  as a plain file.) Never add your own chat box or feedback bar — the runtime
  sidebar provides free text.
- Communicate visually, optimize for engagement: visible state changes on
  every click, progress that fills, results that animate in. Inline SVG/canvas
  is preferred for simple visuals; for data-driven charts just use d3 in a
  `<script>` — the server inlines the vendored build automatically.
- Code samples: `<pre data-pg-code="js|html|css">` with plain escaped text —
  the runtime highlights and numbers them. Never hand-roll span coloring.
- Color through the shared variables (`--bg --panel --border --text --muted
  --accent --accent-2 --good --bad`); pair extra colors with an
  `html.pg-light { ... }` override; never add your own theme switch.

## 3. Print the URL

On its own line, nothing else on it: `http://127.0.0.1:<port>/` — tell the user
to open it; their browser feedback comes to you, no typing needed here.

## 4. Reply, then wait

End every working turn with ONE background Bash call (`run_in_background: true`):

```
node "RUNTIME/watch.js" --dir "SESSION" --timeout 600 --note "<one line: what changed>" --choices '[{"label":"...","action":"<name>"},{"label":"...","text":"<sent as if the user typed it>"}]'
```

This posts your note plus **2–4 concrete next-step choices** to the sidebar,
then blocks. You are re-invoked when it exits — react to what it printed:

| It printed | You do |
|---|---|
| JSON message lines | Handle them (section 5), then reply-and-wait again. |
| `WATCH CHECKIN ...` (extra line after messages) | Also check in (AskUserQuestion: continue / finish). |
| `WATCH IDLE_TIMEOUT ...` | Ask: keep watching (restart it, without `--note`) or finish (section 6). |
| `WATCH SERVER_DEAD ...` | Tell the user; offer restart (section 1) or finish. |
| anything else | Report it to the user. |

## 5. Handle messages

Process in `id` order; collapse consecutive `user-input` into one edit pass; a
`done` anywhere in the batch wins after the others are acknowledged.

| `type` | You do |
|---|---|
| `user-input` | Small targeted Edit of `content.html` addressing `text` (scoped to `target` when present). Never a full rewrite. Skills may override what it means. |
| `action` | Run the skill's handler for `msg.action` with `msg.data`. Reserved names: `regenerate` → **never regenerate silently**, ask first (AskUserQuestion: Regenerate / Just tweak / Cancel) — the same rule applies when YOU judge a `user-input` needs a structural rewrite; `done` → section 6. |

During long work (>~15 s), post intermediate progress so the strip stays honest:
`node "RUNTIME/status.js" --dir "SESSION" --state working --note "..."`.

## 6. End

On `done`, the user saying stop, or a check-in decision:

```
node "RUNTIME/status.js" --dir "SESSION" --end
```

Then give the skill's session summary and mention that
`SESSION/playground.html` still works standalone (opened as a file, all Claude
controls are hidden — a pure content artifact, ready to share).

## Notes

- One server per project; a second skill in the same project just takes over
  the page (live reload swaps it into the user's open tab).
- After a context compaction: re-read `SESSION/content.html` (plus the skill's
  state file, if any) to recover where you were.
- CLI input mid-session takes priority over pending browser messages, but never
  lose the browser messages: the watcher only advances its cursor when they are
  delivered to you.
