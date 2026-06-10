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

## Generating the page

- Template: `${CLAUDE_PLUGIN_ROOT}/skills/interactive-playground/template.html`.
- Put your generated content inside `<main id="pg-content">`, replacing the
  `<!-- PG:CONTENT -->` marker. Set the `<!-- PG:TITLE -->` marker to a short title.
- The template already provides the `#pg-actions` buttons (Tweak style,
  Regenerate, Finish - the runtime sidebar adopts them) and the
  `<!-- PG:SNIPPET -->` marker. Keep all markers intact in your draft -
  `build-page.js` does the splicing (LOOP.md section 1).
- Make the content genuinely interactive where it helps (sliders, toggles,
  editable fields, live previews) - plain inline JS. Enrich visually per
  LOOP.md: inline SVG/canvas drawings, the `<!-- PG:VENDOR:D3 -->` marker
  when data-driven charts earn it.
- Wire any custom buttons you add through `pg.action('<name>', {...})` and
  document them in your handler table below as you go.

## Handler table (`action` messages)

| `data.action` | Behavior |
|---|---|
| `tweak-style` | Restyle the content area (colors, spacing, typography) without changing functionality. |
| anything you wired yourself | Do what the button label promised, as a bounded edit. |

`feedback` messages: targeted edits to `#pg-content` only - never touch
`#pg-actions` or the runtime block.

## Session summary

When the session ends, summarize: what was built, the iterations made, and the
final state. Offer to copy the playground somewhere permanent (e.g.
`docs/playground-<topic>.html`) since `.playground/` is gitignored.
