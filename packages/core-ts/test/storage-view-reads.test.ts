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
