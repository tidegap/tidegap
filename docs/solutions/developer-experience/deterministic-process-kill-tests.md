---
title: Deterministic tests for killing a process group and for async races
date: 2026-10-17
last_updated: 2026-12-25
category: developer-experience
module: packages/cli/test (claude-code-adapter.test.ts, jobs-runner.test.ts, jobs-tick.test.ts, channel-setup.test.ts, fixtures/fake-sink.ts), apps/macos/TidegapKit/Tests/TidegapKitTests/ServerLauncherTests.swift
problem_type: developer_experience
component: testing
severity: low
applies_when:
  - "A test starts a child and checks that a timeout kills it and its children"
  - "A test or a tick makes a synchronous child call (spawnSync, execSync), or a CI job hangs with no log"
  - "A CI test passes locally and fails on a slow runner"
  - "A test sends SIGTERM or SIGINT to a tick, stops the daemon, or forces its exit (a second stop signal)"
  - "A race test needs one async step to end after another (a Connect or a Remove while a send is open)"
  - "A signal or process test fails rarely in CI and passes in a local loop"
  - "A test waits for a file that another process writes"
  - "A test frees a port and expects it to stay free while other tests run"
  - "A test passes a pid, a shell or a stderr text that depends on the machine it runs on"
  - "Code walks up a path, or retries a lock or an open in a loop"
  - "A test run of a few files takes minutes, or an agent runs a test or QA command"
tags: [flaky-test, process-group, kill, polling, ci, signals, daemon, race, forced-exit, fake-timers, pid-file, ephemeral-port, swift-testing, made-up-pid, test-count, node-warning, revert-proof, endless-loop, path-walk, dirname, lock-retry, hard-limit, alarm]
---

# Process-group kill tests and async race tests

PR #80. Production code: `../tooling-decisions/running-claude-p-from-a-daemon.md` (own group, `process.kill(-pid, ...)`).

The test timed out a fixture at 300 ms, then checked `process.kill(grandchild, 0)` once. Two races on a slow runner:

- The timeout fired before the fixture wrote its pid file. The file was empty, the pid read as 0, and `kill(0, 0)` signals our own group: it always succeeds, so the check failed or passed for the wrong reason.
- The check ran before the signalled group had exited. The signal lands after `dispatch` rejects.

Rules used in the fix (test only):

- Give the timeout slack (2000 ms) so the fixture reaches the state under test.
- Assert the pid is real (`> 1`) before using it.
- Poll `isAlive(pid)` every 50 ms up to 5 s, then assert. `isAlive` treats `EPERM` as alive.
- Never assert a negative ("is gone") with one immediate check.

Evidence: 30 isolated runs, 0 failures; full cli suite in parallel, 364 passed.

## Signal tests against a tick (PRs #163, #170, #178, #185)

Production rules: `../best-practices/channels-url-policy-and-child-process-rules.md` (command groups stop with the tick).

- **The stub tick must do what the real tick does after a stop.** The real `tick --once` goes on to its next due rows and then calls `process.exit`. The first stub stayed alive with `setInterval`, so its test passed while a real tick exited 1 before the grace ended (#163 review). The stub in `packages/cli/test/jobs-runner.test.ts` takes an `after` mode: `wait` (stays alive), `finish` (exits 1 after its commands, like the CLI) and `exit` (exits while a run is live). Cover `finish`, and assert that the second command never wrote its pid file.
- **Test both listener shapes.** Alone, the tick must die by the signal: `{ code: null, signal }`. With another listener (`listen`, the daemon's shape), the tick lives on; a command that traps SIGTERM still gets SIGKILL after the grace, and a command that starts after the signal is stopped at once. Run each case for SIGTERM and SIGINT.
- **Stop an in-process daemon without signalling the test worker.** `jobs-tick.test.ts` records the SIGTERM listeners present before `runTick` starts and calls only the new ones. A real `process.kill(process.pid, "SIGTERM")` would hit the worker.
- **Bound a wait by the test timeout, not by an inner clock.** The daemon stop-signal tests in `jobs-tick.test.ts` raced the exit against a 5 s timer and polled for 5 s; under load they failed with "still running" while the daemon was only slow. Since #246 `exited()` waits for the exit alone, `until()` polls with an unref'd timer and no limit, and the vitest timeout (15 s) fails a daemon that never exits. The `afterEach` that waits for the exit gets 30 s, above the 10 s hook default.
- **Always stop the daemon in `afterEach`.** A failed assertion otherwise leaves it asleep for its one-hour interval with its listeners and console spy on, and later tests in the worker inherit them (#170 review).
- **Test the forced exit with a fake `exit` and a fake `Date` (#178).** `runTick` takes `exit` (default `process.exit`). `jobs-tick.test.ts` passes one that records the code, so a forced exit never ends the test worker. The second stop must come at least 1 s after the first: fake only `Date` between the two calls (`vi.useFakeTimers({ toFake: ["Date"] })`, then `setSystemTime` 1.5 s later). The timers stay real, so the fake `claude` and the polls run, and the test does not sleep.
- **Fake time in the tick child (#185).** `vi.useFakeTimers` cannot reach a child process. With the stub's `clock` option, the child's `Date.now` stands still and moves only by the milliseconds the test sends over IPC (`moveClock`), so the runner's 1 s copy gap does not depend on load. Before the next step, `signalsHandled` makes two IPC round trips: the child catches a signal before an IPC message sent after it arrives, so its listener runs no later than the loop turn that handles the second message. A command that must still be in its SIGTERM handler when the copy comes waits for a file the test writes after that, not for a fixed time. The first version slept 0.5 s in the handler; a copy that came later than that found the command gone, and the test passed without the fix (#185 review).
- **Cleanup must not trust the start wait.** Under the parallel leak gate (`pnpm test:leaks`) the daemon took more than 5 s to reach the spawn. The test read pid 0, skipped the kill and leaked a temp dir (#178 review). `killGroup` now polls for the pid file again and kills a fake that started late.
- **Prove an early settle by the signals sent, not by a tight clock (#257).** The probe tests in `jobs-runner.test.ts` spy on `process.kill` and record every call. The real assertion is that the group got SIGTERM and no SIGKILL. The time bound runs from the recorded SIGTERM, not from the spawn, and is 2.5 s: under half the 5 s grace, so a run that waited the grace fails and a loaded runner does not. The plan's 500 ms would have flaked. A `denied` (`EPERM`) answer is injected by the spy for the group calls only, once while the shell runs (SIGKILL falls back to the shell) and once after its exit (no SIGKILL, though a member still runs). The `finally` kills the leftover group itself.
- **A fake process for a `ps -o comm=` check differs by OS (#262).** The wake waiter matches an ancestor whose `comm` ends in `claude`. The fake (`packages/cli/test/fixtures/fake-claude-session.mjs`) is a symlink named `claude` to the Node binary. On macOS `comm` is the path the link was started by, so the name is enough. On Linux a newer Node names its main thread `node`, so the fixture sets `process.title = "claude"` there; without it `ps` shows `node` and the waiter finds no `claude` ancestor. Cleanup in `handoff-wake-process.test.ts` kills a recorded pid only while `ps` still shows the start time and command it recorded, so a reused pid is never signalled.
- **The runner's stop state lasts for the process.** After a stop, every later `runShell` in the same test worker is stopped at once. Keep stop tests in a child process, or put one stop per worker.
- **The flake on #170 and #174 (a shell alive for the whole 5 s after the tick exited) was a runner gap, not slowness.** Cause and fix in the next section.

## The pid file is not proof that the parent is ready

`packages/cli/test/jobs-runner.test.ts`, "the command group dies with the tick". CI (Node 20) failed twice: after SIGTERM or SIGINT to the tick, the shell pid stayed alive for the whole 5 s poll. Reruns passed.

Cause, in the runner: `runShell` added its SIGTERM and SIGINT listeners after `spawn` returned. The shell can run and write its pid file before the parent gets that far. The test treats the pid file as "the run is live" and signals the tick. Under load the signal landed in that gap: no listener, so the default action ended the tick at once, and the group was never signalled. The shell lived on, reparented to init.

Found with a probe in a Linux `node:20` container (2 CPUs, `yes` load) that logs the runner's stop path: in the failing runs the tick logged nothing, and `/proc/<shell>/status` showed `S` (alive), parent 1. Raising the poll would not help: nothing kills that shell.

A loop of the test file did not find it. Before the fix, 20 runs under CPU load passed (#175 investigation): the signal must land between the shell's pid file write and the parent's `hook()` after `spawn` returned, and a loop reaches that gap about as rarely as CI does. The probe ran only the failing case, 60 times, with the runner logging its stop path. A failure then showed which step never ran, so the result did not rest on a pass count.

Fix: `runShell` calls `hook()` before `spawn`. A signal that arrives during the synchronous spawn is handled after it, when the group is already tracked. Regression test: a pass-through `vi.mock` of `spawn` records the SIGTERM listener count at the spawn and expects the runner's listener to be there.

Removing the listeners has the same gap. Node catches a signal at once but calls the listener only in a later poll phase. When the last listener comes off before then, the signal is dropped and the tick goes on after it was told to stop. So the listeners come off two loop turns later (`unhookIfIdleLater`) on every path: a failed spawn (#175 review) and the last run that settles (`untrackGroup`, and `settleStop` when the tick is not alone; #178). One turn is not enough when the run started or settled in an I/O callback. The one exception is the re-raise in `settleStop`: it removes them at once, because the raised signal must reach the default action, not this listener.

Tests: a settled run keeps its listeners for two `setImmediate` turns, then has none. A spawn that throws (a NUL byte in the command: `ERR_INVALID_ARG_VALUE`, before any child exists) and a spawn that returns no pid (a missing `cwd`: `ENOENT`) both keep the SIGTERM listener until two turns pass. The stop tests wait two turns in `afterEach`, so no test starts while a settled run's listeners are still on.

Rules:

- A child's own output (pid file, ready line) proves the child runs, not that the parent finished its setup after `spawn`. Do the setup a signal depends on before `spawn`.
- Do not remove the last signal listener at once. Defer the removal by two loop turns, unless you re-raise the signal yourself.
- For a rare CI flake in a signal or process test, instrument the code path and run only the failing case many times under load. A clean loop of the whole test file proves little either way.
- When a "gone" poll times out for the full bound, suspect that the kill never happened before you suspect slowness. Check the process state (`/proc/<pid>/status`: `Z` is a dead child not reaped yet; `S` or `R` is alive).

Evidence: probe, 60 runs under load: 9 shells still alive after 5 s before the fix, 0 orphans after. Test file 20 runs under load after the fix: 0 failures on macOS and in the Linux container. The loop alone would not prove the fix, because it also passed before; the probe does.

## Race tests around a slow send, without a real clock (PR #188)

`packages/cli/test/channel-setup.test.ts`, the block "a test that ends after a newer Connect or a Remove does not record over it (KTD1)". Most cases start a channel Test, run a Connect or a Remove while the Test's send is open, then let the send end. Production rule: `../logic-errors/compare-and-set-task-transitions.md`, section "A late result with no compare-and-set".

The first version followed the plan's pattern, the fake sink's `delayMs`: a 250 ms receiver delay and a 5 ms sleep on the real clock. The review ran it under load. The passing-test case went red, and the other cases passed without reaching the guard: when the send ended before the Connect, no newer record existed at the check, so the order made the result right, not the guard.

Rules used in the fix (test only):

- **The receiver holds its answer until the test releases it.** `SinkStep.until` in `packages/cli/test/fixtures/fake-sink.ts` holds the answer until a promise settles. The case runs its Connect or Remove, then calls `release()`. Only an in-process `script()` can hold; a step sent over HTTP (the QA script mode) cannot.
- **Wait for an event, not for time.** `slowTest` returns when `vi.waitFor` sees the request in the sink's log (timeout 5 s). The Test's start time is then taken before anything the case runs next.
- **One injected clock for every writer.** Both `ChannelSetup` instances (the second one stands for another process on the same ledger) get `now: () => ++t`: a fixed start, 1 ms later on each read. Time order is call order, so a "newer" record is newer by construction, not by machine speed.
- **Pin the boundary with a frozen clock.** One case gives the setup `now: () => at` and a stored record from the same millisecond; the Test must still record (`>`, not `>=`). A second case has no stored record. Each case fails under its mutation of the guard (`>=` for `>`, `!last ||` for `last &&`).
- **Prove that each case reaches the guard.** With the guard removed, five cases went red for the right reason (an error over a newer Connect, a last-delivery record left after a Remove, a status mismatch). The failed-Connect and disconnect cases pass either way: they check that a write with no record does not block the Test.

Rule: a race test sets the order of events by handshakes the test controls: a hold it releases, a wait on an event it can observe, and a clock it owns. A fixed sleep only makes the wrong order less likely. Under load it flips the order or skips the branch under test, and either one can look like a pass. The #185 copy gap above uses the same rule: the command waits for a file the test writes, not for a fixed time.

## Two waits that read the wrong signal (#196)

**A pid file is complete only with its newline.** `jobs-runner.test.ts` waited until the pid file existed. `echo $$ > file` creates the file before it writes the line, so `readPid` could read an empty file and return 0, and "readPid(first) > 1" failed at random (seen on one CI time-zone leg; the time zone was incidental). `pidWithin` polls every 50 ms until the file holds digits and a newline, and returns the pid, or 0 after 8 s (inside the 15 s test timeout). `startTick` and the tick stub's `exit` mode use the same rule. The writers (`echo $$ > file`) stay as they are, so the one reader covers every test that writes a pid. Two tests prove the helper: an empty file and a file without its newline give 0, a complete line gives the pid. Both failed before the helper existed, which a loop of the test file could not have shown.

Rule: wait for the content that the reader needs, not for the file. A file written with `>` exists before its content, and a line is complete only at its terminator.

**A port that must stay free comes from below the ephemeral range.** `loopbackPortProbeSeesAListener` in `apps/macos/TidegapKit/Tests/TidegapKitTests/ServerLauncherTests.swift` listened on a kernel-picked port, closed it, and expected the port to be free. Swift Testing runs suites in parallel, and `APIClientTests` opens a real loopback connection whose local port comes from the same ephemeral range, so it could take the freed port before the probe ran. The test now reads `net.inet.ip.portrange.first` with `sysctlbyname` and listens on the first free port from that value minus 1000 to that value minus 1 (48152 to 49151 with the default 49152), never below 1024 and never on 47821, the UI port. The kernel never gives a port below that value to an outgoing connection.

Rule: a listener on port 0 gets an ephemeral port, and every outgoing connection on the machine draws from the same range. A test that frees a port and expects it to stay free picks the port outside that range. A foreign process can still bind that exact port between the close and the probe; the #196 review accepted this as unlikely.

Each fix was proved by breaking it: the helper tests failed before the helper, and the Swift probe, inverted in a throwaway copy, failed both expectations.

## Tests that read the host (#398, #399)

Three CI failures in two PRs came from a test that read the machine it ran on. Each passed on the developer's Mac.

- **A made-up pid meets a real process.** Three MCP test files wrote a capture for pid 200 and let `readCapture` ask the real `ps` for that pid's start time. On a CI runner where pid 200 was alive and had started after the capture's `written_at`, the capture was ignored and 23 tests failed on the Node 20 leg and on a leg with another time zone. Fix: the tests pass `() => undefined` as the start-time lookup, as `session-capture.test.ts` already did. Rule: a pid in a test either belongs to a process the test started, or every lookup on it is injected.
- **A case per installed program changes the test count.** `it.each` over `/bin/sh`, `/bin/bash` and `/bin/zsh`, filtered by what exists, made one test fewer on Linux (no `zsh`), and `gen:tests:check` failed on the count. Fix: one test loops over the shells that exist and asserts `/bin/sh` is among them (`delivery-scripts.test.ts`). Rule: the number of tests never depends on the host; vary the cases inside one test.
- **Node prints a warning on stderr that a newer Node does not.** Node 20 to 24 print the `node:sqlite` ExperimentalWarning; the local Node 26 does not. A test that expected an empty stderr from a child passed locally and failed on CI. Fix: strip that one warning, as `resident-entry.test.ts` does, and keep the empty-stderr check for everything else. The same failure came back in #412 (a new built-CLI test in `handoff-wake.test.ts`, 5 of 24 CI legs): the strip is a regex copied into each test file, so every new test that compares a child's whole stderr needs it again.

## A kill test that also passes on the old code (#412)

- **It proves the order, not the change.** #412 moved every claim and read mark of a delivery into one transaction just before the exit. Its four kill tests (`packages/cli/test/handoff-claim-process.test.ts`) hold a raw `BEGIN IMMEDIATE`, wait for the child's text on the pipe, and SIGKILL the child by its recorded pid while its claim waits. The review found that with one task each they would also pass on the code before #412: that code printed first too, and its first claim waited on the same lock. The proof of the change is elsewhere: `handoff-wake.test.ts` checks with a Proxy that the waiter calls no store method after `claimDelivery` returns, the core tests check that a lost deciding claim rolls back, and a mutation (the prompt hook claims before it prints) fails the prompt hook's kill test. Rule: for each new test, name what makes it fail, and check that the reverted fix is on that list, not only a mutation. A kill test that fails on the old code needs a delivery of two tasks, where the old code committed the first claim before it blocked.

## A synchronous wait is outside the test runner's timeout (#416, #417)

- **The per-test timeout cannot stop `spawnSync`.** Vitest's timeout fires on the event loop, and a synchronous child call blocks that loop. A `spawnSync` with no `timeout` in a test that waits on a child that never ends holds the worker until the CI job ends. One `build + test (node 20)` job of #416 ran to GitHub's 6-hour limit and kept no log. The review found no definite cause, only unbounded synchronous calls in the new tests: `exitedPid()` and the `ps -p 1` probe in `packages/core-ts/test/closure-dead-owner.test.ts`, `psStartedAt` in `closure-owner.test.ts`, and a child polling loop in `packages/cli/test/tick-lock.test.ts`. Each now has a 10 s bound (`timeout: 10_000`, or the child exits on its own) and fails with a clear text. Rule: every `spawnSync`, `execSync` and child loop in a test gets its own `timeout`.
- **A per-call timeout is not a budget.** The tick's `ps` read has a 5 s limit (`PROBE_TIMEOUT_MS` in `packages/cli/src/platform/probe.ts`), but a tick reads one `ps` per live owner pid. N slow reads of 5 s could outlive `TICK_LOCK_STALE_MS` (60 s); the timer that touches the lock cannot fire during `spawnSync`, so a second tick would take the lock. The reads of one tick now share 10 s (`OWNER_PS_BUDGET_MS` in `ownerProbe`, `packages/core-ts/src/scheduler.ts`; Python `_OWNER_PS_BUDGET_S`); an owner not read in that time is "unknown" and its row stays. When a loop makes synchronous calls, bound the loop's total, not only each call.
- **CI jobs get `timeout-minutes`.** #417 set one on every job of `ci.yml`, `extension.yml` and `codeql.yml`, at about 3 times the longest of 20 runs, so a hang fails in minutes and keeps its log. On `macos.yml` the limit sits on the steps, not the job: a macOS job that waits for a runner is cancelled by GitHub after about 15 minutes with no step run (it happened with and without a job limit). That cancel is a capacity note, not a test failure; re-run once, and read the job's step list (0 steps) before you look at the code. A step limit never counts the wait for a runner.

## A loop that never ends, and a test run that can wait for ever (#443, #446)

- **A walk up the folders must end for every input shape.** #443 added a walk from the running script up to a source checkout (`sourceCheckout` in `packages/cli/src/update/install-kind.ts`). It stopped at the root, where `dirname(dir) === dir`. On an empty or relative path it never got there: `dirname(".")` is `.`, and `dirname("")` is `.` too, so the walk did not move and did not stop. A run of two test files "ran" for 46 minutes before anyone saw it. Fix: the walk takes absolute paths only (`isAbsolute`, else `unknown`), and ends where `dirname` stops moving. `update-install-kind.test.ts` feeds the bad shapes: empty, relative, `/`, `//`, a trailing separator, `C:\`, `C:`, a UNC path, 4,000 segments and a symlink loop. Rule: for each loop over a path, name the input shapes that end it, and test the ones that do not look like a path.
- **A retry loop needs a count, even when each step "cannot fail twice".** The review of #443 read every loop in the diff and in the code it called, and found a second hang in older code: `tryFileLock` in `packages/cli/src/atomic-file.ts` took over a stale lock with a `for (;;)`. In a folder this user may not write, the open failed with `EEXIST` and the rename of the stale lock with `EACCES`, so it spun for ever. It now stops after `MAX_LOCK_ATTEMPTS` (8) and returns no lock. Test: atomic-file.test.ts "a stale lock that cannot be moved gives up, it never spins". Without the bound, that test hangs, so it can only run under a hard limit.
- **A per-test timeout cannot stop a synchronous loop.** Both hangs were plain loops with no `await`, so vitest's timeout never fired (see the section above for `spawnSync`). Only a limit outside the process ends them.
- **An agent runs each test and QA command under a hard limit.** `perl -e 'alarm N; exec @ARGV' pnpm …` sends SIGALRM to the command after N seconds (exit 142). #443 ran its tests under `alarm 300`. Pick N for a loaded machine, not for an idle one: in #446 a 600 s limit ended the `pnpm qa ui` wrapper (exit 142) while its child `ui-flows.mjs` ran on, finished and closed its own browser. A limit that is too short orphans the suite's children and reports a failure that is not one. Read the suite's own output before you call it failed, and never kill the orphan by name (`../workflow-issues/end-processes-by-recorded-pid-only.md`).
