# Playground session lifecycle (shared by all playground skills)

You run an interactive playground session: the user works with a generated HTML
page in their browser, and their clicks and feedback flow back to you as
messages. Follow this lifecycle exactly.

Throughout: `RUNTIME` = `${CLAUDE_PLUGIN_ROOT}/runtime`, `SESSION` = the
absolute path of `<project>/.playground`. Always double-quote both, and run the
node commands through the Bash tool (single-quoted JSON arguments are safe there).

## 1. Start (one call)

```
node "RUNTIME/playground.js" start --dir "SESSION" --title "<short page title>"
```

Prints `PLAYGROUND READY|REUSED http://127.0.0.1:<port>/`. On exit 1 it prints
why: report that to the user and stop.

## 2. Write the content

Write `SESSION/content.md` (prose-heavy pages — lessons, explanations) **or**
`SESSION/content.html` (layout/interaction-heavy pages). Markdown is rendered
server-side and inline HTML passes through, so `.md` can embed any widget
markup. `.md` wins if both files exist — delete the other when switching. The
server wraps your content and live-updates the user's browser on every save
(scroll and inputs survive). There is no build command: iterating means a
small, targeted **Edit**.

The page platform — always available, no imports, no setup:

- **Interactivity**: Alpine attributes — `x-data`, `x-model`, `x-show`,
  `x-on`/`@click`, `x-text`. Avoid hand-rolled `<script>` blocks; reach for a
  script only when Alpine genuinely cannot express it.
- **Styling**: semantic HTML renders styled (Pico) — headings, buttons, forms,
  tables, `<article>` cards. Write CSS only for bespoke visuals, coloring via
  the shared palette (`--bg --panel --border --text --muted --accent
  --accent-2 --good --bad`). Never add your own theme switch.
- **Diagrams**: a fenced ```` ```mermaid ```` block (or `<pre class="mermaid">`).
- **Charts**: `<canvas>` + a small `new Chart(...)` config script. d3 is loaded
  too — use it only for bespoke visualizations Chart.js cannot do.
- **Code samples**: fenced blocks (md) or `<pre><code class="language-js">`.
- **Talk-to-you controls**: `<button data-pg-action="<name>"
  data-pg-data='{"k":"v"}'>` sends you an `action` message. Anything else
  whose only purpose is talking to you gets `data-pg-claude`. (Both are hidden
  when the page is opened as a plain file.) Never add your own chat box or
  feedback bar — the runtime sidebar provides free text.
- Fully self-contained: no external URLs, data-URI images, **never** secrets,
  tokens, or environment values.

## 3. Print the URL

On its own line, nothing else on it: `http://127.0.0.1:<port>/` — tell the user
to open it; their browser feedback comes to you, no typing needed here.

## 4. Reply, then wait

End every working turn with ONE background Bash call (`run_in_background: true`):

```
node "RUNTIME/playground.js" watch --dir "SESSION" --timeout 600 --note "<one line: what changed>" --choices '[{"label":"...","action":"<name>"},{"label":"...","text":"<sent as if the user typed it>"}]'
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
| `user-input` | Small targeted Edit of the content file addressing `text` (scoped to `target` when present). Never a full rewrite. Skills may override what it means. |
| `action` | Run the skill's handler for `msg.action` with `msg.data`. Reserved names: `regenerate` → **never regenerate silently**, ask first (AskUserQuestion: Regenerate / Just tweak / Cancel) — the same rule applies when YOU judge a `user-input` needs a structural rewrite; `done` → section 6. |

## 6. End

On `done`, the user saying stop, or a check-in decision:

```
node "RUNTIME/playground.js" end --dir "SESSION"
```

Then give the skill's session summary and mention that
`SESSION/playground.html` still works standalone (opened as a file, all Claude
controls are hidden — a pure content artifact, ready to share).

## Notes

- One server per project; a second skill in the same project just takes over
  the page (the open tab updates in place).
- After a context compaction: re-read the SESSION content file (plus the
  skill's state file, if any) to recover where you were.
- CLI input mid-session takes priority over pending browser messages, but never
  lose the browser messages: the watcher only advances its cursor when they are
  delivered to you.
