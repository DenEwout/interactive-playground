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

## Before generating the page

1. **Codebase mode**: if the topic references the current project ("this
   codebase", "our", a file/module name), Grep/Read the relevant code first and
   teach from real snippets, quoting actual paths.
2. **Lesson plan**: design a short curriculum (3-7 steps, simple to advanced)
   and write it to `SESSION/lesson.json`:

   ```json
   {
     "topic": "...",
     "outline": ["step 1 title", "step 2 title", "..."],
     "currentStep": 0,
     "scores": {}
   }
   ```

   Keep this file updated on every transition - it is your memory if the
   conversation gets compacted. Re-read it whenever you are unsure of state.

## Generating the page

- Template: `${CLAUDE_PLUGIN_ROOT}/skills/teach-me/template.html`.
- Render the progress dots from `outline` (one dot per step, current one active).
- Render ONE lesson step at a time into `#pg-lesson`: explanation, a concrete
  example (runnable/interactive inline where possible), and optionally one quiz
  question using the quiz markup pattern in the template.
- Quiz options call `pg.answer(questionId, choice, isCorrect)`.

## Handler table (`action` messages)

| `data.action` | Behavior |
|---|---|
| `explain-differently` | Re-render the CURRENT step with a different angle - new analogy, different example. Do not advance. |
| `next-lesson` | Advance `currentStep` in lesson.json, render the next step. If it was the last step, render a recap and point at Finish. |
| `quiz-me` | Render 2-3 quiz questions covering material taught so far (not yet untaught steps). |

`answer` messages: record the result in `lesson.json` `scores`, then edit the
page to mark the chosen option, show a short explanation of why it is
right/wrong, and reveal the "Next lesson" affordance.

`feedback` messages are usually questions - answer them inline in the lesson
(e.g. an aside box below the current paragraph), do not advance the lesson.

## Session summary

Score recap (X/Y correct, which concepts were shaky), what was covered, and 2-3
suggested follow-up topics. Offer to save the full lesson as a standalone HTML
file the user can keep or share.
