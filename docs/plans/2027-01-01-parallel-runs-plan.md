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
- **Means:** The tick process stays alive while work is pending and runs the due runs beside each other inside itself (KTD1). It is the only tick process of its ledger and holds the tick lock for its whole life (KTD14). Each run claims its row, its owner and a run slot in one transaction (KTD2, KTD4). A slot is free again only when the run's work has stopped (KTD9).
- **Authority:** The requirements R1 to R9 are fixed. The KTDs decide how. An implementer may change a name or a helper, not a KTD; a KTD that proves wrong goes back to the plan first.
- **Stop conditions:** Stop and report when a unit needs a column or table in the ledger, when an idle tick needs more statements or processes than its budget, when a change makes one of the payment paths in "Found, not part of this program" likelier than today, or when two copies of one task's work can be alive in a case that "Accepted limits" does not name.
- **Execution profile:** Nine units in four PRs, in order, one writer. Main can be released after every merge (see "Implementation Units").

---

## Product Contract

### Summary

Today a tick runs its due tasks one after the other while it holds the tick lock. This plan lets that same process run them beside each other, puts a limit on how many run at once, and keeps the crash rules at least as strong as they are. The process is called the **coordinator** while it has live work. A new setting holds the total number of run slots; its default is 6.

### Problem Frame

On a real install, one tick dispatched a `command` task with a 6 hour time limit. The tick log has no line for the next 2 h 34 min. Then the task failed, and the next tick ran seven waiting runs. In that time a half-hourly job of another project missed five occurrences, and a `command` task with a 1 hour deadline started 62 minutes after it was queued, so after its deadline.

The cause is the form of the tick, not that task. `packages/cli/src/commands/tick.ts` takes the tick lock, and `Scheduler.tick` in `packages/core-ts/src/scheduler.ts` awaits each due run in a serial loop. launchd and systemd also start no second instance of a unit while the first one runs, so a narrower lock alone changes nothing on an installed daemon. The process that lives must do the other work itself.

### Requirements

**Start and limit**

- R1. A slow, hung or failing run never delays the start of another due run. While a coordinator lives, a due run starts within 60 seconds after the later of two moments: its planned time, and the moment when a slot that it may take is free. With no coordinator alive, it starts in the first pass of the next service start. That start comes one interval later (5 minutes by default) plus what the host adds: systemd may add up to 1 minute, and launchd starts the job when it can. "Exceptions to the start bound" names every case outside this bound.
- R2. Parallel runs have a total cap, and one project cannot take every slot. A run that waits for a slot says so wherever its state is shown.

**Safety**

- R3. Crash safety stays at least as strong as now: a run whose process died is found and settled, no row is claimed twice, every status change stays compare-and-set, and two copies of one task's work never run at once.
- R4. Run limits, provider usage limits, budgets, retries with a delay, `JOB_AUTO_PAUSE_FAILURES` and the Batch API paths keep working. Two runs never both pass a check that only one may pass.
- R5. One job never runs two occurrences at the same time. Occurrences missed while no slot was free give one run, not a backlog.

**Readers and runtimes**

- R6. Every reader of run state stays right: `queue list`, `queue show`, `queue wait`, the readiness model, the page server and its events, the Mac app, the extension, the MCP server, notices, wake, `tidegap logs` and the daily summary.
- R7. Jobs and the `command` and `claude-code` runs stay on Node. A ledger shared by Node and Python, or by an old and a new runtime, stays as safe as it is now.

**Cost and honesty**

- R8. An idle tick stays inside the budgets of `pnpm perf --check`. An empty queue starts no extra process, and the coordinator exits when nothing is left to do.
- R9. No silent partial path: each case this change does not cover is named in user-visible text or in the docs. "Accepted limits" lists them with the place.

**Exceptions to the start bound**

| Case | What happens |
| --- | --- |
| Another program locks the ledger for more than 5 seconds | That pass fails, is logged, and the next one begins 30 seconds later |
| A tick of an older runtime holds the tick lock | It holds it for its whole serial sweep, as today |
| `tidegap update` installs a new version | It starts only when no run is live, and nothing starts until it ends |
| The coordinator hangs | The watchdog ends it after 10 minutes (KTD11); the next service start goes on |
| The task's earlier run, or the earlier run of its job, has not stopped | It waits until that work is proven gone (KTD9), and its text says so |
| The row's usage window has passed while nothing ran | It is planned again first and starts at its new time (KTD5) |
| A package manager installs a new version beside a live run | Nothing new starts until the live runs end (KTD15) |
| The computer sleeps | The time counts from the wake |

### Key Decisions

- **Every due run leaves the serial loop, not only `command` and `claude-code` runs.** A provider call can take its full time limit more than once, and it would hold the others in the same way.
- **The user gets one setting: the total number of slots.** The shares of a project and of long runs follow from it. Three numbers to keep consistent would be three ways to block the queue.
- **Missed occurrences give one run.** The next occurrence is counted from now, as after a sleep. Running all of them repeats the same work against the same state and fills the slots when the machine is already behind. The seven runs on the real install were seven different tasks and jobs, not one job's backlog.
- **No new promise about payments.** Two paths that can pay twice exist today. This program does not make them likelier and does not close them (KTD10). Half a guarantee would be worse than a named open fault.

### Acceptance Examples

- AE1. Covers R1. Given a `command` run that sleeps for an hour, when a second task of another project becomes due, then the same coordinator starts it within 60 seconds and it completes while the first run still runs.
- AE2. Covers R2. Given 6 slots and 2 running runs of project A, when a third run of A and one of B are due, then B starts, and A's run shows `waits for a run slot: this project uses 2 of 2`.
- AE3. Covers R2. Given 4 running long runs of four projects, when a run with the default limits of a fifth project is due, then it starts; a fifth long run waits.
- AE4. Covers R3. Given a coordinator that got SIGKILL with two live `command` runs whose processes live on, when the next coordinator starts, then it ends both process groups, and only when a group is empty is its row settled as interrupted. Until then the row stays `running` and keeps its slot, and no retry of it starts.
- AE5. Covers R4. Given ten due `claude-code` tasks and a usage limit that the first one reports, when the next pass runs, then the waiting tasks are deferred to the reset and no process starts for them. Runs already in flight defer themselves without using an attempt.
- AE6. Covers R5. Given a half-hourly job whose run lasts 2 hours, when it ends, then one occurrence follows, at the next slot after now.
- AE7. Covers R3. Given `tidegap tick --daemon` with two live runs, when it gets Ctrl-C, then it starts nothing new, stops both runs, settles both rows and exits 0. A `claude` run is not stopped: it finishes first, as `10-jobs.md` says, and a second Ctrl-C ends it.
- AE8. Covers R8. Given no due row and no submitted batch, when the tick runs, then it makes one pass, starts no process and no watchdog, and exits.
- AE9. Covers R1. Given 50 due short tasks of one project, when the first two end, then the next two start at once, and never more than 2 are live.
- AE10. Covers R3, R5. Given a job whose run was cancelled and whose command ignores SIGTERM, when the next occurrence is due before the command has ended, then the occurrence waits with the text `waits for the earlier run of this job to stop`.

### Scope Boundaries

- No change to when a task is planned: windows, forecasts and deadlines stay.
- Runs that other programs start are outside the cap: `expedite` and `retry` in the MCP server, the OpenClaw sweep, a Python caller, and a tick of an older version. They are provider calls without a child process, and they already run beside the tick today. The docs say so.
- Batch runs use no slot. They wait at the provider, not on this machine.
- The cap counts runs. It does not count what a `command` starts itself.

**Considered and not built**

- **A detached process per run.** One death would end one run and not six. But each run would have to outlive the process that started it, and that rests on host behaviour that no test here can prove: what launchd ends when a job's process exits, whether a macOS privacy permission still counts for a process that outlives its job, the `KillMode` of systemd units that are already installed, and the Windows Task Scheduler. A privacy prompt under a service has hung this product before. The faults of the coordinator are in our own code, where a test reaches them. A real-install macOS test and a systemd test that prove survival would reopen this choice.
- **Two coordinators on one ledger.** A lock per pass would let a second tick process work beside the first. Then the two need a common limit map, a common total, a common owner for batch calls and a lock for the finish work, and an older runtime would meet a free lock while runs are live. One process that holds the lock needs none of that.
- A cap per runner, a priority per task, and a memory-based cap. The total and the two shares already stop the two known failures: one project or a few hours-long runs that take everything.
- Parallel batch calls. See KTD7.

### Deferred to Follow-Up Work

- The payment paths and the other faults in "Found, not part of this program".
- A Windows service unit. Today Windows prints a command for a scheduled task.

### Accepted limits

Each line is final for this program. It says why the limit stays and where the user reads it.

- Accepted limit: **a death of the coordinator can repeat the paid calls that were live in it**, 6 at most; today it is one. The provider's answer is in the dead process only. Read in: `11-faq.md`, `10-jobs.md`.
- Accepted limit: **a run whose end cannot be proved keeps its slot and its job** until the user releases it. A guess could start a second copy. Read in: `tidegap status`, `03-cli.md`.
- Accepted limit: **a process that leaves the group of its command** (`setsid`), or that a command leaves in the background after a normal exit, is not seen, as today. Read in: `10-jobs.md`.
- Accepted limit: **the Python tick takes no tick lock.** On a shared ledger it can take back a batch row 5 minutes past its deadline while Node reads it. A day past the deadline it can record the batch as lost although Node has just read a good result. This overlap exists today, and no marker that Python respects can stop it. Read in: `packages/core-py/README.md`.
- Accepted limit: **an older Node tick beside a new coordinator** skips as long as the lock file is fresh. When the coordinator has been blocked for more than 60 seconds, the older tick takes the lock and works by its own rules. Read in: `01-install.md`.
- Accepted limit: **a manual `tidegap tick --daemon` of an older version** goes on with its old code after an update when the update cannot prove which process it is. Read in: the output of `tidegap update`, which names it, and `01-install.md`.
- Accepted limit: **`tidegap update` waits for a moment with no live run.** With more runs that moment is rarer. Read in: its message, which names the live runs.
- Accepted limit: **after an update by a package manager, nothing new starts until the live runs have ended.** Old code must not start work on a ledger that new code may have changed. `tidegap update` avoids this, because it waits for a moment with no live run. Read in: `tidegap status` and `01-install.md`.
- Accepted limit: **a process that blocks in its first 5 seconds**, before its first claim, has no watchdog, as today. An idle tick must stay cheap. Read in: `tidegap status`, which names a tick process that gives no sign of life, and `11-faq.md`.
- Accepted limit: **live runs are not ended because passes fail.** When the ledger refuses every pass for 10 minutes, the healthy runs go on and no new run starts. Read in: `tidegap status` and the tick log.
- Accepted limit: **a usage limit is forgotten when the process exits.** The next process asks the provider again with as many runs as fit, and none of them uses an attempt. Read in: `09-config.md`.
- Accepted limit: **a manual `tidegap tick --once` that finds no other tick process becomes the coordinator** and returns only when no run is live. Read in: `03-cli.md`.
- Accepted limit: **a `running` row without an owner, left by an earlier version,** stays until the user ends it. Nothing proves what it did, and for a batch submit a retry could pay twice. Read in: `tidegap status`, with the command.
- Accepted limit: **a job's retry delay counts from the end of its run, not from the end of the tick** (KTD8), so a retry near the deadline can run where 0.37.2 made none. Read in: `CHANGELOG.md`.
- Accepted limit: **backoff and quiet hours are read when a run ends, not when the tick ends** (KTD8). Read in: `CHANGELOG.md`.
- Accepted limit: **a pause notice is settled by the first channel that takes it, and a resume cancels one that still waits** (KTD8). Read in: here only.
- Accepted limit: **when two runs end within the same file write, the carbon alert can name the earlier one** (KTD8); it is still sent once and its total is right. Read in: here only.
- Accepted limit: **a tick process that a user suspends** (Ctrl-Z, SIGSTOP) keeps the lock and the right to start work until it goes on or ends, because its process lives. Read in: `tidegap status`, which names a tick process that gives no sign of life.
- Accepted limit: **messages that do not end do not keep the process.** When only finish work is left and none of it ends for 5 minutes, the process leaves and its log names what was not sent. Read in: the tick log.
- Accepted limit: **after a download that failed, the retry, its status read included, shares the 5 minutes of the first download** (KTD7). Read in: `CHANGELOG.md`.

---

## Planning Contract

### Key Technical Decisions

- **KTD1. One coordinator, no second process per run.** The process that a service or a person starts stays alive while it has live work, and starts due runs beside each other up to the slot cap. A `command` or `claude-code` run is its child process, as today. A provider call is an async request in it. It exits when no run, no child that is still ending, no batch call, no unwritten outcome and no finish work is left and its last pass started nothing. Right before the exit it reads the due rows once more. The service then starts the next one at its interval. Rows that wait at a batch provider or for a later time do not keep it alive.

- **KTD2. A claim writes the status, the owner, the slot and the register entry in one immediate transaction.** It checks that the row is still `scheduled` and due, that it is no batch candidate, that a `quota_reset` row's stored reset has not passed (KTD5), that no other run of its job is live or `submitted`, that the run register (KTD9) has no entry for this task or this job, and that a slot is free (KTD4). Then it sets `running` and writes the one `dispatched` event of the attempt. It returns a typed result: claimed, moved on, not due, window passed, earlier run not stopped, job active, or slot full with the reason. Today the claim and the event are two writes, and a tick that dies between them leaves a `running` row with no owner that nothing frees. The newest `dispatched` event is found by its event id, never by its time, so a clock step cannot hide the owner. Right before the work starts (the provider call, or the go signal of KTD12), the run checks that the row is still `running` with its own dispatch id, so a cancel in between starts nothing. The write of the outcome also checks that id, so a late writer cannot settle the next attempt.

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
  - The used slots are the direct entries of the run register (KTD9), read inside the claim transaction.
  - Free slots go to the oldest planned start first, then the earliest deadline, then the id. A run whose project or class is full is passed over, so it does not block the runs behind it. A pure planner picks the candidates first, so a refused row costs no write. After a lost claim the next candidate is tried at once.
  - The total is `TIDEGAP_MAX_RUNS`, 1 to 16.

- **KTD5. Passes are serial and short; runs are outside them.** `Scheduler.tick` is split in two: a *pass* over the ledger, and "run one claimed row" beside it. The process makes one pass at a time. A pass does this, in this order:
  1. Settle runs and batch calls whose owner is dead (KTD9), then the job sweep. The sweep inserts an occurrence as `queued` with its body and waits for no forecast.
  2. Decide batch or direct for the due rows, then claim and start what fits.
  3. Plan: usage windows that have passed, then forecasts and replanning, for 20 seconds at most. A forecast that is still out is left, and the rest waits for the next pass.
  4. Start rows that became due.

  A pass begins when a run ends (ends within 1 second share one pass) and 30 seconds after the last pass ended.

  *A passed usage window.* A `quota_reset` row whose stored reset has passed was planned for a window that is over. Both claims, direct and batch, refuse it. Step 3 plans it again and step 4 starts it if it is due then. Only such rows wait; the others start in step 2. Today the repair runs before every start, and the new order must not lose that. The claims use the same test as the repair (`sweepQuotaDeadlines`: the last reset of the row's label is not before its stored deadline), and the pass gives them the reset times. No row is refused for ever: a row whose label has no configured reset, whose repair ends with an error, or whose repair ran out of time in three passes starts as it does today.

  *The bound of R1:*

| A row becomes due | Longest way to its start |
| --- | --- |
| Right after step 4 | 30 seconds to the next pass, 10 seconds for the process checks of step 1 (`ps`, in all), then step 2 |
| While step 3 plans | The rest of the 20 seconds of planning, then step 4 |
| In both cases, a run with a child process | 2 seconds at most to read the start identity before the go signal (KTD12) |

  The longest sum is 50 seconds. The other 10 are for the ledger writes of the steps. Nothing else is in the sum, because no pass waits for it: the end of a leftover child, the finish queue, channel sends, the digest, readiness alerts, clean-window messages and the budget check. Housekeeping and the last-tick mark keep the cadence they have now, not one per pass.

- **KTD6. Where the state of a tick goes.** The run never shares its row object with a pass; it gets a private copy.

| State of today's tick | Becomes |
| --- | --- |
| Tick id, `Scheduler`, held-runs list of `failHeldRuns` | One per process |
| Settings, environment, adapters | Read again in each pass; adapters are rebuilt only when their config changed. A live run keeps what it started with |
| Provider probe, waiting list | One per pass |
| Abort signal, cancel watch, dispatch event id | One per run |
| The one `emit` at the end | One finish step per ended run (KTD8) |
| `process.exitCode` | 1 when a run that this process started failed; after a signal see KTD13 |
| Usage-limit deferrals of the tick | A map in the process, by provider and model after routing. An entry ends after 5 minutes of a monotonic clock; then one pass's first row asks the provider again |

  One process per ledger (KTD14) makes the map and the total common to all runs. `Scheduler.tick` stays as a serial composition of the two parts, for OpenClaw and library callers.

- **KTD7. One batch lane beside the runs.** The process makes one batch call at a time, without a slot. Polls and submits take turns. A `submitted` row is polled at most once in 5 minutes, the one polled longest ago first, so submits cannot starve polls.
  - The claim of a batch row, for a submit or a poll, writes a register entry with the owner and the phase in the same transaction. It uses no slot, but its job stays active.
  - When the owner is dead, a row with a batch id goes back to `submitted`, and a row in the submit phase without one fails for good with `BATCH_SUBMIT_INTERRUPTED_ERROR`. It is never sent again by itself. Today a tick that dies there leaves a row that nothing settles.
  - A batch submit claim writes no normal `dispatched` owner. An older runtime's job sweep would take such a row through the retry path and could send a paid batch twice.
  - A status read gets a time limit of 60 seconds and a result download one of 5 minutes, or of 30 minutes when the row is past its deadline, so that a slow download of a paid result can end. When such a limit ends a call, the row goes back to `submitted`; it is never counted as a lost batch. A submit keeps the time limit it has today.
  - After a failed submit, a row with a routing decision goes back to `scheduled`, due now, with `preferBatch: false` in its stored body. It then takes a normal slot. Every runtime already obeys that field, older ones too. Today the same row goes to the direct path at once; the rule when this happens does not change (KTD10).

- **KTD8. One finish queue in the process.** Each ended run passes through it in the order of completion: its job's sweep, result files, notices and wake, then the carbon budget check, then the channel events of the run and its job. No pass and no start waits for it. Each step has a time limit of 60 seconds; a step over it is logged and left, and a later pass does the result file, the notice and the wake from the ledger. A run that its job's sweep could not record yet sends its message at the end of the tick, so one pause is one message. In the serial tick of PR 2 the caller holds the tick lock already; the queue takes no lock of its own.
  - The digest and clean-window marks become compare-and-set claims, so one message goes out.
  - The event `session_notice` is written in the same transaction as the job update that causes it. Today a death between the two loses the notice and the wake.
  - When a job's pause or end notice names a run, the plain failure message of that run is not sent.
  - The process loads every module that it needs before its first claim, so an install that changes the folder cannot break a finish.

- **KTD9. A run and its process: nothing is released while the work may still be alive.** This is the one rule for slots, jobs and retries. A row may leave `running` through a cancel, a time limit or the death of its owner. **Its slot and its job are released, and the same task may start again, only in one of two cases: the coordinator that owns the run has ended it and seen its exit, or the work is proven gone.**
  - *The run register.* One `meta` key holds one entry per live run: task, dispatch event id, job, project, long or not, owner, phase, and the child's pid and start identity. The claim writes the entry (KTD2). The outcome write removes it in its own transaction when the exit was seen. A cancel does not touch it. No entry ends by its age.
  - *Proven gone* means: the owner is dead or has stopped the run, and the entry has no child, or the child's process group has no member, or the recorded pid now has another start identity. The start time of the computer proves nothing: on macOS it moves with a corrected clock. An entry without a child is safe because a child cannot act before it is registered (KTD12).
  - *Not proven* means alive. This includes a leader that has ended while its group still has members, a group that may not be asked, and a start identity that could not be read.
  - *A leftover child.* A new coordinator checks pid and start identity. If both match, it ends the group beside its passes: SIGTERM, a check every 100 ms, SIGKILL after 5 seconds. The SIGKILL goes only to a group that still has a process it had right before that SIGTERM, by pid and start identity; the leader itself may have ended. Each group has its own read of the process table right before each signal; a failed read, or one that misses a parent on the way from the tick to pid 1, means no signal. When the reads are slow, one tick serves one group; each tick starts at a random one, so a group that is never proved does not keep the others waiting for ever. The group of the tick or of any of its ancestors gets none. Accepted limit: between the read for one group and its signal the group can end and its id can go to a new group; the system has no call that closes this. Accepted limit: one ledger belongs to one host and one pid namespace; a container that shares the ledger with its host can judge a live run as ended, or signal the wrong group. It settles the row only when the group is empty. If they do not match or cannot be read at the first look, it signals nothing.
  - *Every settle path obeys the rule:* `freeDeadTickRuns`, `failHeldRuns`, the job sweep's `interrupted`, `expedite`, `retry` and the sweep of a library caller. A caller that cannot check processes leaves the row as it is.
  - *In the serial tick of today the same gap exists:* after a SIGKILL a retry can start beside a command that still runs. One process with six runs would widen it, so PR 1 closes it for the serial tick too.

| Between leaving and release | The row shows | What the user can do |
| --- | --- | --- |
| Cancelled, its child is ending | `cancelled`, "stopping" | Nothing; normally it takes less than 15 seconds |
| Over its time limit, its child is ending | `running` until the exit | Nothing |
| Owner dead, child proved | `running`; `tidegap status` names the pid | Nothing; the next coordinator ends it |
| Owner dead, child not proved | `running` or `cancelled`; `tidegap status` names the pid, and why it waits | End the process, or look that it has ended and run `tidegap queue cancel <id> --release` |
| A next attempt or occurrence is due | `scheduled`, `waits for the earlier run … to stop` | As in the row above |

  `--release` is a new option. It cancels the row if it is still open, removes the entry, and is refused while a live owner still runs the work or the child is proven to be the run's own.

- **KTD10. Money: the odds of today, and no new promise.** Two paths can pay twice today: a paid call whose outcome the ledger refused, and a batch submit with an unclear answer. Closing them needs a proof of what the provider did, and a list of HTTP status codes is no such proof. They are not part of this program.
  - *Parallel runs do not make them likelier per paid call.* All runs of one process share one ledger connection with synchronous writes on one thread, so they cannot lock each other out. Only another program can make the ledger busy, as today. The number of paid calls does not change, because the same rows run. The batch lane sends one submit at a time, as the serial tick does, with the same retry and fallback rules.
  - *One thing does grow:* one death can hit up to 6 paid calls and not one. It is the first line of "Accepted limits".
  - *An unwritten outcome.* When the ledger refuses the write of a finished run, the run stays in the held map with its slot, and each pass tries the write again. Today the process reports `completed`, exits, and the answer is lost. This is never worse than today, and no text promises more.

- **KTD11. Hang and death of the coordinator.**
  - *Bounds.* Every wait in a pass has one: 5 seconds for SQLite, 10 seconds for `ps`, 20 seconds for planning.
  - *Hang.* A small watchdog thread starts with the first claim or batch call, and in any case when the first pass has not ended after 5 seconds. So a first pass that waits for something for ever is covered. Each pass that returns is a beat, also a failed one, so a locked ledger is no hang. From the second pass on, each turn of the loop between passes is a beat too, because a process that leaves makes no more passes while its run ends. A process that makes a second pass has the thread, also without a claim. After 10 minutes of its own ticks without a beat, which makes it safe over a sleep, the thread writes one log line and ends its own process with SIGKILL on its own pid. The service starts the next one.
  - *A loop that lives but starts nothing.* A pass is *successful* when it reached its end and every row that the planner picked was claimed or got a typed answer. After 10 minutes without a successful pass, the process writes a log line, and `tidegap status` shows the time of the last successful one. If nothing is live and no outcome is unwritten, it exits, and the service starts a fresh one. If runs are live, they go on.
  - *No sign of life.* `tidegap status` names a tick process whose lock file has not been touched for 2 minutes, with its pid.
  - *Death.* All live runs of the process lose their owner, 6 at most. The next coordinator settles each by KTD9, and the retry policy decides: one retry after 30 minutes by default, the job sweep for a job.
  - *Memory.* One heap now serves all runs, so the kept output of a `claude` child gets a cap of 32 MiB. A run over it fails with a clear error.

- **KTD12. A child is known before it acts.** A `command` or `claude-code` child is started, its pid and start identity are written to the register, and only then may it begin. If the coordinator dies before the go signal, the child reads the end of its input and exits without having done anything.
  - *Shell command:* the shell first waits for one byte on an extra pipe, then closes it and replaces itself with the user's command, so the pid, the group and the start time stay the same. An end of the pipe without the byte is an exit without a run.
  - *`claude`:* its prompt goes in through standard input after the start, as today; the prompt is the go signal.
  - *The registration* also checks that the row is still `running` with this dispatch id. If it is not, the child gets no go signal and ends, and the row stays as the other writer left it. If the write fails, the child ends in the same way and the row goes back to `scheduled` without using an attempt.
  - *Start identity:* on macOS the start time that `ps` gives; on Linux the start ticks in `/proc/<pid>/stat` with the boot id, which a clock step does not change. Reading it takes 2 seconds at most, because `claude` waits 3 seconds for its prompt. If it cannot be read, the run starts anyway, and after a death only an empty group proves its end.
  - *End of the command, start of its summary:* this step is written to the register before the summary begins. If the coordinator dies in the summary, the row ends with the class `after_command`, which has no retry. Today the finished command would run again.

- **KTD13. Signals.** The daemon's handler is used in every mode, `--once` included. The first signal stops new starts, stops the children of commands, aborts provider calls and settles every held run. A `claude` run finishes or reaches its time limit, as before; a batch submit in flight is not aborted, because only its answer names the batch. The second signal ends both. A second one, 1 second later or more, settles at once what it can and exits with 128 plus the signal number. One row that cannot be settled does not stop the settling of the others. A child whose exit was not seen keeps its register entry, and the next coordinator proves its end. After a first signal `--once` exits with 128 plus the number and `--daemon` with 0, as today.

- **KTD14. One tick process per ledger.** The process holds today's tick lock from its first pass until nothing is live (the list in KTD1), and touches the file every 10 seconds, as today. So a free lock still means: no live run, no batch call, no unwritten outcome, no finish work. An older Node tick, `tidegap update`, `tidegap install` and `queue wait` read the lock that way already. `--daemon` releases the lock and the ledger key below while nothing is live.
  - *Who holds it.* New code judges the holder by pid and start time, not only by the age of the file, in `tickRunning` and the updater too. An error while the lock is opened means no pass.
  - *The ledger decides.* A file lock can be taken over by two processes when three meet over an old file. So one `meta` key names the process that may start work: id, pid, start time and kind (`tick`, `update`, `install`). It is set by compare-and-set inside an immediate transaction and refused while its holder lives. A tick takes it with its first claim, and every later claim, batch call and end of a leftover child checks it. A tick that is refused starts nothing and exits. An idle pass does not touch the key, so it costs no statement. If nobody can say whether the holder lives, 10 minutes without a beat end its right.
  - *The pass reads the register* in the same statement as the `meta` keys that it reads already, so the idle budget holds.

- **KTD15. Start, update and install.**
  - The service runs the loop until nothing is left. `tidegap tick --daemon` is the same loop without an end. A second `--daemon` skips its rounds while the first one holds the lock, and takes over later.
  - `tidegap tick --once` by hand beside a live coordinator prints that a tick process is running and that it starts due runs itself when a slot is free, and returns.
  - *A version check in each pass.* At its head a pass compares the loaded version with the one installed on disk. When they differ, it starts nothing, lets the live runs end, and exits; the next service start runs the new code. This covers an update by a package manager. A `--daemon` that a user started exits 1 and says that it must be started again.
  - `tidegap update` is refused while the lock is held or a run is live, as today, and its message names the runs. It now treats a ledger that it cannot read as busy. It holds the lock and the ledger key from the check until the services are restarted. A `--daemon` process that it cannot prove is named in its output with the way to stop it.
  - `tidegap install` takes the lock and the ledger key before it asks the service manager, and holds them until the reload is done. If it cannot get them, it postpones the reload, as it does today while a run lives. Today it reads "no run" first and reloads later, and a run can start in between.

### High-Level Technical Design

The design is a direction for the implementer, not code.

```mermaid
sequenceDiagram
  participant S as Service timer
  participant C as Coordinator
  participant L as Ledger
  participant A as Run A (long)
  participant B as Run B (short)
  S->>C: start, take the tick lock
  C->>L: pass 1: settle, job sweep
  C->>L: claim A: status, owner, slot, register entry
  C->>A: start the child, it waits
  C->>L: register pid and start identity
  C->>A: go
  C->>L: planning (20 s at most)
  Note over S: starts no second instance
  C->>L: pass 2, 30 s later: B is due, claim B
  C->>B: start, register, go
  B-->>C: exit seen
  C->>L: outcome by compare-and-set, entry removed
  C->>L: pass 3 at once: next starts
  C->>C: finish queue: result file, notices, budget check, channel events
  A-->>C: exit seen
  C->>L: outcome, last pass starts nothing
  C->>S: release the lock, exit
```

```mermaid
flowchart TB
  Start[Process starts] --> Lock{Tick lock free, or its holder proven dead?}
  Lock -->|no| Busy[Report: a tick process is running]
  Lock -->|yes| Ver{Loaded version is the installed one?}
  Ver -->|no| Left
  Ver -->|yes| Pass[Pass: settle, claim, plan, claim]
  Pass --> Left{Run, ending child, batch call, unwritten outcome or finish work left?}
  Left -->|yes| Wait[Wait: a run ends, or 30 s]
  Wait --> Ver
  Left -->|no| Due{Anything due now?}
  Due -->|yes, same version| Pass
  Due -->|no| Exit[Release the lock, exit]
```

```mermaid
stateDiagram-v2
  [*] --> scheduled
  scheduled --> scheduled: no free slot, or an earlier run has not stopped
  scheduled --> running: claim with owner, slot and entry
  running --> completed: outcome
  running --> failed: outcome, or work proven gone and no retry left
  running --> scheduled: retry, usage limit, or work proven gone with a retry left
  running --> cancelled: queue cancel (slot and job kept until the exit)
  scheduled --> submitted: batch lane
  submitted --> completed: batch lane
  submitted --> failed: batch lane
```

"Waits for a slot" and "waits for the earlier run" are no statuses. Each reader derives them from a due `scheduled` row and the register, so nothing is written per pass.

**Forms compared**

| Question | Detached process per run | Coordinator (chosen) | One tick process per lane |
| --- | --- | --- | --- |
| R1 on an installed daemon | Holds if the host lets runs outlive the tick | Holds: the live process starts the next run itself | Fails inside a lane |
| One death ends | One run | Up to 6 runs, each settled by its retry policy | One lane |
| What must be proved | Host behaviour on three systems | Our own loop, with fake time and recorded pids | Both |
| Limit checks | All in the ledger | In memory of the one process | In the ledger |
| Idle cost | None | None: it exits | One process per lane |

**Death at each step**

| Who dies, when | What is left | What settles it |
| --- | --- | --- |
| Coordinator, before a claim | Row `scheduled` | The next pass of any process |
| Coordinator, after a claim, before the go signal | Row `running`, entry without a child or with one that ends by itself | The next coordinator: interrupted through the retry policy; nothing was done |
| Coordinator, in a run with a child | Row `running`, entry with the child | The next coordinator ends the group if proved; interrupted only when the group is empty |
| Coordinator, in a provider call | Row `running`, entry without a child | The next coordinator: interrupted; a paid call can be repeated, as today |
| Coordinator, in the summary after a command | Row `running`, entry in the summary step | The next coordinator: `after_command`, no retry |
| Coordinator, after the answer and before the write | Row `running`, outcome lost | As for the provider call |
| Coordinator, after the outcome | Outcome stored, finish work open | The next pass writes result files, notices and wake; a channel message not yet sent is lost, as today |
| Coordinator, in a batch submit | Row `running`, entry in the submit phase, no batch id | The next pass: final failure, never sent again by itself |
| Coordinator, in a batch poll | Row `running` with a batch id | The next pass: back to `submitted` |
| A child only | The run ends with its exit code or signal | The coordinator, at once |

- **Reused pid:** the start identity shows that the process is another one. Where there is none, the entry stays (KTD9).
- **Sleep:** it changes neither pid nor start identity. The age of a run is counted on awake time, as today.

**What stays serial, and why that is safe**

- The pass: each step has a bound, and the starts come before network and messages.
- The batch lane: a slow call delays other batch work, and no due run.
- The runs of one job: the claim refuses a second one, the extra run of `tidegap jobs run` included.
- The finish queue: it delays messages, never a start.

**R4, check by check**

| Check | With parallel runs |
| --- | --- |
| Time limits | One timer per run |
| Retries with a delay | Written with the outcome in one compare-and-set, guarded by the dispatch id; they start only when the earlier work is gone |
| Usage limits | KTD6; passed windows KTD5. No check reads the 5-hour or weekly meter before a start today, and this plan adds none |
| Carbon budget | It alerts and never blocks. It is checked in the order of completion, so the alert names the run that crossed the line |
| `JOB_AUTO_PAUSE_FAILURES` | One live run per job, and the job row changes by revision, so the count stays in order |
| Claude Code budget per run | Per run already |

### System-Wide Impact

- **Mixed Node versions on one ledger:** the coordinator holds the lock that an older tick respects, so the older one skips while it lives. An older tick that holds the lock works as today, and a new process skips. The register is unknown to the older code; the limits are in "Accepted limits".
- **Does `tidegap update` prevent the overlap?** For the service, yes: the update and a live tick exclude each other through the lock. For a `--daemon` process that it cannot prove, for Python and for library callers, no.
- **Python:** the Python tick is a library call. It runs due provider calls one after the other, takes no tick lock and claims by an immediate transaction. It never takes a job row or a row with a child process, so it cannot start a second copy of such work. It changes a `running` row of another process in one case, a batch row 5 minutes past its deadline. Its code does not change. Its README says this, and that its calls are outside the slot cap.
- **Going back to an older version:** it ignores the two `meta` keys. Nothing has to be converted.
- **Mac app, extension and MCP server:** they show rows by status and hold no "one run at a time" rule. The server puts the wait text in the line that they already show; U8 checks each client.

### Risks

- **Memory.** One process and up to 6 children. U9 measures the coordinator's own resident memory with six live runs before the default goes on. Above 60 MB over an idle tick, the default stays at 1 and the plan is reopened. The memory of six real `claude` children is not provable here; the lever for the user is `TIDEGAP_MAX_RUNS`.
- **One death ends up to 6 runs.** Accepted with the form. The watchdog, the bounded waits and the settle rules make it rare and recoverable.
- **The Node event loop.** A synchronous call in one run stops all of them for its length. U7 tests the bounds.
- **A register entry that never ends** would hold a slot. Every entry is visible in `tidegap status` with its reason, and `--release` ends it. U3 tests each way an entry can stay.
- **The start gate changes how each command starts.** U2 proves that the exit code, the output, the environment, the process group and the standard input of a command stay the same.
- **More writes on one ledger.** Progress events of 6 runs every 15 seconds are short writes on one connection. U1 tests concurrent claims from two processes.

### Documentation Plan

- `apps/web/content/docs/09-config.md`: replace "`none` holds other tasks" with the slot rules; add `TIDEGAP_MAX_RUNS`; what the cap does not count; a limit is forgotten when the process exits; a row that was deferred stays deferred when a limit lifts early.
- `apps/web/content/docs/10-jobs.md`: stop and SIGKILL texts (one process, all of its runs; a leftover command is ended before a retry), catch-up, cancel "normally within 15 seconds", what happens to background processes.
- `apps/web/content/docs/03-cli.md`, `01-install.md`, `11-faq.md`: the ways to start a tick and what `--once` does beside a live one; `queue cancel --release`; `limits` shows the slots; a tick process that stays alive is normal; older daemons; the lines of "Accepted limits" that name these pages.
- `docs/spec/ui-client-api.md`: the readiness code, the slots object, the waiting texts.
- `CONCEPTS.md`: Tick stays "one pass of the scheduler"; new terms **Coordinator** (the tick process while it has live work) and **Run slot**. "Worker" stays on the avoid list.
- `packages/core-py/README.md`: the sentences from "System-Wide Impact" and the Python line of "Accepted limits".
- `docs/solutions/`: correct the statements that a tick awaits one dispatch at a time in `logic-errors/compare-and-set-task-transitions.md`, `logic-errors/floating-jobs-occurrence-sweep.md`, `logic-errors/readiness-model-will-queued-tasks-run.md`, `logic-errors/sleep-gap-is-not-a-dead-daemon.md`, `logic-errors/an-unrefd-timeout-times-nothing-out.md`, `tooling-decisions/running-claude-p-from-a-daemon.md` and `best-practices/vetting-a-process-by-pid-before-signalling.md`.
- A PR that adds a user-visible text, option or limit also changes the page that describes it. U9 does the rest.
- `CHANGELOG.md`, under `[Unreleased]`. No line says anything new about payments:
  - PR 1, Fixed: "A command or `claude` process that a dead tick left behind is ended before its task runs again. A command that had finished is not run again when the tick died during its summary. `tidegap queue cancel <id> --release` frees a run whose end cannot be proved."
  - PR 2, Fixed: "A paused job no longer loses its notice, and a pause gives one message."
  - PR 3, Changed: "The tick process stays alive while a run is live. Job schedules and batch polls go on beside it. A hung tick process ends itself after 10 minutes."
  - PR 4, Fixed: "A slow or hung run no longer holds the other due runs. Up to 6 run at once, at most 2 of one project. `tidegap limits` shows and sets the total (`TIDEGAP_MAX_RUNS`); 1 gives one run at a time."

### Sources

- Serial loop, claims and dead-tick rule: `packages/core-ts/src/scheduler.ts` (`tick`, `claimForTick`, `deadTickRun`, `freeDeadTickRuns`, `failHeldRuns`, `isBatchCandidate`, `submitBatch`), `packages/core-ts/src/storage/sqlite.ts` (`claimScheduled`, `transitionIf`, `annotateEvent`, `setMetaIf`), `packages/core-ts/src/jobs.ts` (`runTimeAllowance`, `interrupted`), `packages/core-ts/src/quota.ts` (`prepareTick`, `sweepQuotaDeadlines`, `replanSweep`).
- Child processes: `packages/cli/src/jobs/run-shell.ts`, `packages/cli/src/providers/claude-code.ts`, `packages/cli/src/providers/command.ts`, `packages/cli/src/process-group.ts`.
- Tick lock and stop rules: `packages/cli/src/commands/tick.ts`, `packages/cli/src/atomic-file.ts`. Update and install: `packages/cli/src/update/run.ts`, `packages/cli/src/update/services.ts`, `packages/cli/src/commands/install.ts`, `packages/cli/src/platform/macos.ts`.
- Messages: `packages/cli/src/channels/emit.ts`, `packages/cli/src/handoff/results.ts`, `packages/cli/src/handoff/notices.ts`.
- [systemd.timer](https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html): `AccuracySec` has a default of 1 minute, and an active unit is not started again.

---

## Implementation Units

| Unit | Name | PR | Depends on |
| --- | --- | --- | --- |
| U1 | Slot rules, the claim and the run register | 1 | - |
| U2 | A child is known before it acts | 1 | U1 |
| U3 | Nothing is released while the work may live | 1 | U2 |
| U4 | Split of the tick into pass and run, batch lane | 2 | U3 |
| U5 | Setup per pass and the finish queue | 2 | U4 |
| U6 | The coordinator loop and its one owner | 3 | U5 |
| U7 | Hang, status, update and install | 3 | U6 |
| U8 | Readers and the visible wait | 4 | U7 |
| U9 | The setting, the default, proof and docs | 4 | U8 |

One agent does one unit. The ledger schema does not change in any PR. Main can be released after each merge:

| A release cut right after | What a user gets |
| --- | --- |
| PR 1 | The serial tick as now. A command that a dead tick left behind is ended before its task runs again, and `queue cancel --release` exists. Payments behave as today. |
| PR 2 | The same behaviour. Notices of a paused job are no longer lost, a pause gives one message, and a batch submit that a dead tick left is settled. |
| PR 3 | Still one direct run at a time: the total is fixed at 1 in the code, with no setting. Job schedules, settling and batch work go on beside a long run. Docs and `long_run` stay true. |
| PR 4 | Up to 6 runs at once, with the setting, the texts and the docs. |

### PR 1. A run, its slot and its process

Waits on: nothing.

### U1. Slot rules, the claim and the run register

- **Goal:** No `running` row of a direct run exists without its owner and its register entry, and no cap is passed twice.
- **Requirements:** R2, R3, R5, R7.
- **Dependencies:** none.
- **Files:** `packages/core-ts/src/run-slots.ts` (new), `packages/core-ts/src/run-register.ts` (new), `packages/core-ts/src/index.ts`, `packages/core-ts/src/storage/sqlite.ts`, `packages/core-ts/src/scheduler.ts`, `packages/core-ts/src/jobs.ts` (the allowance without its grace, for "long"), `packages/core-ts/src/task-events.ts`, `packages/core-ts/test/run-slots.test.ts` (new), `packages/core-ts/test/claim-run.test.ts` (new), `packages/core-py/tests/test_tick.py`.
- **Approach:** KTD2, KTD3, KTD4 and the register of KTD9. `run-slots.ts` is pure: it takes the total, the live entries and the due rows in order, and gives the rows to start and for each other row the reason (`total`, `project`, `long`, `earlier_run`) with its text. Texts: `waits for a run slot: 6 of 6 in use`, `waits for a run slot: this project uses 2 of 2`, `waits for a run slot: 4 of 4 long runs in use`, `waits for the earlier run of this task to stop`, `waits for the earlier run of this job to stop`. The setting's key, range and parser live there; it is not added to `RUN_LIMITS`, because the Python twin shares that registry's vectors. An unreadable value gives the default with one warning. Nothing reads the setting until U9.
  The serial tick uses the new claim at once, without slot limits. `dispatchProviderCall` no longer writes its own event where the claim did. Direct runs only: the batch submit claim keeps its form of today until U4. Callers without an owner (OpenClaw, libraries) keep their claim; it obeys the job's entry in the register. In this unit every settle path removes the entry with the row; U3 makes the removal wait for the proof.
- **Execution note:** Write the gap test first: a process that dies right after the claim must leave a row that the next tick can judge.
- **Patterns:** `packages/core-ts/src/run-limits.ts` for the definition and the parse errors; `transitionIf` for the event in the same transaction.
- **Test scenarios:**
  - Slots: the table in KTD4 for totals 1, 2, 3, 6, 12 and 16. AE2 and AE3. A full project is passed over. Rows without a project share one pool and its text. Exactly 60 minutes is not long; 61 minutes and `none` are. Same planned start: the earlier deadline, then the id. Values 0, 17, `abc` and an empty line.
  - Claim: two stores on one file claim the last slot; one wins, the other gets the reason. Two claims for one row; one wins. A second run of a job is refused, the extra run included, also while the first is cancelled and its entry exists. A row rescheduled between the read and the claim is "not due". A `quota_reset` row whose reset has passed is "window passed". An event insert that throws rolls back the status and the entry.
  - Owner: an outcome with an old dispatch id changes nothing. Two `dispatched` events with reversed times: the higher id is the owner. A cancel between the claim and the provider call: no call.
  - Limits of the unit: a batch submit claim writes no owner. Python: a tick leaves a `running` direct row as it is.
- **Verification:** `pnpm --filter @tidegap/core test` and the one Python test file pass; the existing tick tests count one `dispatched` event per attempt; `pnpm perf --check` passes with no raised budget.

### U2. A child is known before it acts

- **Goal:** No `command` or `claude` child does anything before its identity is in the ledger.
- **Requirements:** R3.
- **Dependencies:** U1.
- **Files:** `packages/cli/src/jobs/run-shell.ts`, `packages/cli/src/providers/claude-code.ts`, `packages/cli/src/providers/command.ts`, `packages/cli/src/process-group.ts`, `packages/cli/src/run/child-identity.ts` (new), `packages/core-ts/src/run-register.ts`, `packages/core-ts/src/scheduler.ts`, `packages/cli/test/child-identity.test.ts` (new), `packages/cli/test/jobs-runner.test.ts`, `packages/cli/test/claude-code.test.ts`, `packages/cli/test/process-group.test.ts`, `packages/core-ts/test/run-limits.test.ts`.
- **Approach:** KTD12. The adapters get one callback, "register this child", and wait for its answer. The step "command ended, summary starts" is a second write through the same callback, and the recovery passes it to `classifyFailure`.
- **Execution note:** Process tests signal only a pid that the test recorded at the start; see `docs/solutions/developer-experience/deterministic-process-kill-tests.md`.
- **Test scenarios:** A parent that exits between start and registration: the command's marker file does not exist, and the child is gone. A registration that is refused (the row was cancelled): no effect of the command, no prompt sent, and no attempt used. A registration that throws: the same. A command with quotes, newlines, its own `exec`, its own use of file descriptor 3, an exit code of 0, 3 and a signal: output, code, environment and standard input are as before this unit. The recorded pid is the leader of the group after the shell has replaced itself. The start time cannot be read: the run starts, the entry says "not proved". Linux identity: two readings with a changed clock are equal; another boot id is another process. A coordinator that dies in the summary: class `after_command`, no retry, for a one-off task and for a job.
- **Verification:** `pnpm --filter @tidegap/cli test` and the listed core test pass.

### U3. Nothing is released while the work may live

- **Goal:** A task or job never starts beside its own earlier work.
- **Requirements:** R3, R5, R9.
- **Dependencies:** U2.
- **Files:** `packages/core-ts/src/scheduler.ts`, `packages/core-ts/src/jobs.ts`, `packages/core-ts/src/task-events.ts`, `packages/core-ts/src/storage/sqlite.ts`, `packages/cli/src/run/leftovers.ts` (new), `packages/cli/src/commands/tick.ts`, `packages/cli/src/commands/queue.ts`, `packages/cli/src/commands/status.ts`, `packages/cli/src/program.ts`, `packages/core-ts/test/scheduler.test.ts`, `packages/core-ts/test/jobs-sweep.test.ts`, `packages/core-ts/test/stranded-batch-polls.test.ts`, `packages/cli/test/leftovers.test.ts` (new), `packages/cli/test/jobs-tick.test.ts`, `packages/cli/test/queue.test.ts`, `packages/cli/test/status.test.ts`, `apps/web/content/docs/03-cli.md`, `apps/web/content/docs/10-jobs.md`.
- **Approach:** KTD9. The rule is one function in the core with a process probe as its seam; every settle path calls it. In the serial tick `leftovers.ts` works at the head of the tick, 10 seconds at most; U6 moves it beside the passes. `failHeldRuns` handles each row by itself, so one failed write does not skip the rest.
- **Execution note:** The code under test signals a group only after the check of pid and start identity. Tests signal only recorded pids.
- **Patterns:** `docs/solutions/best-practices/vetting-a-process-by-pid-before-signalling.md`.
- **Test scenarios:**
  - AE4 with one live child, on a serial tick. A child that ignores SIGTERM: SIGKILL after 5 seconds of fake time, settled only when the group is empty. A leader that is gone at the first look while its group has members: no signal, the row stays, `status` names it. A pid with another start identity: no signal, settled at once. A probe that is denied: counts as alive. A group whose processes all started after the SIGTERM: no SIGKILL, the row stays.
  - Cancel: the owner lives, its event loop is blocked for 20 minutes of fake time, and a second store tries to claim the next run of the job: refused. The owner dies: still refused until the child is gone. AE10.
  - Time limit with a child that does not end: the outcome is stored, the retry waits with its text.
  - Callers: `retry`, `expedite` and a library sweep without a process probe leave a row with a live entry.
  - `--release`: refused beside an owner that runs the work; removes the entry otherwise; the next run starts. One thrown write in `failHeldRuns`: the other rows are settled, and the entry of the failed one stays.
- **Verification:** `pnpm --filter @tidegap/core test` and `pnpm --filter @tidegap/cli test` pass. In each scenario a counter in the fake command shows at most one live copy.

### PR 2. The split

Waits on: the merge of PR 1 (code dependency). It is separate because it moves code with almost no change in behaviour, and a reviewer must be able to check that alone.

### U4. Split of the tick into pass and run, batch lane

- **Goal:** A pass and a claimed run are separate calls that may overlap.
- **Requirements:** R1, R3, R4.
- **Dependencies:** U3.
- **Files:** `packages/core-ts/src/scheduler.ts`, `packages/core-ts/src/batch-lane.ts` (new), `packages/core-ts/src/quota.ts`, `packages/core-ts/src/jobs.ts`, `packages/core-ts/src/task-events.ts`, `packages/core-ts/test/scheduler-pass.test.ts` (new), `packages/core-ts/test/batch-lane.test.ts` (new), `packages/core-ts/test/tick.test.ts`, `packages/core-ts/test/quota.test.ts`, `packages/core-ts/test/routing.test.ts`, `packages/core-ts/test/jobs-sweep.test.ts`, `packages/core-ts/test/stranded-batch-polls.test.ts`.
- **Approach:** KTD3, KTD5, KTD6, KTD7, KTD10. `Scheduler.tick` composes the parts in today's serial order, so its callers see no change. Rows whose runner this host does not serve stay held, as now (`holdUnserved`); a row with a missing provider fails at the claim with a clear error and takes no slot. The retry and fallback rules of a batch submit are moved, not changed.
- **Execution note:** The existing tick tests must pass unchanged before the first new test is written.
- **Test scenarios:**
  - Overlap: a pass while a run never ends: a second row starts. A run of the own id that is not in the held map is settled; one that is in it is left, by the job sweep too. A pass changes a cached row: the live run's copy does not change.
  - Planning: forecasts that hang, in the job sweep too: starts come first, and the pass ends after 20 seconds of fake time. An occurrence is inserted without a forecast and planned in step 3.
  - Usage: AE5, and after 5 minutes one row asks again. A weekly reset passes while nothing runs: the affected row is not started in step 2, direct or batch, and gets its new time; an unrelated due row starts in step 2. A row whose label is no longer configured starts as today. A repair that hangs: the row starts after the third pass.
  - Outcome: the ledger refuses two writes: the run keeps its slot and entry, and the third pass stores the outcome.
  - Batch lane: the owner dies in a poll, in a submit and right after the claim, a job's row and a one-off row: the results of KTD7. 20 rows to submit and one to poll: the poll gets its turn. A download that runs into our time limit a day past the deadline: back to `submitted`, not lost. A routed row whose submit failed: `scheduled` with `preferBatch: false`, and the batch filter of today refuses it. The counting fake provider sees the same number of submits and direct calls per error class as before this unit.
- **Verification:** `pnpm --filter @tidegap/core test` passes, with no change to an expected value in the existing tick and batch tests, except where a routed row now takes a second step.

### U5. Setup per pass and the finish queue

- **Goal:** Each ended run is reported by itself, once, in order.
- **Requirements:** R3, R6.
- **Dependencies:** U4.
- **Files:** `packages/cli/src/commands/tick.ts`, `packages/cli/src/run/setup.ts` (new), `packages/cli/src/run/finish.ts` (new), `packages/cli/src/channels/emit.ts`, `packages/core-ts/src/jobs.ts`, `packages/core-ts/src/storage/sqlite.ts`, `packages/cli/test/run-finish.test.ts` (new), `packages/cli/test/channels-emit.test.ts`, `packages/cli/test/tick-digest.test.ts`, `packages/cli/test/handoff-notices.test.ts`, `packages/core-ts/test/jobs-sweep.test.ts`.
- **Approach:** KTD6, KTD8. The code of `tickBody` is moved, not copied. The serial tick calls the finish step after each run. It holds the tick lock already; the finish step takes none.
- **Test scenarios:** Two runs end together: two result files with `written: true`, two channel events, in order. A job paused by its third failure: one message. A process that dies right after the job update: the notice is in the ledger. Two claims of one digest time: one digest. The run that crosses the carbon budget is the one that the alert names. A channel that hangs: the step ends after 60 seconds of fake time, and the next run starts and its outcome is written before that.
- **Verification:** `pnpm --filter @tidegap/cli test` passes; the output of `tick --once --json` is unchanged in the existing tests.

### PR 3. The coordinator, one run at a time

Waits on: the merge of PR 2 (code dependency). It is separate because it changes how long the process lives, and that needs a release of its own if the next PR waits.

### U6. The coordinator loop and its one owner

- **Goal:** One process makes passes beside its live runs and leaves when nothing is left.
- **Requirements:** R1, R3, R8.
- **Dependencies:** U5.
- **Files:** `packages/cli/src/run/coordinator.ts` (new), `packages/cli/src/run/leftovers.ts`, `packages/cli/src/commands/tick.ts`, `packages/cli/src/atomic-file.ts`, `packages/core-ts/src/run-register.ts`, `packages/core-ts/src/storage/sqlite.ts`, `packages/cli/test/coordinator.test.ts` (new), `packages/cli/test/tick.test.ts`, `packages/cli/test/tick-lock.test.ts`, `packages/cli/test/atomic-file.test.ts`, `packages/core-ts/test/claim-run.test.ts`.
- **Approach:** KTD1, KTD5, KTD13, KTD14 and the first three points of KTD15. The total is a constant of 1 in this PR; tests pass another total through the constructor. Clock, timer and run start are seams. Log lines are written as things happen, each with a time and the task id.
- **Execution note:** Loop tests use fake time. Signal tests signal only a pid that the test recorded at the start.
- **Test scenarios:**
  - With total 6: AE1, AE2, AE9, and the bound of R1 for each row of the table in KTD5. With total 1: a second due run waits, while a job occurrence is planned and a batch is polled.
  - Exit: AE8. A row that becomes due while the last pass ends is started before the exit. A failed outcome write keeps the process alive, and a later pass stores it.
  - Signals: AE7; `--once` with a first and a second signal and their exit codes; a second signal while a child still lives: its entry stays.
  - Lock: it is held while a run, an ending child, a batch call, an unwritten outcome or finish work is left, one case each; `--daemon` frees it between idle rounds. A lock file that is 60 seconds old and whose holder lives is not taken. Three processes meet over one old lock file so that two believe that they hold it: one claims, the other starts nothing and exits. A holder of the ledger key that is dead, alive, and unknown with an old beat.
  - `--once` beside a live coordinator prints its text and starts nothing. A new version on disk: no claim, live runs end, exit.
- **Verification:** `pnpm --filter @tidegap/cli test` passes; `pnpm perf --check` passes with no raised budget.

### U7. Hang, status, update and install

- **Goal:** A coordinator that hangs or dies blocks nothing for good, and no other command replaces code or reloads the service beside a live run.
- **Requirements:** R1, R3, R9.
- **Dependencies:** U6.
- **Files:** `packages/cli/src/run/watchdog.ts` (new), `packages/cli/src/run/coordinator.ts`, `packages/cli/src/providers/claude-code.ts`, `packages/cli/src/commands/status.ts`, `packages/cli/src/commands/install.ts`, `packages/cli/src/commands/queue-watch.ts`, `packages/cli/src/platform/macos.ts`, `packages/cli/src/update/run.ts`, `packages/cli/src/update/host.ts`, `packages/cli/src/update/worker.ts`, `packages/cli/src/update/services.ts`, `packages/cli/src/update/words.ts`, `packages/cli/scripts/bundle.mjs`, `packages/cli/test/watchdog.test.ts` (new), `packages/cli/test/coordinator.test.ts`, `packages/cli/test/claude-code.test.ts`, `packages/cli/test/status.test.ts`, `packages/cli/test/update-run.test.ts`, `packages/cli/test/install.test.ts`, `packages/cli/test/platform-macos.test.ts`, `packages/cli/test/queue-watch.test.ts`, `apps/web/content/docs/01-install.md`.
- **Approach:** KTD11 and the last two points of KTD15. The watchdog thread holds no store and imports nothing from the scheduler. The bundle carries it as an entry of its own, so the CLI start does not grow.
- **Execution note:** Process tests signal only recorded pids.
- **Test scenarios:**
  - Hang: a test process that blocks its event loop after a claim, with a short limit: one log line, and the process ends. A first pass that never returns and has claimed nothing: the same. A ledger locked longer than the limit: no end, because failed passes are beats. A sleep gap in the thread's clock: no end. A pass that ends within 5 seconds and claims nothing: no thread.
  - A loop that starts nothing: passes fail for 10 minutes of fake time: the log line and the status text; with nothing live the process exits, with a live run it stays and the run ends normally. A planner that picks a row that nobody claims or answers: the pass does not count as successful.
  - Update: with a live run, with an ending child, with an unreadable ledger: refused. A tick that starts while the update holds the key: it claims nothing. A `--daemon` process that cannot be proved: its line in the output.
  - Install: a tick tries to claim between the service manager's answer and the reload: refused. Lock or key taken, or the ledger cannot be read: the reload is postponed.
  - A `claude` child over the output cap: a clear failure, and the other run goes on. Each row of "Death at each step".
- **Verification:** The listed tests pass; `tidegap status` shows the last successful pass and the live runs.

### PR 4. Visible and on

Waits on: the merge of PR 3 (code dependency). It is separate because the texts, the clients and the default change together, and nothing before it may show a wait for a slot that cannot happen.

### U8. Readers and the visible wait

- **Goal:** Every surface says what runs, what waits for a slot and why.
- **Requirements:** R2, R6, R9.
- **Dependencies:** U7.
- **Files:** `packages/core-ts/src/readiness.ts`, `packages/cli/src/readiness.ts`, `packages/cli/src/commands/queue.ts`, `packages/cli/src/commands/status.ts`, `packages/cli/src/ui/api.ts`, `packages/cli/src/ui/events.ts`, `packages/cli/src/ui/views/status.ts`, `packages/cli/src/ui/views/needs-you.ts`, `packages/mcp-server/src/server.ts`, `docs/spec/ui-client-api.md`, `packages/core-ts/test/readiness.test.ts`, `packages/cli/test/readiness.test.ts`, `packages/cli/test/ui-view-status.test.ts`, `packages/cli/test/ui-view-needs-you.test.ts`, `packages/cli/test/ui-change-feed.test.ts`. Checked, and changed only if a check fails: `apps/macos/TidegapKit`, `apps/extension`.
- **Approach:** The reason comes only from `run-slots.ts`. `long_run` stays only for a row that an older runtime's tick holds. A new problem, `slots_full`, appears when a row is past its deadline and no slot is free for it now; it names the oldest live runs and the cancel command. It states no waiting time, because the ledger does not store since when a slot was missing. Any other wait is a note. The owner is the newest `dispatched` event by id here too. The page sends the waiting rows again when a run starts or ends, since their own rows do not change. The server puts the text in the line that the Mac app and the extension already show.
- **Test scenarios:** Each reason in `queue list`, `queue show`, the page and the MCP status. A cancelled row whose child is ending shows "stopping". A live run beside a due row: no `long_run`; an older runtime's run: `long_run`. `slots_full` past the deadline and not before. A run ends: the page gets the changed text of the waiting row without a reload. `queue wait` on a run of a dead coordinator returns after it is settled. The daily summary counts each run once. Mac app and extension fixtures with two running rows and one waiting row.
- **Verification:** The listed tests, `swift test` in `apps/macos/TidegapKit` and the extension tests pass.

### U9. The setting, the default, proof and docs

- **Goal:** Parallel runs are on, proved end to end, and described where users look.
- **Requirements:** R1, R2, R8, R9.
- **Dependencies:** U8.
- **Files:** `packages/cli/src/limits.ts`, `packages/cli/src/commands/limits.ts`, `packages/cli/src/ui/settings.ts`, `packages/cli/src/run/coordinator.ts`, `packages/cli/test/limits-command.test.ts`, `packages/cli/test/ui-settings-limits.test.ts`, `scripts/qa/cli-flows.mjs`, `scripts/perf/workloads.mjs`, `scripts/perf/budgets/ledger.json`, `CHANGELOG.md`, `CONCEPTS.md`, and the pages of the Documentation Plan.
- **Approach:** Order inside the unit: the perf rows first, then the default. The perf rows: resident memory of the coordinator with six live runs next to one idle tick, and the statements of a pass with six live runs. Idle budgets are not raised. Then the constant of U6 becomes the setting with the default 6, read in each pass. Lowering it ends no live run.
- **Test scenarios:** `tidegap limits` shows, sets and resets the total, in JSON too; Settings does the same. QA step S42 in the sandbox home, on the built CLI: a 60 second `command` task of project A and a short one of project B; B completes while A is `running`; then A is cancelled by id and its group is gone. SIGKILL to the recorded pid of a coordinator: the next tick ends the leftover command and then settles the row. An idle tick starts no process and exits.
- **Verification:** `pnpm qa cli`, `pnpm perf --check`, `pnpm gen:docs:check` and docs-drift pass; the PR body has the measured memory, and it is at most 60 MB over an idle tick; each line of "Accepted limits" is on the page that it names.

---

## Verification Contract

| Check | When | Proves |
| --- | --- | --- |
| The gate in `CLAUDE.md`, plus the unit tests of the packages a PR touches | Each PR | Nothing else broke |
| Fake-time tests through the clock and start seams | U1, U3 to U7 | Order, caps, the release rule, each row of the bound in KTD5 |
| Counting fake providers | U4 | The split sends neither more submits nor more direct calls than before |
| Process tests with recorded pids | U2, U3, U6, U7 | The start gate, signals, and each row of "Death at each step" |
| `pnpm perf --check` | Each PR | R8 |
| `pnpm qa cli` | PR 1, PR 3, PR 4 | AE1, AE4, AE8 on a built CLI |
| Code review, two rounds | PR 1, PR 2 | The claim, the release rule and the moved payment paths |

**Real-install check, read-only, after the release of PR 4.** On a macOS install with the daemon, over one day: the log has pass lines while a run longer than two intervals is live; no due run started later than R1 allows; a job that reads a protected folder still works beside other runs; the process is gone when the queue is idle and comes back at the next interval; the memory with several live `claude` runs is noted. The report says "a real install" and no task, project or path.

---

## Definition of Done

- R1 to R9 hold, and each acceptance example has a passing test or QA step.
- Each row of "Death at each step" has a test that ends a process it started itself.
- No ledger schema change, and no raised idle budget.
- `tidegap tick` no longer reaches the serial composition; its use by OpenClaw and library callers is stated in its comment. No flag for the old behaviour is left: `TIDEGAP_MAX_RUNS=1` gives one run at a time.
- The Documentation Plan is carried out, no page or learning says that a run holds the other runs, and each accepted limit is where its line says.
- Code from attempts that were dropped is removed.
- The real-install check is recorded in the release's follow-up.

---

## Found, not part of this program

These faults exist today. Each needs its own fix and its own plan; the first three cost money. For the first two, KTD10 says why parallel runs make neither likelier per paid call.

- **A paid call is repeated when its outcome could not be written** (`packages/core-ts/src/scheduler.ts`): the process reports `completed`, exits, and the next tick takes the row for an interrupted run. A fix needs a stored "sent" mark before the call and a state for "sent, outcome unknown" that no retry touches.
- **A batch submit with an unclear answer is sent again, or its work is bought by the direct path** (`packages/core-ts/src/scheduler.ts`): the submit is repeated after 429, 5xx and lost connections, and a routed row goes to the direct path after any error. No status code proves that no batch exists. A fix needs an idempotency guarantee of the provider, or a look at its batch list before anything is sent again.
- **A completed batch whose result cannot be read is bought again** (`packages/core-ts/src/providers/openai.ts`, `packages/core-ts/src/scheduler.ts`): the failure counts as transient and the retry drops the batch id. A fix keeps the id and repeats only the download.
- **Cancel during a batch submit** (`packages/core-ts/src/scheduler.ts`): the batch id that comes back is logged and not stored on the cancelled row.
- **Result file without its event** (`packages/cli/src/handoff/results.ts`): a process that dies after the file is in place and before its event is stored makes the next sweep report `written: false` for a file that is there.
- **Lost budget alert** (`packages/cli/src/channels/emit.ts`): the alert's mark is stored before the message goes out, so a death between them loses the alert.
- **Lost channel message** (`packages/cli/src/channels/emit.ts`): a death between a run's outcome and its message loses the message. Result files, notices and wake are recovered.
- **Deferred longer than needed** (`packages/core-ts/src/scheduler.ts`): a row deferred to a limit's reset stays there when the limit lifts early.
- **Age rule for overdue batch rows** (Python scheduler and older Node runtimes): a `running` batch row is taken back by its age and not by its owner. The Python line of "Accepted limits" says what that can cost.
- **An update or an install can begin beside a direct start** (`packages/core-ts/src/scheduler.ts`, `expediteTask` and `retryTask`): a start without the tick lock (MCP server, OpenClaw) does not ask for the right to start work.
- **A channel event names the row's status of that moment** (`packages/cli/src/channels/emit.ts`): it should carry the outcome of its own attempt.

---

## Review findings and what the plan does

### First round

An independent review of the first version of this plan gave 28 findings. Each was checked against the code. "Vanishes" means that the fault belonged to a form that the plan no longer has. The units are those of this version.

| No. | Finding | Verdict | What the plan does |
| --- | --- | --- | --- |
| 1 | A successful paid call is retried when its outcome cannot be written | True | Moved out: first line of "Found, not part of this program", KTD10 |
| 2 | A paid batch submit is repeated after an unclear error, without any process death | True | Moved out: second line of the same list, KTD10 |
| 3 | The last stranded batch cannot start its own recovery | True | Fixed: phase and owner in the register with the claim, KTD7, U4. Rows of an earlier version: accepted limit |
| 4 | A missing start report does not prove that a child may be ended | True | Vanishes: no start report exists; the process claims for itself |
| 5 | A row that left `running` does not prove that its work stopped | True | Fixed: KTD9, KTD12, U2, U3 |
| 6 | An older Node or a Python tick can take back a batch row that is being polled | Partly | Older Node: fenced by the lock, KTD14. Python: accepted limit |
| 7 | Two passes race for the same paid work | True | Vanishes: one tick process, KTD14. The direct path is marked with `preferBatch: false`, which older runtimes obey, KTD7, U4 |
| 8 | Ordering events by wall clock can hide the owner | True | Fixed: newest event by id, KTD2, U1, U8. Older readers are kept away by the lock |
| 9 | A `scheduled` row cannot take the planned deferral step | True | Vanishes: the hold stays in the process, claim then defer as today (KTD6) |
| 10 | Old code goes on after an update | True | Fixed: version check in each pass and the ledger key, KTD14, KTD15, U6, U7. An older `--daemon` that cannot be proved: accepted limit |
| 11 | An old time stamp on the lock is no proof that its holder is gone | True | Fixed: pid, start time and the ledger key, KTD14, U6 |
| 12 | "Starts within one interval" fails even with a free slot | True | Fixed: R1 is a tested bound of 60 seconds with named exceptions, KTD5, U6 |
| 13 | The release relies on host behaviour that is not proved | Partly | Vanishes: no run outlives its process |
| 14 | A job can lose its notice and its wake | True | Fixed: one transaction, KTD8, U5 |
| 15 | A finish lock does not make a result file and its event one step | True | The lock part vanishes with the finish lock. The file part is in "Found, not part of this program" |
| 16 | One automatic pause gives two channel messages | True | Fixed: KTD8, U5 |
| 17 | A reused pid or an unknown owner can hold a slot for good | True | Fixed: shown in `tidegap status` with the command that ends it, never freed by a guess, KTD9, U3 |
| 18 | "Detached" does not mean that the parent can exit | Partly | Vanishes: the parent stays |
| 19 | A recent tick does not entitle an ended run to start new ones | True | Vanishes: only the coordinator starts runs |
| 20 | The selection wastes slots and breaks its own order | True | Fixed: pure planner, next candidate at once, batch decided first, KTD4, KTD5, U1, U4 |
| 21 | The shares do not limit the workload that a user expects | Partly | Fixed: "long" counts all steps, one pool without a project, the docs say what the cap does not count, KTD4, U1, U9 |
| 22 | The 5 minute hold is neither a delay nor a single probe | Partly | Fixed: defined in KTD6 with a monotonic clock, U4. A row already deferred stays deferred: "Found, not part of this program" |
| 23 | The budget alert can name the wrong run | True | Fixed: order of completion, KTD8, U5. The alert lost by a death is in "Found, not part of this program" |
| 24 | New submits can starve the batch polls | True | Fixed: turns, KTD7, U4 |
| 25 | The adapter and waiting modes are not what the plan said | Partly | Fixed: one loop, unserved runners stay held, a missing provider fails clearly, KTD15, U4, U6 |
| 26 | The waiting time and the clients' texts do not follow from the status | True | Fixed: no duration in the text, rows are sent again when a run starts or ends, U8 |
| 27 | A half-merged program is a working path to a double batch submit | Partly | Fixed: the batch claim keeps its form until its new owner rule arrives in the same unit, U1, U4; every merge can be released |
| 28 | The smaller form was rejected for a wrong reason | True | Fixed: the coordinator is that form; "Forms compared" is rewritten |

### Second round

An independent review of the second version gave 12 findings. Each was checked against the code again. "Mixed" means that the fault needs an older runtime or the Python tick on the same ledger at the same time.

| No. | Finding | Verdict | Today or new | What the plan does |
| --- | --- | --- | --- | --- |
| 1 | A retry can run beside the original command, or repeat a command that had finished | True | Exists today, wider with more runs | Fixed: start gate, one release rule, stored summary step. KTD9, KTD12, U2, U3. AE4 is changed |
| 2 | PR 1 still turns a successful paid call into a retry | True | Exists today | Moved out of the program; no text promises it. KTD10 |
| 3 | The list of refusals is no proof that no batch exists | Partly: no proof exists, and that a provider creates a batch and then reports such an error cannot be shown here | Exists today | The list is removed. Moved out of the program. KTD10 |
| 4 | A cancel releases the job and the slot while the child may still write | True | Partly new, partly mixed | Fixed: no release by age or by the owner's death, KTD9, U1, U3. Older Node: the lock, KTD14 |
| 5 | An older poller can replace a good batch result with a permanent failure | True | Mixed; for Python it exists today | Older Node: the lock, KTD14. Python: accepted limit |
| 6 | The watchdog misses a hang in the first pass and a loop that does nothing | True | New claim of the plan | Fixed: the thread starts after 5 seconds, a rule for successful passes, no forecast in the job sweep. KTD5, KTD11, U4, U7. A block in the first 5 seconds: accepted limit |
| 7 | Update and install take a free lock for a safe moment | Partly: the lock part was new in the plan; today the service tick holds the lock to its end | Partly new, partly mixed | Fixed: the lock is held while anything is live, install holds lock and key through the reload, an unreadable ledger is busy. KTD14, KTD15, U6, U7. An older `--daemon`: accepted limit |
| 8 | A correct pid check does not make the takeover of an old lock exclusive | True | Exists today | Fixed: the ledger key decides at each claim. KTD14, U6 |
| 9 | R1 counts neither the finish lock nor the gap after the exit | True | Partly new | Fixed: no finish lock, each part of the bound in a table, the due rows are read before the exit, the host's delay is in R1. KTD1, KTD5, KTD8, U6 |
| 10 | Starts before the quota repair use the wrong window | True | New | Fixed: both claims refuse a passed window, and only those rows wait. KTD2, KTD5, U1, U4 |
| 11 | Two coordinators do not share the rules for a start | True | New | Vanishes: one tick process. KTD14, KTD15. A limit forgotten at the exit: accepted limit |
| 12 | A completed batch with an unreadable result is bought again | True | Exists today | Moved out: third line of "Found, not part of this program" |

The same review judged which of the first round's blocking findings were resolved in the second version. It named nine as not resolved and one as moved out but unsafe:

| First-round no. | Its reason | Verdict | What the plan does now |
| --- | --- | --- | --- |
| 1 | The bounded writer ends in an ordinary retry | True | As second-round 2: moved out |
| 2 | No proof at the first retry that no batch exists | True | As second-round 3: moved out |
| 3 | A tick that dies between the batch claim and its event leaves no owner | True, exists today | Fixed: the register entry is written with the claim, KTD7, U4. Older ownerless rows are shown and never sent again: accepted limit |
| 5 | Five minutes or a dead owner is no exit | True | As second-round 1 and 4: KTD9, U3 |
| 6 | Unsafe when two runtimes poll | True, mixed | As second-round 5: the lock for Node, accepted limit for Python |
| 7 | Older code ignores the mark for the direct path | True, mixed | Fixed: the mark is `preferBatch: false`, which older code obeys, KTD7, U4 |
| 8 | Older readers still order events by time | True, mixed | New readers use the id, U1 and U8. An older tick is kept away by the lock, KTD14 |
| 10 | A version check in new code does not stop an older process | True, partly mixed | As second-round 7: KTD15, U7, accepted limit |
| 11 | Knowing the holder does not make the takeover serial | True, exists today | As second-round 8: KTD14, U6 |
| 12 | Finish work and the timer's slack are outside the sum | True | As second-round 9: R1, KTD5 |
