---
title: "A folder swap with a journal: a backup goes only after its replacement is proven, and the sentence says what is on disk"
date: 2026-12-25
category: logic-errors
module: packages/cli/src/update/runtime-swap.ts (swapIn, swapBack, repairSwap, settleOlder, undoSwap, recover), packages/cli/src/update/words.ts, packages/cli/src/update/app.ts (removeQuietly, prepareSwap), packages/cli/src/update/extension.ts
problem_type: logic_error
component: tooling
severity: high
applies_when:
  - "Code replaces a folder or file by renames and keeps the old one as a backup"
  - "A journal or marker file lets a later run repair a cut-off swap"
  - "A repair or undo prints a result line"
  - "Reviewing crash safety of any multi-step change on disk"
  - "A cleanup (a remove, a finally block) runs after the outcome of a run is decided"
tags: [atomic-swap, rename, journal, backup, crash-safety, repair, rollback, runtime-folder, update, cleanup, finally, outcome]
---

# A folder swap with a journal: the backup goes last

## Context

`tidegap update` for the runtime folder (#447) stages the new CLI as `cli.new`, self-tests it, then swaps it in by renames under the tick lock. A journal written before the first rename lets the next update, `--repair` or `--rollback` leave `runtime/cli` as one whole version after a crash at any point. The work unit shipped a crash-point table (5 update points, 5 rollback points) and it passed. Review still found three defects in the same file over two PRs (#447 round 2 listed them, #450 fixed them). Each defect was outside the table: it was in the order of a removal, or in the text of a result line.

## The three defects

1. **The old backup went before the journal.** `swapIn` removed the earlier `cli.prev` and only then wrote the journal and renamed. A swap that failed after that removal still repaired to the running version, but the backup of the version before it was gone, and `--rollback` had nothing to go back to.
2. **"Repaired" while the new version stayed.** An undo of a failed post-check that failed at its first rename left a rollback journal. A later repair read that journal, found a whole `cli`, kept it and printed "Repaired", with the version that does not start still in place. It needed two rename failures, so the crash table never reached it.
3. **A cut-off undo lost the earlier backup.** An undo that stopped after its swap back left the old version in `cli` and the failed version in `cli.prev`; `settleOlder` saw a `cli.prev` and deleted `cli.older`, the only copy of the earlier backup. A crash in the middle of removing the failed `cli.prev` lost it too, because the undo had already removed the journal.

## The rules now

- **A backup is removed only after its replacement is proven.** The update swap is `cli.prev -> cli.older, cli -> cli.prev, cli.new -> cli`, all after the journal is on disk. `cli.older` stays until the new `cli` passes its post-check (`settleOlder`). A swap that fails puts `cli.older` back as `cli.prev`.
- **The journal is written before the first rename and removed after the last removal.** `undoSwap` removes the failed version while the journal is still on disk, so a crash there repairs to the earlier backup. The journal goes only after that. A rollback journal with the old version in `cli` and a `cli.older` on disk tells `recover` that an undo was cut off: it drops the failed `cli.prev` and brings `cli.older` back.
- **The result line says what is on disk, not what the code meant to do.** The repair line is `Repaired an interrupted update: the runtime folder holds <version>.`, with the version read from the folder. When the swap back fails again, the repair prints `swapBackFailed` with the fix command and exits 1; it never prints "Repaired". The tests check that no output line matches `Repaired` in that case.
- **The repair reads the journal and the disk, then asks the code.** A journal of an update swap whose `cli` holds the new version gets the post-check that the crash cut off. A rollback journal whose `cli` still holds the version it was to replace runs the swap back when that version does not start.

## The method that found them

List every point where the process can die, including inside the undo and inside the repair, and for each point write two things: what is on disk, and what the next repair does with it. A crash-point table that only covers the main swap proves the main swap. The three defects sat in the undo path and in the order of a removal, so the table had to grow by the undo's own points (`packages/cli/test/update-runtime.test.ts`: "the earlier cli.prev while a swap is not safe", "a swap back that stopped before its first rename"). The same review step on a result line: read it next to the disk state of each point and ask whether it is still true.

## After the outcome is decided, a cleanup cannot change it (#455)

- **The wrong belief: a cleanup that throws is an error of the run.** In the first version of `tidegap update --app` and `--extension`, the removes of the backup before the earlier version (`.Tidegap.app.older`; for the extension, the temp folder that holds it) and of the temp folder ran after the swap and its proof, and a remove that threw made the run end "failed". The user read "failed" over an update that had finished: the new app ran, and the backup was in place. Review round 2 found it (P1).
- **The rule now.** Once the outcome is decided, nothing after it can change it. Removes after the outcome go through `removeQuietly` (`packages/cli/src/update/app.ts`: `settle`, `discard` and the temp folder in `finally`) or a `try` with an empty `catch` (`extension.ts`). A leftover sits in a folder the update owns, and the next update removes it: `prepareSwap` drops a leftover `.older` next to a backup, or makes it the backup again when there is none.
- **Where to look.** Any `finally`, any "settle" or "cleanup" step after the success line, any remove after a post-check. Ask of each: when it throws, what does the user read, and is that still true? The same holds the other way: a remove that the outcome depends on (a stale `.Tidegap.app.update` before the new bundle moves there) still fails the step, before anything is replaced.

## Related

- `../best-practices/replacing-an-app-bundle-from-a-downloaded-archive.md`: the app and extension swap, staged before the quit.
- `../best-practices/running-npm-to-update-the-cli.md`: the staging install and audit before the swap.
- `../best-practices/channels-one-step-connect-secrets-file-and-atomic-lock.md`: the lock rules the update lock reuses, and a two-syscall write that left an empty lock.
- `../best-practices/a-success-line-needs-the-receiving-side.md`: a success line is a claim about state.
