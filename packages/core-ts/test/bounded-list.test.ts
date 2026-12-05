/**
 * The bounded list shows exactly the open tasks and the newest finished
 * tasks of the full list, in the full list's order (enqueue time, then
 * insertion order), with the counts of the full list.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { BOUNDED_LIST_FINISHED, boundedTaskList } from "../src/bounded-list.js";
import { TaskStore } from "../src/index.js";
import type { TaskListFilter, TaskRecord, TaskStatus } from "../src/index.js";

const STATUSES: TaskStatus[] = ["queued", "scheduled", "running", "submitted", "completed", "failed", "cancelled"];
const FINISHED = new Set<TaskStatus>(["completed", "failed", "cancelled"]);

let dir: string;
let store: TaskStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-bounded-list-"));
  store = new TaskStore({ dbPath: join(dir, "q.db") });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** What the bounded list must show: the full list, minus the finished tasks older than the newest `n`. */
function expected(filter: TaskListFilter, n: number): { ids: string[]; omitted: number } {
  const all = store.list(filter);
  const finished = all.filter((r) => FINISHED.has(r.status));
  const newest = new Set(finished.slice(Math.max(0, finished.length - n)).map((r) => r.taskId));
  return {
    ids: all.filter((r) => !FINISHED.has(r.status) || newest.has(r.taskId)).map((r) => r.taskId),
    omitted: Math.max(0, finished.length - n),
  };
}

function counted(filter: TaskListFilter): Partial<Record<TaskStatus, number>> {
  const out: Partial<Record<TaskStatus, number>> = {};
  for (const r of store.list(filter)) out[r.status] = (out[r.status] ?? 0) + 1;
  return out;
}

/**
 * `count` tasks whose ids do not follow insertion order, `distinctTimes`
 * enqueue times shared between them (so open and finished tasks tie).
 */
function seed(count: number, distinctTimes: number): void {
  for (let i = 0; i < count; i++) {
    const status = STATUSES[(i * 5) % STATUSES.length]!;
    const record: TaskRecord<unknown> = {
      taskId: `t-${String((i * 37) % 1000).padStart(3, "0")}-${i}`,
      status,
      enqueuedAt: new Date(Date.UTC(2026, 10, 1, 0, Math.floor((i * distinctTimes) / count))).toISOString(),
      region: "FR",
      ...(FINISHED.has(status) ? { completedAt: new Date(Date.UTC(2026, 10, 2, 0, i)).toISOString() } : {}),
      ...(i % 3 === 0 ? { originSessionId: "sess-a" } : {}),
      ...(i % 4 === 0 ? { readAt: "2026-11-03T00:00:00.000Z" } : {}),
    };
    store.upsert(record);
  }
}

const FILTERS: Array<[string, TaskListFilter]> = [
  ["none", {}],
  ["one finished status", { status: "completed" }],
  ["one open status", { status: "scheduled" }],
  ["open and finished statuses", { status: ["queued", "failed"] }],
  ["unread", { unread: true }],
  ["session", { originSessionId: "sess-a" }],
];

describe("boundedTaskList", () => {
  for (const [shape, times] of [
    ["distinct enqueue times", 1000],
    ["same-millisecond ties", 7],
    ["one enqueue time for every task", 1],
  ] as const) {
    it(`shows the open tasks and the newest finished ones in ledger order (${shape})`, () => {
      seed(120, times);
      for (const [label, filter] of FILTERS) {
        for (const n of [0, 3, BOUNDED_LIST_FINISHED]) {
          const got = boundedTaskList(store, filter, n);
          const want = expected(filter, n);
          expect(got.rows.map((r) => r.taskId), `${label}, ${n}`).toEqual(want.ids);
          expect(got.omitted, `${label}, ${n}`).toBe(want.omitted);
          expect(got.counts, label).toEqual(counted(filter));
        }
      }
    });
  }

  it("returns the full list when nothing is left out", () => {
    seed(30, 30);
    const full = store.list();
    const finished = full.filter((r) => FINISHED.has(r.status)).length;
    const got = boundedTaskList(store, {}, finished);
    expect(got.omitted).toBe(0);
    expect(got.rows).toEqual(full);
  });

  it("reads the counts and the rows in one snapshot while another connection writes", () => {
    seed(120, 1000);
    const want = expected({}, 3);
    const wantCounts = counted({});
    const writer = new TaskStore({ dbPath: join(dir, "q.db") });
    const open = store.list({ status: "scheduled" })[0]!;
    const list = store.list.bind(store);
    let wrote = false;
    store.list = (filter) => {
      if (!wrote) {
        wrote = true;
        // A tick in another process finishes an open task and records a new one.
        writer.upsert({ ...open, status: "completed", completedAt: "2026-11-04T00:00:00.000Z" });
        writer.upsert({ taskId: "t-new", status: "completed", enqueuedAt: "2026-11-04T00:00:00.000Z", region: "FR" });
      }
      return list(filter);
    };
    try {
      const got = boundedTaskList(store, {}, 3);
      expect(wrote).toBe(true);
      expect(got.rows.map((r) => r.taskId)).toEqual(want.ids);
      expect(got.omitted).toBe(want.omitted);
      expect(got.counts).toEqual(wantCounts);
      // The next read sees the writes.
      expect(list({ status: "scheduled" }).map((r) => r.taskId)).not.toContain(open.taskId);
    } finally {
      writer.close();
    }
  });

  it("an empty ledger gives no rows and no counts", () => {
    expect(boundedTaskList(store)).toEqual({ rows: [], counts: {}, omitted: 0 });
  });
});
