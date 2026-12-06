---
title: "Moving a filter from JS into SQL: prove the new read returns every row the old filter acted on, per sweep, with a mutation check"
date: 2026-12-05
last_updated: 2026-12-06
category: best-practices
module: packages/core-ts/src/storage/sqlite.ts (listPersistedTasks, list, listResultFilesDue), packages/core-ts/src/quota.ts, packages/core-ts/src/handoff.ts, packages/core-py/src/tidegap/scheduler.py
problem_type: best_practice
component: database
severity: high
applies_when:
  - "A sweep or a read that loaded every row and filtered in JS gets a WHERE clause"
  - "Adding a time bound (completed_at >= x) to a ledger read"
  - "Asserting a query plan in a test with EXPLAIN QUERY PLAN"
  - "Bounding a time column in SQL that JavaScript then reads with Date.parse"
tags: [sqlite, indexes, sweep, status-filter, superset, mutation-check, time-bound, iso-timestamps, explain-query-plan, better-sqlite3, node-sqlite, julianday, date-parse, fuzz, sql-widens-js-decides]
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

## `EXPLAIN QUERY PLAN` in tests: bind every parameter

Tests that assert a plan (`packages/core-ts/test/storage-indexes.test.ts`) explain the store's real statements, which have parameters. `node:sqlite` on the newest Node explains a statement with unbound parameters; the `better-sqlite3` fallback driver throws "Too few parameter values were provided". The tests passed locally on the newest Node and failed in CI on the Node 20-24 legs. `nullParams(text)` binds NULL to every named and positional parameter; the plan does not depend on the values. Any helper that prepares a statement in a test runs under both drivers in CI, so bind all parameters.

## Related

- `shared-sqlite-ledger-migrations.md` (the indexes are created on open, in both cores)
- `measure-the-installed-product-before-optimizing.md`
- `../logic-errors/floating-jobs-occurrence-sweep.md`
