---
title: "A test-only seam that ships in a published package: off by default, refused in a real home, deaf to the settings file, and loud when on"
date: 2026-12-15
last_updated: 2026-12-25
category: best-practices
module: packages/cli/src/ui/qa-service-manager.ts, packages/cli/src/commands/ui.ts (startUi), packages/cli/src/ui/api.ts, packages/cli/src/ui/views/status.ts
problem_type: best_practice
component: tooling
severity: medium
applies_when:
  - "Browser flows or other end-to-end checks need a fake for a system service (launchd, systemd, a network API)"
  - "The fake must live in the shipped build because the flows run the packed CLI"
  - "A seam is switched on by an environment variable"
tags: [test-seam, qa, fake-service-manager, environment-variable, env-file, isolated-home, launchd, systemd, published-package, test-mode]
---

# A test-only seam in a published package

## Context

The browser flows of the page click "Start it" and install the background service. On a developer's Mac or a CI runner, a real install would write a launchd unit and load it under the account. #391 added a fake service manager for those flows: `TIDEGAP_QA_SERVICE_MANAGER=<delay ms>` makes `tidegap ui` answer `launchctl`, `systemctl` and `pmset` from memory (not loaded, then loaded after bootstrap, with the given delay). The flows run the built CLI, so the fake ships in the published package. A user can therefore switch it on, by mistake or by a copied command.

## Guards, each with a test (`packages/cli/test/ui-qa-service-manager.test.ts`)

- **Off by default.** Without the variable the function answers null and nothing changes.
- **Refused in a real home.** When HOME is the account's real home, or a folder that holds it, the start throws: "… is a QA seam and works only with an isolated HOME; unset it to start Tidegap." The real home comes from `userInfo().homedir`, the password database, not from HOME. A folder under the real home (a perf run folder) counts as isolated; a path that only starts with the home's name is not inside it.
- **Deaf to the settings file.** The review (F4) found that `startUi` loaded the settings env file into the process environment before it read the seam, so one line in that file switched the fake on for every later start of the page. The seam is now read before the env file is loaded, and a value that came from the file is ignored (`fileSourcedKeys`). Only a variable set on the command itself switches it on.
- **Bounded.** The delay is capped at 30 s, so a typo cannot make every install wait for hours.
- **Loud when on.** The CLI prints "Test mode: the background service is simulated. Nothing is installed or started on this machine.", and both status answers carry `test_mode` with that sentence, so a screenshot or a bug report shows it.

## Rules

- A seam that ships names itself as QA in its variable and in its error text.
- It refuses the one environment where its fake would do harm (here, the real home). Check that environment from a source the caller cannot set.
- It reads only the environment of the process start, never a settings file that persists across starts. When the program loads a settings file into its environment, read the seam first.
- It says, on every surface that reports the state it fakes, that the state is faked.
- It never rides along into a production child process. The page's update worker first kept the seam's variable in its environment; the update code does not read it, and the worker runs the real service manager. The review of #450 removed it (`workerEnv` in `packages/cli/src/ui/update-route.ts` keeps only the keys the update reads). A child's environment keeps a variable only when code under it reads that variable.
- A size budget measured with the seam on says so. The perf harness runs the page server on the fake, so its `statusBytes` budget includes the 125-byte `test_mode` line, which a real server never sends (`scripts/perf/budgets/ui-views.json`).

## Not done

The classic page did not draw `test_mode`; it was removed in #392, and the new page shows it. No check fails when a new environment variable reaches the shipped build without such guards; a review reads each new `TIDEGAP_QA_*` name.

## Related

- `../logic-errors/blocking-child-process-calls-in-the-page-server.md`
- `../workflow-issues/dispatched-agents-and-the-real-home.md`
- `../developer-experience/deterministic-ui-screenshots.md` (fingerprints the real home before and after a run)
