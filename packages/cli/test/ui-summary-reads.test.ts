/**
 * `GET /api/summary` reads the rows it does not return as their times only:
 * its picks equal the 0.30.0 rule on whole rows (kept here as the reference),
 * on every stored time form, ties and a cursor on a tie included.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TaskStore, type TaskRecord, type TaskStatus } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SUMMARY_FINISHED_MAX, summaryParts } from "../src/ui/summary.js";

const NOW = Date.parse("2026-12-15T21:40:30.123Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** Every form a writer may have stored for a time `ms`, and values no reader can place. */
function forms(ms: number): (string | undefined)[] {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  const local = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  return [iso(ms), `${local}+00:00`, local, `${local}Z`, iso(ms - 2 * 3_600_000).replace("Z", "-02:00"), "not a date", "", undefined];
}

/** The 0.30.0 reading rule: whole rows of every status, sorted in JS. */
function reference(store: TaskStore, since?: number) {
  const upcoming = [...store.list({ status: "scheduled" }), ...store.list({ status: "queued" })]
    .filter((r) => r.scheduledFor && Number.isFinite(Date.parse(r.scheduledFor)))
    .sort((a, b) => Date.parse(a.scheduledFor!) - Date.parse(b.scheduledFor!));
  if (since === undefined) return { next: upcoming[0]?.taskId ?? null, pending: upcoming.map((r) => r.taskId), unread: store.countUnread(), finished: [] as string[] };
  const bound = { completedSince: iso(since - 86_400_000) };
  const after = [...store.list({ status: "completed", ...bound }), ...store.list({ status: "failed", ...bound })]
    .filter((r) => r.completedAt && Date.parse(r.completedAt) > since)
    .sort((a, b) => Date.parse(a.completedAt!) - Date.parse(b.completedAt!));
  const times = after.map((r) => Date.parse(r.completedAt!));
  let cut = times.length;
  if (times.length > SUMMARY_FINISHED_MAX) {
    cut = SUMMARY_FINISHED_MAX;
    while (cut > 0 && times[cut] === times[cut - 1]) cut--;
    if (cut === 0) for (cut = SUMMARY_FINISHED_MAX; cut < times.length && times[cut] === times[cut - 1]; ) cut++;
  }
  const finished = after.slice(0, cut).reverse();
  return { next: upcoming[0]?.taskId ?? null, pending: upcoming.map((r) => r.taskId), unread: store.countUnread(), finished: finished.map((r) => r.taskId) };
}

function picks(store: TaskStore, since?: number) {
  const { body, pending, finished } = summaryParts({ store, region: "FR", now: new Date(NOW), points: null, ...(since === undefined ? {} : { since: new Date(since) }) });
  return {
    next: (body.next_run as { task_id: string } | null)?.task_id ?? null,
    pending: pending.map((r) => r.taskId),
    unread: body.unread,
    finished: finished.map((r) => r.taskId),
  };
}

describe("summary reads", () => {
  let dir: string;
  let store: TaskStore;
  let n = 0;
  const add = (status: TaskStatus, extra: Partial<TaskRecord<unknown>>, enqueuedAt = iso(NOW - 3 * 3_600_000 + Math.floor(n / 3) * 1000)) =>
    store.upsert({ taskId: `t${String(n++).padStart(4, "0")}`, status, enqueuedAt, region: "FR", bodyJson: JSON.stringify({ type: "provider_call", provider: "anthropic", model: "m", prompt: "p" }), ...extra });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-summary-reads-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    n = 0;
    for (const offset of [-90 * MIN, -5 * MIN, 0, 30 * MIN, 30 * MIN, 2 * 3_600_000]) {
      for (const value of forms(NOW + offset)) {
        add("scheduled", value === undefined ? {} : { scheduledFor: value });
        add("queued", value === undefined ? {} : { scheduledFor: value, notBefore: value });
      }
    }
    // Finished rows: one minute apart, a four-way tie, every stored form, read and unread.
    for (let i = 0; i < 30; i++) add(i % 3 === 0 ? "failed" : "completed", { completedAt: iso(NOW - (40 - i) * MIN), error: i % 3 === 0 ? "boom" : undefined, readAt: i % 4 === 0 ? iso(NOW) : undefined });
    for (let i = 0; i < 4; i++) add(i % 2 ? "failed" : "completed", { completedAt: iso(NOW - 12 * MIN) });
    for (const value of forms(NOW - 20 * MIN)) add("completed", value === undefined ? {} : { completedAt: value });
    for (let i = 0; i < 24; i++) add("completed", { completedAt: iso(NOW - 3 * MIN) });
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("picks the next run, the pending rows, the counts and the finished rows the 0.30.0 rule picks", () => {
    const cursors = [undefined, NOW - 3_600_000, NOW - 41 * MIN, NOW - 12 * MIN, NOW - 13 * MIN, NOW - 20 * MIN, NOW - 3 * MIN, NOW - 4 * MIN, NOW, NOW - 86_400_000 * 3];
    for (const since of cursors) expect(picks(store, since), String(since && iso(since))).toEqual(reference(store, since));
  });

  it("reads the next run and the finished rows in the snapshot of the times read, whatever another process commits in between", () => {
    const since = NOW - 41 * MIN;
    const want = reference(store, since);
    const other = new TaskStore({ dbPath: join(dir, "queue.db") });
    const db = TaskStore.handleOf(store) as { prepare: (sql: string) => unknown };
    const prepare = db.prepare;
    let committed = false;
    // The first whole-row read by id: another connection deletes the next run and the newest finished row, and reopens another.
    db.prepare = function (this: unknown, sql: string) {
      if (!committed && /^SELECT \* FROM tasks WHERE task_id/.test(sql)) {
        committed = true;
        TaskStore.handleOf(other).prepare("DELETE FROM tasks WHERE task_id IN (?, ?)").run(want.next, want.finished[0]);
        TaskStore.handleOf(other).prepare("UPDATE tasks SET status = 'queued', completed_at = NULL WHERE task_id = ?").run(want.finished[1]);
      }
      return prepare.call(this, sql);
    };
    try {
      expect(picks(store, since)).toEqual(want);
      expect(committed).toBe(true);
    } finally {
      db.prepare = prepare;
      other.close();
    }
    // The next answer shows the commit.
    expect(picks(store, since)).toEqual(reference(store, since));
    expect(picks(store, since).next).not.toBe(want.next);
  });

  it("on an empty ledger too", () => {
    const empty = new TaskStore({ dbPath: join(dir, "empty.db") });
    for (const since of [undefined, NOW]) expect(picks(empty, since)).toEqual(reference(empty, since));
    empty.close();
  });
});
