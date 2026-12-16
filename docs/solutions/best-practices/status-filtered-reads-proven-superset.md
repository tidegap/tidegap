---
title: "Moving a filter from JS into SQL: prove the new read returns every row the old filter acted on, per sweep, with a mutation check"
date: 2026-12-05
last_updated: 2026-12-15
category: best-practices
module: packages/core-ts/src/storage/sqlite.ts (listPersistedTasks, list, listResultFilesDue, snapshot), packages/core-ts/src/storage/view-reads.ts, packages/cli/src/ui/summary.ts, packages/core-ts/src/quota.ts, packages/core-ts/src/handoff.ts, packages/core-py/src/tidegap/scheduler.py
problem_type: best_practice
component: database
severity: high
applies_when:
  - "A sweep or a read that loaded every row and filtered in JS gets a WHERE clause"
  - "Adding a time bound (completed_at >= x) to a ledger read"
  - "Asserting a query plan in a test with EXPLAIN QUERY PLAN"
  - "Bounding a time column in SQL that JavaScript then reads with Date.parse"
  - "Splitting one read into a narrow read plus reads by id, or any answer built from several reads"
  - "Proving a read optimisation leaves every response body unchanged"
tags: [sqlite, indexes, sweep, status-filter, superset, mutation-check, time-bound, iso-timestamps, explain-query-plan, better-sqlite3, node-sqlite, julianday, date-parse, fuzz, sql-widens-js-decides, read-transaction, snapshot, byte-identical, reference-rule]
---

# A status-filtered read must be proven a superset

## Context

PR #330 narrowed the idle tick's reads: `sweepQuotaDeadlines`, `replanSweep`, the carbon-budget status and alert, and the waiter's due-result check read every row and filtered in JS. Each now passes a status (and for some a time) filter to SQL and keeps its JS filter unchanged, so the SQL can only drop rows the JS dropped. The risk is a row the old code acted on that the new SQL no longer returns: a sweep that silently stops acting on it. Nothing fails; a task just never moves.

## Rules

- **Per changed read, name the statuses the old JS filter acted on, and show the SQL filter is the same set.** Write it as a table in the PR (old read, JS filter, statuses acted on, new SQL, why the sets are equal). One example: the quota sweep acts on `queued` and `scheduled` rows whose deadline kind is `quota_reset`. `rowToRecord` reads `quota_reset` only from the stored value `'quota_reset'` (NULL and anything else read as `absolute`), so `deadline_kind = 'quota_reset'` in SQL is the same predicate.
- **One test per sweep with one row in every status,** and every stored shape the JS reads (here NULL, `absolute` and `quota_reset` deadline kinds, pinned, planned and job rows). The test compares the narrowed sweep with the full read plus the same JS filter (the 0.29.1 path) and requires the same writes and messages (`packages/core-ts/test/sweep-bounds.test.ts`).
- **Mutation check.** Change the SQL filter to a wrong one (drop a status) in a throwaway copy and see the test fail. A superset test that passes with a wrong filter proves nothing.
- **A time bound needs a slack with a stated reason.** The budget read bounds `completed_at >= windowStart - 1 day`, although the JS filters on the receipt's `ranAt`. A run's `ranAt` is taken before its row completes, so `completed_at >= ranAt` normally; the day of slack covers a clock stepped back between the two and an ISO form with an offset. The waiter check keeps its 7-day JS filter and reads 8 days in SQL for the same reason. Write the reason in the code comment and the PR.
- **Check the stored form before you compare strings.** SQLite compares the `completed_at` text, not instants. A string bound is a time bound only when every writer stores the same ISO form. Both cores write `toISOString()` form (`...Z`, milliseconds), so text order equals time order. Check both cores' writers before relying on it, and test a row stored in another form (`+00:00`).
- **A new index can reorder ties.** With a status filter SQLite can walk a different index, and rows with the same `enqueued_at` came back in another order. `list()` now breaks ties by `rowid`, the order the full scan returned.

## A time bound in SQL: SQL widens, JavaScript decides (#347)

Wave 2 narrowed the tick's due sweep (`scheduled_for`) and Batch step (`deadline`) with a SQL time bound (`TaskListFilter.scheduledBy`, `deadlineAfter`). The JavaScript that decides (`isDue`, `isBatchCandidate`, both on `Date.parse`) stayed unchanged. The trap: **SQLite's `julianday` reads time strings that `Date.parse` does not, and the reverse.** A SQL bound alone changes which rows count, because a row SQLite places beyond the bound is dropped even when JavaScript would have read it as due (or would have read nothing, and the old code still visited it).

The rule in `sqlite.ts` (the filter comment and the bound builder near the `julianday` clause):

- A row is left out only when its value is a **strict ISO time** and `julianday` places it beyond the bound by more than a slack. Strict means: starts `YYYY-MM-DDTHH:MM`, hours 00-23, minutes and seconds 00-59, and no character outside `0-9 T Z : . + -`.
- Slack: one minute when the value names its zone (`Z`, `±HH:MM`); one day when it names none, because `Date.parse` reads it as local time and offsets run from -12:00 to +14:00.
- NULL is left out (JavaScript drops it too). Empty, unparseable and every other form stay in, and JavaScript decides.

Each part of the strict pattern came from a form found to differ:
- SQLite reads forms with spaces that `Date.parse` rejects (`"…00Z "`, `"… Z"`): the character class.
- Review found `2099-01-01T`, a date glued to a time, and `TT`: the `THH:MM` start.
- CI on Node 20 found that the SQLite inside better-sqlite3 there (3.49) reads `24:30` as a time and `Date.parse` does not: the hour and minute ranges. A local run on a newer SQLite would never have shown it.

How it was proven: a grammar of 47,664 forms plus 400,000 mutations in five zones (SQLite 3.53/3.54), and 207,000 mutations on SQLite 3.49 and 3.54 in three zones. Before the strict pattern the fuzz found 1,917 rows the narrow read dropped that JavaScript acted on; after it, 0. The fuzz ran during the review and is not in CI. The committed differential in `storage-narrow-reads.test.ts` and `sweep-bounds.test.ts` runs 14 stored forms × 14 offsets around each bound plus odd values, in six or seven zones, and a mutation of each part of the pattern fails it.

**Rule:** a SQL time bound may only drop a row whose stored text both engines read the same way. Fuzz the stored forms against both parsers, on every SQLite version CI runs (each driver brings its own), before trusting the bound. Equality and NULL checks (`not_before` in the re-plan read) need none of this.

## One answer from several reads: one read transaction, and byte-identical bodies (#395)

#395 split the summary's whole-row reads (`GET /api/summary`, the Mac app's and the extension's poll) into a read of times only (`listTaskTimes`, `getTaskTimes`) plus whole-row reads by id for the few rows it returns. At 20k rows the row bytes went from 2,159,086 to 453,999.

**The defect the review found (P1):** the times read and the reads by id were separate statements. Another process (the tick, the CLI) can commit between them. A row deleted or reopened in between gave a `next_run` of null while other runs waited, a finished row missing from the list, or a cursor that fell back and repeated notices. The old code read whole rows in each statement, so each statement was consistent on its own; splitting one read into two made the gap.

**Rule:** reads that make one answer run in one read transaction. `TaskStore.snapshot(fn)` (`packages/core-ts/src/storage/sqlite.ts`) runs `fn` inside `BEGIN … COMMIT`, which takes no write lock; inside a write transaction it just runs `fn`. `summary.ts` wraps all its reads in it. Cost: two statements, no rows.

**How the change was proven byte-identical:**

1. Record the response bodies of main first, through the API handler with a fixed clock, then the bodies of the change, and compare bytes: 898 cases. They cover 0 / 1k / 20k ledgers, every stored time form (canonical, offset, local, invalid, empty, missing), cursors (none, in the past, on a 4-way tie, in the future), several zones, unreadable rows, a 0.29.1 ledger (newer indexes absent) and a locked ledger. The first 796 cases had none of the last three; the review added 102 cases for them.
2. Keep the old rule in the test as the reference. `packages/cli/test/ui-summary-reads.test.ts` holds the 0.30.0 reading rule on whole rows and compares the new picks with it at 10 cursors, ties and every stored form included. A second case commits from another connection between the times read and the read by id and still requires the reference answer.
3. Break each rule once and see a test fail: the read transaction, the scheduled-before-queued tie order, a last-wins tie, the one-day slack, `>=` to `>` in the finished bound, the `rowid` tie order, the planned filter, `>` to `>=` after the cursor. The core parity test passed a `rowid DESC` mutation until it tied on enqueue time within one status.
4. An order nobody reads is still an order. The new read returned pending rows in list order, not time order; only the late count read it. The review restored the old order (parse each time once, stable sort), so no later reader meets a changed order.

## `EXPLAIN QUERY PLAN` in tests: bind every parameter

Tests that assert a plan (`packages/core-ts/test/storage-indexes.test.ts`) explain the store's real statements, which have parameters. `node:sqlite` on the newest Node explains a statement with unbound parameters; the `better-sqlite3` fallback driver throws "Too few parameter values were provided". The tests passed locally on the newest Node and failed in CI on the Node 20-24 legs. `nullParams(text)` binds NULL to every named and positional parameter; the plan does not depend on the values. Any helper that prepares a statement in a test runs under both drivers in CI, so bind all parameters.

## Related

- `shared-sqlite-ledger-migrations.md` (the indexes are created on open, in both cores)
- `measure-the-installed-product-before-optimizing.md`
- `../logic-errors/floating-jobs-occurrence-sweep.md`
