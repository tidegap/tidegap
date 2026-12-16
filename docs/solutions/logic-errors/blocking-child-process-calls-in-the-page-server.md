---
title: "A synchronous child-process call in the page server freezes every route; look for the class, not the place, and say \"checking\" until a fact is checked"
date: 2026-12-15
category: logic-errors
module: packages/cli/src/platform (index.ts runCommand, probe.ts), packages/cli/src/commands/install.ts, packages/cli/src/ui/service-check.ts, packages/cli/src/ui/service-install.ts
problem_type: logic_error
component: tooling
severity: high
symptoms:
  - "A slow or hung launchctl or systemctl makes every open page and the Mac app's poll wait"
  - "A status read takes about 60 ms on a quiet machine and up to 5 s when the service manager is slow"
root_cause: logic_error
resolution_type: code_fix
related_components: [cli, ui-server, macos-app]
applies_when:
  - "Code that the page server (`tidegap ui`) or a resident daemon runs calls a child process"
  - "A fix removes one synchronous call: search the same class in the rest of the server"
  - "A surface reports a fact that a background check has not answered yet"
tags: [spawnsync, event-loop, launchctl, systemctl, service-manager, readiness, checking, runcommand, sigkill, page-server]
---

# A synchronous child-process call in the page server

## Problem

Issue #363 (found in the review of #362) named one place: the page's "Start it with the Mac" ran `runInstall`, which called `launchctl` / `systemctl` / `pmset` through `spawnSync` with a 15 s timeout per call. A hung service manager stopped the event loop of the page server, so every route waited, not only the install.

The fix of that place was not enough. The same class sat in a second place that the issue did not name: the readiness check of every status read ran the loaded probe (`launchctl print`, `systemctl --user is-active`) and the sleep counter (`sysctl`) through `spawnSync`, up to 5 s per read. Earlier, #201 had found the same class in `queryLoginShell` (`login-shell-query-that-ignores-sigterm.md`). Three places in one server, found one at a time.

## Solution (#391)

- `PlatformExec` may answer a Promise. The real exec is `runCommand` (`packages/cli/src/platform/index.ts`): `execFile` with an argument array, a timeout per call, SIGKILL at the timeout, and its own timer 1 s later that answers even when a grandchild still holds the output pipe. The review found that SIGTERM alone kept the promise open forever for a child that ignores it.
- The install awaits every call. The page click waits at most 60 s, then answers 504 `{code: "timeout"}` while the run goes on; the status view shows the real outcome when the run ends.
- The readiness checks run in the background on the page server (`service-check.ts`): they start with the server, an answer is reused for 30 s, and a read answers at once with the last answer and its age. `tidegap status` and `doctor` keep the blocking probe (`platform/probe.ts`): a one-shot command may block, a server may not.
- Measured: `GET /api/status`, cold, with a fake manager that answers in 50 ms: median 60.2 ms before, 1.4 ms after.

## "Checking" is a state of its own

A background check has no answer on the first read. The first version had to pick between the two answers it had, and both were wrong: "Tasks run" claims a fact nobody checked, and a service problem or a late task (from the time passed since the last tick) claims a failure nobody checked.

- Before the first answer, the status view says `state: "checking"`: no OK dot, no alert, no banner, no late tasks from time passed. The summary counts no late task from time passed, and the Mac menu bar keeps its quiet title.
- A fact the check already holds is not withheld. The review found that "no unit on disk" and "unit not loaded" waited behind the pending sleep reading for up to 5 s. They are checked facts and show at once (`ui-service-check.test.ts`, "no unit on disk is a checked fact…").
- A check that does not answer in 5 s ends as "the service manager did not answer", a fact of its own.
- After Start it or an install, the answer is forgotten, so the view goes back to "checking" rather than show the old state.

## Prevention

- When a review or an issue finds a synchronous call in a server, grep the whole server for the class (`spawnSync`, `execSync`, `execFileSync`, a sync file lock wait) and list each hit as on a request path or not. The fix PR names each hit.
- A server path that calls a child process awaits a bounded `runCommand`; it never trusts the child to obey a signal.
- Tests hold the two known places: a service manager that answers late or never holds up no other route, and two page servers that click at once give launchd one bootstrap (`packages/cli/test/ui-service-install.test.ts`); a check past its timeout answers with the last answer and its age (`ui-service-check.test.ts`); `runCommand` answers soon after its timeout for a child that ignores SIGTERM (`platform-linux.test.ts`). A new place needs its own test of this shape: a fake exec that never answers, and a route that must still answer.
- A surface that reports a fact from a background check has three answers, not two: the fact, its failure, and "checking".
- Not done: no check fails on a new `spawnSync` in the page server's bundle, because `tidegap status` shares modules with it and keeps a blocking probe on purpose.

## Related

- `login-shell-query-that-ignores-sigterm.md` (the same class in #201)
- `readiness-model-will-queued-tasks-run.md`
- `../best-practices/channels-one-step-connect-secrets-file-and-atomic-lock.md` (the install lock of #391)
- `../best-practices/test-only-seam-in-a-published-package.md` (the fake service manager the QA flows use)
