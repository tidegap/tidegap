---
title: "A session notice is claimed once per finish, printed before the claim, and claimed only inside a deadline counted from the process start"
date: 2026-11-01
last_updated: 2026-12-22
category: best-practices
module: packages/core-ts/src/storage/sqlite.ts (listSessionNotices, claimNotice, claimDelivery), packages/cli/src/commands/queue-watch.ts (runQueueNotices, runQueueWait), packages/cli/src/commands/tick.ts (isDefaultLedger), packages/claude-code-plugin/hooks/session-notice.sh, packages/cli/src/handoff/delivery-lock.ts (takeDeliveryLock, sweepDeliveryLocks)
problem_type: best_practice
component: tooling
severity: medium
applies_when:
  - "Changing how a Claude Code session hears that its queued task finished (prompt hook, queue wait, a wake)"
  - "Recording that some reader saw a task outcome, when the same task id can finish more than once"
  - "A hook command does work after it prints, under the hook's timeout"
  - "Two carriers of the same hook (a plugin and a settings entry) can run for one event"
tags: [session-notices, claude-code, hooks, userpromptsubmit, at-least-once, insert-if-absent, deadline, retry, queue-wait, delivery-lock, two-carriers, stale-lock, lock-sweep, claim-at-exit]
---

# Session notices: claim once per finish, print first, claim inside the deadline

## Context

Batch 29 PR A (#209) tells a Claude Code session, on its next prompt, which tasks it queued have finished. A `notified` event records the delivery, so a later prompt does not repeat it. Three review findings changed the plan's design (KTD2). Each one lost a notice with no error.

## Guidance

- **Key the claim on the finish, not on the task.** `retry_task` keeps the task id. With one `notified` event per task, a retried task that finished again never reached its session. The claim is an insert-if-absent whose details carry the task's `completed_at`. The notice query and the claim both match on it (`json_extract(n.details, '$.completed_at') IS t.completed_at`, `packages/core-ts/src/storage/sqlite.ts`). A claim of an unknown task writes nothing. Test: `packages/core-ts/test/session-notices.test.ts`, "a retried task that finishes again is a new notice, claimed once".
- **Print first, then claim.** A crash between the two steps repeats one line on the next prompt. The other order loses the notice. Delivery is at least once; the docs page (`apps/web/content/docs/12-handoff.md`, "A notice can repeat") says so. Since #251 `queue wait` does the same: `runQueueWait` awaits its `print` (a `process.stdout` write that resolves in its callback and rejects on EPIPE) and claims only after it. A failed write claims nothing, leaves the task unread, prints one stderr line and exits 2. A synchronous `console.log` cannot tell the caller that the write failed; await the write's callback.
- **Notice and wake markers belong to the default ledger.** The plugin's prompt hook reads only the default ledger, so the markers under `~/.tidegap/sessions` describe that ledger only. Before #251, `tidegap tick --db <other>` and `queue notices --db <other>` created and removed them too. Now `isDefaultLedger` (`packages/cli/src/commands/tick.ts`) gates the marker sweep and the marker removal; result files are still swept for every ledger. It compares real paths (a missing file by its folder's real path), so a linked home still matches.
- **Count the hook deadline from the process start, and check it before each claim.** Claude Code drops the output of a hook that runs past its `timeout` (10 s here). `queue notices --hook` stops at 5 s (`NOTICE_HOOK_DEADLINE_MS`). The first version counted from the start of the function, so Node's own start-up time was not counted, and it checked the deadline only before the print. Claims could then commit after the hook was killed, so the session never saw the text that the ledger said it saw. Now the CLI passes `performance.timeOrigin` as `startedAt`, and the claim loop checks the deadline before each claim. Past the deadline before the print, it prints nothing. After the print, it claims no more and keeps the marker, so the next prompt delivers the rest. Tests: `packages/cli/test/handoff-notices.test.ts`, the three "notices --hook ... deadline" cases.
- **Send the CLI only what it needs.** The hook script reads `session_id` from the hook input and pipes `{"session_id":"<checked id>"}` to the CLI. A prompt over the 256 KiB read cap otherwise reached the CLI as cut-off JSON, and that prompt got no notice (#209 review, P3).
- **A notice that lists more than fits claims only what it listed.** The block stays under 9,000 characters (the hook limit is 10,000) and counts the rest ("- and N more: ...", `packages/cli/src/handoff/notices.ts`). Only the listed tasks are claimed (#210).

## Two carriers of one event (#398)

Since the delivery only mode, Tidegap's hooks can come from the plugin and from the user's settings (`tidegap delivery on`). Claude Code runs every matching hook of an event in parallel and keeps a plugin's copy apart from a settings copy, so with both on, two prompt hooks (or two waiters) start for one session. The claim was already once-only. That was not enough: each carrier prints before it claims, so both printed.

- **The lock decides who prints; the claim stays once-only.** `takeDeliveryLock` (`packages/cli/src/handoff/delivery-lock.ts`) takes `<sessions>/delivery/<session_id>.lock` from the read of the session's rows to the last claim. The prompt hook tries once and, without the lock, prints nothing and exits 0: it adds no wait to the prompt path. The waiter looks again at its next poll.
- **A stale rule by age alone lets a second holder in while the first still works.** The lock is stale when its pid is gone (a killed holder frees it at once) or after 10 s on the monotonic clock, the prompt hook's timeout. The first waiter held the lock across its stderr write and one claim and one mark-read per notice, and each ledger call may wait 5 s on a busy ledger. Two such calls passed 10 s, and a prompt hook could take the lock from a live waiter and print the same notice (#398 review, F8). The waiter now touches the lock before each ledger call, so no step between two touches can pass the stale age. Rule: when a lock has a stale age, the holder renews it more often than its slowest single step, not once per run.
- **Dead holders leave files.** A killed holder's lock is taken over at the session's next delivery, but a session that never delivers again keeps its file. The tick sweeps lock files older than 1 h through `tryFileLock`, so a live holder keeps its file (F9).
- **No lock folder is no reason to drop a notice.** When the folder cannot be made, delivery goes on unlocked; a double print is possible only then.
- **The claim is the last ledger write before the exit; nothing fallible follows it (#412, #413).** The first waiter claimed each task and marked it read in separate ledger calls, then read the ledger again and removed the wake marker before its exit 2. Each of those calls could wait 5 s on a busy ledger, and a kill in that span lost the notice. Now `claimDelivery` (`packages/core-ts/src/storage/sqlite.ts`) writes every claim and read mark of one delivery in one `BEGIN IMMEDIATE` transaction, after the print's write callback. The waiter and `queue notices` then only unlink the notice marker (when nothing is left), release the lock and exit. They do not close the store, and their connection runs no automatic WAL checkpoint (`walAutocheckpoint: false`), so no checkpoint runs inside or after the `COMMIT`. A lock release that throws after the commit is caught, so it cannot turn exit 2 into exit 0. Since #413 the Stop hook's shell runs only builtins (`case`, `printf`, `exit 2`) after the CLI exits. What stays is that instant: a kill there loses the notice, and `queue show <id>` keeps the outcome. `queue wait` claims in the same one transaction but takes no lock: a delivery of the same finish at the same moment shows it twice. The notice code lives only in the Node packages; `packages/core-py` only creates the index of the notice query, for schema parity.

Tests: `packages/cli/test/handoff-delivery-lock.test.ts` (a second run during the first prints and claims nothing; the waiter touches the lock before each ledger call; the sweep keeps a live holder's file) and `handoff-delivery-lock-process.test.ts` with real processes. The claim at the exit: `packages/core-ts/test/session-notices.test.ts` (`claimDelivery`: rollback when no deciding claim wins, partial wins, an empty call) and `packages/cli/test/handoff-claim-process.test.ts` (a deliverer killed while its claim waits for the ledger leaves the notice unclaimed).

## Why a pending claim buys nothing (#412)

Until #412 this note named the waiter's loss between its claim and its exit, and said a fix needed a two-phase claim: a pending row, confirmed by the hook. The plan for #412 weighed that form against the lock that already existed and dropped it. Only Claude Code sees the hook's exit. A confirm written by the waiter or by the hook's shell is one more ledger write before an exit that the writer cannot observe, so a kill between that confirm and the exit loses the notice as before. A confirm by the next hook run cannot tell an exit 2 from a kill, so it gives a duplicate after every delivery or a loss. The pending row would have added a new state, a liveness read in every notice reader, file writes in the hook scripts and a row that an older runtime reads as final. The delivery lock already is phase one (pid liveness, 10 s stale age), and one final transaction is phase two: no schema change, and fewer statements than before. Rule: when only the host observes the delivery, make the claim the last ledger write before the exit, and shrink what follows it to code that cannot fail or wait.

One more lesson from the same PR: the work changed when the wake file goes (a waking waiter now leaves it), and a sentence on the docs page still said the waiter removes it. The gate and docs-drift passed; the review caught it. When a unit changes when a file is removed or when a command waits, grep the docs pages for that file and that command.

## Why This Matters

Each mistake fails in silence: the ledger says "notified" and the session never saw the text. No test of the happy path finds it. A test must retry a task, run the hook past its deadline, or send an oversized input.

## When to Apply

- Any new delivery path for a notice. The Stop-hook waiter of #211 applies the same order: it claims only after its stderr write reached the hook's pipe (`wake-an-idle-session-from-a-stop-hook.md`).
- Any "seen" or "sent" event on a row whose id can finish again (a retry, a series occurrence).
- Any hook command that writes the ledger after it prints.

## Examples

```sql
-- One notified event per finish; a retry with a new completed_at is a new notice.
INSERT INTO task_events (task_id, at, kind, actor, details)
SELECT t.task_id, ?, 'notified', ?, json_set(?, '$.completed_at', t.completed_at)
  FROM tasks t
 WHERE t.task_id = ?
   AND NOT EXISTS (SELECT 1 FROM task_events n
                    WHERE n.task_id = t.task_id AND n.kind = 'notified'
                      AND json_extract(n.details, '$.completed_at') IS t.completed_at)
```

## Related

- `agent-hooks-for-scheduling-intents.md`: the hook script rules (POSIX `sh`, exit 0, input cap).
- `wake-an-idle-session-from-a-stop-hook.md`: the opt-in wake of an idle session (#211), the delivery path that does not wait for a prompt.
- `../logic-errors/compare-and-set-task-transitions.md`: insert-if-absent for derived rows.
- `../logic-errors/process-exit-cuts-piped-stdout.md`: the `queue wait` output cut that also lost a notice.
