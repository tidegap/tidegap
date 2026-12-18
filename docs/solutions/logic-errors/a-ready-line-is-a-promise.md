---
title: "A ready line is a promise: a server that printed it before its stop handler died by the signal, and a test that only waited longer would have hidden it"
date: 2026-12-18
category: logic-errors
module: packages/cli/src/commands/ui.ts, packages/cli/src/commands/tick.ts, packages/cli/test/resident-entry.test.ts
problem_type: logic_error
component: tooling
severity: medium
symptoms:
  - "A test that stops a resident process right after its first output line fails now and then, mostly on a loaded CI leg"
  - "The child ends with `signal: 'SIGTERM'` and exit code null instead of exit 0"
  - "A discovery file (ui.json) is left behind after the stop"
root_cause: concurrency
resolution_type: code_fix
tags: [ready-line, sigterm, signal-handlers, startup-order, flaky-test, resident-process, discovery-file]
---

# A ready line is a promise

## Problem

The `resident-entry` test for `tidegap ui` waited for the server's link line, sent SIGTERM and expected exit 0 and no `ui.json`. On loaded CI legs it failed with the child ended by the signal. It looked like a slow test.

## Root cause

`tidegap ui` printed its link line and wrote `ui.json` before it installed its SIGINT and SIGTERM listeners. A stop that came between the line and the listeners took Node's default action: the process died by the signal, the server did not close, `ui.json` stayed. `tick --daemon` printed its first line before its listeners too. A test that sends SIGTERM from the stdout listener that first sees the line hit the gap on 19 of 20 `ui` starts and 14 of 15 `tick --daemon` starts.

## Solution

Both commands install the listeners first, then print (#403). In `ui.ts` the stop promise is created before the server starts and awaited at the end:

```ts
// Listen first: a stop right after ui.json or the link line exits 0.
const stopped = new Promise<void>((resolve) => {
  const stop = () => resolve();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
});
// ... start the server, write ui.json, print the link ...
await stopped;
```

The test group "a SIGTERM the moment the ready line arrives" in `packages/cli/test/resident-entry.test.ts` sends SIGTERM from the first stdout listener, three starts each, and expects exit 0 and no `ui.json`. After the fix: 30 of 30 starts exit 0.

## Prevention

- A ready line, a discovery file or a "listening" message is a promise: everything a client may do after it must already work, the stop included. Install handlers and finish setup first, print last.
- When a test that stops a process "times out" or fails under load, read how the child ended. A signal instead of an exit code is a defect in the order of start-up, not slowness. A fix that only made the test wait longer before the stop would have hidden this one.

## Related

- `../developer-experience/wall-clock-bounds-in-tests.md` (row 11 and the other #403 cases)
- `../developer-experience/deterministic-process-kill-tests.md`
