---
title: Time-of-day bugs hide behind the clock; sweep fake time across hours, DST ends and zones in one test run
date: 2026-10-16
category: logic-errors
module: packages/core-ts (scheduler.ts, grid.ts, quota.ts), packages/core-py/tests/test_task_transitions.py, packages/core-py/tests/test_tick.py (_FutureTroughFeed), packages/openclaw-plugin tests, packages/cli/test/ui-channel-card.test.ts, packages/cli/test/ui-jobs-api.test.ts (freezeMidday), .github/workflows/ci.yml (tz job)
problem_type: logic_error
component: tooling
severity: high
last_updated: 2026-12-24
applies_when:
  - "A test passes or fails depending on the hour or the time zone it runs in"
  - "Code infers a state (such as 'pinned') by comparing two timestamps"
  - "Code floors or rounds 'now' to an hour, or builds day boundaries"
  - "Tests in one file share a ledger or store"
  - "A test asserts a local-day label (today, a weekday, a date) for a fixed instant"
  - "Code compares Date.now() elapsed time against the delay of the timer that just fired"
  - "Code parses a date or time the user typed"
  - "A test calls an action that is refused within some minutes of a planned run (run now)"
  - "A test reads a file time (mtimeMs) and compares it with a time the test set"
  - "A browser QA step fails after a batch of merges and the newest change looks like the cause"
  - "A QA step creates a job with a time window in the machine's zone"
  - "A test queues a row on the mock feed under the real clock and expects the tick not to run it"
tags: [flaky-test, time-of-day, dst, utc, fake-timers, pinned-rows, shared-ledger, fixtures, zone-offsets, ci-tz, run-now, freeze-midday, mtime, linux-ci, qa-ui, bisect, browser-zone, timezoneid, clock-sweep, random-tie-break, adversarial-probe, python-ci]
---

# Time-of-day bugs and fake-time sweeps

PR #59 (fix of the failure that blocked every PR on 2026-10-16). An earlier flake, PR #39 (`fix/test-tick-future-flake`), was a test-only clock fix. This one was two code bugs and two test bugs. Rule: **a test that fails only at some hours is a code bug until a sweep says otherwise.**

## Findings

1. **Do not infer "pinned" from `scheduledFor === notBefore`.** A re-plan that moved a task to a day beyond the forecast kept its time of day. Enqueued between 19:00 and 19:59 UTC with a 6 h window, the fallback landed exactly on 00:00 UTC, equal to `notBefore`. `replanSweep` (`quota.ts`) and `isBatchCandidate` (`scheduler.ts`) read that as an exact-time pin and never gave the row a carbon window. Fix: the day fallback moves one minute into the day. A derived marker needs a value no other path can produce, or an explicit flag.
2. **Floor "now" in UTC, never in local time.** Feeds used `setMinutes(0,0,0)`. In the repeated hour at DST end (Europe/Kyiv, 2026-10-25) that resolves one hour early, so the forecast fell one hour short. Local flooring is also wrong in zones with :30 and :45 offsets. All four feeds (mock, UK, EIA, ENTSO-E) now use `setUTCMinutes`; `grid.test.ts` and `grid-feeds-fixtures.test.ts` check the UTC hour under Europe/Kyiv, Asia/Kolkata, America/Los_Angeles and UTC.
3. **Tests that share a ledger must assert on their own task.** The plugin AE9 test shared its ledger with the `schedule_task` test, whose task the mock curve can place in the current hour; the tick then ran it. The AE9 test now checks only that its own quota task was not dispatched. A second test bug: the "stale cache" test dispatched on its first tick at 04:xx UTC because the mock curve picks the current hour; it now pins the row an hour out.

## The sweep (reusable method)

Copy the test file to a throwaway, not committed. Run it under fake `Date` at HH:30 for **every hour of several days**: an ordinary day, the EU DST end (2026-10-25), the US DST end (2026-11-01), and the days around them. That was 120 instants, in one vitest run per zone (`TZ=UTC`, `Europe/Kyiv`, `America/Los_Angeles`). One run replaces waiting a day for the clock to reach the bad hour. Before the fix it failed at 19:30 UTC, 04:30 UTC and 2026-10-24 12:30 in Kyiv; after, 2651/2651 in each zone.

## Fixture instants and zone offsets (PR #184)

The `tz` job in `.github/workflows/ci.yml` runs the core, MCP and CLI tests under `Asia/Kolkata` (+05:30) and `Pacific/Kiritimati` (+14:00). Before #184 it ran the core tests only. Its first run with the CLI tests failed one test: `ui-channel-card.test.ts` expected "Last message today HH:MM" and got "Last message Mon 19 Oct 23:59". NOW was 10:00 UTC, which is local midnight at +14:00, so a delivery one minute before NOW fell on the previous local day. The card was right; the fixture was wrong.

- **A fixture instant on a whole UTC hour is local midnight somewhere.** Zone offsets run from -12:00 to +14:00, and every offset is a whole number of quarter hours (+05:45, +08:45, +13:45, -09:30 and -02:30 exist). So local midnight in any zone falls on a UTC quarter hour (:00, :15, :30, :45). When a test asserts a local day, keep NOW and each instant the assertion compares inside one UTC quarter hour, off its edges. `NOW = 10:07:30Z` with deltas under 7 minutes does this. A larger delta needs a fixed `TZ` for that test, or an assertion on the instant instead of the label.
- **CI checks two zones; a fixture change checks twelve.** The `tz` job catches a half-hour offset and the far end. For a change to a fixture or to a local-day label, run the file once per zone, as in the sweep above. The #184 review used these offsets: UTC, +05:30, +05:45, +08:45, +13:45, +14:00, -02:30, -09:30, -10:00, -11:00, -12:00, and +14:00 again as `Etc/GMT-14` (no DST rules). Example names: `Asia/Kathmandu` (+05:45), `Australia/Eucla` (+08:45), `Pacific/Chatham` (+13:45 in its summer), `America/St_Johns` (-02:30 in its summer), `Pacific/Marquesas` (-09:30), `Etc/GMT+12` (-12:00). The `Etc/GMT` names invert the sign.

## A timer fires before the clock says its delay passed (#266)

A Node `setTimeout(fn, d)` can run `fn` when `Date.now() - start` is still `d - 1`. Measured: 2 of 400 timers fired 1 ms early by `Date.now()`. `runShell` (`packages/cli/src/jobs/run-shell.ts`) computed a timed-out run's quiet time as `Date.now() - lastOutputAt` inside the limit's timer, and the macOS privacy hint needs quiet time >= the limit. A silent 2 s run read 1999 ms and lost the hint.

- **Never decide a state by comparing elapsed wall time with the delay of the timer that just fired.** Decide it from state. The fix records `heard` (a stdout or stderr byte came before the stop); a run that never printed is quiet for at least its whole limit. The clock is read only for runs that printed.
- **Reproduce with a frozen `Date`, not with load.** 20 runs under load did not show it. `vi.useFakeTimers({ toFake: ["Date"] })` keeps the real timers and stops the clock, so elapsed time is always 0 and the old code fails every time (`jobs-runner.test.ts`, "a run that wrote nothing gets the hint from that fact").

## A user's date: `Date` rolls what does not exist (#270)

`jobs add --until` takes a day (`YYYY-MM-DD`, the last local day in the job's zone) or an ISO instant. `new Date()` and `Date.parse` do not refuse an impossible value; they roll it or accept it: `Date.UTC(2026, 1, 30)` is 2 March, and engines accept `T24:00` as the next midnight. The #270 review found `2026-02-30`, `T24:00` and `+25:00` passing as valid bounds.

- **Check each field before `Date` sees it.** `untilBoundMs` (`packages/core-ts/src/job-cadence.ts`) matches the hour (`00`-`23`), minute, second and offset (`00`-`23`) with a strict pattern, then builds the day with `Date.UTC` and refuses it unless year, month and day read back unchanged. An instant without `Z` or an offset is refused too: its zone would be the host's.
- **An inclusive day ends at the next local midnight, not at 24 h after the start.** Test it on a DST day both ways, a zone whose DST change is at midnight (`America/Santiago`), a month end and a year end (`packages/core-ts/test/job-cadence.test.ts`, `untilBoundMs`).
- **A bound that depends on the zone is checked again when only the zone changes.** An edit that moves `timeZone` and keeps `until` moves the bound, so it can pass already (`updateJob` in `jobs.ts`).

## A refusal window on the real clock: freeze it at midday (#288, #290)

Since #284, run now is refused while the job's planned run starts within 5 minutes (`RUN_NOW_SOON_MS`, `runNowRefusal` in `packages/core-ts/src/jobs.ts`). The run-now tests in `packages/cli/test/ui-jobs-api.test.ts` used the real clock, so each one failed only in some hours. The create test (a job with a 00:00-08:00 Berlin window, where the mock grid can plan the first run within 5 minutes) failed once at 00:01 Berlin, and an hourly sweep failed it from 04:00 to 07:00 Berlin. "pause, run now on a paused job (409), resume, run now, remove" failed in CI at 23:33Z with `expected 409 to be 200`. The four tests that call run now, or expect it to be offered, now call the shared helper `freezeMidday()` first: it fakes `Date` only (`toFake: ["Date"]`) at tomorrow 11:07:30Z, midday in Berlin and hours before the window, on the quarter-hour midpoint that the fixture rule above asks for, so the local day cannot change during the test. The proof was a sweep of the file: `TZ` Europe/Berlin, Pacific/Kiritimati and Asia/Kolkata, each with the fake `Date` at 00:01, 04:30, 23:33 and 23:58, gave 12 of 12 runs and 32 of 32 tests in each run. A new test that calls an action with a time-based refusal calls the helper too.

## A file time read back is not the time you set on Linux (#300)

A test in `packages/cli/test/handoff-wake.test.ts` ("covers AE3") compared a wake marker's age with the waiter's refresh period: `time.at() - statSync(marker).mtimeMs <= MARKER_REFRESH_MS`. It passed on macOS and failed in Linux CI: `expected 3600000.0009765625 to be less than or equal to 3600000`. Linux keeps file times in nanoseconds, and Node turns them into a float `mtimeMs`. A time with a millisecond part (here one built from the real `Date.now()`) reads back a fraction of a millisecond off. macOS gave the exact value, so no local run showed it.

- **Round `mtimeMs` before an exact compare, or compare with a tolerance.** The fix: `Math.round(statSync(marker()).mtimeMs)`, with a comment that says why. A tolerance (`Math.abs(mtimeMs - expected) < 1_000`) is right when the test does not need the exact value. `stat.mtime` is no fix: a `Date` truncates the fraction, so 122.9999 ms becomes 122.
- **Whole-second times read back exactly.** `T0` in that file is a whole hour, so `utimesSync(marker, old, old)` with `old = T0 - 3 days` and `toBe(old.getTime())` holds on Linux too. The same compare with a time from `Date.now()` does not.
- Not a check yet: a test that flags `mtimeMs` in an exact `toBe` or `toBeLessThanOrEqual` without `Math.round` would also flag the safe whole-second compares above, so it would need an allow list. Until one exists, a reviewer looks for `mtimeMs` in a new test's assertions.

## A browser QA step on the wall clock: bisect before blaming the newest change (#334)

`pnpm qa ui` failed S15.5 and S15.11 twice in a row on main, right after five performance PRs merged: `locator.waitFor` timed out waiting for a job row's Run now button. The obvious reading was "one of the PRs broke the page". It was the clock.

- **Cause.** The S15 jobs run daily between 00:00 and 08:00 in the machine's zone. Run at about 02:30 local, inside the window, the job plans its run for the cleanest hour left; on the mock grid the current hour is often in the cleanest band, and the pick breaks ties at random. `runNowRefusal` refuses run now while the planned run starts within 5 minutes (the rule in the section above), so the row draws no Run now button. The product was right.
- **The bisect that showed it.** At each commit, a browser-free probe created 30 jobs through `POST /api/jobs` and called run now on each: 7-14 of 30 refused on every commit, the "last known good" one included, and 0 of 30 with a zone outside the window. The browser results differed from run to run only because the pick is random.
- **Bisect before blaming the newest change,** and use a probe that counts (refusals out of 30) instead of one browser pass or fail.
- **"Last known good" proves little** when every earlier run happened in the daytime. Note the local time of each QA run.
- **Set the zone of both the server and the browser context.** The job form sends the page's zone (`time_zone`), and the API falls back to the server's. #334 restarts `tidegap ui` with `TZ` set to a fixed-offset zone where it is 14:xx (`afternoonZone(now)` in `scripts/qa/env.mjs`) and opens the jobs pages in a browser context with the same `timezoneId`.
- **Keep a clock sweep that needs no browser.** `scripts/qa/env.test.mjs` (in CI) creates the S15 job every 15 minutes across a day under a fake `Date`: in `afternoonZone()` run now is never refused, and in a fixed zone the same job is refused while its window is open, which proves the sweep can find the failure.

## A random tie-break under the real clock: force the worst pick (#430)

The Python test "the tick does not plan a row that already has a window again" (`packages/core-py/tests/test_task_transitions.py`) failed three times in CI in one afternoon. Each failure was green on a re-run, and one Python version passed while two failed in the same minute, which looked like a runner problem.

- **Cause.** The test queued a row on `mock_grid_feed()` with a 40 h deadline and the real clock. From 11:00 to 15:59 UTC the current hour is inside the mock feed's tolerance band, and the tie-break picks it with chance 1/band (1/10 to 1/6). Then the row is due now and the tick runs it. Different results in the same minute are what a random pick gives.
- **Prove it by forcing the pick, not by waiting for the hour.** Fake the clock to every 10 minutes over 48 h (288 instants) and force the tie-break to pick the earliest band entry. The old test failed at 60 of 288 instants, every one from 11:00 to 15:50 UTC; the fixed test, which uses a feed with one clean hour 6 h ahead (`_FutureTroughFeed`), at 0.
- **Sweep with an adversary, not a static read.** A temporary, uncommitted change made the mock feed behave as at 13:xx UTC and the tie-break pick the earliest entry, then every suite ran once. Only tests with the defect fail, plus tests that pin their own clock, whose values the probe's hour shift changes; read each of those before you call it safe. Here: one Python test (fixed), one core and four CLI tests that pin their clock (safe).
- Rule: a test that queues a row on the mock feed and expects the tick to leave it alone controls either the clock or the feed. The fixture rule for `rng` in `../best-practices/cross-language-select-window-parity.md` says the same for snippets.

## Not repaired

Rows already moved this way by 0.17 or 0.18 keep their day-start time. They cannot be told apart from a real exact-time pin. The CHANGELOG says so.

## Related

- `repeat-series-and-replies.md` (pinned tasks stay unplanned until the forecast covers the window)
- `quota-reset-deadlines.md`
