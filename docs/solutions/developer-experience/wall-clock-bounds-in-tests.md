---
title: "A test that bounds wall time fails on a loaded runner while the code is right: eleven causes found, and the rule to wait on the event or an injected clock"
date: 2026-12-15
last_updated: 2026-12-18
category: developer-experience
module: packages/core-ts/test/storage-narrow-reads.test.ts, scripts/plugin-hooks.test.mjs, packages/cli/test (ui-shell, ui-view-job-form, ui-view-channels), apps/macos/TidegapKit/Tests/TidegapKitTests (Fakes.swift Latch, ServerLauncherTests, ThemeTests, EventStreamTests)
problem_type: developer_experience
component: testing_framework
severity: medium
applies_when:
  - "A test asserts that something took less than N ms or s"
  - "A test pins a clock, and the code under test may read another clock"
  - "A test fails in CI only, or only when the machine is busy"
tags: [flaky-tests, wall-clock, timeouts, ci-load, cooperative-thread-pool, main-actor, fake-clock, latch, fsync, spawn-cost, safety-net, ready-line, midnight, swift-testing, vitest]
---

# Wall-clock bounds in tests

## Context

During the interface redesign, CI and local full runs failed now and then in tests that the PR under test did not touch. Each failure was fixed at its cause in #382, #391 and #394, with a reproduction before the fix. In every case the product code was right and the test measured or read the wrong clock.

## The causes found

| # | Test | Cause | Fix | Proof |
|---|---|---|---|---|
| 1 | `storage-narrow-reads` "unplanned keeps every row…" (core) | 2,268 raw inserts, each its own commit and disk sync: over 5 s under CI load | the raw seeds run in one `BEGIN … COMMIT` | `--testTimeout=150` failed before (240 ms), passes after (111 ms) |
| 2 | `plugin-hooks` "both hooks finish inside the latency budget" | wall time of three process starts; a loaded runner slows every start (CI median 110 ms against a 100 ms budget) | each sample runs beside a shell that starts the same programs with no work; the budget is the median beyond that spawn cost | under 24 busy loops the old check failed, the new one passed 3 of 3 |
| 3 | `ui-shell` "refetched every 60 s" and 11 other fake-timer page tests | the fake timers kept the real date; near local midnight (UTC in CI) the midnight refetch fired too | `vi.setSystemTime` at midday | a pin at 23:59:30 failed before |
| 4 | `ServerLauncherTests` `withTimeout` (Swift) | a 0.5 s wall bound on a 0.05 s timeout; under a starved cooperative thread pool the timer task resumes late | the operation waits on a `Latch` the test holds closed; the test checks that `withTimeout` returned while the latch is still closed | 10 full-suite runs with all cores busy and `LIBDISPATCH_COOPERATIVE_POOL_STRICT=1`: 7 of 10 failed before, 0 of 10 after |
| 5 | `ThemeTests` first-start wait (Swift) | an upper wall bound on a 300 ms wait; the main actor resumes late under load | `ThemeReader` takes an injected `sleep:`; the test checks the asked duration and opens the wait itself | all cores busy: 5 of 10 failed before; with the strict pool 8 of 10; 0 of 10 after |
| 6 | `EventStreamTests` drop before back-off (Swift) | a 1.5 s wall bound around a real back-off sleep | `EventStream` gets an internal init with an injected back-off sleep | mutation: the drop signal moved after the back-off fails the test |
| 7 | `ui-view-job-form` first-run check, `ui-view-channels` Telegram pairing | the test pinned the view's clock, but one layer read the real one: a `now` option passed to `Scheduler` under a cast, which `Scheduler` does not have, and a pairing deadline from `pairTelegram` on the real clock. The first failed for ever once the real date passed a fixture deadline (2026-12-07 07:00Z) | the file fakes `Date` itself in `beforeEach`; the cast is gone | a fake `Date` sweep: passes before that instant, fails at and after it |
| 8 | `package-files` published files (cli) | `pnpm pack` and eight `tar` processes under the 5 s default; 6 to 9 s under load | one `tar -xzf` replaces seven `tar` reads; a 60 s safety net with its reason (#403) | repeated runs under load |
| 9 | `sweep-bounds` (core), `server.task-visibility` (mcp) | each test seeds 140 to 700 rows: under a second alone, over 5 s in a loaded full run | a file-level 30 s safety net with its reason (#403) | repeated runs under load |
| 10 | `plugin-hooks` session notice, wake and start budgets | the absolute 100 ms median of the "Not repaired" list below | the spawn-cost rule of row 2, through one helper (#403) | mutation |
| 11 | `resident-entry` ui routing (cli) | not the clock: a product defect. The server printed its ready line before it listened for the stop signal | the server listens first; see `../logic-errors/a-ready-line-is-a-promise.md` (#403) | 19 of 20 starts killed by the signal before, 30 of 30 exit 0 after |

Two more tests had the same sleep pattern without a recorded failure: `stuckVersionRunIsNotStartedAgain` and `ConnectionTests.slowVersionCheckDoesNotRestart`. They use the latch now too.

## Rules

- **Wait on the event, not on the clock.** A test that checks "this returned without waiting for that" holds "that" on a latch it opens itself, and asserts the latch is still closed. The Swift `Latch` in `Fakes.swift` opens by itself after 10 s, so code that wrongly waits on it fails its test instead of hanging the suite.
- **Inject the sleep.** A component that waits a fixed time takes its sleep as a parameter with the real one as the default. The test asserts the duration asked for, not the time that passed.
- **A pinned clock pins every layer.** Fake `Date` for the whole file when any layer under test reads `Date.now()`. A cast that passes an option a constructor does not have hides that it is ignored.
- **A latency budget subtracts what the machine adds.** Measure the spawn cost beside each sample and budget the work beyond it. Count work where possible (`performance-gate-counts-not-time.md`).
- **Seed in one transaction.** Thousands of single-row commits cost a disk sync each; a seed that must be fast is one transaction.
- **A time limit that stays has one of three forms (#403).** A safety net far above the slow run (a 30 s or 60 s file limit for a seed of hundreds of rows, with the reason beside it); a budget measured beyond the process-start cost (row 2); or one external command instead of many (one `tar` for seven reads). A limit near the slow run is none of these.
- **A test that "timed out" may be a product defect.** Before you raise a limit, read how the process ended: a signal instead of an exit code is not slowness. A fix that only made the test wait longer would have hidden row 11.
- **Reproduce under load before the fix, and show the fix holds under the same load.** Busy loops on every core, and on macOS `LIBDISPATCH_COOPERATIVE_POOL_STRICT=1`, turned an occasional CI failure into 5 to 8 failures of 10.

## Not repaired

- Fixed in #403: the hook latency tests (row 10) and the `resident-entry` SIGTERM (row 11), which was a product defect, not the timeout.
- Six unit tests bound the wall time of spawned processes (the login-shell query, the install helper script, the statusline setup, `TIDEGAP_CLAUDE_TOOLS`); all passed in the full runs and were left as they are.

## Related

- `../logic-errors/time-of-day-bugs-and-fake-time-sweeps.md` (time-of-day causes and fake-time sweeps)
- `deterministic-process-kill-tests.md` (race tests without a real clock)
- `performance-gate-counts-not-time.md`
- `temp-dir-leaks-show-only-in-ci.md`
- `../logic-errors/a-ready-line-is-a-promise.md`
