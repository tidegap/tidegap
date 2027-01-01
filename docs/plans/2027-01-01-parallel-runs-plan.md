---
title: Parallel Runs - Plan
type: fix
date: 2027-01-01
topic: parallel-runs
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

# Parallel Runs - Plan

## Goal Capsule

- **Objective:** One slow, hung or failing run never delays the start of another due run.
- **Means:** The tick starts each due run in its own detached process and returns (KTD1). The run process claims its row and a run slot in one transaction (KTD2, KTD4). A later tick settles a run whose process died (KTD3).
- **Authority:** The requirements R1 to R9 are fixed. The KTDs decide how. An implementer may change a name or a helper, not a KTD; a KTD that proves wrong goes back to the plan first.
- **Stop conditions:** Stop and report when a unit needs a column or table in the ledger, when an idle tick needs one more process or statement than its budget, or when a run can be started twice in any death case of the table in "Death at each step".
- **Execution profile:** Ten units in four PRs, in order, one writer. PR 2 to PR 4 go out in one release (see "Implementation Units").

---

## Product Contract

### Summary

Today a tick runs its due tasks one after the other while it holds the tick lock. This plan moves every due run into a process of its own, puts a limit on how many run at once, and keeps the crash rules as strong as they are. A new setting holds the total number of run slots; its default is 6.

### Problem Frame

On a real install, one tick dispatched a `command` task with a 6 hour time limit. The tick log has no line for the next 2 h 34 min. Then the task failed, and the next tick ran seven waiting runs. In that time a half-hourly job of another project missed five occurrences, and a `command` task with a 1 hour deadline started 62 minutes after it was queued, so after its deadline.

The cause is the form of the tick, not that task. `packages/cli/src/commands/tick.ts` takes the tick lock, and `Scheduler.tick` in `packages/core-ts/src/scheduler.ts` awaits each due run in a serial loop. launchd and systemd also start no second instance of a unit while the first one runs, so a narrower lock alone changes nothing on an installed daemon.

### Requirements

**Start and limit**

- R1. A slow, hung or failing run never delays the start of another due run. Runs of different projects run in parallel. A due run starts within one tick interval of its planned time, whatever else runs, while a slot that it may take is free.
- R2. Parallel runs have a total cap, and one project cannot take every slot. A run that waits for a slot says so wherever its state is shown.

**Safety**

- R3. Crash safety stays as strong as now: a run whose process died is found and settled, no run starts twice, and every status change stays compare-and-set.
- R4. Run limits, provider usage limits, budgets, retries with a delay, `JOB_AUTO_PAUSE_FAILURES` and the Batch API paths keep working. Two runs never both pass a check that only one may pass.
- R5. One job never runs two occurrences at the same time. Occurrences missed while no slot was free give one run, not a backlog.

**Readers and runtimes**

- R6. Every reader of run state stays right: `queue list`, `queue show`, `queue wait`, the readiness model, the page server and its events, the Mac app, the extension, the MCP server, notices, wake, `tidegap logs` and the daily summary.
- R7. Jobs and the `command` and `claude-code` runs stay on Node. A ledger shared by Node and Python, or by an old and a new runtime, stays safe.

**Cost and honesty**

- R8. An idle tick stays inside the budgets of `pnpm perf --check`. An empty queue starts no extra process.
- R9. No silent partial path: each case this change does not cover is named in user-visible text or in the docs.

### Key Decisions

- **Every due run leaves the tick, not only `command` and `claude-code` runs.** A provider call can take its full time limit more than once, and it would hold the tick in the same way.
- **The user gets one setting: the total number of slots.** The shares of a project and of long runs follow from it. Three numbers to keep consistent would be three ways to block the queue.
- **Missed occurrences give one run.** The next occurrence is counted from now, as after a sleep. Running all of them repeats the same work against the same state and fills the slots when the machine is already behind. The seven runs on the real install were seven different tasks and jobs, not one job's backlog.

### Acceptance Examples

- AE1. Covers R1. Given a `command` run that sleeps for an hour, when a second task of another project becomes due, then the next tick starts it and it completes while the first run still runs.
- AE2. Covers R2. Given 6 slots and 2 running runs of project A, when a third run of A and one of B are due, then B starts, and A's run shows `waits for a run slot: this project uses 2 of 2`.
- AE3. Covers R2. Given 4 running runs with a time limit over 30 minutes, when a run with the default limit is due, then it starts.
- AE4. Covers R3. Given a run process that got SIGKILL, when the next tick runs, then the row fails as interrupted and its retry policy decides the rest.
- AE5. Covers R4. Given ten due `claude-code` tasks and a usage limit that the first one reports, when the next start pass runs, then the waiting tasks are deferred to the reset and no process starts for them.
- AE6. Covers R5. Given a half-hourly job whose run lasts 2 hours, when it ends, then one occurrence follows, at the next slot after now.
- AE7. Covers R3, R6. Given `tidegap tick --daemon` with two live runs, when it gets Ctrl-C, then it exits, both runs continue, and it prints how to stop one.
- AE8. Covers R8. Given no due row and no submitted batch, when the tick runs, then it starts no process.
- AE9. Covers R1. Given 50 due short tasks of one project, when the first tick starts them, then each ended run hands its slot to the next, with no wait for the next tick interval.

### Scope Boundaries

- No change to when a task is planned: windows, forecasts and deadlines stay.
- Runs that other programs start are outside the cap: `expedite` and `retry` in the MCP server, the OpenClaw sweep, a Python caller, and a tick of an older version. They already run beside the tick today. The docs say so.
- Batch runs use no slot. They wait at the provider, not on this machine.

**Considered and not built**

- A cap per runner, a priority per task, and a memory-based cap. The total and the two shares already stop the two known failures: one project or a few hours-long runs that take everything.
- Automatic kill of a run process that outlives its limits. `tidegap queue cancel <id>` takes the row out of `running` from any process, and that alone frees the slot. A kill by a guess is the larger danger.
- Parallel batch polls. See KTD7.

### Deferred to Follow-Up Work

- A Windows service unit. Today Windows prints a command for a scheduled task; KTD8 states how runs behave there.
- A channel message that is sent at least once. Today a process killed between the outcome and the send loses that message, and this plan keeps that gap as it is. Notices, wake and result files come from the ledger and are recovered.

---

## Planning Contract

### Key Technical Decisions

- **KTD1. One detached process per run (form A).** The tick plans the slots, starts one *run process* per free slot, waits for each to say that it claimed its row, and returns. The run process is a small entry of its own in `packages/cli/src/entries/`, like the page server and the updater, so the CLI start does not grow. It is detached (own session and process group), writes to the tick's log, and gets only the task id, the ledger path and the config path on its command line. The alternatives are compared below.

- **KTD2. The run process claims its own row, with its owner, in one transaction.** One immediate transaction checks that the row is still `scheduled` and due, that no other run of its job is live, that a slot is free (KTD4) and that the provider has no fresh hold (KTD6). Then it sets `running` and writes the `dispatched` event. Today the claim and the event are two writes; a tick that dies between them leaves a one-off row `running` with no owner, and nothing frees it. The Python twin already writes both in one commit (`claim_scheduled` in `packages/core-py/src/tidegap/scheduler.py`).

- **KTD3. The owner of a run is the run process: its id, pid and process start time.** It goes into the field the tick uses today, `dispatched.details.tick`, plus a marker that says "run process". Three effects: no schema change, an older runtime's `deadTickRun` judges the row correctly, and the rule in `freeDeadTickRuns` and in the job sweep stays one rule. A tick id equal to the judge's own id still means "live"; each process makes a new id.

- **KTD4. Slots: 6 in all, 2 per project, 4 for long runs.** With a total of `T`: a project may use `max(1, min(T-1, max(2, floor(T/3))))`; runs with a time limit over 30 minutes or `none` may use `max(1, T - max(1, floor(T/3)))` in all and `max(1, project share - 1)` per project. So an hours-long run never closes the last slots for runs with the default limit, and, from 3 slots up, it never takes a project's last slot. `T` = 1 gives the serial behaviour of today.

| Total | Per project | Long runs in all | Long runs per project |
| --- | --- | --- | --- |
| 1 | 1 | 1 | 1 |
| 2 | 1 | 1 | 1 |
| 3 | 2 | 2 | 1 |
| 6 | 2 | 4 | 1 |
| 12 | 4 | 8 | 3 |

  The total is `TIDEGAP_MAX_RUNS` (1 to 16), shown and set by `tidegap limits` and in Settings. A project is the row's `origin_cwd`, or its job's; rows without one share one project. The count is every `running` row whose newest dispatch carries the run-process marker, read inside the claim transaction. Free slots go to the oldest planned start first, then the earliest deadline, then the id; a run whose project or class is full is passed over, so it does not block the runs behind it.

- **KTD5. A run process claims only while the pass that started it holds the tick lock.** The tick waits up to 30 seconds in all for its run processes to report `claimed` or `refused`. Then it ends each of its own children that has not claimed (by the handle it got when it started them), reads the row once more, and logs the failed start; the row stays `scheduled`. A run process that loses its parent before the claim exits. So `tidegap update` and `tidegap install`, which take the tick lock and then look for a `running` row, need no new rule.

- **KTD6. A provider's usage-limit hold lives in the ledger for 5 minutes.** Today the first deferral in a tick defers the later rows of the same provider and model through a map in memory. The hold moves to the `meta` table (provider and model, until, recorded at), written by compare-and-set, the later time wins. The start pass and the claim read it only when a row is due. A fresh hold defers the row to the reset with the same `deferred` event and starts no process. After 5 minutes the next row asks the provider again, so a wrong or lifted limit heals as it does today with the next tick. Runs already in flight defer themselves, without using an attempt.

- **KTD7. Batch submit and poll move to one batch pass process with its own lock.** The tick starts it only when a batch candidate or a `submitted` row exists. Inside it stays serial, and the pass ends itself after 30 minutes. The rule "a dead tick's batch row goes back to `submitted`" moves under the batch lock, in both the scheduler and the job sweep; otherwise a tick could take a row that the pass polls at that moment. The submit claim records the pass as owner under a key of its own, not under `tick`: an older runtime would otherwise fail a dead submit through the retry path and could send a paid batch twice. A dead submit fails for good with `BATCH_SUBMIT_INTERRUPTED_ERROR`, as a forced stop does today.

- **KTD8. A tick returns only where its runs survive it.** Three modes, chosen by who started the tick:

| Started by | Mode |
| --- | --- |
| The LaunchAgent, or a systemd unit with the new mark | Returns after the start pass. launchd ends only processes in the job's own process group, and a detached run process is not in it. The new systemd unit sets `KillMode=process` and the mark. |
| A systemd unit from before this change, or the Windows command that this version prints | Releases the lock, stays alive while a run lives, and does a full pass every 5 minutes, as the daemon loop does. The old systemd unit would end the run processes with the tick. So R1 holds here too, without a reinstall. The tick and `tidegap status` name the fix for systemd, `tidegap install`. |
| A person (`tidegap tick --once`), or a Windows task from before this change | Releases the lock, waits for the runs of this pass and what follows them in their slots, prints the results and exits 1 on a failure, as today. An older Windows task starts no other tick in that time; the docs say to create it again. |

- **KTD9. The run process finishes its own run.** In order: outcome by compare-and-set with retry planning; the job's sweep; the hand-on of the slot (KTD10); the carbon budget check; the channel events of this run and its job; the result file, notice and wake sweeps. The sweeps run under a short *finish lock*, separate from the tick lock, since two result-file sweeps at once would record a false `written: false`. A run process that cannot get the finish lock in 10 seconds leaves the sweeps to the next tick. The digest, readiness alerts and clean-window messages stay in the tick only. The finish phase ends after 5 minutes at the latest.

- **KTD10. An ended run hands its slot on.** When a due row waits, the run process takes the tick lock and does one start pass. Without this step a project with many short runs would get 2 runs per tick interval, slower than today. It does this only while a ticker is alive: the last tick is at most two intervals old, and no daemon recorded a clean stop after it. So a stopped ticker starts nothing new. A tick that meets the lock waits up to 15 seconds before it reports "another tick is running". In the waiting mode of KTD8 the waiting tick does these start passes itself, and it returns when nothing that it may start is left.

- **KTD11. Stopping a ticker does not stop the runs.** Ctrl-C or SIGTERM on `tidegap tick --daemon` ends the loop, records the clean stop, and prints how many runs continue and the cancel command. SIGTERM to a run process stops its command group and settles the row, as a stopped tick does today. `tidegap queue cancel <id>` works across processes already, within 15 seconds.

- **KTD12. The tick's own work gets a bound.** Forecast calls have timeouts of 5 to 10 seconds each, but the replan sweep calls them per region in a row. The planning steps before the start pass stop taking new rows after 30 seconds; the rest is planned by the next tick, as after a failed forecast today.

### High-Level Technical Design

The tick owns the order of starts. The run process owns everything from the claim to the last message.

```mermaid
sequenceDiagram
  participant S as Service timer
  participant T as Tick (tick lock)
  participant L as Ledger
  participant A as Run process A
  participant B as Run process B
  S->>T: start
  T->>L: settle dead runs, job sweep, planning (bounded)
  T->>L: read due rows and used slots
  T->>A: start (task 1)
  T->>B: start (task 2)
  A->>L: claim + owner + slot, one transaction
  A-->>T: claimed
  B->>L: claim + owner + slot, one transaction
  B-->>T: claimed
  T->>T: channel digest, housekeeping, release lock, exit
  B->>L: outcome, job sweep
  B->>L: due row waits: take tick lock, one start pass
  B->>B: channel events, finish sweeps, exit
  Note over A: still runs; no other run waits for it
```

```mermaid
stateDiagram-v2
  [*] --> scheduled
  scheduled --> scheduled: no free slot, or provider hold (deferred)
  scheduled --> running: claim with owner and slot
  running --> completed: outcome
  running --> failed: outcome, or owner gone and no retry left
  running --> scheduled: retry, deferral, or owner gone with a retry left
  running --> cancelled: queue cancel
  scheduled --> submitted: batch pass
  submitted --> completed: batch pass
  submitted --> failed: batch pass
```

"Waits for a slot" is no status. Each reader derives it from a due `scheduled` row and the used slots, so nothing is written per tick.

**Forms compared**

| Question | A. Process per run | B. Concurrent runs in one tick process | C. One tick process per lane |
| --- | --- | --- | --- |
| R1 | Holds for every run | Fails on an installed daemon: the service starts no second tick while the first lives | Fails inside a lane: a slow run blocks its own project or runner kind |
| R3 | One death ends one run | One death ends every run | One death ends a lane |
| R4 | Checks move into the ledger | Checks can stay in memory for one process, but overlapping ticks need the ledger too | Checks must cross lanes, so the ledger too |
| How the end is seen | Ledger, as today | Ledger, as today | Ledger, as today |
| Idle cost | None | None | One process per lane, or a planner that starts lanes, which is A with coarser parts |

- **B** is what the OpenClaw sweep does now. It fits a process that lives for weeks, not a one-shot tick.
- **D. Only `command` and `claude-code` leave the tick** is the smallest change. It does not meet R1: a provider call that hangs to its limit, several sends in a row, holds the tick for tens of minutes.
- **E. Form A, but the tick claims and hands the row over** needs a second write for the real owner. A death between the two writes is the gap that KTD2 closes.

**Death at each step**

| Who dies, when | What is left | What settles it |
| --- | --- | --- |
| Tick, before a start | Rows `scheduled` | The next tick |
| Tick, after a start and before the claim | The run process sees the lost parent and exits; the row is `scheduled` | The next tick |
| Tick, after the claim | The run continues | Nothing to settle |
| Run process, before the claim | Row `scheduled`; the tick logs the failed start | The next tick |
| Run process, after the claim | Row `running`, owner gone | The next tick: interrupted, through the retry policy (job sweep for a job) |
| Run process, after the outcome | Outcome stored; sweeps open | The next tick's job sweep and housekeeping; a channel message not yet sent is lost, as today |
| Batch pass, during a submit | Row `running`, pass gone, no batch id | The next batch pass: final failure, never sent again by itself |
| Batch pass, during a poll | Row `running` with a batch id | The next batch pass: back to `submitted` |

- **Reused pid:** on macOS the start time proves that the process is another one. Where the start time proves nothing (Linux after a clock step), the existing time rule applies: the run's limits plus a grace.
- **Sleep:** it changes neither the pid nor the start time, and the age of a run is counted on awake time, as today.
- **SIGKILL of a run process:** it runs no handler, so its command can live on while the retry starts. This is the documented behaviour of a killed tick today (`apps/web/content/docs/10-jobs.md`), now for one run and not for all. The doc text names the run process.

**What stays serial, and why that is safe**

- The tick pass under the tick lock: settle, job sweep, planning, starts, digest, housekeeping. Each step has a bound (KTD5, KTD12, the send timeouts), and the starts come before the channel sends and the housekeeping.
- Batch submit and poll inside the batch pass. A row goes there only with a deadline over a day ahead. One slow submit delays other batch work by at most the call's limit, and no due run.
- Runs of one job. The claim refuses a second live run of a job, the extra run of `tidegap jobs run` included.
- The finish sweeps, under the finish lock.

**R4, check by check**

| Check | Under parallel runs |
| --- | --- |
| Time limits | Timers in the run process; nothing shared |
| Retries with a delay | Written with the outcome in one compare-and-set; one owner per attempt |
| Usage limits | KTD6; no gate reads the 5-hour or weekly meter before a start today, and this plan adds none |
| Carbon budget | It alerts and never blocks; the alert's primary key lets one process fire it |
| `JOB_AUTO_PAUSE_FAILURES` | One live run per job, and the job row changes by revision, so the count stays in order |
| Claude Code budget per run | Per run already |

### System-Wide Impact

- **Mixed Node versions on one ledger:** an older tick ignores the slots, and its claim is still compare-and-set, so no run starts twice. It reads the new owner correctly (KTD3). It runs its own rows serially until it is updated.
- **Python:** the Python tick is a library call. It runs due provider calls one after the other, takes no tick lock, claims by an immediate transaction and never touches a `running` row of another process. So no behaviour changes there and no Python code unit exists. A slow Python run delays only the calls of that same Python caller; its README gets this sentence. One test fixes that a run-process row stays untouched.
- **`tidegap update`:** it is refused while a run is live. With more runs at once it finds a free moment less often. Its message names the live runs.
- **Mac app, extension and MCP server:** they show rows by status and hold no "one run at a time" rule. They need no code; U9 checks it.

### Risks

- **Memory.** Six Node processes plus their commands. U10 measures one idle-waiting run process; above 80 MB resident the entry's imports are cut before the release.
- **macOS privacy permissions.** A permission granted to the daemon's Node must still count after the tick has exited. Only a real install proves it; see the real-install check.
- **A slow machine.** A process start over 30 seconds means that no run starts. The tick logs each failed start, and `tidegap status` counts due runs that did not start.
- **More writers on one ledger.** Progress events of 6 runs every 15 seconds are far below what WAL and the 5 second busy timeout handle; U4 tests concurrent claims.

### Documentation Plan

- `apps/web/content/docs/09-config.md`: replace "`none` holds other tasks" with the slot rules; add `TIDEGAP_MAX_RUNS`.
- `apps/web/content/docs/10-jobs.md`: stop semantics, SIGKILL text, catch-up.
- `apps/web/content/docs/03-cli.md`, `01-install.md`, `11-faq.md`: `tick --once` by hand waits for its runs; `limits` shows the slots; the Linux note about `tidegap install`; Windows.
- `docs/spec/ui-client-api.md`: the readiness code, the slots object, the waiting text.
- `CONCEPTS.md`: Tick becomes "one pass of the scheduler that settles ended runs and starts due Tasks, each in its own Run process"; new terms **Run process** and **Run slot**. "Worker" stays on the avoid list.
- `packages/core-py/README.md`: the sentence from "System-Wide Impact".
- `docs/solutions/`: correct the statements that a tick awaits one dispatch at a time or owns the run in `logic-errors/compare-and-set-task-transitions.md`, `logic-errors/floating-jobs-occurrence-sweep.md`, `logic-errors/readiness-model-will-queued-tasks-run.md`, `logic-errors/sleep-gap-is-not-a-dead-daemon.md`, `logic-errors/an-unrefd-timeout-times-nothing-out.md`, `tooling-decisions/running-claude-p-from-a-daemon.md` and `best-practices/vetting-a-process-by-pid-before-signalling.md`.
- `CHANGELOG.md`, under `[Unreleased]`, Fixed: "A slow or hung run no longer holds the other due runs. Each run has its own process; up to 6 run at once, at most 2 of one project. `tidegap limits` shows and sets the total (`TIDEGAP_MAX_RUNS`)." Changed: "Stopping `tidegap tick --daemon` no longer stops its runs; `tidegap queue cancel <id>` stops one." and "Linux: run `tidegap install` once, so the tick can end while its runs go on."

### Sources

- Serial loop, claims and dead-tick rule: `packages/core-ts/src/scheduler.ts` (`tick`, `claimForTick`, `deadTickRun`, `freeDeadTickRuns`, `submitBatch`), `packages/core-ts/src/storage/sqlite.ts` (`claimScheduled`, `transitionIf`), `packages/core-ts/src/jobs.ts` (`sweepJob`, `interrupted`).
- Tick lock and stop rules: `packages/cli/src/commands/tick.ts`. Units: `packages/cli/src/platform/macos.ts`, `packages/cli/src/platform/linux.ts`.
- Detached process precedent: `packages/cli/src/ui/dispatcher.ts`, `packages/cli/src/ui/update-route.ts`.

---

## Implementation Units

| Unit | Name | PR | Depends on |
| --- | --- | --- | --- |
| U1 | Slot rules and the setting's registry entry | 1 | - |
| U2 | Claim with owner and slot in one transaction | 1 | U1 |
| U3 | Provider hold in the ledger | 1 | U2 |
| U4 | The run process and its finish phase | 2 | U2, U3 |
| U5 | The tick starts runs | 2 | U4 |
| U6 | Hand-on of a freed slot | 2 | U5 |
| U7 | The batch pass | 3 | U5 |
| U8 | Service units and stop rules | 3 | U5 |
| U9 | Readers and the visible wait | 4 | U6, U7, U8 |
| U10 | QA step, budgets, docs | 4 | U9 |

No release goes out between the merge of PR 2 and the merge of PR 4: in between, `long_run` and the docs still describe the serial tick. The ledger schema does not change in any PR.

### PR 1. Ledger rules

Waits on: nothing. The serial tick uses these rules at once, so the PR is complete by itself.

### U1. Slot rules and the setting's registry entry

- **Goal:** One pure module decides who may take a slot and why a run waits.
- **Requirements:** R2.
- **Dependencies:** none.
- **Files:** `packages/core-ts/src/run-slots.ts` (new), `packages/core-ts/src/index.ts`, `packages/core-ts/test/run-slots.test.ts` (new).
- **Approach:** KTD4. Input: the total, the live runs (project, long or not) and the due rows in order. Output: the rows to start, and for each other row the reason (`total`, `project`, `long`). The setting is defined here with its key, default and range, and parsed from the config file; it is not added to `RUN_LIMITS`, because the Python twin shares that registry's vectors. An unreadable value falls back to the default with one warning.
- **Patterns:** `packages/core-ts/src/run-limits.ts` for the definition and the parse errors.
- **Test scenarios:** The table in KTD4 for totals 1, 2, 3, 6, 12 and 16. AE2 and AE3. A full project is passed over and the next project starts. Rows without a project share one. Exactly 30 minutes is not long; `none` is. Values 0, 17, `abc` and an empty line.
- **Verification:** The new test file passes; the module has no clock, store or process access.

### U2. Claim with owner and slot in one transaction

- **Goal:** No `running` row exists without its owner, and no cap is passed twice.
- **Requirements:** R2, R3, R5, R7.
- **Dependencies:** U1.
- **Files:** `packages/core-ts/src/storage/sqlite.ts`, `packages/core-ts/src/scheduler.ts`, `packages/core-ts/test/claim-run.test.ts` (new), `packages/core-py/tests/test_run_process_rows.py` (new).
- **Approach:** KTD2 and KTD3. A new store method does the checks, the status change and the `dispatched` event in one immediate transaction, and returns a typed result: claimed, moved on, not due, job active (with the run's id), or slot full (with the reason). The serial sweep uses it now, without slot limits, so the claim-to-event gap closes in this PR. The `dispatched` event is written once per attempt; `dispatchProviderCall` no longer writes its own where the claim did. The event carries the run's time limits as today, and the slot rule reads "long" from them. OpenClaw and other callers without an owner keep their claim.
- **Execution note:** Write the gap test first: a claim whose process dies before the next statement must leave a row that the next tick can judge.
- **Patterns:** `transitionIf` for the event in the same transaction.
- **Test scenarios:** Two stores on one file claim the last slot; one wins and the other gets the reason. Two claims for one row; one wins. A second run of a job is refused, the extra run included. A row rescheduled between the read and the claim is "not due". An event insert that throws rolls the status back. A row with the run-process marker and a gone owner is freed by the unchanged `deadTickRun`. Python: a tick leaves a `running` row with the marker as it is.
- **Verification:** Core tests and the one Python test pass; the count of `dispatched` events per attempt is 1 in the existing tick tests.

### U3. Provider hold in the ledger

- **Goal:** A usage limit that one process meets holds the runs of the others.
- **Requirements:** R4.
- **Dependencies:** U2.
- **Files:** `packages/core-ts/src/provider-hold.ts` (new), `packages/core-ts/src/scheduler.ts`, `packages/core-ts/test/provider-hold.test.ts` (new).
- **Approach:** KTD6. The hold replaces the `deferrals` map in the store-backed path; a scheduler without a store keeps the map. `deferTask` stays the one place that defers a row.
- **Test scenarios:** AE5 on the scheduler level. Two writers: the later time wins. A hold older than 5 minutes is not applied. Another model of the same provider is not held. Malformed JSON in the key counts as no hold. An idle tick does not read the key.
- **Verification:** Existing deferral tests pass unchanged; the idle tick's statement count is unchanged.

### PR 2. Runs leave the tick

Waits on: the merge of PR 1 (code dependency). It is separate because this PR changes process behaviour and the ledger rules need a review of their own.

### U4. The run process and its finish phase

- **Goal:** One process claims one row, runs it, settles it and reports it.
- **Requirements:** R1, R3, R4, R6.
- **Dependencies:** U2, U3.
- **Files:** `packages/cli/src/entries/run.ts` (new), `packages/cli/src/run/run-process.ts` (new), `packages/cli/src/run/finish.ts` (new), `packages/cli/src/commands/tick.ts` (extract the adapter and scheduler setup and the housekeeping into shared functions), `packages/cli/scripts/bundle.mjs`, `packages/core-ts/src/scheduler.ts` (dispatch of one claimed row), `packages/cli/test/run-process.test.ts` (new), `packages/cli/test/run-finish.test.ts` (new).
- **Approach:** KTD1, KTD2, KTD9. The setup code is moved, not copied, so the tick and the run process cannot drift. The process reports `claimed` or `refused` to its parent before the run starts, and its result entry at the end if the parent still listens; a closed channel is no error. Each log line carries the task id and a time. SIGTERM follows the path of today's tick stop: the command group first, then the row.
- **Execution note:** Process tests signal only the pid they recorded at the start; see `docs/solutions/developer-experience/deterministic-process-kill-tests.md`.
- **Patterns:** `packages/cli/src/entries/update.ts` for the entry, `tryFileLock` for the finish lock.
- **Test scenarios:** A `command` row: claim, output, result file, notice, exit. The parent goes away before the claim: no claim, exit. The parent goes away after it: the run completes. Two finishes at once: both result files have `written: true`. Finish lock busy for 10 seconds: exit, and the next housekeeping writes the file. SIGTERM: the command's group gets it and the row fails as interrupted. SIGKILL: the row stays `running` with its owner. A failing job run counts once towards the auto-pause. Exactly one channel event per run.
- **Verification:** The new tests pass; the bundle check lists the new entry, and the program file does not contain its code.

### U5. The tick starts runs

- **Goal:** The tick starts what fits and returns.
- **Requirements:** R1, R2, R3, R8.
- **Dependencies:** U4.
- **Files:** `packages/cli/src/commands/tick.ts`, `packages/cli/src/run/start-pass.ts` (new), `packages/core-ts/src/quota.ts` (bound of the planning steps), `packages/core-ts/src/scheduler.ts` (a tick that settles and runs batch work without the due sweep), `packages/cli/src/limits.ts`, `packages/cli/src/commands/limits.ts`, `packages/cli/test/start-pass.test.ts` (new), `packages/cli/test/tick.test.ts`, `packages/cli/test/tick-lock.test.ts`, `packages/cli/test/jobs-tick.test.ts`, `packages/cli/test/limits-command.test.ts`.
- **Approach:** KTD4, KTD5, KTD8 (the two waiting modes; without the mark no systemd tick returns early), KTD12. Rows that this host has no adapter for are left out before the slot plan, as in the serial sweep, so they take no slot. The start of a process is a seam, so tests with fake time run it in the same process. `Scheduler.tick` keeps its serial sweep for OpenClaw and library callers. The setting becomes visible here, in `tidegap limits` and its JSON. Batch work stays in the tick until U7, which is no worse than today.
- **Test scenarios:** AE1 with the seam and a run that never ends. AE8: no start call and no slot read without a due row. Seven due rows, six slots: six starts in the KTD4 order. A child that never reports: ended after the bound, row `scheduled`, one log line, and the tick returns. A child that claimed but did not report in time: left alone. A tick by hand prints the results and exits 1 on a failure. Forecast calls that hang: the start pass begins within the planning bound. `TIDEGAP_MAX_RUNS=1`: one run at a time.
- **Verification:** `pnpm --filter @tidegap/cli test` passes; the idle workloads of `pnpm perf --check` are inside their budgets.

### U6. Hand-on of a freed slot

- **Goal:** Many short runs finish no later than with the serial tick.
- **Requirements:** R1, R2.
- **Dependencies:** U5.
- **Files:** `packages/cli/src/run/finish.ts`, `packages/cli/src/run/start-pass.ts`, `packages/cli/src/commands/tick.ts`, `packages/cli/test/slot-hand-on.test.ts` (new).
- **Approach:** KTD10. One read decides whether a due row waits; without one, no lock is taken. In the waiting mode the parent does the pass, and its children do not.
- **Test scenarios:** AE9 with the seam: 50 rows, never more than 2 live, no tick between. Two runs end at once: one start pass each, no row twice. The lock stays busy: the run process gives up, and the next tick starts the rows. A tick that meets a short start pass waits and then does its own pass. A daemon that recorded a clean stop, or a last tick older than two intervals: no hand-on.
- **Verification:** The new tests pass; a run that ends on an empty queue makes one read and takes no tick lock.

### PR 3. Batch work and hosts

Waits on: the merge of PR 2 (code dependency). It is separate because paid batch calls and service units each need their own review focus.

### U7. The batch pass

- **Goal:** A slow provider batch call never holds the tick.
- **Requirements:** R1, R3, R4.
- **Dependencies:** U5.
- **Files:** `packages/cli/src/run/batch-pass.ts` (new), `packages/cli/src/entries/run.ts`, `packages/cli/src/commands/tick.ts`, `packages/core-ts/src/scheduler.ts`, `packages/core-ts/src/jobs.ts`, `packages/cli/test/batch-pass.test.ts` (new), `packages/core-ts/test/scheduler-batch-owner.test.ts` (new).
- **Approach:** KTD7. The pass frees dead batch rows at its head, under the batch lock. The tick and the job sweep no longer touch a `running` row that has a batch id or a batch-pass owner. A routed batch whose submit fails still falls back to its direct call inside the pass, bounded by its time limit.
- **Execution note:** This is a path that costs money. Write the "never sent twice" tests first.
- **Test scenarios:** A poll that hangs: the tick returns and starts a due run. A pass killed during a poll: back to `submitted`, one completion. A pass killed during a submit: final failure, no second submit, also when an old-runtime tick reads the row. Two ticks: one pass. No candidate and no `submitted` row: no process. A job's batch run is polled while the job sweep runs: not freed. The 30 minute end of a pass.
- **Verification:** The existing batch tests pass; the fake provider counts one submit per row in every death case.

### U8. Service units and stop rules

- **Goal:** Each host lets a run outlive its tick, or the tick waits and says so.
- **Requirements:** R1, R3, R9.
- **Dependencies:** U5.
- **Files:** `packages/cli/src/platform/linux.ts`, `packages/cli/src/platform/macos.ts`, `packages/cli/src/platform/windows.ts`, `packages/cli/src/commands/install.ts`, `packages/cli/src/commands/tick.ts`, `packages/cli/test/platform-linux.test.ts`, `packages/cli/test/install.test.ts`, `packages/cli/test/tick-lock.test.ts`.
- **Approach:** KTD8, KTD11. The systemd service gets `KillMode=process` and the mark as an environment variable; the LaunchAgent needs no mark, because its label already tells the tick where it runs. The daemon loop needs none either: it never waits. A second signal on the daemon has nothing left to settle but the pass itself.
- **Test scenarios:** The unit text has both lines. Old unit (systemd environment, no mark): it stays, does a second full pass after 5 minutes of fake time that starts a newly due run, and prints one line with the fix. New unit: returns. launchd label: returns. The new Windows command: as the old unit. A shell: waits once. AE7 with a recorded pid. Ctrl-C on a waiting `tick --once`: the runs continue and the message says so.
- **Verification:** The listed tests pass; the Linux CI job runs the unit text through `systemd-analyze verify` if the tool is there, and prints a skip if not.

### PR 4. What the user sees

Waits on: the merge of PR 3 (code dependency). It is separate because it changes texts and the page, which have their own checks.

### U9. Readers and the visible wait

- **Goal:** Every surface says what runs, what waits for a slot and why.
- **Requirements:** R2, R6, R9.
- **Dependencies:** U6, U7, U8.
- **Files:** `packages/core-ts/src/readiness.ts`, `packages/cli/src/commands/queue.ts`, `packages/cli/src/commands/queue-watch.ts`, `packages/cli/src/ui/api.ts`, `packages/cli/src/ui/settings.ts`, `packages/cli/src/ui/views/status.ts`, `packages/cli/src/ui/views/needs-you.ts`, `packages/mcp-server/src/server.ts` (status text only), `docs/spec/ui-client-api.md`, `packages/core-ts/test/readiness.test.ts`, `packages/cli/test/readiness.test.ts`, `packages/cli/test/ui-view-status.test.ts`, `packages/cli/test/ui-view-needs-you.test.ts`, `packages/cli/test/ui-settings-limits.test.ts`.
- **Approach:** One function in `run-slots.ts` gives the wait reason; no surface words it alone. Texts: `waits for a run slot: 6 of 6 in use`, `waits for a run slot: this project uses 2 of 2`, `waits for a run slot: 4 of 4 long runs in use`. `long_run` stays for a row that an older runtime's tick holds. A new problem, `slots_full`, appears when a due row has waited for a slot for more than two tick intervals; it names the oldest live runs and the cancel command. A shorter wait is a note, not a problem. `tidegap status` also shows the old Linux unit.
- **Test scenarios:** Each reason in `queue list`, `queue show`, the page and the MCP status. A run process beside a due row: no `long_run`. `slots_full` after two intervals, and not before. `queue wait` on a run whose tick is gone: it returns with the result file. The daily summary counts runs from several processes once. The Mac app and extension fixtures with two running rows decode as before.
- **Verification:** The listed tests pass, and `swift test` in `apps/macos/TidegapKit` passes with no source change.

### U10. QA step, budgets, docs

- **Goal:** The behaviour is proved end to end and described where users look.
- **Requirements:** R1, R8, R9.
- **Dependencies:** U9.
- **Files:** `scripts/qa/cli-flows.mjs`, `scripts/perf/workloads.mjs`, `scripts/perf/budgets/ledger.json`, `scripts/perf/budgets/cli-start.json`, `CHANGELOG.md`, `CONCEPTS.md`, and the pages of the Documentation Plan.
- **Approach:** A new QA area step in the sandbox home: a 60 second `command` task of project A, then a short one of project B, then two unit-style ticks. New perf rows: the start of one run process (modules, bytes, resident memory) and a tick with 6 live runs. Idle budgets are not raised.
- **Test scenarios:** The short run completes while the long one is `running`. The long run is cancelled by id, and its command group is gone. SIGKILL to the recorded pid of a run process: the next tick settles the row. An idle tick starts no process (process count from the harness).
- **Verification:** `pnpm qa cli`, `pnpm perf --check`, `pnpm gen:docs:check` and docs-drift pass.

---

## Verification Contract

| Check | When | Proves |
| --- | --- | --- |
| The gate in `CLAUDE.md`, plus the unit tests of the packages a PR touches | Each PR | Nothing else broke |
| Fake-time tests through the start seam | U1, U2, U3, U5, U6, U7 | Order, caps, holds, hand-on, bounds |
| Process tests with recorded pids | U4, U7, U8 | Each row of "Death at each step" |
| `pnpm perf --check` | PR 1, PR 2, PR 4 | R8 |
| `pnpm qa cli` | PR 2, PR 4 | AE1, AE4, AE8 on a built CLI |
| Linux CI run of the tick and unit tests | PR 3 | KTD8 |

**Real-install check, read-only, after the release.** On a macOS install with the daemon, over one day: the tick log has a tick line in every interval while a run longer than two intervals is live; no due run started later than one interval after its planned time while a slot was free; a job that reads a protected folder still works after its tick has exited; each run has one `dispatched` event per attempt. The report says "a real install" and no task, project or path.

---

## Definition of Done

- R1 to R9 hold, and each acceptance example has a passing test or QA step.
- Each row of "Death at each step" has a test that kills a process it started itself.
- No ledger schema change, and no raised idle budget.
- The serial due sweep is no longer reachable from `tidegap tick`; its use by OpenClaw and library callers is stated in its comment. The in-memory deferral map is gone from the store-backed path. No flag for the old behaviour is left: `TIDEGAP_MAX_RUNS=1` gives one run at a time.
- The Documentation Plan is carried out, and no page or learning says that a run holds the other runs.
- Code from attempts that were dropped is removed.
- The real-install check is recorded in the release's follow-up.
