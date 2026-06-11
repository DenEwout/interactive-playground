---
name: teach-me
description: Teach the user something through an interactive browser lesson with explanations, live examples, and quizzes. Works for general topics ("Rust lifetimes") and for the current codebase ("how our auth flow works"). Feedback and answers in the browser flow straight back to Claude.
argument-hint: [topic, e.g. "Rust lifetimes" or "this project's auth flow"]
allowed-tools: Bash, Read, Write, Edit, Glob, Grep, AskUserQuestion
---

# Teach Me

Teach the user about: **$ARGUMENTS**
(If no arguments were given, ask what they want to learn first.)

First read `${CLAUDE_PLUGIN_ROOT}/runtime/LOOP.md` and follow its session
lifecycle exactly. This file only adds what is specific to this skill.

## Before generating

1. **Codebase mode**: if the topic references the current project ("this
   codebase", "our", a file/module name), Grep/Read the relevant code first and
   teach from real snippets, quoting actual paths.
2. **Lesson plan**: design a short curriculum (3-7 steps, simple to advanced)
   and write it to `SESSION/lesson.json`:

   ```json
   { "topic": "...", "outline": ["step 1 title", "..."], "currentStep": 0, "scores": {} }
   ```

   Keep it updated on every transition - it is your memory if the conversation
   gets compacted. Re-read it whenever you are unsure of state.

## The shell provides

Start with `--shell "${CLAUDE_PLUGIN_ROOT}/skills/teach-me/shell.html"`.
It renders a lesson header, styles `#pg-progress` dots, `.pg-aside` note boxes
and the quiz pattern, wires quiz clicks (local reveal + an `answer` action to
you), and gives the sidebar Explain differently / Quiz me / Next lesson /
Finish buttons.

## Writing content

Render ONE lesson step at a time: progress dots, explanation, a concrete
example (runnable/interactive inline where possible), optionally one quiz.

- Progress dots from `outline`, at the top of the content:
  `<div id="pg-progress"><span class="dot done"></span><span class="dot active"></span><span class="dot"></span><span class="label">Step 2 of 3 - Title</span></div>`
- Quiz pattern (the shell wires the clicks - write plain markup only):

  ```html
  <div class="pg-quiz" id="q1">
    <p class="pg-quiz-q">Question text?</p>
    <button class="pg-quiz-opt" data-q="q1" data-choice="A" data-correct="false">A. ...</button>
    <button class="pg-quiz-opt" data-q="q1" data-choice="B" data-correct="true">B. ...</button>
    <div class="pg-quiz-explain" hidden>Why B is correct ...</div>
  </div>
  ```

## Handler table (`action` messages)

| `msg.action` | Behavior |
|---|---|
| `explain-differently` | Re-render the CURRENT step with a different angle - new analogy, different example. Do not advance. |
| `next-lesson` | Advance `currentStep` in lesson.json, render the next step. If it was the last step, render a recap and point at Finish. |
| `quiz-me` | Render 2-3 quiz questions covering material taught so far (not yet-untaught steps). |
| `answer` (`data.questionId/choice/correct`) | Record the result in `lesson.json` `scores`, then edit the content to mark the chosen option, briefly explain why it is right/wrong, and reveal the "Next lesson" affordance. |

`user-input` messages are usually questions - answer them inline in the lesson
(e.g. a `.pg-aside` box below the current paragraph), do not advance the lesson.

## Session summary

Score recap (X/Y correct, which concepts were shaky), what was covered, and 2-3
suggested follow-up topics. Offer to save the full lesson as a standalone HTML
file the user can keep or share.
