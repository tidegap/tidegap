---
title: Performance Wave 3 Candidates, Measured after 0.32.0 (Batch 46) - Measuring Pass
type: perf
date: 2026-12-06
topic: batch-46-performance-wave-3-candidates
execution: docs
---

# Performance Wave 3 Candidates, Measured after 0.32.0 (Batch 46)

This is U25 of `2026-12-05-batch-46-wave-2-performance.md`: one measuring pass after wave 2 (0.32.0), the 0.29.1 → 0.30.0 → 0.32.0 table from one harness, the top cost per frequency class, and the ranked list for wave 3.

## Verdict

- Wave 2 removed every cost that grew with the ledger on the always-on paths. At 20,000 tasks: the app's summary poll reads 2,511 rows instead of 23,715 (683 → 20 ms); a commit by another process that changes no task costs the page server 1 row instead of 20,103; the idle tick reads 980 rows instead of 7,341 and starts 2 programs instead of 4; a task detail reads 9 rows instead of 39,055 (977 → 1.4 ms). A new session and a `/tidegap` command start `node` once.
- What is left is small. The two largest candidates save about 9 and 13 seconds a day at 1,000 tasks; the five best together save about 30 s a day and 1-2 MB of always-on memory. The three residents on a measured Mac use about 1.35 CPU-seconds per 10 minutes in total. Past the top 3 below, each item saves under 2 s a day at 1,000 tasks unless the live install has many jobs: this is where the work stops paying at today's ledger size.
- Do next (top 3, about 2.5 PR units): the summary poll reads only the columns and rows it returns (rank 1); the Bash guard starts 4 programs instead of 8 (rank 2); the bundles become Latin-1 only (rank 3).
- Do not do: the idle-tick fast path (PR10), the bundled MCP server (U20), a statement cache, the result-file watermark, a `status` with one ledger open, fewer schema reads on open, a fetch-free Telegram client. Numbers in "Dropped".
- Item 2a of the brief (the plugin wrapper still starting `node` twice) is not a defect: the fast version path is taken for a linked `node`. The live count came from a counting shim named `node`. The live per-prompt and session-start "regressions" are load: the prompt hooks did not change, and in one window 0.32.0 is faster at session start.

## Method

- Harness: `scripts/perf/run.mjs` at `main` (0.32.0 plus docs-only merges) with `--target` on built worktrees of `v0.29.1`, `v0.30.0` and `v0.32.0`, `--runs 7`, every workload. Apple M4 Pro, 14 cores, Node 26.8.2, macOS.
- The three full runs ran one after another (A, then B, then C): the harness takes one target per run. Then the headline workloads ran interleaved per run (A, B, C, seven rounds, `--runs 1` each); the wall numbers in the tables below come from that window where a workload ran in it.
- Load: other sessions loaded the machine. 1-minute load 6-60 during the full runs (0.29.1 started at 25, 0.30.0 ended at 24, 0.32.0 started at 22); 7-12 in the interleaved window the tables use; 7-21 in a second interleaved window a few hours later, whose medians agree within about 10 %. Counts do not depend on load and are the claim; wall times are context.
- Counts come from the harness JSON (`perf-results`), never from terminal text. A workload an old target cannot run would be `n/a`; every workload ran on all three targets.
- Extra probes, all with an isolated HOME and shimmed `launchctl`: `--profile` on `tick-idle`, `cli-status`, `ui-app-poll`, `ui-commit`, `mcp`, `hook-unread` (0.32.0, 1k and 20k); one heap snapshot of the channels daemon at 40 s; the page server's idle CPU over 120 s with and without a client; the plugin hooks of 0.30.0 and 0.32.0 in one interleaved window; a ledger open and a statement prepare timed in-process.
- Live numbers come from a separate read-only measurement on a Mac with a 20-day-old install (load 20-24 during its timings, about five times the load of the 0.30.0 round).

## Headline: 0.29.1 → 0.30.0 → 0.32.0

Counts from the full runs. Wall: median of 7, from the interleaved window where marked (i), else from the full runs. The full table is in the appendix.

| Frequency class | Workload | Count | Wall ms |
|---|---|---|---|
| Per app poll | summary with a cursor, 20k | rows 23,715 → 23,715 → 2,511 | 675 → 683 → 20 (i) |
| Per app poll | summary with a cursor, 1k | rows 1,235 → 1,235 → 411 | 31 → 34 → 9.1 (i) |
| Per external commit | page server, meta-only commit, 20k, one client | rows 20,103 → 20,103 → 1 | — |
| Per external commit | page server, task commit, 20k, one client | row bytes 107.9 MB → 107.9 MB → 1.79 MB | CPU 517 → 630 → 103 |
| Per tick | idle tick, 20k | rows 46,391 → 7,341 → 980; programs 4 → 4 → 2 | 1,023 → 171 → 134 (i) |
| Per tick | idle tick, 1k | rows 2,641 → 691 → 330 | 213 → 93 → 70 (i) |
| Per OpenClaw sweep | one sweep, 20k | rows 43,550 → 4,500 → 300 | sweep 729 → 26 → 12.7 (i) |
| Per session start | session-start.sh, new session, 1k | `node` starts 2 → 2 → 1; rows 155 → 155 → 66 | 286 → 116 → 89 (i) |
| Per `/tidegap` command | plugin wrapper | `node` starts 2 → 2 → 1; modules 574 → 5 → 4 | 259 → 97 → 74 (i) |
| Per Bash call | cron-guard.sh, 167-byte command | programs 22 → 8 → 8 | 51 → 20 → 25 (i), same script since 0.30.0 |
| Page | task detail, 20k | rows 39,055 → 39,055 → 9 | 923 → 977 → 1.4 |
| Always-on memory | page server footprint at 60 s, 20k, one client | 588 → 546 → 135 MB | — |
| Always-on memory | channels daemon: code loaded, footprint at 3 s | 3.07 → 1.01 → 0.47 MB; 52 → 30 → 26 MB | — |
| Per install | runtime folder (`npm install --omit=dev`) | packages 3 → 10 → 2; files 599 → 8,615 → 433; 4.9 → 46.2 → 5.6 MB | — |
| MCP (opt-in) | `check_queue_status`, 20k | reply 1,990,403 → 1,990,403 → 114,837 B; RSS 418 → 413 → 93 MB | status 437 → 396 → 45 |

Live, the same Mac before and after (0.30.0 → 0.32.0): Tidegap-named residents 399 → 188 MB RSS (the 68 old MCP processes are gone; channels 49.2 → 48.5 MB, page server 44.5 → 45.9 MB, app 63.4 → 59.6 MB); `tidegap status` 0.08 → 0.05 s; `queue list` peak RSS 71.5 → 60.9 MB; the tick log grows 67 B per tick (no EIA line, 0.30.0: 176 B in the harness); `queue.db-wal` 4,120,032 B, which is exactly 1,000 frames of 4 KiB pages plus headers: the auto-checkpoint bound of X3 holds.

### What got worse

- `@tidegap/cli` tarball 483,810 → 767,831 B (+59 %), unpacked 1.62 → 2.60 MB. Cause: the resident entries are separate bundles (KTD6 variant V1) that repeat program code. It bought the channels daemon 0.47 MB of code instead of 1.01 MB. Rank 8 is the way back.
- SQL statements per ledger open +3 (for example `queue list` at 0 tasks 9 → 12): the change-counter trigger DDL on open. Cost: a ledger open takes 0.5-0.8 ms in total in both versions (300 opens timed in-process).
- Waiter per task commit: statements 5 → 6, rows 2 → 4 (the counter read). Meta-only commits went 5 → 2 statements and 346 → 32 bytes, the common case.
- Channels daemon RSS at 60 s 43.5 → 54.4 MB in the full run, footprint 31 → 32 MB. RSS at one instant follows garbage collection; the footprint and the live RSS (49.2 → 48.5 MB) did not grow.
- Earlier, 0.29.1 → 0.30.0: the waiter's child processes 13 → 21 per 27.5 s window (unchanged in 0.32.0), and the runtime install 4.9 → 46 MB (fixed in 0.32.0).

## Item 2a: the plugin wrapper's version check

The live report counted 2 `node` starts for `sh scripts/tidegap --version` (108 ms) and for `session-start.sh`. Reproduced in an isolated HOME with the real layout made of links: `~/.local/bin/node` → `/opt/homebrew/bin/node` → `../Cellar/node/<v>/bin/node` (the header is at `<cellar>/include/node/node_version.h`, beside the link's target), and `~/.local/bin/tidegap` → the CLI's `dist/index.js`. Starts were counted with `NODE_OPTIONS=--require=<file that appends a line>`, so nothing shadows `node`.

| Layout | wrapper `--version` | `session-start.sh` (new session) |
|---|---|---|
| `node` a link chain into Homebrew, `tidegap` a link (PATH branch) | 1 `node` start | 1 |
| no `tidegap` on PATH, runtime CLI, the tick LaunchAgent's `node` a link (runtime branch) | 1 | 1 |
| `node` a shell script on PATH (the live report's counting shim) | 2 | 2 |

`_tidegap_node_current` already follows the link chain before it looks for the header, so the fast path is taken for Homebrew, nvm, fnm, n and the official installer. A shim with no `include/` beside it (the counting shim, volta, asdf, mise in shims mode) falls back to `--version` by design (AE5). No fix PR: there is no defect.

The live per-prompt (51 vs 32 ms) and session-start (163 vs 152 ms) numbers are load, not a regression. `prompt-hint.sh`, `session-notice.sh`, `cron-guard.sh`, `session-wake.sh` and `session-capture.sh` are byte-identical between 0.30.0 and 0.32.0; `session-notice.sh` without a marker exits before it reads the larger `find-cli.sh`. Both versions in one interleaved window, same link layout, 7 runs, two windows:

| Hook | load 27: 0.30.0 → 0.32.0 ms | load 11-12: 0.30.0 → 0.32.0 ms | `node` starts |
|---|---|---|---|
| prompt-hint.sh "hello" | 24.9 → 27.8 | 17.5 → 20.1 | 0 → 0 |
| session-notice.sh, no marker | 15.5 → 21.3 | 14.9 → 14.2 | 0 → 0 |
| cron-guard.sh, `ls` | 39.7 → 33.1 | 26.7 → 26.7 | 0 → 0 |
| session-start.sh, new session | 153.4 → 128.0 | 170.0 → 116.6 | 2 → 1 |
| session-capture.sh start | 68.3 → 69.2 | 67.8 → 53.4 | 0 → 0 |
| wrapper `--version` | 102.0 → 78.6 | 88.6 → 94.3 | 2 → 1 |

The unchanged prompt hooks move by a few ms either way between windows, with ranges of 10-57 ms. The wrapper is faster on 0.32.0 in three of four windows (harness: 97 → 74 and 100 → 78 ms); in the fourth the ranges overlap. The live session-start sum rose because the round ran at five times the load and its shim forced the second `node` start.

## Top cost per frequency class (0.32.0)

"1k" and "20k" are ledger sizes. Frequencies are the plan's Assumptions; Bash calls are an estimate (not in the Assumptions).

| Class | How often | Top cost now | Next |
|---|---|---|---|
| Per prompt | 600/day | prompt-hint.sh 15 ms, 6 programs; session-notice.sh 12 ms, 4 programs; no `node`; the two run in parallel | none: process-start floor (X2 stays rejected) |
| Per Bash call | ~1,000/day (estimate) | cron-guard.sh 25 ms, 8 programs (head, tr, 2 sed, 3 tr, grep); the bypass path with 4 programs takes 9.7 ms | rank 2 |
| Per session start | 40/day | session-start.sh 89 ms: one CLI start (46 ms; `node -e 0` is 28 ms) plus 9 programs; session-capture.sh 28 ms | none |
| Per session end | 40/day | session-capture.sh 17 ms, 6 programs | none |
| Per `/tidegap` command | 20/day | wrapper 74 ms: the command (46 ms) plus the version gate in sh | none (under 1 s/day) |
| Per tick | 288/day | 70 ms at 1k, 38 ms above `--version`; at 20k 134 ms, of which (profile) the result-file scan 77 ms on the first tick after a task change, the scheduled re-list 21 ms, 50 jobs about 10 ms | ranks 4, 9 |
| Per OpenClaw sweep | 1,440/day with a gateway | 0.7 ms at 1k; 12.7 ms at 20k, 258 statements, nearly all per-job reads | rank 4 |
| Per app poll | 1,440/day | summary 9.1 ms at 1k (411 rows, 1.42 MB of row values), 20 ms at 20k; jobs 25 ms at 20k with 50 jobs (252 statements) | ranks 1, 4 |
| Per external commit | ~1,150 meta + ~200 task/day | meta-only: 1 row. Task commit: the page server reads all fingerprints, 6.7 ms CPU at 1k, 103 ms at 20k (profile: `taskFingerprints` 387 ms of the 20k window) | rank 6 |
| Always-on memory and CPU | always | live RSS: app 59.6 MB, channels 48.5 MB, page server 45.9 MB, two waiters 31 MB; live CPU 1.35 s per 10 min for the three residents. Isolated page server: 0 ms per 120 s with no client, 20 ms with one SSE client, 60 ms with the app's polls. Channels heap 13.7 MB: 5.9 MB strings (our bundle's source 0.89 MB, stored two-byte; Node's internal undici 0.77 MB), 3.7 MB compiled code, under 1 MB of own data | ranks 3, 5 |
| Per install | per update | runtime folder 2 packages, 433 files, 5.6 MB, plus the `better-sqlite3` build (~24 MB); CLI tarball 768 KB | rank 8 |
| Per CI run | per push | 9 jobs, 1,804 runner-seconds; critical path the Node 24 leg, 674 s: CLI tests 188 s, perf budgets 169 s, install 60 s, `better-sqlite3` rebuild 56 s | CI item |

## Ranked wave 3 candidates

Score = CPU-seconds a day saved at 1,000 tasks under the Assumptions, divided by risk (low 1, medium 2, high 4); 1 point per MB of always-on memory. "Today" is measured on 0.32.0; "Expected" is an estimate until the PR measures it. Effort is in PR units.

| Rank | Candidate | Today (measured) → Expected | How often | Gain/day 1k / 20k | Mechanism | Risk | Effort | Keep rule | Score |
|---|---|---|---|---|---|---|---|---|---|
| 1 | Summary poll reads only what it returns | 9.1 ms, 411 rows, 1.42 MB values at 1k; 20 ms, 2,511 rows at 20k → ≤ 3 / ≤ 6 ms, ≤ 150 KB values | 1,440/day | 8.8 s / 21 s | The next upcoming task by `ORDER BY scheduled_for LIMIT` with today's JS filter after it; finished rows since the cursor read as narrow columns, full rows only for the 20 returned (KTD4) | low | 1 | body byte-identical on the 0/1k/20k fixtures and the cursor and tie cases; `summaryRowBytes` at 1k ≤ 150 KB in `ui.json` | 8.8 |
| 2 | Bash guard in 4 programs | 8 programs, 25 ms (bypass path: 4 programs, 9.7 ms) → 4 programs, ~12 ms | every Bash call (~1,000/day, estimate) | ~13 s wall / same | One awk reads the input once: permission mode, the command's unescape and the keyword prefilter, which today are 2 sed, 4 tr and a grep | medium | 1 | the same decision and output on every case of `plugin-hooks.test.mjs`; programs ≤ 4 on `cron-guard-167b`; wall ≤ 15 ms in an interleaved window | 6.5 |
| 3 | Page server change detection without the 2 s poll | 20 ms CPU per 120 s with one client (±10 ms: `ps` resolution) = 7-21 s/day; live page server 0.67 s per 10 min, 0.37 s of it unexplained | always, while a client is connected | ≤ 12 s / same | First a 600 s `--long --profile` of `ui-commit` to explain the live CPU; then, if the poll is the cost, an `fs.watch` on the ledger's WAL with a 30 s safety poll | medium | 1 | events per commit unchanged (AE1); no missed commit with the watch disabled | ≤ 6 |
| 4 | Batched job reads (L2, with L1 folded in) | 50 jobs: jobs poll 252 statements, 451 rows, 25 ms; tick ~500 statements, 545 prepares (15 µs each); OpenClaw sweep 258 statements, 12.7 ms. 1 job: 2 statements, 1.5 ms → O(1) statements per sweep | 1,440 polls, 288 ticks, 1,440 sweeps | ~5 s at 5 jobs / ~46 s at 50 jobs | One read of all jobs and their tracked occurrences per sweep, then today's per-job rules in JS | medium | 2 | every job-sweep and floating-jobs test; the same sweep decisions on the 50-job fixture; `jobsStatements` ≤ 5 | 2.3 (at 5 jobs) |
| 5 | Latin-1-only bundles | 35 characters above U+00FF (regex and `String.raw` sources of the text normalizer) make V8 keep each bundle's source two-byte: +0.87 MB heap and +1.6 MB peak RSS per CLI process, channels source 0.89 MB instead of 0.45 → −0.9 MB per CLI start, −0.4 to −0.6 MB per resident; start time unchanged (29.2 vs 29.4 ms) | always (2 residents) + every CLI start | ~1 MB always-on | Write those characters as `\u` escapes in the source; a bundle test fails on any character above U+00FF | low | 0.5 | the test; the normalizer's tests unchanged; channels `heapUsedMb` ≤ 11 | ~1 |
| 6 | Per-row change sequence for the page feed | task commit: 1,006 rows, 6.7 ms CPU at 1k; 20,106 rows, 1.79 MB, 103 ms and a 135 MB footprint at 20k → only the changed rows | ~200 task commits/day | 1.3 s / 21 s and ~95 MB | A `change_seq` column stamped by the existing counter triggers, indexed; the feed reads `WHERE change_seq > ?` (schema, both cores) | medium-high | 2-3 | AE1 at 20k with ≤ 10 rows per commit; write cost per upsert +≤ 5 %; mixed-version ledger tests | 0.7 (1k), ~57 (20k) |
| 7 | Page refresh by changed ids (L8) | 31 ms, 1,118 rows, 5.4 MB values, 1.39 MB body per task event at 1k; 58 ms at 20k → one task's rows | per task event with a visible page | ~1.3 s / ~3 s | The page asks for the changed ids the event names | medium | 2 | page state equal to a full refresh after every event in `qa ui` | 0.6 |
| 8 | Resident entries as split chunks | tarball 768 KB (0.30.0: 484 KB) → ~500 KB | per install | disk only | KTD6 variant V2 (esbuild splitting) | medium | 1 | channels code ≤ 0.5 MB, start modules within +2 | ~0 |
| 9 | Result-file sweep watermark (L4) | 3 ms at 1k, 77 ms at 20k on the first tick after a task change | ~100 ticks/day | 0.3 s / 7.7 s | A `completed_at` watermark | medium | 1 | U15's result-file tests | 0.15 |
| CI | Perf budgets as their own CI job | Node 24 leg 674 s, 169 s of it the budgets → ~505 s | per push | ~170 s of wall per CI run | Move the step to a parallel job (its own install and build) | low | 0.5 | `pnpm perf --check` still gates merges | dev time |

Top 3 to do: ranks 1, 2 and 5 (2.5 PR units, all low or medium risk). Rank 3 needs its profile first; rank 4 is worth it only when the live install has 10 or more jobs (the live report does not count jobs: one read-only `SELECT count(*) FROM jobs` decides it); rank 6 becomes worth it when a ledger passes about 5,000 tasks.

## Dropped, with numbers

| Item | Measured | Why dropped |
|---|---|---|
| PR10 idle-tick fast path | gate: idle tick at 1k ≥ `--version` + 40 ms. Wave 2, after #352, 7 runs, load 34: `--version` 45.8 ms, idle tick 77.1 / 75.2 / 156.4 ms at 0 / 1k / 20k, +29.4 ms. This pass, interleaved, load 7-12: `--version` 32.5 ms, idle tick 70.2 ms at 1k, +37.7 ms | still under the gate; at most ~10 s/day, high risk (score 2.5) |
| U20 bundled MCP server | start 111 → 68 ms, modules 332 → 3, footprint only 4-6 MB lower | the keep rule (10 MB) failed; the measured Mac runs 0 MCP processes now, so the gain is ~0 |
| L1 statement cache alone | 15 µs per prepare; 45 prepares per idle tick at 1k (0.7 ms), 545 at 20k with 50 jobs (8 ms) | folded into rank 4 |
| `status` opens the ledger 3 times | 3 opens of 0.5-0.8 ms in a 49 ms command | ~2 ms × ~20/day |
| 65 schema reads on each open | the whole open is 0.5-0.8 ms | X10 stands |
| Listener heap beyond rank 5 | heap snapshot at 40 s: 13.7 MB self size; Node's internal undici (fetch) 0.77 MB source plus its code | a fetch-free Telegram client is a rewrite for ~1-2 MB |
| `isValidTimeZone` in the profiles (16-25 ms at 20k) | the first `Intl.DateTimeFormat` with a zone loads ICU data once per process (11.5 ms); later calls 0.03 ms | one-time cost |
| L3 forecast cache | not measurable under the isolation rule (mock feed) | stays later |
| L5 provider `raw` out of the row | after U12 the hot reads are narrow; disk only | needs a reader-version gate first (KD5) |
| L6 shorter MCP tool descriptions | `tools/list` 32,494 B (0.30.0: 32,187 B) | agent-facing contract on an opt-in path; owner decision |
| L7 OpenClaw schemas without typebox | OpenClaw tarball 186 KB | gateway start only; not testable without a gateway |
| L9 Python lazy `httpx` | 12 ms of a ~98 ms `import tidegap` | per Python start only; fold into any core-py PR |
| X3 WAL policy | live `queue.db-wal` 4,120,032 B = 1,000 frames | the auto-checkpoint bound holds |

Cleanups, no performance effect: `packages/cli/src/ui/summary.ts` keeps its own copy of the core's one-day slack (`FINISHED_SLACK_MS`); import the core constant. The page-server line of `apps/macos/scripts/sync-runtime.sh` said the server reads the page files on each request; since U13 it keeps the files it read at start. This PR corrects that line.

Not product code: the measured Mac keeps four `runtime/cli.bak-*` folders (146 MB) from manual updates, and its `runtime/cli` holds 67 MB in 8,418 files where a fresh 0.32.0 install holds 433 files plus the `better-sqlite3` build. A read-only listing of that folder's `node_modules` would show whether 0.30.0's provider SDKs were left behind by an in-place update.

## Appendix: every workload, 0.29.1 → 0.30.0 → 0.32.0

From the three full runs (`--runs 7`, one after another, load 6-60). One value means all three versions are equal. Wall is the median of 7 under the load of that run; use the interleaved numbers above for comparisons. Hook workloads are shell programs: the Node-only counts are `n/a` for them.

| Workload | rows | statements | rowBytes | programs | child processes | modules | log bytes | wall ms (median, 7 runs) |
|---|---|---|---|---|---|---|---|---|
| node-floor | 0 | 0 | 0 | 1 | 0 | 0 | n/a | 40.2 → 30.7 → 27.9 |
| cli-version | 0 | 0 | 0 | 1 | 0 | 287 → 1 → 1 | n/a | 158.7 → 34.8 → 30.8 |
| cli-status @0 | 195 | 41 → 32 → 32 | 2,064 | 1 | 0 | 287 → 4 → 4 | n/a | 191.9 → 61.6 → 46.4 |
| cli-status @1k | 295 | 41 → 32 → 32 | 36,554 | 1 | 0 | 287 → 4 → 4 | n/a | 193.6 → 59.2 → 46.1 |
| cli-status @20k | 2,295 | 41 → 32 → 32 | 736,736 | 1 | 0 | 287 → 4 → 4 | n/a | 205.1 → 76.4 → 65.7 |
| queue-list @0 | 65 | 12 → 9 → 12 | 688 | 1 | 0 | 287 → 4 → 4 | n/a | 160.8 → 56.5 → 48.6 |
| queue-list @1k | 1,065 → 1,065 → 139 | 12 → 9 → 13 | 5,392,388 → 5,392,388 → 84,946 | 1 | 0 | 287 → 4 → 4 | n/a | 199.8 → 83.5 → 53.1 |
| queue-list @20k | 20,115 → 20,115 → 1,139 | 12 → 9 → 13 | 107,891,069 → 107,891,069 → 435,077 | 1 | 0 | 287 → 4 → 4 | n/a | 669.7 → 455 → 78.8 |
| queue-list-json @0 | 65 | 12 → 9 → 9 | 688 | 1 | 0 | 287 → 4 → 4 | n/a | 174.3 → 54 → 44.9 |
| queue-list-json @1k | 1,065 | 12 → 9 → 9 | 5,392,388 | 1 | 0 | 287 → 4 → 4 | n/a | 217.1 → 78.3 → 67.9 |
| queue-list-json @20k | 20,115 | 12 → 9 → 9 | 107,891,069 | 1 | 0 | 287 → 4 → 4 | n/a | 697.6 → 432.9 → 423 |
| queue-show @1k | 1,070 → 1,070 → 70 | 13 → 10 → 10 | 5,399,738 → 5,399,738 → 8,038 | 1 | 0 | 287 → 4 → 4 | n/a | 176 → 84.9 → 44.1 |
| queue-show @20k | 20,120 → 20,120 → 70 | 13 → 10 → 10 | 107,898,419 → 107,898,419 → 8,038 | 1 | 0 | 287 → 4 → 4 | n/a | 632 → 413.5 → 47.5 |
| cli-plan | 0 | 0 | 0 | 1 | 0 | 287 → 4 → 4 | n/a | 189.6 → 55.5 → 44.7 |
| cli-grid | 0 | 0 | 0 | 1 | 0 | 287 → 4 → 4 | n/a | 196.1 → 54.3 → 44.9 |
| cli-usage | 0 | 0 | 0 | 1 | 0 | 287 → 4 → 4 | n/a | 178.6 → 53.4 → 44.5 |
| hook-unread @0 | 65 → 65 → 66 | 11 → 8 → 11 | 688 → 688 → 696 | 1 | 0 | 287 → 4 → 4 | n/a | 192.7 → 54.7 → 44.1 |
| hook-unread @1k | 155 → 155 → 66 | 11 → 8 → 11 | 563,358 → 563,358 → 696 | 1 | 0 | 287 → 4 → 4 | n/a | 187 → 76.7 → 44.1 |
| hook-unread @20k | 1,865 → 1,865 → 66 | 11 → 8 → 11 | 11,256,888 → 11,256,888 → 696 | 1 | 0 | 287 → 4 → 4 | n/a | 340.1 → 201.7 → 50 |
| hook-notices @0 | 66 | 14 → 11 → 11 | 712 | 1 | 0 | 287 → 4 → 4 | n/a | 243.8 → 57.7 → 45.9 |
| hook-notices @1k | 66 | 14 → 11 → 11 | 712 | 1 | 0 | 287 → 4 → 4 | n/a | 209.3 → 62 → 87.5 |
| hook-notices @20k | 66 | 14 → 11 → 11 | 712 | 1 | 0 | 287 → 4 → 4 | n/a | 241.3 → 55.7 → 47.5 |
| wrapper @0 | 65 | 12 → 9 → 12 | 688 | 5 | 0 | 574 → 5 → 4 | n/a | 470.1 → 218.2 → 74.1 |
| cron-guard-167b | n/a | n/a | n/a | 22 → 8 → 8 | n/a | n/a | n/a | 127.5 → 112.5 → 25 |
| cron-guard-5kb | n/a | n/a | n/a | 22 → 8 → 8 | n/a | n/a | n/a | 139.2 → 47 → 20.7 |
| cron-guard-200kb-heredoc | n/a | n/a | n/a | 22 → 8 → 8 | n/a | n/a | n/a | 291.4 → 71.6 → 69.9 |
| cron-guard-200kb | n/a | n/a | n/a | 22 → 8 → 8 | n/a | n/a | n/a | 791.3 → 67.2 → 65.8 |
| cron-guard-ask | n/a | n/a | n/a | 18 → 20 → 20 | n/a | n/a | n/a | 110.2 → 40.6 → 39.8 |
| cron-guard-bypass-167b | n/a | n/a | n/a | 4 | n/a | n/a | n/a | 28.9 → 10.3 → 9.7 |
| cron-guard-bypass-200kb | n/a | n/a | n/a | 4 | n/a | n/a | n/a | 40.6 → 20 → 18.7 |
| prompt-hint-plain | n/a | n/a | n/a | 6 | n/a | n/a | n/a | 31.1 → 13.8 → 12.6 |
| prompt-hint-5kb | n/a | n/a | n/a | 6 | n/a | n/a | n/a | 28.5 → 14.7 → 14.2 |
| prompt-hint-match | n/a | n/a | n/a | 6 | n/a | n/a | n/a | 22.4 → 12.4 → 12.1 |
| session-notice-idle | n/a | n/a | n/a | 4 | n/a | n/a | n/a | 20.9 → 10.5 → 9.8 |
| session-notice-active | 69 | 22 → 19 → 19 | 1,426 | 6 | 0 | 287 → 4 → 4 | n/a | 259.6 → 89.5 → 60.6 |
| session-wake-idle | n/a | n/a | n/a | 4 | n/a | n/a | n/a | 35.7 → 14.2 → 10.2 |
| session-start-startup @1k | 155 → 155 → 66 | 11 → 8 → 11 | 563,358 → 563,358 → 696 | 9 | 0 | 574 → 5 → 4 | n/a | 519.4 → 107.4 → 77.3 |
| session-start-resume @1k | 155 → 155 → 66 | 11 → 8 → 11 | 563,358 → 563,358 → 696 | 5 | 0 | 287 → 4 → 4 | n/a | 307.4 → 73.9 → 58.5 |
| session-capture-start-0 | n/a | n/a | n/a | 13 | n/a | n/a | n/a | 106.3 → 37.8 → 28 |
| session-capture-start-30 | n/a | n/a | n/a | 43 → 13 → 13 | n/a | n/a | n/a | 134.5 → 33.9 → 31 |
| session-capture-end | n/a | n/a | n/a | 6 | n/a | n/a | n/a | 27.1 → 20.2 → 17.2 |
| waiter | 73 → 73 → 75 | 21 → 18 → 19 | 1,082 → 1,082 → 1,114 | 16 → 23 → 23 | 13 → 21 → 21 | 288 → 5 → 5 | n/a | n/a → n/a → n/a |
| tick-idle @0 | 391 → 391 → 326 | 94 → 76 → 70 | 4,152 → 4,152 → 3,464 | 4 → 4 → 2 | 2 → 2 → 1 | 287 → 4 → 4 | 42 | 197.8 → 79.3 → 55.1 |
| tick-idle @1k | 2,641 → 691 → 330 | 94 → 76 → 70 | 10,873,777 → 107,622 → 3,518 | 4 → 4 → 2 | 2 → 2 → 1 | 287 → 4 → 4 | 42 | 265.5 → 88.7 → 60.7 |
| tick-idle @20k | 46,391 → 7,341 → 980 | 594 → 576 → 570 | 217,873,227 → 2,459,801 → 255,151 | 4 → 4 → 2 | 2 → 2 → 1 | 287 → 4 → 4 | 42 | 1236.8 → 174.9 → 119.2 |
| openclaw-sweep @0 | 0 | 9 → 9 → 8 | 688 | 1 | 0 | 2 | n/a | 58.7 → 60.4 → 47.5 |
| openclaw-sweep @1k | 2,150 → 200 → 0 | 9 → 9 → 8 | 21,670,958 → 138,648 → 17,933 | 1 | 0 | 2 | n/a | 136 → 61.7 → 49.1 |
| openclaw-sweep @20k | 43,550 → 4,500 → 300 | 259 → 259 → 258 | 433,999,820 → 3,172,968 → 601,616 | 1 | 0 | 2 | n/a | 1657.2 → 114.3 → 77.8 |
| tick-idle-channel @1k | 2,643 → 693 → 399 | 94 → 76 → 74 | 10,874,023 → 107,868 → 4,494 | 4 → 4 → 2 | 2 → 2 → 1 | 287 → 4 → 4 | 176 → 176 → 67 | 218.4 → 88.8 → 67.2 |
| mcp @0 | 65 | 13 → 10 → 13 | 688 | 1 | 0 | 441 → 331 → 332 | n/a | n/a → n/a → n/a |
| mcp @1k | 1,065 → 1,065 → 139 | 13 → 10 → 14 | 5,392,388 → 5,392,388 → 84,946 | 1 | 0 | 441 → 331 → 332 | n/a | n/a → n/a → n/a |
| mcp @20k | 20,265 → 20,265 → 1,289 | 113 → 110 → 114 | 108,244,451 → 108,244,451 → 788,459 | 1 | 0 | 441 → 331 → 332 | n/a | n/a → n/a → n/a |

| Workload | Metric: 0.29.1 → 0.30.0 → 0.32.0 |
|---|---|
| waiter-commits | metaCommitStatements 5 → 5 → 2; metaCommitRowBytes 346 → 346 → 32; taskCommitStatements 5 → 5 → 6; taskCommitRows 2 → 2 → 4 |
| mcp-schedule @0 | scheduleRows 2 → 2 → 3; scheduleMs 17 → 17.6 → 15.9; cancelAllRows 2; cancelAllMs 0.9 |
| mcp-schedule @1k | scheduleRows 1,002 → 1,002 → 3; scheduleMs 44.4 → 35 → 18.7; cancelAllRows 1,052 → 1,052 → 102; cancelAllMs 38.8 → 26.4 → 10.3 |
| mcp-schedule @20k | scheduleRows 20,052 → 20,052 → 3; scheduleMs 418.2 → 370.5 → 21.4; cancelAllRows 21,102 → 21,102 → 2,102; cancelAllMs 629.5 → 550.1 → 199.9 |
| ui @0 | startMs 204 → 103 → 103; listMs 8.4 → 5.2 → 4.5; detailMs n/a; rssMb 91.3 → 70 → 66 |
| ui @1k | startMs 205 → 103 → 104; listMs 43.1 → 32.6 → 39.6; detailMs 23.6 → 28.8 → 2.4; rssMb 113.1 → 102.6 → 66.1 |
| ui @20k | startMs 1,072 → 463 → 103; listMs 1169.2 → 771.3 → 38; detailMs 459.9 → 333.7 → 3.6; rssMb 390.6 → 394.1 → 65.3 |
| ui-commit @0 | moduleBytes 3,073,455 → 1,014,214 → 604,794; startRows 130; clientMetaRows 3 → 3 → 1; clientTaskRows 5 → 5 → 6; clientTaskRowBytes 1,547 → 1,547 → 359; commitCpuMs 0 → 3.3 → 0; footprintMb60s 52 → 33 → 28 |
| ui-commit @1k | moduleBytes 3,073,455 → 1,014,214 → 604,794; startRows 1,130 → 1,130 → 130; clientMetaRows 1,003 → 1,003 → 1; clientTaskRows 1,005 → 1,005 → 1,006; clientTaskRowBytes 5,393,247 → 5,393,247 → 88,519; commitCpuMs 36.7 → 46.7 → 6.7; footprintMb60s 134 → 108 → 36 |
| ui-commit @20k | moduleBytes 3,073,455 → 1,014,214 → 604,794; startRows 20,230 → 20,230 → 130; clientMetaRows 20,103 → 20,103 → 1; clientTaskRows 20,105 → 20,105 → 20,106; clientTaskRowBytes 107,909,969 → 107,909,969 → 1,785,300; commitCpuMs 516.7 → 630 → 103.3; footprintMb60s 588 → 546 → 135 |
| ui-app-poll @0 | summaryRows 65 → 65 → 66; summaryRowBytes 688 → 688 → 696; summaryMs 1.9 → 2.6 → 2.6; jobsStatements 1 → 1 → 2; jobsRows 0; jobsMs 1.5 → 1.6 → 2.2 |
| ui-app-poll @1k | summaryRows 1,235 → 1,235 → 411; summaryRowBytes 5,981,750 → 5,981,750 → 1,419,399; summaryMs 34 → 35.2 → 9.3; jobsStatements 1 → 1 → 2; jobsRows 0 → 0 → 1; jobsMs 1.5 → 2.4 → 1.7 |
| ui-app-poll @20k | summaryRows 23,715 → 23,715 → 2,511; summaryRowBytes 119,764,295 → 119,764,295 → 2,159,054; summaryMs 837.5 → 794.5 → 23.2; jobsStatements 251 → 251 → 252; jobsRows 450 → 450 → 451; jobsMs 25.9 → 32.6 → 32.9 |
| ui-page-refresh @0 | refreshRows 65; refreshRowBytes 688; refreshMs 2.4 → 4.2 → 3.2; detailRows 0; detailMs 0.3 → 0.4 → 0.5 |
| ui-page-refresh @1k | refreshRows 1,115 → 1,115 → 1,118; refreshRowBytes 5,409,633 → 5,409,633 → 5,409,657; refreshMs 34.8 → 41.2 → 31.4; detailRows 1,955 → 1,955 → 9; detailMs 41.1 → 48.4 → 2.3 |
| ui-page-refresh @20k | refreshRows 21,236 → 21,236 → 3,240; refreshRowBytes 108,284,027 → 108,284,027 → 6,392,977; refreshMs 598.9 → 707.4 → 58.2; detailRows 39,055 → 39,055 → 9; detailMs 923.3 → 976.8 → 1.4 |
| ui-static @0 | staticFileReads 29 → 29 → 0; staticBytes 447,386 → 447,386 → 146,018 |
| channels-idle | moduleBytes 3,073,455 → 1,014,214 → 473,074; heapUsedMb 18.2 → 15.1 → 11.5; footprintMb3s 52 → 30 → 26; footprintMb60s 51 → 31 → 32; cpuMs 30 → 50 → 40 |
| pack-core | tarballBytes 392,890 → 394,482 → 401,723 |
| pack-cli | tarballBytes 520,354 → 483,810 → 767,831; unpackedBytes 1,710,249 → 1,623,514 → 2,601,977; files 236 → 80 → 82 |
| pack-mcp | tarballBytes 36,803 → 36,800 → 37,761 |
| pack-openclaw | tarballBytes 182,552 → 183,233 → 186,220 |
| install-unpacked-cli | installPackages 3 → 10 → 2; installFiles 599 → 8,615 → 433; installBytes 4,903,811 → 46,215,501 → 5,637,742 |
| plugin-text | bytes 3,566 → 3,566 → 3,597 |
