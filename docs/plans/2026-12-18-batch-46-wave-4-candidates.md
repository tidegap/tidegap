---
title: Performance Wave 4 Candidates, Measured after Wave 3 (Batch 46) - Measuring Pass
type: perf
date: 2026-12-18
topic: batch-46-performance-wave-4-candidates
execution: docs
---

# Performance Wave 4 Candidates, Measured after Wave 3 (Batch 46)

One measuring pass after performance wave 3 (#361, #395), the redesigned page and the delivery mode: the 0.30.0 → 0.32.0 → main table from one harness, what wave 3 delivered, what grew since 0.32.0, the top cost per frequency class, and the ranked list for wave 4. It follows `2026-12-06-batch-46-wave-3-candidates.md` and keeps its shapes.

## Verdict

- Wave 3 delivered and every item is kept by its own rule: the app's summary poll reads 36.6 KB of row values instead of 1.42 MB at 1k (6.9 → 2.0 ms; 17.1 → 3.8 ms at 20k); the Bash guard starts 4 programs instead of 8 (15.0 → 10.0 ms); the channels heap is 10.9 MB.
- Nothing since 0.32.0 starts `node` with an empty queue. The new costs are small: the page's views (about 1.5 s a day at 1k), one more `ps` per `queue add` in a session (+3 ms), `tidegap status` +1 `sh` (+5 ms), the tick +2 file reads (15 µs), the CLI tarball +176 KB (+23 %). With the plugin and the delivery mode both on, four hooks run twice: about 12 s of wall a day.
- Do next (top 3, about 4 PR units): split the CI critical path (the scripts tests and the perf budgets as parallel jobs, Node 24 leg 949-1,221 s → about 700 s; 1 unit); one carrier per hook when the plugin and the delivery mode are both on (rank 1; 1 unit, only if installs run both); the page's views read only what they return (rank 3; 2 units).
- Do not do: the page server's `fs.watch` before an A/B of its poll interval (a 180 s profile shows no poll JavaScript; the harness has no 600 s window), split chunks, page refresh by changed ids, the result-file watermark, the `queue add` and `status` checks. Batched job reads (rank 2) stay conditional on 10 or more jobs; `change_seq` (rank 4) waits for a ledger of about 5,000 tasks.
- The product's remaining cost is small enough to stop optimising after these: at 1k the three largest daily costs are process-start floors (the tick, the prompt and Stop hooks, the Bash guard) with no ledger-dependent part, and with one job every product candidate except the two-carrier case saves about 2 s a day or less.

## Method

- Harness: `scripts/perf/run.mjs` at `main` (`2247afe9`: 0.32.0 plus wave 3, the redesigned page and the delivery mode) with `--target` on built worktrees of `v0.30.0` and `v0.32.0`, and on `main` itself, `--runs 7`, every workload. Apple M4 Pro, 14 cores, Node 26.8.2, macOS.
- The three full runs ran one after another (A 0.30.0, then B 0.32.0, then C main): the harness takes one target per run. Then the headline workloads ran interleaved (A, B, C per round, 7 rounds, `--runs 1` each, ledgers 1k and 20k); the wall numbers in the tables come from that window where a workload ran in it, marked (i).
- Load (1-minute): A 17 → 7.5, B 7.1 → 5.2, C 5.2 → 3.6; the interleaved window 3.3-5.1; the probes 4.5; the profile 4.3 → 2.9. Another test stream ran on the same Mac during the pass. Counts do not depend on load and are the claim; wall times are context, with the load beside them.
- Counts come from the harness JSON, never from terminal text. The page's view routes (`/api/view/...`) are new since 0.32.0: on 0.30.0 and 0.32.0 they answer 404, so their old values (0-1 statements, 21 bytes) are the 404, not a view.
- Extra probes, all with an isolated HOME (`scripts/qa/env.mjs`), `CLAUDE_CONFIG_DIR` inside it and the fake service manager: `queue add` inside a session (a `claude` parent with a capture file) and outside one, and `session-capture.sh start` with and without the delivery mode's `delivery` argument, on 0.32.0 and main, programs counted by the harness's PATH shims, 9 interleaved rounds; the tick's two delivery steps timed in-process; `--long --profile ui-commit` at 1k.
- The harness has no 600 s window for the page server: `--long` gives it memory marks at 60 and 180 s. The profile therefore covers 180 s with one SSE client.
- No live measurement of an installed copy in this pass.

## Did wave 3 deliver?

| Wave 3 item | Expected | Measured on main | Keep rule | Kept |
|---|---|---|---|---|
| Rank 1, summary poll reads only what it returns (#395) | ≤ 3 ms at 1k, ≤ 6 ms at 20k, ≤ 150 KB of row values at 1k | 2.0 ms at 1k, 3.8 ms at 20k (i, load 3-5; 0.32.0 in the same window: 6.9 / 17.1 ms). `summaryRowBytes` 1,416,655 → 36,585 at 1k, 2,141,110 → 445,999 at 20k; statements 22 → 27 (1k), 72 → 28 (20k) | body byte-identical (898 cases in #395, in CI on every push); `summaryRowBytes` at 1k ≤ 150 KB | yes |
| Rank 2, Bash guard in 4 programs (#361) | 4 programs, ~12 ms | programs 8 → 4 on `cron-guard-167b` (5 KB and 200 KB: 8 → 4; ask: 20 → 16); 15.0 → 10.0 ms (i) | programs ≤ 4; wall ≤ 15 ms in an interleaved window | yes |
| Rank 5, Latin-1-only bundles (#361) | channels heap −0.4 to −0.6 MB | channels `heapUsedMb` 11.5 → 10.9; footprint at 3 s 28 → 26 MB | the bundle test (in CI); `heapUsedMb` ≤ 11 | yes |

The guard's gain is 5 ms a call in this window, not the expected 13: 0.32.0's guard ran at 15 ms here, not at the 25 ms of the wave-3 window. Two guard paths got slower: the 200 KB bypass 18.1 → 21.9 ms and 2.7 → 6.2 MB RSS (full run), because one awk now holds the whole input. A 200 KB Bash command is rare.

## Headline: 0.30.0 → 0.32.0 → main

Counts from the full runs. Wall: median of 7, from the interleaved window (load 3.3-5.1) where marked (i), else from the full runs (load in Method). The full table is in the appendix.

| Frequency class | Workload | Count | Wall ms |
|---|---|---|---|
| Per app poll | summary with a cursor, 20k | rows 23,715 → 2,511 → 2,514; row values 119.6 MB → 2.14 MB → 0.45 MB | 518 → 17.1 → 3.8 (i) |
| Per app poll | summary with a cursor, 1k | row values 5.97 MB → 1.42 MB → 36.6 KB | 27.8 → 6.9 → 2.0 (i) |
| Per app poll | jobs, 20k with 50 jobs | statements 251 → 252 → 252 | 23.8 → 22.9 → 22.8 (i) |
| Per external commit | page server, meta-only commit, 20k, one client | rows 20,103 → 1 → 1 | — |
| Per external commit | page server, task commit, 20k, one client | row values 107.7 MB → 1.79 MB → 1.79 MB | CPU 480 → 70 → 87 (10 ms steps) |
| Per tick | idle tick, 1k | rows 691 → 330 → 330; programs 4 → 2 → 2; file reads 9 → 9 → 11 | 77.3 → 55.1 → 57.2 (i) |
| Per tick | idle tick, 20k | rows 7,341 → 980 → 980 | 150.7 → 112.9 → 112.5 (i) |
| Per OpenClaw sweep | one sweep, 20k with 50 jobs | rows 4,500 → 300 → 300; statements 259 → 258 → 258 | 104.9 → 72.2 → 72.5 (i); the sweep alone 12.5 → 12.2 (0.32.0 → main) |
| Per prompt | prompt-hint.sh; session-notice.sh, no marker | programs 6; 4. `node` starts 0 | 11.4 → 10.9 → 11.6 (i); 8.8 → 8.7 → 8.9 (i) |
| Per Stop | session-wake.sh, no marker | programs 4, `node` starts 0 | 8.7 → 8.8 → 8.7 (i) |
| Per Bash call | cron-guard.sh, 167-byte command | programs 8 → 8 → 4 | 15.7 → 15.0 → 10.0 (i) |
| Per session start | session-start.sh, new session, 1k | `node` starts 2 → 1 → 1; rows 155 → 66 → 66 | 99.0 → 68.1 → 68.4 (i) |
| Per session start | session-capture.sh start | programs 13 | 27.5 → 26.5 → 26.2 (i) |
| Per `/tidegap` command | plugin wrapper | `node` starts 2 → 1 → 1 | 98.2 → 66.1 → 63.2 |
| Per `tidegap status` | `cli-status`, 1k | child processes 0 → 0 → 1; file reads 5 → 5 → 9 | 53.3 → 45.3 → 50.3 (i) |
| Per `queue add` in a session | probe, 0.32.0 → main | `ps` 1 → 2 | 57 → 60 (load 4.5) |
| Page (new) | Journal, 1k | rows 1,993, row values 1.76 MB for a 403 KB body | 34.2 |
| Page (new) | status view (polled every 60 s while shown), 1k / 20k | statements 21; rows 119 / 1,169; row values 17.6 KB / 378 KB for a 1.45 KB body | 2.4 / 1.5 |
| Always-on memory | page server footprint at 60 s, 1k / 20k, one client | 111 → 38 → 39 MB / 553 → 137 → 139 MB; code loaded 1.01 → 0.60 → 0.94 MB | — |
| Always-on memory | channels daemon: heap, footprint at 3 s | 15.0 → 11.5 → 10.9 MB; 33 → 28 → 26 MB | — |
| Per install | CLI tarball; runtime folder | 483,810 → 767,831 → 944,335 B, files 80 → 82 → 104; runtime files 8,705 → 433 → 457, 46.5 → 5.6 → 6.3 MB | — |
| MCP (opt-in) | `check_queue_status`, 20k | reply 1,990,403 → 114,837 → 114,837 B | status 361 → 43.5 → 44 |

## What grew since 0.32.0

Each cost with its frequency. "Page shown 8 h a day" is an estimate (not in the Assumptions); the others are the wave-2 plan's Assumptions; Stops are an estimate of one per prompt.

| What | Count, 0.32.0 → main | Wall (load) | How often | Cost a day at 1k / 20k |
|---|---|---|---|---|
| Redesign: the shell polls status and usage every 60 s while shown | status: 21 statements, 119 rows, 17.6 KB of row values at 1k (1,169 rows, 378 KB at 20k) for a 1.45 KB body; usage: 1 statement | 2.4 + 0.9 ms at 1k; 1.5 + 0.9 at 20k (load 5) | 480/day (page shown 8 h) | 1.6 s / 1.2 s |
| Redesign: per task event the shown page refetches needs-you, status and the open view (Agenda by default) | 1k: 23 + 21 + 30 statements, 120 + 119 + 231 rows; 20k: 1,120 + 1,169 + 1,479 rows | 1.0 + 2.4 + 3.1 = 6.5 ms at 1k; 2.9 + 1.5 + 22.1 = 26.5 ms at 20k | ~67/day (200 task events, a third while shown) | 0.4 s / 1.8 s |
| Redesign: the Timeline view refreshes every 60 s while shown | 37 statements, 160 rows at 1k; 57 statements, 1,890 rows, 616 KB at 20k | 4.9 ms / 67.9 ms | only while the Timeline is shown | up to 2.4 s / 33 s (shown 8 h) |
| Redesign: Journal, Journal search, a task opened at its place | Journal 1,993 rows, 1.76 MB values at 1k; search at 20k 2,057 rows, 1.86 MB; newest-place 2,028 rows, 1.79 MB at 1k | 34 ms; 166 ms; 22.7 ms | per open or search | per action |
| Redesign: page boot and static files | boot 48 statements, 242 rows at 1k (1,540 at 20k); static 146 → 207 KB per load | 5.8 / 28.7 ms; static 2.7 → 3.9 ms | per page open | under 0.1 s |
| Redesign: page server code and memory | code loaded 604,794 → 942,012 B; footprint at 60 s 38 → 39 MB (1k), 137 → 139 MB (20k); RSS at 60 s 43 → 77 MB (1k) | start 102 → 105 ms | always (resident) | +1-2 MB footprint |
| Redesign: the page's jobs route, 20k with 50 jobs | 252 → 353 statements, 451 → 651 rows | 23.1 → 28.3 ms | per Jobs view | per action |
| Delivery mode, delivery only (plugin off): four hooks | the notice, wake and capture scripts are byte-identical to the plugin's: notice 4 programs, wake 4, capture start 13 (the probe: 15 with and without `delivery`), end 6; `node` starts 0 with no marker | 8.9, 8.7, 26.2-27.7, 16.1 ms | per prompt, Stop, start, end | no change against the plugin |
| Delivery mode, plugin and delivery both on | each of the four hooks runs twice (the CLI side still delivers each notice once) | +8.9 / +8.7 / +27.7 / +16.1 ms | 600 prompts, ~600 Stops, 40 starts, 40 ends | +12 s wall / same |
| Delivery lock | an O_EXCL file per session under `sessions/delivery`, held by the prompt hook's `queue notices --hook` and the waiter's rewake | not separable from the 44.4 → 45.1 ms `hook-notices` | per delivered notice | ~0 |
| `tidegap status`: the delivery report | +1 `sh` (`find-cli.sh`'s check), +4 file reads (settings, managed settings, manifest), +86 B of output | 45.3 → 50.3 ms (i) | ~20/day | 0.1 s |
| Capture start-time check | `queue add` in a session: `ps` 1 → 2 (`ps -o lstart=` of the captured pid); outside a session unchanged; `jobs add` and `queue notices` without `--hook` take the same path, the hooks and the waiter do not | 57 → 60 ms (load 4.5) | per `queue add` from a session | ~0.2 s |
| The tick's delivery steps (default ledger) | +2 file reads: the lock-dir sweep and the scripts manifest; the 5-file rewrite runs once per upgrade | manifest read 10 µs, empty lock sweep 5 µs (in-process); idle tick 55.1 → 57.2 ms at 1k and 112.9 → 112.5 at 20k (i), within the window's spread | 288/day | under 0.01 s |
| The tick's script refresh when nothing changed | the "current" path is the one manifest read above; with delivery never turned on, existence checks only | as above | 288/day | as above |
| CLI bundle and tarball | code loaded per CLI start 927,026 → 968,308 B (+4.5 %), modules 4; tarball +176,504 B (+23 %), unpacked 2.60 → 3.20 MB, files 82 → 104; runtime folder 433 → 457 files, 5.64 → 6.30 MB | `hook-unread` 42.0 → 42.1 ms (i): no start-time change | per install; every CLI start | disk only |

No path starts `node` with an empty queue: `session-notice.sh` and `session-wake.sh` are unchanged since 0.32.0 and exit before `find-cli.sh` when the session has no marker (`node` starts 0 on all three versions). `session-capture.sh start delivery` adds only builtins (`find-cli.sh` sourced, `tidegap_cli_found`); its no-CLI line is printed only when no CLI is found.

## Top cost per frequency class (main)

"1k" and "20k" are ledger sizes. Frequencies are the plan's Assumptions; Bash calls, Stops and page time are estimates (not in the Assumptions).

| Class | How often | Top cost now | Next |
|---|---|---|---|
| Per prompt | 600/day | prompt-hint.sh 11.6 ms, 6 programs; session-notice.sh 8.9 ms, 4 programs; no `node`; the two run in parallel; twice with both carriers on | rank 1 (both carriers); else the process-start floor |
| Per Stop | ~600/day (estimate) | session-wake.sh 8.7 ms, 4 programs, no `node`; twice with both carriers on | rank 1 |
| Per Bash call | ~1,000/day (estimate) | cron-guard.sh 10.0 ms (i), 4 programs | none: the floor of 4 programs is the bypass path's |
| Per session start | 40/day | session-start.sh 68 ms (i): one CLI start plus 9 programs; session-capture.sh 26 ms, 13 programs | none |
| Per session end | 40/day | session-capture.sh 16 ms, 6 programs | none |
| Per `/tidegap` command | 20/day | wrapper 63 ms: the command plus the version gate in sh | none (under 1 s/day) |
| Per tick | 288/day | 57.2 ms at 1k (i), 28 ms above `--version` (29.1 ms); 112.5 ms at 20k with 50 jobs | rank 2 at 10+ jobs |
| Per OpenClaw sweep | 1,440/day with a gateway | 0.6 ms at 1k; 12.2 ms at 20k, 258 statements, nearly all per-job reads | rank 2 |
| Per app poll | 1,440/day | summary 2.0 ms at 1k, 3.8 ms at 20k (i); jobs 22.8 ms at 20k with 50 jobs, 252 statements: now the largest per-poll cost at 20k | rank 2 |
| Per page shown | 480 polls/day (8 h, estimate) | status + usage 3.3 ms per 60 s at 1k; Timeline 4.9 ms per 60 s at 1k, 67.9 ms at 20k | rank 3 |
| Per external commit | ~1,150 meta + ~200 task/day | meta-only: 1 row. Task commit: the page server reads all fingerprints, 1,006 rows, ~10 ms CPU at 1k; 20,106 rows, 87 ms at 20k; then the shown page refetches 6.5 / 26.5 ms | ranks 3, 4 |
| Always-on memory and CPU | always | page server footprint 39 MB at 1k (139 MB at 20k), code 0.94 MB; channels heap 10.9 MB, footprint 26-42 MB. Page server with one SSE client, 1k, profiled: 18 ms of process time per 30 s from 60 to 180 s, 113 of the 123 ms after 10 s outside JavaScript (`(program)`); the 2 s `data_version` poll took no sample after 10 s | rank 5 (open) |
| Per install | per update | CLI tarball 944 KB, 104 files; runtime folder 2 packages, 457 files, 6.3 MB, plus the `better-sqlite3` build | none (disk only) |
| Per CI run | per push | critical path the Node 24 leg: 949 s (run at `7484fa7f`) and 1,221 s (run at `2247afe9`), against 674 s for 0.32.0. At `2247afe9`: the scripts `node --test` line (plugin hooks, the cron-guard differential under every awk) 511 s, perf budgets 231 s, CLI tests 196 s, install 82 s, `better-sqlite3` rebuild 57 s, core 30 s, typecheck 25 s. At `7484fa7f`: scripts 354 s, budgets 194 s | CI item |

The three largest daily costs at 1k: the idle tick (288 × 57 ms ≈ 16.5 s of wall, ~14 CPU-s), the prompt and Stop hooks (≈ 7 s for the parallel prompt pair plus 5.2 s for Stop, ≈ 12 s of wall; twice with both carriers on), and the Bash guard (≈ 10 s of wall). All three are process-start floors with no ledger-dependent part. Per push, the CI critical path (16-20 min) is the largest time cost of the project.

## Ranked wave 4 candidates

Score = CPU-seconds a day at 1k ÷ risk (low 1, medium 2, high 4), as in wave 3. The hooks are wall time of short processes and count as CPU here. Gains are estimates from the measured numbers and the Assumptions; "expected" values are not measured.

| Rank | Candidate | Today (measured) → Expected | How often | Gain/day 1k / 20k | Mechanism | Risk | Effort | Keep rule | Score |
|---|---|---|---|---|---|---|---|---|---|
| 1 | One carrier per hook when the plugin and the delivery mode are both on (new) | both on: each prompt runs `session-notice.sh` twice (+8.9 ms, 4 programs), each Stop `session-wake.sh` twice (+8.7 ms, 4 programs), each session start and end `session-capture.sh` twice (+27.7 ms, 15 programs; +16.1 ms, 6 programs) → the second copy exits on its first line (one `sh`, about 3 ms, not measured) | 600 prompts, ~600 Stops, 40 starts, 40 ends | ~8.5 s / same, only where both are on | The plugin's hook copies exit at once when the delivery mode's hooks are registered (a builtin file test on the delivery manifest); the delivery copies keep the work, so turning the plugin off changes nothing | medium | 1 | each notice and wake still comes once with both on, with the plugin only and with delivery only (the delivery tests); programs per prompt with both on ≤ 5 | ~4.2 (if both on) |
| 2 | Batched job reads (old rank 4; L2 with L1) | 50 jobs at 20k: app jobs poll 252 statements, 451 rows, 22.8 ms (i); OpenClaw sweep 258 statements, 12.2 ms; the page's jobs route 353 statements, 28.3 ms; 1 job: 2 statements, 1.3 ms → O(1) statements per sweep | 1,440 polls, 288 ticks, 1,440 sweeps | ~5 s at 5 jobs / ~53 s at 50 jobs | One read of all jobs and their tracked occurrences per sweep, then today's per-job rules in JS | medium | 2 | every job-sweep and floating-jobs test; the same sweep decisions on the 50-job fixture; `jobsStatements` ≤ 5 | 2.5 at 5 jobs; conditional on 10+ jobs |
| 3 | The page's views read only what they return (new) | status: 21 statements, 119 rows, 17.6 KB of values for a 1.45 KB body (378 KB at 20k); agenda 231 rows, 3.1 ms (1,479 rows, 22.1 ms at 20k); timeline 160 rows, 4.9 ms (1,890 rows, 616 KB, 67.9 ms at 20k); Journal 1,993 rows, 1.76 MB for a 403 KB body, 34 ms; newest task place 2,028 rows, 1.79 MB, 22.7 ms → each view's rows ≤ 2 × its items, like the summary poll after #395 | status 480/day, timeline 480/day while shown, ~67 task events while shown, Journal and task opens per action | ~2 s / ~30 s with the Timeline shown 8 h; Journal and task opens 23-34 → ~5 ms each | The #395 pattern per view: narrow columns for the candidates, full rows only for the items returned; first unit status, needs-you and agenda, second Journal, task place and timeline | low | 2 | each view's body byte-identical on the 0/1k/20k fixtures; per-view `RowBytes` budgets in `ui.json` | ~2 |
| 4 | Per-row change sequence for the page feed (old rank 6) | task commit with one client: 1,006 rows, 88.5 KB, ~10 ms CPU at 1k (10 ms steps); 20,106 rows, 1.79 MB, 87 ms and a 139 MB footprint at 20k → only the changed rows | ~200 task commits/day | ~2 s / ~17 s and ~100 MB | A `change_seq` column stamped by the existing counter triggers, indexed; the feed reads `WHERE change_seq > ?` (schema, both cores) | medium-high | 2-3 | AE1 at 20k with ≤ 10 rows per commit; write cost per upsert +≤ 5 %; mixed-version ledger tests | 0.7 (1k), ~6 (20k); when a ledger passes ~5,000 tasks |
| 5 | Page server change detection without the 2 s poll (old rank 3) | profile, one SSE client, 1k, 180 s: 18 ms of process time per 30 s from 60 to 180 s; 113 of the 123 ms after 10 s are `(program)` (native code and the profiler's own sampling), the poll's JavaScript took no sample after 10 s (6 ms in all, at start) → unknown | always, while a client is connected | open: ≤ 12 s (wave-3 estimate) | First an A/B of the poll interval (2 s against 30 s) on CPU over 600 s with `ps`; only if the 2 s poll is the cost, an `fs.watch` on the ledger's WAL with a 30 s safety poll | medium | 1 | events per commit unchanged (AE1); no missed commit with the watch disabled | open |
| CI | Split the CI critical path | Node 24 leg 949-1,221 s: the scripts `node --test` line 354-511 s, perf budgets 194-231 s, the rest ~480 s → about 700 s | per push | ~250-500 s of wall per CI run | The perf budgets and the scripts line each in a parallel job with its own install and build (~170 s each); under 600 s only if the scripts line splits too (the cron-guard differential on its own) | low | 1 | `pnpm perf --check` and every scripts test still gate merges; the same test count | dev time |

Top 3 to do: the CI split, rank 1 and rank 3 (about 4 PR units, low or medium risk). Rank 1 is worth it only if installs run the plugin and the delivery mode together. Rank 2 is worth it only when the install has 10 or more jobs (one read-only `SELECT count(*) FROM jobs` on the live ledger decides it). Rank 4 becomes worth it when a ledger passes about 5,000 tasks. Rank 5 needs its A/B first.

## Dropped, with numbers

| Item | Measured | Why dropped |
|---|---|---|
| Page refresh by changed ids (old rank 7, L8) | the redesign replaced the 31 ms, 1,118-row refresh: per task event the shown page refetches needs-you, status and the open view, 6.5 ms at 1k, 26.5 ms at 20k | ~67 events a day while shown: 0.4 s / 1.8 s; rank 3 cuts most of it |
| Resident entries as split chunks (old rank 8) | CLI tarball 944,335 B, 104 files; channels code 476,770 B; CLI start unchanged by +41 KB (`hook-unread` 42.0 → 42.1 ms (i)) | disk only, per install |
| Result-file sweep watermark (old rank 9, L4) | the tick's rows unchanged since 0.32.0 (330 at 1k, 980 at 20k); wave 3 measured 3 ms at 1k, 77 ms at 20k on the first tick after a task change | 0.3 s / 7.7 s |
| Idle-tick fast path (PR10) | idle tick 57.2 ms at 1k (i), 28 ms above `--version` (29.1 ms) | under the +40 ms gate |
| The second `ps` in `queue add` from a session | `ps` 1 → 2, 57 → 60 ms (load 4.5) | a few `queue add` a day: under 0.2 s |
| The delivery report in `tidegap status` | +1 `sh`, +4 file reads, 45.3 → 50.3 ms (i) | ~20 a day: 0.1 s |
| The tick's delivery steps | manifest read 10 µs, empty lock sweep 5 µs | 288 a day: under 0.01 s |
| The delivery lock | one O_EXCL file per delivered notice; `hook-notices` 44.4 → 45.1 ms, within the spread | ~0 |
| The shell's usage poll | 1 statement, 0.9 ms | 480 a day while shown: 0.4 s |
| The guard's 200 KB paths | bypass 18.1 → 21.9 ms and 2.7 → 6.2 MB RSS; heredoc 3.8 → 8.5 MB RSS (full run) | a 200 KB Bash command is rare; the 167-byte path gained 5 ms |

## Not measured, and why

- No live install: the pass may not touch the owner's install, so the jobs count (decides rank 2), whether the plugin and the delivery mode are both on (decides rank 1) and the live ledger size (decides rank 4) are unknown.
- No 600 s page server window: the harness's `--long` stops at 180 s, so rank 5 stays open. The profile's `(program)` share includes the profiler's own sampling and cannot be split further from it.
- The summary body's byte identity was not re-run here: #395's 898 cases run in CI on every push. The summary body itself grew (1,033 → 1,712 B at 1k) with the redesign's fields, by design.
- The second copy's cost under rank 1's mechanism (about 3 ms) is an estimate.
- `wrapper` and `cli-status` at 0 ran only in the full runs (the interleaved window used 1k and 20k).
- `main` moved to `cf857ed3` after the pass (#403, test stability): 12 lines in `commands/ui.ts` (the page server's start and stop handling) and 5 in `commands/tick.ts`, the rest tests. Those lines are not measured here.

## CI

Run at `2247afe9`: green, Node 24 leg 1,221 s; run at `7484fa7f` (failed in the Kiritimati unit tests, unrelated): Node 24 leg 949 s. For 0.32.0 it was 674 s. The growth is the scripts `node --test` line (the plugin-hook tests and the cron-guard differential against the 0.32.0 guard under every awk: 354-511 s) and the perf budgets (194-231 s against 169 s). The CI item in the ranked table splits them.

## Appendix: every workload, 0.30.0 → 0.32.0 → main

Counts from the full runs (`--runs 7`); one value where the three versions agree. Wall is the median of 7 in each full run, so its load differs per version (Method); the interleaved medians are in the tables above. "n/a" means the workload does not report that metric.

| Workload | rows | statements | rowBytes | programs | child processes | modules | log bytes | wall ms (median, 7 runs) |
|---|---|---|---|---|---|---|---|---|
| node-floor | 0 | 0 | 0 | 1 | 0 | 0 | n/a | 28.7 → 27.6 → 26.3 |
| cli-version | 0 | 0 | 0 | 1 | 0 | 1 | n/a | 30.4 → 29.9 → 28.5 |
| cli-status @0 | 195 | 32 | 2,064 | 1 | 0 → 0 → 1 | 4 | n/a | 56.6 → 48.4 → 48.8 |
| cli-status @1k | 295 | 32 | 35,754 | 1 | 0 → 0 → 1 | 4 | n/a | 59.4 → 47.8 → 49.4 |
| cli-status @20k | 2,295 | 32 | 720,736 | 1 | 0 → 0 → 1 | 4 | n/a | 72.6 → 58.8 → 66.9 |
| queue-list @0 | 65 | 9 → 12 → 12 | 688 | 1 | 0 | 4 | n/a | 57.4 → 46.7 → 45.5 |
| queue-list @1k | 1,065 → 139 → 139 | 9 → 13 → 13 | 5,384,388 → 84,386 → 84,386 | 1 | 0 | 4 | n/a | 77.2 → 48.9 → 56.6 |
| queue-list @20k | 20,115 → 1,139 → 1,139 | 9 → 13 → 13 | 107,731,069 → 426,917 → 426,917 | 1 | 0 | 4 | n/a | 441.4 → 67.9 → 77.9 |
| queue-list-json @0 | 65 | 9 | 688 | 1 | 0 | 4 | n/a | 54.4 → 43.4 → 46.3 |
| queue-list-json @1k | 1,065 | 9 | 5,384,388 | 1 | 0 | 4 | n/a | 75.8 → 65.3 → 69 |
| queue-list-json @20k | 20,115 | 9 | 107,731,069 | 1 | 0 | 4 | n/a | 442.7 → 404.9 → 403.4 |
| queue-show @1k | 1,070 → 70 → 70 | 10 | 5,391,732 → 8,032 → 8,032 | 1 | 0 | 4 | n/a | 86.7 → 44.6 → 43.6 |
| queue-show @20k | 20,120 → 70 → 70 | 10 | 107,738,413 → 8,032 → 8,032 | 1 | 0 | 4 | n/a | 420.6 → 44.4 → 44 |
| cli-plan | 0 | 0 | 0 | 1 | 0 | 4 | n/a | 53.8 → 43.8 → 42.6 |
| cli-grid | 0 | 0 | 0 | 1 | 0 | 4 | n/a | 54 → 42.9 → 42 |
| cli-usage | 0 | 0 | 0 | 1 | 0 | 4 | n/a | 52.4 → 42.7 → 41.5 |
| hook-unread @0 | 65 → 66 → 66 | 8 → 11 → 11 | 688 → 696 → 696 | 1 | 0 | 4 | n/a | 52.9 → 42.4 → 42 |
| hook-unread @1k | 155 → 66 → 66 | 8 → 11 → 11 | 562,638 → 696 → 696 | 1 | 0 | 4 | n/a | 57.7 → 42.9 → 42.5 |
| hook-unread @20k | 1,865 → 66 → 66 | 8 → 11 → 11 | 11,242,488 → 696 → 696 | 1 | 0 | 4 | n/a | 118.8 → 44.3 → 42.6 |
| hook-notices @0 | 66 | 11 | 712 | 1 | 0 | 4 | n/a | 108.2 → 44.8 → 44.6 |
| hook-notices @1k | 66 | 11 | 712 | 1 | 0 | 4 | n/a | 59.2 → 43.9 → 45.1 |
| hook-notices @20k | 66 | 11 | 712 | 1 | 0 | 4 | n/a | 55 → 44.4 → 44.4 |
| wrapper @0 | 65 | 9 → 12 → 12 | 688 | 5 | 0 | 5 → 4 → 4 | n/a | 98.2 → 66.1 → 63.2 |
| cron-guard-167b | n/a | n/a | n/a | 8 → 8 → 4 | n/a | n/a | n/a | 16.9 → 17 → 9.2 |
| cron-guard-5kb | n/a | n/a | n/a | 8 → 8 → 4 | n/a | n/a | n/a | 17.6 → 17.7 → 9.8 |
| cron-guard-200kb-heredoc | n/a | n/a | n/a | 8 → 8 → 4 | n/a | n/a | n/a | 68.9 → 69.4 → 38.3 |
| cron-guard-200kb | n/a | n/a | n/a | 8 → 8 → 4 | n/a | n/a | n/a | 66.8 → 63.5 → 26.8 |
| cron-guard-ask | n/a | n/a | n/a | 20 → 20 → 16 | n/a | n/a | n/a | 37.3 → 38.2 → 27.5 |
| cron-guard-bypass-167b | n/a | n/a | n/a | 4 | n/a | n/a | n/a | 11.5 → 9.8 → 9.2 |
| cron-guard-bypass-200kb | n/a | n/a | n/a | 4 | n/a | n/a | n/a | 19.3 → 18.1 → 21.9 |
| prompt-hint-plain | n/a | n/a | n/a | 6 | n/a | n/a | n/a | 14.2 → 12.7 → 11 |
| prompt-hint-5kb | n/a | n/a | n/a | 6 | n/a | n/a | n/a | 15.3 → 14.3 → 13 |
| prompt-hint-match | n/a | n/a | n/a | 6 | n/a | n/a | n/a | 12.8 → 12.9 → 11.2 |
| session-notice-idle | n/a | n/a | n/a | 4 | n/a | n/a | n/a | 9.9 → 9.9 → 8.7 |
| session-notice-active | 69 | 19 | 1,426 | 6 | 0 | 4 | n/a | 68.7 → 64.8 → 57 |
| session-wake-idle | n/a | n/a | n/a | 4 | n/a | n/a | n/a | 10.1 → 24.7 → 9.3 |
| session-start-startup @1k | 155 → 66 → 66 | 8 → 11 → 11 | 562,638 → 696 → 696 | 9 | 0 | 5 → 4 → 4 | n/a | 107.4 → 73.3 → 70.1 |
| session-start-resume @1k | 155 → 66 → 66 | 8 → 11 → 11 | 562,638 → 696 → 696 | 5 | 0 | 4 | n/a | 71.2 → 57.5 → 56.5 |
| session-capture-start-0 | n/a | n/a | n/a | 13 | n/a | n/a | n/a | 32.2 → 28.5 → 29.4 |
| session-capture-start-30 | n/a | n/a | n/a | 13 | n/a | n/a | n/a | 30.7 → 30.5 → 27.4 |
| session-capture-end | n/a | n/a | n/a | 6 | n/a | n/a | n/a | 17.4 → 18.9 → 16 |
| waiter | 73 → 75 → 75 | 18 → 19 → 19 | 1,082 → 1,114 → 1,114 | 23 | 21 | 5 | n/a | n/a |
| tick-idle @0 | 391 → 326 → 326 | 76 → 70 → 70 | 4,152 → 3,464 → 3,464 | 4 → 2 → 2 | 2 → 1 → 1 | 4 | 42 | 77 → 57.9 → 52.8 |
| tick-idle @1k | 691 → 330 → 330 | 76 → 70 → 70 | 105,222 → 3,518 → 3,518 | 4 → 2 → 2 | 2 → 1 → 1 | 4 | 42 | 81.6 → 59 → 57.5 |
| tick-idle @20k | 7,341 → 980 → 980 | 576 → 570 → 570 | 2,411,801 → 255,151 → 255,151 | 4 → 2 → 2 | 2 → 1 → 1 | 4 | 42 | 161.6 → 116.9 → 114.4 |
| openclaw-sweep @0 | 0 | 9 → 8 → 8 | 688 | 1 | 0 | 2 | n/a | 54.8 → 46.2 → 44.1 |
| openclaw-sweep @1k | 200 → 0 → 0 | 9 → 8 → 8 | 135,448 → 17,533 → 17,533 | 1 | 0 | 2 | n/a | 57.5 → 46.6 → 44.5 |
| openclaw-sweep @20k | 4,500 → 300 → 300 | 259 → 258 → 258 | 3,108,968 → 593,616 → 593,616 | 1 | 0 | 2 | n/a | 109.6 → 78.5 → 73 |
| tick-idle-channel @1k | 693 → 399 → 399 | 76 → 74 → 74 | 105,468 → 4,494 → 4,494 | 4 → 2 → 2 | 2 → 1 → 1 | 4 | 176 → 67 → 67 | 81.4 → 59.1 → 56.7 |
| mcp @0 | 65 | 10 → 13 → 13 | 688 | 1 | 0 | 331 → 332 → 334 | n/a | n/a |
| mcp @1k | 1,065 → 139 → 139 | 10 → 14 → 14 | 5,384,388 → 84,386 → 84,386 | 1 | 0 | 331 → 332 → 334 | n/a | n/a |
| mcp @20k | 20,265 → 1,289 → 1,289 | 110 → 114 → 114 | 108,084,051 → 779,899 → 779,899 | 1 | 0 | 331 → 332 → 334 | n/a | n/a |

| Workload | Metric: 0.30.0 → 0.32.0 → main |
|---|---|
| waiter-commits | metaCommitStatements 5 → 2 → 2; metaCommitRowBytes 346 → 32 → 32; taskCommitStatements 5 → 6 → 6; taskCommitRows 2 → 4 → 4 |
| mcp-schedule @0 | scheduleRows 2 → 3 → 3; scheduleMs 15.3 → 13.7 → 17.7; cancelAllRows 2; cancelAllMs 0.8 → 0.8 → 1.1 |
| mcp-schedule @1k | scheduleRows 1,002 → 3 → 3; scheduleMs 32.8 → 13.5 → 13.7; cancelAllRows 1,052 → 102 → 102; cancelAllMs 23.4 → 10.5 → 11.9 |
| mcp-schedule @20k | scheduleRows 20,052 → 3 → 3; scheduleMs 343.4 → 16.6 → 15.9; cancelAllRows 21,102 → 2,102 → 2,102; cancelAllMs 470.1 → 188.2 → 183.2 |
| ui @0 | startMs 105; listBytes 21 → 21 → 623; listMs 4.6 → 3.6 → 8.5; detailMs n/a; rssMb 69.6 → 65.5 → 72.8 |
| ui @1k | startMs 105 → 102 → 103; listBytes 21 → 21 → 402,997; listMs 2.6 → 2.6 → 49.4; detailMs 0.5 → 0.5 → 8.2; rssMb 101.6 → 65.3 → 74.1 |
| ui @20k | startMs 464 → 105 → 103; listBytes 21 → 21 → 431,029; listMs 2.6 → 2.7 → 68.3; detailMs 0.5 → 0.5 → 12; rssMb 395 → 65.4 → 73.4 |
| ui-commit @0 | moduleBytes 1,014,214 → 604,794 → 942,012; startRows 130; clientMetaRows 3 → 1 → 1; clientTaskRows 5 → 6 → 6; clientTaskRowBytes 1,547 → 359 → 359; commitCpuMs 0; footprintMb60s 36 → 29 → 35; rssMb60s 71.4 → 41 → 73.7 |
| ui-commit @1k | moduleBytes 1,014,214 → 604,794 → 942,012; startRows 1,130 → 130 → 130; clientMetaRows 1,003 → 1 → 1; clientTaskRows 1,005 → 1,006 → 1,006; clientTaskRowBytes 5,385,247 → 88,519 → 88,519; commitCpuMs 30 → 3.3 → 10; footprintMb60s 111 → 38 → 39; rssMb60s 114 → 43.3 → 77.4 |
| ui-commit @20k | moduleBytes 1,014,214 → 604,794 → 942,012; startRows 20,230 → 130 → 130; clientMetaRows 20,103 → 1 → 1; clientTaskRows 20,105 → 20,106 → 20,106; clientTaskRowBytes 107,749,969 → 1,785,300 → 1,785,300; commitCpuMs 480 → 70 → 86.7; footprintMb60s 553 → 137 → 139; rssMb60s 536.4 → 162.6 → 168.2 |
| ui-app-poll @0 | summaryStatements 24 → 22 → 26; summaryRows 65 → 66 → 67; summaryRowBytes 688 → 696 → 704; summaryMs 2.1 → 2.1 → 1.5; jobsStatements 1 → 2 → 2; jobsRows 0; jobsMs 1.4 |
| ui-app-poll @1k | summaryStatements 24 → 22 → 27; summaryRows 1,235 → 411 → 414; summaryRowBytes 5,972,390 → 1,416,655 → 36,585; summaryMs 28.6 → 7 → 2; jobsStatements 1 → 2 → 2; jobsRows 0 → 1 → 1; jobsMs 1.4 → 1.3 → 1.3 |
| ui-app-poll @20k | summaryStatements 74 → 72 → 28; summaryRows 23,715 → 2,511 → 2,514; summaryRowBytes 119,577,095 → 2,141,110 → 445,999; summaryMs 545 → 17.3 → 3.7; jobsStatements 251 → 252 → 252; jobsRows 450 → 451 → 451; jobsMs 23.7 → 21.8 → 22.4 |
| ui-page-refresh @0 | bootStatements 0 → 5 → 47; bootRows 0 → 0 → 69; bootRowBytes 0 → 0 → 720; bootBytes 105 → 105 → 12,944; bootMs 1 → 0.9 → 3.4 |
| ui-page-refresh @1k | bootStatements 0 → 5 → 48; bootRows 0 → 5 → 242; bootRowBytes 0 → 40 → 34,227; bootBytes 105 → 105 → 23,936; bootMs 1.1 → 1 → 5.8 |
| ui-page-refresh @20k | bootStatements 0 → 5 → 51; bootRows 0 → 5 → 1,540; bootRowBytes 0 → 40 → 439,853; bootBytes 105 → 105 → 29,491; bootMs 1 → 1 → 28.7 |
| ui-view-status @0 | statusStatements 0 → 1 → 21; statusRows 0 → 0 → 65; statusRowBytes 0 → 0 → 688; statusMs 0.3 → 0.3 → 3.1 |
| ui-view-status @1k | statusStatements 0 → 1 → 21; statusRows 0 → 1 → 119; statusRowBytes 0 → 8 → 17,589; statusMs 0.3 → 0.3 → 2.4 |
| ui-view-status @20k | statusStatements 0 → 1 → 21; statusRows 0 → 1 → 1,169; statusRowBytes 0 → 8 → 378,122; statusMs 0.3 → 0.3 → 1.5 |
| ui-view-needs-you @0 | needsYouStatements 0 → 1 → 23; needsYouRows 0 → 0 → 67; needsYouRowBytes 0 → 0 → 704; needsYouMs 0.4 → 0.3 → 1.1 |
| ui-view-needs-you @1k | needsYouStatements 0 → 1 → 23; needsYouRows 0 → 1 → 120; needsYouRowBytes 0 → 8 → 17,588; needsYouMs 0.3 → 0.3 → 1 |
| ui-view-needs-you @20k | needsYouStatements 0 → 1 → 23; needsYouRows 0 → 1 → 1,120; needsYouRowBytes 0 → 8 → 360,080; needsYouMs 0.3 → 0.4 → 2.9 |
| ui-view-agenda @0 | agendaStatements 0 → 1 → 29; agendaRows 0 → 0 → 67; agendaRowBytes 0 → 0 → 704; agendaMs 0.3 → 0.4 → 1.6 |
| ui-view-agenda @1k | agendaStatements 0 → 1 → 30; agendaRows 0 → 1 → 231; agendaRowBytes 0 → 8 → 34,098; agendaMs 0.3 → 0.3 → 3.1 |
| ui-view-agenda @20k | agendaStatements 0 → 1 → 33; agendaRows 0 → 1 → 1,479; agendaRowBytes 0 → 8 → 421,681; agendaMs 0.3 → 0.3 → 22.1 |
| ui-view-journal @0 | journalRows 0 → 0 → 1; journalRowBytes 0 → 0 → 16; journalBytes 21 → 21 → 623; journalMs 0.4 → 0.3 → 0.7; journalSearchRows 0 → 0 → 2; journalSearchMs 0.3 → 0.3 → 0.7 |
| ui-view-journal @1k | journalRows 0 → 1 → 1,993; journalRowBytes 0 → 8 → 1,758,027; journalBytes 21 → 21 → 402,992; journalMs 0.2 → 0.3 → 34.2; journalSearchRows 0 → 1 → 16; journalSearchMs 0.3 → 0.3 → 6.2 |
| ui-view-journal @20k | journalRows 0 → 1 → 3,657; journalRowBytes 0 → 8 → 1,926,158; journalBytes 21 → 21 → 431,024; journalMs 0.4 → 0.3 → 41; journalSearchRows 0 → 1 → 2,057; journalSearchMs 0.3 → 0.3 → 166.3 |
| ui-view-timeline @0 | timelineStatements 0 → 1 → 27; timelineRows 0 → 0 → 67; timelineRowBytes 0 → 0 → 704; timelineMs 0.3 → 0.3 → 1.8 |
| ui-view-timeline @1k | timelineStatements 0 → 1 → 37; timelineRows 0 → 1 → 160; timelineRowBytes 0 → 8 → 24,964; timelineMs 0.3 → 0.3 → 4.9 |
| ui-view-timeline @20k | timelineStatements 0 → 1 → 57; timelineRows 0 → 1 → 1,890; timelineRowBytes 0 → 8 → 616,052; timelineMs 0.3 → 0.3 → 67.9 |
| ui-view-task @0 | taskStatements 0; taskRows 0; taskRowBytes 0; taskMs 0 |
| ui-view-task @1k | taskStatements 0 → 1 → 20; taskRows 0 → 1 → 124; taskRowBytes 0 → 8 → 25,876; taskMs 0.5 → 0.3 → 1.2 |
| ui-view-task @20k | taskStatements 0 → 1 → 20; taskRows 0 → 1 → 1,124; taskRowBytes 0 → 8 → 368,370; taskMs 0.3 → 0.3 → 1.4 |
| ui-view-task-place @0 | placeNewestRows 0; placeNewestRowBytes 0; placeNewestMs 0; placeMiddleRows 0; placeMiddleMs 0 |
| ui-view-task-place @1k | placeNewestRows 0 → 1 → 2,028; placeNewestRowBytes 0 → 8 → 1,789,181; placeNewestMs 0.3 → 0.3 → 22.7; placeMiddleRows 0 → 1 → 1,193; placeMiddleMs 0.2 → 0.2 → 14.2 |
| ui-view-task-place @20k | placeNewestRows 0 → 1 → 4,581; placeNewestRowBytes 0 → 8 → 2,298,590; placeNewestMs 0.3 → 0.3 → 28.9; placeMiddleRows 0 → 1 → 3,075; placeMiddleMs 0.2 → 0.3 → 33.2 |
| ui-view-jobs @0 | jobsStatements 0 → 1 → 20; jobsRows 0 → 0 → 65; jobsMs 0.3 → 0.3 → 1.2; jobRouteStatements 1 → 2 → 2; jobRouteMs 1.5 → 1.4 → 1.6 |
| ui-view-jobs @1k | jobsStatements 0 → 1 → 20; jobsRows 0 → 1 → 118; jobsMs 0.3 → 0.3 → 1.1; jobRouteStatements 1 → 2 → 2; jobRouteMs 1.7 → 1.3 → 1.5 |
| ui-view-jobs @20k | jobsStatements 0 → 1 → 21; jobsRows 0 → 1 → 1,218; jobsMs 0.3 → 0.3 → 1.6; jobRouteStatements 251 → 252 → 353; jobRouteMs 25.9 → 23.1 → 28.3 |
| ui-view-job @0 | jobStatements 0 → 1 → 28; jobRows 0 → 1 → 101; jobMs 0.3 → 0.3 → 2.4; jobBigRows 0 → 1 → 34; jobBigMs 0.2 → 0.2 → 12.1 |
| ui-view-job @1k | jobStatements 0 → 1 → 28; jobRows 0 → 1 → 151; jobMs 0.3 → 0.3 → 2.6; jobBigRows 0 → 1 → 34; jobBigMs 0.3 → 0.2 → 13.5 |
| ui-view-job @20k | jobStatements 0 → 1 → 28; jobRows 0 → 1 → 1,151; jobMs 0.3 → 0.3 → 2.4; jobBigRows 0 → 1 → 34; jobBigMs 0.3 → 0.2 → 12.7 |
| ui-view-usage @0 | usageStatements 0 → 1 → 1; usageMs 0.3 → 0.2 → 0.8 |
| ui-view-usage @1k | usageStatements 0 → 1 → 1; usageMs 0.3 → 0.3 → 0.9 |
| ui-view-usage @20k | usageStatements 0 → 1 → 1; usageMs 0.3 → 0.3 → 0.9 |
| ui-static @0 | staticFileReads 29 → 0 → 0; staticBytes 447,386 → 146,018 → 207,351 |
| channels-idle | moduleBytes 1,014,214 → 473,074 → 476,770; heapUsedMb 15 → 11.5 → 10.9; footprintMb3s 33 → 28 → 26; footprintMb60s 46 → 42 → 42; cpuMs 30 |
| pack-core | tarballBytes 394,482 → 401,723 → 414,749 |
| pack-cli | tarballBytes 483,810 → 767,831 → 944,335; unpackedBytes 1,623,514 → 2,601,977 → 3,201,904; files 80 → 82 → 104 |
| pack-mcp | tarballBytes 36,800 → 37,761 → 38,345 |
| pack-openclaw | tarballBytes 183,233 → 186,220 → 187,181 |
| install-unpacked-cli | installPackages 10 → 2 → 2; installFiles 8,705 → 433 → 457; installBytes 46,478,985 → 5,637,742 → 6,304,597 |
| plugin-text | bytes 3,566 → 3,597 → 3,597 |
| hot-queries @0 | hotQueryScans 2 → 1 → 1; hotStatements 9 → 11 → 11 |
| hot-queries @1k | hotQueryScans 2 → 1 → 1; hotStatements 9 → 14 → 14 |
| hot-queries @20k | hotQueryScans 2 → 1 → 1; hotStatements 11 → 16 → 16 |
| mcp @0 | statements 10 → 13 → 13; rows 65; rowBytes 688; modules 331 → 332 → 334; checkQueueStatusBytes 44; statusMs 2.2 → 2.5 → 2.1; rssMbMax 78.1 → 78 → 80.3 |
| mcp @1k | statements 10 → 14 → 14; rows 1,065 → 139 → 139; rowBytes 5,384,388 → 84,386 → 84,386; modules 331 → 332 → 334; checkQueueStatusBytes 97,006 → 6,998 → 6,998; statusMs 21.4 → 6.9 → 6.4; rssMbMax 111.1 → 80.3 → 82.9 |
| mcp @20k | statements 110 → 114 → 114; rows 20,265 → 1,289 → 1,289; rowBytes 108,084,051 → 779,899 → 779,899; modules 331 → 332 → 334; checkQueueStatusBytes 1,990,403 → 114,837 → 114,837; statusMs 361.2 → 43.5 → 44; rssMbMax 413.8 → 90 → 92.9 |
