---
title: "An intermittent QA failure after a batch of merges was a one-frame race in the QA step, not the newest product PR: how it was proven"
date: 2026-12-06
category: developer-experience
module: scripts/qa (ui steps S15.9, S15.10, openForm), packages/cli/ui/job-form.js (focusTitle)
problem_type: developer_experience
component: testing_framework
severity: medium
applies_when:
  - "A browser QA step fails once and passes on the re-run"
  - "The first suspect for a QA failure is the PR merged most recently"
  - "A QA step types into a form that moves focus after it renders"
tags: [qa, playwright, flaky, race, focus, animation-frame, fill, intermittent, debug, forced-timing]
---

# A QA step that typed before the form had focus

## Context

After the wave 2 performance PRs merged, `pnpm qa ui` failed once on main at S15.9, "Reload dropped the typed prompt" (the job form, a 409 on save, then Reload). The re-run passed. The step had never failed before wave 2, so the first suspects were the two newest page PRs: #348 (a reload event from the server) and #342 (a refresh when the page becomes visible). Neither was the cause.

## Cause

1. The job form renders, then focuses its title one animation frame later (`focusTitle()` in `packages/cli/ui/job-form.js`).
2. The step's `openForm` helper waited only for the prompt field to exist, then called `fill("#jf-prompt", …)`. Playwright's `fill` focuses the field, then types in a second protocol call.
3. When the frame landed between those two calls, the focus moved to the title and the text went there.
4. Save sent the changed title with the old revision and got the 409. Reload did what the page promises: it kept the field the user changed (the title) and took the stored prompt. The step reported the stored prompt as "dropped".

A person cannot hit this: the frame that moves the focus runs before the first paint of the fields, so no field is visible to click before the title has focus.

## How it was proven (#353)

- **Read the failure's own evidence first.** The failed run's screenshot, taken before Reload, already showed the prompt at its stored value: the text was never in the prompt, so Reload could not have dropped it.
- **Force the suspected timing instead of waiting for it.** A loop driver ran the S15.9 actions 30 times per row in an isolated HOME:

  | Run | Failures |
  |---|---|
  | Old step, natural timing (main, before #348, before #342) | 0/30 each |
  | Old step, an animation frame forced between `fill`'s focus and its typing | 30/30, same symptom |
  | New step, same forced frame | 0/30 |
  | New step, natural timing | 0/30 |

  The natural rate was the same before the suspect PRs, so they did not cause it; the forced frame reproduced it every time, so the race did.

## Fix

QA only, no product change: `openForm` (S15.9 and S15.10) waits for the title focus before it returns, as S15.4 and S15.13 already did, and S15.9 checks that its fill reached the prompt, so a missed fill names itself instead of blaming Reload.

## Rules

- A QA step that types into a form must wait for the focus the form sets on open, not only for the field to exist.
- A step that fills a field and later asserts on it checks the fill first; otherwise the step's own miss is reported as a product defect.
- For an intermittent failure, find the timing that would cause it and force it (a frame, a delay, a held response). A natural-rate loop before and after the suspect PRs tells whether they changed anything; the forced loop proves the cause.

## Related

- `mac-app-qa-occluded-webkit-windows-and-by-design-timings.md`
- `../best-practices/dependency-free-task-ui-patterns.md`
