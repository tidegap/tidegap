---
title: Core Leftovers Of The Busy-Ledger Reviews - Plan
type: fix
date: 2026-12-23
topic: core-leftovers
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

# Core Leftovers Of The Busy-Ledger Reviews - Plan

## Goal Capsule

- **Objective:** Every task row in the ledger tells the truth about its state. A task whose process ended reaches a final state with the normal failure notice. A refused create never hides a job that will run. A sweep never fails a task that another writer just moved.
- **Means:** C: the budget fail gets the timing guard the other plan writes already have (KTD1). B: a create whose clean-up was refused names the job it left (KTD2). A: a closure row records its owner process in the ledger, and the locked tick fails the rows of a dead owner as interrupted (KTD3-KTD6).
- **Authority:** R1-R6 and the owner decisions in Scope Boundaries are fixed. The KTDs own the mechanism. A unit overrides neither.
- **Stop conditions:** stop and report when a test shows a row of a live owner failed (R2); when the widened read of U5 adds a statement to the idle tick or breaks a `pnpm perf --check` budget (R5); when an older runtime's row without the owner fact is failed (R3).
- **Execution profile:** three PRs, sequential. PR 1 holds U1-U3 (C and B, no schema). PR 2 holds U4 alone (the owner fact, a ledger data-contract change). PR 3 holds U5-U6 (the readers). The decisions: C do, B do, A do (last).

---

## Product Contract

### Summary

Three leftovers of the busy-ledger reviews (#407, #409) were reproduced on main. Each one leaves a row or an answer that is not true. C and B are small and go first. A needs a new ledger fact, so it is two PRs: the fact alone, then its readers.

### Problem Frame

- **A. A closure row of a dead process stays non-final.** Library `defer`/`enqueue` (Node and Python) and MCP `schedule_task dispatch=false` write a row with no body. Only the process that wrote it can run it. When that process ends first, no sweep ends the row: the tick skips rows with no body, `deadTickRun` needs a tick dispatch, and the ledger has no fact that names the owner.
- **B. A refused job create can leave an active job.** `createJob` writes the job, then the first occurrence, then the job's pending id. When a busy ledger refuses a later write, `abandonJob` tries to remove the job, but the same lock holder refuses that write too. The job stays `active` and runs. The MCP answers "the task was not queued ... Try again", because it reads back a task id the job path never used.
- **C. The budget fail has no timing guard.** In `scheduleProviderCall` the budget branch fails the task with a compare-and-set on status only. Every other write of that function passes the row read before the forecast await (`before`). A timing change by another process during the await is overwritten.

### Reproductions (main at `35c1d1e3`, isolated `HOME`, throwaway scripts)

| | Steps | Result |
|---|---|---|
| A | A Node process enqueues two closure tasks with a deadline and exits. Two `tidegap tick --once`. Then the rows' deadline and window are moved one hour into the past, and one more tick. | Both rows stay `scheduled` after every tick (`0 inspected, 0 dispatched, 0 failed`). The `created` events hold only `{deadline}`. `tidegap status` says `Pending: none` (it counts by provider). The page's "Needs you" counts such a due row as late, so the badge stays up. Only `tidegap queue cancel` ends the row. |
| B | `createJob` (daily prompt job) with a second connection that takes `BEGIN IMMEDIATE` during the first forecast fetch; busy timeout 50 ms. | `createJob` throws `database is locked`. The job row stays `active` with its first run `scheduled`. The next `sweepJobs` keeps both. A retry, as the MCP answer invites, makes a second active job with its own run: two daily runs. |
| C | A stranded `queued` row with a carbon budget no window meets. `replanSweep` runs; during its forecast await another connection sets the row to `scheduled` with a later `not_before`, `scheduled_for` and `deadline`. | The row ends `failed` ("No window inside the deadline keeps the task under ..."). The other writer's `not_before` and `scheduled_for` are gone: the sweep wrote back its stale copy. A lost update, not only a wrong status. |

### Decisions

| | Decision | Cost | Value at the owner's scale (one Mac, a daily user, several sessions and MCP servers on one ledger) |
|---|---|---|---|
| C | **Do** (PR 1) | One unit, both twins, a shared fixture case. | A reschedule, a postpone or a pin of a budget task that meets a sweep's forecast read turns into a failure and loses the user's new times. Rare (budget tasks only), but silent and data-losing. Two sweepers on one ledger is a supported setup (the tick daemon, an OpenClaw gateway's loop with no tick lock, the Python tick). |
| B | **Do** (PR 1) | Two units, Node only. | A refused create of a repeating task says "not queued", the job runs anyway, and the invited retry doubles every run. Several sessions on one ledger make a busy ledger a real event; #407 fixed the same false answer for one-off tasks. |
| A | **Do, last** (PR 2, PR 3) | Three units in two PRs, both twins, a ledger fact. | Low at the owner's own scale: he queues through the CLI, the plugin and MCP with a persisted body, and `dispatch=false` is a legacy option. But `defer(fn)` is the headline API of both libraries, and a crash of any library user's process leaves a row that shows as late forever and never sends a failure notice. The precedent fact (`tick: {id, pid, started_at}`) and its pid-reuse check exist, so the cost is bounded. |

### Requirements

- R1. A row reaches a final state, with the normal failure notice once, in bounded time.
- R2. No false failure of a row whose owner is alive.
- R3. The proof that the owner is gone is a fact in the ledger. A new fact is a schema change: its own first PR, with the mixed-version behaviour stated. An older runtime's rows are never failed for the missing fact.
- R4. Twin parity TS/Python. Each unit names its Python half or says why there is none.
- R5. The idle tick gains no statement on an empty queue; the `pnpm perf --check` budgets stay.
- R6. No silent partial path: what a fix does not cover is said in the docs or the user-visible text.

### Acceptance Examples

- AE1 (C). A budget task is moved by another writer during a sweep's forecast await. The sweep writes nothing; the row keeps the other writer's status and times. Both twins.
- AE2 (C). With no concurrent change, the budget fail still lands as today, once.
- AE3 (B). The ledger refuses a write after the job row was written and the clean-up is refused too. The MCP answer names the job id and its run, says it is in the ledger, and does not say "not queued". `tidegap jobs add`, the page and OpenClaw say the same in their own words. A retry is not invited.
- AE4 (B). The ledger refuses the job row itself, or the clean-up lands. The answer stays "not queued ... Try again", and the ledger holds no active job.
- AE5 (A). A Node or Python process enqueues a closure task and exits. The next locked tick fails the row as interrupted with the normal failure notice; the badge shows it as failed, not late.
- AE6 (A). The owner process is alive (also after a machine sleep). The row stays as it is.
- AE7 (A). The recorded pid now belongs to another process (on macOS, `ps` reads its start time more than 5 s later than the recorded one). The row fails as in AE5. On Linux the row stays until the pid is gone: `ps` there derives the start time from a boot time that moves with the wall clock, so a later start time does not prove a reused pid (R2 over R1; review of PR 2).
- AE8 (A). A row without the owner fact (an older runtime), or with an owner whose start time cannot be read, is never failed.

### Scope Boundaries

Owner decisions, not revisited: interrupted = failed; reliability first (the correct larger option or a cut, never a silent partial path); a repair adopts a row only on a fact in the ledger; at most 3 plan units per PR; a schema change is its own first PR; no version bump.

Considered and not built:

- **An atomic job create** (job, first run and pending id in one write transaction). The forecast await sits between the run's insert and the job's pending id, and a write transaction must not wait on the network. KTD2 makes the answer true instead. Evidence that would change this: a create path with no forecast await.
- **A machine id in the owner fact.** One ledger serves one machine; no doc supports a ledger shared between machines. A host name also changes with the network on macOS, which would keep dead rows forever. Evidence that would change this: a supported shared-ledger setup.
- **The MCP failing its own `dispatch=false` rows on close.** It misses a crash and the library paths, so it is a partial path. U5 covers it.
- **The closure `enqueue` `.catch` whose fail is refused on a busy ledger, and the Python closure `enqueue` that writes memory first.** The first retries in process every 30 s while the owner lives, and U5 ends the row once the owner is gone. The second leaves no ledger row when its insert fails, so nothing is stuck.

### Deferred to Follow-Up Work

- Rows queued before PR 2 ships carry no owner fact and stay until cancelled (R3). The docs say so; no migration guesses an owner.

---

## Planning Contract

### Key Technical Decisions

- KTD1. **C: the budget fail takes the same `before` as the other writes of `scheduleProviderCall`.** `failTask` gains an optional unchanged-since row that it passes to `writeIf`. On a miss it writes nothing and refreshes its copy from the ledger, as `persist` does; a row left unplanned is the next `replanSweep`'s. The Python `_fail` in `_schedule_provider_call` takes the same guard from the row read before its await. The closure budget fails (TS `schedule()`, Python `_schedule`) keep their status-only guard: only the owner plans a closure row, and the status guard already covers a cancel.
- KTD2. **B: a create that leaves its job behind says so.** `abandonJob` reports whether the job is surely gone (its removal landed, or the job row was never written). When it is not, `createJob` throws a typed error that carries the job id and the first run's id and keeps the busy cause (`isLedgerBusy` stays true for it). Each surface names the job: "the ledger is busy after the job was written: job <id> is in the ledger and its first run is <task id>. Check it (`check_queue_status`, `tidegap jobs`) before you schedule it again." This is the #407 rule ("a row is named, so the caller does not schedule it twice") applied to jobs. The MCP repeat path stops reading back the unused task id.
- KTD3. **A: the fact is `owner: {pid, started_at}` in the `details` of the closure row's `created` event.** It mirrors `tick: {id, pid, started_at}` in `dispatched`. An event detail needs no DDL, both twins already write and read `created` events, and an older reader ignores an unknown key. It is still a ledger data-contract change, so it ships alone (R3). No host field (Scope Boundaries).
- KTD4. **A: who writes it.** The process that enqueues the closure, in the same insert as the row. Node: the pid and `ownStartedAt()` (the wall clock at process start, `performance.timeOrigin`, whole seconds), moved from the CLI into the core so the library can write it; the CLI imports it from there. Python: the pid and the process start time from `ps -o lstart= -p <own pid>` (UTC, `LC_ALL=C`), read once per process and cached; the import time is not the start time and would fail a live owner. When no start time can be read (no `ps`), the row gets no owner fact.
- KTD5. **A: who reads it, and how.** The Node locked tick, at its head beside `freeDeadTickRuns`, and the Python tick. Node widens the one read `freeDeadTickRuns` already makes on every locked tick (`running` rows) to also return `queued` and `scheduled` rows with no body, in one statement (R5). Python widens its one pending read to also return `running` rows with no body. For each row with no body: skip it when this process holds it in memory or the owner pid is this process; read its `created` event; no owner fact means keep (R3). Then the liveness rule is the `rules` list of `packages/core-ts/test/fixtures/closure-owner.json`, in order (set by the review of PR 2, R2 over the first draft): a malformed fact is kept and never signalled; an owner pid equal to the reader's own compares started_at with the reader's own helper, not `ps`; gone when no process has the pid (ESRCH); a process of another user (EPERM) exists, as a `sudo` run can own a row; keep when `ps` cannot read the start time; keep when `ps` reads it earlier than the record or within `START_TIME_TOLERANCE_MS` (5 s): `ps` gives the fork time, and a wrapper may exec node later in that pid; fail for a later start time only on macOS (`stored_start_time_platforms`), where the kernel stores it. It is not `tickProcessRunning`'s rule (`pid <= 1` gone, EPERM gone, a two-sided compare): reuse its `ps` read, not its verdict. Node reaches it through `LockedTick.isRunning`, widened to take `{pid, started_at}`; Python gets the same rule in its own helper.
- KTD6. **A: the fail.** A compare-and-set from the row's status as read (`queued`, `scheduled` or `running`), with the timing guard, to `failed` with an interrupted error: "interrupted: the process that queued this task ended before it finished; a task queued with defer or enqueue runs only in that process". No retry: a row with no body cannot run in another process. The entry joins the tick's result like `freeDeadTickRuns`' entries, so the OS notification, the channels and "Needs you" see one failure (R1). A miss writes nothing.
- KTD7. **Mixed versions.** An older runtime writes no owner fact: its rows are never failed (R3), and the docs say they need a cancel. An older tick ignores the fact: the row stays as today. A Node tick reads Python-written facts and the other way round; the shared fixture pins the shape.

### High-Level Technical Design

```mermaid
flowchart TD
  T[locked tick head: one read of running rows and body-less pending rows] --> B{row has a body?}
  B -- yes --> D[deadTickRun as today]
  B -- no --> M{held in memory or owner pid is this process?}
  M -- yes --> K[keep]
  M -- no --> F{created event has owner fact?}
  F -- no --> K
  F -- yes --> L{owner alive? pid + start time}
  L -- alive or cannot tell --> K
  L -- gone or pid reused --> X[CAS to failed: interrupted, entry in tick result]
```

### Assumptions

- One ledger serves one machine and one user (the ledger lives under the user's home; no doc supports sharing it).
- The locked tick runs where the user relies on background work (the tick daemon). A library user with no tick keeps a dead owner's rows until a tick runs or a cancel; the docs say so (R6).
- A live process that dropped its scheduler keeps its closure rows until it exits; then U5 or U6 ends them (R2 over R1 for that case).

### Sequencing

PR 1, then PR 2, then PR 3. PR 1 has no dependency on A. PR 3 needs PR 2's fact.

### Sources

- `docs/solutions/logic-errors/compare-and-set-task-transitions.md` (#407 "Ledger first", #409 repairs on a ledger fact, "A forced stop fails only the rows its own tick holds").
- `docs/solutions/logic-errors/sleep-gap-is-not-a-dead-daemon.md` (why the start time comes from `performance.timeOrigin`).
- `packages/cli/src/commands/tick.ts` (`tickProcessRunning`, `processStartedAt`, `ownStartedAt`, `START_TIME_TOLERANCE_MS`).
- `packages/core-ts/src/scheduler.ts` (`enqueue`, `scheduleProviderCall`, `failTask`, `deadTickRun`, `freeDeadTickRuns`), `packages/core-ts/src/jobs.ts` (`createJob`, `abandonJob`, `sweepJob`), `packages/mcp-server/src/server.ts` (`scheduleRefusal`, the repeat path).
- `packages/mcp-server/test/server.ledger-busy.test.ts` (the held `BEGIN IMMEDIATE` pattern with a 50 ms busy timeout).

---

## Implementation Units

### PR 1: C and B

Waits on: nothing.

### U1. The budget fail keeps the timing guard (C)

- **Goal:** a budget fail lands only on a row whose timing did not change since the read before the forecast await.
- **Requirements:** R2, R4, R6. AE1, AE2.
- **Dependencies:** none.
- **Files:** `packages/core-ts/src/scheduler.ts`, `packages/core-py/src/tidegap/scheduler.py`, `packages/core-ts/test/fixtures/task-transition-guards.json`, `packages/core-ts/test/task-transition-guards.test.ts`, `packages/core-ts/test/budget.test.ts`, `packages/core-py/tests/test_task_transitions.py`, `packages/core-py/tests/test_budget.py`.
- **Approach:** KTD1. Add the race to the shared guards fixture (`races`): a budget fail whose read is stale against a timing write; expected: refused, the ledger row as the other writer left it.
- **Execution note:** write the failing test first in each twin: a feed whose forecast fetch lets a second connection move the row's `not_before`, `scheduled_for` and `deadline`, then assert the row keeps them.
- **Test scenarios:**
  - A stranded budget row moved during the await keeps its status and times; no `failed` event.
  - The same row with no concurrent change fails once with the budget error.
  - The reschedule path (`rescheduleIfPending`) with the same race behaves the same.
  - Python twin of the first two.
- **Verification:** the fixture case passes in both cores; the C reproduction ends with the row `scheduled` and its new times.

### U2. A refused job create names the job it left (B: core and MCP)

- **Goal:** a create that cannot undo its job row says which job is in the ledger.
- **Requirements:** R1 (the answer is final and true), R6. AE3, AE4. Python: none, jobs run only on the Node daemon (`packages/core-py/README.md`, "Jobs run on the Node daemon").
- **Dependencies:** none.
- **Files:** `packages/core-ts/src/jobs.ts`, `packages/core-ts/src/index.ts` (export the error), `packages/mcp-server/src/server.ts`, `packages/core-ts/test/jobs.test.ts`, `packages/mcp-server/test/server.ledger-busy.test.ts`.
- **Approach:** KTD2. `abandonJob` returns whether the job is surely gone. The MCP repeat path maps the typed error to the KTD2 answer; a plain busy error keeps "not queued ... Try again".
- **Execution note:** start with the failing MCP test: a repeat `schedule_task` with a lock taken during the forecast fetch must not answer "not queued" while `jobs` holds an active row.
- **Test scenarios:**
  - Lock taken during the first forecast fetch: `createJob` throws the typed error with the job id and the run id; the job is `active`.
  - Lock taken before the job insert: a plain busy error; no job row.
  - Lock released before the clean-up: the job is `removed`, its run `cancelled`; a plain busy error.
  - MCP: the answer for each of the three cases; the first names the job and invites no retry.
- **Verification:** the B reproduction gives an answer that names the job; a retry is not invited.

### U3. The other create surfaces and the docs (B)

- **Goal:** `tidegap jobs add`, the page and OpenClaw say the same as the MCP.
- **Requirements:** R6. AE3.
- **Dependencies:** U2.
- **Files:** `packages/cli/src/commands/jobs.ts`, `packages/cli/src/ui/jobs-api.ts`, `packages/openclaw-plugin/src/index.ts`, `packages/cli/test/jobs-cli.test.ts`, `packages/cli/test/ui-jobs-api.test.ts`, a new test in `packages/openclaw-plugin/test/` (it has no job test yet), `apps/web/content/docs/10-jobs.md`, `docs/solutions/logic-errors/compare-and-set-task-transitions.md`, `CHANGELOG.md`.
- **Approach:** each surface maps the typed error to its words; the page answers with the job id so it can show the job. Docs: the jobs page says what a busy ledger answer means; the learning adds jobs to the #407 section and the budget guard (U1) to the timing-guard list.
- **Test scenarios:**
  - CLI: exit code and message name the job.
  - Page API: the error body carries the job id.
  - OpenClaw: the tool text names the job.
- **Verification:** `pnpm qa cli` and `pnpm qa mcp` pass once.

### PR 2: the owner fact

Waits on: PR 1, merge order only. Kept apart because a ledger data-contract change ships alone (owner decision).

### U4. A closure row records its owner (A: the fact)

- **Goal:** every closure row written from now on carries `owner: {pid, started_at}` in its `created` event, in both twins.
- **Requirements:** R3, R4. Prepares AE5-AE8.
- **Dependencies:** none in code; PR 1 first in order.
- **Files:** `packages/core-ts/src/scheduler.ts` (`enqueue`, the `created` event of a closure), a core module for `ownStartedAt` (moved from `packages/cli/src/commands/tick.ts`, which imports it), `packages/core-py/src/tidegap/scheduler.py` (closure `enqueue`, a cached start-time reader), new `packages/core-ts/test/fixtures/closure-owner.json`, tests in `packages/core-ts/test/` and `packages/core-py/tests/` that read it, `docs/solutions/logic-errors/compare-and-set-task-transitions.md`.
- **Approach:** KTD3, KTD4, KTD7. The fixture holds the fact's shape and the reader's decision table (fact absent, alive, gone, pid reused, start time unknown); U5 and U6 test against the same table. No reader yet, so no user-visible change and no CHANGELOG entry.
- **Test scenarios:**
  - Node `enqueue` and `defer`: the `created` event has the pid and a start time within 5 s of `ps` for this process.
  - Python: the same; with `ps` missing (a stubbed runner), no owner fact.
  - MCP `dispatch=false`: the row carries the fact.
  - A row with a body carries no owner fact.
  - An older reader's view: a row with the extra key still lists and reads as before (both twins).
- **Verification:** both twins pass against the fixture; the gate passes.

### PR 3: the readers

Waits on: PR 2, needed before this group can start (its tests read the fact). Kept apart from PR 1 because PR 1 holds 3 units already, and from PR 2 by the same rule as PR 2.

### U5. The locked tick fails a dead owner's closure rows (A: Node reader)

- **Goal:** the Node locked tick ends the closure rows of a gone owner as interrupted, with the normal notice once.
- **Requirements:** R1, R2, R3, R5. AE5-AE8.
- **Dependencies:** U4.
- **Files:** `packages/core-ts/src/scheduler.ts` (beside `freeDeadTickRuns`, `LockedTick.isRunning`'s argument), `packages/core-ts/src/storage/sqlite.ts` (the widened list filter), `packages/cli/src/commands/tick.ts` (`tickProcessRunning` takes `{pid, started_at}`), `packages/core-ts/test/` (a dead-owner test file), `packages/cli/test/tick-lock.test.ts`, `packages/core-ts/README.md`, `packages/mcp-server/README.md` if it describes `dispatch`, `apps/web/content/docs/03-cli.md` (the `dispatch` row), `CHANGELOG.md`.
- **Approach:** KTD5, KTD6. The widened read stays one statement on an empty queue and must stay on the status index (the hot-queries budget).
- **Execution note:** start with the failing CLI test that mirrors the A reproduction: a child process enqueues a closure task and exits (its pid recorded); one locked tick fails the row as interrupted and reports it once.
- **Test scenarios:**
  - Owner exited: `scheduled` and `queued` rows fail as interrupted; the tick result lists each once; a second tick changes nothing.
  - Owner exited while its row was `running`: the row fails as interrupted.
  - Owner alive (a child that waits): the row stays.
  - Pid reused (a fake `ps` start time 10 s later, on macOS): the row fails; 10 s earlier, or later on Linux: the row stays.
  - The owner is another user's live process (EPERM): the row stays.
  - `ps` unreadable for a live pid: the row stays.
  - No owner fact: the row stays.
  - Another writer cancelled the row first: no failure, no notice.
  - Idle tick on an empty ledger: the same statement count as before.
- **Verification:** `pnpm perf --check` passes; the A reproduction ends with both rows `failed` and the badge counting them as failed.

### U6. The Python tick fails a dead owner's closure rows (A: Python reader)

- **Goal:** the Python tick applies the same rule, so a Python-only setup ends its dead closure rows.
- **Requirements:** R1, R2, R3, R4. AE5-AE8.
- **Dependencies:** U4.
- **Files:** `packages/core-py/src/tidegap/scheduler.py` (the pending read and a liveness helper), `packages/core-py/tests/test_tick.py` or a new test file, `packages/core-py/README.md`.
- **Approach:** KTD5, KTD6, against the U4 fixture table. Both readers may race on one row; the compare-and-set lets one win and the other write nothing.
- **Test scenarios:** the U5 list, in Python, with a subprocess owner.
- **Verification:** `pytest` and `ruff check` pass.

---

## Docs and CHANGELOG

Under `## [Unreleased]`, `### Fixed`:

- PR 1 (U1): "**A carbon budget check no longer overwrites a task another process just moved.** When a sweep found no window under a task's carbon budget while another process rescheduled, postponed or pinned that task, the sweep failed it and wrote back the old times. The failure now lands only when the task's times did not change; a moved task keeps its new plan."
- PR 1 (U2, U3): "**A repeating task refused on a busy ledger is named when its job was written.** `schedule_task` with a repeat, `tidegap jobs add`, the page and OpenClaw said the task was not queued even when the job row stayed and would run; a retry made a second job. They now name the job and its first run when it stayed, and say "not queued" only when nothing stayed."
- PR 3 (U5, U6): "**A task queued with `defer` or `enqueue` now fails as interrupted when its process ends first.** Such a task (also MCP `schedule_task` with `dispatch=false`) runs only in the process that queued it. Before, it stayed queued and showed as late until someone cancelled it. Now the tick fails it with the usual failure notice. A task queued by an earlier version has no owner record and still needs a cancel."

Pages that change: `apps/web/content/docs/10-jobs.md` (U3), `apps/web/content/docs/03-cli.md` (U5), `packages/core-ts/README.md` and `packages/mcp-server/README.md` (U5), `packages/core-py/README.md` (U6), `docs/solutions/logic-errors/compare-and-set-task-transitions.md` (U3, U4). Run `pnpm gen:docs` after a site page edit.

---

## Verification Contract

- Per unit: the tests in its scenarios, first failing, then passing.
- Each PR, once, at its end: `pnpm build && pnpm typecheck && pnpm gen:tests:check && pnpm gen:docs:check && node scripts/qa/docs-drift.mjs`; `pnpm gen:tests` after new tests.
- Python halves (U1, U4, U6): `.venv/bin/python -m pytest` and `.venv/bin/ruff check .` in `packages/core-py`.
- PR 1: `pnpm qa cli` and `pnpm qa mcp` once. PR 3: `pnpm perf --check` once and `pnpm qa cli` once. No UI QA: no page code changes.
- Process tests end only the child pids they recorded.

## Definition of Done

- PR 1: AE1-AE4 pass. The C and B reproductions give the new results. Two CHANGELOG entries under `[Unreleased]`.
- PR 2: both twins write the fact; the fixture pins it; nothing user-visible changed; no CHANGELOG entry.
- PR 3: AE5-AE8 pass in both twins; perf budgets pass; the docs name the rows a fix does not end (older rows, a library with no tick, a live owner that dropped its scheduler). One CHANGELOG entry.
- All: no version bump; no experimental code left in the diff.
