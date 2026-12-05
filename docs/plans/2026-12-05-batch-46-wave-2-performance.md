---
title: Performance of the Whole Product, Wave 2 on Node (Batch 46) - Plan
type: perf
date: 2026-12-05
topic: batch-46-performance-wave-2
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

# Performance of the Whole Product, Wave 2 on Node (Batch 46) - Plan

## Goal Capsule

- **Objective:** a user who keeps Tidegap running all day (the Mac app, the page server, the channels daemon, the tick, 30 or more agent sessions) pays less always-on CPU and memory for it, and no cost on the paths that run every minute grows with the size of the ledger. What a user or an agent sees stays the same, except the log change that R11 names and the owner approves.
- **Means:** the harness first gains counted workloads for the resident processes and an honest 0.30.0 baseline (KTD1); one schema foundation (a ledger change counter and one index, both cores) lands before its consumers (KTD2); every resident reader then reads only what changed and only the columns it uses (KTD3, KTD4); resident processes load only their own code (KTD6); the idle-tick fast path comes last, behind a gate and a differential proof (KTD8). After the last merge one measuring pass produces the ranked list for wave 3 (U25).
- **Authority:** this plan's Product Contract decides what; the Planning Contract decides how. Binding repo rules:
  - `CLAUDE.md` (the gate, generated files, hard rules, git conventions).
  - `docs/solutions/developer-experience/performance-gate-counts-not-time.md` (enforce counts and bytes, report time; probes must not change the process).
  - `docs/solutions/best-practices/status-filtered-reads-proven-superset.md` (every narrowed read proven a superset, with a mutation check and a stated slack).
  - `docs/solutions/best-practices/measure-the-installed-product-before-optimizing.md` (attribute by counts, measure the installed form, a negative claim needs a profile or a plan).
  - `docs/solutions/tooling-decisions/bundling-a-node-cli.md` (entry, packing, compile-cache and notices traps).
  - `docs/solutions/logic-errors/time-of-day-bugs-and-fake-time-sweeps.md` (fake time, quarter-hour fixtures, clock sweeps).
  - `docs/solutions/best-practices/shared-sqlite-ledger-migrations.md`, `docs/solutions/best-practices/loopback-web-ui-hardening.md`, `docs/solutions/best-practices/agent-facing-text-is-a-contract.md`, `docs/solutions/best-practices/wake-an-idle-session-from-a-stop-hook.md`, `docs/solutions/workflow-issues/public-repo-hygiene.md`, `docs/solutions/workflow-issues/generated-test-counts-merge-conflict.md`.
- **Owner decisions already taken (do not reopen):** Key Decisions KD1-KD7.
- **Execution profile:** 11 PRs, 25 units. PR1 (harness) merges first; PR3 (schema foundation) merges before every PR that reads the change counter. At most 3 work streams run at once, each in `.worktrees/<branch>` (see Sequencing). One Opus `ce-work` agent per PR; one `ce-code-review` pass per PR at the end. PR9 changes what a user sees and waits for the owner's yes before merge (OQ1). PR10 starts only if its gate measurement says so (KTD8).
- **Who ships:** each PR ends green, reviewed, with the `pnpm perf --compare scripts/perf/baseline/0.30.0.json` table for its workloads in its description. A work agent never merges, bumps a version, cuts a release or publishes. The orchestrator merges in the order of Sequencing, runs `pnpm qa ui` once on `main` after the last merge, and runs U25.
- **Stop conditions:** stop and report when:
  - A change needs a file outside its stream's file list, apart from `CHANGELOG.md` and generated files at the merge turn.
  - A schema change other than U6 and U7 would be needed.
  - A differential, superset or byte-identity test shows any output, ledger write or decision difference that its unit does not name.
  - A consumer of the change counter (U11, U15, U16, U24) has an input that neither the counter nor a per-run read covers.
  - The harness cannot measure a metric that a unit's acceptance names.
  - A test or QA step needs the real `HOME`, `~/.tidegap`, `~/.claude`, a running daemon, the owner's app or a live task.
  - A gate fails the same way twice.
  - Any work touches `.worktrees/spike-*` or `.worktrees/perf-bounded-lists`.

---

## Product Contract

### Summary

Wave 1 (0.30.0) made the short-lived processes cheap: a CLI start now costs 54 ms against a 28 ms `node -e 0`, the waiter and the cron guard are near free, and the idle tick reads 7,341 rows instead of 46,391 at 20,000 tasks. What is left is mostly in the processes that never exit. Measured on `main` today: the Mac app's summary poll (every 60 s) reads every finished task when it passes its cursor, 45 ms of CPU per poll at 1,000 tasks and about 1.1 s at 20,000; the page server re-reads every row and every column of the ledger on each commit by another process, 40 ms at 1,000 tasks and 590 ms at 20,000, and most of those commits (the tick's readiness meta, the channels heartbeat every ~100 s, the OpenClaw sweep) change no task at all; the hidden page of the Mac app downloads 1.41 MB on every task event; the channels daemon and the page server load the whole 1 MB CLI bundle. This plan removes those costs on Node, adds the measurements wave 1 lacked, takes every remaining smaller item that is worth its risk, and ends with a measuring pass that ranks the next one.

### Problem Frame

The owner decided on 2026-12-05, after the Node / Go / Rust bake-off, to stay on Node: "do all the optimizations, then measure the benchmarks again, then optimize again". The bake-off showed what a lean implementation of the same jobs costs: the resident channels daemon needs 2-6 MB and ≤ 0.01 CPU-s per 10 minutes natively against 39 MB and 0.22 CPU-s on Node; the page server 9-16 MB against 223 MB at 20,000 tasks, and 69-103 ms of CPU per external commit against 608 ms. The per-commit gain came from reading 6 columns instead of whole rows, not from the language (a Go port with the full-row read was not faster than Node). So the Node work is: read less (narrow, bounded, change-driven reads), load less (only the code a resident process runs), and do nothing while idle.

Numbers today come from `pnpm perf --runs 3` on `main` (b21097bf, 0.30.0 plus #337; #333 is treated as merged), Node 26.8.2, Apple M4 Pro, 1-minute load 5-11, and from the live-install measurement after 0.30.0. The summary-poll numbers come from a direct probe of `GET /api/summary` on the harness's seeded ledgers (no harness workload exists for it yet; U1 adds one). The owner's own ledger is 0.70 MB, probably under 1,000 tasks, so the 1,000-task column is closest to his use; 20,000 is the growth projection, and the ledger only grows.

### Key Decisions

- KD1. **Stay on Node** for every daemon in this wave; no Go, no Rust, no native helper binaries; the spike branches stay untouched. (session-settled: user-directed — chosen over a hybrid Go or Rust resident daemon after the side-by-side bake-off: the per-commit gain was the narrow read, available in Node.) Governs R1-R13.
- KD2. **Reliability over speed.** No silent partial path, no skipped safety check, no lost notification; the one-run-per-job SQL CAS stays; interrupted = failed; notifications on the final outcome only. A cache or a skip needs a stated invalidation rule and a test that a stale read cannot change a decision; a fast path needs a proof that it is a strict superset of the full path. (session-settled: user-directed — chosen over faster but partial paths in wave 1.) Governs R3, R4, R7, R8, R9.
- KD3. **`better-sqlite3` stays in the default install; the provider SDKs stay optional peers.** (session-settled: user-directed — chosen over wave 1's PR7 optional peer, which was dropped.) Governs R6, R10.
- KD4. **Core logic and schema changes land in both cores** with parity tests and a migration tested on ledgers created by 0.29.x and 0.30.0. The ledger is the signed audit trail: no row deletion, no retention, no `VACUUM` that rewrites history. (owner, settled in wave 1.) Governs R12.
- KD5. **Output identity.** `--json` output is complete and never stamped; plain-text output stays byte-identical unless a unit names the visible change with a "What a user sees" block, and such a PR waits for the owner's yes. (owner, settled.) Governs R4, R9, R11.
- KD6. **Surfaces.** The Claude Code plugin stays CLI-only and explains itself; jobs run on Node only; KD10 of the hosts program stands; plain text on Telegram; `.map` files stay in the OpenClaw tarball; the MCP server is opt-in without `npx`. (owner, settled.) Governs R9, R10.
- KD7. **Repo rules.** Feature PRs never bump versions; CHANGELOG under `[Unreleased]`; generated files only via generators; public repo hygiene; never touch the owner's real `~/.tidegap`, daemons or plugin cache in work or QA. (owner, settled.) Governs R1, R13.

### Requirements

**Measurement**

- R1. `pnpm perf` measures the resident processes with counted, load-independent metrics: the page server per external commit (a commit that changes only meta, and one that changes a task) at 0, 1,000 and 20,000 tasks, with and without a connected client; the page server's app-shaped poll (summary with a cursor, jobs) and page refresh; the channels daemon over a fixed window; the waiter under meta-only commits; an idle tick with a Telegram channel in a keyless EIA region. Counts: SQL statements, rows and bytes of row values returned, statements prepared, commits, child processes, code bytes loaded, bytes sent per event. Memory (RSS and physical footprint) and CPU are reported, never enforced.
- R2. A committed `scripts/perf/baseline/0.30.0.json` holds every workload, old and new, measured on a build of tag `v0.30.0` with the same harness; the measuring pass (R13) can run the same harness on any built tree (0.29.1, 0.30.0, `main`).

**Always-on page server and Mac app**

- R3. A commit by another process that changes no task, task event or job costs the page server and every waiting waiter no ledger read beyond one counter read. A commit that changes a task costs the page server one read of the six fingerprint columns, not whole rows. With no client connected, the page server neither polls nor holds a snapshot.
- R4. The summary poll, the task lists, the task detail and the jobs list read only the rows they return (plus ties at a limit edge), and every response body stays byte-identical to 0.30.0 on the same ledger. Static page files are read once and sent gzip-compressed to a client that accepts it.
- R5. The page refreshes nothing while it is hidden and refreshes once when it becomes visible again. The Mac app learns the runtime's version without starting a process whenever the runtime's `package.json` can be found, and falls back to `tidegap --version` otherwise.

**Resident memory and start-up**

- R6. `tidegap channels serve` and `tidegap ui`, started with the argv shapes the daemon units and the Mac app use, load only the code those commands run; every other argv loads the program as today. Every module top-level initialiser that costs 1 ms or more on a CLI start is deferred to first use, with output unchanged.

**Tick and OpenClaw**

- R7. Every read on the idle tick and the OpenClaw sweep returns only rows its caller can act on; pending providers are counted once per tick in SQL; the result-file sweep is skipped only when no task, event or job changed since a sweep that left nothing due; the attachment sweep runs at most hourly; the tick lock needs no `ps` child. The set of tasks each sweep acts on is unchanged.
- R8. An idle `tidegap tick --once` may answer without loading the program only when a full tick in the same state would change nothing but the readiness evidence, proven by a differential corpus; it then writes the same readiness evidence and prints the same bytes as a full tick.

**Hooks, waiter and MCP**

- R9. A new session and a `/tidegap` command start `node` once (the version gate reads `package.json` when it can); the session-start unread line is computed from counts and this session's rows only; the waiter's check reads only what changed. Every hook output stays byte-identical.
- R10. The MCP server's `cancel_all` and readiness line read only pending rows or counts; a bundled MCP server ships only if the measurement shows the gain (U20).

**Logs (owner gate)**

- R11. The tick prints the "no EIA API key" line once per UTC day per region instead of on every tick; `tick.log`, `ui-tick.log` and `channels.log` are kept under a size limit with one older generation. This is a visible change and waits for the owner's yes (OQ1).

**Schema**

- R12. The ledger gains a change counter (triggers on `tasks`, `task_events` and `jobs`) and the index `tasks(status, enqueued_at)` in both cores, created idempotently on open; the Python core creates the TypeScript names for its status and enqueue indexes on new ledgers; ledgers created by 0.29.x and 0.30.0 migrate and stay readable and writable by those versions.

**Next pass**

- R13. After the last merge, one measuring pass prints the 0.29.1 → 0.30.0 → wave-2 table from the same harness, repeats the live-install measurement with the method of the 0.30.0 measurement, and writes a ranked candidate list per frequency class to its own file.

### Acceptance Examples

- AE1. Covers R3. **Given** a page server on a 20,000-task ledger with one SSE client, **when** another process writes the channels heartbeat (meta only), **then** the server runs no statement on `tasks` and sends no event; **when** another process marks one task read, **then** the server runs one fingerprint read of six columns and sends one `tasks` event naming that task, as 0.30.0 does.
- AE2. Covers R4. **Given** the 20,000-task fixture and a cursor of one hour ago, **when** the app polls `GET /api/summary?since=<cursor>`, **then** the body is byte-identical to 0.30.0's and the server returns at most the open rows plus the rows completed since the cursor minus one day.
- AE3. Covers R5. **Given** the page loaded and then hidden, **when** three `tasks` events arrive, **then** the page makes no request; **when** it becomes visible, **then** it makes exactly one refresh.
- AE4. Covers R8. **Given** any ledger state of the U23 corpus at any of its clock times, **when** a full tick would write anything except the readiness evidence keys, start a process, send a message or print a line other than the tick line, **then** the fast-path predicate says "full".
- AE5. Covers R9. **Given** the plugin with a CLI installed by `npm install -g` (a symlink to `dist/index.js`), **when** a new session starts, **then** `node` starts once and the hook output is byte-identical to 0.30.0's; **given** a version-manager shim instead, **then** the hook falls back to `--version` and the output is the same.
- AE6. Covers R11. **Given** a keyless EIA region and a Telegram channel subscribed to `clean_window`, **when** 288 idle ticks run on one UTC day, **then** `tick.log` holds one EIA line for that day and 288 tick lines.

### Scope Boundaries

- No Go, Rust or native binary (KD1). No change to the spike worktrees.
- No ledger row deletion, retention, `VACUUM`, or `journal_size_limit` change (KD4, X3).
- No change to what a user or an agent reads, except R11 after the owner's yes: no description, trigger phrase, skill text or MCP tool description changes; the page's `limit=1000` finished list stays.
- No change to the 61 s wake floor or the 23-day waiter limit.
- `better-sqlite3` and the provider SDKs stay as they are (KD3).

#### Deferred to Follow-Up Work

The later items (Ranked candidates, "Later") are re-ranked by U25 from measured numbers. None becomes an issue before U25 has run.

### Assumptions

- Usage for ranking (estimates, owner's use): the Mac app runs all day (1,440 summary and jobs polls a day, one `--version` every 5 minutes); about 200 task events a day while the app's page is loaded; about 1,150 commits a day by other processes without OpenClaw (288 tick readiness writes, about 864 channels heartbeats) plus 1,440 with an OpenClaw gateway; 288 ticks; 40 new sessions; 20 `/tidegap` commands; 600 prompts; about 4 waiters.
- The lean-entry memory gain for the channels daemon (10-15 MB) is the Rust spike's estimate from a minimal Node daemon; U10 measures it.
- Claude Code runs the matching hooks of one event in parallel, so the per-prompt wall cost is the slower of the two prompt hooks, not their sum (Claude Code hooks documentation; not measured here).
- WKWebView reports `document.visibilityState = "hidden"` while the app's window is closed; the real app cannot run in QA, so the orchestrator checks it once on the owner's app after the release (U25).
- `node:sqlite` reports no per-statement scan counters; "rows" means rows returned to the process and "rowBytes" the bytes of the values returned.

### Ranked candidates

Score = CPU-seconds a day saved at 1,000 tasks under the Assumptions, divided by risk (low 1, medium 2, high 4). A memory-only item counts 1 point per MB of always-on memory saved. "Today" is `main` (harness or probe) unless marked live. Every candidate of the wave 1 plan's appendix and of the batch inputs that is not done has a row here.

| Rank | Candidate | Today | How often | Gain/day at 1k | Gain/day at 20k | Risk | Score | Decision |
|---|---|---|---|---|---|---|---|---|
| 1 | Summary poll with a cursor reads every finished row (new finding) | 45 ms CPU per poll at 1k, ~1,070 ms at 20k (7 / ~100 ms without the cursor) | 1,440/day (app) | ~58 s | ~1,450 s | low | 58 | do: U12 |
| 2 | Change feed re-lists whole rows on every external commit | 40 ms CPU per commit at 1k, 590 ms at 20k | ~1,150 commits/day | ~41 s | ~620 s | low | 41 | do: U8, U11 |
| 3 | Finished list and detail read every row, then slice in JS | list 61 / 1,584 ms; detail 30 / 397 ms | per task event with a page loaded (~200/day) | ~10 s | ~295 s | low | 10 | do: U12 |
| 4 | Hidden app page refetches on every task event | 1.41 MB + 3 requests per event; server ~70 ms at 1k | ~200/day | ≥ 14 s (server only) + 280 MB loopback | ≥ 320 s | low-medium | 7 | do: U4 |
| 5 | Channels daemon loads the whole CLI bundle | RSS 82.5 MB at 3 s, 51.2 MB at 60 s; live 49.2 MB RSS | always on | 10-15 MB (estimate) | same | medium | 6 | do: U10 |
| 6 | Bundle start-up above `--version` (what `status` 54 vs 31 ms is made of) | `status` 54 ms, `--version` 30.6, floor 28.2; live 0.08 / 0.03 s | ~1,000 CLI starts/day | ~5-10 s (estimate) | same | medium | 4 | do: U9 |
| 7 | Mac app starts `tidegap --version` every 5 minutes | 30.6 ms + 1 process | 288/day | ~9 s + 288 processes | same | medium | 4.4 | do: U5 |
| 8 | Commits that change no task wake every ledger watcher | after U11: ~4 / ~50 ms per commit; waiter check 0.5 / 5.6 ms × 4 | ~1,100/day (+1,440 OpenClaw) | ~7 s | ~80 s (+~150 s with OpenClaw) | medium | 3.5 | do: U6, U11, U15, U16 |
| 9 | Idle-tick fast path | idle tick 81 / 86 / 182 ms (0 / 1k / 20k) | 288/day | ~13 s | ~20 s after U14 | high | 3.3 | do last, gated: U23, U24 |
| 10 | Sweeps read rows they then drop (scheduled re-lists, pending providers per status, re-plan) | tick rows 691 / 7,341; OpenClaw rows 200 / 4,500, sweep 117 ms wall at 20k | 288 tick, 1,440 OpenClaw | ~2.3 s | ~82 s | low | 2.3 | do: U8, U14 |
| 11 | Page server polls and holds a full snapshot with no client | start 103 / 621 ms; RSS at start 102 / 394 MB (70 MB empty) | always on (`tidegap ui` without a page) | start rows → 0 | ~290 MB at start | low-medium | 2 | do: U11 |
| 12 | Version gate starts a second `node` (SessionStart, wrapper) | wrapper 95.1 ms (2 node starts) vs a command 54 ms; SessionStart 109.1 ms (2) | 40 + 20/day | ~1.8 s | same | low | 1.8 | do: U17 |
| 13 | Tick `ps` child for the lock, attachment sweep and result-file scan every tick | 2 children per tick; result scan 1-2 ms (1k), 27-90 ms (20k) | 288/day | ~1.6 s | ~16 s | low | 1.6 | do: U15 |
| 14 | MCP server start and memory | 107.5 ms, 331 modules (2.66 MB), 78 MB RSS idle | per opt-in session | ~45 ms per start, 10-20 MB per session (estimate) | same | medium | ~1 | do, keep only if measured: U20 |
| 15 | Waiter check reads whole due rows | 5.6 ms per check at 20k (target 2 ms missed in wave 1) | per counted commit × waiters | in rank 8 | ~5 s more | medium | 0.7 | do: U16 |
| 16 | Static page files: no gzip, read per request | 447 KB per page open (123 KB gzipped) | per page open | ~0.3 MB per open | same | low | 0.5 | do: U13 |
| 17 | Session-start unread read returns every unread row | rows 155 / 1,865; 55 / 161 ms (target 36 ms missed in wave 1) | 40/day | ~0.1 s | ~4 s | low | 0.1 | do: U8, U18 |
| 18 | MCP readiness line and `cancel_all` read every task | 21 / 411 ms, 20,265 rows at 20k | per MCP schedule or cancel | ~0.2 s | ~4 s | low | 0.2 | do: U19 |
| 19 | Newest-N and single-status lists sort in a temp B-tree | ~30 ms at 20k for the newest 20 (#333 follow-up) | per `/tidegap:check`, page lists | ~0 | ~0.5 s | low | 0 | do: U7 |
| 20 | Python `import tidegap` (`importlib.metadata`); duplicate Python index names | 72 ms import (25 ms metadata); two status and two enqueue indexes on shared ledgers | per Python start; every write | ~25 ms per import | same | low | 0 | do: U7 |
| 21 | EIA line on every tick; logs never rotated | 176 B per idle tick vs 67 B; live `tick.log` 1.65 MB | 288/day | log growth −62 %, files bounded | same | low (visible) | — | do, owner gate: U21, U22 |
| 22 | `pnpm perf --check` needs the npm registry | one workload (`install-unpacked-cli`) | per local run | dev time | — | low | — | do: U2 |
| L1 | Prepared-statement cache in `TaskStore` | 576 statements per idle tick at 20k with 50 jobs (76 empty); prepare cost not measured | per tick, per sweep | unknown | unknown | low-medium | — | later: U1 adds `prepares`; U25 re-ranks |
| L2 | Batched job-sweep reads | ~500 statements per tick at 50 jobs, ~0.7 ms per job per sweep | per tick, per sweep | ~0 (few jobs) | ~10 s at 50 jobs | medium | — | later: per-job state rules (floating-jobs lesson); U25 re-ranks with real job counts |
| L3 | Forecast cache across processes; memo per tick | 1 fetch per tick with a clean-window channel, 1 per dispatch | 288+/day | 0 for the owner (mock feed) | network only | medium | — | later: a receipt is signed with the fetched value; network cost not measurable under the isolation rule |
| L4 | Result-file sweep watermark by `completed_at` | after U15, scans only after a task change | per such tick | ~0 | ~5 s | medium | — | later: a time bound trades exactness that U15's counter keeps |
| L5 | Provider `raw` out of the hot row | 40 % of the row bytes at 2 KB results | every write | disk only after U8/U11/U12 | 3.4 MB per 1k new tasks | medium | — | later: a 0.30.x reader on the same ledger would print new rows without `raw` (`--json`, `--raw`), against KD5; needs a reader-version gate first |
| L6 | Trim MCP tool descriptions | 32,187 B `tools/list` | per opt-in MCP session | context only | — | medium | — | later: agent-facing contract, opt-in path; needs the owner and the cheap-model acceptance |
| L7 | OpenClaw schemas without typebox | 193 KB of a 764 KB bundle | per gateway start | ~0 | — | medium | — | later: the host may validate with TypeBox's own symbols; not testable without a gateway |
| L8 | Page refresh by changed ids instead of full lists | 1.41 MB per event for a visible page | per event | after U4/U12 small | — | medium | — | later: page state merge risk; U25 re-ranks |
| L9 | Python lazy `httpx` import | 12 ms of the import | per Python start | ~0 | — | low | — | later: with U25 |
| X1 | SessionStart from a state file without `node` | 109 ms per new session | 40/day | ~2 s | — | high | — | rejected: every writer of every version (OpenClaw plugin, Python, older CLIs) would have to update the file; one missed update loses the session-start line (KD2). U17 removes the second `node` start instead |
| X2 | One process for both prompt hooks | 17.1 + 14.5 ms live (31.6 ms) | 600/day | ~2 s CPU, no wall gain | — | medium | — | rejected: the hooks already run in parallel (Assumptions); the overlap case would need one merged output (agent-visible) |
| X3 | WAL checkpoint policy (`journal_size_limit`, `wal_checkpoint`) | live `queue.db-wal` 3.2 MB | — | ≤ 4 MB disk | — | low | — | rejected: the auto-checkpoint (1,000 pages ≈ 4 MB) bounds the WAL; 3.2 MB is its working size, not growth. U25 checks it stays ≤ 4.1 MB |
| X4 | Injectable waiter floor for the 85 s test file | 85.1 s on each Node leg | per CI run | dev time | — | medium | — | rejected: any injection point ships a way below the 61 s wake floor (hard rule); the TZ jobs already skip the file |
| X5 | ETag and `no-cache` for static files | 447 KB per page open | per open | ~0.1 MB more than U13 | — | low | — | rejected: conflicts with the `no-store` rule of `loopback-web-ui-hardening.md`; gzip gets most of the bytes |
| X6 | Timer tolerance, App Nap, longer app poll | 0.0 % CPU live | — | ~0 | — | — | — | rejected: no `Timer` exists, `Task.sleep` has leeway (scout C) |
| X7 | OpenClaw sweep on a worker thread | sweep blocks the host loop | 1,440/day | — | — | high | — | rejected: after U14 the block is ≤ 10 ms per minute |
| X8 | Channels heartbeat out of the ledger, or less often | ~864 commits/day | always | — | — | medium | — | rejected: readiness readers of every version read it from meta; U6 and U11 remove the fan-out it causes |
| X9 | One ledger open per full tick | 6 opens, ~4 ms per tick | 288/day | ~1 s | — | low | — | rejected: each step's own open isolates a busy-ledger error today; the fast path (U24) opens once |
| X10 | Skip the schema statements on open | ~1 ms per process | per start | ~1 s | — | low | — | rejected: below noise (wave 1 rejected the read-only open for the same reason) |
| X11 | Run the process-level test file on fewer Node legs | 85 s per leg | per CI run | runner time only | — | low | — | rejected: legs run in parallel, so no wall-time gain |
| X12 | Retention, row deletion, `VACUUM` | ledger grows | — | disk | — | — | — | rejected: audit trail (KD4) |
| X13 | MCP `npx` wrappers (34 × ~40 MB on the owner's Mac) | ~1.36 GB live | per pre-0.29 session | — | — | — | — | no code action: 0.29.0 ships no `.mcp.json`; they end when those sessions restart |

### Sources / Research

- Batch inputs (not in the repo): the wave 1 plan's appendix and Wave 2 notes (`docs/plans/2026-12-05-batch-46-performance.md`); scout findings A (CLI and hooks), B (daemons), C (app, packages, CI); the live footprint before and after 0.30.0; the Rust and Go spike reports and the bake-off.
- Measured for this plan on `main`: `pnpm perf --runs 3` (the table above), a kept trace of the idle tick and the OpenClaw sweep at 20,000 tasks (statement shapes: 12 `SELECT * FROM tasks WHERE status = ?`, 200 `jobs` reads, 200 job-occurrence reads and 100 single-task reads per sweep), and a direct probe of `GET /api/summary` with and without `since` at 1,000 and 20,000 tasks.
- Code verified:
  - Change feed: `packages/cli/src/ui/events.ts` (`snapshot()` = `store.list()`, every row and column; constructor snapshot before listen; `start()` from `server.ts` regardless of clients).
  - Summary: `packages/cli/src/ui/summary.ts` `buildSummary` (counts by `list({status}).length`; `unread` by `list({unread}).length`; with `since`, every completed and failed row, then a JS filter). The app sends `since` on every poll after the first (`APIClient.summary(since:)`, `AppModel` 60 s loop).
  - Lists and detail: `packages/cli/src/ui/api.ts` `listTasks` (one `list` per status, JS sort and slice; `limit` keeps the newest by `enqueuedAt` with a stable JS sort), detail children via `store.list().filter(parentTaskId)`; static files via `readFileSync` per request with `cache-control: no-store` (`server.ts`).
  - Store: `packages/core-ts/src/storage/sqlite.ts` (`TaskListFilter` with `parentTaskId`, `completedSince`, `newestFirst`, `limit`; `countByStatus`; `listResultFilesDue`; one existing trigger `task_events_retention`; no code enumerates `meta`).
  - Tick and OpenClaw: `Scheduler.tick` refreshes its cache with `list({ status: "scheduled" })` in the due sweep and the batch-candidate step (`scheduler.ts`); `pendingProvidersFromStore` lists 4 statuses per call (`readiness.ts`) and the CLI tick calls it 3-4 times (`tick.ts`); `replanSweep` reads every scheduled row (`quota.ts`); the lock start time comes from `ps -o lstart=` (`tick.ts`).
  - Channels daemon: `packages/cli/src/channels/listener.ts` imports `defaultDbPath` from `commands/tick.js`; the heartbeat writes meta every ~100 s (`serve.ts`).
  - CLI packaging: `packages/cli/scripts/bundle.mjs` (one esbuild bundle `dist/program.js`, 1.0 MB); `dist/index.js` thin entry routes only `--version`.
  - MCP: `listKnownTasks` reads the full ledger for `cancel_all` and for `ledgerReadiness`, which every schedule reply calls (`mcp-server/src/server.ts`).
  - Mac app: `ServerLauncher.currentVersion()` runs `--version`, called every 5 minutes by `Connection.restartIfRuntimeChanged`.
  - Hooks: `session-start.sh` runs the unread command and, for a new session, the old-CLI check through `--version`; the wrapper's gate is one CLI start.
  - Python: `core-py/src/tidegap/__init__.py` imports `importlib.metadata` at import; `scheduler.py` creates `idx_tasks_status` and `idx_tasks_enqueued_at`; no page server, readiness or pending-provider code exists in core-py.
  - Docs that name the logs: `apps/web/content/docs/01-install.md` (log files) and `03-cli.md` (the EIA line "once per process").

---

## Planning Contract

### Key Technical Decisions

- KTD1. **Counted resident workloads, sampled by a signal.** The Node preload (`scripts/perf/probes/node-preload.mjs`) appends one cumulative trace line on `SIGUSR2` as well as at exit, and gains `rowBytes` (bytes of returned values), `prepares` (statements prepared) and per-shape rows. A resident workload samples at the start and the end of a window and reports the difference, so a daemon is counted without stopping it. Memory and CPU are reported only (lesson: counts not time). `--target <dir>` runs the same workloads against another built tree, which gives the honest 0.30.0 baseline and the measuring pass's three columns.
- KTD2. **One change counter maintained by triggers, not by code.** `AFTER INSERT`, `AFTER UPDATE` and `AFTER DELETE` triggers on `tasks`, `task_events` and `jobs` run `UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'ledger_change_count'; INSERT INTO meta (key, value) SELECT 'ledger_change_count', 1 WHERE NOT EXISTS (SELECT 1 FROM meta WHERE key = 'ledger_change_count')`. (Corrected in U6: the first draft's `INSERT OR REPLACE` was unsafe, because a trigger's statements run under the conflict policy of the statement that fired it, so it failed inside an upsert and did nothing inside an `INSERT OR IGNORE`; this body never meets a conflict.) A trigger lives in the database file, so every writer of every version (0.29.x CLIs, the OpenClaw plugin, the Python core, a hand-written `UPDATE`) moves it; no code path can forget it. The syntax is a plain `UPDATE` and an `INSERT … SELECT … WHERE NOT EXISTS`, which every SQLite the Python core may link parses. Both cores set `PRAGMA temp_store = MEMORY`: a write to a table with a trigger keeps a statement journal inside a transaction, and on disk that is a temp file per statement. Meta writes do not move it. Both cores create the same trigger names and SQL (`CREATE TRIGGER IF NOT EXISTS`).
- KTD3. **A watcher reads the counter, then only what changed.** The page server, the waiter and the tick's result-file sweep keep `PRAGMA data_version` as the first gate; on a move they read `ledger_change_count` (one row) and the meta keys they use. Only a moved counter starts their ledger read. Each consumer lists every input of its decision (tables, meta keys, files, clock) in its PR; an input the counter does not cover is read on every run or gets a periodic full check (stop condition otherwise).
- KTD4. **Narrow and bounded reads keep the 0.30.0 JS code after the SQL.** As in wave 1: the SQL can only drop rows the JS would have dropped (ties at a limit edge included), each read has a superset test against the 0.30.0 path on mixed fixtures and a mutation check, and each response or output has a byte-identity test. A time bound carries the one-day slack of `status-filtered-reads-proven-superset.md`.
- KTD5. **Store helpers land once, in the foundation PR.** The narrow reads every later stream needs (`ledgerChangeCount`, `taskFingerprints`, `pendingProviderCounts`, `countUnread`, `listUnreadForSession`, `newestCutoff`) live in `sqlite.ts` and land in PR3, so no later stream edits `sqlite.ts`. Each helper has a parity test against the full read. They are TypeScript only: the Python core has no consumer of them (no page server, readiness or hook code).
- KTD6. **Resident processes get their own entry, chosen by measurement.** The thin `dist/index.js` routes exact argv shapes (`channels serve`, `channels serve --once`, and the `ui` argv the Mac app and `tidegap ui` use, with no `--help`) to a resident entry; any other argv imports the program as today. Variants: V1 a separate esbuild bundle per resident entry; V2 one esbuild build with code splitting (`dist/program.js` stays the program entry, shared chunks under `dist/chunks/`). Same harness, at least 7 runs each, same window. Guards: `dist/index.js` path, the subpath exports, `ui/` files, `better-sqlite3` through `createRequire`, the notices file, `pnpm pack` file list, `sync-runtime.sh` unchanged, routed and unrouted output identical. Winner: lowest channels-daemon footprint at 60 s and code bytes loaded; within 2 MB, the variant with the smaller tarball.
- KTD7. **The page waits while hidden; the server never decides for the page.** The page tracks `document.visibilityState`; a `tasks` event while hidden marks the view stale, and `visibilitychange` to visible runs one refresh. The SSE stream stays open (a few bytes per event). The server keeps sending events as today, so a client that ignores visibility (the Mac app's native code, other clients) is unaffected.
- KTD8. **The fast path is a predicate the full tick writes, proven by a differential corpus, and it starts only behind a gate.** The full tick stores in meta the state it saw (`ledger_change_count`, the earliest time any sweep would act with unchanged state, the env and config fingerprint, the wake-marker and attachment folder stamps, the runner snapshot, the CLI version). The fast path runs only when all are unchanged, now is before that earliest time, and the last full tick is under 60 minutes old; it then writes the same readiness evidence and prints the same bytes. U23's corpus proves the predicate says "full" whenever a full tick would do anything else, with a mutation check per trigger. PR10 starts only if, after PR4 and PR6, the idle tick at 1,000 tasks is still ≥ 30 ms above `--version`'s wall time + 10 ms; otherwise U25 records it as dropped with the number.
- KTD9. **Logs are rotated by the process that writes them, between its own writes.** Each writer (the tick at start, the tick daemon of the page's dispatcher per tick, the channels daemon per poll cycle) checks its own stdout file only when it is the default log file (same inode), and above 5 MiB copies it to `<name>.1` (replacing an older one) and truncates it in place. launchd and systemd open these files for append, so the truncation is safe for the open descriptor, and a single-threaded writer loses no line.
- KTD10. **The version is read from the package, not asked from a process, only where that is exactly what `--version` prints.** Since 0.30.0 the thin entry prints the `version` of `../package.json`; before it, commander printed the same field. The Mac app (U5) and the hooks (U17) read `<cli>/package.json` when the resolved CLI file is `<cli>/dist/index.js` and the package name is `@tidegap/cli`; a shim, a missing or malformed file, or another name falls back to `--version`.

### High-Level Technical Design

```mermaid
flowchart TB
  PR1[PR1 harness: resident workloads, --target, 0.30.0 baseline] --> PR3[PR3 schema: change counter, index, narrow store reads, both cores]
  PR1 --> PR4[PR4 start-up and resident entries]
  PR2[PR2 page waits while hidden; app version from package.json]
  PR3 --> PR5[PR5 page server reads]
  PR3 --> PR6[PR6 tick and OpenClaw reads, housekeeping]
  PR3 --> PR7[PR7 waiter and hooks]
  PR4 --> PR7
  PR3 --> PR8[PR8 MCP]
  PR4 --> PR9[PR9 logs, owner gate]
  PR6 --> PR9
  PR4 --> PR10[PR10 idle-tick fast path, gated]
  PR6 --> PR10
  PR9 --> PR10
  PR10 --> PR11[PR11 measuring pass and wave 3 list]
  PR5 --> PR11
  PR7 --> PR11
  PR8 --> PR11
  PR2 --> PR11
```

How a commit by another process reaches the page server after PR3 and PR5:

```mermaid
sequenceDiagram
  participant W as writer (tick, heartbeat, OpenClaw, CLI)
  participant DB as queue.db
  participant S as page server
  W->>DB: commit (meta only, or a task row: trigger bumps ledger_change_count)
  S->>DB: PRAGMA data_version (every 2 s, only while a client is connected)
  alt data_version moved
    S->>DB: read ledger_change_count
    alt counter moved
      S->>DB: SELECT task_id, status, read_at, scheduled_for, deadline, repeat FROM tasks
      S-->>S: diff fingerprints, send event tasks
    else counter unchanged
      S-->>S: nothing to do
    end
  end
```

### Sequencing

- PR1 merges first: every later acceptance number is printed by its workloads and lowers a budget file it creates. PR2 needs no harness number and runs beside PR1.
- PR3 (schema) merges before PR5, PR6, PR7, PR8 and PR10, which read the counter or the helpers.
- #333 (bounded lists) is merged before PR7 and PR8 start (both touch files it changes).
- At most 3 streams at once. Batch A: PR1, PR2. Batch B (PR1 merged): PR3, PR4 (and PR2 if still running). Batch C (PR3 merged): PR5, PR6, with PR4 still running. Batch D, as slots free: PR7 (after PR4 merged too), PR8, then PR9 (after PR4 and PR6 merged). Batch E: PR10 after PR9 merged and the KTD8 gate measurement. PR11 after the last merge.
- Merge order when several are ready: PR1, PR2, PR3, PR4, PR5, PR6, PR7, PR8, PR9 (after the owner's yes), PR10, PR11.
- Merge turn, serialized by the orchestrator: rebase on `main`; add the CHANGELOG entry under `[Unreleased]` with the harness before and after numbers; run `pnpm gen:tests` (and `pnpm gen:docs` when docs content changed); run the gate; the review pass; merge. Running streams never edit `CHANGELOG.md` or a generated file.

#### Stream file lists

No two streams that can run at the same time share a file. `CHANGELOG.md`, the README test-count markers, `apps/web/src/lib/tests.generated.ts`, `apps/web/src/lib/docs.generated.ts` and `apps/web/public/llms-full.txt` are touched only at the merge turn. Budgets: one file per area, each owned by the streams named here, in sequence.

| Stream | PR | Files |
|---|---|---|
| S1 | PR1 | `scripts/perf/run.mjs`, `workloads.mjs`, `report.mjs`, `seed.mjs`, `hot-queries.mjs`, `probes/node-preload.mjs`, `perf.test.mjs`, `README.md`, `drivers/ui-client.mjs` (new), `budgets/ui.json`, `budgets/channels.json`, `budgets/mcp.json`, `budgets/logs.json` (all new), `budgets/output.json` (MCP entries move to `mcp.json`), `baseline/0.30.0.json` (new), `fixtures/schema-0.30.0.sql` (new) |
| S2 | PR2 | `packages/cli/ui/state.js`, `packages/cli/ui/dom.js`, `packages/cli/test/ui-polling.test.ts`, `apps/macos/TidegapKit/Sources/TidegapKit/ServerLauncher.swift`, `apps/macos/TidegapKit/Tests/TidegapKitTests/ServerLauncherTests.swift`, `ConnectionTests.swift` |
| S3 | PR3 | `packages/core-ts/src/storage/sqlite.ts`, `packages/core-ts/test/storage-change-count.test.ts` (new), `storage-narrow-reads.test.ts` (new), `storage-indexes.test.ts`, `packages/core-py/src/tidegap/scheduler.py`, `packages/core-py/src/tidegap/__init__.py`, `packages/core-py/tests/test_change_count.py` (new), `test_indexes.py`, `test_version.py`, `scripts/perf/budgets/ledger.json`, `scripts/perf/hot-queries.mjs` |
| S4 | PR4 | `packages/cli/src/index.ts`, `packages/cli/src/entries/channels-serve.ts` and `ui-server.ts` (new), `packages/cli/scripts/bundle.mjs`, `packages/cli/package.json`, `packages/cli/src/channels/listener.ts`, `packages/cli/test/entry.test.ts`, `package-files.test.ts`, `channels-serve.test.ts`, `resident-entry.test.ts` (new), U9's files (restricted, see U9), `scripts/perf/budgets/cli-start.json`, `channels.json`, `packages.json` |
| S5 | PR5 | `packages/cli/src/ui/events.ts`, `server.ts`, `api.ts`, `summary.ts`, `jobs-api.ts`, `packages/cli/test/ui-server.test.ts`, `ui-summary.test.ts`, `ui-jobs-api.test.ts`, `ui-change-feed.test.ts` (new), `ui-static.test.ts` (new), `ui-api-identity.test.ts` (new), `docs/spec/ui-client-api.md` (only where it names headers), `scripts/perf/budgets/ui.json` |
| S6 | PR6 | `packages/core-ts/src/scheduler.ts`, `quota.ts`, `readiness.ts`, `packages/cli/src/commands/tick.ts`, `packages/cli/src/handoff/results.ts`, `packages/cli/src/jobs/attachments.ts`, `packages/core-ts/test/sweep-bounds.test.ts`, `readiness.test.ts`, `quota.test.ts`, `packages/cli/test/tick.test.ts`, `tick-attachments.test.ts`, `handoff-results.test.ts`, `tick-lock.test.ts` (new), `packages/openclaw-plugin/test/plugin.test.ts` (new cases only), `scripts/perf/budgets/ledger.json` |
| S7 | PR7 | `packages/cli/src/handoff/waiter.ts`, `packages/core-ts/src/handoff.ts`, `packages/claude-code-plugin/hooks/find-cli.sh`, `hooks/session-start.sh`, `packages/claude-code-plugin/scripts/tidegap`, `packages/cli/src/commands/queue.ts` (the `--unread --hook` path only), `packages/cli/test/handoff-wake.test.ts`, `queue.test.ts`, `scripts/plugin-hooks.test.mjs`, `scripts/perf/budgets/hooks.json`, `cli-start.json` |
| S8 | PR8 | `packages/mcp-server/src/server.ts`, `packages/mcp-server/package.json`, `packages/mcp-server/scripts/bundle.mjs` (new, U20 only), `packages/mcp-server/test/server.task-visibility.test.ts`, `server.smoke.test.ts`, `package-files.test.ts` (new), `pnpm-lock.yaml` (U20 only), `scripts/perf/budgets/mcp.json` |
| S9 | PR9 | `packages/cli/src/commands/tick.ts`, `packages/cli/src/logs/rotate.ts` (new), `packages/cli/src/channels/listener.ts`, `packages/cli/test/tick.test.ts`, `logs-rotate.test.ts` (new), `channels-serve.test.ts`, `apps/web/content/docs/01-install.md`, `03-cli.md`, `scripts/perf/budgets/logs.json` |
| S10 | PR10 | `packages/cli/src/index.ts`, `packages/cli/src/tick-fast.ts` (new), `packages/cli/src/commands/tick.ts`, `packages/core-ts/src/quota.ts`, `scheduler.ts`, `jobs.ts` (next-action times only), `packages/cli/package.json` (`files`), `packages/cli/test/tick-fast-path.test.ts` (new), `entry.test.ts`, `scripts/perf/budgets/ledger.json`, `cli-start.json` |
| S11 | PR11 | `docs/plans/<date>-batch-46-wave-3-candidates.md` (new) |

Files shared across streams, always in sequence: `tick.ts` (S6 → S9 → S10); `listener.ts`, `channels-serve.test.ts` (S4 → S9); `index.ts`, `packages/cli/package.json`, `entry.test.ts` (S4 → S10); `cli-start.json` (S4 → S7 → S10); `ledger.json`, `scheduler.ts`, `quota.ts` (S3 → S6 → S10, the core files S6 → S10); `tick.test.ts` (S6 → S9). `pnpm-lock.yaml` only in S8.

### System-Wide Impact

- **Ledger:** 9 triggers and one index on a file that 0.29.x and 0.30.0 processes keep open; each task, event or job write also upserts one meta row inside the same transaction. Creation runs once on the first open by a wave-2 process. A 0.30.0 reader ignores both.
- **Agents and users:** no output changes except PR9 (owner gate). The MCP server's replies stay byte-identical.
- **`qa ui`:** PR2 (page script), PR4 (`ui` entry), PR5 (page server) and PR9 (the dispatcher's tick log) touch the page or the page server. The orchestrator runs `pnpm qa ui` once on `main` after the last merge, alone.
- **Python core:** gets the triggers, the index, the TypeScript index names for new ledgers and a lazy `__version__` (PR3 only). A mixed-ledger test proves both cores open, read and write a ledger the other migrated.
- **Package shape:** PR4 changes the `@tidegap/cli` file list (resident entries or chunks); PR8 may change the `@tidegap/mcp` file list. Both keep `bin` paths.

### Risks

| Risk | Mitigation |
|---|---|
| A watcher skips a change the counter does not cover (a meta key, a file, the clock). | KTD3: each consumer lists its inputs in its PR; uncovered inputs are read every run or checked periodically; stop condition otherwise; differential tests with meta-only, task, event and job commits. |
| A trigger's SQL does not parse on an older SQLite and makes the ledger unreadable for that reader. | KTD2 uses only a plain `UPDATE` and an `INSERT … SELECT … WHERE NOT EXISTS`; U6 opens the migrated file with the oldest SQLite the CI legs and the Python job use, and with the 0.29.1 and 0.30.0 DDL. |
| A narrowed read changes a response byte (a tie at the limit edge, a field derived from a column not read). | KTD4: ties included by the cutoff read; full rows for every returned row; byte-identity tests against the 0.30.0 path on the 0, 1k and 20k fixtures. |
| The resident entry behaves differently from the program for a routed argv (exit code, signal, log line). | KTD6: only exact argv shapes are routed; `resident-entry.test.ts` runs each routed shape both ways on fixture homes and compares stdout, stderr, exit code and ledger writes. |
| The fast path skips work a full tick would do. | KTD8: gate, predicate with every trigger, differential corpus with a mutation check per trigger, a full tick at least hourly and after a version change. |
| WKWebView keeps the closed window "visible" and the app page still refetches. | KTD7 works in every browser; the orchestrator checks the real app once after the release (U25); if it stays visible, U25 lists a Swift-side hint as a candidate. |
| Log truncation loses a line from another writer. | KTD9: only the writing process truncates its own file, between its own writes. |

---

## Implementation Units

### Unit Index

| U-ID | Title | Key files | Depends on |
|---|---|---|---|
| U1 | Resident and app-shaped workloads, sampled counts | `scripts/perf/workloads.mjs`, `probes/node-preload.mjs` | none |
| U2 | `--target`, `--profile`, `--long`, `--offline` | `scripts/perf/run.mjs`, `report.mjs` | U1 |
| U3 | New budget areas, 0.30.0 baseline and schema fixture | `scripts/perf/budgets/*`, `baseline/0.30.0.json` | U1, U2 |
| U4 | Page waits while hidden | `packages/cli/ui/state.js` | none |
| U5 | Mac app version from `package.json` | `ServerLauncher.swift` | none |
| U6 | Ledger change counter, both cores | `sqlite.ts`, `scheduler.py` | PR1 |
| U7 | `(status, enqueued_at)` index; Python index names; lazy `__version__` | `sqlite.ts`, `scheduler.py`, `__init__.py` | PR1 |
| U8 | Narrow store reads for the later streams | `sqlite.ts` | U6 |
| U9 | Start-up attribution and lazy initialisers | U9's files | PR1 |
| U10 | Resident entries for `channels serve` and `ui` | `cli/src/index.ts`, `bundle.mjs` | PR1 |
| U11 | Change feed: counter-gated, narrow, only with a client | `ui/events.ts`, `ui/server.ts` | PR3 |
| U12 | Summary, lists, detail and jobs read only what they return | `ui/summary.ts`, `ui/api.ts`, `ui/jobs-api.ts` | PR3 |
| U13 | Static files from memory with gzip | `ui/server.ts` | PR1 |
| U14 | Sweeps read only rows they act on; pending providers counted once | `scheduler.ts`, `readiness.ts`, `quota.ts`, `tick.ts` | PR3 |
| U15 | Housekeeping skips; tick lock without `ps` | `tick.ts`, `handoff/results.ts`, `jobs/attachments.ts` | PR3 |
| U16 | Waiter: counter-gated narrow check | `handoff/waiter.ts`, `core handoff.ts` | PR3 |
| U17 | Version from `package.json` in the hooks and the wrapper | `find-cli.sh`, `session-start.sh`, `scripts/tidegap` | PR3, PR4 |
| U18 | Session-start unread line from counts | `commands/queue.ts` | PR3, PR4, #333 |
| U19 | MCP readiness line and `cancel_all` read only pending rows | `mcp-server/src/server.ts` | PR3, #333 |
| U20 | Bundled MCP server, kept only if measured | `mcp-server/package.json`, `scripts/bundle.mjs` | U19 |
| U21 | EIA line once per UTC day per region (owner gate) | `commands/tick.ts` | PR6 |
| U22 | Log rotation by size (owner gate) | `logs/rotate.ts`, `tick.ts`, `listener.ts` | PR4, PR6 |
| U23 | Fast-path predicate and differential corpus | `commands/tick.ts`, core next-action times | PR6, PR9, gate |
| U24 | Fast path in the thin entry | `cli/src/index.ts`, `tick-fast.ts` | U23 |
| U25 | Measuring pass and wave 3 list | `docs/plans/<date>-batch-46-wave-3-candidates.md` | all |

### PR1: `perf/harness-resident`

Waits on: nothing (merge only).

### U1. Resident and app-shaped workloads, sampled counts

- **Goal:** R1.
- **Files:** `scripts/perf/workloads.mjs`, `scripts/perf/probes/node-preload.mjs`, `scripts/perf/drivers/ui-client.mjs` (new), `scripts/perf/hot-queries.mjs` (per-shape rows), `scripts/perf/perf.test.mjs`, `scripts/perf/README.md`.
- **Approach:**
  - Preload (KTD1): a cumulative trace line on `SIGUSR2` and at exit; new metrics `rowBytes`, `prepares`, `commits` (a `COMMIT` or an auto-committed write), per-shape `rows` and `rowBytes` in the trace (for attribution), and `heapUsedMb` at each sample (reported).
  - `ui-commit` at 0 / 1k / 20k: start the page server; window 1 without a client: 3 meta-only commits and 3 task commits by another connection; window 2 with one SSE client: the same. Per commit type: statements, rows, rowBytes, events sent, bytes sent per event; start: rows, rowBytes, statements before the URL; reported: start ms, RSS and physical footprint (`footprint -p` on macOS) at 3 and 60 s (and 180 s with `--long`), CPU per commit.
  - `ui-app-poll`: what the Mac app does in a minute: `GET /api/summary?since=<cursor one hour ago>` and `GET /api/jobs`: rows, rowBytes, response bytes; reported CPU.
  - `ui-page-refresh`: the page's `refresh()` (pending list, finished list with `limit=1000`, status) and one detail: rows, rowBytes, response bytes.
  - `ui-static`: every static file with `accept-encoding: gzip`: bytes sent, file reads per request.
  - `channels-idle` becomes counted: start code bytes loaded, then a 60 s window (600 s with `--long`): statements, rows, commits, child processes, fetches; reported RSS, footprint and CPU at the marks.
  - `tick-idle-channel` at 1k: an idle tick with a paired Telegram channel subscribed to `clean_window` in `US-MIDA-PJM` without a key: `logBytes`, fetches.
  - `waiter-commits`: the existing waiter hold with 5 meta-only commits and 1 task commit by another connection: statements and rows after the first check.
  - `mcp-schedule` at 0 / 1k / 20k: one `schedule_task` reply (it carries the readiness line) and one `cancel_all` on a copy: rows, rowBytes.
- **Patterns:** the existing `pageServer()`, `channelsIdle()` and `waiter()` workloads; `createQaEnv`; `copyLedger` per run.
- **Test scenarios (`perf.test.mjs`):** a `SIGUSR2` sample of a scripted process gives the counts of the statements run before it, and the end line the rest; `rowBytes` of a scripted `SELECT 'abc', 5, x'0102'` is 3 + 8 + 2; `prepares` counts one per `prepare` call; the preload keeps `util.promisify.custom` (existing case) and adds no handler visible to the product when `TIDEGAP_PERF_TRACE` is unset; a workload never reads the real HOME (sentinel case extended to the new workloads).
- **Verification:** `node --test scripts/perf/perf.test.mjs`; `pnpm perf --only ui-commit,ui-app-poll,ui-page-refresh,ui-static,channels-idle,tick-idle-channel,waiter-commits,mcp-schedule --runs 3` prints every metric on `main`.
- **Rollback:** dev-only; revert.

### U2. `--target`, `--profile`, `--long`, `--offline`

- **Goal:** R2, and the attribution tool U9 and U25 use.
- **Files:** `scripts/perf/run.mjs`, `scripts/perf/report.mjs`, `scripts/perf/perf.test.mjs`, `scripts/perf/README.md`.
- **Approach:**
  - `--target <dir>`: take the CLI, plugin, MCP server and OpenClaw paths from another built checkout (a worktree of a tag under `.worktrees/`); every workload and probe stays from this checkout. The result file records the target's version and commit.
  - `--profile <ids>`: run each named workload once with `--cpu-prof` and print the top 15 functions and module top-levels by self time, with the profile path.
  - `--long`: the 600 s channels window and the 180 s page-server marks (report-only; never in CI).
  - `--offline`: skip workloads marked `network: true` (today `install-unpacked-cli`) and print `SKIP <id>: needs the network` lines; `--check --offline` prints `PASS (skipped: <ids>)`, never a bare `PASS`. CI keeps running them.
- **Test scenarios:** `--target` with a fake tree resolves its paths and records its version; `--check --offline` with a skipped budget prints the skip line and exits 0; without `--offline` a missing network fails as today; a wall metric is still never enforced.
- **Verification:** `node --test scripts/perf/perf.test.mjs`; `pnpm perf --target .worktrees/<v0.30.0 build> --only cli-version` runs.
- **Rollback:** revert.

### U3. New budget areas, 0.30.0 baseline and schema fixture

- **Goal:** R1, R2.
- **Files:** `scripts/perf/budgets/ui.json`, `channels.json`, `mcp.json`, `logs.json` (new), `scripts/perf/budgets/output.json` (MCP entries move to `mcp.json`), `scripts/perf/baseline/0.30.0.json` (new), `scripts/perf/fixtures/schema-0.30.0.sql` (new), `scripts/perf/README.md`.
- **Approach:** budgets for the new counted metrics at today's `main` values (no regression): `ui.json` (rows, rowBytes and statements per commit type, at start, per app poll, per refresh; bytes per static open), `channels.json` (code bytes at start, statements and commits per window), `mcp.json` (the moved MCP entries plus `mcp-schedule` rows), `logs.json` (`tick-idle-channel` `logBytes`). The baseline is `pnpm perf --runs 7 --label 0.30.0 --target <v0.30.0 build>` (a worktree of tag `v0.30.0` under `.worktrees/`, built, removed after). The fixture is the `.schema` of a ledger created by 0.30.0. CI time of the perf step grows by at most 90 s; the `--long` marks stay out of CI.
- **Test scenarios:** `pnpm perf --check` prints `PASS` on the branch; a budget file per area is edited by one stream only (README table).
- **Verification:** `pnpm perf --check`; the CI job is green.
- **Rollback:** revert.

### PR2: `perf/app-page`

Waits on: nothing (merge only). Merges after PR1.

### U4. Page waits while hidden

- **Goal:** R5 (AE3).
- **Files:** `packages/cli/ui/state.js`, `packages/cli/ui/dom.js` (only if the visibility helper lives next to `pollWhileShown`), `packages/cli/test/ui-polling.test.ts`.
- **Approach:** KTD7. A `tasks` event while hidden sets a stale flag; `visibilitychange` to visible runs `refresh()` once when the flag is set; a reconnect while hidden also only sets the flag. Nothing else in the page changes.
- **Before:** each `tasks` event: 3 requests, 1,413,951 B for the finished list (scout C, 1k and 20k), server 61 / 1,584 ms (harness `ui` list).
- **Acceptance:** test counts: 0 requests for events while hidden, exactly 1 refresh on becoming visible, unchanged behaviour while visible.
- **Test scenarios:** AE3; events while visible refresh as today; hidden → visible with no event in between makes no request; a reconnect while hidden then visible makes one refresh; the `pollWhileShown` timers keep their current gating.
- **Existing suites:** `ui-polling.test.ts`, `ui-grid-reload.test.ts`, `ui-server.test.ts`.
- **Verification:** `pnpm --filter @tidegap/cli test`; `pnpm qa ui` by the orchestrator after the last merge.
- **Rollback:** revert.

### U5. Mac app version from `package.json`

- **Goal:** R5.
- **Files:** `apps/macos/TidegapKit/Sources/TidegapKit/ServerLauncher.swift` (`currentVersion()`), `apps/macos/TidegapKit/Tests/TidegapKitTests/ServerLauncherTests.swift`, `ConnectionTests.swift` (the restart path, only if a fixture needs the new form).
- **Approach:** KTD10. Resolve the CLI file of the command the app would launch (runtime form `<node> <dir>/dist/index.js`, or a `tidegap` path followed through symlinks); when it ends in `/dist/index.js` and `<dir>/package.json` names `@tidegap/cli`, return its `version`; otherwise run `--version` as today (same timeout and pending-task rule). Not cached: each check reads the file, so a runtime update is seen at the next check, as today.
- **Before:** one `tidegap --version` process every 5 minutes: 288 a day, 30.6 ms each (113 ms on 0.29.1).
- **Acceptance:** a Swift Testing case with a fake clock counts 0 process starts per simulated hour in the runtime and symlink forms (12 today) and 12 in the shim form.
- **Test scenarios:** runtime form, symlink form, a shim (a script that is not `index.js`) falls back, a missing or malformed `package.json` falls back, another package name falls back, a version change between two checks triggers the same restart as today.
- **Existing suites:** `ServerLauncherTests.swift`, `ConnectionTests.swift`.
- **Verification:** `cd apps/macos/TidegapKit && swift test`.
- **Rollback:** revert; the app falls back to `--version` on any doubt anyway.

### PR3: `perf/ledger-change-counter`

Waits on: PR1 merged.

### U6. Ledger change counter, both cores

- **Goal:** R12, the input of R3, R7, R8, R9.
- **Files:** `packages/core-ts/src/storage/sqlite.ts` (schema statements beside `task_events_retention`), `packages/core-py/src/tidegap/scheduler.py` (same place), `packages/core-ts/test/storage-change-count.test.ts` (new), `packages/core-py/tests/test_change_count.py` (new), `scripts/perf/budgets/ledger.json`.
- **Approach:** KTD2. Nine triggers (`ledger_change_count_<table>_<op>`), the same SQL in both cores. `TaskStore.ledgerChangeCount()` (U8) reads the value, 0 when the key is absent.
- **Before:** every external commit, meta-only or not, costs the page server a full re-list and every waiter a full check.
- **Acceptance:** enforced: `tick-idle` statements and rows unchanged (the triggers run inside the writes); the counter exists after the first open of the 0.29.1 and 0.30.0 fixtures. Reported: insert and update time per task at 20k (within 5 % of today). (Result in U6: a store upsert with its event 0.127 → 0.143 ms at 20k, +13 %, accepted at review: about 10 µs per triggered statement, a tick dispatching 20 tasks +1.4 ms, cancelling 10,000 tasks +0.7 %. Without `temp_store = MEMORY` it was 0.31 ms.)
- **Test scenarios:**
  - TS: open the 0.29.1 and 0.30.0 fixtures plus 50 rows; the 9 triggers exist; every row and event is unchanged; reopen is a no-op; the 0.29.1 and 0.30.0 DDL re-run on the migrated file without error.
  - The counter moves once per row for an insert, update and delete on each of the three tables, from the store, from a raw `UPDATE` on another connection (the shape of an older writer) and inside a multi-row transaction; it does not move on `setMeta` or on any meta upsert; a write that changes nothing (`UPDATE ... WHERE 0`) does not move it.
  - The one-run-per-job CAS (`claimScheduled`) still refuses a second run with the triggers present (`jobs-store.test.ts`, `cross-process.test.ts` stay green).
  - Python: the same fixtures give the same trigger names and SQL (`sqlite_master`), the same counter moves from Python writes; a ledger migrated by TS opens and writes in Python and the other way (pattern of `test_mixed_ledger_receipts.py`).
- **Existing suites:** `storage.test.ts`, `storage-meta-if.test.ts`, `jobs-store.test.ts`, `cross-process.test.ts`, core-py `test_indexes.py`, `test_jobs_ledger.py`, `test_mixed_ledger_receipts.py`.
- **Verification:** `pnpm --filter @tidegap/core test`; `cd packages/core-py && .venv/bin/python -m pytest && .venv/bin/ruff check .`; `pnpm perf --check`.
- **Rollback:** revert; the triggers stay harmless in a ledger (`DROP TRIGGER` by hand is safe); no reader depends on them before PR5.

### U7. `(status, enqueued_at)` index; Python index names; lazy `__version__`

- **Goal:** R12; ranks 19 and 20.
- **Files:** `packages/core-ts/src/storage/sqlite.ts`, `packages/core-py/src/tidegap/scheduler.py`, `packages/core-py/src/tidegap/__init__.py`, `packages/core-ts/test/storage-indexes.test.ts`, `packages/core-py/tests/test_indexes.py`, `packages/core-py/tests/test_version.py`, `scripts/perf/hot-queries.mjs`, `scripts/perf/budgets/ledger.json`.
- **Approach:** `tasks_status_enqueued_idx ON tasks(status, enqueued_at)` in both cores. The Python core creates `tasks_status_idx` and `tasks_enqueued_idx` (the TypeScript names) instead of `idx_tasks_status` and `idx_tasks_enqueued_at`; it never drops the old ones (older Python readers would re-create them). `tidegap.__version__` becomes a module `__getattr__` that reads `importlib.metadata` on first access, with the same value and the same `PackageNotFoundError` fallback.
- **Before:** newest-20 finished read ~30 ms at 20k (#333 follow-up), plan with `USE TEMP B-TREE FOR ORDER BY`; `import tidegap` 72 ms (25 ms metadata).
- **Acceptance:** enforced: a new hot shape `newest-status` (single status, `ORDER BY enqueued_at`) has no temp B-tree and no `SCAN tasks` on the 20k fixture. Reported: newest-20 read ≤ 2 ms at 20k; `import tidegap` ≤ 50 ms. (Result in U7: `import tidegap` stays about 63 ms, because a dependency already imports `importlib.metadata`; the lazy `__version__` only skips the `tidegap` metadata read, so the test checks that read, not `sys.modules`.)
- **Test scenarios:** the index exists in both cores with the same columns; a Python-created new ledger has the TypeScript names and not the old ones; an old Python-created ledger keeps both; `tidegap.__version__` equals the installed version, `from tidegap import __version__` works, and importing `tidegap` does not read the `tidegap` metadata (`importlib.metadata` itself is already loaded by a dependency, so `sys.modules` cannot show it).
- **Existing suites:** `storage-indexes.test.ts`, `test_indexes.py`, `test_version.py`.
- **Verification:** as U6.
- **Rollback:** revert; extra indexes are harmless.

### U8. Narrow store reads for the later streams

- **Goal:** KTD5; the reads R3, R4, R7, R9 and R10 use.
- **Files:** `packages/core-ts/src/storage/sqlite.ts`, `packages/core-ts/test/storage-narrow-reads.test.ts` (new).
- **Approach:** new `TaskStore` methods, each documented with the full read it replaces:
  - `ledgerChangeCount(): number`.
  - `taskFingerprints(): Map<string, string>`: `task_id, status, read_at, scheduled_for, deadline, repeat`, building the same string `events.ts` builds from records (`|`-joined, empty for null).
  - `pendingProviderCounts(): Record<string, number>`: one statement over the pending statuses with `json_valid` and `json_type(...) = 'text'` guards that match `pendingProvidersFromStore`'s JS (invalid JSON skipped, a non-string provider ignored, `summarize.provider` counted only for `command`).
  - `countUnread(filter)`: `COUNT(*)` with the unread predicate of `list({ unread: true })`.
  - `listUnreadForSession(sessionId, limit)`: the rows the session-start line names, in the order it names them today.
  - `newestCutoff(statuses, n)`: the `enqueued_at` of the n-th newest row of those statuses, so a caller can read every row at or after it (ties included).
  - Every read keeps full rows for the rows it returns, except `taskFingerprints` and the counts.
- **Before / acceptance:** no consumer yet; parity is the acceptance.
- **Test scenarios:** on the 0, 1k-shaped and a mixed fixture (null, empty and odd values in every fingerprint column; bodies with invalid JSON, a numeric provider, `command` with and without `summarize`; ties on `enqueued_at`): each method equals the result of the full read plus the current JS on the same fixture; a mutation check per method (drop one status or one guard: the test fails).
- **Existing suites:** `storage.test.ts`, `sweep-bounds.test.ts`.
- **Verification:** `pnpm --filter @tidegap/core test`.
- **Rollback:** revert with its consumers.

### PR4: `perf/resident-entries`

Waits on: PR1 merged.

### U9. Start-up attribution and lazy initialisers

- **Goal:** R6 (second sentence); rank 6, and the brief's question "what `status` 0.08 s vs `--version` 0.03 s is made of".
- **Files:** `pnpm perf --profile cli-status,tick-idle,channels-idle,ui` names them. Allowed: files under `packages/cli/src/**` and `packages/core-ts/src/**` that no other stream running at the same time lists (not `ui/*`, `commands/tick.ts`, `scheduler.ts`, `quota.ts`, `readiness.ts`, `handoff.ts`, `storage/sqlite.ts`, `commands/queue.ts`, `handoff/waiter.ts`). A finding in a listed file goes to U25's list.
- **Approach:** profile `status` in the harness home and in a home with a paired Telegram channel and a region set (the live install's shape). In the PR, a table of the difference between `--version` and `status`: bundle compile and evaluation, ledger opens, statements, readiness probes, top-level initialisers. Defer each module top-level initialiser that costs ≥ 1 ms self time to first use (the `Intl` pattern of wave 1).
- **Before:** `status` 54 ms (0 tasks), 59.8 (1k), 73.5 (20k); `--version` 30.6; floor 28.2; live 0.08 / 0.03 s.
- **Acceptance:** reported: `status` at 0 tasks ≤ 45 ms; the profile shows no module top-level ≥ 1 ms self time on `status`. Enforced: no budget in `cli-start.json` rises.
- **Test scenarios:** for every command the harness runs, stdout, stderr and exit code byte-identical to 0.30.0 on the 0 and 1k fixtures; each deferred initialiser gives the same value on first and second use.
- **Existing suites:** the whole CLI suite, `entry.test.ts`.
- **Verification:** the gate; `pnpm qa cli`; `pnpm perf --check`.
- **Rollback:** revert.

### U10. Resident entries for `channels serve` and `ui`

- **Goal:** R6 (first sentence); ranks 5 and 11 (memory part).
- **Files:** `packages/cli/src/index.ts` (routing), `packages/cli/src/entries/channels-serve.ts` and `ui-server.ts` (new), `packages/cli/scripts/bundle.mjs`, `packages/cli/package.json` (`files`), `packages/cli/src/channels/listener.ts` (`defaultDbPath` from `@tidegap/core` instead of `commands/tick.js`), `packages/cli/test/entry.test.ts`, `package-files.test.ts`, `channels-serve.test.ts`, `resident-entry.test.ts` (new), `scripts/perf/budgets/cli-start.json`, `channels.json`, `packages.json`.
- **Approach:** KTD6, a measured comparison of V1 and V2 in the PR description (ce-optimize loop: build, `pnpm perf --only channels-idle,ui-commit,cli-status --runs 7`, guards, keep the winner, delete the loser). The routed shapes come from the daemon units (`platform/macos.ts`, `platform/linux.ts`) and the Mac app (`ServerLauncher.swift`: `ui --no-open` plus the options it passes); the entry reuses the commands' own action functions and option parsing, so defaults and errors match.
- **Before:** `channels-idle` RSS 82.5 MB at 3 s, 51.2 MB at 60 s, 1.0 MB of code; `ui` start 105 ms, RSS 69.6 MB (0 tasks); live: channels 49.2 MB RSS (33-40 MB footprint), UI 44.5 MB.
- **Acceptance:** enforced: `channels-idle` code bytes ≤ 600 KB (lower to the measured value); `ui-commit` start code bytes below the program's 1.0 MB (measured value); `packages.json` within its budget, or raised with the reason in the PR. Reported: `channels-idle` RSS at 60 s ≤ 40 MB and footprint at 600 s (`--long`) at least 10 MB below the 0.30.0 baseline.
- **Test scenarios:** each routed argv run through the entry and through the program on fixture homes (fake Telegram for `channels serve`, `--once` with and without a token; `ui` start, a request, SIGTERM): same stdout, stderr, exit code and ledger writes; any other argv (`channels serve --help`, `ui --help`, an unknown option) goes to the program; the `pnpm pack` file list holds the new files and the notices; `ui` finds `ui/` from the installed layout.
- **Existing suites:** `channels-serve.test.ts`, `ui-server.test.ts`, `entry.test.ts`, `package-files.test.ts`, `compat/test/shims.test.mjs`.
- **Verification:** the gate; `pnpm qa cli`; `pnpm qa channels`; `pnpm qa release`; `pnpm perf --check`.
- **Rollback:** revert in a patch release; the program path keeps working for every argv.

### PR5: `perf/ui-reads`

Waits on: PR3 merged.

### U11. Change feed: counter-gated, narrow, only with a client

- **Goal:** R3 (AE1); ranks 2, 8 (page part), 11.
- **Files:** `packages/cli/src/ui/events.ts`, `packages/cli/src/ui/server.ts`, `packages/cli/test/ui-change-feed.test.ts` (new), `ui-server.test.ts`, `scripts/perf/budgets/ui.json`.
- **Approach:** KTD3 and the sequence diagram. `TaskEvents` takes its baseline (version, counter, fingerprints, job prints) when the first subscriber arrives and starts polling then; with no subscriber it stops polling and drops the snapshot. A moved `data_version` with an unchanged counter costs one meta read. A moved counter reads `taskFingerprints()` and the job prints. The server's own writes keep calling `emit` (unchanged). The page refreshes on connect and reconnect today (`state.js`), so a baseline taken at subscribe time loses no change.
- **Inputs of the decision (list in the PR):** `tasks` columns of the fingerprint, `jobs.revision`; both covered by the counter.
- **Before:** per external commit 40 / 590 ms CPU (1k / 20k); start 103 / 621 ms; RSS at start 101.5 / 394.3 MB.
- **Acceptance (`ui-commit`):** enforced: meta-only commit: 0 statements on `tasks` and `jobs`, ≤ 2 statements; task commit at 20k: rows ≤ 20,050 and rowBytes ≤ the six-column size (lower to measured); no client: 0 statements in the window; start rows 0. Reported: CPU per task commit at 20k ≤ 60 ms; start at 20k ≤ 150 ms; RSS at start at 20k ≤ 110 MB.
- **Test scenarios:** AE1; events from a scripted mix of meta-only, task, event and job commits equal the 0.30.0 `TaskEvents` events (same ids, same order, same `jobs` flag) run side by side on two copies; a subscriber that leaves and comes back gets events only for changes after it came back, and the page's reconnect refresh covers the gap; a busy ledger during the counter read keeps the old version (retry next poll), as today.
- **Existing suites:** `ui-server.test.ts`, `ui-jobs-api.test.ts`, `jobs-tick.test.ts`, `queue-watch.test.ts`.
- **Verification:** CLI tests; `pnpm perf --check`; `pnpm qa ui` after the last merge.
- **Rollback:** revert.

### U12. Summary, lists, detail and jobs read only what they return

- **Goal:** R4 (AE2); ranks 1 and 3.
- **Files:** `packages/cli/src/ui/summary.ts`, `packages/cli/src/ui/api.ts`, `packages/cli/src/ui/jobs-api.ts`, `packages/cli/test/ui-summary.test.ts`, `ui-api-identity.test.ts` (new), `ui-jobs-api.test.ts`, `scripts/perf/budgets/ui.json`.
- **Approach:** KTD4.
  - Summary: counts from `countByStatus`, `unread` from `countUnread`, `next_run` from the scheduled and queued rows (unchanged read; they are open rows), `finished` from `list({ status: ["completed", "failed"], completedSince: since − 1 day })` and the same JS filter, sort and cap.
  - `listTasks` with `limit`: `newestCutoff(statuses, limit, filter)` with the request's `kind`, `unread` and `series` filter, then `list({ ...filter, status, enqueuedSince: cutoff })` (ties included) in today's listed order, then today's JS sort and slice (the cutoff is in SQLite's order, the slice in `localeCompare` order: the byte-identity tests cover mixed time renderings). Without `limit`: unchanged.
  - Detail children: `list({ parentTaskId })`.
  - `listSummary`'s job title lookup: one `getJob` per distinct job per request (a request-local map) instead of one per row.
  - Jobs list: measure first with `ui-app-poll`; change only a read that returns rows it drops.
- **Before:** summary with cursor 45 ms CPU at 1k, ~1,070 ms at 20k (probe); finished list 61 / 1,584 ms; detail 30 / 397 ms; `/api/jobs` 32 ms at 20k with 50 jobs.
- **Acceptance (`ui-app-poll`, `ui-page-refresh`):** enforced at 20k: summary rows ≤ open rows + rows completed since the slack bound (lower to measured, about 1,100 on the fixture); finished list rows ≤ 1,000 + ties + the cutoff read; detail rows ≤ 10. Reported: summary ≤ 10 ms at 1k and ≤ 60 ms at 20k; finished list ≤ 150 ms at 20k; detail ≤ 30 ms at 20k.
- **Test scenarios:** AE2; byte-identical JSON bodies against the 0.30.0 handlers on the 0, 1k and 20k fixtures for: summary with and without `since`, a `since` exactly at a completion time, a row stored with `+00:00`, a cap with ties at `SUMMARY_FINISHED_MAX`; `listTasks` with each status set, `limit` at a tie edge, `kind`, `unread`, `series`; a detail with children and a parent; a job title shown on many rows; mutation check per read.
- **Existing suites:** `ui-summary.test.ts`, `ui-server.test.ts`, `ui-detail-attempts.test.ts`, `ui-jobs-api.test.ts`, `ui-actions.test.ts`.
- **Verification:** CLI tests; `pnpm perf --check`; `pnpm qa ui` after the last merge.
- **Rollback:** revert.

### U13. Static files from memory with gzip

- **Goal:** R4 (second sentence); rank 16.
- **Files:** `packages/cli/src/ui/server.ts`, `packages/cli/test/ui-static.test.ts` (new), `docs/spec/ui-client-api.md` (only if it lists response headers), `scripts/perf/budgets/ui.json`.
- **Approach:** read each file of `STATIC_FILES` once, on first request, keep the bytes and a `zlib.gzipSync` copy; send the gzip copy with `content-encoding: gzip` and `vary: accept-encoding` when the request accepts gzip. Headers otherwise unchanged (`no-store` stays, X5). A file missing at first request answers 404 as today.
- **Before:** 447 KB per page open, one `readFileSync` per request.
- **Acceptance (`ui-static`):** enforced: bytes per page open ≤ 130 KB with gzip; file reads per second request 0.
- **Test scenarios:** decompressed bytes equal the file; without `accept-encoding` the raw bytes; security headers on every response; HEAD and 405 unchanged; the extension origin still gets 403.
- **Existing suites:** `ui-server.test.ts`, `ui-embed.test.ts`.
- **Verification:** CLI tests; `pnpm perf --check`.
- **Rollback:** revert.

### PR6: `perf/tick-reads`

Waits on: PR3 merged.

### U14. Sweeps read only rows they act on; pending providers counted once

- **Goal:** R7; ranks 10 and the OpenClaw target missed in wave 1.
- **Files:** `packages/core-ts/src/scheduler.ts` (due sweep and batch-candidate refresh), `packages/core-ts/src/readiness.ts` (`pendingProvidersFromStore` uses `pendingProviderCounts` when the store has it), `packages/core-ts/src/quota.ts` (`replanSweep` prefilter), `packages/cli/src/commands/tick.ts` (one pending-provider read per tick, passed to its callers), `packages/core-ts/test/sweep-bounds.test.ts`, `readiness.test.ts`, `quota.test.ts`, `packages/openclaw-plugin/test/plugin.test.ts` (new cases), `scripts/perf/budgets/ledger.json`.
- **Approach:** KTD4 for each read the U1 trace shows returning rows its caller drops: the due sweep reads scheduled rows with `scheduled_for <= now` (a superset of `isDue`, with the slack rule for stored time forms), the batch step reads scheduled rows with a deadline more than 24 h away and only when a batch adapter exists, `replanSweep` adds the column conditions of its JS filter (`body_json`, `not_before`, `deadline` not null, `estimated_carbon_g_co2` null, `scheduled_for` differs from `not_before`). With a store, the due loop iterates the rows SQL returned and refreshes the cache for exactly those; the in-memory map is iterated only by a scheduler without a store. The table of old read, JS filter, statuses and new SQL goes in the PR.
- **Before:** `tick-idle` rows 391 / 691 / 7,341, statements 76 / 76 / 576; `openclaw-sweep` rows 0 / 200 / 4,500, 117.5 ms wall at 20k.
- **Acceptance:** enforced: `openclaw-sweep` 20k rows ≤ 1,200 and 1k ≤ 200; `tick-idle` 20k rows ≤ 3,000 and 1k ≤ 400 (lower each to measured); statements ≤ today. Reported: OpenClaw sweep part ≤ 10 ms at 20k.
- **Test scenarios (`sweep-bounds.test.ts`):** on the mixed fixture with `now` before, at and after due times, the tasks each sweep claims, reschedules or plans equal the 0.30.0 path; a row cached as scheduled and cancelled by another connection gets no claim attempt and no message (as 0.30.0, where the refresh removed it); a long-lived scheduler (OpenClaw) still sees a row another process made due; pending-provider counts equal the 0.30.0 function for every status and body shape; mutation check per read.
- **Existing suites:** `quota.test.ts`, `jobs-sweep.test.ts`, `readiness.test.ts`, `tick.test.ts` (core and CLI), `jobs-tick.test.ts`, `tick-claude-code.test.ts`, OpenClaw `plugin.test.ts`, `status.test.ts`.
- **Verification:** core, CLI and OpenClaw tests; `pnpm perf --check`; `pnpm qa cli`.
- **Rollback:** revert.

### U15. Housekeeping skips; tick lock without `ps`

- **Goal:** R7; ranks 8 (sweep part) and 13.
- **Files:** `packages/cli/src/commands/tick.ts`, `packages/cli/src/handoff/results.ts`, `packages/cli/src/jobs/attachments.ts`, `packages/cli/test/tick.test.ts`, `handoff-results.test.ts`, `tick-attachments.test.ts`, `tick-lock.test.ts` (new), `scripts/perf/budgets/ledger.json`.
- **Approach:**
  - Result-file sweep: skip when `ledger_change_count` equals meta `result_files_swept_count`, written after a sweep that left no due row; the due predicate reads only `tasks` and `task_events` (both covered). A sweep that left a row due (a busy ledger at `recordResultFile`) does not write the key, so the next tick sweeps again.
  - Attachment sweep: at most once per hour (meta `attachments_swept_at`); a folder past 30 days goes at most one hour later (named in the PR).
  - Tick lock start time: from `Date.now() − process.uptime() × 1000`, written in the same form as today; the check of another tick's lock keeps its `ps -o lstart=` read of that pid and its tolerance.
- **Before:** 2 child processes and 4 programs per idle tick; result scan 1-2 ms at 1k, 27-90 ms at 20k; attachment sweep 2.6 ms per 1,000 folders per tick.
- **Acceptance:** enforced: `tick-idle` programs 4 → 3 and child processes 2 → 1; result-file rows 0 on an unchanged counter. Reported: idle tick at 20k ≤ 130 ms.
- **Test scenarios:** a result file is written on the tick after its task completes, after a busy-ledger miss, and after a completion by the Python core (raw write); no sweep runs when only meta changed; the attachment sweep runs on the first tick, not on the next within the hour, and on the first after it; the lock start time from `uptime` matches `ps -o lstart=` of the same pid within the checker's tolerance (real child process, TZ swept as in the time-of-day lesson); a stale lock is still taken over after 60 s.
- **Existing suites:** `tick.test.ts`, `handoff-results.test.ts`, `tick-attachments.test.ts`, `job-attachments.test.ts`.
- **Verification:** CLI tests; `pnpm perf --check`.
- **Rollback:** revert.

### PR7: `perf/hooks-waiter-2`

Waits on: PR3, PR4 and #333 merged (PR4 first because this PR edits `cli-start.json` after it).

### U16. Waiter: counter-gated narrow check

- **Goal:** R9; ranks 8 (waiter part) and 15.
- **Files:** `packages/cli/src/handoff/waiter.ts`, `packages/core-ts/src/handoff.ts` (the due-result read keeps full rows only for rows it returns), `packages/cli/test/handoff-wake.test.ts`, `scripts/perf/budgets/hooks.json`.
- **Approach:** KTD3. The PR lists every input of the check (`tasks`, `task_events`, the meta keys it reads, the marker and capture files, the clock). A moved `data_version` with an unchanged counter re-reads only the meta keys and files; a time-only input (the notice age window) gets a full check every 100 s (today's worst case with the channels daemon running). The 61 s floor, the 23-day limit and the `ps` rules are unchanged.
- **Before:** 5.6 ms per check at 20k (target 2 ms missed in wave 1); a check per external commit, about 1,150 a day per waiter.
- **Acceptance (`waiter-commits`):** enforced: statements per meta-only commit ≤ 2; 0 multi-pid `ps` (unchanged). Reported: check at 20k ≤ 2 ms.
- **Test scenarios:** a wake fires for a task finished by another process, by the Python core (raw write) and by the tick, at the same poll as 0.30.0; meta-only commits cause no ledger read; a notice that ages out of the window ends the wait no later than 100 s after it would end today; every existing waiter case.
- **Existing suites:** `handoff-wake.test.ts`, `handoff-wake-ps.test.ts`, `handoff-wake-process.test.ts`, core `session-notices.test.ts`, `wake-marker-race.test.ts`.
- **Verification:** CLI and core tests; `pnpm perf --check`.
- **Rollback:** revert.

### U17. Version from `package.json` in the hooks and the wrapper

- **Goal:** R9 (AE5); rank 12.
- **Files:** `packages/claude-code-plugin/hooks/find-cli.sh` (new `tidegap_cli_version`), `packages/claude-code-plugin/hooks/session-start.sh`, `packages/claude-code-plugin/scripts/tidegap`, `scripts/plugin-hooks.test.mjs`, `scripts/perf/budgets/hooks.json` (`session-start-*`), `scripts/perf/budgets/cli-start.json` (`wrapper`).
- **Approach:** KTD10 in POSIX sh: follow the resolved `tidegap` path through `readlink` steps (no `realpath` dependency) or take the runtime path find-cli already knows; when the file is `<dir>/dist/index.js` and `<dir>/package.json` has `"name": "@tidegap/cli"`, read `"version"` with `sed`; else run `--version`. The update line and the wrapper's refusal line stay byte-identical.
- **Before:** wrapper 95.1 ms with 2 node starts (a command alone 54 ms); `session-start` (startup) 109.1 ms with 2 node starts.
- **Acceptance:** enforced: `session-start-startup` node starts 2 → 1, programs ≤ 11 (`hooks.json`); `wrapper` node starts 2 → 1 (`cli-start.json`). Reported: wrapper ≤ 65 ms; SessionStart ≤ 80 ms.
- **Test scenarios:** AE5 for the global symlink, a relative symlink chain, the runtime form, a shim, a missing and a malformed `package.json`, another package name; an old CLI below the minimum still prints the update line and the wrapper still refuses with the same line; paths with spaces.
- **Existing suites:** `scripts/plugin-hooks.test.mjs`, `scripts/qa/docs-drift-plugin.test.mjs`.
- **Verification:** `node --test scripts/plugin-hooks.test.mjs`; `pnpm perf --check`.
- **Rollback:** revert.

### U18. Session-start unread line from counts

- **Goal:** R9; rank 17 (the unread target missed in wave 1).
- **Files:** `packages/cli/src/commands/queue.ts` (the `--unread --hook` path only), `packages/cli/test/queue.test.ts`, `scripts/perf/budgets/cli-start.json` (`hook-unread` rows).
- **Approach:** the line's numbers come from `countUnread`, the named tasks from `listUnreadForSession(session)` without a limit (the block's count and the `rest` sum need every one of the session's tasks; the block itself names 10); the text, order and the 10-task cap are unchanged.
- **Before:** `hook-unread` rows 65 / 155 / 1,865; 51.7 / 55.3 / 161.2 ms.
- **Acceptance:** enforced: `hook-unread` rows ≤ 20 at every size. Reported: ≤ 60 ms at 20k.
- **Test scenarios:** byte-identical output to 0.30.0 for 0 unread, unread only from other sessions, this session's 1, 10 and 11 unread tasks, mixed statuses, ties on completion time.
- **Existing suites:** `queue.test.ts`, `handoff-notices.test.ts`, `scripts/plugin-hooks.test.mjs`.
- **Verification:** CLI tests; `pnpm qa cli`.
- **Rollback:** revert.

### PR8: `perf/mcp`

Waits on: PR3 and #333 merged.

### U19. MCP readiness line and `cancel_all` read only pending rows

- **Goal:** R10; rank 18 (#333 follow-ups).
- **Files:** `packages/mcp-server/src/server.ts` (`ledgerReadiness`, `cancel_all`), `packages/mcp-server/test/server.task-visibility.test.ts`, `server.smoke.test.ts`, `scripts/perf/budgets/mcp.json`.
- **Approach:** `ledgerReadiness` counts pending providers with `pendingProviderCounts()` plus the in-memory-only tasks by today's JS rule; `cancel_all` reads `listPersistedTasks({ status: ["queued", "scheduled"] })` plus in-memory-only tasks filtered as today.
- **Before (`mcp-schedule`):** readiness and `cancel_all` read 20,265 rows at 20k (411 ms), 1,065 at 1k (21 ms).
- **Acceptance:** enforced: `mcp-schedule` rows at 20k ≤ open rows (lower to measured); readiness line rows ≤ 20.
- **Test scenarios:** schedule replies and `cancel_all` results byte-identical to 0.30.0 on the 0, 1k and 20k fixtures and with in-memory-only tasks; a task another process claimed meanwhile is still reported as not cancelled.
- **Existing suites:** MCP `server.*.test.ts`, `tool-surface-derivation.test.ts`.
- **Verification:** MCP tests; `pnpm qa mcp`; `pnpm perf --check`.
- **Rollback:** revert.

### U20. Bundled MCP server, kept only if measured

- **Goal:** R10; rank 14.
- **Files:** `packages/mcp-server/package.json`, `packages/mcp-server/scripts/bundle.mjs` (new), `packages/mcp-server/test/package-files.test.ts` (new), `pnpm-lock.yaml` (an `esbuild` devDependency), `scripts/perf/budgets/mcp.json`.
- **Approach:** the CLI's bundle recipe (`bundling-a-node-cli.md`): one esbuild file, names kept, `better-sqlite3` external, a notices file for every inlined licence, the compile cache in `~/.tidegap/cache` only where `~/.tidegap` exists, the file list checked with `pnpm pack`. Keep it only if, at 7 runs each, start ≤ 70 ms, modules ≤ 10 and footprint at least 10 MB below 0.30.0; else delete the code and record the numbers for U25.
- **Before:** start 107.5 ms, 331 modules (2.66 MB), RSS 77.7 MB at 0 tasks.
- **Acceptance:** the keep rule above; enforced if kept: modules and bytes in `mcp.json`.
- **Test scenarios:** `tools/list` and every tool reply byte-identical to the unbundled server; the `pnpm pack` file list; the notices file lists each inlined package.
- **Existing suites:** MCP tests, `pnpm qa mcp`, `pnpm qa release`.
- **Verification:** the gate; `pnpm qa mcp`; `pnpm qa release`; `pnpm perf --check`.
- **Rollback:** revert in a patch release.

### PR9: `perf/tick-logs` (owner gate)

Waits on: PR4 and PR6 merged; the owner's yes before merge (OQ1).

**What a user sees (before / after):**

```
Before, every idle tick in a keyless EIA region with a Telegram channel (288 a day):
[tidegap/grid] no EIA API key configured — using mock data for EIA-eligible zones
<time> tick: 0 inspected, 0 dispatched, 0 failed

After, the same day: the first tick prints both lines; the other 287 print only
<time> tick: 0 inspected, 0 dispatched, 0 failed

After, when ~/.tidegap/logs/tick.log passes 5 MiB:
~/.tidegap/logs/tick.log.1   the older 5 MiB (replaces an older .1)
~/.tidegap/logs/tick.log     starts empty
(the same for channels.log and ui-tick.log)
```

### U21. EIA line once per UTC day per region

- **Goal:** R11 (AE6); rank 21.
- **Files:** `packages/cli/src/commands/tick.ts`, `packages/cli/test/tick.test.ts`, `apps/web/content/docs/03-cli.md`, `scripts/perf/budgets/logs.json`.
- **Approach:** the tick passes the feed's existing `quiet` option unless meta `eia_notice_day` differs from `<UTC date>|<region>`; after printing, it writes that key. Other commands, the page server and the MCP server keep printing it once per process.
- **Before:** 176 B per idle tick in `tick-idle-channel` (67 B without the line).
- **Acceptance:** enforced: `tick-idle-channel` `logBytes` ≤ 70 on a second tick of the same UTC day.
- **Test scenarios:** AE6 with a fake clock across a UTC midnight (quarter-hour rule of the time-of-day lesson); a region change prints the line again; a tick that fails to write the meta key still prints the line on the next tick (never fewer than once a day).
- **Existing suites:** `tick.test.ts`, `tick-channels.test.ts`.
- **Verification:** CLI tests; `pnpm gen:docs:check` at the merge turn; `pnpm perf --check`.
- **Rollback:** revert.

### U22. Log rotation by size

- **Goal:** R11; rank 21.
- **Files:** `packages/cli/src/logs/rotate.ts` (new), `packages/cli/src/commands/tick.ts` (call at start, and per tick in `--daemon` mode), `packages/cli/src/channels/listener.ts` (call per poll cycle), `packages/cli/test/logs-rotate.test.ts` (new), `tick.test.ts`, `channels-serve.test.ts`, `apps/web/content/docs/01-install.md`.
- **Approach:** KTD9. Limit 5 MiB, one `.1` generation, mode 0600 kept; stdout is checked by inode against the default path, so a terminal, a pipe or a custom `logPath` is never touched.
- **Before:** live `tick.log` 1.65 MB, never rotated; nothing bounds the three files.
- **Acceptance:** test: a 5 MiB + 1 B file is copied to `.1` and truncated; a writer keeps appending after the truncation without loss; files stay ≤ 10 MiB in total per log.
- **Test scenarios:** at, below and above the limit; an existing `.1` is replaced; a stdout that is a terminal, a pipe or another file is untouched; a copy failure (read-only folder) leaves the log as it was and prints nothing.
- **Existing suites:** `tick.test.ts`, `channels-serve.test.ts`.
- **Verification:** CLI tests; `pnpm qa channels`.
- **Rollback:** revert; rotated `.1` files are harmless.

### PR10: `perf/tick-fast-path` (gated)

Waits on: PR4, PR6 and PR9 merged; the KTD8 gate: after those merges, `pnpm perf --only tick-idle,cli-version --runs 7` shows the idle tick at 1k ≥ 30 ms above `--version` + 10 ms. If not, PR10 is not started and U25 records the number.

### U23. Fast-path predicate and differential corpus

- **Goal:** R8 (AE4).
- **Files:** `packages/cli/src/commands/tick.ts` (the full tick writes meta `tick_idle_state`), `packages/core-ts/src/quota.ts`, `scheduler.ts`, `jobs.ts` (each sweep exposes the earliest time it would act on unchanged state), `packages/cli/test/tick-fast-path.test.ts` (new).
- **Approach:** KTD8. A catalogue table in the PR, one row per trigger with its source line and the test case that fires it: due task, batch submit, batch poll (any `submitted` row forces a full tick), running rows of a dead tick, quota reset, re-plan horizon, job sweep (extra run, live row, paused and ended jobs, end bound), job notices, not-ready alert scope, clean window, daily summary, result files, session notices, wake markers, attachments, lock held by another tick, Claude Code lookup, env and config changes, the CLI version. The corpus generates ledger states, files and clock times (quarter-hour rule), runs a full tick on copy A and evaluates the predicate on copy B.
- **Acceptance:** AE4 over the corpus; a mutation check per trigger (removing it makes the corpus fail).
- **Test scenarios:** every catalogue row has a firing case and a quiet case; the predicate is "full" after a version change and when the last full tick is ≥ 60 minutes old; the readiness evidence the fast path would write equals the full tick's on every quiet case.
- **Existing suites:** `tick.test.ts`, `jobs-tick.test.ts`, `tick-channels.test.ts`, `tick-digest.test.ts`, `tick-attachments.test.ts`, `quota.test.ts`, `jobs-sweep.test.ts`.
- **Verification:** CLI and core tests.
- **Rollback:** revert with U24.

### U24. Fast path in the thin entry

- **Goal:** R8; rank 9.
- **Files:** `packages/cli/src/index.ts` (route exactly `tick --once`), `packages/cli/src/tick-fast.ts` (new, small, outside the bundle), `packages/cli/package.json` (`files`), `packages/cli/test/entry.test.ts`, `scripts/perf/budgets/ledger.json`, `cli-start.json`.
- **Approach:** open the ledger once, take the tick lock exactly as the full tick, evaluate U23's predicate; when idle, write the readiness evidence (`last_tick_at`, `tick_runners`, `last_tick_sleep`, `last_tick_by`) as the full tick would, print the same bytes (U21's EIA rule included), release the lock, exit 0; otherwise release nothing early and import the program for a full tick in the same process.
- **Before:** `tick-idle` 81.1 / 85.7 / 182.5 ms; statements 76 / 76 / 576.
- **Acceptance:** enforced on an idle fixture: code bytes ≤ 60 KB, statements ≤ 30, rows ≤ 20, programs ≤ 2. Reported: wall ≤ `--version` + 15 ms.
- **Test scenarios:** stdout, stderr, exit code and meta writes byte-identical to a full tick on every quiet corpus case; a busy lock behaves as today; a ledger error falls through to the full tick; `NODE_DISABLE_COMPILE_CACHE` and Node versions without `node:sqlite` (the `better-sqlite3` path) work.
- **Existing suites:** `entry.test.ts`, `tick.test.ts`, `package-files.test.ts`.
- **Verification:** the gate; `pnpm qa cli`; `pnpm qa release`; `pnpm perf --check`.
- **Rollback:** a patch release that drops the route; the full tick is untouched.

### PR11: `docs/batch-46-wave-3-candidates`

Waits on: every earlier PR merged (or recorded as dropped); for its live part, a release with wave 2 and the owner's runtime update (each release is cut only when the owner asks).

### U25. Measuring pass and wave 3 list

- **Goal:** R13.
- **Files:** `docs/plans/<date>-batch-46-wave-3-candidates.md` (new). The private live measurement stays outside the repo.
- **Approach:**
  - Harness: build worktrees of `v0.29.1`, `v0.30.0` and `main` under `.worktrees/`; run `pnpm perf --runs 7 --target <each>` in one window, interleaved, with the load recorded; print one table 0.29.1 → 0.30.0 → wave 2 for every workload, counts and wall.
  - Live install (orchestrator, read-only, after the runtime update): the method of the 0.30.0 measurement (CLI start 10 runs; hooks in an isolated HOME 7 runs; processes, RSS and footprint; tick log; disk; `queue.db-wal` ≤ 4.1 MB per X3), plus the app check of the Assumptions: with the app's window closed, a task event costs the app's page server no finished-list read (its CPU stays flat across the event), observed read-only with `ps`.
  - Re-attribution: for each frequency class (per prompt, per Bash call, per session start and end, per `/tidegap` command, per tick, per OpenClaw sweep, per app poll, per external commit, always-on memory and CPU, per install, per CI run), the top cost now, with its profile (`--profile`) or count; then the ranked table in this plan's format, the later items L1-L9 and any dropped unit (PR10, U20) re-ranked from measured numbers.
- **Acceptance:** the file exists with the three-column table, one row per frequency class, and a ranked list where every row has a measured "Today"; no local path, owner name or account name in it (public repo).
- **Verification:** `node scripts/check-hygiene.mjs`; `pnpm gen:docs:check`.
- **Rollback:** not applicable (docs).

---

## Verification Contract

| Check | Command | Applies to |
|---|---|---|
| Gate | `pnpm build && pnpm typecheck && pnpm gen:tests:check && pnpm gen:docs:check && node scripts/qa/docs-drift.mjs` | every PR |
| Unit tests | `pnpm --filter @tidegap/core test`, `--filter @tidegap/cli`, `--filter @tidegap/mcp`, `--filter @vitalini/tidegap` | PR2-PR10 as touched |
| Python | `cd packages/core-py && .venv/bin/python -m pytest && .venv/bin/ruff check .` (a new worktree needs its own venv) | PR3 |
| Swift | `cd apps/macos/TidegapKit && swift test` | PR2 |
| Script tests | `node --test scripts/perf/perf.test.mjs scripts/plugin-hooks.test.mjs` | PR1, PR7 |
| Perf budgets | `pnpm perf --check`; PR description: `pnpm perf --compare scripts/perf/baseline/0.30.0.json` for its workloads | every PR after PR1 |
| QA flows | `pnpm qa cli` (PR4, PR6, PR7, PR10), `pnpm qa channels` (PR4, PR9), `pnpm qa mcp` (PR8), `pnpm qa release` (PR4, PR8, PR10); one at a time per stream | as listed |
| Browser QA | `pnpm qa ui`, once on `main` after the last merge, alone | orchestrator |
| Review | one `ce-code-review` pass per PR; Sonnet reviewers: PR1 1, PR2 1, PR3 2 (migration and parity; trigger and CAS semantics), PR4 2 (packaging and entry; output identity), PR5 2 (API identity; change feed inputs), PR6 2 (superset; scheduler cache), PR7 2 (waiter inputs; hook identity), PR8 1, PR9 1, PR10 2 (predicate completeness; readiness evidence), PR11 0 | every PR |

Test runs and logs follow the repo rule: read a log with a grep for failures, never whole. Browser suites never run inside a parallel stream.

---

## Definition of Done

- Every unit's enforced acceptance number is in its area budget file and `pnpm perf --check` passes on `main` after each merge.
- Every PR description shows the before and after table against `baseline/0.30.0.json`, and every superset or identity proof its unit names (the read table, the inputs list, the trigger catalogue).
- Every behaviour change is named in its unit (U15's attachment hour, U16's 100 s periodic check, PR9's log lines); every other output, response body and hook output is byte-identical by test.
- No file outside the stream lists changed; no loser variant from U10 or U20 and no experiment code remains in any diff.
- CHANGELOG entries under `[Unreleased]` carry the measured numbers.
- After the last merge: the orchestrator runs `pnpm qa ui` on `main`; U25's file is merged; PR10 and U20 are either merged or recorded as dropped with their numbers.
- Worktrees of merged PRs and the measuring worktrees of U3 and U25 are removed.

---

## Open Questions

- OQ1 (blocks only the merge of PR9). May the tick print the "no EIA API key" line once per UTC day per region instead of on every tick, and keep each log under 5 MiB with one older `.1` file? Recommendation: yes; the line repeats the same fact 288 times a day and is 62 % of the tick log's bytes, and the logs grow without a bound today.

No other question is open: every other candidate has its decision in the Ranked candidates table.
