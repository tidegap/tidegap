---
title: "An unref'd timeout timer does not time anything out when nothing else keeps the process alive"
date: 2026-12-25
category: logic-errors
module: packages/cli/src/update/check.ts (askRegistry), packages/cli/src/commands/tick.ts (one-shot tick)
problem_type: logic_error
component: tooling
severity: medium
symptoms:
  - "A one-shot command exits at once, with exit code 0, while a request it started is still open"
  - "A lock file stays behind, and the state the timeout callback should write is never written"
  - "The unit tests pass: the test runner keeps the event loop alive, so the timer fires there"
root_cause: wrong_api
resolution_type: code_fix
tags: [node, timer, unref, event-loop, timeout, lock-file, one-shot, tick, fetch, update-check]
---

# An unref'd timeout timer times nothing out

## Problem

The daily version check (#445) asks the npm registry with a 5 s timeout. `askRegistry` raced the fetch against a `setTimeout` that aborts the request and resolves `timeout`. The timer was `unref()`'d, so that it would not hold the process open after the work was done.

The review of #445 found the bug. A fetch that holds no socket (a request that never gets as far as a connection, or a stub) leaves nothing on the event loop except the unref'd timer. Node then exits the one-shot `tidegap tick` at once. The timer never fires, so the check never resolves: `update-check.json.lock` stays behind and no cache is written. The next tick sees a lock and a stale cache.

## Why the tests did not catch it

The unit test "timeout: ... returns although fetch never settles" (`packages/cli/test/update-check.test.ts`) passed. A test runner keeps its own handles open, so an unref'd timer fires there like any other timer. Only a real one-shot process shows the bug. The review proved it, and then the fix, with a probe on the built CLI: after the fix the tick exits 0 after 5 s, the cache records `timeout` and the lock is released.

## Fix

The timer is no longer unref'd. A comment at the `setTimeout` says why, so the next change does not add the `unref()` back. The cost is bounded: the timer lives at most 5 s, and `clearTimeout` runs as soon as the fetch settles.

## Rule

- Unref a timer only when losing its callback is harmless: a progress line, a refresh, a heartbeat that the next start repeats.
- A timer whose callback releases a lock, writes state, or settles a promise that the process waits on must keep the process alive. A timeout is such a timer by definition: it is the one thing that ends the wait when nothing else does.
- A test of a timeout inside the test runner does not prove the exit path. Prove it once on the built program, in the shape users run it (the one-shot tick here), and write the reason next to the timer.

## Related

- `../developer-experience/deterministic-process-kill-tests.md`: the daemon stop-signal tests poll with an unref'd timer on purpose, because the vitest timeout, not the timer, bounds that wait.
- `../best-practices/an-unasked-network-request.md`: the other review findings of the same request.
