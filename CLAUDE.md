# CLAUDE.md

Claude Code plugin **marketplace** shipping one plugin (`playgrounds`) with four
skills that generate interactive HTML playgrounds served by a tiny local server.
Claude writes only a content fragment (`SESSION/content.html`); the server wraps
it in the skill's shell and hot-reloads the browser. Browser feedback POSTs back
to the server; a blocking watcher (which also posts Claude's reply + choices)
wakes Claude per message — replacing the classic /playground copy-to-prompt
round trip.

## Layout

```
.claude-plugin/marketplace.json        marketplace manifest (plugin source: ./plugins/playgrounds)
plugins/playgrounds/
  .claude-plugin/plugin.json           plugin manifest (bump version here AND in marketplace.json)
  runtime/
    PROTOCOL.md                        NORMATIVE wire spec - routes, message schema, assembly, limits, long-poll
    LOOP.md                            session lifecycle every skill follows at runtime (the ONLY doc runtime sessions read)
    server.js                          zero-dep HTTP server (loopback only, OS-assigned port, status long-poll, server-side assembly)
    assemble.js                        wraps SESSION/content.html in SESSION/shell.html + snippet (+ auto-detected d3); required by server.js, runnable standalone
    watch.js                           "reply, then wait": optional --note/--choices status post, then blocks; exit 0 = new message(s), 2 = idle timeout, 3 = server dead; owns the 30-cycle check-in counter
    status.js                          --state working progress posts and --end session shutdown (reads the token from server.json - Claude never handles it)
    start.js                           one-call bootstrap: node check, gitignore, shell copy (--shell/--title), cycle reset, reuse-or-spawn server (detached), readiness wait
    snippet.html                       browser helper spliced into every assembled page (builds the Claude sidebar, data-pg-action delegate)
    vendor/                            UMD builds (d3) assemble.js inlines when content <script>s use d3 - never served, never linked
  skills/<name>/{SKILL.md, shell.html}      four skills: interactive-playground, teach-me,
                                            pr-playground, design-playground
scripts/smoke-test.js                  full protocol + long-poll + watcher + assembly + start + status + snippet suite
scripts/send-message.js                simulate a browser message against a running server (any OS)
```

## Change policy (the one rule that matters)

`runtime/PROTOCOL.md` is the source of truth. Change the spec **first**, then
the implementations (`server.js`, `assemble.js`, `watch.js`, `status.js`,
`start.js`, `snippet.html`, shells), then run:

```
node scripts/smoke-test.js
```

Must be ALL GREEN before committing. There is no package.json and there are no
dependencies — keep it that way.

## Hard constraints

- **Node >= 14 compatibility** for everything under `runtime/` and `scripts/`:
  CommonJS only (`require`), no ESM, no top-level await, no `fetch`, no
  `node:`-prefixed imports, only built-in modules (`http`, `fs`, `path`, ...).
- **Browser JS is ES5-style** (`var`, `function`, XHR) in `snippet.html` AND in
  the shells' inline scripts — pages must run anywhere, including opened as a
  plain `file://`.
- **Assembled pages must stay self-contained**: inline CSS/JS, data-URI images,
  no external URLs; vendored libs are inlined verbatim when used. File-mode and
  dead-server fallback behavior is specified in PROTOCOL.md §Browser helper.
- **The Claude interaction lives in the snippet's left sidebar** and is
  deliberately NOT a chat (latest note + choices only - see PROTOCOL.md
  §Claude status channel). Shells provide skill buttons in
  `<div id="pg-actions" hidden>` and never render their own feedback bar or
  chat box.
- **Server serves nothing path-derived**: only `GET /` (the page) and the five
  fixed `/api/*` routes. Do not add static file serving; that is a deliberate
  security boundary (loopback-only bind is the other one).
- **Markers live in shells only** (`PG:TITLE`, `PG:CONTENT`, `PG:SNIPPET`,
  exactly one each of the latter two) and are filled by start.js/assemble.js.
  `content.html` carries no markers at all — Claude-facing wiring is purely
  declarative (`data-pg-action`, `data-pg-data`, `data-pg-claude`,
  `data-pg-code`) and d3 is auto-detected from content `<script>` blocks.

## Editing skills

Each SKILL.md is intentionally thin: frontmatter + "read LOOP.md" + the
skill-specific bits ("the shell provides", content markup patterns, the
`action` handler table, session summary). Shared behavior belongs in
`runtime/LOOP.md`, never duplicated into SKILL.mds. Behavioral safeguards
(confirm-before-regenerate, batching) live in LOOP.md + PROTOCOL.md — keep
them in sync if you touch either; the runaway check-in is mechanized in
watch.js.

## Testing changes locally

- Unit/protocol: `node scripts/smoke-test.js`.
- Manual loop: start
  `node plugins/playgrounds/runtime/start.js --dir "<abs>\.playground" --shell "<abs>\plugins\playgrounds\skills\interactive-playground\shell.html" --title "Test"`,
  write a small `content.html` into the session dir (the server wraps and
  publishes it), then `node scripts/send-message.js --type user-input --text "..."`,
  then `node plugins/playgrounds/runtime/watch.js --dir "<abs>\.playground" --timeout 10 --note "hi" --choices '[{"label":"A","action":"a"}]'`,
  and end with `node plugins/playgrounds/runtime/status.js --dir "<abs>\.playground" --end`.
- The marketplace is typically installed locally via
  `/plugin marketplace add <this repo path>`; plugin changes need
  `/reload-plugins` (skill/shell edits) to take effect in a session.
- `.playground/` anywhere (including this repo during testing) is session
  state: gitignored, safe to delete.
