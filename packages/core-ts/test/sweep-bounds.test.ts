/**
 * The narrowed ledger reads act on the same rows as the full reads of
 * 0.29.1. Each test runs the new path and the 0.29.1 path (the full read,
 * then the same JS filter) on the same fixture, with one row in every
 * status, and compares what they act on.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  carbonBudgetUsage,
  mockGridFeed,
  replanSweep,
  Scheduler,
  sweepQuotaDeadlines,
  TaskStore,
  wakeTasksToCome,
} from "../src/index.js";
import type { CarbonBudgetWindowKind, QuotaResetSchedule, TaskListFilter, TaskRecord, TaskStatus } from "../src/index.js";

const STATUSES: TaskStatus[] = ["queued", "scheduled", "running", "submitted", "completed", "failed", "cancelled"];
const FINISHED = new Set<TaskStatus>(["completed", "failed", "cancelled"]);

interface RawDb {
  prepare(sql: string): { all(...a: unknown[]): Array<Record<string, unknown>>; run(...a: unknown[]): unknown };
  close(): void;
}

function openRawDb(path: string): RawDb {
  const req = createRequire(import.meta.url);
  try {
    const { DatabaseSync } = req("node:sqlite") as { DatabaseSync: new (p: string) => RawDb };
    return new DatabaseSync(path);
  } catch {
    const Database = req("better-sqlite3") as new (p: string) => RawDb;
    return new Database(path);
  }
}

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
  vi.useRealTimers();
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

describe("tie order of list()", () => {
  it("returns tasks enqueued in the same millisecond in insertion order, with every filter", () => {
    const store = openStore("ties.db");
    const rows: TaskRecord<unknown>[] = [];
    const order: TaskStatus[] = ["scheduled", "queued", "completed", "failed"];
    for (const [n, status] of [...order, ...order, ...order].entries()) {
      const record: TaskRecord<unknown> = {
        taskId: `tie${String(n).padStart(2, "0")}`,
        status,
        enqueuedAt: "2026-11-01T00:00:00.000Z",
        region: "FR",
        originSessionId: "sess-a",
        jobId: "job-0000000a",
        // Finish times run against insertion order, so an index on them cannot stand in for it.
        ...(FINISHED.has(status) ? { completedAt: new Date(Date.UTC(2026, 10, 2) - n * 60_000).toISOString() } : {}),
      };
      store.upsert(record);
      rows.push(record);
    }
    const ids = (keep: (r: TaskRecord<unknown>) => boolean) => rows.filter(keep).map((r) => r.taskId);
    const cases: Array<[TaskListFilter, (r: TaskRecord<unknown>) => boolean]> = [
      [{}, () => true],
      [{ status: ["scheduled", "queued"] }, (r) => r.status === "queued" || r.status === "scheduled"],
      [{ status: "completed" }, (r) => r.status === "completed"],
      [{ unread: true }, (r) => r.status === "completed" || r.status === "failed"],
      [{ originSessionId: "sess-a" }, () => true],
      [{ jobId: "job-0000000a" }, () => true],
    ];
    for (const [filter, keep] of cases) {
      expect(store.list(filter).map((r) => r.taskId), JSON.stringify(filter)).toEqual(ids(keep));
      expect(store.list({ ...filter, newestFirst: true }).map((r) => r.taskId), JSON.stringify(filter)).toEqual(ids(keep).reverse());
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

describe("quota and re-plan sweeps (U4)", () => {
  const BERLIN_MON_10: QuotaResetSchedule = { label: "claude", weekday: 1, hour: 10, minute: 0, timeZone: "Europe/Berlin", marginH: 2 };
  const SPEC = JSON.stringify({ type: "provider_call", provider: "anthropic", model: "claude-sonnet-4-5", prompt: "digest" });

  /**
   * One row per status x stored deadline kind (NULL, 'absolute',
   * 'quota_reset') x shape: a quota row of a configured label, one of an
   * unconfigured label, an unplanned day target, a pinned row, a planned
   * row, and a job occurrence.
   */
  function seed(store: TaskStore, path: string, nowMs: number): void {
    const raw = openRawDb(path);
    const setKind = raw.prepare(`UPDATE tasks SET deadline_kind = ? WHERE task_id = ?`);
    const notBefore = new Date(nowMs + 2 * 3_600_000).toISOString();
    const shapes: Array<[string, Partial<TaskRecord<unknown>>]> = [
      ["quota", { quotaProvider: "claude", deadline: "2026-10-19T06:00:00.000Z", scheduledFor: "2026-10-19T05:00:00.000Z" }],
      ["codex", { quotaProvider: "codex", deadline: "2026-10-19T06:00:00.000Z", scheduledFor: "2026-10-19T05:00:00.000Z" }],
      ["unplanned", { notBefore, scheduledFor: new Date(nowMs + 3 * 3_600_000).toISOString(), deadline: new Date(nowMs + 8 * 3_600_000).toISOString() }],
      ["pinned", { notBefore, scheduledFor: notBefore, deadline: new Date(nowMs + 8 * 3_600_000).toISOString() }],
      ["planned", { notBefore, scheduledFor: notBefore, estimatedCarbonGCo2: 1.5, deadline: new Date(nowMs + 8 * 3_600_000).toISOString() }],
      ["job", { notBefore, scheduledFor: new Date(nowMs + 3 * 3_600_000).toISOString(), deadline: new Date(nowMs + 8 * 3_600_000).toISOString(), jobId: "job-0000000a" }],
    ];
    let n = 0;
    for (const status of STATUSES) {
      for (const kind of [null, "absolute", "quota_reset"]) {
        for (const [shape, extra] of shapes) {
          n++;
          const taskId = `s${String(n).padStart(3, "0")}-${status}-${kind ?? "null"}-${shape}`;
          store.upsert({
            taskId,
            status,
            enqueuedAt: new Date(Date.UTC(2026, 9, 1) + n * 60_000).toISOString(),
            region: "US-CAL-CISO",
            bodyJson: SPEC,
            ...(FINISHED.has(status) ? { completedAt: "2026-10-18T00:00:00.000Z" } : {}),
            ...extra,
          });
          setKind.run(kind, taskId);
        }
      }
    }
    raw.close();
  }

  /** Every field a sweep can write, per row. */
  function state(store: TaskStore): unknown[] {
    return store.list().map((r) => [r.taskId, r.status, r.deadline, r.scheduledFor, r.estimatedCarbonGCo2, r.deadlineKind]);
  }

  for (const [label, nowIso] of [
    ["before the reset", "2026-10-19T07:00:00.000Z"],
    ["at the reset", "2026-10-19T08:00:00.000Z"],
    ["after the reset", "2026-10-19T09:00:00.000Z"],
  ] as const) {
    it(`act on the same rows as the full 0.29.1 read, ${label}`, async () => {
      vi.useFakeTimers({ now: new Date(nowIso), toFake: ["Date"] });
      const config = { claude: BERLIN_MON_10 };
      const run = async (name: string, full: boolean) => {
        const store = openStore(name);
        seed(store, join(dir, name), Date.now());
        // The same seeded tie-break in both runs, so equal inputs pick equal hours.
        let seedState = 42;
        const rng = () => ((seedState = (seedState * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
        const scheduler = new Scheduler({ store, feed: mockGridFeed(), signing: false, rng });
        const filters: Array<TaskListFilter | undefined> = [];
        const list = scheduler.listPersistedTasks.bind(scheduler);
        scheduler.listPersistedTasks = (filter) => {
          filters.push(filter);
          return full ? list() : list(filter);
        };
        const quota = await sweepQuotaDeadlines(scheduler, config, new Date());
        const replan = await replanSweep(scheduler, new Date());
        return { quota, replan, state: state(store), filters };
      };
      const narrowed = await run("new.db", false);
      const old = await run("old.db", true);
      expect(narrowed.filters).toEqual([{ status: ["queued", "scheduled"], deadlineKind: "quota_reset" }, { status: "scheduled" }]);
      expect(narrowed.quota).toEqual(old.quota);
      expect(narrowed.replan).toEqual(old.replan);
      expect(narrowed.state).toEqual(old.state);
      // Not vacuous: the re-plan sweep plans rows every time, the quota sweep
      // re-resolves rows once the reset passed, and names the unconfigured label.
      expect(old.replan.length).toBeGreaterThan(0);
      expect(old.quota.some((m) => /"codex" is not configured/.test(m))).toBe(true);
      expect(old.quota.some((m) => /quota reset \(claude\) passed/.test(m))).toBe(label !== "before the reset");
    });
  }
});

describe("carbon-budget read (U4)", () => {
  const AT = new Date("2026-10-21T12:00:00.000Z"); // Wednesday
  const STARTS: Record<CarbonBudgetWindowKind, string> = {
    daily: "2026-10-21T00:00:00.000Z",
    weekly: "2026-10-19T00:00:00.000Z",
    monthly: "2026-10-01T00:00:00.000Z",
  };

  /** One row per status x run time around each window start x finish time (same, later, earlier by a stepped clock, another ISO form). */
  function seed(store: TaskStore): void {
    let n = 0;
    for (const status of STATUSES) {
      for (const start of Object.values(STARTS)) {
        const s = Date.parse(start);
        for (const ranAtMs of [s - 1, s, s + 1, s + 3_600_000, AT.getTime() - 1000]) {
          for (const finish of ["same", "later", "stepped back", "offset form"]) {
            n++;
            const ranAt = new Date(ranAtMs).toISOString();
            const completedAt =
              finish === "same"
                ? ranAt
                : finish === "later"
                  ? new Date(ranAtMs + 90_000).toISOString()
                  : finish === "stepped back"
                    ? new Date(ranAtMs - 5 * 60_000).toISOString()
                    : new Date(ranAtMs).toISOString().replace("Z", "+00:00");
            store.upsert({
              taskId: `b${String(n).padStart(4, "0")}`,
              status,
              enqueuedAt: new Date(s - 86_400_000).toISOString(),
              region: "FR",
              ...(FINISHED.has(status) ? { completedAt } : {}),
              receipt: { ranAt, actualCarbonGCo2: 1 + (n % 7) } as never,
            });
          }
        }
      }
    }
  }

  for (const kind of ["daily", "weekly", "monthly"] as const) {
    it(`getCarbonBudgetStatus equals the full 0.29.1 computation, ${kind}`, () => {
      const store = openStore(`${kind}.db`);
      seed(store);
      const scheduler = new Scheduler({ store, feed: mockGridFeed(), signing: false, carbonBudget: { windowKind: kind, thresholdG: 50 } });
      const status = scheduler.getCarbonBudgetStatus(AT)!;
      const full = carbonBudgetUsage(store.list({ status: "completed" }), kind, AT);
      expect(status.windowStart).toBe(STARTS[kind]);
      expect({ usedG: status.usedG, taskCount: status.taskCount }).toEqual({ usedG: full.usedG, taskCount: full.taskCount });
      expect(full.taskCount).toBeGreaterThan(0);
    });
  }
});
