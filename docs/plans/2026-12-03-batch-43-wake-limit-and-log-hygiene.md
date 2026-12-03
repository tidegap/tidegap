---
title: Wake Limit and Log Hygiene (Batch 43) - Plan
type: fix
date: 2026-12-03
topic: wake-limit-and-log-hygiene
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

# Wake Limit and Log Hygiene (Batch 43) - Plan

## Goal Capsule

- **Objective:** a Claude Code session that a job or wake task is bound to wakes when that work finishes, even when the session's last turn ended more than 12 hours earlier: while the session runs, up to 23 days after that turn. The daemon logs say when each line happened, and `~/.tidegap` no longer collects dead temp files.
- **Means:** two PRs (Sequencing). PR A raises the Stop hook's timeout to a bound that stays under the JavaScript timer limit, and derives the waiter's limit from it (KTD1-KTD4). PR B stamps daemon log lines, sweeps stale temp files and lists the text queue newest first (KTD5-KTD10).
- **Authority:** the Product Contract decides what; the Planning Contract decides how. Binding repo rules:
  - `CLAUDE.md` (the gate, generated files, hard rules, git conventions).
  - `docs/solutions/best-practices/wake-an-idle-session-from-a-stop-hook.md` (the waiter's stop paths, the marker rules, the live check).
  - `docs/solutions/best-practices/session-notices-claim-once-per-finish.md`.
  - `docs/solutions/developer-experience/deterministic-process-kill-tests.md` and `docs/solutions/logic-errors/time-of-day-bugs-and-fake-time-sweeps.md` (fake time in the waiter tests).
  - `docs/solutions/workflow-issues/public-repo-hygiene.md`, `docs/solutions/workflow-issues/generated-test-counts-merge-conflict.md`, `docs/solutions/developer-experience/folding-review-fixes-into-commits.md`, `docs/solutions/developer-experience/worktree-environment-setup.md`.
- **Owner decisions already taken (do not reopen):** fix all six findings; reliability over features; no silent partial paths; honest text wherever a limit stays; jobs run only on the Node daemon; interrupted counts as failed; notifications on the final outcome only; MCP never queues shell commands (KD10); no version bump; CHANGELOG under `[Unreleased]` only; generated files only through `pnpm gen:tests` and `pnpm gen:docs`; a PR holds at most 3 units.
- **Execution profile:** sequential, one agent at a time. One Opus `ce-work` agent per PR: `.worktrees/fix/session-wake-lifetime` for PR A, then `.worktrees/fix/log-hygiene` for PR B. The two PRs touch no common file except `CHANGELOG.md` and the generated test counts, so PR B may be built before PR A merges. Simplify inside each PR. One `ce-code-review` per PR at the end, with 1 Sonnet reviewer each (PR A: the waiter's lifetime and marker refresh; PR B: the stream wrapper). `pnpm qa cli` runs once per PR, alone. `pnpm qa ui` is run by the orchestrator only.
- **Who ships:** each PR ends green, with its review done and the diff reviewed. The agent does not merge, bump a version, release or publish.
- **Stop conditions:** stop and report in these cases.
  - A change needs a file outside the unit lists, apart from `CHANGELOG.md`, `packages/core-ts/src/index.ts` (exports) and the generated files.
  - A test or QA step needs the real `HOME`, `~/.tidegap`, `~/.claude`, `~/.config/tidegap`, a running daemon, a LaunchAgent or a live job of the owner.
  - A ledger column, an event kind, a receipt field or a `--json` output shape would have to change (no unit needs one).
  - `node scripts/qa/docs-drift.mjs` needs a claim rule changed, rather than a doc sentence, to pass.
  - A gate fails the same way twice.
  - Evidence shows that a Key Technical Decision cannot work (for example, Claude Code kills an async hook long before its `timeout`).

---

## Product Contract

### Summary

PR A makes the session wake last as long as the session runs, up to 23 days: the Stop hook may wait that long, the waiter stops when the session or its hook ends or at that limit, and every text that says "12 hours" says the new limit. PR B prefixes each line the tick and channels daemons write with a UTC time, removes stale `usage.json` temp files on the next write, and prints `queue list` newest first in text. The UI tick log and the Telegram retry log need no code change.

### Problem Frame

The owner inspected his machine on 2026-12-03. A daily job bound to a session (`jobs add --wake match=…`) ran at 13:01Z and matched, but the session did not wake: its last turn had ended at 15:35Z the day before. The waiter that the Stop hook starts gives up after 11 h 50 min (`WAITER_LIMIT_MS` in `packages/cli/src/handoff/waiter.ts`), under the hook's `timeout: 43200` in `packages/claude-code-plugin/hooks/hooks.json`. The Stop hook runs only when a turn ends, so after the waiter stops nothing can wake the session until someone types in it. The match path itself works (`recordJobNotice` in `packages/core-ts/src/jobs.ts`, `noticeSweep` from `packages/cli/src/commands/tick.ts`).

The same inspection found three smaller faults. Lines in `~/.tidegap/logs/tick.log` and `channels.log` carry no time, so a failure cannot be placed. Nine empty `~/.tidegap/usage.json.<pid>.<n>.tmp` files from November 6-24 remain: Claude Code kills the statusLine command at its timeout, between the temp file's create and its rename. `ui-tick.log` was last written on 2026-10-18, and nobody knew whether that is a fault. Two more notes were informational: `queue list` shows the oldest tasks (May test tasks) first, and `channels.log` holds Telegram network errors.

### Requirements

**Session wake lifetime (PR A)**

- R1. A session with a pending wake (a wake task, or a job bound with `--wake`) wakes when that work finishes while the session's `claude` process runs, up to 23 days after its last turn ended. Covers the 2026-12-03 case.
- R2. Every surface that states the wake limit states the new one and says what happens after it: the `queue add --wake` reply and option help, the `schedule_task` `wake_session` description, the plugin's `hooks.json` description, skill and README, the MCP README and the docs pages `04-tools`, `10-jobs` and `12-handoff`.
- R3. The waiter still stops, claims nothing and keeps the marker in every case it stops today: the `claude` process ends, the hook's shell ends, the session changes, a newer waiter replaces it, or nothing is left to wait for.
- R4. A wake marker does not expire while a waiter for its session runs.

**Log hygiene (PR B)**

- R5. Each line that the tick daemon (`tick --daemon`, also the one the page starts) and the channels listener (`channels serve` without `--once`) write to their log starts with an ISO-8601 UTC time. Output of interactive commands, `tick --once` and `channels serve --once` is unchanged.
- R6. A write of `~/.tidegap/usage.json` removes that file's temp siblings older than 5 minutes, at most a bounded number per write, and never fails the write or the statusline because of the cleanup. The shared `writeFileAtomic` does the same for its targets.
- R7. `tidegap queue list` without `--json` prints the newest task first. `--json`, `--series`, `--hook`, the page's list API and the Telegram `/queue` keep their order.
- R8. `ui-tick.log` keeps its writer: the page's Start dispatcher button writes it, and only when no tick daemon runs. The docs say so (KTD9).

### Acceptance Examples

- AE1. Covers R1. **Given** a session with a job bound by `--wake match=^ALERT`, whose last turn ended at 15:35Z, **when** the job runs at 13:01Z the next day and its output matches, **then** the idle session starts a turn with the notice within about 10 seconds of the job sweep.
- AE2. Covers R3. **Given** a waiter that has waited 3 days, **when** the user quits Claude Code, **then** the waiter exits 0 within 5 seconds, claims nothing and the wake marker stays.
- AE3. Covers R4. **Given** a session whose job was bound 10 days ago and a waiter that has run for 8 days, **when** the tick's `wakeSweep` runs, **then** the marker stays and the next woken turn's Stop hook starts a new waiter.
- AE4. Covers R5. **Given** the tick daemon, **when** a tick finds nothing to do, **then** `tick.log` gets `2026-12-03T13:01:00.123Z tick: 0 inspected, 0 dispatched, 0 failed`, and each further line of a multi-line message gets its own stamp.
- AE5. Covers R6. **Given** `usage.json.123.1700000000000.tmp` with an mtime 1 hour old and `usage.json.456.1700000000001.tmp` 10 seconds old, **when** the statusline records a new reading, **then** the old file is gone, the new one stays and `usage.json` holds the reading.

### Scope Boundaries

- No change to the Telegram retry log (finding 6): `ChannelsListener.run` in `packages/cli/src/channels/serve.ts` writes one line per failure and backs off from `BACKOFF_MIN_MS` to `BACKOFF_MAX_MS`. The errors are network faults outside Tidegap. Evidence that would change this: more than one line per failed cycle.
- No `wake` mark in Telegram or channel notices. The brief asked for it only on the path where Claude Code caps the hook timeout, and it does not (KTD1).
- No wake for a session whose `claude` process has ended. That session cannot start a turn; its notice comes with its next prompt after `claude --resume`, as today.
- Considered and not built: a waiter that exits 2 at its limit to re-arm itself. It would spend a model turn with nothing to say every 23 days, and Claude Code stops Stop-hook wakes after 8 in a row (2.1.333 changelog). Evidence that would change this: sessions that live past 23 days with a bound job.
- Considered and not built: Claude Code scheduled tasks (`/loop`, `CronCreate`) as the wake path. They are a feature of the session, not of a hook, expire after 30 days and would need the agent to create them; the Stop hook path already works.
- Considered and not built: stamping with local time. UTC matches the ledger's timestamps and sorts.

#### Deferred to Follow-Up Work

- The install helper's `queue list | tail -n +3 | awk` loop (`packages/cli/src/commands/install.ts`) also feeds the `last tick:` line to `register-wake`, which fails quietly. It should read `queue list --json`. Separate issue.

### Assumptions

- Claude Code applies a hook's `timeout` with a JavaScript timer, so a value above 2,147,483 seconds (2^31-1 ms) would fire at once. The plan stays under that bound (KTD1). The live check proves the long wait.
- A waiter process (Node, polling `ps` every 5 s) per session with a wake marker is an acceptable cost for days. Only sessions with a pending wake start one.
- The leaked temp files come from `writeUsageCache` in `packages/cli/src/usage/cache.ts` (name `<target>.<pid>.<Date.now()>.tmp`), not from `writeFileAtomic` (`<target>.<pid>.<hex>.tmp`), which no code uses for `usage.json`. The owner's file names fit either; the fix covers both writers.

### Sources / Research

- Claude Code hooks reference, https://code.claude.com/docs/en/hooks: `timeout` is "Seconds before canceling" with no documented maximum. The only clamp is for SessionEnd hooks (60 s). "Claude Code still enforces `timeout` on a hook you run with `asyncRewake`." "An `asyncRewake` hook that exits with code 2 wakes Claude immediately even when the session is idle."
- Claude Code 2.1.335 bundle, read only: the hook schema's `timeout` is a positive number with no maximum. Runtime: `asyncTimeout: e.timeout ? e.timeout*1000 : 600000`. At process exit, pending async-rewake hooks get at most 30 s.
- Claude Code changelog, https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md, 2.1.333: Stop-hook wakes "stop after 8 in a row"; the hooks reference says the count resets when Claude calls a tool.
- Claude Code scheduled tasks, https://code.claude.com/docs/en/scheduled-tasks: tasks fire only while Claude Code runs and is idle; recurring tasks expire after 30 days.
- Code: `packages/cli/src/handoff/waiter.ts` (`runWakeWaiter`, `WAITER_LIMIT_MS`), `packages/cli/src/handoff/notices.ts` (`wakeSweep`), `packages/core-ts/src/handoff.ts` (`sessionHasWaitWork`, `restoreWakeMarkers`), `packages/core-ts/src/storage/sqlite.ts` (`SESSION_NOTICE_MAX_AGE_MS`, 7 days), `packages/cli/src/commands/tick.ts` (`runTick`), `packages/cli/src/channels/serve.ts`, `packages/cli/src/usage/cache.ts`, `packages/cli/src/atomic-file.ts`, `packages/cli/src/ui/dispatcher.ts`, `packages/cli/src/commands/queue.ts` (`runQueueList`, `renderQueue`).

---

## Planning Contract

### Key Technical Decisions

- KTD1. **Hook timeout 1,987,200 s (23 days).** Claude Code caps no hook `timeout` except SessionEnd's (Sources). A timer delay above 2^31-1 ms (24.85 days) fires at once in Node and Bun, which would kill every waiter at its start, so the value stays 1.85 days under it. 23 days is longer than any session the owner keeps and longer than the 7-day notice life (`SESSION_NOTICE_MAX_AGE_MS`). This is the brief's preferred option (a).
- KTD2. **One constant owns the timeout.** `waiter.ts` exports the hook timeout in seconds, and `WAITER_LIMIT_MS` is that value minus 10 minutes, as today's 12 h minus 10 min. `hooks.json` cannot import, so `scripts/plugin-hooks.test.mjs` reads the constant from `packages/cli/src/handoff/waiter.ts` and asserts that `hooks.json` has the same value and that it is under 2,147,483.
- KTD3. **The waiter keeps its marker fresh.** While it waits, a waiter on the default ledger sets its wake marker's mtime to now about once per hour. `wakeSweep` removes a marker older than 7 days unless a task or job counted from the last refresh is left (`removeWakeMarkerUnlessPending` with `since`); `restoreWakeMarkers` writes back only for a job bound in the last 7 days. Without the refresh, a session idle for more than 7 days, whose job was bound before its last turn, loses its marker at the next sweep. Its waiter still wakes it once, but the woken turn's Stop hook then finds no marker and starts no waiter: a silent loss. A waiter runs only while its `claude` process runs, so a dead session's marker still expires 7 days after its last waiter ended. The refresh never creates a missing marker; a missing marker means a remover decided, and the waiter's own `sessionHasWaitWork` check still governs its exit.
- KTD4. **The wake text names the session's life, then the limit.** New wording: "wakes this session when the task finishes, if it is idle, while the session runs (up to 23 days after its last turn); otherwise the notice comes with the next prompt". The CLI reply, option help, MCP description, skill, READMEs and docs use one wording, adapted to each sentence. The Python package has no CLI, waiter or wake text, so parity needs no change.
- KTD5. **Stamp the process's streams in daemon mode.** A small module in `packages/cli/src/` wraps `process.stdout.write` and `process.stderr.write` once, when `runTick` enters its daemon branch and when the channels listener starts without `--once`. Every writer in the process (`console.log` of the tick message, `console.warn` in `@tidegap/core`, the listener's `process.stderr.write`, Node warnings) goes through the wrapper. Changing each `log` call instead would miss the core's `console.warn` lines. Child processes use pipes (`stdio: ["ignore", "pipe", …]`), so none writes to the log directly.
- KTD6. **Line-buffered, UTC, one stamp per line.** The wrapper keeps a partial line per stream until its newline, prefixes each complete line with `new Date().toISOString()` and a space, and flushes a held partial line at exit. A multi-line tick message gets one stamp per line (AE4). The wrapper is removed when the daemon loop returns, so tests that run the daemon in process leave the streams as they found them.
- KTD7. **Stamping is tied to the mode, not to a TTY check.** `tick --daemon` stamps in a terminal too (the live check runs it there); `tick --once`, `tick` and `channels serve --once` never stamp. launchd (`StandardOutPath`) and systemd (`StandardOutput=append:`) add no time of their own.
- KTD8. **Sweep stale temp siblings on the next write.** A helper in `packages/cli/src/atomic-file.ts` lists the target's folder and removes regular files (lstat, never a link) named `<basename>.<digits>.<alphanumerics>.tmp` whose mtime is older than 5 minutes. It removes at most 32 per call, and swallows every error. `writeUsageCache` and `writeFileAtomic` call it after their rename, so a skipped statusline write (the reading did not change within 30 s) costs nothing extra. 5 minutes is far above a write's life and far below the leak's age.
- KTD9. **`ui-tick.log` stays.** `DispatcherControl.start` (`packages/cli/src/ui/dispatcher.ts`) writes it when the page's Start dispatcher button starts a tick, and only when no tick ran within two intervals. The owner's installed daemon has run since 2026-10-18, so the file is old by design. That child is a `tick --daemon`, so it gets the stamps of KTD5. The docs name the file and when it is written.
- KTD10. **Newest first in text only.** `runQueueList` reverses the rows for the text table when no `--series` is given. The store's order and `--json` stay oldest first, so scripts and the QA harness (`listJson`) see no change. The install helper's loop reads every row and does not depend on the order.

### High-Level Technical Design

The waiter's life after PR A. Every stop except "woke" exits 0, claims nothing and leaves the notice to the prompt hook.

```mermaid
flowchart TB
  S[Turn ends: Stop hook starts session-wake.sh] --> M{wake marker for this session?}
  M -->|no| X0[exit 0, no waiter]
  M -->|yes| W[waiter: poll every 5 s]
  W --> C{claude process, hook shell, session id unchanged and pid file names this waiter?}
  C -->|no| X1[exit 0: claude-gone / hook-gone / session-changed / replaced]
  C -->|yes| L{elapsed >= hook timeout - 10 min, about 23 days?}
  L -->|yes| X2[exit 0: limit]
  L -->|no| H[about once per hour: refresh the marker mtime]
  H --> N{wake notice in the ledger?}
  N -->|yes| X3[write notice, claim, exit 2: the session starts a turn]
  N -->|no, nothing left to wait for| X4[remove marker unless pending, exit 0]
  N -->|no, work left| W
  X3 --> S
```

The daemon log path after PR B:

```mermaid
flowchart TB
  A[tick daemon or channels listener] --> B[console.log / console.warn / process.stderr.write]
  B --> SW[stamp wrapper: hold partial line, prefix each full line with UTC time]
  SW --> FD[stdout / stderr fd]
  FD --> LG[launchd StandardOutPath or systemd append: tick.log, channels.log, ui-tick.log]
```

### Sequencing

PR A first, PR B second, by number only. They share no source file. Both add a CHANGELOG entry and change the generated test counts; the second to merge takes main's generated files and runs `pnpm gen:tests` (`docs/solutions/workflow-issues/generated-test-counts-merge-conflict.md`).

### Risks

- **Claude Code ends async hooks earlier than `timeout` in a path not found** (idle, `/clear`, compaction). Then a long wait still ends early, and the waiter's hook-gone path exits 0 with nothing claimed. The owner check after PR A (Verification Contract) is the proof. If it fails, a follow-up sets the limit and the text to what Claude Code allows.
- **Claude Code's 8-wakes-in-a-row cap.** A daily job whose woken turns call no tool would be refused on the 9th day. If Claude Code then drops the exit 2, the waiter has claimed a notice that never arrives. Today's 12 h limit hides this case; PR A makes it reachable. The live check cannot reach 9 days. Deferred question below.
- **A long-running waiter holds the ledger open.** It opens one `TaskStore` and reads `data_version` every 5 s, as today but for days. WAL checkpoints are not blocked by a reader that holds no transaction between polls; no change expected.

---

## Implementation Units

### PR A: `fix/session-wake-lifetime`

Waits on: nothing.

### U1. The hook timeout, the waiter's limit and the marker refresh

- **Goal:** the waiter lives as long as the hook may (KTD1, KTD2) and keeps its marker fresh (KTD3).
- **Requirements:** R1, R3, R4.
- **Dependencies:** none.
- **Files:**
  - `packages/cli/src/handoff/waiter.ts` (exported timeout constant, derived `WAITER_LIMIT_MS`, hourly marker refresh, header comment)
  - `packages/claude-code-plugin/hooks/hooks.json` (`timeout`)
  - `packages/claude-code-plugin/hooks/session-wake.sh` (header comment: the limit)
  - `scripts/plugin-hooks.test.mjs` (the pinned timeout test)
  - `packages/cli/test/handoff-wake.test.ts`
- **Approach:**
  1. Add the timeout constant in seconds and derive `WAITER_LIMIT_MS` from it (KTD2).
  2. In the poll loop, when `ownsMarkers` and at least the refresh interval passed since the last refresh, set the marker's mtime with `utimesSync` in a try block that ignores errors, as the start-of-wait refresh does. Do not create a missing marker (KTD3).
  3. Change the `hooks.json` `timeout` and rewrite the plugin-hooks test: read the constant from the waiter source, assert equality with `hooks.json` and the 2,147,483 bound.
- **Execution note:** the existing limit test loops `WAITER_LIMIT_MS / WAITER_POLL_MS` times on fake time; at 23 days that is about 400,000 polls. Run the limit behavior with the `limitMs` and `pollMs` options and assert the constant's value separately.
- **Patterns to follow:** the start-of-wait `utimesSync` in `runWakeWaiter`. The fake process table and fake clock in `packages/cli/test/handoff-wake.test.ts`.
- **Test scenarios:**
  - `WAITER_LIMIT_MS` equals the timeout constant times 1000 minus 10 minutes, and the constant is 1,987,200.
  - With `limitMs` set to 1 hour and `pollMs` 5 minutes on fake time, a waiter with nothing finished exits 0 with outcome `limit` at 1 hour.
  - Covers AE3. On fake time with `pollMs` 1 hour, a waiter that runs 8 days keeps the marker's mtime within 1 hour of now. A `wakeSweep` at day 8 then leaves the marker in place for a job bound 10 days earlier.
  - A waiter on another ledger (`--db`) never touches the marker's mtime.
  - The marker removed by another process during the wait: the waiter does not write it back, and keeps waiting while `sessionHasWaitWork` is true.
  - Covers AE2. The existing stop-path tests (`claude-gone`, `hook-gone`, `session-changed`, `replaced`, `nothing-pending`) pass unchanged.
  - Plugin hooks: the only `asyncRewake` entry is on Stop, its timeout equals the waiter's constant, and that constant is under 2,147,483.
- **Verification:** `@tidegap/cli` tests and `node --test scripts/plugin-hooks.test.mjs` pass. `packages/cli/test/handoff-wake-process.test.ts` passes with real signals.

### U2. The wake text, docs and CHANGELOG

- **Goal:** every surface states the new limit in one wording (KTD4).
- **Requirements:** R2.
- **Dependencies:** U1.
- **Files:**
  - `packages/cli/src/commands/queue-add.ts` (the `wake: on` line)
  - `packages/cli/src/index.ts` (the `--wake` option help)
  - `packages/core-ts/src/tool-surface.ts` and `packages/core-ts/test/__snapshots__/tool-surface.test.ts.snap`
  - `packages/claude-code-plugin/hooks/hooks.json` (description), `packages/claude-code-plugin/skills/tidegap/SKILL.md`, `packages/claude-code-plugin/README.md`
  - `packages/mcp-server/README.md`
  - `apps/web/content/docs/04-tools.md`, `apps/web/content/docs/10-jobs.md`, `apps/web/content/docs/12-handoff.md`
  - `docs/solutions/best-practices/wake-an-idle-session-from-a-stop-hook.md` (timeout value and the 7-day refresh)
  - `CHANGELOG.md`
  - `packages/cli/test/handoff-wake.test.ts` (the `wake: on` line)
- **Approach:**
  1. Find every statement of the old limit with `git grep -nE '12 hours|12 h|11 h 50|43200'`, excluding generated files and dated plans, and replace each with the KTD4 wording.
  2. `12-handoff.md` also says what still ends a wait (the session ends, its hook ends, a new session in the same process) and that the marker stays fresh while a waiter runs.
  3. Update the tool-surface snapshot by running the test with its update flag, and check the diff is only this sentence.
  4. Regenerate with `pnpm gen:docs` and `pnpm gen:tests`.
  5. CHANGELOG `[Unreleased]` `### Fixed`: a bound job or wake task now wakes a session idle for more than 12 hours, while it runs, up to 23 days.
- **Patterns to follow:** the sentence shape of the current `wake: on` line and of `04-tools.md` line on `wake_session`.
- **Test scenarios:**
  - `queue add --wake` text output contains the new `wake: on` line exactly.
  - The tool-surface snapshot holds the new `wake_session` description and no other change.
  - No file outside generated output and `docs/plans/` still contains "11 h 50 min" or "within 12 hours" about the wake (a grep in the review, not a test).
- **Verification:** the gate passes, including `pnpm gen:docs:check` and `node scripts/qa/docs-drift.mjs`. `pnpm qa cli` S29 passes.

### PR B: `fix/log-hygiene`

Waits on: PR A, merge order only. The project caps a PR at 3 units (owner rule), and PR A and PR B together hold 5.

### U3. Timestamped daemon logs, and the UI tick log in the docs

- **Goal:** each daemon log line starts with a UTC time (KTD5-KTD7). The docs name the log files (KTD9).
- **Requirements:** R5, R8.
- **Dependencies:** none.
- **Files:**
  - `packages/cli/src/log-stamp.ts` (new: the stream wrapper and a pure line-stamp function)
  - `packages/cli/src/commands/tick.ts` (`runTick` daemon branch: install, and remove in its `finally`)
  - `packages/cli/src/channels/listener.ts` (`runListener`: install before its first line when not `once`, remove on return)
  - `packages/cli/test/log-stamp.test.ts` (new)
  - `scripts/qa/cli-flows.mjs` (S1.12 counts `tick: ` lines of a spawned `tick --daemon`)
  - `apps/web/content/docs/01-install.md` (the daemon's log file and its stamps; `ui-tick.log` for the page's Start dispatcher)
  - `CHANGELOG.md`
- **Approach:**
  1. A pure function takes a held partial line, a chunk and a clock, and returns the stamped text and the new partial line. The wrapper applies it to both streams and keeps the original `write` to restore.
  2. Install once per process; a second install is a no-op. Flush a held partial line on removal.
  3. Pass-through for the write callback and the encoding argument, so callers that wait on the callback (the waiter does not run here, but `channels` code may) still work.
  4. QA step S1.12 matches each daemon tick line with its leading ISO-8601 UTC stamp, so the step proves R5 instead of failing on the new prefix.
- **Patterns to follow:** `runTick`'s `try … finally` around the daemon loop. The listener's `log` option in `packages/cli/src/channels/serve.ts`.
- **Test scenarios:**
  - Covers AE4. `tick: 0 inspected, 0 dispatched, 0 failed\n` with a fixed clock becomes `2026-12-03T13:01:00.123Z tick: 0 inspected, 0 dispatched, 0 failed\n`.
  - A chunk with three lines gets three stamps; a chunk without a newline is held, and the next chunk completes it with one stamp.
  - An empty chunk and a lone `\n` (an empty line) produce a stamped empty line, not a lost one.
  - Install, write, remove: the stream's `write` is the original again, and a held partial line was written with its stamp.
  - `runTick` with `daemon: true`, an aborted signal after one loop and a captured stdout: the start line and the tick line carry stamps; `runTick` without `daemon` prints the message without a stamp.
  - `channels serve --once` output has no stamp (the `channels-serve` test's existing expectations pass unchanged).
  - `runListener` without `once` and without a token: the "no TIDEGAP_TELEGRAM_BOT_TOKEN" line carries a stamp, and the streams are restored when it returns 1.
- **Verification:** `@tidegap/cli` tests pass. `pnpm qa cli` S1.12 passes with stamped tick lines. `pnpm qa channels` passes with its line checks unchanged.

### U4. Stale temp files of atomic writes

- **Goal:** a write removes its target's stale temp siblings (KTD8).
- **Requirements:** R6.
- **Dependencies:** none.
- **Files:**
  - `packages/cli/src/atomic-file.ts` (the sweep helper; called from `writeFileAtomic`)
  - `packages/cli/src/usage/cache.ts` (`writeUsageCache` calls it)
  - `packages/cli/test/atomic-file.test.ts`
  - `packages/cli/test/usage-limits.test.ts` or a new `packages/cli/test/usage-cache.test.ts`
  - `CHANGELOG.md`
- **Approach:**
  1. The helper takes the target path, the age limit and the cap, and returns nothing.
  2. Match names on the target's basename exactly, so `usage.json.x.tmp` of another target and `usage.json.bak` stay.
  3. Call it after the rename succeeded, inside a try block of its own.
- **Patterns to follow:** the best-effort `try { … } catch { // gone already }` style in `atomic-file.ts`. Temp folders with `mkdtempSync` in `atomic-file.test.ts`.
- **Test scenarios:**
  - Covers AE5. Two temp siblings, one 1 hour old (set with `utimesSync`) and one 10 seconds old: after `writeUsageCache`, the old one is gone, the new one stays and `usage.json` parses.
  - A sibling for another target (`other.json.1.2.tmp`), a `usage.json.bak` and a symlink named like a temp file pointing outside the folder: all stay, and the link's target is untouched.
  - 40 stale siblings: one write removes 32, the next write removes the rest.
  - A stale sibling whose removal fails (an injected unlink or folder read that throws): the write succeeds and nothing throws.
  - `writeFileAtomic` for the secrets file removes its own stale siblings the same way.
  - The statusline path that skips the write (same reading within 30 s) removes nothing.
- **Verification:** `@tidegap/cli` tests pass; `pnpm test:leaks` reports no temp file left by the tests.

### U5. Newest first in `queue list`

- **Goal:** the text table lists the newest task first (KTD10).
- **Requirements:** R7.
- **Dependencies:** none.
- **Files:**
  - `packages/cli/src/commands/queue.ts` (`runQueueList`)
  - `packages/cli/test/queue.test.ts`
  - `apps/web/content/docs/03-cli.md` (the `queue list` row: newest first; `--json` oldest first)
  - `packages/cli/README.md` (the `queue list` line, if it names an order)
  - `CHANGELOG.md`
- **Approach:** reverse a copy of the rows for `renderQueue` only, when neither `--series` nor `--json` is given. `QueueListResult.rows` keeps the store order, so callers of the result see no change.
- **Patterns to follow:** `sortSeries` for the series case.
- **Test scenarios:**
  - Three tasks enqueued at t1 < t2 < t3: the text output lists t3, t2, t1 below the header; `--json` lists t1, t2, t3.
  - `--series <id>` text output keeps occurrence order (first, `~2`, `~3`).
  - `--status scheduled` text output is newest first and still has the two header lines the install helper skips.
- **Verification:** `@tidegap/cli` tests pass. `pnpm qa cli` S1.13 passes unchanged.

---

## Verification Contract

| Check | When | Proves |
|---|---|---|
| `pnpm build && pnpm typecheck && pnpm gen:tests:check && pnpm gen:docs:check && node scripts/qa/docs-drift.mjs` | each PR | the repo gate |
| `pnpm --filter @tidegap/cli test` | each PR | U1, U2, U3, U4, U5 |
| `pnpm --filter @tidegap/core test` | PR A | the tool-surface snapshot (U2) |
| `node --test scripts/plugin-hooks.test.mjs` | PR A | the pinned timeout (U1) |
| `pnpm qa cli` | each PR, alone | S29 wake and notices (PR A); S1.12 stamped daemon lines and S1.13 list (PR B) |
| `pnpm qa channels` | PR B, alone | the listener's lines with stamps (U3) |
| `pnpm qa ui` | orchestrator only | not needed by either PR; no page change |

The Python twin needs no test: it has no CLI, waiter, wake text or log file.

### Owner check after PR A merges

The live check in `docs/solutions/best-practices/wake-an-idle-session-from-a-stop-hook.md` ("Proving it in a real session"), run by the owner on his Mac: queue a wake task with `--not-before 13h --by 14h --wake`, end the turn and send nothing. Pass: the session starts a turn by itself after the task finishes, more than 12 hours after the turn ended.

---

## Definition of Done

- Each PR's checks in the Verification Contract pass, and its `ce-code-review` has no open blocker.
- AE1-AE5 hold, AE1 through the owner check.
- No file outside generated output, `CHANGELOG.md` history and dated plans states the old 12-hour wake limit.
- CHANGELOG `[Unreleased]` has one `### Fixed` entry per finding fixed (wake lifetime, log stamps, temp files) and one `### Changed` entry for the `queue list` order.
- No version bump, no release, no merge by the agent.
- No code from abandoned attempts remains in the diff.

---

## Deferred / Open Questions

- Does Claude Code's 8-in-a-row cap on Stop-hook wakes apply to `asyncRewake` exits on an idle session, and does it drop the wake text when it refuses? If it does, the waiter needs a way to leave a refused notice unclaimed. Not blocking: the case needs 9 daily wakes in a row without a tool call, and the check needs a real Claude Code session. Follow-up after the owner check.
