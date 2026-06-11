# CLAUDE.md

Claude Code plugin **marketplace** shipping one plugin (`playgrounds`) with four
skills that generate interactive HTML playgrounds served by a tiny local server.
Claude writes only a content file (`SESSION/content.md` or `.html`); the server
wraps it with the shared shell + vendored platform libraries and live-updates
the browser (DOM morph - scroll/inputs survive). Browser feedback POSTs back;
a blocking watcher (which also posts Claude's reply + choices) wakes Claude per
message — replacing the classic /playground copy-to-prompt round trip.

## Layout

```
.claude-plugin/marketplace.json        marketplace manifest (plugin source: ./plugins/playgrounds)
plugins/playgrounds/
  .claude-plugin/plugin.json           plugin manifest (bump version here AND in marketplace.json)
  runtime/
    PROTOCOL.md                        NORMATIVE contract - routes, schemas, assembly, CLI, limits
    LOOP.md                            session lifecycle + page platform shortcuts (the ONLY doc runtime sessions read)
    server.js                          zero-dep HTTP server + assembly (300ms source ticker, marked for content.md, vendor block, PG_DIFF injection, atomic publish)
    playground.js                      the CLI: start (bootstrap/reuse) | watch ("reply, then wait": posts --note/--choices, blocks; exit 0/2/3; owns the 30-cycle check-in) | end (shutdown + cleanup)
    shell.html                         THE shared page chrome: #pg-content-root (morph boundary), skill pattern CSS (quiz/variants/review), glue (hljs/mermaid/diff2html + widget delegates)
    snippet.html                       browser runtime: Alpine sidebar, 500ms status poll, idiomorph content refresh, clipboard fallback, theme toggle
    vendor/                            pinned single-file libraries, inlined into every page at assembly:
                                       pico (classless styling), alpine (reactivity), idiomorph (morph),
                                       highlight.js, mermaid, chart.js, d3, diff2html, marked (Node-side only)
  skills/<name>/SKILL.md               four skills: interactive-playground, teach-me, pr-playground, design-playground
scripts/smoke-test.js                  protocol + assembly + watcher + CLI suite
```

## Change policy (the one rule that matters)

`runtime/PROTOCOL.md` is the source of truth. Change the spec **first**, then
the implementations (`server.js`, `playground.js`, `shell.html`,
`snippet.html`), then run:

```
node scripts/smoke-test.js
```

Must be ALL GREEN before committing.

## Hard constraints

- **Node >= 18, CommonJS, no package.json.** Dependencies exist ONLY as pinned
  single files in `runtime/vendor/` (version comment at top), inlined at
  assembly — never fetched at runtime, never linked by URL.
- **Modern evergreen-browser JS** in snippet/shell/content; pages stay fully
  self-contained (inline everything, data-URI images) and must work opened as
  a plain `file://` (Claude controls hidden, widget local behavior intact).
- **Loopback-only bind IS the security boundary**: no tokens; any local
  process can reach the API — a deliberate, accepted trade. Never serve
  path-derived files: only `GET /` and the fixed `/api/*` routes.
- **The Claude interaction lives in the snippet's left sidebar** and is
  deliberately NOT a chat (latest note + choices only — PROTOCOL.md §Claude
  status). Pages never render their own feedback bar or chat box.
- **Markers live in `runtime/shell.html` only** (`PG:TITLE`, `PG:CONTENT`,
  `PG:SNIPPET`, the `pg-content-root` tag). Content carries none — wiring is
  declarative (`data-pg-action`, `data-pg-data`, `data-pg-claude`) and the
  platform libraries are unconditional.
- Behavioral safeguards: confirm-before-regenerate and batching live in
  LOOP.md; the 30-cycle runaway check-in is mechanized in `playground.js watch`.

## Editing skills

Each SKILL.md is intentionally thin: frontmatter + "read LOOP.md" + the
skill-specific bits (content patterns, `action` handler table, session
summary). Shared behavior belongs in `runtime/LOOP.md`, never duplicated into
SKILL.mds.

## Testing changes locally

- Unit/protocol: `node scripts/smoke-test.js`.
- Manual loop:
  `node plugins/playgrounds/runtime/playground.js start --dir "<abs>\.playground" --title "Test"`,
  write a small `content.md` into the session dir (the server wraps and
  publishes it), send a message with
  `node -e "fetch('http://127.0.0.1:<port>/api/message',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({type:'user-input',text:'hi'})})"`,
  then `node plugins/playgrounds/runtime/playground.js watch --dir "<abs>\.playground" --timeout 10 --note "hi" --choices '[{"label":"A","action":"a"}]'`,
  and end with `node plugins/playgrounds/runtime/playground.js end --dir "<abs>\.playground"`.
- The marketplace is typically installed locally via
  `/plugin marketplace add <this repo path>`; plugin changes need
  `/reload-plugins` to take effect in a session.
- `.playground/` anywhere (including this repo during testing) is session
  state: gitignored, safe to delete.
