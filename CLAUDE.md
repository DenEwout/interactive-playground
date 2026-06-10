# CLAUDE.md

Claude Code plugin **marketplace** shipping one plugin (`playgrounds`) with four
skills that generate interactive HTML playgrounds served by a tiny local server.
Browser feedback POSTs back to the server; a blocking watcher wakes Claude per
message — replacing the classic /playground copy-to-prompt round trip.

## Layout

```
.claude-plugin/marketplace.json        marketplace manifest (plugin source: ./plugins/playgrounds)
plugins/playgrounds/
  .claude-plugin/plugin.json           plugin manifest (bump version here AND in marketplace.json)
  runtime/
    PROTOCOL.md                        NORMATIVE wire spec - routes, message schema, limits, long-poll
    LOOP.md                            session lifecycle every skill follows at runtime
    server.js                          zero-dep HTTP server (loopback only, OS-assigned port, status long-poll)
    watch.js                           blocking watcher (fs.watch fast path + 500ms poll): exit 0 = new message(s), 2 = idle timeout, 3 = server dead
    start.js                           one-call bootstrap: node check, gitignore, reuse-or-spawn server (detached), readiness wait
    build-page.js                      assembles SESSION/draft.html + snippet (+ optional d3) into playground.html - Claude never emits those bytes
    snippet.html                       browser helper spliced into every generated page by build-page.js (builds the Claude sidebar)
    vendor/                            UMD builds (d3) build-page.js inlines at the PG:VENDOR:D3 marker - never served, never linked
  skills/<name>/{SKILL.md, template.html}   four skills: interactive-playground, teach-me,
                                            pr-playground, design-playground
scripts/smoke-test.js                  full protocol + long-poll + watcher + build-page + start + snippet suite (99 checks)
scripts/send-message.js                simulate a browser message against a running server (any OS)
```

## Change policy (the one rule that matters)

`runtime/PROTOCOL.md` is the source of truth. Change the spec **first**, then
the implementations (`server.js`, `watch.js`, `snippet.html`, `build-page.js`,
`start.js`, templates), then run:

```
node scripts/smoke-test.js
```

Must be ALL GREEN before committing. There is no package.json and there are no
dependencies — keep it that way.

## Hard constraints

- **Node >= 14 compatibility** for everything under `runtime/` and `scripts/`:
  CommonJS only (`require`), no ESM, no top-level await, no `fetch`, no
  `node:`-prefixed imports, only built-in modules (`http`, `fs`, `path`, ...).
- **snippet.html browser JS is ES5-style** (`var`, `function`, XHR) — it must
  run anywhere, including when the page is opened as a plain `file://`.
- **Generated pages must stay self-contained**: inline CSS/JS, data-URI images,
  no external URLs; vendored libs are inlined verbatim when used. File-mode and
  dead-server fallback behavior is specified in PROTOCOL.md §Browser helper.
- **The Claude interaction lives in the snippet's left sidebar** and is
  deliberately NOT a chat (latest note + choices only - see PROTOCOL.md
  §Claude status channel). Templates provide skill buttons in
  `<div id="pg-actions" hidden>` and never render their own feedback bar or
  chat box.
- **Server serves nothing path-derived**: only `GET /` (the page) and the five
  fixed `/api/*` routes. Do not add static file serving; that is a deliberate
  security boundary (loopback-only bind is the other one).
- Templates must keep their `<!-- PG:* -->` markers (`PG:SNIPPET`, `PG:CONTENT`,
  `PG:TITLE`, plus skill-specific ones). Skills replace markers at generation
  time; `PG:SNIPPET` is what makes a page talk back.

## Editing skills

Each SKILL.md is intentionally thin: frontmatter + "read LOOP.md" + the
skill-specific bits (template usage, `action` handler table, session summary).
Shared behavior belongs in `runtime/LOOP.md`, never duplicated into SKILL.mds.
Behavioral safeguards (confirm-before-regenerate, batching, runaway limits)
live in LOOP.md + PROTOCOL.md — keep them in sync if you touch either.

## Testing changes locally

- Unit/protocol: `node scripts/smoke-test.js`.
- Manual loop: start `node plugins/playgrounds/runtime/start.js --dir "<abs>\.playground"`
  (or `server.js` directly for a foreground server),
  then `node scripts/send-message.js --type feedback --text "..."`, then run
  `node plugins/playgrounds/runtime/watch.js --dir "<abs>\.playground" --timeout 10`.
- The marketplace is typically installed locally via
  `/plugin marketplace add <this repo path>`; plugin changes need
  `/reload-plugins` (skill/template edits) to take effect in a session.
- `.playground/` anywhere (including this repo during testing) is session
  state: gitignored, safe to delete.
