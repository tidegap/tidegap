/**
 * The narrowed ledger reads act on the same rows as the full reads of
 * 0.29.1. Each test runs the new path and the 0.29.1 path (the full read,
 * then the same JS filter) on the same fixture, with one row in every
 * status, and compares what they act on.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { TaskStore, wakeTasksToCome } from "../src/index.js";
import type { TaskListFilter, TaskRecord, TaskStatus } from "../src/index.js";

const STATUSES: TaskStatus[] = ["queued", "scheduled", "running", "submitted", "completed", "failed", "cancelled"];
const FINISHED = new Set<TaskStatus>(["completed", "failed", "cancelled"]);

let dir: string;
const stores: TaskStore[] = [];

function openStore(name: string): TaskStore {
  const s = new TaskStore({ dbPath: join(dir, name) });
  stores.push(s);
  return s;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-sweep-bounds-"));
});
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("store reads (U5)", () => {
  function seed(store: TaskStore): void {
    let n = 0;
    for (const status of STATUSES) {
      for (const parent of [undefined, "p-1", "p-2"]) {
        for (const session of [undefined, "sess-a"]) {
          n++;
          store.upsert({
            taskId: `r${String(n).padStart(3, "0")}`,
            status,
            enqueuedAt: new Date(Date.UTC(2026, 10, 1, 0, n)).toISOString(),
            region: "FR",
            ...(FINISHED.has(status) ? { completedAt: new Date(Date.UTC(2026, 10, 1, 1, n)).toISOString() } : {}),
            ...(parent ? { parentTaskId: parent } : {}),
            ...(session ? { originSessionId: session } : {}),
          });
        }
      }
    }
  }

  const FILTERS: Array<[string, TaskListFilter, (r: TaskRecord<unknown>) => boolean]> = [
    ["none", {}, () => true],
    ["one status", { status: "completed" }, (r) => r.status === "completed"],
    ["open statuses", { status: ["queued", "scheduled"] }, (r) => r.status === "queued" || r.status === "scheduled"],
    ["unread", { unread: true }, (r) => (r.status === "completed" || r.status === "failed") && r.readAt === undefined],
    ["parent", { parentTaskId: "p-1" }, (r) => r.parentTaskId === "p-1"],
    ["session", { originSessionId: "sess-a" }, (r) => r.originSessionId === "sess-a"],
    [
      "finished since",
      { completedSince: "2026-11-01T01:30:00.000Z" },
      (r) => r.completedAt !== undefined && r.completedAt >= "2026-11-01T01:30:00.000Z",
    ],
    ["parent and status", { parentTaskId: "p-2", status: "failed" }, (r) => r.parentTaskId === "p-2" && r.status === "failed"],
  ];

  it("list with each filter equals list() then the same filter in JS", () => {
    const store = openStore("q.db");
    seed(store);
    const all = store.list();
    expect(all).toHaveLength(STATUSES.length * 6);
    for (const [label, filter, keep] of FILTERS) {
      expect(store.list(filter).map((r) => r.taskId), label).toEqual(all.filter(keep).map((r) => r.taskId));
    }
  });

  it("countByStatus with each filter equals counting list() per status", () => {
    const store = openStore("q.db");
    seed(store);
    const all = store.list();
    for (const [label, filter, keep] of FILTERS) {
      const expected: Partial<Record<TaskStatus, number>> = {};
      for (const r of all.filter(keep)) expected[r.status] = (expected[r.status] ?? 0) + 1;
      expect(store.countByStatus(filter), label).toEqual(expected);
    }
  });
});

describe("waiter check bound (U5)", () => {
  const NOW = new Date("2026-11-20T12:00:00.000Z");
  const EDGE = NOW.getTime() - 7 * 86_400_000;

  function body(session: string): string {
    return JSON.stringify({
      type: "provider_call",
      provider: "anthropic",
      model: "m",
      prompt: "p",
      origin: { agent: "claude-code", via: "hook" },
      handoff: { resultPath: `/tmp/out-${session}.md`, wake: true },
    });
  }

  /** One row per status, session and finish time around the 7-day edge, plus foreign ISO forms. */
  function seed(store: TaskStore): void {
    const finishes: Array<[string, string]> = [
      ["inside", new Date(EDGE + 1).toISOString()],
      ["at edge", new Date(EDGE).toISOString()],
      ["just outside", new Date(EDGE - 1).toISOString()],
      ["day outside", new Date(EDGE - 86_400_000).toISOString()],
      ["recent", new Date(NOW.getTime() - 3_600_000).toISOString()],
      ["offset form", "2026-11-13T14:00:00+02:00"], // = EDGE exactly, another ISO form
      ["no millis", new Date(EDGE + 1000).toISOString().replace(".000Z", "Z")],
    ];
    let n = 0;
    for (const session of ["sess-a", "sess-b"]) {
      for (const status of STATUSES) {
        for (const [, completedAt] of finishes) {
          n++;
          store.upsert({
            taskId: `w${String(n).padStart(3, "0")}`,
            status,
            enqueuedAt: new Date(EDGE - 30 * 86_400_000 + n * 1000).toISOString(),
            region: "FR",
            originSessionId: session,
            bodyJson: body(session),
            ...(FINISHED.has(status) ? { completedAt } : {}),
          });
        }
      }
    }
    // A completed row with no finish time.
    store.upsert({ taskId: "w-null", status: "completed", enqueuedAt: "2026-11-01T00:00:00.000Z", region: "FR", originSessionId: "sess-a", bodyJson: body("sess-a") });
  }

  it("wakeTasksToCome returns the same records as the unbounded 0.29.1 read, for one session and for all", () => {
    const store = openStore("q.db");
    seed(store);
    const unbounded = TaskStore.prototype.listResultFilesDue.bind(store);
    const calls: Array<{ completedSince?: string }> = [];
    const bounded = store.listResultFilesDue.bind(store);
    for (const session of ["sess-a", "sess-b", undefined]) {
      store.listResultFilesDue = (opts = {}) => {
        calls.push(opts);
        return bounded(opts);
      };
      const now = wakeTasksToCome(store, session, NOW).map((r) => r.taskId);
      store.listResultFilesDue = () => unbounded();
      const old = wakeTasksToCome(store, session, NOW).map((r) => r.taskId);
      expect(now, String(session)).toEqual(old);
      expect(now.length, String(session)).toBeGreaterThan(0);
    }
    // The new path did bound the read.
    expect(calls.every((c) => c.completedSince !== undefined)).toBe(true);
    // The bounded read itself drops rows (it is a real bound, not a no-op).
    const since = calls[0]!.completedSince!;
    expect(bounded({ completedSince: since }).length).toBeLessThan(unbounded().length);
  });
});
