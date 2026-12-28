---
title: Vetting a process named only by a pid before reuse or signal (Mac app)
date: 2026-10-20
category: best-practices
module: apps/macos/TidegapKit/Sources/TidegapKit/ServerVetting.swift, ServerLauncher.swift, Connection.swift, TerminationSignals.swift, apps/macos/scripts/install.sh, packages/cli/src/session/capture.ts (psStartTime, readCapture), packages/cli/src/handoff/session.ts, packages/cli/src/update/run-file.ts, packages/cli/src/update/app.ts (appAlive, pidsFrom), apps/macos/TidegapKit/Sources/TidegapKit/UpdateLock.swift
problem_type: best_practice
component: tooling
severity: high
last_updated: 2026-12-28
applies_when:
  - "A program finds a pid in a file (ui.json) and must decide to attach to it, kill it, or ignore it"
  - "The process may be old code, an orphan, or a pid the kernel gave to another program"
  - "A script must stop the Mac app before it replaces the bundle"
  - "Two copies of the app (or two launchers) can each decide to replace the other's server"
  - "A record keyed by a pid (a capture file, a lock) names which session or holder that process is"
  - "A reader decides that a recorded process is gone and frees what it left (a closure row, a tick lock, a running row)"
  - "A state file says a long run is in progress, and the process that writes it can die without a last write"
  - "A guard holds an action while another process reports that it is busy"
  - "Code waits for a process to end, then moves or removes the files it ran from"
tags: [macos, pid, sysctl, sigterm, ui-json, orphan, pid-reuse, quit, osascript, sigkill, dispatch-source, two-instances, replace-hold, settle-test, lstart, locale, session-identity, capture-file]
---

# Vetting a process named only by a pid

PR #132. After a runtime update the Mac app attached to an orphaned `tidegap ui` (ppid 1, old code) from `~/.tidegap/ui.json`, so the UI served old code. A pid in a file proves nothing: the process may be dead, old, or a different program.

## Decision table

`ServerLauncher.adoptableServer()` runs it. `ServerVetting.verdict` holds the pure rules.

| ui.json server | Action |
|---|---|
| pid dead, <= 1, or the app itself | ignore, start own server |
| argv is not `index.js ui` / `tidegap ui`, or unreadable | foreign: never signal, start own server |
| `tidegap` command not resolvable | keep (reuse) the old server |
| parent is another live instance of this app (#253) | reuse, whatever its version; no `--version` run |
| `cli_version` != `tidegap --version` | replace: SIGTERM, SIGKILL after 3 s |
| current, parent is launchd (1), started before the app (or undated) | replace: orphan of an earlier run |
| current, parent is this app or a terminal, or started after the app | reuse |

The same check runs on re-attach after two failed polls. The app's own child is respawned when `tidegap --version` changed since it started.

## Re-check before every signal

`retire()` calls `stillVetted()` right before SIGTERM and again before SIGKILL. It passes only when all hold:

- pid > 1 and not `getpid()` (`isSignallable`; the system `signal` closure also refuses these).
- Alive (`discovery.isAlive`).
- Kernel start time equals the one read at vetting time (`kinfo_proc.kp_proc.p_un.__p_starttime` through `sysctl`).
- argv still matches `tidegap ui` (`KERN_PROCARGS2`).

Why: `tidegap --version` and the 3 s grace period take time. The kernel can give the pid to another process meanwhile. Start time plus argv tells the two processes apart. Check argv before spawning `--version`, so a foreign pid costs no spawn.

## Rules

- No replacement command means keep the old server. Killing it would leave nothing to run.
- Version = the last non-empty stdout line of `tidegap --version`. A version manager (nvm, fnm) may print a warning first. Do not cache it: a runtime update changes it.
- `ProcessInspector` is a struct of closures (argv, parent, start time, signal). Tests describe processes that do not exist. One test reads the real test process through `sysctl`.
- `tidegap ui` removes its own `ui.json` on SIGTERM, so a dead server leaves no stale record.
- A `start()` that times out retires its own child before it reports the failure (`retireChild()`): SIGTERM, wait `killGrace`, SIGKILL, wait again. The next spawn never meets the old child on 47821. The failure comes up to 2 x `killGrace` (6 s) later. A child that exits before it writes `ui.json` is already gone; its error carries the last line of the server log (after a Node crash, the `Error: ...` line above the stack; `causeLine`).

## Tests

`ServerLauncherTests`: `verdictTable` (reuse, foreign, replace on version or orphan, undated orphan, `isTidegapUI`), `systemInspectorReadsThisProcess` (real test process through `sysctl`), `versionIsTheLastNonEmptyStdoutLine`, `ownChildOnOldVersionIsRespawned`, `terminatesOnlyItsOwnChild`. The timed-out start: `startTimesOutWhenNoDiscoveryAppears`, `timedOutStartKillsAChildThatIgnoresSigterm`, `startAfterATimedOutOneSpawnsOnceTheOldChildIsGone`.

`ConnectionTests`: `foreignProcessOnThePidIsLeftAlone`, `pidReusedBeforeSigtermIsLeftAlone`, `pidReusedBeforeSigkillIsLeftAlone`, `launchdAndTheAppItselfAreNeverSignalled`, `oldServerIsKeptWhenNoCommandCanReplaceIt`.

`retire()` and `stillVetted()` have no direct test. They are covered indirectly: the pid-reuse tests reach `retire()` through `adoptableServer()` and check the start-time and argv guards before SIGTERM and SIGKILL. The `isAlive` guard in `stillVetted()` is not covered.

## Restart keeps the port (PR #139)

- Before a spawn, the old server (vetted `retire()` or the app's own child) must exit: SIGTERM, wait `killGrace`, SIGKILL, wait again.
- Then, only when Settings sets no port, the old server held 47821 and the app signalled it, wait for 47821 to be free (`portIsFree`, a `bind` with `SO_REUSEADDR` as Node uses). Without `--port` the CLI falls back to a random port, which the extension does not find. With `--port` it fails instead, and the next attach retries.
- A successful poll compares ui.json `cli_version` with `tidegap --version` at most once per 5 minutes (attach counts as a check) and re-attaches when they differ. One restart per new version, none within 30 minutes of the last: a flapping `--version` cannot loop. A version counts as restarted only when ui.json names another pid afterwards. The vetting in `attach` runs `--version` again; when that answer is nil, the server is kept and the next check tries again.
- `currentVersion()` has its own 5 s limit (`withTimeout`). It does not await the run, so a runner that ignores cancellation cannot hold the poll. The timed-out run is not stopped either: `SystemProcessRunner.run` reads the pipes on blocked GCD threads until a shim's grandchild closes stdout. So the launcher keeps that one run (`pendingVersion`) and the next call waits on it instead of starting another. A stuck shim holds one process, its pipes and reader threads, not one set per check.
- `apps/macos/scripts/sync-runtime.sh` puts a repo build into the runtime without a version change. This check then sees the same version, so the app keeps the old server until it is quit and reopened.
- Tests: `ConnectionTests` "Restarting on the default port" and "Runtime update mid-session" sections, with `FakeClock` and `FakePorts`; `ServerLauncherTests` `stuckVersionRunIsNotStartedAgain`, `timeoutDoesNotWaitForAnOperationThatIgnoresCancellation` and `loopbackPortProbeSeesAListener` (a real listener below the ephemeral range, never 47821; why: `../developer-experience/deterministic-process-kill-tests.md`, "Two waits that read the wrong signal").

## SIGTERM quits like Quit (PR #183, #185)

Since #183 the app turns SIGTERM into `NSApp.terminate` (`TerminationSignals.swift`: `SIG_IGN`, then a dispatch source on the main queue; no code runs in a signal handler). `applicationWillTerminate` then stops the server the app started, so `killall Tidegap` leaves no `tidegap ui` and no `ui.json`.

- **The child still dies on SIGTERM.** A signal set to `SIG_IGN` normally stays ignored across `exec`. The #183 review checked by experiment that a child started with Foundation `Process` does not inherit the app's `SIG_IGN` or its open sockets. Node also resets signal dispositions at startup. So the SIGTERM the app sends its own child (on quit, and in `retireChild()`) still stops `tidegap ui`, and the spawn needs no reset of its own.
- **SIGTERM is no longer a hard stop.** It takes the same path as Quit, and an open modal alert holds both. A script that must have the app gone, because it replaces the bundle, escalates: Quit, a bounded wait, SIGTERM, a bounded wait, SIGKILL. `apps/macos/scripts/install.sh` does this with 5 s waits that poll `pgrep` (#185). Before #185 its fallback was `pkill -x Tidegap` alone, so it could copy the new bundle under a running app.
- **Do not wait for the Quit reply.** `tell application id "com.tidegap.mac" to quit` waits for the app's answer to the Apple event, up to the AppleScript default of 2 minutes, and an open alert holds that answer too. Wrap it in `ignoring application responses` and poll for the process instead.
- Accepted in #185: no wait after SIGKILL, and `pgrep -x Tidegap` also sees other users' copies, which `pkill` cannot signal (each wait is bounded at 5 s).
- Tests: `TerminationSignalsTests` `signalRunsTheClosureOnTheQueueAndTheProcessLives`, `aSignalAfterTheFirstCallRunsTheClosureAgain` and `cancelGivesTheSignalItsDefaultActionBack` (SIGUSR1, a `.serialized` suite). The `install.sh` escalation has no automated test.

## Two app instances settle on one server (#253)

Two copies of the app (an installed one and a dev build, or two bundles) that resolve different `tidegap` commands saw each other's server as old code. Each replaced it, then the other replaced the new one, every 30 s poll.

- **Parent rule.** `ServerVetting.verdict` takes `parentIsOtherApp`: the server's parent is a live process, not this app, whose argv (`KERN_PROCARGS2`) runs a `.app/Contents/MacOS/<name>` executable with this app's name. Such a server is `.reuse` whatever its version, and the launcher skips the `--version` run for it.
- **Time-boxed backstop.** The parent rule misses some cases (an executable under another name, a parent that already exited). So the launcher records its last replace on the injected clock. Within `replaceHoldInterval` (10 minutes) a second `.replace` verdict reuses the server and logs once. A clock set back makes the time since negative, and that ends the hold, so a wrong clock never holds a replace for good.
- **Settle tests, not single verdicts.** A verdict test cannot show that two launchers stop fighting. `twoAppInstancesSettleOnOneServer` runs two launchers on one fake `ui.json` over 30 minutes of simulated 30 s polls, in both start orders, and counts SIGTERMs and spawns: at most one SIGTERM, one spawn, the same pid at the end. With the parent rule switched off it counts 11 SIGTERMs. `instancesTheParentRuleMissesReplaceOncePerTenMinutes` checks the backstop alone: at most 6 replaces in 30 minutes, 119 with the hold off. `aClockSetBackEndsTheHold` covers the clock. For the next rule that keeps two processes from undoing each other: write the settle test with both orders and a count, and run it once with the rule off to see it fail.

## A session's identity from a pid (CLI, #397, #398)

The CLI finds its Claude Code session through a capture file keyed by the `claude` process's pid (`~/.tidegap/sessions/claude-<pid>.json`). The same identity problem as above, on the CLI side:

- **A reused pid finds an old record.** A capture of an ended `claude` whose pid the kernel gave to a new one named the old session. `readCapture` (`packages/cli/src/session/capture.ts`) now ignores a capture written before its process started (`written_at` against the start time, both in whole seconds, so a file of the start second stays).
- **`ps -o lstart=` prints in the user's locale.** Its date text is not parseable in every locale. `psStartTime` runs `ps` with `LC_ALL=C`. A DST fall-back hour parses to the earlier instant, so it keeps a capture and never drops a fresh one.
- **Unknown is not stale.** A failed `ps`, a busybox `ps` without `lstart` or an unreadable date returns undefined, and the capture is kept. Treating "could not read the start" as "older than the process" would drop the right session on any system without `lstart`.
- **The environment wins over the file.** Claude Code sets `CLAUDE_CODE_SESSION_ID` for Bash tool and hook subprocesses and updates it on `/clear`, so it is read first (`packages/cli/src/handoff/session.ts`). The capture is the fallback. When the two disagree, the delivery check says `unsure` (`a-success-line-needs-the-receiving-side.md`).
- **Cost.** One `ps -o lstart=` took 3.2 ms median, 4.4 ms p90. The MCP server caches the start time per pid, so a tool call after the first reads one small file.
- **Tests pass the lookup in.** `readCapture` takes the start-time lookup as a parameter. A test that passes a made-up pid to the real `ps` is a flake (`../developer-experience/deterministic-process-kill-tests.md`, "Tests that read the host").

## "Is that process gone?" has one safe direction (core, #415, #416, #417)

A tick frees what a dead process left: a closure row whose owner ended (`ownerGone`), a run of a tick that ended (`tickGone`, and its inverse `tickProcessRunning` for the tick lock). Both live in `packages/core-ts/src/task-events.ts`.

- **The first tables failed living processes in four ways.** "No permission" (EPERM from signal 0) read as gone, although it means another user's process exists. A pid of 1 read as gone in the tick lock (`pid <= 1`); only a pid below 1 is never signalled (0 and -1 address process groups), and pid 1 is a live process. The start-time compare was two-sided, so a start time earlier than the record (a wrapper that exec'd node later in the same pid) read as reuse. On Linux, `ps` gives a start time that moves with a wall-clock step, so after a resume every process looks younger. The review of #415 found the gaps in the new owner reader; the older tick lock rule had all four and #417 fixed them there.
- **The rule that held: gone only on proof.** No process has the pid (ESRCH), or `ps` reads a start time later than the record plus `START_TIME_TOLERANCE_MS`, and only on a platform whose kernel stores the start time (macOS). Alive or unknown keeps the row. `processGone` holds this one table; `ownerGone` and `tickGone` both call it, and `processExists` treats every error but ESRCH as "exists".
- **One fixture for every reader.** `packages/core-ts/test/fixtures/closure-owner.json` has the rules and the `decisions` table. `closure-dead-owner.test.ts` runs `ownerGone` and `tickGone` against the same `decisions`, and the Python `test_closure_dead_owner.py` reads it too. A second reader with its own table is how the tick lock kept the gaps after the owner reader lost them.
- **"Unknown keeps" needs a bound.** With the one-sided rule, a reused pid on Linux reads unknown. `freeDeadTickRuns` kept every unknown row, so a dead tick's one-off row stayed `running` for ever; on the code before #417 the two-sided compare had freed it. When you make a check stricter, look for the row the old, wrong answer used to clean up, and give that row another way out.
- **A time bound must count the real maximum.** The way out is the job sweep's time rule: an undecided row with a tick fact is freed once its run is older than its limits plus a grace (`oneOffPastLimits` in `packages/core-ts/src/jobs.ts`). The first version counted the LLM limit once. A second reviewer found that `retryWithBackoff` sends one call up to 4 times, each with the full limit, so that bound would free a live run that is resending and lose a billed call. `runTimeAllowance` now adds the LLM limit 3 more times plus the 21 s of waits for a one-off row (`oneOff`). Derive a time bound from the retries in the code, not from the one limit a setting names.
- **Count the resends where the runner really resends, and only there (#429).** The job sweep's own call kept the single count after #417, so a live API job on its second send was failed and its slot ran again: a double send. The rule now adds the resends for a job run that has a `dispatched` event and is not `claude-code` (an API job: 15 min to 45 min 21 s; a command with a summarize step: 45 min to 75 min 21 s). It does not add them where nothing is sent again: a job's `claude-code` run is sent once, and a polled Batch row has no `dispatched` event and counts from its deadline. Adding the resends everywhere would only keep a dead run's slot longer; leaving them out anywhere a call can resend is a double send. When a time rule stands in for "is it alive", list each runner with its real longest legitimate run before you choose one number.

## A state file that says "running" proves nothing (CLI, #450)

`update-run.json` in the Tidegap home holds the progress of the last update: the page's route writes the first state with the worker's pid and start time, and the update writes each step. After a SIGKILL, a power loss or a crash before the last write, the file still says `running`, and the page would show a spinner for ever.

- **"Running" needs a live process that continues it.** `readUpdateRun` (`packages/cli/src/update/run-file.ts`) believes `running` only while the update lock is held and fresh (`holderStaleness`: the holder's pid is alive and the lock was touched in the last 60 s; the update touches it every 5 s), or while the recorded worker is the process the page started: pid above 1, alive, started when the route recorded it, and running `update --worker`. Otherwise the run reads as failed, `ended_at` null, with the step it stopped at and "Run tidegap update in a terminal to finish it."
- **The start time is the identity, the command line confirms it.** A pid alone matches any later process that got the same number. The route records the time right after the spawn from the real clock, not a test clock, so the `ps` compare is meaningful.
- **A "no" about a live pid is final; remember it.** The first version asked `ps` twice (start time, then args) on every read of a reused pid, and the page reads the run on every status call for the 24 hours a finished run is shown. A live pid with a different start time is another process for good, so `workerAlive` now remembers `pid@at` per probe and skips `ps` on later reads. Cache only the answer that cannot change; "unknown" and "alive and ours" are asked again.
- **The pid never leaves the module.** The field the page and the Mac app read has the run's state, step and line, not the worker.

## A guard that waits for someone else's state needs its own end (Mac app, #455)

The Mac app replaces its server when the CLI on disk is newer than the server that runs. During `tidegap update` the code on disk changes and the update restarts what it must, so the app holds every replacement while an update runs (`replacementHeld` in `ServerLauncher.swift`): while `update.lock` is held by the CLI's own rule (`UpdateLock.swift`: the holder's pid alive and the reading at most 60 s old), or while the server's last summary said `update.run` is running.

- **The wrong belief: "the last summary said running" is a state the app can wait on.** The flag came only from the server. A server that stopped answering in the middle of an update sent no later summary, so the flag stayed true, and the app never replaced the server again: the guard blocked for ever on the one process that was broken. Review round 2 found it.
- **The rule now.** `updateRunning` records when a summary last said running, and counts it for `updateHoldLimit` (900 s, 15 minutes) after that. The lock keeps its own staleness rule and guards the swap itself. A held guard now ends on its own clock even when the side that should clear it is gone.
- **General rule.** Every hold that waits on state another process reports needs its own end: a time after the last report, a liveness check of the reporter, or both. List what happens when the reporter dies at each point, as for a state file that says "running" above.

## A negated liveness check turns "unknown" into "gone" (CLI, #460)

`appAlive` (`packages/cli/src/update/app.ts`) is true only when the recorded process is proven to be the app. It is the right question before a quit: "unknown" gives false, and nothing is asked to quit. The app update then used the same function the other way round, to wait until the app had ended.

- **The wrong belief: a strict "is it ours?" is strict in both directions.** Negated, its "unknown" becomes "gone". One `ps` that failed ended the wait, so the update could move the bundle of an app that still ran (found by review, not seen in a run). The wait now asks another question: a full process list that answered and shows no process of the bundle (`pidsFrom` returns undefined when `ps` failed, and `idle` counts that as a process).
- **A lookup that succeeds can also be blind.** `pidsFrom` matches paths in the output of `ps`. With no UTF-8 locale macOS `ps` escapes non-ASCII bytes, so the exit code was 0, the list was full, and the app's line did not match. The two readings of `ps` need two locales: a start time (`lstart`) needs `LC_ALL=C` for a date that parses, a path needs `LC_ALL=en_US.UTF-8`. Do not copy the environment from one to the other.
- **Known limit, on the safe side.** The command line of one pid (`args` in `packages/cli/src/update/host.ts`) still uses the inherited locale. For an app in such a folder the update then refuses and asks for a quit by hand.
- **Review rule.** For each boolean probe, find the callers that negate it, and say what each one does when the probe fails. A caller that moves, removes or replaces on "not alive" needs its own proof of "gone". The macOS side of the same update: `replacing-an-app-bundle-from-a-downloaded-archive.md`.

## Open follow-ups

- The orphan case (old code, ppid 1) is not yet exercised on a real Mac.
- The Uninstall block in `apps/macos/README.md` sends a plain Quit, which waits for the reply, and does not check that the app exited before `rm -rf` removes the bundle.
