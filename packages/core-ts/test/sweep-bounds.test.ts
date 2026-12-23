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
  pendingProvidersFromStore,
  replanSweep,
  Scheduler,
  sweepQuotaDeadlines,
  TaskStore,
  wakeTasksToCome,
} from "../src/index.js";
import type { CarbonBudgetWindowKind, QuotaResetSchedule, TaskListFilter, TaskRecord, TaskStatus } from "../src/index.js";
import type { ProviderAdapter } from "../src/providers/base.js";

// A safety net, not a measure: each test seeds hundreds of rows, 0.1-0.3 s alone and up to 6 s on a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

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
      const narrowList = store.list;
      store.list = (filter) => narrowList.call(store, filter && { ...filter, mayWake: undefined });
      const old = wakeTasksToCome(store, session, NOW).map((r) => r.taskId);
      store.list = narrowList;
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
      expect(narrowed.filters).toEqual([{ status: ["queued", "scheduled"], deadlineKind: "quota_reset" }, { status: ["queued", "scheduled"], unplanned: true }]);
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

/** A seeded pseudo-random source, so a generated ledger is the same on every run. */
function lcg(seed: number): () => number {
  let s = seed;
  return () => (s = (s * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
}

/** A clock on a UTC quarter-hour midpoint, so no zone's local midnight falls near it. */
const TICK_NOW = new Date("2026-11-01T09:07:30.000Z");

/** The zones every tick differential runs in: UTC, half and quarter offsets, both ends of the range, a DST zone on its change day. */
const ZONES = ["UTC", "Asia/Kolkata", "Asia/Kathmandu", "Pacific/Kiritimati", "Etc/GMT+12", "America/Los_Angeles", "Europe/Berlin"];

/** Runs `fn` with `TZ` set to `zone`, then restores it. */
async function inZone<T>(zone: string, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.TZ;
  process.env.TZ = zone;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
}

/**
 * A mixed ledger for the tick's due and batch sweeps: every status, and for
 * scheduled rows every stored form of the times the sweeps read (NULL,
 * exactly now, a millisecond either side, other ISO forms, a local time with
 * no offset, an unparseable value), pins in the past, now and future,
 * deadlines near and far, ties on `enqueued_at`, job rows, providers with
 * and without an adapter, bodies that are not JSON, and rows an older CLI
 * wrote with raw SQL (no deadline kind, an empty `not_before`).
 */
function seedTickLedger(path: string, nowMs: number, rows = 160): void {
  const store = new TaskStore({ dbPath: path });
  const rnd = lcg(7);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const iso = (ms: number) => new Date(ms).toISOString();
  const times: Array<string | undefined> = [
    undefined,
    iso(nowMs),
    iso(nowMs - 1),
    iso(nowMs + 1),
    iso(nowMs - 3_600_000),
    iso(nowMs + 3_600_000),
    iso(nowMs - 1000).replace(".000Z", "Z"),
    iso(nowMs).replace("Z", "+00:00"),
    "2026-11-01T11:07:30+02:00", // = now, another offset
    "2026-11-01T09:07:30", // local time, no offset: its instant depends on the zone
    "2026-11-01T19:07:30", // ten hours ahead, no offset: due where the zone is far east
    "2026-10-31T23:07:30", // ten hours behind, no offset: not yet due where the zone is far west
    "2026-10-31T09:07:30", // a day before, local
    iso(nowMs + 60_000).replace("Z", "+00:00"), // a minute ahead, Python's offset form
    `${iso(nowMs - 1).slice(0, 23)}999+00:00`, // Python microseconds
    iso(nowMs + 2 * 86_400_000), // two days ahead
    `${iso(nowMs - 1000)} `, // a trailing space: SQLite reads it, JavaScript does not
    "not a time",
  ];
  const providers = ["ollama", "gemini", "anthropic", "openai", "command", "claude-code"];
  const body = (provider: string): string | undefined => {
    const r = rnd();
    if (r < 0.05) return undefined;
    if (r < 0.1) return "{not json";
    return JSON.stringify({ type: "provider_call", provider, model: "m", prompt: "p", ...(r < 0.2 ? { preferBatch: false } : {}) });
  };
  const ties = [iso(nowMs - 7_200_000), iso(nowMs - 7_200_000), iso(nowMs - 3_600_000)];
  try {
    for (let n = 0; n < rows; n++) {
      const status = n % 3 === 0 ? pick(STATUSES) : "scheduled";
      const provider = pick(providers);
      store.upsert({
        taskId: `d${String(n).padStart(3, "0")}`,
        status,
        enqueuedAt: rnd() < 0.3 ? pick(ties) : iso(nowMs - 86_400_000 + n * 60_000),
        region: "DE",
        bodyJson: body(provider),
        scheduledFor: pick(times),
        ...(rnd() < 0.4 ? { notBefore: pick(times) } : {}),
        ...(rnd() < 0.9
          ? {
              deadline: pick([
                iso(nowMs + 3_600_000),
                iso(nowMs + 3 * 86_400_000),
                iso(nowMs - 3_600_000),
                iso(nowMs + 86_400_000),
                iso(nowMs + 86_400_000 + 1),
                "2026-11-04T09:07:30+05:30",
                "2026-11-02T14:07:30", // a day and five hours ahead, no offset
                "2026-11-02T04:07:30", // nineteen hours ahead, no offset
                "",
                "soon",
              ]),
            }
          : {}),
        ...(rnd() < 0.1 ? { jobId: `job-0000000${n % 3}` } : {}),
        ...(FINISHED.has(status) ? { completedAt: iso(nowMs - 60_000) } : {}),
      });
    }
  } finally {
    store.close();
  }
  // Rows an older CLI wrote: no deadline kind, an empty pin.
  const raw = openRawDb(path);
  raw.prepare(`UPDATE tasks SET deadline_kind = NULL WHERE rowid % 5 = 0`).run();
  raw.prepare(`UPDATE tasks SET not_before = '' WHERE rowid % 11 = 0 AND not_before IS NULL`).run();
  raw.close();
}

/** A sync adapter that records the order it ran tasks in (the prompt is the task id). */
function recordingAdapter(provider: string, order: string[], batch = false): ProviderAdapter {
  return {
    provider,
    ready: true,
    async dispatch(model: string) {
      order.push(`${provider}`);
      return { text: "ok", model, provider, raw: null, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    },
    ...(batch
      ? { dispatchBatch: async () => ({ batchId: "never", provider, size: 0 }), retrieveBatch: async () => ({ status: "in_progress" as const }) }
      : {}),
  };
}

/** The filters that narrow a read without deciding: dropped, they give the full read of 0.31.0. */
const NARROWING = ["scheduledBy", "deadlineAfter", "unplanned", "mayWake", "providerNotIn"] as const;

/** Makes `store.list` read every row its status gives (the 0.31.0 reads), and counts the reads of `scheduled` rows. */
function fullReads(store: TaskStore, full: boolean): { scheduledReads: () => number } {
  let n = 0;
  const list = store.list.bind(store);
  store.list = (filter) => {
    if (filter?.status === "scheduled") n++;
    if (!full || !filter) return list(filter);
    const rest = { ...filter };
    for (const k of NARROWING) delete rest[k];
    return list(rest);
  };
  return { scheduledReads: () => n };
}

describe("tick sweeps: the due and Batch reads narrowed in SQL act on the same rows, in the same order", () => {
  /**
   * One tick on a copy of the generated ledger, with the narrowed reads or
   * with the full reads of 0.31.0 (`full`). `batch`: the anthropic and
   * openai adapters can submit batches, so the Batch step reads too.
   */
  async function tickOnce(name: string, full: boolean, batch: boolean) {
    const path = join(dir, name);
    seedTickLedger(path, Date.now());
    const store = openStore(name);
    const reads = fullReads(store, full);
    const scheduler = new Scheduler({ store, feed: mockGridFeed(), signing: false, rng: lcg(42) });
    const ran: string[] = [];
    const adapters = Object.fromEntries(
      ["ollama", "gemini", "claude-code"].map((p) => [p, recordingAdapter(p, ran)]),
    );
    adapters.anthropic = recordingAdapter("anthropic", ran, batch);
    adapters.openai = recordingAdapter("openai", ran, batch);
    const result = await scheduler.tick(adapters as never);
    const entries = result.results.map((e) => [e.taskId, e.status]);
    const state = store.list().map((r) => [r.taskId, r.status, r.scheduledFor, r.batchId, r.error]);
    return { entries, state, ran, scheduledReads: reads.scheduledReads() };
  }

  for (const zone of ZONES) {
    for (const batch of [false, true]) {
      it(`dispatches the same rows in the same order as the full reads, ${batch ? "with" : "without"} a Batch adapter, TZ=${zone}`, async () => {
        await inZone(zone, async () => {
          vi.useFakeTimers({ now: TICK_NOW, toFake: ["Date"] });
          const narrowed = await tickOnce("new.db", false, batch);
          const old = await tickOnce("old.db", true, batch);
          expect(narrowed.entries).toEqual(old.entries);
          expect(narrowed.state).toEqual(old.state);
          expect(narrowed.ran).toEqual(old.ran);
          // Without a Batch adapter the Batch step reads nothing.
          expect(narrowed.scheduledReads).toBe(batch ? 2 : 1);
          // Not vacuous: rows ran, rows failed, rows stayed scheduled, and with Batch adapters rows went to a batch.
          expect(old.entries.filter(([, s]) => s === "completed").length).toBeGreaterThan(5);
          expect(old.entries.some(([, s]) => s === "failed")).toBe(true);
          expect(old.state.some(([, s]) => s === "scheduled")).toBe(true);
          if (batch) expect(old.entries.some(([, s]) => s === "submitted")).toBe(true);
        });
      });
    }
  }

  it("visits rows the scheduler already held in its order, then the others in ledger order", async () => {
    vi.useFakeTimers({ now: TICK_NOW, toFake: ["Date"] });
    const store = openStore("order.db");
    const now = Date.now();
    const spec = JSON.stringify({ type: "provider_call", provider: "ollama", model: "m", prompt: "p" });
    const at = (ms: number) => new Date(now + ms).toISOString();
    const row = (taskId: string, enqueuedMs: number, scheduledMs: number) =>
      store.upsert({ taskId, status: "scheduled", enqueuedAt: at(enqueuedMs), region: "DE", bodyJson: spec, scheduledFor: at(scheduledMs), deadline: at(3_600_000) });
    // Held by a long-lived scheduler from an earlier tick, enqueued late to early.
    row("held-late", -1_000, 60_000);
    row("held-early", -9_000, 60_000);
    const scheduler = new Scheduler({ store, feed: mockGridFeed(), signing: false });
    const ran: string[] = [];
    expect((await scheduler.tick({ ollama: recordingAdapter("ollama", ran) })).results).toEqual([]);
    // Another process adds two more and everything comes due.
    row("new-b", -5_000, -1_000);
    row("new-a", -7_000, -1_000);
    vi.setSystemTime(now + 120_000);
    const result = await scheduler.tick({ ollama: recordingAdapter("ollama", ran) });
    // The 0.31.0 order: the cache's own order (ledger order of the first read), then rows new to it in ledger order.
    expect(result.results.map((e) => e.taskId)).toEqual(["held-early", "held-late", "new-a", "new-b"]);
  });

  it("a row due exactly now runs, one a millisecond ahead waits, and a pin exactly now does not hold it", async () => {
    vi.useFakeTimers({ now: TICK_NOW, toFake: ["Date"] });
    const store = openStore("edge.db");
    const now = Date.now();
    const spec = JSON.stringify({ type: "provider_call", provider: "ollama", model: "m", prompt: "p" });
    const row = (taskId: string, scheduledFor: string, notBefore?: string) =>
      store.upsert({ taskId, status: "scheduled", enqueuedAt: new Date(now - 60_000).toISOString(), region: "DE", bodyJson: spec, scheduledFor, deadline: new Date(now + 3_600_000).toISOString(), ...(notBefore ? { notBefore } : {}) });
    row("at-now", new Date(now).toISOString());
    row("ahead", new Date(now + 1).toISOString());
    row("pin-now", new Date(now - 60_000).toISOString(), new Date(now).toISOString());
    row("pin-ahead", new Date(now - 60_000).toISOString(), new Date(now + 1).toISOString());
    const scheduler = new Scheduler({ store, feed: mockGridFeed(), signing: false });
    const result = await scheduler.tick({ ollama: recordingAdapter("ollama", []) });
    expect(result.results.map((e) => e.taskId).sort()).toEqual(["at-now", "pin-now"]);
    // The clock moves on: the next tick takes the rows that became due.
    vi.setSystemTime(now + 1);
    const later = new Scheduler({ store, feed: mockGridFeed(), signing: false });
    const next = await later.tick({ ollama: recordingAdapter("ollama", []) });
    expect(next.results.map((e) => e.taskId).sort()).toEqual(["ahead", "pin-ahead"]);
  });

  it("a long-lived scheduler sees a row another connection made due, and skips one another connection cancelled", async () => {
    const path = join(dir, "long.db");
    const store = openStore("long.db");
    const other = new TaskStore({ dbPath: path });
    const spec = JSON.stringify({ type: "provider_call", provider: "ollama", model: "m", prompt: "p" });
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    store.upsert({ taskId: "later", status: "scheduled", enqueuedAt: at(-60_000), region: "DE", bodyJson: spec, scheduledFor: at(3_600_000), deadline: at(7_200_000) });
    store.upsert({ taskId: "doomed", status: "scheduled", enqueuedAt: at(-60_000), region: "DE", bodyJson: spec, scheduledFor: at(3_600_000), deadline: at(7_200_000) });
    const scheduler = new Scheduler({ store, feed: mockGridFeed(), signing: false });
    const ran: string[] = [];
    const adapters = { ollama: recordingAdapter("ollama", ran) };
    expect((await scheduler.tick(adapters)).results).toEqual([]);
    try {
      // Another process makes one row due and cancels the other.
      other.upsert({ ...other.get("later")!, scheduledFor: at(-1000) });
      other.upsert({ ...other.get("doomed")!, status: "cancelled", scheduledFor: at(-1000) });
    } finally {
      other.close();
    }
    const second = await scheduler.tick(adapters);
    expect(second.results.map((e) => [e.taskId, e.status])).toEqual([["later", "completed"]]);
    expect(ran).toEqual(["ollama"]);
    expect(store.get("doomed")!.status).toBe("cancelled");
  });
});

describe("pending providers counted in SQL (the tick's one read per tick)", () => {
  /** Every status x body shape the counting reads, plus rows an older CLI wrote with raw SQL. */
  function seed(path: string): void {
    const store = new TaskStore({ dbPath: path });
    const bodies: Array<string | undefined> = [
      undefined,
      "",
      "{not json",
      "null",
      "[]",
      JSON.stringify({ type: "provider_call", provider: "anthropic", model: "m", prompt: "p" }),
      JSON.stringify({ type: "provider_call", provider: "ollama", model: "m", prompt: "p" }),
      JSON.stringify({ type: "provider_call", provider: 7, model: "m", prompt: "p" }),
      JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "" }),
      JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "", summarize: { provider: "gemini" } }),
      JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "", summarize: { provider: null } }),
      JSON.stringify({ type: "provider_call", provider: "openai", summarize: { provider: "gemini" } }),
      JSON.stringify({ provider: "claude-code", nested: { provider: "x" } }),
    ];
    const rnd = lcg(11);
    let n = 0;
    try {
      for (let round = 0; round < 3; round++) {
        for (const status of STATUSES) {
          for (const bodyJson of bodies) {
            n++;
            store.upsert({
              taskId: `p${String(n).padStart(4, "0")}`,
              status,
              // Ties and a random order of enqueue times: the keys' first-seen order follows the ledger's.
              enqueuedAt: new Date(Date.UTC(2026, 10, 1) + Math.floor(rnd() * 40) * 60_000).toISOString(),
              region: "FR",
              ...(bodyJson !== undefined ? { bodyJson } : {}),
              ...(FINISHED.has(status) ? { completedAt: "2026-11-02T00:00:00.000Z" } : {}),
            });
          }
        }
      }
    } finally {
      store.close();
    }
    const raw = openRawDb(path);
    raw.prepare(`UPDATE tasks SET deadline_kind = NULL, body_json = ' ' || body_json WHERE rowid % 7 = 0 AND body_json IS NOT NULL`).run();
    raw.close();
  }

  it("equals the full read of every pending status, keys in the same order", () => {
    const path = join(dir, "p.db");
    seed(path);
    const store = openStore("p.db");
    const full = pendingProvidersFromStore({ list: (f) => store.list(f) });
    expect(Object.entries(store.pendingProviderCounts())).toEqual(Object.entries(full));
    expect(Object.keys(full).length).toBeGreaterThan(4);
  });
});
