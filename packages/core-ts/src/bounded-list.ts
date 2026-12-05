/**
 * The bounded task list that `tidegap queue list` and the MCP
 * `check_queue_status` summary print: every open task and the newest
 * finished ones, in the ledger's own order, with the counts of everything
 * the filter matches. The reads cost the open rows plus `finishedShown`
 * rows and one `GROUP BY status`, whatever the size of the ledger.
 */

import type { TaskListFilter, TaskStore } from "./storage/sqlite.js";
import type { TaskRecord, TaskStatus } from "./types.js";

/** Finished tasks a bounded list shows by default. */
export const BOUNDED_LIST_FINISHED = 20;

const FINISHED_STATUSES: readonly TaskStatus[] = ["completed", "failed", "cancelled"];

export interface BoundedTaskList {
  /** The tasks shown, oldest first, in the order `TaskStore.list(filter)` returns them. */
  rows: TaskRecord<unknown>[];
  /** Every task the filter matches, per status (absent: none). */
  counts: Partial<Record<TaskStatus, number>>;
  /** Finished tasks the filter matches that `rows` leaves out (0: `rows` equals `list(filter)`). */
  omitted: number;
}

/**
 * The open tasks and the `finishedShown` newest finished tasks (by enqueue
 * time) that `filter` matches. With no more finished tasks than that,
 * `rows` is exactly `store.list(filter)`.
 */
export function boundedTaskList(
  store: TaskStore,
  filter: TaskListFilter = {},
  finishedShown: number = BOUNDED_LIST_FINISHED,
): BoundedTaskList {
  // One read transaction: the counts and the rows agree while a tick writes.
  return store.snapshot(() => boundedReads(store, filter, finishedShown));
}

function boundedReads(store: TaskStore, filter: TaskListFilter, finishedShown: number): BoundedTaskList {
  const counts = store.countByStatus(filter);
  const present = Object.keys(counts) as TaskStatus[];
  const finishedStatuses = present.filter((s) => FINISHED_STATUSES.includes(s));
  const openStatuses = present.filter((s) => !FINISHED_STATUSES.includes(s));
  const finished = finishedStatuses.reduce((n, s) => n + (counts[s] ?? 0), 0);
  if (finished <= finishedShown) return { rows: store.list(filter), counts, omitted: 0 };

  const open = openStatuses.length > 0 ? store.list({ ...filter, status: openStatuses }) : [];
  const newest = store.list({ ...filter, status: finishedStatuses, newestFirst: true, limit: finishedShown }).reverse();
  return { rows: inLedgerOrder(store, filter, open, newest), counts, omitted: finished - finishedShown };
}

/**
 * Merge two disjoint lists, each already in ledger order (enqueue time, then
 * insertion order), into ledger order. Enqueue times order them except
 * where a task of one list has the same enqueue time as a task of the
 * other; from the oldest such time on, the ledger's newest-first read
 * gives the insertion order.
 */
function inLedgerOrder(
  store: TaskStore,
  filter: TaskListFilter,
  a: TaskRecord<unknown>[],
  b: TaskRecord<unknown>[],
): TaskRecord<unknown>[] {
  const merged: TaskRecord<unknown>[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (j >= b.length || (i < a.length && a[i]!.enqueuedAt <= b[j]!.enqueuedAt)) merged.push(a[i++]!);
    else merged.push(b[j++]!);
  }
  const inB = new Set(b.map((r) => r.enqueuedAt));
  const tied = a.map((r) => r.enqueuedAt).filter((at) => inB.has(at));
  if (tied.length === 0) return merged;

  const tieAt = tied.reduce((min, at) => (at < min ? at : min));
  const shown = new Set(merged.map((r) => r.taskId));
  // The newest rows down to below `tieAt`: every row from `tieAt` on, in ledger order.
  let k = merged.filter((r) => r.enqueuedAt >= tieAt).length + 1;
  for (;;) {
    const prefix = store.list({ ...filter, newestFirst: true, limit: k });
    if (prefix.length < k || prefix[k - 1]!.enqueuedAt < tieAt) {
      const head = prefix.filter((r) => shown.has(r.taskId)).reverse();
      const inHead = new Set(head.map((r) => r.taskId));
      return [...merged.filter((r) => !inHead.has(r.taskId)), ...head];
    }
    k *= 2;
  }
}
