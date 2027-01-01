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
- **Means:** The tick process stays alive while work is pending and runs the due runs beside each other inside itself (KTD1). It takes the tick lock only for its short ledger passes (KTD5). Each run claims its row, its owner and a run slot in one transaction (KTD2, KTD4).
- **Authority:** The requirements R1 to R9 are fixed. The KTDs decide how. An implementer may change a name or a helper, not a KTD; a KTD that proves wrong goes back to the plan first.
- **Stop conditions:** Stop and report when a unit needs a column or table in the ledger, when an idle tick needs more statements or processes than its budget, or when a paid call can be sent twice in a case that this plan does not name.
- **Execution profile:** Nine units in four PRs, in order, one writer. Main can be released after every merge (see "Implementation Units").

---

## Product Contract

### Summary

Today a tick runs its due tasks one after the other while it holds the tick lock. This plan lets that same process run them beside each other, puts a limit on how many run at once, and keeps the crash rules as strong as they are. The process is called the **coordinator** while it has live work. A new setting holds the total number of run slots; its default is 6.

### Problem Frame

On a real install, one tick dispatched a `command` task with a 6 hour time limit. The tick log has no line for the next 2 h 34 min. Then the task failed, and the next tick ran seven waiting runs. In that time a half-hourly job of another project missed five occurrences, and a `command` task with a 1 hour deadline started 62 minutes after it was queued, so after its deadline.

The cause is the form of the tick, not that task. `packages/cli/src/commands/tick.ts` takes the tick lock, and `Scheduler.tick` in `packages/core-ts/src/scheduler.ts` awaits each due run in a serial loop. launchd and systemd also start no second instance of a unit while the first one runs, so a narrower lock alone changes nothing on an installed daemon. The process that lives must do the other work itself.

### Requirements

**Start and limit**

- R1. A slow, hung or failing run never delays the start of another due run. While a coordinator lives, a due run starts within 60 seconds after the later of two moments: its planned time, and the moment when a slot that it may take is free. With no coordinator alive, it starts in the first pass of the next service start, one interval away at most (5 minutes by default). "Exceptions to the start bound" names every case outside this bound.
- R2. Parallel runs have a total cap, and one project cannot take every slot. A run that waits for a slot says so wherever its state is shown.

**Safety**

- R3. Crash safety stays as strong as now: a run whose process died is found and settled, no row is claimed twice, and every status change stays compare-and-set.
- R4. Run limits, provider usage limits, budgets, retries with a delay, `JOB_AUTO_PAUSE_FAILURES` and the Batch API paths keep working. Two runs never both pass a check that only one may pass.
- R5. One job never runs two occurrences at the same time. Occurrences missed while no slot was free give one run, not a backlog.

**Readers and runtimes**

- R6. Every reader of run state stays right: `queue list`, `queue show`, `queue wait`, the readiness model, the page server and its events, the Mac app, the extension, the MCP server, notices, wake, `tidegap logs` and the daily summary.
- R7. Jobs and the `command` and `claude-code` runs stay on Node. A ledger shared by Node and Python, or by an old and a new runtime, stays as safe as it is now.

**Cost and honesty**

- R8. An idle tick stays inside the budgets of `pnpm perf --check`. An empty queue starts no extra process, and the coordinator exits when nothing is left to do.
- R9. No silent partial path: each case this change does not cover is named in user-visible text or in the docs.

**Exceptions to the start bound**

| Case | What happens |
| --- | --- |
| Another program locks the ledger for more than 5 seconds | That pass fails, is logged, and the next one begins 30 seconds later |
| A tick of an older runtime works on the same ledger | It holds the tick lock for its whole serial sweep, as today |
| `tidegap update` installs a new version | It starts only when no run is live, and nothing starts until it ends |
| The coordinator hangs | The watchdog ends it after 10 minutes (KTD11); the next service start goes on |
| The computer sleeps | The time counts from the wake |

### Key Decisions

- **Every due run leaves the serial loop, not only `command` and `claude-code` runs.** A provider call can take its full time limit more than once, and it would hold the others in the same way.
- **The user gets one setting: the total number of slots.** The shares of a project and of long runs follow from it. Three numbers to keep consistent would be three ways to block the queue.
- **Missed occurrences give one run.** The next occurrence is counted from now, as after a sleep. Running all of them repeats the same work against the same state and fills the slots when the machine is already behind. The seven runs on the real install were seven different tasks and jobs, not one job's backlog.

### Acceptance Examples

- AE1. Covers R1. Given a `command` run that sleeps for an hour, when a second task of another project becomes due, then the same coordinator starts it within 60 seconds and it completes while the first run still runs.
- AE2. Covers R2. Given 6 slots and 2 running runs of project A, when a third run of A and one of B are due, then B starts, and A's run shows `waits for a run slot: this project uses 2 of 2`.
- AE3. Covers R2. Given 4 running long runs of four projects, when a run with the default limits of a fifth project is due, then it starts; a fifth long run waits.
- AE4. Covers R3. Given a coordinator that got SIGKILL with two live runs, when the next service start makes its first pass, then both rows are settled as interrupted and the retry policy of each decides the rest.
- AE5. Covers R4. Given ten due `claude-code` tasks and a usage limit that the first one reports, when the next pass runs, then the waiting tasks are deferred to the reset and no process starts for them. Runs already in flight defer themselves without using an attempt.
- AE6. Covers R5. Given a half-hourly job whose run lasts 2 hours, when it ends, then one occurrence follows, at the next slot after now.
- AE7. Covers R3. Given `tidegap tick --daemon` with two live runs, when it gets Ctrl-C, then it starts nothing new, stops both runs, settles both rows and exits 0.
- AE8. Covers R8. Given no due row and no submitted batch, when the tick runs, then it makes one pass, starts no process and no watchdog, and exits.
- AE9. Covers R1. Given 50 due short tasks of one project, when the first two end, then the next two start at once, and never more than 2 are live.

### Scope Boundaries

- No change to when a task is planned: windows, forecasts and deadlines stay.
- Runs that other programs start are outside the cap: `expedite` and `retry` in the MCP server, the OpenClaw sweep, a Python caller, and a tick of an older version. They already run beside the tick today. The docs say so.
- Batch runs use no slot. They wait at the provider, not on this machine.
- The cap counts runs. It does not count what a `command` starts itself.

**Considered and not built**

- **A detached process per run.** One death would end one run and not six. But each run would have to outlive the process that started it, and that rests on host behaviour that no test here can prove: what launchd ends when a job's process exits, whether a macOS privacy permission still counts for a process that outlives its job, the `KillMode` of systemd units that are already installed, and the Windows Task Scheduler. A privacy prompt under a service has hung this product before. The faults of the coordinator are in our own code, where a test reaches them. A real-install macOS test and a systemd test that prove survival would reopen this choice.
- A cap per runner, a priority per task, and a memory-based cap. The total and the two shares already stop the two known failures: one project or a few hours-long runs that take everything.
- Parallel batch calls. See KTD7.

### Deferred to Follow-Up Work

- A Windows service unit. Today Windows prints a command for a scheduled task.
- A channel message that is sent at least once; see "Found, not part of this program".

---

## Planning Contract

### Key Technical Decisions

- **KTD1. One coordinator, no second process per run.** The process that a service or a person starts stays alive while it has live work, and starts due runs beside each other up to the slot cap. A `command` or `claude-code` run is its child process, as today. A provider call is an async request in it. It exits when no run, no batch call, no unwritten outcome and no finish work is left and its last pass started nothing. The service then starts the next one at its interval. Rows that wait at a batch provider or for a later time do not keep it alive.

- **KTD2. A claim writes the status, the owner and the slot in one immediate transaction.** It checks that the row is still `scheduled` and due, that it is no batch candidate, that no other run of its job is live, `submitted` or still stopping, and that a slot is free (KTD4). Then it sets `running` and writes the one `dispatched` event of the attempt. It returns a typed result: claimed, moved on, not due, job active, or slot full with the reason. Today the claim and the event are two writes, and a tick that dies between them leaves a `running` row with no owner that nothing frees. The newest `dispatched` event is found by its event id, never by its time, so a clock step cannot hide the owner. The write of the outcome also checks that id, so a late writer cannot settle the next attempt.

- **KTD3. The owner of a run is the process, for its whole life.** One id, pid and process start time per process, in the field the tick uses today, `dispatched.details.tick`. A pass makes no new id. For its own id, the process does not ask whether its pid is alive: a run is live only while it is in the process's map of held runs, else it is dead. This rule holds in `deadTickRun`, in `freeDeadTickRuns` and in the job sweep (`interrupted`), so a run that an unexpected error dropped does not stay `running` for the life of a daemon. For another process the rule of today stays: pid and start time. An older runtime reads the same field and sees a live owner.

- **KTD4. Slots: 6 in all, 2 per project, 4 for long runs.** With a total of `T`: a project may use `max(1, min(T-1, max(2, floor(T/3))))`; long runs may use `max(1, T - max(1, floor(T/3)))` in all and `max(1, project share - 1)` per project. `T` = 1 gives one run at a time.

| Total | Per project | Long runs in all | Long runs per project |
| --- | --- | --- | --- |
| 1 | 1 | 1 | 1 |
| 2 | 1 | 1 | 1 |
| 3 | 2 | 2 | 1 |
| 6 | 2 | 4 | 1 |
| 12 | 4 | 8 | 3 |

  - *Long* means that the limits of all steps and sends of the run add up to more than 1 hour, or that one of them is `none`. So a `command` run with its summary call (60 minutes by default) and a provider call with its sends (40 minutes) are not long.
  - A project is the row's `origin_cwd`, or its job's. Rows without one share one pool, and the wait text says "runs without a project".
  - The used slots are the `running` rows whose newest dispatch carries the slot marker, plus cancelled runs that have not stopped yet (KTD9). They are read inside the claim transaction.
  - Free slots go to the oldest planned start first, then the earliest deadline, then the id. A run whose project or class is full is passed over, so it does not block the runs behind it. A pure planner picks the candidates first, so a refused row costs no write. After a lost claim the next candidate is tried at once.
  - The total is `TIDEGAP_MAX_RUNS`, 1 to 16.

- **KTD5. Passes are serial and short; runs are outside them.** `Scheduler.tick` is split in two: a *ledger pass* under the tick lock, and "run one claimed row" outside it. One process makes one pass at a time. A pass does this, in this order:
  1. Settle dead runs and dead batch claims, then the job sweep.
  2. Decide batch or direct for the due rows, then claim and start what fits.
  3. Plan: forecasts and replanning, for 20 seconds at most. A forecast that is still out is left, and the rest waits for the next pass.
  4. Start rows that became due, then release the lock.

  A pass begins when a run ends (ends within 1 second share one pass) and 30 seconds after the last pass ended. Channel sends, the digest, readiness alerts, clean-window messages and the budget check are not in the pass. The bound in R1 is the sum: 30 seconds to the next pass, 10 seconds for process checks (`ps`, in all, per pass), 20 seconds for planning. Housekeeping and the last-tick mark keep the cadence they have now, not one per pass.

- **KTD6. Where the state of a tick goes.** The run never shares its row object with a pass; it gets a private copy.

| State of today's tick | Becomes |
| --- | --- |
| Tick id, `Scheduler`, held-runs list of `failHeldRuns` | One per process |
| Settings, environment, adapters | Read again in each pass; adapters are rebuilt only when their config changed. A live run keeps what it started with |
| Provider probe, waiting list | One per pass |
| Abort signal, cancel watch, dispatch event id | One per run |
| The one `emit` at the end | One finish step per ended run (KTD8) |
| `process.exitCode` | 1 when a run that this process started failed; after a signal see KTD12 |
| Usage-limit deferrals of the tick | A map in the process, by provider and model after routing. An entry ends after 5 minutes of a monotonic clock; then one pass's first row asks the provider again |

  `Scheduler.tick` stays as a serial composition of the two parts, for OpenClaw and library callers.

- **KTD7. One batch lane beside the runs.** The process makes one batch call at a time, outside the lock and without a slot. Polls and submits take turns. A `submitted` row is polled at most once in 5 minutes, the one polled longest ago first, so submits cannot starve polls. Time limits: 60 seconds for a status read, 5 minutes for a submit or a result download.
  - The lane has one owner for all processes: one `meta` key with the process's id, pid and start time, the task id and the phase, taken by compare-and-set in the transaction of the claim. A process that finds a live owner does no batch work.
  - When the owner is dead, a row with a batch id goes back to `submitted`, and a row without one fails for good with `BATCH_SUBMIT_INTERRUPTED_ERROR`. It is never sent again by itself.
  - A batch submit writes no normal `dispatched` owner. An older runtime's job sweep would take such a row through the retry path and could send a paid batch twice.
  - Python and an older Node put a `running` batch row back to `submitted` when it is 5 minutes past its deadline, also while this process polls it. Then two processes can read one batch. That costs one more status read, and compare-and-set keeps one completion.

- **KTD8. One finish queue per process.** Each ended run passes through it in the order of completion. Under the tick lock: its job's sweep, result files, notices and wake, so two processes never write one result file at once. Outside the lock: the carbon budget check, then the channel events of the run and its job.
  - The digest and clean-window marks become compare-and-set claims, so two processes send one message.
  - The event `session_notice` is written in the same transaction as the job update that causes it. Today a death between the two loses the notice and the wake. The older text of this plan said that the ledger recovers them; it does not.
  - When a job's pause or end notice names a run, the plain failure message of that run is not sent, whichever process wrote the pause.
  - The process loads every module that it needs before its first claim, so an install that changes the folder cannot break a finish.

- **KTD9. A row that left `running` does not prove that its work stopped.** `queue cancel` writes the row, and the process stops the child a few seconds later. Until the child has exited, the run keeps its slot and its job stays active. In the owner's process the map of held runs says so. For other processes, a `cancelled` row counts while its owner lives, it ended in the last 5 minutes and it has no `stopped_run` mark. The user text says that a cancel stops a run normally within 15 seconds.

- **KTD10. Money: no paid result is thrown away, and no doubtful submit is repeated.** Both faults exist today. Both are fixed here, because six runs at once make a busy or locked ledger likelier and the lines are rewritten by the split.
  - *Outcome.* When the ledger refuses the write of a finished run, the process keeps the outcome in memory and tries the same write in every pass. The slot and the job stay taken, nothing is reported as completed, and the process does not exit by itself. A library caller without a loop retries for 60 seconds and then gets an error, never `completed`. One window stays: the process dies between the provider's answer and the write. Then the retry policy can pay twice, as today, and the docs say so.
  - *Batch submit.* An error counts as a refusal only when it proves that no batch exists: a 4xx other than 408, an error before the connection, a failed OpenAI file upload (the batch call comes after it), and 503 or 529, where the server says that it did not take the request. Everything else (a reset in flight, a timeout, 408, 500, 502, 504) ends the row with `batch_submit_interrupted`. A 429 is sent again only after its delay. A returned batch id is kept, and its write is tried again like an outcome.
  - *Fallback.* A routed batch that was refused goes back to `scheduled`, due now, with a mark in its `routing_decision` that only the direct path may take it. It then takes a normal slot. An older runtime ignores the mark and at worst is refused once more.

- **KTD11. Hang and death of the coordinator.**
  - *Bounds.* Every synchronous wait has one: 5 seconds for SQLite, 10 seconds for `ps` in a pass, 20 seconds for planning.
  - *Hang.* A small watchdog thread starts with the first claimed run. Each pass attempt that returns is a beat, also a failed one, so a locked ledger is no hang. After 10 minutes of its own ticks without a beat, which makes it safe over a sleep, the thread writes one log line and ends its own process with SIGKILL on its own pid. The service starts the next one. A pass also stores the time of its beat in `meta`, and `tidegap status` shows it.
  - *Death.* All live runs of the process lose their owner, 6 at most. The first pass of any later process settles each by KTD3, and the retry policy decides: one retry after 30 minutes by default, the job sweep for a job. A run with `none` and no readable owner stays and holds its slot until `tidegap queue cancel <id>`; `tidegap status` names it.
  - *Children left behind.* After the start of a child, its pid (the group leader) and its system start time are added to the `dispatched` event. Before a later pass settles the row, it checks both again. If both match, the group gets SIGTERM, and in the next pass SIGKILL if it still runs; then the row is settled. If the start time cannot be proved (the leader is gone, a clock step on Linux, Windows), nothing is signalled, the log names the pid, and the row is settled as today.
  - *Memory.* One heap now serves all runs, so the kept output of a `claude` child gets a cap of 32 MiB. A run over it fails with a clear error.

- **KTD12. Signals.** The daemon's handler is used in every mode, `--once` included. The first signal stops new starts, stops the children, aborts provider calls and settles every held run. A second one, 1 second later or more, settles all held runs at once and exits with 128 plus the signal number. After a first signal `--once` exits with 128 plus the number and `--daemon` with 0, as today.

- **KTD13. No maximum age; a version check in each pass.** At its head a pass compares the loaded version with the one installed on disk. When they differ, it starts nothing, lets the live runs end, and exits; the next service start runs the new code.
  - `tidegap update` is refused while a run is live, as today, and its message names the runs. It now treats a ledger that it cannot read as busy. It takes the tick lock and holds it through the install, and claims happen only under that lock, so no run starts in between.
  - `tidegap install` changes no runtime under a live run: it takes only its own lock and postpones the reload of the macOS service while a run lives.

- **KTD14. The tick lock.** It is held for one pass, not for a run. Everywhere, in `tickRunning` and the updater too, a holder is judged by pid and start time and not only by the age of the file. An error while the lock is opened means no pass. A process that meets the lock tries for up to 60 seconds, then reports "another tick is running", as today. An older runtime still takes over a lock whose file is 60 seconds old; the holder touches it every 10 seconds, as today.

- **KTD15. Three ways to start it, one loop.**
  - The service runs the loop until nothing is left.
  - `tidegap tick --once` by hand beside a live coordinator makes its own passes between the other's, starts only what the free slots allow, waits for its own runs, prints each row that was due and could not start with the reason, and returns.
  - `tidegap tick --daemon` is the same loop without an end.

### High-Level Technical Design

The design is a direction for the implementer, not code.

```mermaid
sequenceDiagram
  participant S as Service timer
  participant C as Coordinator
  participant L as Ledger
  participant A as Run A (long)
  participant B as Run B (short)
  S->>C: start
  C->>L: pass 1 under the tick lock: settle, job sweep
  C->>L: claim A with owner and slot, one transaction
  C->>A: start, outside the lock
  C->>L: planning (20 s at most), release the lock
  Note over S: starts no second instance
  C->>L: pass 2, 30 s later: B is due, claim B
  C->>B: start
  B-->>C: ended
  C->>L: outcome by compare-and-set
  C->>L: pass 3 at once: result file, notices, next starts
  C->>C: budget check, channel events
  A-->>C: ended
  C->>L: outcome, last pass starts nothing
  C->>S: exit
```

```mermaid
flowchart TB
  Start[Process starts] --> Lock{Tick lock free within 60 s?}
  Lock -->|no| Busy[Report: another tick is running]
  Lock -->|yes| Ver{Loaded version is the installed one?}
  Ver -->|no| Drain[Start nothing new]
  Ver -->|yes| Pass[Pass: settle, claim, plan, claim]
  Pass --> Left{Run, batch call, unwritten outcome or finish work left?}
  Drain --> Left
  Left -->|no| Exit[Exit]
  Left -->|yes| Wait[Wait: a run ends, or 30 s]
  Wait --> Lock2[Take the tick lock]
  Lock2 --> Ver
```

```mermaid
stateDiagram-v2
  [*] --> scheduled
  scheduled --> scheduled: no free slot, or usage limit (deferred)
  scheduled --> running: claim with owner and slot
  running --> completed: outcome
  running --> failed: outcome, or owner gone and no retry left
  running --> scheduled: retry, deferral, or owner gone with a retry left
  running --> cancelled: queue cancel (slot kept until the child exits)
  scheduled --> submitted: batch lane
  submitted --> completed: batch lane
  submitted --> failed: batch lane
```

"Waits for a slot" is no status. Each reader derives it from a due `scheduled` row and the used slots, so nothing is written per pass.

**Forms compared**

| Question | Detached process per run | Coordinator (chosen) | One tick process per lane |
| --- | --- | --- | --- |
| R1 on an installed daemon | Holds if the host lets runs outlive the tick | Holds: the live process starts the next run itself | Fails inside a lane |
| One death ends | One run | Up to 6 runs, each settled by its retry policy | One lane |
| What must be proved | Host behaviour on three systems | Our own loop, with fake time and recorded pids | Both |
| Money and limit checks | All in the ledger | In memory for one process; the ledger for overlap | In the ledger |
| Idle cost | None | None: it exits | One process per lane |

**Death at each step**

| Who dies, when | What is left | What settles it |
| --- | --- | --- |
| Coordinator, before a claim | Row `scheduled` | The next pass of any process |
| Coordinator, after a claim | Row `running`, owner gone, perhaps a child | The next service start: child group ended if proved, then interrupted through the retry policy |
| Coordinator, after the answer and before the write | Row `running`, outcome lost | The same; a paid call can be repeated, as today |
| Coordinator, after the outcome | Outcome stored, finish work open | The next pass writes result files, notices and wake; a channel message not yet sent is lost, as today |
| Coordinator, in a batch submit | Row `running`, lane owner gone, no batch id | The next pass: final failure, never sent again by itself |
| Coordinator, in a batch poll | Row `running` with a batch id | The next pass: back to `submitted` |
| A child only | The run ends with its exit code or signal | The coordinator, at once |

- **Reused pid:** on macOS the start time proves that the process is another one. Where it proves nothing (Linux after a clock step), the time rule of today applies: the run's limits plus a grace.
- **Sleep:** it changes neither pid nor start time. The age of a run is counted on awake time, as today.

**What stays serial, and why that is safe**

- The pass: each step has a bound, and the starts come before network and messages.
- The batch lane: a slow call delays other batch work by its own time limit at most, and no due run.
- The runs of one job: the claim refuses a second one, the extra run of `tidegap jobs run` included.
- The finish queue: it delays messages, never a start.

**R4, check by check**

| Check | With parallel runs |
| --- | --- |
| Time limits | One timer per run |
| Retries with a delay | Written with the outcome in one compare-and-set, guarded by the dispatch id |
| Usage limits | KTD6. No check reads the 5-hour or weekly meter before a start today, and this plan adds none |
| Carbon budget | It alerts and never blocks. It is checked in the order of completion, so the alert names the run that crossed the line |
| `JOB_AUTO_PAUSE_FAILURES` | One live run per job, and the job row changes by revision, so the count stays in order |
| Claude Code budget per run | Per run already |

### System-Wide Impact

- **Mixed Node versions on one ledger:** an older tick ignores the slots. Its claim is still compare-and-set, so no row is claimed twice. It reads the owner correctly (KTD3). It starts its own rows one after the other until it is updated.
- **Python:** the Python tick is a library call. It runs due provider calls one after the other, takes no tick lock and claims by an immediate transaction. It changes a `running` row of another process in one case: a batch row 5 minutes past its deadline goes back to `submitted` (KTD7). Its code does not change. Its README says that its calls are outside the slot cap and that a slow call delays only the calls of the same caller.
- **`tidegap update`:** it is refused while a run is live. With more runs it finds a free moment less often; its message names the live runs.
- **Mac app, extension and MCP server:** they show rows by status and hold no "one run at a time" rule. The server puts the wait text in the line that they already show; U8 checks each client.

### Risks

- **Memory.** One process and up to 6 children. U9 measures the coordinator's own resident memory with six live runs before the default goes on. Above 60 MB over an idle tick, the default stays at 1 and the plan is reopened. The memory of six real `claude` children is not provable here; the lever for the user is `TIDEGAP_MAX_RUNS`.
- **One death ends up to 6 runs.** Accepted with the form. The watchdog, the bounded waits and the settle rules make it rare and recoverable.
- **The Node event loop.** A synchronous call in one run stops all of them for its length. U7 tests the bounds.
- **503 and 529 as a refusal** of a batch submit rest on what the provider documents. A provider that breaks this rule could create a batch twice. U3 keeps the list of codes in one place.
- **More writers on one ledger.** Progress events of 6 runs every 15 seconds are far below what WAL and the 5 second busy timeout handle; U2 tests concurrent claims.

### Documentation Plan

- `apps/web/content/docs/09-config.md`: replace "`none` holds other tasks" with the slot rules; add `TIDEGAP_MAX_RUNS`; what the cap does not count; a row that was deferred stays deferred when a limit lifts early.
- `apps/web/content/docs/10-jobs.md`: stop and SIGKILL texts (one process, all of its runs), catch-up, cancel "normally within 15 seconds".
- `apps/web/content/docs/03-cli.md`, `01-install.md`, `11-faq.md`: the three ways to start a tick; `limits` shows the slots; a tick process that stays alive is normal; a paid call can be repeated after a death.
- `docs/spec/ui-client-api.md`: the readiness code, the slots object, the waiting text.
- `CONCEPTS.md`: Tick stays "one pass of the scheduler"; new terms **Coordinator** (the tick process while it has live work) and **Run slot**. "Worker" stays on the avoid list.
- `packages/core-py/README.md`: the sentences from "System-Wide Impact".
- `docs/solutions/`: correct the statements that a tick awaits one dispatch at a time in `logic-errors/compare-and-set-task-transitions.md`, `logic-errors/floating-jobs-occurrence-sweep.md`, `logic-errors/readiness-model-will-queued-tasks-run.md`, `logic-errors/sleep-gap-is-not-a-dead-daemon.md`, `logic-errors/an-unrefd-timeout-times-nothing-out.md`, `tooling-decisions/running-claude-p-from-a-daemon.md` and `best-practices/vetting-a-process-by-pid-before-signalling.md`.
- `CHANGELOG.md`, under `[Unreleased]`:
  - PR 1, Fixed: "A finished run whose result could not be written at once is no longer run again. A batch submit with an unclear answer is no longer sent a second time."
  - PR 3, Changed: "The tick process stays alive while a run is live. Job schedules and batch polls go on beside it. A hung tick process ends itself after 10 minutes."
  - PR 4, Fixed: "A slow or hung run no longer holds the other due runs. Up to 6 run at once, at most 2 of one project. `tidegap limits` shows and sets the total (`TIDEGAP_MAX_RUNS`); 1 gives one run at a time."

### Sources

- Serial loop, claims and dead-tick rule: `packages/core-ts/src/scheduler.ts` (`tick`, `claimForTick`, `deadTickRun`, `freeDeadTickRuns`, `submitBatch`), `packages/core-ts/src/storage/sqlite.ts` (`claimScheduled`, `transitionIf`, `annotateEvent`), `packages/core-ts/src/jobs.ts` (`runTimeAllowance`, `interrupted`), `packages/core-ts/src/quota.ts` (`prepareTick`).
- Tick lock and stop rules: `packages/cli/src/commands/tick.ts`, `packages/cli/src/atomic-file.ts`. Update: `packages/cli/src/update/run.ts`.
- Messages: `packages/cli/src/channels/emit.ts`, `packages/cli/src/handoff/results.ts`, `packages/cli/src/handoff/notices.ts`.

---

## Implementation Units

| Unit | Name | PR | Depends on |
| --- | --- | --- | --- |
| U1 | Slot rules | 1 | - |
| U2 | Claim with owner and slot in one transaction | 1 | U1 |
| U3 | No paid result lost, no doubtful submit repeated | 1 | U2 |
| U4 | Split of the tick into pass and run | 2 | U2, U3 |
| U5 | Setup per pass and the finish queue | 2 | U4 |
| U6 | The coordinator loop | 3 | U5 |
| U7 | Hang, death and children left behind | 3 | U6 |
| U8 | Readers and the visible wait | 4 | U7 |
| U9 | The setting, the default, proof and docs | 4 | U8 |

One agent does one unit. The ledger schema does not change in any PR. Main can be released after each merge:

| A release cut right after | What a user gets |
| --- | --- |
| PR 1 | The serial tick as now. A finished run is not paid twice when the ledger was busy, and an unclear batch submit is not repeated. |
| PR 2 | The same behaviour. Notices of a paused job are no longer lost, and a pause gives one message. |
| PR 3 | Still one direct run at a time: the total is fixed at 1 in the code, with no setting. Job schedules, settling and batch work go on beside a long run. Docs and `long_run` stay true. |
| PR 4 | Up to 6 runs at once, with the setting, the texts and the docs. |

### PR 1. Ledger rules

Waits on: nothing.

### U1. Slot rules

- **Goal:** One pure module decides who may take a slot and why a run waits.
- **Requirements:** R2.
- **Dependencies:** none.
- **Files:** `packages/core-ts/src/run-slots.ts` (new), `packages/core-ts/src/index.ts`, `packages/core-ts/test/run-slots.test.ts` (new).
- **Approach:** KTD4. Input: the total, the live runs (project, long or not) and the due rows in order. Output: the rows to start, and for each other row the reason (`total`, `project`, `long`) with its text. Texts: `waits for a run slot: 6 of 6 in use`, `waits for a run slot: this project uses 2 of 2`, `waits for a run slot: 4 of 4 long runs in use`. The setting's key, range and parser live here; it is not added to `RUN_LIMITS`, because the Python twin shares that registry's vectors. An unreadable value gives the default with one warning. Nothing reads the setting until U9.
- **Patterns:** `packages/core-ts/src/run-limits.ts` for the definition and the parse errors.
- **Test scenarios:** The table in KTD4 for totals 1, 2, 3, 6, 12 and 16. AE2 and AE3. A full project is passed over and the next project starts. Rows without a project share one pool and its text. Limits that add up to exactly 60 minutes are not long; 61 minutes and `none` are. Same planned start: the earlier deadline wins, then the id. Values 0, 17, `abc` and an empty line.
- **Verification:** The new test file passes; the module has no clock, store or process access.

### U2. Claim with owner and slot in one transaction

- **Goal:** No `running` row of a direct run exists without its owner, and no cap is passed twice.
- **Requirements:** R2, R3, R5, R7.
- **Dependencies:** U1.
- **Files:** `packages/core-ts/src/storage/sqlite.ts`, `packages/core-ts/src/scheduler.ts`, `packages/core-ts/src/jobs.ts` (the allowance without its grace, for "long"), `packages/core-ts/src/task-events.ts`, `packages/core-ts/test/claim-run.test.ts` (new), `packages/core-py/tests/test_tick.py`.
- **Approach:** KTD2, KTD9. The serial tick uses the new claim at once, without slot limits, so the gap between claim and event closes in this PR. `dispatchProviderCall` no longer writes its own event where the claim did. Direct runs only: the batch submit claim keeps its form of today until U4, so a dead submit never gets an owner that leads to a retry. Callers without an owner (OpenClaw, libraries) keep their claim.
- **Execution note:** Write the gap test first: a process that dies right after the claim must leave a row that the next tick can judge.
- **Patterns:** `transitionIf` for the event in the same transaction.
- **Test scenarios:** Two stores on one file claim the last slot; one wins and the other gets the reason. Two claims for one row; one wins. A second run of a job is refused, the extra run included, also while the first is cancelled and still stopping. A row rescheduled between the read and the claim is "not due". An event insert that throws rolls the status back. An outcome with an old dispatch id changes nothing. Two `dispatched` events with reversed times: the higher id is the owner. A batch submit claim writes no owner. Python: a tick leaves a `running` direct row with the slot marker as it is.
- **Verification:** `pnpm --filter @tidegap/core test` and the one Python test file pass; the existing tick tests count one `dispatched` event per attempt.

### U3. No paid result lost, no doubtful submit repeated

- **Goal:** The two double payments that the ledger can prevent are gone.
- **Requirements:** R3, R4.
- **Dependencies:** U2.
- **Files:** `packages/core-ts/src/scheduler.ts`, `packages/core-ts/src/run-limits.ts` (classes of a submit error), `packages/core-ts/src/providers/anthropic.ts`, `packages/core-ts/src/providers/openai.ts`, `packages/core-ts/test/outcome-write.test.ts` (new), `packages/core-ts/test/batch-submit-errors.test.ts` (new), `packages/core-ts/test/batch.test.ts`, `packages/core-ts/test/routing.test.ts`.
- **Approach:** KTD10, and the time limits of KTD7. In this PR the serial tick retries a kept outcome inside the tick, for 60 seconds; the loop of U6 takes over later. The OpenAI adapter reports whether the upload or the batch call failed.
- **Execution note:** This path costs money. Write the "sent once" tests first, with a fake provider that counts calls.
- **Test scenarios:** The ledger is busy for two writes after a successful call: one provider call, outcome stored. It stays busy past the bound: an error, no `completed` result. Each error class of KTD10, one case each: refused, retried or final. An OpenAI upload that fails: no batch call, and a retry is allowed. A submit that hangs: final after 5 minutes of fake time, one submit. A routed batch with a 400: back to `scheduled` with the direct mark, then one direct call. A batch id whose write fails once: stored, no second submit.
- **Verification:** The listed tests pass; the fake provider counts one submit per row in every case.

### PR 2. The split

Waits on: the merge of PR 1 (code dependency). It is separate because it moves code without a change in behaviour, and a reviewer must be able to check that alone.

### U4. Split of the tick into pass and run

- **Goal:** A ledger pass and a claimed run are separate calls that may overlap.
- **Requirements:** R1, R3, R4.
- **Dependencies:** U2, U3.
- **Files:** `packages/core-ts/src/scheduler.ts`, `packages/core-ts/src/batch-lane.ts` (new), `packages/core-ts/src/quota.ts`, `packages/core-ts/src/jobs.ts`, `packages/core-ts/src/task-events.ts`, `packages/core-ts/test/scheduler-pass.test.ts` (new), `packages/core-ts/test/batch-lane.test.ts` (new), `packages/core-ts/test/tick.test.ts`, `packages/core-ts/test/jobs-sweep.test.ts`, `packages/core-ts/test/stranded-batch-polls.test.ts`.
- **Approach:** KTD3, KTD5, KTD6, KTD7. `Scheduler.tick` composes the parts in today's serial order, so its callers see no change. Rows whose runner this host does not serve stay held, as now (`holdUnserved`); a row with a missing provider fails at the claim with a clear error and takes no slot.
- **Execution note:** The existing tick tests must pass unchanged before the first new test is written.
- **Test scenarios:** A pass while a run never ends: a second row starts. A run of the own id that is not in the held map is settled; one that is in it is left, by the job sweep too. A pass changes a cached row: the live run's copy does not change. Forecasts that hang: starts come first, and the pass ends after 20 seconds of fake time. Usage limit: AE5, and after 5 minutes one row asks again. Batch lane: two processes, one owner; the owner is dead in a poll and in a submit; 20 rows to submit and one to poll, and the poll gets its turn; an overdue row moved back by another process gives one completion.
- **Verification:** `pnpm --filter @tidegap/core test` passes, with no change to an expected value in the existing tick, batch and jobs tests.

### U5. Setup per pass and the finish queue

- **Goal:** Each ended run is reported by itself, once, in order.
- **Requirements:** R3, R6.
- **Dependencies:** U4.
- **Files:** `packages/cli/src/commands/tick.ts`, `packages/cli/src/run/setup.ts` (new), `packages/cli/src/run/finish.ts` (new), `packages/cli/src/channels/emit.ts`, `packages/core-ts/src/jobs.ts`, `packages/core-ts/src/storage/sqlite.ts`, `packages/cli/test/run-finish.test.ts` (new), `packages/cli/test/channels-emit.test.ts`, `packages/cli/test/tick-digest.test.ts`, `packages/cli/test/handoff-notices.test.ts`, `packages/core-ts/test/jobs-sweep.test.ts`.
- **Approach:** KTD6, KTD8. The code of `tickBody` is moved, not copied. The serial tick calls the finish step after each run.
- **Test scenarios:** Two runs end together: two result files with `written: true`, two channel events, in order. A job paused by its third failure: one message, also when another process wrote the pause. A process that dies right after the job update: the notice is in the ledger. Two processes at the digest time: one digest. The run that crosses the carbon budget is the one that the alert names. A channel that hangs: the next run's outcome is still written.
- **Verification:** `pnpm --filter @tidegap/cli test` passes; the output of `tick --once --json` is unchanged in the existing tests.

### PR 3. The coordinator, one run at a time

Waits on: the merge of PR 2 (code dependency). It is separate because it changes how long the process lives, and that needs a release of its own if the next PR waits.

### U6. The coordinator loop

- **Goal:** The process makes passes beside its live runs and leaves when nothing is left.
- **Requirements:** R1, R3, R8.
- **Dependencies:** U5.
- **Files:** `packages/cli/src/run/coordinator.ts` (new), `packages/cli/src/commands/tick.ts`, `packages/cli/src/commands/queue-watch.ts`, `packages/cli/src/commands/install.ts`, `packages/cli/src/update/run.ts`, `packages/cli/src/update/host.ts`, `packages/cli/src/update/worker.ts`, `packages/cli/test/coordinator.test.ts` (new), `packages/cli/test/tick.test.ts`, `packages/cli/test/tick-lock.test.ts`, `packages/cli/test/update-run.test.ts`, `packages/cli/test/install.test.ts`, `packages/cli/test/queue-watch.test.ts`.
- **Approach:** KTD1, KTD5, KTD12 to KTD15. The total is a constant of 1 in this PR; tests pass another total through the constructor. Clock, timer and run start are seams. Log lines are written as things happen, each with a time and the task id. `queue wait` no longer takes a free lock as "no tick is running"; it reads the live owner.
- **Execution note:** Loop tests use fake time. Signal tests signal only a pid that the test recorded at the start; see `docs/solutions/developer-experience/deterministic-process-kill-tests.md`.
- **Test scenarios:** With total 6: AE1, AE2, AE9 and the 60 second bound, for a row that becomes due at the worst moment of a pass. With total 1: a second due run waits, while a job occurrence is planned and a batch is polled. AE8. A failed ledger write keeps the process alive, and a later pass stores it. AE7; `--once` with a first and a second signal and their exit codes. A new version on disk: no claim, live runs end, exit. Update with a live run, with an unreadable ledger, and between two passes. A lock file that is 60 seconds old and whose holder lives is not taken. `--once` beside a live coordinator: it starts what is free, prints the reason for the rest, returns. A lock that stays busy for 60 seconds: today's message.
- **Verification:** `pnpm --filter @tidegap/cli test` passes; `pnpm perf --check` passes with no raised budget.

### U7. Hang, death and children left behind

- **Goal:** A coordinator that hangs or dies blocks nothing for good.
- **Requirements:** R1, R3, R9.
- **Dependencies:** U6.
- **Files:** `packages/cli/src/run/watchdog.ts` (new), `packages/cli/src/run/leftovers.ts` (new), `packages/cli/src/run/coordinator.ts`, `packages/cli/src/process-group.ts`, `packages/cli/src/jobs/run-shell.ts`, `packages/cli/src/providers/claude-code.ts`, `packages/cli/src/commands/status.ts`, `packages/cli/scripts/bundle.mjs`, `packages/cli/test/watchdog.test.ts` (new), `packages/cli/test/leftovers.test.ts` (new), `packages/cli/test/claude-code-adapter.test.ts`, `packages/cli/test/status.test.ts`.
- **Approach:** KTD11. The watchdog thread holds no store and imports nothing from the scheduler. The bundle carries it as an entry of its own, so the CLI start does not grow.
- **Execution note:** Process tests signal only recorded pids. The code under test signals a group only after the check of pid and start time.
- **Patterns:** `docs/solutions/best-practices/vetting-a-process-by-pid-before-signalling.md`.
- **Test scenarios:** A test process that blocks its event loop with a short watchdog limit: one log line, and the process ends. A ledger locked longer than the limit: no end, because failed passes are beats. A sleep gap in the thread's clock: no end. No claimed run: no thread. AE4 with a recorded pid and a child that ignores SIGTERM: SIGTERM in one pass, SIGKILL in the next, then the row is settled. A pid with another start time: no signal, a log line, the row is settled. A `claude` child over the output cap: a clear failure, and the other run goes on. Each row of "Death at each step".
- **Verification:** The listed tests pass; `tidegap status` shows the last beat and the live runs.

### PR 4. Visible and on

Waits on: the merge of PR 3 (code dependency). It is separate because the texts, the clients and the default change together, and nothing before it may show a wait that cannot happen.

### U8. Readers and the visible wait

- **Goal:** Every surface says what runs, what waits for a slot and why.
- **Requirements:** R2, R6, R9.
- **Dependencies:** U7.
- **Files:** `packages/core-ts/src/readiness.ts`, `packages/cli/src/readiness.ts`, `packages/cli/src/commands/queue.ts`, `packages/cli/src/commands/status.ts`, `packages/cli/src/ui/api.ts`, `packages/cli/src/ui/events.ts`, `packages/cli/src/ui/views/status.ts`, `packages/cli/src/ui/views/needs-you.ts`, `packages/mcp-server/src/server.ts`, `docs/spec/ui-client-api.md`, `packages/core-ts/test/readiness.test.ts`, `packages/cli/test/readiness.test.ts`, `packages/cli/test/ui-view-status.test.ts`, `packages/cli/test/ui-view-needs-you.test.ts`, `packages/cli/test/ui-change-feed.test.ts`. Checked, and changed only if a check fails: `apps/macos/TidegapKit`, `apps/extension`.
- **Approach:** The reason comes only from `run-slots.ts`. `long_run` stays only for a row that an older runtime's tick holds. A new problem, `slots_full`, appears when a row is past its deadline and no slot is free for it now; it names the oldest live runs and the cancel command. It states no waiting time, because the ledger does not store since when a slot was missing. Any other wait is a note. The page sends the waiting rows again when a run starts or ends, since their own rows do not change. The server puts the text in the line that the Mac app and the extension already show. `tidegap status` lists a run with an unknown owner and how to end it.
- **Test scenarios:** Each reason in `queue list`, `queue show`, the page and the MCP status. A live run beside a due row: no `long_run`; an older runtime's run: `long_run`. `slots_full` past the deadline and not before. A run ends: the page gets the changed text of the waiting row without a reload. `queue wait` on a run of a dead coordinator returns after it is settled. The daily summary counts each run once. Mac app and extension fixtures with two running rows and one waiting row.
- **Verification:** The listed tests, `swift test` in `apps/macos/TidegapKit` and the extension tests pass.

### U9. The setting, the default, proof and docs

- **Goal:** Parallel runs are on, proved end to end, and described where users look.
- **Requirements:** R1, R2, R8, R9.
- **Dependencies:** U8.
- **Files:** `packages/cli/src/limits.ts`, `packages/cli/src/commands/limits.ts`, `packages/cli/src/ui/settings.ts`, `packages/cli/src/run/coordinator.ts`, `packages/cli/test/limits-command.test.ts`, `packages/cli/test/ui-settings-limits.test.ts`, `scripts/qa/cli-flows.mjs`, `scripts/perf/workloads.mjs`, `scripts/perf/budgets/ledger.json`, `CHANGELOG.md`, `CONCEPTS.md`, and the pages of the Documentation Plan.
- **Approach:** Order inside the unit: the perf rows first, then the default. The perf rows: resident memory of the coordinator with six live runs next to one idle tick, and the statements of a pass with six live runs. Idle budgets are not raised. Then the constant of U6 becomes the setting with the default 6, read in each pass. Lowering it ends no live run.
- **Test scenarios:** `tidegap limits` shows, sets and resets the total, in JSON too; Settings does the same. QA step S42 in the sandbox home, on the built CLI: a 60 second `command` task of project A and a short one of project B; B completes while A is `running`; then A is cancelled by id and its group is gone. SIGKILL to the recorded pid of a coordinator: the next tick settles the row. An idle tick starts no process and exits.
- **Verification:** `pnpm qa cli`, `pnpm perf --check`, `pnpm gen:docs:check` and docs-drift pass; the PR body has the measured memory, and it is at most 60 MB over an idle tick.

---

## Verification Contract

| Check | When | Proves |
| --- | --- | --- |
| The gate in `CLAUDE.md`, plus the unit tests of the packages a PR touches | Each PR | Nothing else broke |
| Fake-time tests through the clock and start seams | U1 to U6 | Order, caps, bounds, the 60 seconds of R1 |
| Counting fake providers | U3, U4 | No second submit, no second paid call |
| Process tests with recorded pids | U6, U7 | Signals, and each row of "Death at each step" |
| `pnpm perf --check` | Each PR | R8 |
| `pnpm qa cli` | PR 3, PR 4 | AE1, AE4, AE8 on a built CLI |

**Real-install check, read-only, after the release of PR 4.** On a macOS install with the daemon, over one day: the log has pass lines while a run longer than two intervals is live; no due run started later than R1 allows; a job that reads a protected folder still works beside other runs; the process is gone when the queue is idle and comes back at the next interval; the memory with several live `claude` runs is noted. The report says "a real install" and no task, project or path.

---

## Definition of Done

- R1 to R9 hold, and each acceptance example has a passing test or QA step.
- Each row of "Death at each step" has a test that ends a process it started itself.
- No ledger schema change, and no raised idle budget.
- `tidegap tick` no longer reaches the serial composition; its use by OpenClaw and library callers is stated in its comment. No flag for the old behaviour is left: `TIDEGAP_MAX_RUNS=1` gives one run at a time.
- The Documentation Plan is carried out, and no page or learning says that a run holds the other runs.
- Code from attempts that were dropped is removed.
- The real-install check is recorded in the release's follow-up.

---

## Found, not part of this program

These faults exist today, and parallel runs make none of them likelier or dearer. Each needs its own fix.

- **Result file without its event** (`packages/cli/src/handoff/results.ts`): a process that dies after the file is in place and before its event is stored makes the next sweep report `written: false` for a file that is there.
- **Lost budget alert** (`packages/cli/src/channels/emit.ts`): the alert's mark is stored before the message goes out, so a death between them loses the alert.
- **Lost channel message** (`packages/cli/src/channels/emit.ts`): a death between a run's outcome and its message loses the message. Result files, notices and wake are recovered.
- **Deferred longer than needed** (`packages/core-ts/src/scheduler.ts`): a row deferred to a limit's reset stays there when the limit lifts early.
- **Age rule for overdue batch rows** (Python scheduler and older Node runtimes): a `running` batch row is taken back by its age and not by its owner. KTD7 makes the overlap harmless.

---

## Review findings and what the plan does

An independent review of the first version of this plan gave 28 findings. Each was checked against the code. "Vanishes" means that the fault belonged to the detached process per run.

| No. | Finding | Verdict | What the plan does |
| --- | --- | --- | --- |
| 1 | A successful paid call is retried when its outcome cannot be written | True | Fixed: KTD10, U3, U6. Exists today; parallel runs make it likelier |
| 2 | A paid batch submit is repeated after an unclear error, without any process death | True | Fixed: KTD10, U3. Exists today; the lines are rewritten and it costs money |
| 3 | The last stranded batch cannot start its own recovery | True | Vanishes: every pass settles a dead batch claim (KTD5, KTD7) |
| 4 | A missing start report does not prove that a child may be ended | True | Vanishes: no start report exists; the process claims for itself |
| 5 | A row that left `running` does not prove that its work stopped | True | Fixed: KTD9, KTD11, U2, U7 |
| 6 | An older Node or a Python tick can take back a batch row that is being polled | Partly | Text corrected (Python, KTD7); the overlap costs one read. The age rule is in "Found, not part of this program" |
| 7 | Two passes race for the same paid work | True | Fixed: one owner for the batch lane and the direct mark, KTD7, KTD10, U3, U4 |
| 8 | Ordering events by wall clock can hide the owner | True | Fixed: newest event by id, KTD2, U2 |
| 9 | A `scheduled` row cannot take the planned deferral step | True | Vanishes: the hold stays in the process, claim then defer as today (KTD6) |
| 10 | Old code goes on after an update | True | Fixed: version check in each pass, KTD13, U6 |
| 11 | An old time stamp on the lock is no proof that its holder is gone | True | Fixed: pid and start time, KTD14, U6 |
| 12 | "Starts within one interval" fails even with a free slot | True | Fixed: R1 is a tested bound of 60 seconds with named exceptions, KTD5, U6 |
| 13 | The release relies on host behaviour that is not proved | Partly | Vanishes: no run outlives its process |
| 14 | A job can lose its notice and its wake | True | Fixed: one transaction, KTD8, U5; the plan's contrary sentence is corrected |
| 15 | A finish lock does not make a result file and its event one step | True | The lock part vanishes with the finish lock. The file part is in "Found, not part of this program" |
| 16 | One automatic pause gives two channel messages | True | Fixed: KTD8, U5 |
| 17 | A reused pid or an unknown owner can hold a slot for good | True | Fixed: shown in `tidegap status` with the command that ends it, never freed by a guess, KTD11, U8 |
| 18 | "Detached" does not mean that the parent can exit | Partly | Vanishes: the parent stays |
| 19 | A recent tick does not entitle an ended run to start new ones | True | Vanishes: only the coordinator starts runs |
| 20 | The selection wastes slots and breaks its own order | True | Fixed: pure planner, next candidate at once, batch decided first, KTD4, KTD5, U1, U4 |
| 21 | The shares do not limit the workload that a user expects | Partly | Fixed: "long" counts all steps, one pool without a project, the docs say what the cap does not count, KTD4, U1, U9 |
| 22 | The 5 minute hold is neither a delay nor a single probe | Partly | Fixed: defined in KTD6 with a monotonic clock, U4. A row already deferred stays deferred: "Found, not part of this program" |
| 23 | The budget alert can name the wrong run | True | Fixed: order of completion, KTD8, U5. The alert lost by a death is in "Found, not part of this program" |
| 24 | New submits can starve the batch polls | True | Fixed: turns and time limits, KTD7, U3, U4 |
| 25 | The adapter and waiting modes are not what the plan said | Partly | Fixed: one loop, unserved runners stay held, a missing provider fails clearly, KTD15, U4, U6 |
| 26 | The waiting time and the clients' texts do not follow from the status | True | Fixed: no duration in the text, rows are sent again when a run starts or ends, U8 |
| 27 | A half-merged program is a working path to a double batch submit | Partly | Fixed: the batch claim keeps its form until its new owner rule arrives in the same unit, U2, U4; every merge can be released |
| 28 | The smaller form was rejected for a wrong reason | True | Fixed: the coordinator is that form; "Forms compared" is rewritten |
