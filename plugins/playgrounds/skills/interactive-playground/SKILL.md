---
name: interactive-playground
description: Build a live, self-updating interactive HTML playground for any idea. The page is served locally; feedback given in the browser flows straight back to Claude - no copy-paste. Use when the user wants to explore, prototype, or iterate on something visual or interactive.
argument-hint: [what to build, e.g. "a color-palette explorer for my brand"]
allowed-tools: Bash, Read, Write, Edit, Glob, Grep, AskUserQuestion
---

# Interactive Playground

Build an interactive HTML playground for: **$ARGUMENTS**
(If no arguments were given, ask the user what they want to play with first.)

First read `${CLAUDE_PLUGIN_ROOT}/runtime/LOOP.md` and follow its session
lifecycle exactly. This file only adds what is specific to this skill.

## The shell provides

Start with `--shell "${CLAUDE_PLUGIN_ROOT}/skills/interactive-playground/shell.html"`.
Your content renders inside a centered 960px `<main id="pg-content">` with the
shared palette, sensible typography and styled `<pre>` blocks. The sidebar gets
Tweak style / Regenerate / Finish buttons for free.

## Writing content

- Make it genuinely interactive where it helps (sliders, toggles, editable
  fields, live previews) - plain inline JS.
- Wire any custom controls with `data-pg-action="<name>"` and handle the name
  in your table below as you go.

## Handler table (`action` messages)

| `msg.action` | Behavior |
|---|---|
| `tweak-style` | Restyle the content (colors, spacing, typography) without changing functionality. |
| anything you wired yourself | Do what the control promised, as a bounded edit. |

`user-input` messages: targeted edits to the content only.

## Session summary

When the session ends, summarize: what was built, the iterations made, and the
final state. Offer to copy the playground somewhere permanent (e.g.
`docs/playground-<topic>.html`) since `.playground/` is gitignored.
