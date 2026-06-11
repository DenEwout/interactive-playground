---
name: pr-playground
description: Review a PR or diff interactively in the browser - file list, colored hunks, per-file comments. Comments flow straight back to Claude, which collects them into a review you can post. Use for PR reviews, diff walkthroughs, or reviewing uncommitted changes.
argument-hint: [PR number, branch, or empty for the working-tree diff]
allowed-tools: Bash, Read, Write, Edit, Glob, Grep, AskUserQuestion
---

# PR Playground

Render an interactive review for: **$ARGUMENTS**

First read `${CLAUDE_PLUGIN_ROOT}/runtime/LOOP.md` and follow its session
lifecycle exactly. This file only adds what is specific to this skill.

## Sourcing the diff — costs you ~zero output tokens

Write the raw diff straight to `SESSION/diff.patch` via Bash redirection (the
page renders it with diff2html; you never emit diff text yourself):

- A number (e.g. `123`) → `gh pr diff 123 > "SESSION/diff.patch"` (and
  `gh pr view 123` for title/description).
- A branch name → `git diff <default-branch>...<branch> > "SESSION/diff.patch"`.
- Nothing → `git diff HEAD > "SESSION/diff.patch"`; if empty,
  `git diff <default-branch>...HEAD > "SESSION/diff.patch"`.
- If there is still no diff, say so and stop.

## Review the diff yourself FIRST

This is a code review, not an empty scratch pad. Before rendering, actually
review the diff: Read the changed files (and Grep surrounding context when a
hunk alone is ambiguous - callers, types, tests) and look for correctness
bugs, missed edge cases, security issues, and meaningful simplifications.
Skip style nits. No findings in a file is fine - do not invent filler.

## Writing content (`content.html`)

The runtime renders `diff.patch` (file list + colored hunks) into `#pg-diff`
and gives every file a 💬 comment box; your findings travel as templates the
runtime attaches under the right file header:

```html
<h1>PR title / what is being reviewed</h1>
<template data-pg-note data-file="src/foo.ts" data-warn>`foo()` can return null here - line 12 dereferences it.</template>
<template data-pg-note data-file="src/bar.ts">Consider reusing util.parse() instead.</template>
<div id="pg-diff"></div>
<div id="pg-review">
  <h2>Review so far</h2>
  <div class="entry"><div class="where">src/foo.ts</div><span class="who">Claude:</span> same finding text</div>
</div>
<span data-pg-claude>
  <button data-pg-action="done" data-pg-data='{"verdict":"approve"}'>&#10003; Approve</button>
  <button data-pg-action="done" data-pg-data='{"verdict":"request-changes"}'>Request changes</button>
</span>
```

`data-warn` marks probable bugs (red) vs suggestions. Seed `#pg-review` with
the same findings so the review starts populated.

## Behavior twist: comments are collected, not applied

A `user-input` message here (its `target` carries `{file}` for file comments)
is a **review comment**:

1. Append it to the "Review so far" panel (small Edit), attributed to the
   user, with its file target.
2. Do NOT change the reviewed code and do NOT touch `diff.patch`.
3. If the comment asks a question, answer it inline in the panel entry.

## Handler table (`action` messages)

| `msg.action` | Behavior |
|---|---|
| `claude-opinion` | Re-examine `data.file` (or the whole diff if absent) more deeply and add/refresh your notes. |
| `done` (`data.verdict`: `approve` / `request-changes`) | Finish the session with that verdict. |

## Session summary

Format the full review - your findings plus the user's collected comments - as
a ready-to-post review (file bullets, verdict at top, clean files noted).
If the source was a GitHub PR, offer to post it via `gh pr review`, or through
a connected MCP tool if one can post reviews (check the available tools; use
ToolSearch if tools are deferred). Ask before posting either way - it is
outward-facing. Otherwise offer to save it as `review.md`.
