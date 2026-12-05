---
title: Performance of the Whole Product (Batch 46) - Plan
type: perf
date: 2026-12-05
topic: batch-46-performance
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

# Performance of the Whole Product (Batch 46) - Plan

## Goal Capsule

- **Objective:** a user who runs Tidegap all day with 30 or more agent sessions pays less CPU, memory, latency and context for it on every prompt, every Bash call, every new session and every tick, and the cost no longer grows with the size of the ledger on the paths that run most often. Nothing the user sees changes, except the bounded task lists that R9 names.
- **Means:** a kept, language-neutral performance harness lands first and records the 0.29.1 baseline (KTD1). Then wave-1 PRs change only code that stays JavaScript, shell or schema whatever language the resident daemons use later (KTD2). Wave-2 items (resident-process internals and the tick loop) are a ranked list only, held for the Rust decision.
- **Authority:** this plan's Product Contract decides what; the Planning Contract decides how. Binding repo rules:
  - `CLAUDE.md` (the gate, generated files, hard rules, git conventions).
  - `docs/solutions/best-practices/shared-sqlite-ledger-migrations.md` (idempotent, race-safe, written in both cores).
  - `docs/solutions/best-practices/agent-facing-text-is-a-contract.md` and `docs/solutions/best-practices/skill-file-acceptance-by-a-cheap-model.md` (every agent-facing sentence is checked against the code; the skill passes a cheap-model check; trigger phrases stay).
  - `docs/solutions/best-practices/agent-hooks-for-scheduling-intents.md` (the cron guard asks, never denies).
  - `docs/solutions/best-practices/wake-an-idle-session-from-a-stop-hook.md` (the waiter; its 61-second floor and 23-day limit stay).
  - `docs/solutions/workflow-issues/public-repo-hygiene.md`, `docs/solutions/workflow-issues/generated-test-counts-merge-conflict.md`, `docs/solutions/developer-experience/worktree-environment-setup.md`, `docs/solutions/developer-experience/deterministic-process-kill-tests.md`.
- **Owner decisions already taken (do not reopen):** see Key Decisions KD1-KD9.
- **Execution profile:** 7 PRs, 17 units. PR1 (harness) merges first. Then up to 4 streams run at once, each in `.worktrees/<branch>`, at most 2 heavy builds at a time (see Sequencing). One Opus `ce-work` agent per PR; simplify is the last step of each work agent. One `ce-code-review` pass per PR at the end, with the reviewer counts in the Verification Contract. PR7 waits for the owner (OQ1).
- **Who ships:** each PR ends green, reviewed, with the before and after harness table in its description. The agent does not merge, bump a version, release or publish. The orchestrator cuts 0.30.0 in a separate release PR after the last wave-1 merge and records the final acceptance (see Definition of Done).
- **Stop conditions:** stop and report when:
  - A change needs a file outside its stream's file list, apart from `CHANGELOG.md` and generated files at the merge turn.
  - A schema change other than the three indexes in U3 would be needed.
  - A differential or byte-identity test shows any output or decision difference that its unit does not name.
  - The harness cannot measure a metric that a unit's acceptance names.
  - A test or QA step needs the real `HOME`, `~/.tidegap`, `~/.claude`, a running daemon or a live task.
  - A gate fails the same way twice.
  - U8's winning variant needs a different path for `dist/index.js`, a change to the CLI's subpath exports, or a change to `apps/macos/scripts/sync-runtime.sh`.
  - Any work touches `.worktrees/spike-rust-tick` or plans around its result.

---

## Product Contract

### Summary

PR1 adds `pnpm perf`: synthetic ledgers of 0, 1,000 and 20,000 tasks in an isolated HOME, every workload the scouts measured, a JSON and table report, CI budgets on load-independent counts, and the committed 0.29.1 baseline. PR2 adds three ledger indexes in both cores and makes the tick's quota and re-plan sweeps, the waiter check and the carbon-budget read fetch only the rows they use. PR3 cuts CLI start-up: a thin entry answers `--version`, `undici` and two `Intl` objects load on first use, and a measured comparison picks lazy subcommands, a single-file bundle or the V8 compile cache. PR4 cuts the waiter's `ps` cost, adds an exact early exit to the cron guard, and replaces `ps` with `kill -0` in the session-capture hook. PR5 bounds the `queue list` text and the MCP `check_queue_status` list and updates every text that describes them. PR6 trims a slow test file from the two timezone CI jobs. PR7 (owner gate) moves `better-sqlite3` from the default install to an optional peer.

### Problem Frame

Since 0.29.0 every plugin command and hook is a fresh process. The owner runs the product daily with 30 or more Claude Code sessions, so start-up cost is paid on every prompt, every Bash call and every tick. The scouts measured (batch 46 inputs: footprint of the live install, findings A on CLI and hooks, B on the daemons, C on the app, packages and CI):

- Every CLI start loads 419 modules and costs about 85 ms above bare `node` (109.5 ms for `--version`). The plugin wrapper starts the CLI twice per `/tidegap` command (223 ms).
- A waiter with a pending wake uses 2.15 CPU-seconds a minute, almost all in one two-pid `ps` per 5-second poll. It can live 23 days.
- The cron guard runs 22 programs on every Bash call (38.6 ms; 574.6 ms on 200 KB of text).
- The idle tick (288 a day) reads the whole ledger 2 to 3 times although nothing is due: 143 ms empty, 901 ms at 20,000 tasks with 50 jobs, 654 MB peak RSS. The OpenClaw sweep pays the same root cause every 60 s (587 ms at 20,000).
- `queue list` and the MCP `check_queue_status` print every task ever: 3.3 MB and 2.83 MB at 20,000 tasks, which an agent reads into its context.
- A default install compiles `better-sqlite3` although Node 22.5 and later never load it: 10.9 s warm, 17.0 s cold.

The ledger only grows (it is the signed audit trail), so each full read gets slower every week.

### Key Decisions

- KD1. Reliability over speed (owner, settled). No optimization adds a silent partial path, skips a safety check, loses a notification, weakens the one-run-per-job SQL CAS, or changes what a user sees unless the unit names the visible change and why it is a pure gain. A cache needs a stated invalidation rule and a test that a stale read cannot happen. Governs R2, R4, R6, R9.
- KD2. No rewrite in another language in this batch; jobs stay Node-only; `--json` output is never stamped; plain-text output stays byte-identical unless a unit says otherwise (owner, settled). Governs R5, R9.
- KD3. Core logic changes land in both cores with parity tests; a schema change needs a migration in both cores, tested on a ledger created by 0.29.x (owner, settled). Governs R3.
- KD4. The Claude Code plugin stays CLI-only and must still explain itself; always-loaded text is trimmed only where the trigger checks still pass (owner, settled). Governs R7, R9.
- KD5. `.map` files stay in the OpenClaw tarball; the MCP server stays published and opt-in (owner, settled).
- KD6. Running sessions, the owner's daemons and his `~/.tidegap` are never touched by work or QA; tests use an isolated HOME (owner, settled). Governs R1.
- KD7. Feature PRs never bump versions; CHANGELOG under `[Unreleased]` only; generated files only via the generators; public repo hygiene (owner, settled).
- KD8. Two waves (owner, 2026-12-05, settled). Wave 1 is everything that stays JavaScript, Swift, shell or schema whatever the daemon language. Wave 2 (resident-process internals and the tick loop) is held until the Rust decision. A wave-1 core change that removes most of a wave-2 cost stays wave 1. Governs R2-R10.
- KD9. Removing `better-sqlite3` from the default install changes Node 20.18-22.4 support and waits for the owner; no other unit depends on it (orchestrator addendum, settled). Governs R10.

### Requirements

**Measurement**

- R1. One command (`pnpm perf`) measures every workload the scouts measured, in an isolated HOME, on synthetic ledgers of 0, 1,000 and 20,000 tasks. It writes a JSON file and prints a short table. It identifies a process by its command line, so the same workloads and budgets can later judge a daemon written in another language.
- R2. CI enforces budgets only on load-independent numbers: modules and bytes loaded, processes started per hook, SQL statements, rows read and query plans on the idle tick, bytes of always-loaded plugin text, tarball size and file count, reply bytes of bounded lists. Wall times are reported, never enforced. The 0.29.1 baseline is committed, and every later PR shows before and after from the same script.

**Ledger reads (core, both cores)**

- R3. The ledger gains three indexes in both cores, created idempotently on open, tested on a ledger created by 0.29.1. No column, table or meta key changes.
- R4. The tick's quota and re-plan sweeps, the OpenClaw sweep, the waiter's due-result check and the carbon-budget status read only rows that can match. The set of rows each of them acts on is unchanged.

**Start-up and hooks**

- R5. Every CLI start loads only what its command needs; `tidegap --version` answers without loading the program. Every command's output stays byte-identical.
- R6. The waiter, the cron guard and the session-capture hook do the same checks with fewer or cheaper processes; the cron guard's decision is identical for every input.
- R7. Always-loaded plugin text does not grow (budget in R2); no description or trigger phrase changes in this batch.

**Agent-facing lists**

- R8. `queue show`, `queue cancel --all` and the MCP task detail find children and targets through indexed filters, with unchanged output.
- R9. The `queue list` text and the MCP `check_queue_status` list (no task id) print counts by status, every open task, and the 20 newest finished tasks. When finished tasks were left out, a last line says how many and how to list them all. `--json` and `--hook` output do not change. The plugin command, the skill and the docs that describe these lists change in the same PR.

**Install (owner gate)**

- R10. A default install on Node 22.5 or later runs no native build. On Node 20.18-22.4 without `better-sqlite3`, the first ledger open fails with an error that names the install command; nothing falls back silently.

### Acceptance Examples

- AE1. Covers R9. **Given** a ledger with 3 open and 500 finished tasks, **when** `tidegap queue list` runs, **then** it prints the counts line block, the 3 open rows, the 20 newest finished rows, and the last line `480 older finished tasks not shown; tidegap queue list --all lists every task.` **When** `tidegap queue list --all` runs, **then** the output is byte-identical to 0.29.1's `tidegap queue list`. **When** `tidegap queue list --json` runs, **then** it is byte-identical to 0.29.1.
- AE2. Covers R9. **Given** a ledger with 15 finished tasks, **when** `tidegap queue list` runs, **then** the output is byte-identical to 0.29.1 (nothing left out, no last line).
- AE3. Covers R6. **Given** any Bash command text from the guard's test corpus or the new evasion corpus (quotes, backslashes, line continuations, a variable binary, heredocs, 200 KB of text), **when** the cron guard runs with and without the early exit, **then** both print the same decision and reason.
- AE4. Covers R3, R4. **Given** a ledger created by 0.29.1 with 20,000 tasks, **when** the 0.30 tick opens it, **then** the three indexes exist, every row and event is unchanged, the 0.29.1 code still opens and ticks it, and the quota and re-plan sweeps act on the same task ids as 0.29.1 on the same fixture.
- AE5. Covers R10. **Given** Node 22.4 and no `better-sqlite3`, **when** `tidegap queue list` runs, **then** it exits non-zero with one line that names `npm install -g better-sqlite3` for a global install and `npm install better-sqlite3` for a local one.

### Scope Boundaries

- Wave 2 is not built (KD8): the page server's poller, snapshot, list endpoints and static files; the channels heartbeat write; per-tick ledger opens, child processes and housekeeping cadence; the result-file sweep inside the tick; forecast caching inside the tick; log rotation and the per-tick EIA line. The ranked list is in the Appendix.
- Ledger retention, `VACUUM` and deleting rows are out of scope: the ledger is the signed audit trail.
- No change to the page server or the page sources (`packages/cli/src/ui/*`, `packages/cli/ui/*`), the channels daemon, the Mac app or the OpenClaw plugin source. The OpenClaw sweep gets faster through core (U4).
- No trimming of plugin descriptions, the skill frontmatter or the MCP tool descriptions.
- The Rust spike in `.worktrees/spike-rust-tick` is not touched, and no unit depends on its result.

#### Deferred to Follow-Up Work

Each item below becomes a GitHub issue after this plan is accepted, with its measured gain. Ranks refer to the Appendix table.

- Provider `raw` payload out of the hot row (rank 20): needs a write change in five providers, a read fallback for 0.29.x rows and Python parity; the gain is mostly disk once U3-U5 make the hot reads indexed.
- SessionStart from a state file when nothing is unread (rank 18): after U6 the second node start costs about 26 ms; the cache risk is not worth about 2 s a day.
- Mac app version check from the runtime's `package.json` (rank 15): U6 removes about 80 % of its cost with no app change.
- Mac app releases the hidden page or stops its stream (rank 22): needs a real-app measurement that the scouts could not run, and the Swift-only form loses page state on reopen (not a pure gain).
- Injectable waiter floor for `handoff-wake-process.test.ts` (rank 23, second half): touches the 61-second wake floor.
- OpenClaw schemas without the full typebox engine (rank 25), MCP tool description trim (rank 26), Python `import tidegap` time (rank 27), duplicate Python index names (rank 28).

### Assumptions

- Owner usage for ranking (estimate): 30 sessions, about 2,000 Bash calls, 600 prompts, 40 new sessions and 20 `/tidegap` commands a day; 288 ticks; the Mac app's 288 `--version` checks; about 4 waiters alive. The owner's ledger is about 0.70 MB (probably under 1,000 tasks); 20,000 is the growth projection.
- Scout numbers come from one machine (Apple M4 Pro, Node 26) at 1-minute load 2.5-8; the harness re-records them as the formal baseline.
- `node:sqlite` exposes no per-statement scan counters, so "rows read" in budgets means rows returned to the process, and full scans are caught by query-plan checks.

### Sources / Research

- Scout inputs (not in the repo): the live-install footprint, findings A (CLI start-up, wrapper, hooks), B (tick, ledger, feeds, channels, page server, MCP), C (Mac app, OpenClaw, packages, install, CI). Their numbers are the "before" values below.
- Code verified for this plan:
  - Sweeps: `packages/core-ts/src/quota.ts` (`sweepQuotaDeadlines` and `replanSweep` call `scheduler.listPersistedTasks()` then filter in JS; `prepareTick`).
  - Full list: `packages/core-ts/src/scheduler.ts` (`listPersistedTasks` = `store.list()`; `getCarbonBudgetStatus` = `list({ status: "completed" })`).
  - Store: `packages/core-ts/src/storage/sqlite.ts` (`TaskListFilter`, `list`, `listResultFilesDue`, `listSessionNotices`, `claimScheduled` with `ACTIVE_JOB_RUNS_SQL`, `ensureColumns` index creation, `openSqliteSync` error text).
  - Python schema: `packages/core-py/src/tidegap/scheduler.py` (index creation next to `tasks_parent_idx`, `tasks_series_idx`, `tasks_job_idx`, `tasks_session_notice_idx`). No quota sweep, re-plan sweep or result-file sweep exists in core-py (grep).
  - Waiter: `packages/cli/src/handoff/waiter.ts` (`psIdentity`: one `ps` with every `-p`).
  - Waiter check: `packages/core-ts/src/handoff.ts` (`wakeTasksToCome` filters `listResultFilesDue()` by `SESSION_NOTICE_MAX_AGE_MS` in JS).
  - CLI entry: `packages/cli/src/index.ts` (static imports, `isDirect` check); `dist/index.js` is pinned by daemon units, the runtime path, the hooks' finder and the Mac app.
  - `undici`: `packages/core-ts/src/providers/http.ts` (static import), re-exported from `packages/core-ts/src/index.ts`; `Intl` at import in `channels/notice.ts` and `notice-language.ts`.
  - Lists: `packages/cli/src/commands/queue.ts` (`runQueueList` with no limit; `queue show` children via `list().filter`; `queue cancel --all` via `listPersistedTasks()`); `packages/mcp-server/src/server.ts` (`listKnownTasks`, `formatQueueSummary`, children via the full list).
  - Plugin: `packages/claude-code-plugin/scripts/tidegap` (version gate = one CLI start), `hooks/session-start.sh`, `hooks/cron-guard.sh`, `hooks/session-capture.sh`, `commands/check.md` ("there is no age cutoff").
  - CI: `.github/workflows/ci.yml` (forced `better-sqlite3` rebuild on every leg; TZ jobs run the CLI tests), `packages/cli/vitest.config.ts` (`ALONE`).
- Dropped as unverifiable: scout C's "remove devDependencies before the runtime `npm install`". The repo has no runtime-install code (the runtime is synced by `apps/macos/scripts/sync-runtime.sh` or installed by hand), and `npm install -g` never installs a package's devDependencies.

---

## Planning Contract

### Key Technical Decisions

- KTD1. **A kept harness under `scripts/perf/`, run as `pnpm perf`, separate from `pnpm qa`.** It reuses `createQaEnv` from `scripts/qa/env.mjs` for the isolated HOME. A workload is a command line plus env, stdin and a ledger size. Generic probes work on any binary: wall time, user and system CPU with children (`/usr/bin/time`), peak RSS, programs started (PATH shims that log each argv), stdout bytes, log bytes. Node-only probes come from a preload (`NODE_OPTIONS=--import`) that writes a JSON-lines trace to `TIDEGAP_PERF_TRACE`: modules and bytes loaded, ledger opens, SQL statements and rows returned, child processes, fetches. The trace format is the contract a daemon in another language can emit later; until it does, those metrics print `n/a`, never a pass. Daemon command lines can be replaced by env (`TIDEGAP_PERF_TICK_CMD`, `TIDEGAP_PERF_UI_CMD`, `TIDEGAP_PERF_CHANNELS_CMD`).
- KTD2. **Budgets are per-area files.** `scripts/perf/budgets/<area>.json` (`ledger`, `cli-start`, `hooks`, `output`, `packages`, `plugin-text`, `install`), so each stream edits only its own file. PR1 sets every budget to the 0.29.1 baseline (no regression); each later PR lowers its area to its acceptance number.
- KTD3. **Indexes, not new columns.** `tasks_status_read_idx ON tasks(status, read_at)`, `tasks_status_completed_idx ON tasks(status, completed_at)`, `tasks_job_status_idx ON tasks(job_id, status)`. Same names in both cores, `CREATE INDEX IF NOT EXISTS` beside the existing ones, so 0.29.x readers ignore them and two processes can race safely. Old indexes stay (0.29.x readers would re-create dropped ones on every open).
- KTD4. **SQL as a superset prefilter, JS filter unchanged.** Every narrowed read keeps its existing JS predicate after the SQL filter, so the SQL can only remove rows the JS would have dropped. Tests compare the acted-on task ids with the unfiltered path on the same fixture.
- KTD5. **The waiter bound uses an existing rule, not a watermark.** `wakeTasksToCome` already drops due result files older than `SESSION_NOTICE_MAX_AGE_MS`; the store method takes that bound as `completedSince`. The tick's own result-file sweep keeps its full scan in wave 1, because any age bound there would skip an old due file (wave 2 gets the watermark design).
- KTD6. **`dist/index.js` stays the executable and becomes a thin entry.** It prints the version for an argv of exactly `--version` or `-V` (read from the package's `package.json`, same bytes as commander prints today), and otherwise dynamic-imports `./program.js`. The path is pinned by daemon units back to 0.17, the runtime layout, the hooks' finder and the Mac app.
- KTD7. **The start-up winner is measured, not guessed (ce-optimize loop inside U8).** Variants: V1 lazy subcommand imports plus a narrow core entry for hook commands; V2 a single-file bundle of the CLI program; V3 `module.enableCompileCache()` on top of V1 or V2. Same harness, at least 7 runs each, same load window. Eligibility guards: `dist/index.js` path, the `./usage`, `./session` and `./forecast` subpath files, `ui/` static files, `better-sqlite3` loaded through `createRequire`, `sync-runtime.sh` unchanged, tarball within the `packages` budget, output hash-identical on every command the harness runs. Selection: lowest median over the hook and command workloads; within 5 ms, the lower-risk variant wins (V1, then V3, then V2).
- KTD8. **The cron guard's early exit is a strict superset filter.** It runs after the `bypassPermissions` check. It removes quotes, backslashes and backslash-newline pairs from the raw command text and exits 0 only when none of the rule words is present (`crontab`, `launchctl`, `systemctl`, `tidegap`, `jobs`, `queue`). It never decides `ask`. `TIDEGAP_GUARD_FULL=1` in the environment that starts `claude` turns it off.
- KTD9. **Bounded lists keep open tasks whole.** Counts come from one `GROUP BY status` query; open rows from a status filter; finished rows from `newestFirst` with `limit 20`. The bound applies to text output whenever `--all` is absent, with or without other filters. `--json`, `--hook` and `--all` are unchanged. The MCP tool gains an optional `all` boolean with the same meaning.
- KTD10. **`better-sqlite3` becomes an optional peer (PR7 only).** `peerDependenciesMeta` marks it optional; `engines` stays `>=20.18.1`. The global-install form works because Node resolves a package installed with `npm install -g` from the parent `node_modules` of the global CLI.

### High-Level Technical Design

```mermaid
flowchart TB
  PR1[PR1 perf harness and 0.29.1 baseline] --> PR2[PR2 ledger indexes and bounded reads, both cores]
  PR1 --> PR3[PR3 CLI start-up]
  PR1 --> PR4[PR4 waiter and hooks]
  PR1 --> PR6[PR6 CI timezone jobs]
  PR2 --> PR5[PR5 bounded agent-facing lists]
  PR3 --> PR7[PR7 better-sqlite3 optional peer, waits for owner]
  PR5 --> PR7
  PR6 --> PR7
  PR4 --> REL[release 0.30.0 by the orchestrator]
  PR5 --> REL
  PR3 --> REL
  PR6 --> REL
```

### Sequencing

- PR1 merges first. Every other stream waits for it, because each PR's acceptance is printed by the harness and lowers a budget file PR1 creates.
- Batch A, after PR1 merges: S2 (PR2), S3 (PR3), S4 (PR4), S6 (PR6). Heavy builds: S2 (two cores, Python) and S3 (variant builds). S4 and S6 are light.
- S5 (PR5) starts when PR2 has merged; it can overlap with S3 or S4.
- S7 (PR7) starts only after the owner's yes (OQ1) and after PR3, PR5 and PR6 have merged.
- Merge turn, serialized by the orchestrator: rebase on `main`; add the CHANGELOG entry under `[Unreleased]` with the harness before and after numbers; run `pnpm gen:tests` (and `pnpm gen:docs` when docs content changed); run the gate; then the review pass; then merge. Parallel streams never edit `CHANGELOG.md` or a generated file before their merge turn, so no two running streams share one.
- Merge order when several are ready: PR2, PR4, PR6, PR3, PR5, PR7.

#### Stream file lists

No two streams share a file. `CHANGELOG.md` and generated files are touched only at the merge turn.

| Stream | PR | Files |
|---|---|---|
| S1 | PR1 | `scripts/perf/*` (new: `run.mjs`, `workloads.mjs`, `seed.mjs`, `hot-queries.mjs`, `report.mjs`, `probes/node-preload.mjs`, `probes/path-shims.mjs`, `budgets/*.json`, `baseline/0.29.1.json`, `fixtures/schema-0.29.1.sql`, `perf.test.mjs`), `package.json` (scripts `perf`, preflight list), `.gitignore`, `.github/workflows/ci.yml`, `CLAUDE.md` (one line under the gate) |
| S2 | PR2 | `packages/core-ts/src/storage/sqlite.ts`, `packages/core-ts/src/scheduler.ts`, `packages/core-ts/src/quota.ts`, `packages/core-ts/src/handoff.ts`, `packages/core-py/src/tidegap/scheduler.py`, `packages/core-ts/test/storage-indexes.test.ts` (new), `packages/core-ts/test/sweep-bounds.test.ts` (new), `packages/core-ts/test/quota.test.ts`, `packages/core-ts/test/session-notices.test.ts`, `packages/core-ts/test/budget.test.ts`, `packages/core-py/tests/test_indexes.py` (new), `scripts/perf/budgets/ledger.json` |
| S3 | PR3 | `packages/cli/src/index.ts`, `packages/cli/src/program.ts` (new), `packages/cli/package.json`, `pnpm-lock.yaml` (only if V2 adds a bundler), `packages/core-ts/src/providers/http.ts`, `packages/core-ts/src/index.ts`, `packages/core-ts/src/channels/notice.ts`, `packages/core-ts/src/notice-language.ts`, `packages/core-ts/package.json` (V1 narrow entry only), a new core entry file for V1, `packages/cli/test/entry.test.ts` (new), `packages/cli/test/version.test.ts`, `packages/cli/test/bin-alias.test.ts`, CLI tests that import `buildProgram` from `src/index`, `packages/core-ts/test/http-limit.test.ts`, `packages/core-ts/test/notice-language.test.ts`, `packages/core-ts/test/channels-notice.test.ts`, `scripts/perf/budgets/cli-start.json`, `scripts/perf/budgets/packages.json` |
| S4 | PR4 | `packages/cli/src/handoff/waiter.ts`, `packages/claude-code-plugin/hooks/cron-guard.sh`, `packages/claude-code-plugin/hooks/session-capture.sh`, `packages/claude-code-plugin/README.md`, `scripts/plugin-hooks.test.mjs`, `packages/cli/test/handoff-wake-ps.test.ts`, `packages/cli/test/session-capture-hook.test.ts`, `scripts/perf/budgets/hooks.json` |
| S5 | PR5 | `packages/cli/src/commands/queue.ts`, `packages/mcp-server/src/server.ts`, `packages/core-ts/src/tool-surface.ts`, `packages/claude-code-plugin/commands/check.md`, `packages/claude-code-plugin/skills/tidegap/SKILL.md`, `packages/cli/README.md`, `packages/mcp-server/README.md`, the `apps/web/content/docs` pages that describe `queue list` and `check_queue_status`, `packages/cli/test/queue.test.ts`, `packages/mcp-server/test/server.task-visibility.test.ts`, `packages/mcp-server/test/server.smoke.test.ts`, `scripts/qa/cli-flows.mjs` and `scripts/qa/mcp-tools.mjs` (only where they assert list output), `scripts/qa/docs-drift*.mjs` (only a rule that names the old wording), `scripts/perf/budgets/output.json` |
| S6 | PR6 | `.github/workflows/ci.yml`, `packages/cli/vitest.config.ts` |
| S7 | PR7 | `packages/core-ts/package.json`, `pnpm-lock.yaml`, `packages/core-ts/src/storage/sqlite.ts` (error text only), `.github/workflows/ci.yml`, the install page in `apps/web/content/docs`, `packages/cli/README.md` (install section), `packages/core-ts/test/storage.test.ts`, `scripts/perf/budgets/install.json` |

S1/S6/S7 share `ci.yml` and S2/S7 share `sqlite.ts`, S3/S7 share `core-ts/package.json`, S5/S7 share `packages/cli/README.md`: in every case the later stream starts only after the earlier one has merged.

### System-Wide Impact

- **Ledger:** three new indexes on a shared file that 0.29.x processes keep open. Index creation runs once per ledger on the first 0.30 open and takes the write lock for its duration (measured by the harness at 20,000 tasks; reported). Each insert and update maintains three more index entries.
- **Agent context:** R9 changes what agents read from `/tidegap:check` and `check_queue_status`. The new contract is stated in R9 and AE1-AE2, and the texts that describe it change in the same PR.
- **`qa ui`:** no PR edits the page server or the page. PR3 changes how `tidegap ui` loads its command module (and, if V2 wins, where the bundle lives), and PR2 changes the indexes the page server's queries use. The orchestrator runs `pnpm qa ui` once on `main` after the last merge.
- **Python core:** gets the indexes only; it has no quota, re-plan or result-file sweep. A mixed-ledger test proves both cores open, read and write a ledger the other migrated.

### Risks

| Risk | Mitigation |
|---|---|
| A SQL prefilter drops a row the JS path acted on (a silent partial path). | KTD4: JS predicate kept; acted-on ids compared with the unfiltered path in `sweep-bounds.test.ts` on mixed fixtures (quota rows with a null kind, legacy rows, job occurrences). |
| The thin entry prints different bytes than commander. | `entry.test.ts` compares `--version` and `-V` output and exit code with `buildProgram()`'s output; any other argv goes to commander. |
| A lazy import failure turns into a silent fallback (for example plain `fetch` without the limit dispatcher). | U7 test: a failed `undici` import raises the same error the static import raised. |
| The bundle variant breaks a path that only users hit (runtime sync, daemon units, subpath imports). | KTD7 eligibility guards; `pnpm qa release` and `pnpm qa cli` on the winner. |
| The cron-guard early exit lets a scheduler command through. | KTD8 superset rule; AE3 differential corpus; `TIDEGAP_GUARD_FULL=1` switch. |
| Index creation on a very large ledger blocks another process past `busy_timeout`. | Harness reports creation time at 20,000 tasks; the stop condition fires if it exceeds the 5 s busy timeout at 20,000 tasks. |

---

## Implementation Units

### Unit Index

| U-ID | Title | Key files | Depends on |
|---|---|---|---|
| U1 | Harness runner, probes, seeds, workloads | `scripts/perf/*` | none |
| U2 | Budgets, 0.29.1 baseline, CI job | `scripts/perf/budgets/*`, `scripts/perf/baseline/0.29.1.json`, `ci.yml` | U1 |
| U3 | Three ledger indexes in both cores | `storage/sqlite.ts`, `core-py scheduler.py` | PR1 |
| U4 | Status-filtered sweeps and budget read | `quota.ts`, `scheduler.ts` | U3 |
| U5 | Bounded store reads; waiter check bound | `storage/sqlite.ts`, `handoff.ts` | U3 |
| U6 | Thin `dist/index.js` | `cli/src/index.ts`, `cli/src/program.ts` | PR1 |
| U7 | Lazy `undici` and `Intl` | `providers/http.ts`, `channels/notice.ts`, `notice-language.ts` | PR1 |
| U8 | Measured start-up comparison | `cli/src/program.ts`, `cli/package.json`, core entry | U6, U7 |
| U9 | Waiter: one pid per `ps` | `handoff/waiter.ts` | PR1 |
| U10 | Cron guard early exit | `hooks/cron-guard.sh` | PR1 |
| U11 | Session capture: `kill -0` | `hooks/session-capture.sh` | PR1 |
| U12 | Bounded `queue list` text; indexed show and cancel-all | `commands/queue.ts` | PR2 |
| U13 | Bounded MCP `check_queue_status` | `mcp-server/src/server.ts` | PR2 |
| U14 | Plugin, skill and docs for the bounded lists | `check.md`, `SKILL.md`, docs | U12, U13 |
| U15 | Timezone CI jobs skip the process-level file | `ci.yml`, `vitest.config.ts` | PR1 |
| U16 | `better-sqlite3` optional peer with a clear error | `core-ts/package.json`, `storage/sqlite.ts` | owner, PR3, PR5 |
| U17 | CI without the forced native rebuild on Node 22 and 24 | `ci.yml` | U16 |

### PR1: `perf/harness`

Waits on: nothing.

### U1. Harness runner, probes, seeds, workloads

- **Goal:** R1. One command measures every scout workload in an isolated HOME and writes JSON plus a table.
- **Files:** `scripts/perf/run.mjs`, `scripts/perf/workloads.mjs`, `scripts/perf/seed.mjs`, `scripts/perf/hot-queries.mjs`, `scripts/perf/report.mjs`, `scripts/perf/probes/node-preload.mjs`, `scripts/perf/probes/path-shims.mjs`, `scripts/perf/fixtures/schema-0.29.1.sql`, `scripts/perf/perf.test.mjs`, `package.json`, `.gitignore`, `CLAUDE.md`.
- **Approach:**
  - CLI: `pnpm perf [--ledgers 0,1k,20k] [--only <ids>] [--runs <n>] [--out <file>] [--compare <baseline>] [--check] [--schema 0.29.1]`. Results go to `perf-results/` (gitignored). `--check` prints `PASS` or one line per failed budget with the result path, like `pnpm qa`.
  - Seeds (deterministic): one real task queued through the CLI with the fake `claude`, then cloned with SQL. Mix at 1,000 and 20,000: 85 % completed, 8 % failed, 2 % cancelled, 5 % scheduled 2-41 h ahead (nothing due); 10 % of finished tasks unread; 2,000-character result text; 4 events per finished task; 50 daily prompt jobs at 20,000. Ledgers are cached per schema hash under the temp dir and removed by `--clean`. `--schema 0.29.1` drops every index that `fixtures/schema-0.29.1.sql` does not list, to measure the first open after an upgrade. `schema-0.29.1.sql` is the DDL of a ledger created by 0.29.1 (`.schema` output), the same fixture PR2's migration tests load.
  - Workloads (every scout workload): `node -e 0` floor; `--version`; `status`, `queue list` (text and `--json`), `queue show`, `plan --by 24h`, `grid`, `usage`; `queue list --unread --hook --hook-input -`; `queue notices --hook --hook-input -`; the plugin wrapper; every hook script in its common and active case (cron guard at 167 B, 5.5 KB, 200 KB heredoc and plain, bypass mode; session capture with 0 and 30 live files); a 30 s waiter under a process named `claude` with `TIDEGAP_HOOK_PID`; `tick --once` idle at each size; OpenClaw `runDispatchTick` with a stub SDK; MCP start, `tools/list` bytes and `check_queue_status` bytes; page server start, RSS, one snapshot after an external commit, the finished list and a detail (report-only, wave 2); channels daemon idle 60 s (report-only); `npm pack --dry-run --json` size and file count per package; always-loaded plugin text bytes (command `description` and `argument-hint` lines plus the skill frontmatter description); Python `import tidegap` (report-only, skipped in CI).
  - Hot queries: `hot-queries.mjs` lists the SQL shapes (by regex id) whose plan must not contain `SCAN tasks`; it runs `EXPLAIN QUERY PLAN` on each fixture. In PR1 the list is recorded but only reported, because U3 adds the indexes.
- **Patterns:** `scripts/qa/env.mjs` (`createQaEnv`), `scripts/qa/gate.mjs` (PASS / FAIL output shape), scout B's SQL-counting preload description (wrap `DatabaseSync.prototype.prepare` and the `StatementSync` methods).
- **Test scenarios (`scripts/perf/perf.test.mjs`, `node --test`):**
  - Seeding twice with the same arguments gives the same row counts per status, unread count, job count and the same content hash.
  - The preload counts exactly 3 statements and 2 returned rows for a scripted 3-statement run.
  - The PATH shims count 4 programs for a scripted `sh -c 'tr | sed | grep'`.
  - A workload whose binary is not Node prints `n/a` for Node-only metrics, and `--check` treats `n/a` on an enforced metric as a failure with the metric named.
  - The harness never reads the real HOME: a run with `HOME` pointing at a sentinel folder leaves it unchanged.
- **Verification:** `pnpm perf --runs 7` prints the table for all workloads on `main`; `node --test scripts/perf/perf.test.mjs` passes.
- **Rollback:** dev-only tool; no user impact.

### U2. Budgets, 0.29.1 baseline, CI job

- **Goal:** R2. Load-independent budgets are enforced in CI; the 0.29.1 baseline is committed.
- **Files:** `scripts/perf/budgets/{ledger,cli-start,hooks,output,packages,plugin-text,install}.json`, `scripts/perf/baseline/0.29.1.json`, `.github/workflows/ci.yml`, `package.json` (preflight list).
- **Approach:**
  - Each budget names a workload, a ledger size, a metric and a maximum. PR1 sets each maximum to the baseline value (plus 2 % for tarball bytes). Enforced metrics only: modules and bytes loaded; programs started; node starts per wrapper call; `ps` calls naming more than one pid; SQL statements, rows returned and ledger opens per idle tick and per OpenClaw sweep; hot-query plans; plugin text bytes; tarball bytes and files; list reply bytes; packages with install scripts.
  - The baseline JSON holds every metric including wall times, with the machine, Node version and load next to the wall numbers.
  - CI: one job `perf budgets` on Node 24, after build, runs `pnpm perf --check --runs 1` (counts need one run). Target job time ≤ 6 min.
- **Test scenarios:** `perf.test.mjs` covers the budget check: a metric above its maximum fails with its name; a missing metric fails; a wall metric is never enforced.
- **Verification:** `pnpm perf --check` prints `PASS` on `main`; the CI job is green on the PR.
- **Rollback:** remove the CI job; no user impact.

### PR2: `perf/ledger-reads`

Waits on: PR1 merged.

### U3. Three ledger indexes in both cores

- **Goal:** R3.
- **Files:** `packages/core-ts/src/storage/sqlite.ts` (`ensureColumns`), `packages/core-py/src/tidegap/scheduler.py` (beside `tasks_job_idx`), `packages/core-ts/test/storage-indexes.test.ts` (new), `packages/core-py/tests/test_indexes.py` (new), `scripts/perf/budgets/ledger.json`.
- **Approach:** add the three indexes of KTD3 after the existing index statements, in both cores, with the same names and columns.
- **Before (scouts):** unread query at 20,000 tasks 227.7 ms (1,800 unread) and 408.5 ms (0 unread); 21.2 ms at 1,000. Notice scan 13-16 ms at 20,000. Job query per sweep of 50 jobs 10.7 ms.
- **Acceptance (harness):** enforced: the unread, session-notice, live-job and claim-CAS subquery plans use the new indexes and contain no `SCAN tasks`. Reported: unread query at 20,000 ≤ 5 ms with 0 unread and ≤ 36 ms with 1,800 unread; ≤ 2 ms at 1,000; first open of a 0.29.1-schema 20,000-task ledger (index creation) ≤ 1 s.
- **Test scenarios:**
  - TS: load `scripts/perf/fixtures/schema-0.29.1.sql` plus 50 rows, open with `TaskStore`, assert the three indexes, assert every row and event unchanged, reopen (no-op), then re-run the 0.29.1 DDL on the migrated file (no error).
  - TS: two stores open the same 0.29.1 file in sequence; both succeed.
  - TS: `claimScheduled` still refuses a second run of a job while one is `running` or `submitted` (existing `jobs-store.test.ts` and `cross-process.test.ts` stay green; one new case with the new index present).
  - Python: open the same fixture with the Python store, assert the same three index names and columns; a ledger migrated by TS opens and writes in Python, and one migrated by Python opens in TS (pattern of `test_mixed_ledger_receipts.py`).
- **Existing suites:** `storage.test.ts`, `jobs-store.test.ts`, `cross-process.test.ts`, `session-notices.test.ts`, core-py `test_task_visibility.py`, `test_jobs_ledger.py`.
- **Verification:** `pnpm --filter @tidegap/core test`; `cd packages/core-py && .venv/bin/python -m pytest && .venv/bin/ruff check .`; `pnpm perf --check`.
- **Rollback:** revert. A ledger keeps the unused indexes harmlessly; `DROP INDEX` is safe by hand.

### U4. Status-filtered sweeps and budget read

- **Goal:** R4 for the tick and the OpenClaw sweep (one root cause: scout B F1 and scout C #1).
- **Files:** `packages/core-ts/src/scheduler.ts` (`listPersistedTasks(filter?)` passes a `TaskListFilter` to the store; `getCarbonBudgetStatus` reads `{ status: "completed", completedSince: <window start> }`), `packages/core-ts/src/quota.ts` (`sweepQuotaDeadlines` reads `{ status: ["queued", "scheduled"], deadlineKind: "quota_reset" }`; `replanSweep` reads `{ status: "scheduled" }`), `packages/core-ts/test/sweep-bounds.test.ts` (new), `packages/core-ts/test/quota.test.ts`, `packages/core-ts/test/budget.test.ts`.
- **Approach:** KTD4. The JS filters stay as they are. `completedSince` comes from U5. The job sweep gets faster through `tasks_job_status_idx` with no code change.
- **Before (scouts):** idle `tick --once` 143 ms (empty), 175 ms (1,000), 901 ms (20,000 + 50 jobs), 46,391 rows read, 654 MB max RSS; the two sweeps are 55 % of the 20,000 profile. OpenClaw `runDispatchTick` idle: 1.4 ms (0), 35.1 ms (1,000), 587 ms (20,000).
- **Acceptance (harness, 20,000 + 50 jobs):** enforced: idle tick rows returned ≤ 10,000; OpenClaw sweep rows returned ≤ 1,200 (the fixture has 1,000 open rows); statements per idle tick ≤ baseline. Reported: idle tick median ≤ 260 ms and max RSS ≤ 160 MB; OpenClaw sweep ≤ 10 % of its 0.29.1 baseline on the same fixture; idle tick at 1,000 ≤ 160 ms.
- **Test scenarios (`sweep-bounds.test.ts`):** on a mixed fixture (quota rows with each status, legacy rows with a null `deadline_kind`, pinned and unpinned scheduled rows, job occurrences, finished rows), the task ids each sweep reschedules equal the ids the 0.29.1 path (`list()` then the same JS filter) reschedules, for `now` before, at and after a quota reset. The carbon-budget status equals the unfiltered computation for each window kind, including a row completed exactly at the window start.
- **Existing suites:** `quota.test.ts`, `series.test.ts`, `jobs-sweep.test.ts`, `job-cadence.test.ts`, `budget.test.ts`, `tick.test.ts` (core and CLI), `jobs-tick.test.ts`, OpenClaw `plugin.test.ts`.
- **Verification:** core, CLI and OpenClaw tests; `pnpm perf --check`; `pnpm qa cli`; `pnpm qa mcp`.
- **Rollback:** revert. No user switch: the acted-on set is proven equal.

### U5. Bounded store reads; waiter check bound

- **Goal:** R4 for the waiter check; the store API that U12 and U13 use (R8, R9).
- **Files:** `packages/core-ts/src/storage/sqlite.ts` (`TaskListFilter` gains `parentTaskId` and `completedSince`; new `countByStatus(filter)`; `listResultFilesDue({ completedSince })`), `packages/core-ts/src/handoff.ts` (`wakeTasksToCome` passes its existing age bound, KTD5), `packages/core-ts/test/session-notices.test.ts`, `packages/core-ts/test/sweep-bounds.test.ts`.
- **Approach:** `parentTaskId` uses `tasks_parent_idx`; `completedSince` uses `tasks_status_completed_idx`. The JS age filter in `wakeTasksToCome` stays. The tick's `resultFileSweep` keeps calling `listResultFilesDue()` with no bound (KTD5). PR2 does not touch `packages/core-ts/src/index.ts`.
- **Before (scouts):** `listResultFilesDue` full scan 0.8 ms at 1,000 and 17-21 ms at 20,000 per waiter check; about 30 ms CPU per external commit per waiter at 20,000.
- **Acceptance:** enforced: the bounded due-result plan uses `tasks_status_completed_idx`. Reported: waiter check ≤ 2 ms at 20,000.
- **Test scenarios:** `wakeTasksToCome` returns the same records as the 0.29.1 path for rows just inside and just outside `SESSION_NOTICE_MAX_AGE_MS`, for one session and for all sessions. `countByStatus` equals counting `list()` per status, with each filter. `list({ parentTaskId })` equals `list().filter(parentTaskId)`.
- **Existing suites:** `session-notices.test.ts`, `wake-marker-race.test.ts`, `handoff-progress.test.ts`, CLI `handoff-wake.test.ts`, `handoff-results.test.ts`, `handoff-notices.test.ts`.
- **Verification:** as U4.
- **Rollback:** revert.

### PR3: `perf/cli-start`

Waits on: PR1 merged.

### U6. Thin `dist/index.js`

- **Goal:** R5 for `--version`, which the wrapper gate, the SessionStart hook and the Mac app (every 5 min) run.
- **Files:** `packages/cli/src/index.ts` (thin), `packages/cli/src/program.ts` (new; `buildProgram`, `readCliVersion` and the command registry move here), `packages/cli/test/entry.test.ts` (new), `packages/cli/test/version.test.ts`, `packages/cli/test/bin-alias.test.ts`, CLI tests importing from `src/index`.
- **Approach:** KTD6. The `isDirect` check and the error handler move with the program; the thin entry keeps the shebang and the executable bit.
- **Before (scouts):** `--version` 109.5 ms, 419 modules; wrapper overhead 108-122 ms; SessionStart (startup) 230.3 ms with 2 node starts.
- **Acceptance:** enforced: `--version` loads ≤ 5 non-builtin modules. Reported: `--version` ≤ 35 ms; wrapper overhead ≤ 40 ms; SessionStart (startup) ≤ 150 ms.
- **Test scenarios:** `--version` and `-V` print the same bytes and exit code as commander's `.version()` output from `buildProgram()`; `--version --json`, `-V extra` and no arguments go to commander and match 0.29.1 output; the entry works when started through a symlink (the global `bin` link) and through `node <path>/dist/index.js`.
- **Existing suites:** `version.test.ts`, `bin-alias.test.ts`, `install.test.ts`, `legacy-names.test.ts`, `scripts/plugin-hooks.test.mjs`.
- **Verification:** CLI tests; `pnpm qa cli`; `pnpm qa release`.
- **Rollback:** patch release reverting the entry.

### U7. Lazy `undici` and `Intl`

- **Goal:** R5. Commands that make no HTTP call load no `undici`; the two `Intl` objects are built on first use.
- **Files:** `packages/core-ts/src/providers/http.ts`, `packages/core-ts/src/index.ts` (re-export stays, without forcing the import), `packages/core-ts/src/channels/notice.ts`, `packages/core-ts/src/notice-language.ts`, `packages/core-ts/test/http-limit.test.ts`, `packages/core-ts/test/notice-language.test.ts`, `packages/core-ts/test/channels-notice.test.ts`.
- **Approach:** `undici` is imported on the first `httpFetch` or `limitDispatcher` use and cached for the process. The existing "bundle without undici" behaviour (an empty alias means Node's own `fetch`) stays as it is. A failed import raises the same error a failed static import raised.
- **Before (scouts):** 110 `undici` modules (1,105 KB) and 23.5 ms on every start; two `Intl` objects 10 ms.
- **Acceptance:** enforced: 0 `undici` modules for `--version`, `status`, `queue list`, `queue list --unread --hook`, `queue notices --hook`. Reported: `queue notices --hook` ≤ 85 ms (from 112.8).
- **Test scenarios:** the dispatcher limit still applies on the first and the second request; a simulated import failure surfaces as an error, not as a plain `fetch`; grapheme cuts and language names are byte-identical to 0.29.1 for the existing vectors.
- **Existing suites:** `http-limit.test.ts`, `providers.test.ts`, `notice-language.test.ts`, `channels-notice.test.ts`, `channels-format.test.ts`.
- **Verification:** core and CLI tests; `pnpm perf --check`.
- **Rollback:** revert.

### U8. Measured start-up comparison

- **Goal:** R5. Pick the start-up form by measurement (KTD7) and lock its counts into the budget.
- **Files:** `packages/cli/src/program.ts` (lazy subcommand imports), `packages/cli/package.json` (build script; a bundler devDependency only if V2 wins), `pnpm-lock.yaml` (V2 only), `packages/core-ts/package.json` and one new core entry file (V1 narrow entry only), `scripts/perf/budgets/cli-start.json`, `scripts/perf/budgets/packages.json`.
- **Approach:** run the ce-optimize loop: build each variant, run `pnpm perf --only <start-up workloads> --runs 7` in the same load window, apply the eligibility guards, keep the winner, delete the losers' code. Record the comparison table in the PR description. V3 respects `NODE_DISABLE_COMPILE_CACHE` and is guarded for Node versions without `module.enableCompileCache`.
- **Before (scouts):** hook and command starts 104.5-113 ms, 419 modules, about 3.0 MB; scout A's all-fixes prototype 46.6-48.9 ms with output hash-identical on 6 commands.
- **Acceptance:** enforced: the winner's module and byte counts per workload (V1 target: hook commands ≤ 120 modules and ≤ 900 KB). Reported: every CLI start ≤ floor + 30 ms median; waiter RSS after 60 s (reported only).
- **Test scenarios:** for every command the harness runs, stdout, stderr and exit code are hash-identical to 0.29.1 on the 0 and 1,000 fixtures; a command module that fails to load raises its error (no partial program); `ui` finds its static files from the installed layout.
- **Existing suites:** the whole CLI suite (`pnpm --filter @tidegap/cli test`), `compat/test/shims.test.mjs`, `scripts/qa/release-pack.mjs` through `pnpm qa release`.
- **Verification:** the gate; `pnpm qa cli`; `pnpm qa release`; `pnpm perf --check`.
- **Rollback:** V3: `NODE_DISABLE_COMPILE_CACHE=1`. V1 or V2: patch release reverting the build.

### PR4: `perf/hooks-waiter`

Waits on: PR1 merged.

### U9. Waiter: one pid per `ps`

- **Goal:** R6. Same liveness checks, cheap `ps` calls.
- **Files:** `packages/cli/src/handoff/waiter.ts` (`psIdentity`), `packages/cli/test/handoff-wake-ps.test.ts`, `scripts/perf/budgets/hooks.json`.
- **Approach:** one `ps -o pid=,ppid=,uid=,lstart=,comm= -p <pid>` per pid. A failed call keeps today's per-pid rule: `null` for a pid that may still run, so one bad poll does not end the wait.
- **Before (scouts):** 0.26 s user + 1.89 s sys per 60 s with `TIDEGAP_HOOK_PID`; a two-pid `ps` costs 0.11-0.12 s sys, a one-pid `ps` about 0.
- **Acceptance:** enforced: no `ps` call names more than one pid. Reported: ≤ 0.15 CPU-s per 60 s, children included.
- **Test scenarios:** a pid that is gone, a pid reused by another process (different `lstart`), a pid whose parent changed, and a `ps` that times out each give the same result as 0.29.1; output order matches the input pids.
- **Existing suites:** `handoff-wake-ps.test.ts`, `handoff-wake.test.ts`, `handoff-wake-process.test.ts`.
- **Verification:** CLI tests; `pnpm perf --check`.
- **Rollback:** revert.

### U10. Cron guard early exit

- **Goal:** R6, AE3.
- **Files:** `packages/claude-code-plugin/hooks/cron-guard.sh`, `scripts/plugin-hooks.test.mjs`, `packages/claude-code-plugin/README.md` (one line on `TIDEGAP_GUARD_FULL`).
- **Approach:** KTD8, placed after the input read and the mode check. The early exit uses at most `tr` and one `grep`.
- **Before (scouts):** 38.6 ms and 22 programs at 167 B; 51.1 ms at 5.5 KB; 574.6 ms at 200 KB plain; 10.0 ms in bypass mode.
- **Acceptance:** enforced: ≤ 8 programs on a non-matching 167 B command. Reported: ≤ 20 ms (167 B), ≤ 25 ms (5.5 KB), ≤ 60 ms (200 KB plain).
- **Test scenarios:** the differential of AE3, run inside `plugin-hooks.test.mjs` with the guard executed twice (early exit on and `TIDEGAP_GUARD_FULL=1`): every existing case plus new evasion cases (quoted rule words, `cron\` line continuation, a variable binary with `jobs add --command`, `queue "add" --runner command`, a heredoc that holds a rule word, 200 KB of text with and without a rule word). A crontab edit still asks; `crontab -l` still passes.
- **Existing suites:** `scripts/plugin-hooks.test.mjs`, `scripts/qa/docs-drift-plugin.test.mjs`.
- **Verification:** `node --test scripts/plugin-hooks.test.mjs`; `pnpm perf --check`.
- **Rollback:** `TIDEGAP_GUARD_FULL=1` in the environment that starts `claude`; revert in a patch release.

### U11. Session capture: `kill -0`

- **Goal:** R6. The stale-file check costs no process per live session.
- **Files:** `packages/claude-code-plugin/hooks/session-capture.sh`, `packages/cli/test/session-capture-hook.test.ts`.
- **Approach:** `kill -0 "$n" 2>/dev/null || rm -f "$old"`. A pid owned by another user (EPERM) is removed too: capture files belong to this user's `claude` processes, so such a pid was reused and the file is stale (pure gain: 0.29.1 kept that stale file).
- **Before (scouts):** 81.6 ms with 30 live files (14 programs + 30 `ps`); 25.5 ms with none.
- **Acceptance:** enforced: ≤ 14 programs with 30 live files. Reported: ≤ 30 ms.
- **Test scenarios:** a live pid's file stays; a dead pid's file goes; the hook's own file stays; a non-numeric name is skipped.
- **Existing suites:** `session-capture-hook.test.ts`, `session-capture.test.ts`.
- **Verification:** CLI tests; `pnpm perf --check`.
- **Rollback:** revert.

### PR5: `perf/bounded-lists`

Waits on: PR2 merged.

### U12. Bounded `queue list` text; indexed show and cancel-all

- **Goal:** R8, R9 (AE1, AE2).
- **Files:** `packages/cli/src/commands/queue.ts` (`runQueueList`, `renderQueue`, `--all`; `queue show` children via `list({ parentTaskId })`; `queue cancel --all` via a status filter), `packages/cli/test/queue.test.ts`, `scripts/qa/cli-flows.mjs` (only list assertions), `scripts/perf/budgets/output.json`.
- **Approach:** KTD9. The last line's text is fixed in AE1. The table rows themselves keep 0.29.1's format.
- **Before (scouts):** `queue list` at 20,000: 0.86 s, 316 MB, 3.3 MB text (1,000: 167 KB). `queue show` at 20,000: 470 ms.
- **Acceptance (20,000 fixture, 1,000 open rows):** enforced: rows returned ≤ 1,020 plus the count query; text ≤ 180 KB; at 1,000 text ≤ 12 KB. Reported: ≤ 250 ms and ≤ 130 MB; `queue show` ≤ 160 ms.
- **Test scenarios:** AE1 and AE2; `--status completed` without `--all` is bounded with the last line; `--series` and `--session` filters then the bound; `--json`, `--hook` and `--all` byte-identical to 0.29.1 on the same fixture; `queue show` children and `queue cancel --all` targets equal 0.29.1.
- **Existing suites:** `queue.test.ts`, `queue-watch.test.ts`, `handoff-notices.test.ts`, `status.test.ts`.
- **Verification:** CLI tests; `pnpm qa cli`; `pnpm perf --check`.
- **Rollback:** `--all` gives the 0.29.1 text; revert in a patch release.

### U13. Bounded MCP `check_queue_status`

- **Goal:** R8, R9 for MCP hosts.
- **Files:** `packages/mcp-server/src/server.ts` (`check_queue_status` without a task id: counts, open tasks, 20 newest finished, the last line naming `all: true`; children through `list({ parentTaskId })`), `packages/core-ts/src/tool-surface.ts` (the optional `all` parameter), `packages/mcp-server/test/server.task-visibility.test.ts`, `packages/mcp-server/test/server.smoke.test.ts`, `scripts/qa/mcp-tools.mjs` (only list assertions).
- **Approach:** KTD9. `formatQueueSummary` keeps its line format; only the selection and the last line change.
- **Before (scouts):** reply 94 B (0), 125 KB (1,000), 2.83 MB and 389 ms and 741 MB RSS (20,000).
- **Acceptance:** enforced: reply ≤ 180 KB at 20,000 and ≤ 12 KB at 1,000; `tools/list` bytes ≤ baseline + 300 B. Reported: ≤ 60 ms at 20,000.
- **Test scenarios:** the AE1 and AE2 shapes over MCP; `all: true` equals the 0.29.1 reply byte for byte; a task id request is unchanged.
- **Existing suites:** `server.task-visibility.test.ts`, `server.smoke.test.ts`, `server.protocol.test.ts`, `tool-surface-derivation.test.ts`, core `tool-surface.test.ts`, OpenClaw `tool-surface-derivation.test.ts`.
- **Verification:** MCP and core tests; `pnpm qa mcp`; `pnpm perf --check`.
- **Rollback:** `all: true`; revert in a patch release.

### U14. Plugin, skill and docs for the bounded lists

- **Goal:** R9: every text that parses or describes the two lists states the new contract.
- **Files:** `packages/claude-code-plugin/commands/check.md` (replace "there is no age cutoff" with the bound and `--all`), `packages/claude-code-plugin/skills/tidegap/SKILL.md`, `packages/cli/README.md`, `packages/mcp-server/README.md`, the `apps/web/content/docs` pages that describe `queue list` and `check_queue_status`, `scripts/qa/docs-drift*.mjs` (only a rule that names the old wording).
- **Approach:** a short "Performance" note in the CLI docs page: the bound, `--all`, and that `--json` is unbounded. No description or trigger phrase changes (KD4).
- **Test scenarios:** docs-drift passes; the skill passes the cheap-model acceptance from `skill-file-acceptance-by-a-cheap-model.md`; the plugin text budget does not grow.
- **Existing suites:** `scripts/qa/docs-drift-plugin.test.mjs`, `node scripts/qa/docs-drift.mjs`, `pnpm gen:docs:check`.
- **Verification:** the gate; `pnpm perf --check` (plugin-text budget).
- **Rollback:** revert with U12 and U13.

### PR6: `perf/ci-tz`

Waits on: PR1 merged.

### U15. Timezone CI jobs skip the process-level file

- **Goal:** less CI runner time with the same coverage.
- **Files:** `.github/workflows/ci.yml` (TZ jobs set an env that excludes the `ALONE` project), `packages/cli/vitest.config.ts` (honour that env).
- **Approach:** the implementer first checks that `handoff-wake-process.test.ts` formats no local time; if it does, the unit stops and reports.
- **Before (scouts):** the file takes 85.1 s in each of 5 jobs.
- **Acceptance:** reported: each TZ job about 85 s shorter; the node legs still run the file (test count unchanged there).
- **Test scenarios:** CI run on the PR shows the file in the node legs and not in the TZ legs.
- **Verification:** CI timing on the PR.
- **Rollback:** revert.

### PR7: `perf/optional-sqlite-peer` (waits for the owner)

Waits on: the owner's yes (OQ1); PR3, PR5 and PR6 merged.

### U16. `better-sqlite3` optional peer with a clear error

- **Goal:** R10, AE5.
- **Files:** `packages/core-ts/package.json` (KTD10), `pnpm-lock.yaml`, `packages/core-ts/src/storage/sqlite.ts` (the error in `openSqliteSync` names both install commands), `packages/core-ts/test/storage.test.ts`, the install page in `apps/web/content/docs`, `packages/cli/README.md` (install section), `scripts/perf/budgets/install.json`.
- **Approach:** dev installs keep `better-sqlite3` as a devDependency of core so the cross-backend tests still run.
- **Before (scouts):** runtime install warm 10.9 s, cold 17.0 s; `npm install @tidegap/mcp` cold 13.7 s.
- **Acceptance:** enforced: 0 packages with install scripts in the packed CLI's production tree. Reported: warm ≤ 1.5 s, cold ≤ 6 s.
- **Test scenarios:** AE5 with the backend loader stubbed to return no backend; on Node ≥ 22.5 with no `better-sqlite3`, every ledger test passes.
- **Verification:** the gate; `pnpm qa release`; `pnpm perf --check`.
- **Rollback:** `npm install -g better-sqlite3` restores the fallback on affected Node versions; revert puts it back in `optionalDependencies`.

### U17. CI without the forced native rebuild on Node 22 and 24

- **Goal:** shorter Node 24 job.
- **Files:** `.github/workflows/ci.yml`.
- **Approach:** keep the forced rebuild on the Node 20 leg only (the leg whose runner cache served a mismatched prebuild).
- **Before (scouts):** Node 24 install 38-63 s plus rebuild 34-57 s.
- **Acceptance:** reported: Node 24 job ≤ 300 s.
- **Verification:** CI on the PR.
- **Rollback:** revert.

---

## Verification Contract

| Check | Command | Applies to |
|---|---|---|
| Gate | `pnpm build && pnpm typecheck && pnpm gen:tests:check && pnpm gen:docs:check && node scripts/qa/docs-drift.mjs` | every PR |
| Unit tests | `pnpm --filter @tidegap/core test`, `--filter @tidegap/cli`, `--filter @tidegap/mcp`, `--filter @vitalini/tidegap` | PR2-PR5, PR7 |
| Python | `cd packages/core-py && .venv/bin/python -m pytest && .venv/bin/ruff check .` | PR2, PR7 |
| Script tests | `node --test scripts/perf/perf.test.mjs scripts/plugin-hooks.test.mjs` | PR1, PR4 |
| Perf budgets | `pnpm perf --check`; PR description: `pnpm perf --compare scripts/perf/baseline/0.29.1.json` table | every PR after PR1 |
| QA flows | `pnpm qa cli` (PR2-PR5), `pnpm qa mcp` (PR2, PR5), `pnpm qa release` (PR3, PR7); one at a time per stream | as listed |
| Browser QA | `pnpm qa ui`, once on `main` after the last merge, alone | orchestrator |
| Review | one `ce-code-review` pass per PR; Sonnet reviewers: PR1 1, PR2 2 (schema and parity; sweep and CAS semantics), PR3 2 (entry and packaging; output identity), PR4 2 (guard decisions; waiter), PR5 2 (agent-facing claims; MCP contract), PR6 0, PR7 1 | every PR |

Test runs and logs follow the repo rule: an agent reads a log with a grep for failures, never whole.

---

## Definition of Done

- Every unit's enforced acceptance number is in its area budget file, and `pnpm perf --check` passes on `main` after each merge.
- Every PR description shows the harness before and after table for its workloads.
- Every behaviour change is named in its unit (U11's stale-file removal, R9's bounded text, R10's install form); every other output is byte-identical by test.
- No file outside the stream lists changed; no loser variant code from U8 remains; no experiment code remains in any diff.
- CHANGELOG entries under `[Unreleased]` carry the measured numbers.
- After the last wave-1 merge (PR7 included only if the owner said yes): the orchestrator runs `pnpm qa ui` on `main`; cuts 0.30.0 in a release PR that commits `scripts/perf/baseline/0.30.0.json` and puts the 0.29.1 to 0.30.0 table in its description; after the owner's runtime update, repeats the footprint measurement (processes, CLI start cost, tick, hooks, context bytes, disk) read-only, with hooks run in an isolated HOME, and compares it with the 0.29.1 footprint.
- Each later-issue item from the Appendix exists as a GitHub issue with its measured gain.
- Worktrees of merged PRs are removed.

---

## Open Questions

- OQ1 (blocking PR7 only). Does the owner accept that a default install no longer carries `better-sqlite3`, so Node 20.18-22.4 users must install it once (`npm install -g better-sqlite3`) and get a clear error until they do? No other unit depends on the answer.

---

## Appendix

### Ranked candidates

Score = expected daily saving (CPU or wall seconds a day at the stated ledger size, using the usage assumptions) divided by risk (low 1, medium 2, high 4). Rejected and later items stay in the table. W1 = wave 1, W2 = wave 2.

| Rank | Candidate (source) | Cost today | How often | Expected gain | Risk | Wave | Decision |
|---|---|---|---|---|---|---|---|
| 1 | Waiter: one pid per `ps` (A1) | 2.15 CPU-s per min per waiter | always, ~4 waiters | ~9,800 CPU-s/day | low | W1 | do now: U9 |
| 2 | Status-filtered sweeps + indexes, CLI tick and OpenClaw (B F1, C #1) | tick 901 ms, OpenClaw 587 ms at 20k; 175 / 35 ms at 1k | 288/day tick, 1,440/day OpenClaw | 20k: ~197 s/day tick + ~845 s/day OpenClaw; 1k: ~7 s/day | low | W1 | do now: U3, U4 |
| 3 | Page snapshot reads narrow columns; channels heartbeat stops committing (B F2) | ~450 ms CPU per external commit at 20k | ~1,150 commits/day | ~516 CPU-s/day at 20k; start 441 → ~120 ms; RSS 392 → ~100 MB | low | W2 | held |
| 4 | Page server polls only while a client is connected (C) | 47.5 ms CPU/min | always | ~58 CPU-s/day at any size | low | W2 | held |
| 5 | Thin `--version` entry (A4) | 109.5 ms | ~350/day (app, wrapper, sessions) | ~29 s/day | low | W1 | do now: U6 |
| 6 | Bounded `queue list` text and MCP list (A9, B F7) | 3.3 MB / 2.83 MB at 20k; ~7.5k tokens per check | ~10/day | ~5.5k tokens per check, ~7 s/day at 20k | medium | W1 | do now: U12-U14 |
| 7 | Waiter check bound for due result files (A12) | 17-21 ms per check at 20k | ~288 commits/day × 4 waiters | ~22 s/day at 20k | low | W1 | do now: U5 |
| 8 | Cron guard early exit (A2) | 38.6 ms, 22 programs | ~2,000 Bash calls/day | ~43 s/day | medium | W1 | do now: U10 |
| 9 | Lazy `undici` and `Intl`; lazy subcommands vs bundle vs compile cache (A3, A5, A6, C #8) | ~85 ms over the floor per start | ~750 starts/day | ~41 s/day | medium | W1 | do now: U7, U8 |
| 10 | Tick result-file sweep watermark and housekeeping cadence (B F9, A12 tick half) | 27-90 ms per tick at 20k; attachments 2.6 ms per 1k folders | 288/day | ~17 s/day at 20k | medium | W2 | held |
| 11 | Unread-query index (A8) | 228-408 ms at 20k; 21 ms at 1k | ~40 sessions/day | ~12 s/day at 20k | low | W1 | do now: U3 |
| 12 | Idle-tick fast path (B F8) | ~154 ms above the floor after F1 | 288/day | ~44 s/day | high | W2 | held; only if the harness still shows the gap after rank 2 and rank 16 |
| 13 | Page list SQL `LIMIT`, list columns, one job query; detail children by index (B F3, C #9) | 663 ms per refresh, 309 ms per detail at 20k | per task event, per detail | ~10 s/day + 1.4 MB per refresh | low | W2 | held (the core filter lands in U5) |
| 14 | Forecast memo per process and hour, disk cache, skip the mock `clean_window` fetch (B F4) | 1 fetch per tick + 1 per dispatch | 288+/day | 288 → ≤24 fetches/day (latency not measured) | low-medium | W2 | held |
| 15 | Mac app version check from `package.json` (C #6) | 113 ms per check | 288/day | ~7.5 s/day after U6 | medium | W1 | later issue |
| 16 | One ledger open per tick, one pending read, lock start time without `ps` (B F10) | ~18 ms + 1 child per tick at 20k | 288/day | ~5 s/day | low | W2 | held |
| 17 | Session capture `kill -0` (A11) | 1.9 ms per live session | ~40 sessions/day × 30 files | ~2.3 s/day | low | W1 | do now: U11 |
| 18 | SessionStart from a state file (A10) | ~50 ms after U6 | ~40/day | ~2 s/day | medium | W1 | later issue |
| 19 | EIA line once a day; log rotation by size (B F5) | 176 B per tick; logs never rotated | 288/day | 50.7 → 19.3 KB/day; files bounded | low | W2 | held |
| 20 | Provider `raw` out of the hot row (B F6) | 40 % of the ledger | every write and scan | 8.40 → 5.05 MB per 1k tasks | medium | W1 | later issue |
| 21 | Page static files with gzip, ETag, no per-request read (B) | 447 KB per page open | per open | 447 → 123 KB | low | W2 | held |
| 22 | Mac app releases the hidden page (C #4) | 1.42 MB + 3 requests per task event | per task event | not measured on the real app | low-medium | W1 | later issue |
| 23 | TZ jobs skip the process-level file; injectable waiter floor (C #5) | 85.1 s per job | per CI run | ~170 runner-s per run (skip) | low (skip), medium (floor) | W1 | do now: U15 (skip); floor: later issue |
| 24 | `better-sqlite3` optional peer; no forced rebuild on 22/24 (C #2, #7) | install 10.9 s warm, 17.0 s cold; CI +40-60 s | per install, per CI run | warm 1.07 s, cold 5.96 s | medium | W1 | owner gate: U16, U17 |
| 25 | OpenClaw schemas without full typebox (C #10) | 193 KB of a 764 KB bundle | per gateway start | ~190 KB | medium | W1 | later issue |
| 26 | Trim MCP tool descriptions | 32,187 B `tools/list` (~8k tokens) | per opt-in MCP session | not estimated | medium | W1 | later issue (opt-in path, agent-facing contract) |
| 27 | Python `import tidegap` (`importlib.metadata`) (B) | 72 ms | per Python start | ~25 ms | low | W1 | later issue |
| 28 | One set of index names across cores (B) | two status and two enqueue indexes | every write | small write cost | medium | W1 | later issue |
| — | SessionStart one node start (A7) | 230 ms | ~40/day | covered by U6 | — | W1 | rejected: U6 makes the second start ~26 ms |
| — | Trim plugin descriptions (A) | ~890 tokens per session | every session | ~110 tokens | medium | W1 | rejected: small gain, risks trigger wording (KD4) |
| — | Read-only ledger open (A) | 1.2-2.3 ms per open | per start | ~1 ms | low | W1 | rejected: no measurable gain |
| — | Remove devDependencies before the runtime install (C #3) | cold 5.96 s | per runtime install | cold → 1.70 s | low | W1 | rejected: no such code path in the repo; `npm install -g` skips devDependencies |
| — | Drop the redundant old indexes | index upkeep | every write | small | medium | W1 | rejected: 0.29.x readers re-create them on every open |
| — | Remove `.map` files from OpenClaw (C) | none exist | — | 0 | — | — | rejected: nothing to act on; KD5 |
| — | Timer tolerance, App Nap, longer app poll (C) | 0.0 % CPU live | — | ~0 | — | W1 | rejected by the scout's evidence |
| — | Ledger retention or `VACUUM` | ledger grows | — | disk | — | — | out of scope (signed audit trail) |
| — | 34 resident MCP servers (footprint) | ~228 MB RSS | per pre-0.29 session | — | — | — | no action: 0.29.0 ships no `.mcp.json`; they end as sessions restart |

### Wave 2 notes for the Rust decision

Requirements a Rust daemon inherits (each is a correctness or cost rule, not Node-specific):

- Rank 3: a change snapshot must not read every row and column; the channels heartbeat must not commit to the watched ledger every ~100 s.
- Rank 4: poll the ledger only while a page client is connected.
- Rank 10: the result-file sweep uses a `completed_at` watermark with a lag margin plus a periodic full scan, never a hard age bound (KD1).
- Rank 12: any idle fast path expresses every sweep trigger as an explicit indexed check, so a missed trigger cannot become a silent partial path.
- Rank 13: list endpoints push `LIMIT` into SQL and use the parent index.
- Rank 14: a forecast cache states its invalidation rule (region and hour) and is tested against a stale read.
- Rank 19: log rotation by size; a constant warning is not repeated every tick.
- Rank 21: static files compressed and cacheable.

Costs that disappear in a Rust daemon by construction: module loading and start-up on every tick (most of the 143 ms empty idle tick), per-tick re-opening of the ledger (rank 16, one connection), the `ps` and `sysctl` child processes if the daemon keeps its own start time, and the per-process EIA line. The page-server snapshot's JSON parsing cost shrinks but its row count does not, so rank 3 stays a requirement.
