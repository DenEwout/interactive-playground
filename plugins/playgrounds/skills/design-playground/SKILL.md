---
name: design-playground
description: Iterate on UI designs in the browser - Claude renders 3 variants side by side; picking a favorite or remixing one spawns the next generation. Use for landing pages, components, color/typography exploration, or any visual design decision.
argument-hint: [what to design, e.g. "a landing hero for my CLI tool"]
allowed-tools: Bash, Read, Write, Edit, Glob, Grep, AskUserQuestion
---

# Design Playground

Iterate on a design for: **$ARGUMENTS**
(If no arguments were given, ask what should be designed first.)

First read `${CLAUDE_PLUGIN_ROOT}/runtime/LOOP.md` and follow its session
lifecycle exactly. This file only adds what is specific to this skill.

## Generating the page

- Template: `${CLAUDE_PLUGIN_ROOT}/skills/design-playground/template.html`.
- Generate **3 genuinely different variants** (layout, typography, color
  direction - not three shades of the same idea), each inside one variant card
  using the card pattern in the template. Each card's design lives in a scoped
  `<style>` block / inline styles so variants cannot bleed into each other.
- Update the generation breadcrumb (`<!-- PG:LINEAGE -->`) each round, e.g.
  `gen 1 → preferred B → gen 2 → remixed A → gen 3`.
- Keep lineage notes in an HTML comment at the top of the file
  (`<!-- PG:HISTORY ... -->`) so you can reconstruct the search path after a
  context compaction.

## Handler table (`action` messages)

| `data.action` | Behavior |
|---|---|
| `prefer` (`data.variant`) | The chosen variant is the new direction: produce the next generation - keep the winner as variant A (lightly polished) and generate two new riffs on it as B and C. |
| `remix` (`data.variant`) | Generate 3 mutations of just that variant (same core idea, different execution details), replacing all three cards. |
| `compare` | Render a short pros/cons comparison of the current variants below the gallery. |

`feedback` with a variant `target`: apply the note to that variant only.
`feedback` without a target: apply to all variants in the next round.

Generation transitions replace the whole gallery - that is this skill's normal
operation and does NOT require the regenerate confirmation. The confirmation
safeguard applies only to `regenerate` messages and to structural rewrites of
the page outside the gallery (e.g. changing what is being designed).

## Session summary

State which variant won and why (based on the user's choices). Extract the
winning variant as a standalone, dependency-free HTML/CSS snippet and offer to
write it into the project (ask where, suggest a sensible path).
