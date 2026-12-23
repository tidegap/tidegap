---
title: Notice Claim At The Exit - Plan
type: fix
date: 2026-12-22
topic: notice-two-phase-claim
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

# Notice Claim At The Exit - Plan

## Goal Capsule

- **Objective:** A finished task's notice reaches its Claude Code session even when the process that delivers it is killed: a waiter or prompt hook that dies before its exit leaves the notice for the next prompt or the next waiter, and two live deliverers never both deliver one finish.
- **Means:** two phases. Phase one is the session's existing delivery lock, an owner-held lease. Phase two is one ledger transaction that records the claims and the read marks, and it is the last ledger write before the exit (KTD1, KTD2).
- **Authority:** R1-R8 are owner decisions and are not revisited. The KTDs own the mechanism. A unit overrides neither.
- **Stop conditions:** stop and report when a test shows a `notified` event or a read mark for a delivery whose process was killed before the final commit; when the final transaction cannot hold the claims, the read marks and the read of what is left; when `pnpm perf --check` fails.
- **Execution profile:** two PRs. PR 1 holds U1-U3: the core transaction, the deliverers and the proof. PR 2 holds U4-U5: the hook shell's tail and the docs. There is no schema change, so there is no migration PR. No PR bumps a version or cuts a release. Each unit is one dispatch, and each PR gets one review at its end.

---

## Product Contract

### Summary

Each deliverer moves its claim to the end of the delivery. The waiter, `queue notices --hook`, plain `queue notices` and `queue wait` first write the text and wait until it reaches the pipe. Then they record every claim and every read mark of that delivery in one transaction. After the commit they do no ledger call: only the notice-marker unlink decided inside the transaction, the lock release, and the exit. The per-session delivery lock already keeps other live deliverers out from the read to the commit, so no pending-claim state is added to the ledger. What stays is the instant between the commit and the process exit; the docs and the CHANGELOG name it.

### Problem Frame

A deliverer prints a notice, claims it (`claimNotice`, `packages/core-ts/src/storage/sqlite.ts`) and only then does more work before the exit that hands the text to the session: the other claims, one `markRead` per task, a re-read of the session's notices, the wait-work check and the marker cleanup. Each of those ledger calls can wait up to the 5 s busy timeout. A SIGKILL or a crash in that span leaves the notice claimed and never delivered. The prompt hook does not offer a claimed notice again, so the notice is lost. Background waiters on this platform are killed under memory pressure, so the case is real. The prompt hook has the same shape: it claims before its stdout write is known to be flushed, and the shell exit is what delivers.

### Requirements

**Loss and duplicates**

- R1. No loss: a notice whose deliverer ended by SIGKILL or a crash at any point before its exit 2 (the waiter) or exit 0 (the prompt hook) is offered again by the prompt hook or by the next waiter of that session. A duplicate after such a death is accepted; a loss is not. The instant after the final commit is the exception that KTD5 states.
- R2. Claim-once holds for live deliverers: two live deliverers of one session never both deliver one finish, and the full plugin plus the delivery mode together still deliver once.
- R3. "Read" still means delivered: nothing is marked read for a delivery that did not reach its final commit.

**Coverage and compatibility**

- R4. Every deliverer is covered, or the plan names the one that is not and why (KTD6).
- R5. Mixed versions on one ledger: an older runtime and the new one may open the same ledger during an update. Neither loses or double-delivers because of the other (KTD4). A schema change would be its own first PR; this plan has none.
- R6. The idle tick gains no statement on an empty queue, and the statement and byte budgets stay (`pnpm perf --check`, run once in U2).
- R7. The Python twin stays in parity where it has the code. `packages/core-py` has no notice or claim code: it only creates `tasks_session_notice_idx`. No table it reads or writes changes, so there is no Python unit.
- R8. No silent partial path: where the fix cannot cover a case (the residual instant, `queue wait`), the CHANGELOG and the docs say so.

### Key Decisions

- **The two phases are the delivery lock and the final commit, not a pending row in the ledger.** A pending claim closes no more of the window than the lock does, and it adds state, liveness reads and a mixed-version hazard (KTD1). Governs R1, R2, R5.
- **The instant between the final commit and the exit stays, and it is documented.** No form that this process or its hook shell writes can close it. Only Claude Code sees the exit (KTD5). Governs R1, R8.
- **`queue wait` stays outside claim-once.** It prints the outcome it was asked for even when a notice already carried it. Its claim only stops a later notice (KTD6). Governs R2, R4.

### Acceptance Examples

- AE1. Covers R1, R3. Given a waiter that wrote its notice and whose claim transaction waits on a held write lock, when the waiter is SIGKILLed and the lock is released, then the ledger has no `notified` event and no read mark for the task, and the next `queue notices --hook` prints the notice once.
- AE2. Covers R1. Given the same kill, when a new waiter of the session starts instead of a prompt, then that waiter wakes the session with the notice once.
- AE3. Covers R1, R3. Given a prompt hook that printed its notice and whose claim transaction waits on a held write lock, when it is SIGKILLed, then the next prompt hook prints the notice again and nothing is marked read in between.
- AE4. Covers R2. Given the plugin's and the delivery mode's prompt hooks starting together for one session, then one prints the notice and the other prints nothing. The existing lock test stays green.
- AE5. Covers R1. Given `queue wait` killed after its print and before its claim commits, then the next prompt hook repeats the outcome once. This is the accepted duplicate.

### Scope Boundaries

- No ledger schema change, no new event kind, no change to the `notified` details or the notice query.
- No change to the tick, the job sweep or the page server.
- Not in scope: delivery evidence read from the Claude Code transcript (KTD1, option C).
- Not in scope: making `queue wait` honour claim-once (KTD6).

---

## Planning Contract

### Key Technical Decisions

- KTD1. **Form: the delivery lock is phase one and the final commit is phase two.** The weighing, per death point:

  | Form | Death before the confirm | Death after the confirm, before the exit | Normal exit | Reused pid | Cost |
  |---|---|---|---|---|---|
  | A. Pending claim with an owner (pid + start time), confirmed by the hook script after exit 2 | re-offered (nothing delivered) | loss: the script's confirm is a ledger write by a second Node start, and the shell can die between that commit and its own `exit 2` | delivered, plus one extra Node start per delivery | the start time tells a reused pid apart | a new `notified` state, a liveness read in every notice reader including the tick's `noticeSweep`, script file writes (the scripts' rule is "no file writes"), and an older runtime reading a pending claim as final |
  | A'. Same, confirmed by the session's next hook run | duplicate after every normal delivery (the next run cannot tell exit 2 from a kill) or loss (if it assumes delivery) | not applicable | violates R2 or R1 | as A | as A |
  | B. Lease that expires, taken over by the next deliverer | re-offered | with a self-confirm before the exit: loss in the same instant as D | without a self-confirm: duplicate after every delivery | lease age bounds it | as A, plus a lease age to tune against a 5 s busy wait |
  | C. Confirm by evidence in the session transcript (a delivery id found by the next hook run) | re-offered | closed | delivered | not needed | depends on the undocumented transcript content; reads a file of many MB inside a 10 s hook; a format change turns every delivery into a duplicate or a loss; no CI test can hold it |
  | D. Chosen: the delivery lock as phase one (pid liveness, 10 s stale age, `packages/cli/src/handoff/delivery-lock.ts`); one transaction with every claim and read mark as phase two, the last ledger write before the exit | nothing committed: re-offered, and not a duplicate, because a killed hook delivers nothing | loss, in an instant with no ledger call, no await and no subprocess (KTD5) | delivered once | a reused live pid holds the lock until its 10 s stale age: a delay, never a loss | fewer statements than today; no new state |

  Why D: A and B close nothing that D leaves open. Each confirm is still written before an exit that only Claude Code observes. D gets the same closure from a lock that already exists. C is the only form that closes the last instant, and it trades that for a dependency the project cannot test or pin.

- KTD2. **One core transaction per delivery: `claimDelivery`.** A new `TaskStore` method (`packages/core-ts/src/storage/sqlite.ts`) runs in one `BEGIN IMMEDIATE` (`this.tx`). It inserts the deciding claims first (the wake tasks for the waiter, every listed task for the prompt hook), with the insert-if-absent rule of `claimNotice` on the finish's `completed_at`. When the waiter wins no deciding claim, the whole transaction rolls back, so no other claim or read mark is written. Otherwise it claims the rest and sets `read_at` for each claimed task. It also reads the session's remaining notices inside the same transaction. It returns the claimed ids and whether a notice is left. `claimNotice` stays exported for compatibility; no caller in the repo uses it after U2.

- KTD3. **Nothing fallible after the commit.** After `claimDelivery` returns, the deliverer only unlinks the notice marker (when the in-transaction read found nothing left), releases the delivery lock and exits. Four facts that are in today's window move out of it:
  - The waiter's re-read, `sessionHasWaitWork` and `removeWakeMarkerUnlessPending` after the claims go. The wake marker stays for the woken turn's Stop: its new waiter finds nothing to wait for and removes the marker with the existing put-back re-read. The tick's `wakeSweep` also removes it. Cost: one background waiter start per wake, which exits at once.
  - `store.close()` after a commit is skipped on the delivery path. On the last connection, close runs a WAL checkpoint after the durable point. The descriptor closes with the process, and the committed WAL frames are durable.
  - The deliverer's connection sets `PRAGMA wal_autocheckpoint = 0` through a new `TaskStore` option. Otherwise SQLite may run an automatic checkpoint inside the `COMMIT` call, after the commit is durable and before the call returns. Other connections, the tick's among them, still checkpoint.
  - The prompt hook and plain `queue notices` await their stdout write's callback before the transaction, as `queue wait` and the waiter already do. Today `console.log` returns before a pipe write is flushed, and the CLI already treats such writes as asynchronous (the `program.ts` comment on `queue wait`). The CLI action then calls `process.exit` with the result's code right after the commit, so no event-loop drain sits in the window.

- KTD4. **Mixed versions: same rows, same lock, two windows.** The new runtime writes the same `notified` events (same kind, same details, the same insert-if-absent rule) and takes the same lock file. An older runtime and the new one therefore never both claim a finish, and the lock keeps their hooks from both printing. An older deliverer keeps its own multi-step window until it is updated, and that is its own loss, not one the new code causes. The new code never reads a state the old one cannot write. A new CLI with an old hook script works, because the CLI's output is unchanged. A new script with an old CLI works the same way. The delivery-mode copies are refreshed by the tick on a version change.

- KTD5. **The window that stays.** In steps: the notice-marker unlink, the lock-file unlink and `process.exit` in the CLI, then in the Stop hook's shell the notice filter, `printf` and `exit 2`. In time: no ledger call, no await, no subprocess once U4 lands. That is microseconds against today's span of up to five ledger calls of up to 5 s each. A kill in that instant loses the notice: the task is claimed and marked read, and `tidegap queue show <id>` still has its outcome. The CHANGELOG and the docs page say so (R8).

- KTD6. **Coverage (R4).**

  | Carrier | Delivers by | Change |
  |---|---|---|
  | Stop waiter (`queue notices --wait --rewake`, plugin and delivery mode) | exit 2 of the hook shell | U2: `claimDelivery` as its last ledger write; U4: the shell's tail runs builtins only |
  | `queue notices --hook` (plugin and delivery mode) | exit 0 with stdout | U2: awaited print, then `claimDelivery` |
  | plain `queue notices` | its stdout in the agent's Bash tool | U2: awaited print, `claimDelivery`; it now takes the delivery lock and, when another process holds it, says so on stderr and claims nothing (R2) |
  | `queue wait` | its print, read as it is written | U2: claim and read mark in one transaction after the awaited print. Not under claim-once: it prints what it was asked for, so a notice delivered at the same moment is a duplicate (accepted, documented) |
  | `queue notices --peek` | prints, claims nothing | none |
  | MCP server | no notice claim and no read mark (`packages/mcp-server/src` has neither) | none |
  | Page server | a person's read mark (`packages/cli/src/ui/api.ts`), not a delivery | none: `read_at` from deliveries is now set only in the claim's transaction (R3) |
  | Mac app | page API only (unread counts); its own `notified:` defaults key is macOS notification de-duplication, not the ledger | none |
  | Python core, OpenClaw plugin, browser extension | no notice code | none |

- KTD7. **Proof by real kills at the one blocking point.** With the claim and the marks in one transaction, the old window's steps (wake claim, mark, other claims, marker reads) collapse into one step: the wait for the write lock. A test holds a raw `BEGIN IMMEDIATE` on its own connection, waits until the child's text arrives on the pipe, SIGKILLs the child by its recorded spawn pid, then releases. This is the technique of `packages/cli/test/handoff-delivery-lock-process.test.ts` and `docs/solutions/developer-experience/deterministic-process-kill-tests.md`. The instant after the commit cannot be made deterministic without a test seam in production code. An in-process test pins it instead: after `claimDelivery` returns, the deliverer calls no `TaskStore` method.

### High-Level Technical Design

The waiter's delivery after the change. The prompt hook is the same without the wake decision, and it exits 0.

```mermaid
sequenceDiagram
    participant CC as Claude Code
    participant SH as session-wake.sh
    participant W as waiter (CLI)
    participant L as delivery lock file
    participant DB as ledger
    SH->>W: start (TIDEGAP_HOOK_PID)
    W->>L: take (pid, monotonic stamp)
    W->>DB: re-read session notices
    W->>SH: write notice to stderr, await callback
    W->>L: touch
    W->>DB: BEGIN IMMEDIATE (waits up to 5 s)
    W->>DB: deciding claims, other claims, read marks, read of what is left
    alt no deciding claim won
        W->>DB: ROLLBACK
        W->>SH: exit 0 (text dropped, notice stays)
    else won
        W->>DB: COMMIT
        Note over W,SH: residual window: no ledger call, no await
        W->>L: unlink notice marker if nothing left, release lock
        W->>SH: exit 2
        SH->>CC: filter with builtins, printf, exit 2
    end
```

Death at each step after the change:

| Step | A SIGKILL here yields |
|---|---|
| take lock, re-read, write, touch | nothing committed; the hook shell sees a signal exit and passes nothing; the dead holder's lock is free at once; re-offered |
| waiting on `BEGIN IMMEDIATE` | same: re-offered (AE1, AE2, AE3) |
| inside the transaction | SQLite rolls it back: re-offered |
| after `COMMIT` | loss (KTD5) |

### Assumptions

- Claude Code passes a Stop hook's stderr only on exit 2 and a prompt hook's stdout only on exit 0 within the timeout. A hook killed by a signal passes nothing. The existing scripts already rely on this (`[ "$code" -eq 2 ] || exit 0`, `|| exit 0`).
- `queue wait`'s reader keeps the output it already wrote when the process is killed (the Bash tool's output file). If it does not, `queue wait` has the same residual instant as the others, and no more.
- The run is headless. The scoping confirmation was skipped, and these assumptions stand in for it.

### Sequencing

U1 before U2; U3 tests U2. PR 2 waits on PR 1 to merge (U5 documents PR 1's behavior; U4 is independent code but ships with the docs that describe it).

### Sources

- `packages/cli/src/handoff/waiter.ts` (`deliver`, `check`, the `finally` with `store.close()`), `packages/cli/src/commands/queue-watch.ts` (`runQueueNotices`, `runQueueWait`), `packages/cli/src/program.ts` (the `queue notices` action, `process.exitCode`).
- `packages/core-ts/src/storage/sqlite.ts`: `claimNotice`, `listSessionNotices`, `markRead`, `tx`, `annotateEvent` (events are already updated in place elsewhere; not needed here).
- `packages/cli/src/handoff/delivery-lock.ts`, `packages/cli/src/atomic-file.ts` (`holderStaleness`: pid liveness plus a monotonic age).
- `packages/claude-code-plugin/hooks/session-wake.sh`, `session-notice.sh`; `packages/cli/src/delivery/scripts.ts` (the delivery mode copies the plugin's scripts).
- `docs/solutions/best-practices/session-notices-claim-once-per-finish.md` (print first, claim once per finish, the "Left, named" note this plan closes), `docs/solutions/best-practices/wake-an-idle-session-from-a-stop-hook.md`, `docs/solutions/best-practices/shared-sqlite-ledger-migrations.md` (not triggered: no schema change), `docs/solutions/developer-experience/deterministic-process-kill-tests.md`.
- `apps/web/content/docs/12-handoff.md`: "Notices", "Wake an idle session", "Watch or wait for a task".

---

## Implementation Units

### PR 1: one claim at the exit

Waits on: nothing.

### U1. `claimDelivery` in core

- **Goal:** one transaction that records a delivery's claims and read marks and reports what is left (KTD2), and a store option that turns off the connection's auto-checkpoint (KTD3).
- **Requirements:** R1, R2, R3, R5, R6, R7.
- **Files:** `packages/core-ts/src/storage/sqlite.ts`, `packages/core-ts/src/index.ts` (export the result type), `packages/core-ts/test/session-notices.test.ts`.
- **Approach:** build on `claimNotice`'s insert-if-absent SQL and `markRead`'s update inside `this.tx`. The deciding set and the rest are separate inputs, and an empty deciding set means "every listed task decides" (prompt hook, plain notices, `queue wait`). The remaining-notices read reuses `listSessionNotices` inside the open transaction. The new option (for example `walAutocheckpoint: false`) issues the pragma at open. Do not change `listSessionNotices`, the schema or the Python core.
- **Test scenarios:**
  - All deciding claims win: `notified` rows with `via`, `session_id` and `completed_at`; `read_at` set; the rest claimed; `left` is false when nothing else is due.
  - A deciding claim already taken by another `notified` row: no row written, no `read_at` set for any task, including the non-deciding ones.
  - A retried task that finished again is claimed again (new `completed_at`).
  - A forced failure after the first insert (a test trigger that raises on the `read_at` update) rolls back every claim.
  - Another connection holding `BEGIN IMMEDIATE` past a short busy timeout: the call throws a busy error (`isLedgerBusy`) and writes nothing.
  - `left` is true when another notice of the session is due, and false for a notice of another session.
  - The option sets `wal_autocheckpoint` to 0 on that connection only.
- **Verification:** `pnpm --filter @tidegap/core test`, core typecheck.

### U2. Deliverers claim at the exit

- **Goal:** the waiter, `queue notices --hook`, plain `queue notices` and `queue wait` use `claimDelivery` as their last ledger write and do nothing fallible after it (KTD3, KTD6).
- **Requirements:** R1, R2, R3, R4, R6, R8.
- **Files:** `packages/cli/src/handoff/waiter.ts`, `packages/cli/src/commands/queue-watch.ts`, `packages/cli/src/program.ts`, `packages/cli/test/handoff-wake.test.ts`, `packages/cli/test/handoff-notices.test.ts`, `CHANGELOG.md`.
- **Approach:**
  - Waiter `deliver()`: touch the lock, call `claimDelivery` with the shown wake tasks as the deciding set and the other shown tasks as the rest. A lost decision or a thrown error keeps today's `idle("claimed-elsewhere" | "error")`. Then unlink the notice marker when nothing is left, and drop the post-claim re-read and the wake-marker removal. Skip `store.close()` on the `woke` path.
  - `runQueueNotices`: `print` returns a promise that resolves in the write callback. Check `late()` once before the transaction and claim the listed tasks in one call. Plain mode takes the delivery lock, and when it is held, prints one stderr line and claims nothing. `--peek` is unchanged.
  - `runQueueWait`: one transaction for the claim (when the task has an origin session) and the read mark.
  - `program.ts`: open the deliverers' store with the auto-checkpoint option, and call `process.exit(code)` right after a delivery result.
  - CHANGELOG under `[Unreleased]` → `### Fixed` (add the heading if it is absent):
    "**A notice is no longer lost when the process delivering it is killed.** The wake waiter and the prompt hook now record the `notified` event and the read mark of every task they delivered in one ledger write, the last step before they exit. A waiter or hook killed before that write leaves the notice for the next prompt or wake. Only a kill in the instant between that write and the exit can still lose one notice; `tidegap queue show <id>` keeps its outcome. `tidegap queue notices` waits its turn while another delivery of the same session runs."
- **Test scenarios:**
  - Waiter: a store spy records that no `TaskStore` method runs after `claimDelivery` returns (KTD7). The wake marker stays after a wake, and the next waiter with nothing pending removes it. The notice marker goes when nothing is left and stays when something is.
  - Waiter: a lost wake claim exits 0 with nothing marked read; a busy ledger at the claim exits 0 (`error`) and the notice is still listed.
  - Prompt hook: no `notified` row exists until the injected `print` resolves. Past the deadline before the claim, it prints and claims nothing. One transaction claims every listed task.
  - Plain `queue notices` with the lock held by another live pid: a stderr line, no claim, exit 0.
  - `queue wait`: claim and read mark appear together; a failed print claims nothing (existing case stays green).
  - The existing delivery-lock, notices and wake suites stay green; the "reads rows only when data_version changed" count is adjusted only if the dropped re-read changes it, with the reason in the test name.
- **Verification:** `pnpm --filter @tidegap/cli test` for the files above plus `handoff-delivery-lock.test.ts`; CLI typecheck (src and tests); `pnpm perf --check` once (R6). Mutation check: move `claimDelivery` before the stderr write and confirm U3's AE1 test fails; restore.

### U3. Process-kill proof and the QA step

- **Goal:** real processes show AE1-AE5, and `pnpm qa cli` shows AE1 in the sandbox.
- **Requirements:** R1, R2, R3.
- **Files:** `packages/cli/test/handoff-claim-process.test.ts` (new), `packages/cli/vitest.config.ts` (add it to the `ALONE` list), `scripts/qa/cli-flows.mjs` (new step `S41.1`, after the last `S40` step).
- **Approach:** follow `handoff-delivery-lock-process.test.ts`: the built CLI, an isolated `HOME`, a raw `BEGIN IMMEDIATE` held by the test, the child's pipe data as the barrier, and a kill only of the recorded spawn pid. Never a kill by name or pattern. Skip when `dist` is missing, as the existing process tests do.
- **Test scenarios:**
  - AE1: waiter killed while its claim waits; then the prompt hook prints once, and a second prompt hook prints nothing.
  - AE2: the same kill, then a second waiter wakes with the notice once.
  - AE3: prompt hook killed while its claim waits (hold the lock under the hook's 1 s busy timeout, kill on the first stdout data); the next hook prints it again.
  - AE5: `queue wait` killed while its claim waits; the next prompt hook prints the outcome once.
  - After each kill, before the re-offer: no `notified` row and `read_at` is NULL for the task.
  - QA `S41.1`: AE1 end to end through the plugin's `session-wake.sh` and `session-notice.sh` in the QA sandbox.
- **Verification:** `pnpm --filter @tidegap/cli test -- handoff-claim-process` alone; `pnpm qa cli --prefix two-phase` once.

### PR 2: hook tail and docs

Waits on: PR 1 merged.

### U4. The Stop hook's tail runs no subprocess

- **Goal:** after the CLI exits 2, `session-wake.sh` reaches its own `exit 2` with shell builtins only (KTD5).
- **Requirements:** R1, R4.
- **Files:** `packages/claude-code-plugin/hooks/session-wake.sh`, `scripts/plugin-hooks.test.mjs`.
- **Approach:** replace the `sed -n '/^Tidegap: /,$p'` filter with a `case` and parameter expansion that keeps the text from the first line starting with `Tidegap: `. Keep the script's rules: POSIX sh, no file writes, only a notice leaves with exit 2. The delivery mode picks the script up through the build copy (`packages/cli/scripts/bundle.mjs`) and the tick's refresh; no other copy exists.
- **Test scenarios:**
  - Output with a Node warning line before the notice: only the notice goes to stderr, exit 2.
  - Output with no `Tidegap: ` line: exit 0, nothing on stderr.
  - A notice line that contains `Tidegap: ` later in a line, not at its start: not treated as the start.
  - The drift test between the plugin script and the delivery copy stays green.
- **Verification:** `node scripts/plugin-hooks.test.mjs`; `pnpm build`, then the delivery-scripts and package-files vitest cases.

### U5. Docs and learnings

- **Goal:** the docs say what a kill does now, including the residual instant and `queue wait` (R8).
- **Requirements:** R4, R8.
- **Files:** `apps/web/content/docs/12-handoff.md` ("Notices", "Wake an idle session", "Watch or wait for a task"), `docs/solutions/best-practices/session-notices-claim-once-per-finish.md` (replace the "Left, named" bullet with the rule "the claim is the last ledger write before the exit; nothing fallible after it"), `docs/solutions/best-practices/wake-an-idle-session-from-a-stop-hook.md` (the new order and the wake marker left to the next Stop), generated `apps/web/src/lib/docs.generated.ts` and `apps/web/public/llms-full.txt` via `pnpm gen:docs`.
- **Approach:** in "Notices", add one bullet: "Tidegap records a notice as delivered in one write, just before the hook exits. A hook killed before that write delivers the notice with the next prompt. Only a kill in the instant after it can lose a notice; `tidegap queue show <id>` keeps the outcome." In "Wake an idle session", change "marks the tasks read and exits 2" to the one-write wording, and say the wake file goes at the next turn's end or the next tick. In "Watch or wait", keep the duplicate sentence and add that `queue notices` waits while another delivery of the session runs.
- **Test scenarios:** none (docs). `node scripts/qa/docs-drift.mjs` and `pnpm gen:docs:check` pass.
- **Verification:** the repo gate (below).

---

## Verification Contract

- Per unit: the commands in its Verification line.
- Each PR, once, at its end: `pnpm build && pnpm typecheck && pnpm gen:tests:check && pnpm gen:docs:check && node scripts/qa/docs-drift.mjs`. Regenerate test counts with `pnpm gen:tests` after new tests.
- PR 1: `pnpm perf --check` once (R6); `pnpm qa cli` once. The UI QA is not needed, since no page or app changes.
- Python: none (R7). Swift: none.
- Process tests run alone, never beside another stream; a failed one is re-run once alone before it is called a flake.

## Definition of Done

- PR 1: AE1-AE5 pass with real kills. The order spy shows no ledger call after the commit. `claimNotice` has no caller left in the CLI. The CHANGELOG entry is under `[Unreleased]`. Perf budgets pass. No schema, version or Python change.
- PR 2: the Stop hook's tail calls no external command after the CLI exits. The docs and both learnings state the residual instant and the `queue wait` exception. The gate passes.
- Both: no test seam in production code beyond the existing injected options (`stderr`, `print`, `proc`, `now`, `locks`). No experimental code left in the diff. Every kill in a test is by a recorded pid.

## As built (PR 1)

Where PR 1 differs from the units above:

- `queue wait` keeps its store close and its normal exit, with no `process.exit` after the claim. Its delivery is the print itself, which is awaited before the claim, and a `process.exit` could cut the stderr lines it does not await (a hint, an event line). A kill after its commit loses nothing.
- The deliverers' stores get `walAutocheckpoint: false` where they are opened (`waiter.ts`, `runQueueNotices`), not in `program.ts`. `--peek` and `queue wait` keep the default.
- The waiter cannot be spawned by a test directly, since it needs a `claude` ancestor. The fake claude (`test/fixtures/fake-claude-session.mjs`) records the hook's pid, and the test hook `exec`s the CLI, so that pid is the waiter's. The test checks its parent with `ps` before the kill. The fixture now also passes the hook's stderr on as it arrives, so the kill fires on the waiter's pipe data.
- QA `S41.1` cannot read the waiter's stderr, because `session-wake.sh` holds it until the waiter exits. Its barrier is the delivery lock file that names the waiter's pid, so the kill may land before the notice is written. The exact "written, then killed while the claim waits" order is proven by `handoff-claim-process.test.ts`.
- The docs page lines that this PR made false were fixed in PR 1: the wake file a waking waiter leaves, and plain `queue notices` waiting its turn. U5 still adds the residual instant and the `queue wait` duplicate.
