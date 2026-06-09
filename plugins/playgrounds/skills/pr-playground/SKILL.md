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
files get a "Load this file" button (`pg.action('open-file', {file: '...'})`).

## Generating the page

- Template: `${CLAUDE_PLUGIN_ROOT}/skills/pr-playground/template.html`.
- Sidebar: file tree with per-file +/- counts (replace `<!-- PG:FILETREE -->`).
- Main pane (replace `<!-- PG:CONTENT -->`): per file, render hunks using the
  diff markup pattern in the template (plain `<pre>` lines with `add`/`del`
  classes - no syntax highlighting libraries).
- Each hunk gets a comment toggle wired to the comment-box pattern; submitting
  calls `pg.feedback(text, JSON.stringify({file, hunk}))`.
- Add your own short review notes per file where you have findings - you are a
  reviewer too. Mark them clearly as "Claude".

## Behavior twist: comments are collected, not applied

Unlike other playgrounds, a `feedback` message here is a **review comment**:

1. Append it to the "Review so far" panel on the page (small Edit), attributed
   to the user, with its file/hunk target.
2. Do NOT change the reviewed code and do NOT rewrite the diff rendering.
3. If the comment asks a question, answer it inline in the panel entry.

## Handler table (`action` messages)

| `data.action` | Behavior |
|---|---|
| `open-file` | Render the hunks for `data.file` (was lazy-loaded). |
| `claude-opinion` | Add your own review of `data.file` (or the whole diff if absent) to the page. |

`done` with `data.verdict` (`approve` / `request-changes`): finish the session.

## Session summary

Format all collected comments as a ready-to-post review (file:line bullets,
verdict at top). If the source was a GitHub PR, offer to post it via
`gh pr review` (ask before posting - it is outward-facing). Otherwise offer to
save it as `review.md`.
