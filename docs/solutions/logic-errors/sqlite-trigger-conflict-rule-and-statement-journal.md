---
title: "SQLite triggers on a shared ledger: the body runs under the firing statement's conflict rule, and any trigger makes writes keep a statement journal (temp_store); set busy_timeout before WAL"
date: 2026-12-06
category: logic-errors
module: packages/core-ts/src/storage/sqlite.ts (changeCountTriggers, TaskStore open), packages/core-py/src/tidegap/scheduler.py (_TaskStore open)
problem_type: logic_error
component: database
severity: high
applies_when:
  - "Adding a trigger to a table that older CLIs, the other core or hand-written SQL also write"
  - "A trigger body writes another table (a counter, an audit row, a meta key)"
  - "Write cost rises after a schema change that added no index"
  - "Two processes can open a ledger file that does not exist yet"
tags: [sqlite, trigger, conflict-clause, upsert, insert-or-ignore, insert-or-replace, statement-journal, temp-store, busy-timeout, wal, change-counter, core-ts, core-py]
---

# SQLite triggers on a shared ledger

## Context

PR #345 (batch 46 wave 2) added a ledger change counter: nine triggers, one per insert, update and delete on `tasks`, `task_events` and `jobs`, add one to the meta key `ledger_change_count`. Readers (the page server, the waiter, the tick's housekeeping) skip a read while the counter has not moved. Every writer moves it, including older CLIs and the Python core, because the trigger lives in the file, not in the code. The plan's trigger body was wrong, and the triggers had a write cost the plan did not expect.

## 1. A trigger body runs under the conflict rule of the statement that fired it

The plan's body was `INSERT OR REPLACE INTO meta (key, value) VALUES ('ledger_change_count', COALESCE((SELECT …), 0) + 1)`. SQLite runs a trigger body under the conflict policy of the statement that fired it, so the body's own `OR REPLACE` cannot be relied on:

- **In an upsert** (`INSERT … ON CONFLICT DO UPDATE`, which is every `TaskStore.upsert` of an existing row), the body's insert into `meta` failed with `UNIQUE constraint failed: meta.key`. Every older CLI's write of an existing task would have failed on a migrated ledger.
- **In `INSERT OR IGNORE`**, the body's insert was silently skipped: the counter lost the increment, and a reader skipped a change it had to see.

The fix is a body that can never meet a conflict, so the outer rule does not matter:

```sql
UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'ledger_change_count';
INSERT INTO meta (key, value) SELECT 'ledger_change_count', 1
  WHERE NOT EXISTS (SELECT 1 FROM meta WHERE key = 'ledger_change_count');
```

It is identical in both cores. `storage-change-count.test.ts` fires each trigger from an upsert, `OR IGNORE`, `OR REPLACE`, `OR FAIL`, `OR ROLLBACK` and `UPDATE OR …`, and from a hand-written statement on another connection (an older writer). The real 0.29.1, 0.30.0 and 0.31.0 CLIs also ran their writes on a migrated ledger in an isolated HOME (not committed, it needs the registry).

**Rule:** a trigger body on a table that others write must not depend on a conflict clause. Write it as `UPDATE` plus `INSERT … WHERE NOT EXISTS`, and test it under every conflict clause the writers use.

## 2. Any trigger makes a write keep a statement journal; keep it in memory

With the triggers, one `queue add` (an upsert plus an event) went from 0.127 ms to 0.310 ms, and `cancel --all` of 10,000 tasks from 1.42 s to 4.66 s. The trigger bodies were not the cost. A table with a trigger makes each write inside a transaction keep a statement journal (so SQLite can undo that one statement). SQLite writes that journal to a temp file once it passes 64 KiB, about 50 µs per statement on this machine.

`PRAGMA temp_store = MEMORY` on every open (both cores) keeps it in memory, about 5 µs: `queue add` 0.143 ms, `cancel --all` 1.62 s. Tidegap uses no temp tables and no `VACUUM`. The cost: a sort that no index serves now also uses memory, not a temp file (one hook read rose from 122.5 to 133 MB peak RSS until a later PR replaced that read).

**Rule:** after adding a trigger, measure the write cost per statement, not only the read gain. A rise with no new index points at the statement journal.

## 3. Set `busy_timeout` before switching a new file to WAL

The same review found a bug that was already on main: the TS store ran `PRAGMA journal_mode = WAL` before `PRAGMA busy_timeout`. Switching a new (not yet WAL) file to WAL needs a lock. With no timeout set, the second of two processes opening a new ledger at once failed at once with `database is locked`. The TS store now sets `busy_timeout` first (`sqlite.ts`, the open path), and the Python core uses the same order. A two-opener test fails with the old order.

## Related

- `../best-practices/shared-sqlite-ledger-migrations.md` (migrations run in two cores and two processes)
- `../best-practices/status-filtered-reads-proven-superset.md` (the narrow reads the counter serves)
- `compare-and-set-task-transitions.md`
