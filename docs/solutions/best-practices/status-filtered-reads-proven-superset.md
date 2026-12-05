---
title: "Moving a filter from JS into SQL: prove the new read returns every row the old filter acted on, per sweep, with a mutation check"
date: 2026-12-05
category: best-practices
module: packages/core-ts/src/storage/sqlite.ts (listPersistedTasks, list, listResultFilesDue), packages/core-ts/src/quota.ts, packages/core-ts/src/handoff.ts, packages/core-py/src/tidegap/scheduler.py
problem_type: best_practice
component: database
severity: high
applies_when:
  - "A sweep or a read that loaded every row and filtered in JS gets a WHERE clause"
  - "Adding a time bound (completed_at >= x) to a ledger read"
  - "Asserting a query plan in a test with EXPLAIN QUERY PLAN"
tags: [sqlite, indexes, sweep, status-filter, superset, mutation-check, time-bound, iso-timestamps, explain-query-plan, better-sqlite3, node-sqlite]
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

## `EXPLAIN QUERY PLAN` in tests: bind every parameter

Tests that assert a plan (`packages/core-ts/test/storage-indexes.test.ts`) explain the store's real statements, which have parameters. `node:sqlite` on the newest Node explains a statement with unbound parameters; the `better-sqlite3` fallback driver throws "Too few parameter values were provided". The tests passed locally on the newest Node and failed in CI on the Node 20-24 legs. `nullParams(text)` binds NULL to every named and positional parameter; the plan does not depend on the values. Any helper that prepares a statement in a test runs under both drivers in CI, so bind all parameters.

## Related

- `shared-sqlite-ledger-migrations.md` (the indexes are created on open, in both cores)
- `measure-the-installed-product-before-optimizing.md`
- `../logic-errors/floating-jobs-occurrence-sweep.md`
