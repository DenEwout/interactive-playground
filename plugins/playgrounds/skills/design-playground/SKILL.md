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

## The shell provides

Start with `--shell "${CLAUDE_PLUGIN_ROOT}/skills/design-playground/shell.html"`.
A responsive `#pg-gallery` grid, the variant-card styling, variant-note wiring
(input + Send → a `user-input` with the variant as `target`), and sidebar
Compare variants / Finish buttons.

## Writing content

Generate **3 genuinely different variants** (layout, typography, color
direction - not three shades of the same idea). The content fragment:

```html
<!-- PG:HISTORY gen 1 → preferred B → gen 2 ... (your lineage memory, keep updating) -->
<header>
  <h1>What is being designed</h1>
  <div id="pg-lineage">gen 1 → preferred B → gen 2</div>
</header>
<div id="pg-gallery">
  <article class="pg-variant" id="variant-A">
    <div class="pg-variant-bar">
      <strong>Variant A &mdash; short label</strong>
      <span>
        <button data-pg-action="prefer" data-pg-data='{"variant":"A"}'>&#9733; I prefer this</button>
        <button data-pg-action="remix" data-pg-data='{"variant":"A"}'>&#8634; Remix</button>
      </span>
    </div>
    <div class="pg-variant-canvas">
      ...the design itself, styles scoped inline or via a unique prefix...
    </div>
    <div class="pg-variant-note" data-pg-claude data-variant="A">
      <input type="text" placeholder="Notes on this variant...">
      <button>Send</button>
    </div>
  </article>
  <!-- variants B and C likewise -->
</div>
<div id="pg-extra"></div>
```

Each card's design lives in a scoped `<style>` block / inline styles so
variants cannot bleed into each other. Update the lineage breadcrumb and the
`PG:HISTORY` comment every round - they are how you reconstruct the search
path after a context compaction.

## Handler table (`action` messages)

| `msg.action` | Behavior |
|---|---|
| `prefer` (`data.variant`) | The chosen variant is the new direction: produce the next generation - keep the winner as variant A (lightly polished) and generate two new riffs on it as B and C. |
| `remix` (`data.variant`) | Generate 3 mutations of just that variant (same core idea, different execution details), replacing all three cards. |
| `compare` | Render a short pros/cons comparison of the current variants into `#pg-extra`. |

`user-input` with a variant `target`: apply the note to that variant only.
Without a target: apply to all variants in the next round.

Generation transitions replace the whole gallery - that is this skill's normal
operation and does NOT require the regenerate confirmation. The confirmation
safeguard applies only to `regenerate` actions and to structural rewrites of
the page outside the gallery (e.g. changing what is being designed).

## Session summary

State which variant won and why (based on the user's choices). Extract the
winning variant as a standalone, dependency-free HTML/CSS snippet and offer to
write it into the project (ask where, suggest a sensible path).
