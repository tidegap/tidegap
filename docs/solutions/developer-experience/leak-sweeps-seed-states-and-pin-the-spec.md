---
title: "A leak sweep that walks fields is blind to the sentences core writes: seed the states that make them, allow-list the sentences, and pin what the test read from the spec"
date: 2026-12-24
category: developer-experience
module: packages/cli/test/ui-extension-titles.test.ts, packages/cli/src/ui/titles.ts (shownJobRefusal, shownTaskRefusal, shownReadiness)
problem_type: developer_experience
component: testing
severity: high
applies_when:
  - "Proving with a canary that a caller never sees some stored text"
  - "Filtering an error or refusal sentence before it reaches a narrower caller"
  - "A test parses a spec or a doc to decide which routes or cases it checks"
tags: [canary, leak-sweep, refusal, fail-closed, allow-list, spec-driven-test, pinned-count, extension, titles]
---

# A leak sweep must seed states, not only rows

## Context

PR #424 proved that a browser extension never reads a prompt or a command. A spec-driven sweep put a canary in every prompt and command, called each route the spec allows an extension, and found no leak. The first review found one anyway. Run now on a job that paused itself after 3 failures refused with a sentence that core writes, and that sentence quoted the failed run's error line. A command's stderr can quote the command (`exit 127: sh: echo <command>: not found`). The seed had no job in that state and no failed command, so the sentence never appeared in the sweep.

## Guidance

- **Seed the states that make core write a sentence, not only each kind of row.** The sweep now seeds a failed command task and a job auto-paused on an error that carries the canary (`failed-cmd`, `job-auto` in the test's seed), and triggers every refusal it can: 9 task refusals and the pause and resume refusals of jobs. A text field can reach the caller inside a message as well as in its own field.
- **Filter a sentence by an allow-list, never by its wording.** The first fix cut the error line by matching core's words; the second review replaced it, because a reword in core would let the line through. `failClosed` in `titles.ts` passes a sentence only when one rule names it whole (ids, states, times and numbers only), and gives `Tidegap refused this action.` for anything else. #426 did the same for task refusals and readiness notes.
- **Build the allowed sentences from core in the guard test.** The test block "every task refusal and readiness note core builds passes for an extension as it is" makes core produce each refusal and note, then checks that it passes. A reword in core fails this test instead of turning into the fixed sentence without notice.
- **A test that reads the spec pins what it found.** `specRoutes` parses the scope bullets of `docs/spec/ui-client-api.md` with regexes. A reworded bullet would drop a forbidden route from the 403 check with no error. The test pins the counts (22 allowed, 54 forbidden), and the failure message says what to do: add a request for each new route, check the parse, then update the count.
- **Prove the sweep can fail.** A test-only route that returns a stored title as it is must make the sweep fail, and so must a route the spec adds with no request in the sweep.

## When to Apply

Any proof of the form "caller X never sees text Y". List the code paths that copy text into a message (errors, refusals, notes) and the states that reach them before you trust a clean sweep.
