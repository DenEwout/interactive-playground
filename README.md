# Interactive Playground

> [!WARNING]
> ## ⚠️ Heavy disclaimer: this was vibe coded
> This entire repository — architecture, server, watcher, skills, templates,
> tests, and this very README — was **vibe coded in one session with Claude
> (Fable 5)**. A human described the idea and approved the plan; Claude wrote
> every line. It has been smoke-tested, but it has **not** been battle-tested,
> security-audited, or reviewed line by line by a human. It runs a local web
> server and lets an AI react to browser input in auto mode — read the code
> before you trust it, and use at your own risk.

**The `/playground` that talks back.** A Claude Code plugin marketplace for live,
self-updating HTML playgrounds: Claude generates a page, a tiny local server
hosts it at a clickable URL, and everything you do *in the browser* — clicking
buttons, answering quizzes, commenting on diffs — flows straight back to Claude,
which updates the page in place. No copy-paste round trips to the CLI.

## How it works

```
 /interactive-playground "a color-palette explorer"
        │
        ▼
 1. Claude starts a tiny local server (zero deps, Node >= 14)
 2. Claude generates a self-contained playground.html
 3. You open  http://127.0.0.1:<port>/  from the terminal
        │
        ▼                                ▲
 4. You click a button or type feedback  │  5. Claude edits the page;
    → POST /api/message → logged →       │     your browser live-reloads
    a background watcher wakes Claude ───┘     (~1 second)
```

Two live mechanisms, opposite directions:

- **Live reload (browser ← Claude):** the page polls the server; when Claude
  edits the HTML, your browser refreshes itself (scroll position and half-typed
  input survive the reload).
- **The watcher (Claude ← browser):** your interactions are appended to a
  message log. A tiny blocking watcher runs as a Claude Code background task and
  exits the moment a message lands — which wakes Claude to handle it. Your click
  *is* the next prompt.

## Install

```
/plugin marketplace add DenEwout/interactive-playground
/plugin install playgrounds@interactive-playground
```

Or from a local clone:

```
/plugin marketplace add C:\path\to\interactive-playground
```

**Requirements:** Node.js >= 14 on PATH. Works best in **accept-edits / auto
mode** — in normal mode you will be asked to approve each page edit, which
defeats the "never leave the browser" flow (but still works).

## 🪞 Make the repo explain itself

The most fun way to evaluate this plugin is to point it at its own source:

```
git clone https://github.com/DenEwout/interactive-playground
cd interactive-playground
claude
> /plugin marketplace add .
> /plugin install playgrounds@interactive-playground
> /teach-me how this codebase works, step by step
```

Claude reads the actual source, boots the tiny server you're about to learn
about, and serves you an interactive lesson **through the very feedback loop
the lesson describes**. The step about the watcher is delivered *by* the
watcher. When a quiz asks "what happens when you click an answer?", clicking
the answer is the answer — your click travels `POST /api/message` →
`messages.jsonl` → watcher → Claude, and the page updates with your score.
The lesson is its own demo. Inception, but with more Node.

(Quiz scores persist in `.playground/lesson.json`, so you can quit halfway
and pick the tour back up tomorrow.)

## The four skills

### `/interactive-playground [what to build]`

The generic one. Claude builds an interactive page for whatever you ask — a
data explorer, an algorithm visualizer, a config tinkerer — with a persistent
feedback bar at the bottom: type what to change and watch it happen.

```
/interactive-playground a regex tester for our log format
```

### `/teach-me [topic]`

Interactive lessons with progress tracking, quizzes, and three magic buttons:
**Explain differently** (same step, new angle), **Quiz me**, and **Next lesson**.
Lesson state lives in `.playground/lesson.json`, so long sessions survive
context compaction. If the topic references your project ("how does our auth
flow work?"), Claude reads the real code first and teaches from actual snippets.

```
/teach-me Rust lifetimes
/teach-me how the playground watcher in this repo works
```

### `/pr-playground [PR number | branch | empty for working tree]`

A diff review UI: file tree, colored hunks, a 💬 comment box on every hunk, and
Approve / Request changes buttons. Your comments are **collected, not applied** —
they accumulate in a "Review so far" panel, and at the end Claude formats them
into a ready-to-post review (and offers to `gh pr review` it, asking first).

```
/pr-playground 123
/pr-playground            # reviews your uncommitted changes
```

### `/design-playground [what to design]`

Three genuinely different design variants side by side. Click **★ I prefer
this** to spawn the next generation riffing on the winner, **⟲ Remix** for three
mutations of one card, or leave per-variant notes. A breadcrumb tracks the
lineage (`gen 1 → preferred B → gen 2 → …`). At the end, the winner is extracted
as a standalone snippet you can drop into your project.

```
/design-playground a landing hero for my CLI tool
```

## Standalone / fallback mode

Every generated page is **fully self-contained** (inline CSS/JS, no external
resources) and degrades gracefully:

- Open `playground.html` directly as a file (or after the server stopped) and
  the very same buttons switch to **copy-to-prompt mode**: they format the
  message and copy it to your clipboard for pasting into Claude Code — exactly
  like the classic `/playground`.
- If the server dies mid-session, the page shows a banner and degrades
  automatically. Nothing breaks; you can also send the file to a colleague.

## Session files

Each session lives in `<project>/.playground/` (Claude adds it to your
`.gitignore` automatically):

| File | Purpose |
|---|---|
| `playground.html` | The page. Yours to keep — it works standalone. |
| `messages.jsonl` | Append-only log of everything you did in the browser. |
| `cursor` | Last message already delivered to Claude. |
| `server.json` | Port/pid of the running server (deleted on shutdown). |
| `lesson.json` | `/teach-me` only: lesson plan and quiz scores. |

## Safeguards & limits

- **No silent regeneration.** Small tweaks are applied directly, but a full
  page rebuild — whether you press *Regenerate* or Claude judges your feedback
  needs one — always asks for confirmation first.
- **Loopback only.** The server binds `127.0.0.1` explicitly; nothing is
  reachable from the network, and no firewall prompts.
- **No file serving.** Only the playground page and five fixed API routes
  exist; no filesystem path is ever derived from a URL.
- **Bounded everything.** 64 KiB per message, 5000 messages per session,
  duplicate-click dedup, 10-minute idle timeout, and a check-in with you every
  30 feedback cycles.
- **No secrets in pages.** Pages travel over plain loopback HTTP and may be
  shared as files; Claude is instructed never to embed tokens or env values.

## Protocol reference

The wire format is specified in
[`plugins/playgrounds/runtime/PROTOCOL.md`](plugins/playgrounds/runtime/PROTOCOL.md) —
five routes, five message types. The short version:

```
POST /api/message   {"type": "feedback|action|answer|regenerate|done",
                     "text": "...", "target": "...", "data": {}, "nonce": "..."}
GET  /api/status    {"htmlVersion": <mtime>, "lastMessageId": n}   ← live reload
GET  /api/health    server identity, used for session reuse
POST /api/shutdown  clean cross-platform stop
GET  /              the playground page
```

Anything that can speak this protocol can drive a session — your own templates
included. Build a page that calls `pg.send(type, payload)` (see
[`snippet.html`](plugins/playgrounds/runtime/snippet.html)) and the loop works.

## Writing your own playground skill

1. Copy one of the `skills/*/` directories as a starting point.
2. Keep the two contracts: read `runtime/LOOP.md` for the lifecycle, and keep
   the `<!-- PG:SNIPPET -->` marker in your template (that's what makes the
   page talk back).
3. Define your own `action` handler table in the SKILL.md — buttons in the page
   call `pg.action('your-action', {...})`.

Ideas that fit this shape well: interactive changelog walkthroughs, incident
retro timelines, architecture decision records with inline votes, onboarding
tours of a codebase, data-file explorers.

## Troubleshooting

| Symptom | Fix |
|---|---|
| "No playground server detected" banner | The server isn't running. Ask Claude to restart the session; it reuses the page. |
| Page stopped live-reloading | Check `http://127.0.0.1:<port>/api/status` responds; if not, restart the session. |
| Claude stopped reacting to clicks | The watcher idle-times out after 10 minutes and asks to continue — answer the prompt in the CLI, or just say "keep watching". |
| Stale `server.json` after a crash | Invoke the skill again: it health-checks the recorded server and starts fresh if it's dead. |
| Want a belt-and-braces health check | `/loop 10m check the playground session is still healthy` as a user-side safety net. |
| Port blocked by corporate AV | The server binds loopback only; allow `node.exe` local listening, or check `server.json` for the chosen port. |

## Development

```
node scripts/smoke-test.js        # full protocol + watcher test suite (99 checks)
node scripts/send-message.js --type feedback --text "make it blue"   # simulate a browser click
```

Repo layout: the marketplace manifest lives in `.claude-plugin/marketplace.json`;
the single `playgrounds` plugin in `plugins/playgrounds/` with the shared
runtime in `runtime/` and one directory per skill in `skills/`.

**Change policy:** `runtime/PROTOCOL.md` is normative. Change the spec first,
then the implementations, then run the smoke test.

## License

MIT — see [LICENSE](LICENSE).
