---
name: pr-playground
description: Review a PR or diff interactively in the browser - file tree, colored hunks, per-hunk comment boxes. Comments flow straight back to Claude, which collects them into a review you can post. Use for PR reviews, diff walkthroughs, or reviewing uncommitted changes.
argument-hint: [PR number, branch, or empty for the working-tree diff]
allowed-tools: Bash, Read, Write, Edit, Glob, Grep, AskUserQuestion
---

# PR Playground

Render an interactive review for: **$ARGUMENTS**

First read `${CLAUDE_PLUGIN_ROOT}/runtime/LOOP.md` and follow its session
lifecycle exactly. This file only adds what is specific to this skill.

## Sourcing the diff

- A number (e.g. `123` or `#123`) → `gh pr diff 123` (and `gh pr view 123` for
  title/description).
- A branch name → `git diff <default-branch>...<branch>`.
- Nothing → `git diff HEAD` (working tree); if empty, `git diff <default-branch>...HEAD`.
- If there is still no diff, say so and stop.

**Size cap**: render at most ~40 files / ~3000 changed lines up front. Beyond
that, render the full file tree but only the first files' hunks; remaining
files get a "Load this file" button
(`<button data-pg-action="open-file" data-pg-data='{"file":"..."}'>`).

## Review the diff yourself FIRST

This is a code review, not an empty scratch pad. Before rendering, actually
review the diff: Read the changed files (and Grep surrounding context when a
hunk alone is ambiguous - callers, types, tests) and look for correctness
bugs, missed edge cases, security issues, and meaningful simplifications.
Skip style nits. Then render your findings with the page:

- Each finding sits directly under the hunk it concerns as a
  `.pg-claude-note` (add class `warn` for probable bugs vs. suggestions):
  `<div class="pg-claude-note warn"><span class="who">Claude:</span> `foo()` can return null here - line 12 dereferences it.</div>`
- Seed the "Review so far" panel with the same findings, so the review starts
  populated.
- No findings in a file is fine - do not invent filler; a clean file is a
  finding in itself for the summary.

## The shell provides

Start with `--shell "${CLAUDE_PLUGIN_ROOT}/skills/pr-playground/shell.html"`.
A two-column flex layout (sticky `nav#pg-files` + `#pg-main`), diff colors with
light-mode overrides, the file/hunk/comment-box styling, comment-toggle and
comment-send wiring, and sidebar Approve / Request changes buttons (which send
`done` with a verdict).

## Writing content

The content fragment carries both columns:

```html
<nav id="pg-files">
  <h2>Files</h2>
  <a href="#file-src-foo-ts">src/foo.ts <span class="counts"><span class="plus">+8</span> <span class="minus">-2</span></span></a>
</nav>
<div id="pg-main">
  <div id="pg-header"><h1>PR title</h1></div>
  <section class="pg-file" id="file-src-foo-ts">
    <h3 class="pg-file-name">src/foo.ts</h3>
    <div class="pg-hunk" id="hunk-src-foo-ts-1">
      <div class="pg-hunk-header">@@ -10,6 +10,8 @@
        <button class="pg-comment-toggle" data-pg-claude>&#128172; Comment</button>
      </div>
      <pre class="pg-diff"><span class="ctx"> unchanged</span>
<span class="del">-removed</span>
<span class="add">+added</span></pre>
      <div class="pg-claude-note warn"><span class="who">Claude:</span> your finding about this hunk (omit when none)</div>
      <div class="pg-comment-box" data-pg-claude hidden data-file="src/foo.ts" data-hunk="@@ -10,6 +10,8 @@">
        <textarea rows="2" placeholder="Comment on this hunk..."></textarea>
        <button>Send</button>
      </div>
    </div>
  </section>
  <div id="pg-review">
    <h2>Review so far</h2>
    <!-- seeded with your findings; user comments are appended here too -->
    <div class="entry"><div class="where">src/foo.ts @@ -10,6 +10,8 @@</div><span class="who">Claude:</span> finding text</div>
  </div>
</div>
```

Plain `<pre>` diff lines with `add`/`del`/`ctx` classes - no syntax
highlighting.

## Behavior twist: comments are collected, not applied

A `user-input` message here (its `target` carries `{file, hunk}` for hunk
comments) is a **review comment**:

1. Append it to the "Review so far" panel (small Edit), attributed to the
   user, with its file/hunk target.
2. Do NOT change the reviewed code and do NOT rewrite the diff rendering.
3. If the comment asks a question, answer it inline in the panel entry.

## Handler table (`action` messages)

| `msg.action` | Behavior |
|---|---|
| `open-file` | Render the hunks for `data.file` (was lazy-loaded), reviewed like the rest - with your findings attached. |
| `claude-opinion` | Re-examine `data.file` (or the whole diff if absent) more deeply and add/refresh your notes. |
| `done` (`data.verdict`: `approve` / `request-changes`) | Finish the session with that verdict. |

## Session summary

Format the full review - your findings plus the user's collected comments - as
a ready-to-post review (file:line bullets, verdict at top, clean files noted).
If the source was a GitHub PR, offer to post it via `gh pr review`, or through
a connected MCP tool if one can post reviews (check the available tools - e.g.
a GitHub/GitLab/Bitbucket server; use ToolSearch if tools are deferred). Ask
before posting either way - it is outward-facing. Otherwise offer to save it
as `review.md`.
