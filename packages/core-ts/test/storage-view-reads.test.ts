/**
 * The reads the page server's views add to the store (redesign KTD5): each
 * returns what the full read returns for the fields its caller reads, on a
 * ledger with every status, read and unread rows, titled and untitled rows,
 * empty and missing errors, job runs and ties on enqueue time.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { displayTitle, TaskStore } from "../src/index.js";
import type { TaskRecord, TaskStatus } from "../src/index.js";

const STATUSES: TaskStatus[] = ["queued", "scheduled", "running", "submitted", "completed", "failed", "cancelled"];
const ERRORS = [undefined, "", "boom", "first line\nsecond line", "  \n  spaced"];

describe("listUnreadFailures", () => {
  let dir: string;
  let store: TaskStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-reads-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    for (let i = 0; i < 140; i++) {
      const status = STATUSES[i % STATUSES.length]!;
      const finished = status === "completed" || status === "failed" || status === "cancelled";
      store.upsert({
        taskId: `t-${i}`,
        status,
        // Every third row ties with the one before.
        enqueuedAt: new Date(Date.UTC(2026, 11, 1) + Math.floor(i / 3) * 60_000).toISOString(),
        region: "FR",
        ...(i % 4 === 0 ? {} : { title: `title ${i}` }),
        bodyJson: i % 9 === 0 ? "not json" : JSON.stringify({ type: "provider_call", provider: "anthropic", model: "m", prompt: `prompt ${i}`, result: "x".repeat(500) }),
        error: status === "failed" ? ERRORS[i % ERRORS.length] : undefined,
        completedAt: finished && i % 11 !== 0 ? new Date(Date.UTC(2026, 11, 2) + i * 60_000).toISOString() : undefined,
        readAt: finished && i % 5 === 0 ? new Date(Date.UTC(2026, 11, 3)).toISOString() : undefined,
        jobId: i % 6 === 0 ? `job-${i % 2}` : undefined,
      });
    }
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const fields = (r: TaskRecord<unknown>) => ({
    taskId: r.taskId,
    status: r.status,
    enqueuedAt: r.enqueuedAt,
    region: r.region,
    title: displayTitle(r) ?? null,
    error: r.error ?? null,
    completedAt: r.completedAt ?? null,
    jobId: r.jobId ?? null,
  });

  it("returns the unread failed rows of the full read, in its order, with the fields the groups read", () => {
    const full = store.list({ status: "failed", unread: true });
    expect(full.length).toBeGreaterThan(5);
    expect(store.listUnreadFailures().map(fields)).toEqual(full.map(fields));
  });

  it("with a limit returns the last rows of the full read, in its order, tied times included", () => {
    const full = store.list({ status: "failed", unread: true });
    for (const limit of [0, 1, 2, 5, full.length, full.length + 3]) {
      expect(store.listUnreadFailures(limit).map(fields)).toEqual(full.slice(Math.max(0, full.length - limit)).map(fields));
    }
  });

  it("reads the body only for a row without a title", () => {
    for (const r of store.listUnreadFailures()) expect([r.taskId, r.bodyJson !== undefined]).toEqual([r.taskId, r.title === undefined && store.get(r.taskId)!.bodyJson !== undefined]);
  });

  it("follows a read marker set or cleared", () => {
    const first = store.listUnreadFailures()[0]!;
    store.markRead(first.taskId);
    expect(store.listUnreadFailures().map((r) => r.taskId)).not.toContain(first.taskId);
    store.markUnread(first.taskId);
    expect(store.listUnreadFailures().map((r) => r.taskId)).toContain(first.taskId);
    expect(store.listUnreadFailures().length).toBe(store.countUnread({ status: "failed" }));
  });
});

describe("the Agenda's reads", () => {
  let dir: string;
  let store: TaskStore;
  const NOW = Date.UTC(2026, 11, 5, 10, 40);
  const iso = (ms: number) => new Date(ms).toISOString();
  // Planned times around now: none, odd forms, ties, past and future.
  const TIMES: (string | undefined)[] = [
    undefined,
    iso(NOW - 3_600_000),
    iso(NOW),
    iso(NOW + 30_000),
    iso(NOW + 3_600_000),
    iso(NOW + 3_600_000),
    iso(NOW + 86_400_000),
    "2026-12-05T12:40:00+01:00",
    "2026-12-06T09:00:00",
    "not a time",
  ];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-reads-agenda-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    for (let i = 0; i < 120; i++) {
      const status = STATUSES[i % STATUSES.length]!;
      const finished = status === "completed" || status === "failed" || status === "cancelled";
      store.upsert({
        taskId: `t-${String(i).padStart(3, "0")}`,
        status,
        enqueuedAt: iso(Date.UTC(2026, 11, 1) + Math.floor(i / 3) * 60_000),
        region: "FR",
        title: `title ${i}`,
        scheduledFor: TIMES[i % TIMES.length],
        // Every fourth finish ties with the one before; some have none.
        completedAt: finished && i % 13 !== 0 ? iso(Date.UTC(2026, 11, 2) + Math.floor(i / 4) * 60_000) : undefined,
        readAt: finished && i % 5 === 0 ? iso(Date.UTC(2026, 11, 3)) : undefined,
      });
    }
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const ids = (rows: TaskRecord<unknown>[]) => rows.map((r) => r.taskId).sort();

  it("listWaitingAfter and the due read hold every waiting row exactly once", () => {
    const after = iso(NOW);
    const due = store.list({ status: ["queued", "scheduled"], scheduledBy: after });
    const rest = store.listWaitingAfter(after, { limit: 1000 });
    const all = store.list({ status: ["queued", "scheduled"] });
    expect([...ids(due), ...ids(rest)].sort()).toEqual(ids(all));
    expect(new Set([...ids(due), ...ids(rest)]).size).toBe(all.length);
    // A row the due read leaves out has no time or a time after now.
    for (const r of rest) expect(r.scheduledFor === undefined || !(Date.parse(r.scheduledFor) <= NOW)).toBe(true);
  });

  it("pages listWaitingAfter by cursor without a gap or a repeat, ties included", () => {
    const after = iso(NOW);
    const whole = store.listWaitingAfter(after, { limit: 1000 });
    const paged: TaskRecord<unknown>[] = [];
    let cursor: { at: string; id: string } | undefined;
    for (;;) {
      const page = store.listWaitingAfter(after, { limit: 3, ...(cursor ? { cursor } : {}) });
      paged.push(...page);
      if (page.length < 3) break;
      const last = page[page.length - 1]!;
      cursor = { at: last.scheduledFor ?? "", id: last.taskId };
    }
    expect(paged.map((r) => r.taskId)).toEqual(whole.map((r) => r.taskId));
  });

  it("countWaitingAfter counts what listWaitingAfter holds, per planned time", () => {
    const after = iso(NOW);
    const rows = store.listWaitingAfter(after, { limit: 1000 });
    const expected = new Map<string | null, number>();
    for (const r of rows) expected.set(r.scheduledFor ?? null, (expected.get(r.scheduledFor ?? null) ?? 0) + 1);
    const counted = new Map(store.countWaitingAfter(after).map((c) => [c.at, c.count]));
    expect(counted).toEqual(expected);
  });

  it("listUnreadCompleted pages the unread completed rows newest first without a gap", () => {
    const full = store.list({ status: "completed", unread: true });
    const paged: TaskRecord<unknown>[] = [];
    let before: { at: string; id: string } | undefined;
    for (;;) {
      const page = store.listUnreadCompleted({ limit: 2, ...(before ? { before } : {}) });
      paged.push(...page);
      if (page.length < 2) break;
      const last = page[page.length - 1]!;
      before = { at: last.completedAt ?? "", id: last.taskId };
    }
    expect(ids(paged)).toEqual(ids(full));
    expect(paged.length).toBe(store.countUnread({ status: "completed" }));
    const finish = paged.map((r) => r.completedAt ?? "");
    expect(finish).toEqual([...finish].sort().reverse());
  });

  it("unreadCompletedIds lists the ids of listUnreadCompleted's rows, in its order", () => {
    for (const limit of [0, 1, 3, 1000]) {
      expect(store.unreadCompletedIds(limit)).toEqual(store.listUnreadCompleted({ limit }).map((r) => r.taskId));
    }
  });

  it("getMany returns the rows get returns, in the order asked, unknown ids left out", () => {
    const want = ["t-007", "missing", "t-001", "t-007", "t-100"];
    expect(store.getMany(want)).toEqual(["t-007", "t-001", "t-100"].map((id) => store.get(id)));
    expect(store.getMany([])).toEqual([]);
  });
});
