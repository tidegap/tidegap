/** The claim of a run: status, owner and register entry in one transaction. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createJob, JOB_INTERRUPTED_ERROR, mockGridFeed, ProviderDeferError, quotaResetPassed, runIsOver, Scheduler, sweepJobs, TaskStore } from "../src/index.js";
import type { ChildState, ClaimRunOptions, ProviderAdapter, RunEntry, SchedulerOptions, TaskRecord, TickDetails } from "../src/index.js";
import { quotaResetConfigFromValues } from "../src/quota.js";
import type { SqliteDatabase } from "../src/storage/sqlite.js";
import { PROMPT_JOB } from "./jobs-harness.js";

const H = 60 * 60_000;
const A: TickDetails = { id: "tick-a", pid: 4343, started_at: "2026-11-05T09:00:00.000Z" };
const B: TickDetails = { id: "tick-b", pid: 4242, started_at: "2026-11-05T10:00:00.000Z" };

let dir: string;
let dbPath: string;
const open: { close(): void }[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-claim-"));
  dbPath = join(dir, "queue.sqlite");
});
afterEach(() => {
  for (const o of open.splice(0)) o.close();
  rmSync(dir, { recursive: true, force: true });
});

function openStore(): TaskStore {
  const store = new TaskStore({ dbPath });
  open.push(store);
  return store;
}

/** A scheduler that holds the tick lock as `tick`; the process of every other tick is gone. */
function locked(tick: TickDetails, opts: Partial<SchedulerOptions> = {}): Scheduler {
  const s = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false, lockedTick: { tick, isRunning: () => false }, ...opts });
  if (!opts.store) open.push({ close: () => s.shutdown() });
  return s;
}

function adapter(dispatch: () => void | Promise<void> = () => undefined): ProviderAdapter & { calls: number } {
  const a = {
    provider: "anthropic" as const,
    ready: true,
    calls: 0,
    async dispatch(model: string) {
      a.calls++;
      await dispatch();
      return { text: "ok", model, provider: "anthropic" as const, raw: null };
    },
  };
  return a;
}

/** Queue one provider call and make it due now. */
async function dueTask(s: Scheduler): Promise<string> {
  const rec = await s.enqueueProviderCall(
    { type: "provider_call", provider: "anthropic", model: "m", prompt: "p" },
    { deadline: new Date(Date.now() + 6 * H), region: "US-CAL-CISO" },
  );
  s.runNow(rec.taskId);
  return rec.taskId;
}

/** Every statement of `store` throws from the first commit that left `taskId` running: its process is dead from there. */
function dieAfterClaim(store: TaskStore, witness: TaskStore, taskId: string): void {
  const db = (store as unknown as { db: SqliteDatabase }).db;
  const exec = db.exec.bind(db);
  const prepare = db.prepare.bind(db);
  let dead = false;
  let inTx = false;
  const alive = () => {
    if (dead) throw new Error("the process is dead");
  };
  const look = () => {
    if (!inTx) dead = witness.get(taskId)?.status === "running";
  };
  db.exec = (sql) => {
    alive();
    exec(sql);
    if (sql.startsWith("BEGIN")) inTx = true;
    if (sql === "COMMIT" || sql === "ROLLBACK") inTx = false;
    look();
  };
  db.prepare = (sql) => {
    alive();
    const stmt = prepare(sql);
    return {
      run: (...p) => {
        alive();
        const res = stmt.run(...p);
        look();
        return res;
      },
      get: (...p) => (alive(), stmt.get(...p)),
      all: (...p) => (alive(), stmt.all(...p)),
    };
  };
}

describe("the claim writes the owner", () => {
  it("a process that dies right after the claim leaves a row that the next tick can judge", async () => {
    const witness = openStore();
    const store = openStore();
    const first = locked(A, { store, dbPath: undefined });
    const id = await dueTask(first);
    dieAfterClaim(store, witness, id);
    await first.tick({ anthropic: adapter() }).catch(() => undefined);
    expect(witness.get(id)!.status).toBe("running");

    await locked(B).tick({});
    expect(witness.get(id)!.status).toBe("scheduled");
    expect(witness.listTaskEvents(id).find((e) => e.kind === "attempt_failed")!.details).toMatchObject({ error: JOB_INTERRUPTED_ERROR });
  });
});

const NOW = Date.parse("2026-11-05T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

/** A due provider-call row, written as it is. */
function put(store: TaskStore, taskId: string, extra: Partial<TaskRecord<unknown>> = {}): TaskRecord<unknown> {
  const rec = {
    taskId,
    status: "scheduled",
    enqueuedAt: iso(NOW - H),
    scheduledFor: iso(NOW - 60_000),
    deadline: iso(NOW + 6 * H),
    region: "DE",
    bodyJson: JSON.stringify({ type: "provider_call", provider: "anthropic", model: "m", prompt: "p" }),
    ...extra,
  } as TaskRecord<unknown>;
  store.upsert(rec);
  return rec;
}

/** The claim as a locked tick makes it, with the project from the row. */
function claimOptions(owner: TickDetails, extra: Partial<ClaimRunOptions> = {}): ClaimRunOptions {
  return {
    owner,
    now: NOW,
    describe: (row) => ({
      ...(row.originCwd !== undefined ? { project: row.originCwd } : {}),
      long: false,
      event: { kind: "dispatched", details: { tick: owner } },
    }),
    ...extra,
  };
}

/** Claims the row; the dispatch id. */
function claimed(res: ReturnType<TaskStore["claimRun"]>): { dispatchId: number } {
  if (!res.claimed) throw new Error(`not claimed: ${res.why}`);
  return res;
}

const dispatches = (store: TaskStore, id: string) => store.listTaskEvents(id).filter((e) => e.kind === "dispatched");

describe("claimRun", () => {
  it("writes status, owner event and register entry together", () => {
    const store = openStore();
    put(store, "t", { originCwd: "/a", jobId: "job-1" });
    const res = store.claimRun("t", claimOptions(A));
    const [event] = dispatches(store, "t");
    expect(res).toMatchObject({ claimed: true, dispatchId: event!.id, record: { taskId: "t", status: "running" } });
    expect(event!.details).toEqual({ tick: A });
    expect([...store.runRegister().values()]).toEqual([
      { taskId: "t", jobId: "job-1", project: "/a", long: false, dispatchId: event!.id, owner: A, phase: "claimed" },
    ]);
  });

  it("gives the last slot to one of two processes; the other gets the reason", () => {
    const [one, two] = [openStore(), openStore()];
    put(one, "a", { originCwd: "/a" });
    put(one, "b", { originCwd: "/b" });
    expect(one.claimRun("a", claimOptions(A, { maxRuns: 1 })).claimed).toBe(true);
    expect(two.claimRun("b", claimOptions(B, { maxRuns: 1 }))).toEqual({
      claimed: false,
      why: "slot_full",
      wait: { reason: "total", text: "waits for a run slot: 1 of 1 in use" },
    });
    expect(one.get("b")!.status).toBe("scheduled");
    expect(dispatches(one, "b")).toEqual([]);
  });

  it("gives one row to one of two processes", () => {
    const [one, two] = [openStore(), openStore()];
    put(one, "t");
    expect(one.claimRun("t", claimOptions(A)).claimed).toBe(true);
    expect(two.claimRun("t", claimOptions(B))).toEqual({ claimed: false, why: "moved_on" });
    expect(dispatches(one, "t")).toHaveLength(1);
  });

  it("refuses a second run of a job, also while the first is cancelled and has not stopped", () => {
    const store = openStore();
    const first = put(store, "job-1~1", { jobId: "job-1" });
    put(store, "job-1~1x", { jobId: "job-1" });
    const res = store.claimRun("job-1~1", claimOptions(A));
    expect(store.claimRun("job-1~1x", claimOptions(A))).toEqual({ claimed: false, why: "job_active", activeTaskId: "job-1~1" });

    store.transitionIf({ ...first, status: "cancelled" }, ["running"]);
    expect(store.claimRun("job-1~1x", claimOptions(A))).toEqual({
      claimed: false,
      why: "earlier_run",
      wait: { reason: "earlier_run", text: "waits for the earlier run of this job to stop" },
    });
    // The claim without an owner obeys the same entry.
    expect(store.claimScheduled("job-1~1x")).toBe(false);
    expect(store.activeJobRun("job-1~1x")).toBe("job-1~1");

    if (!res.claimed) throw new Error("not claimed");
    expect(store.endRun("job-1~1", res.dispatchId + 1)).toBe(false);
    expect(store.endRun("job-1~1", res.dispatchId)).toBe(true);
    expect(store.claimRun("job-1~1x", claimOptions(A)).claimed).toBe(true);
  });

  it("refuses a cancelled task that was queued again while its run has not stopped", () => {
    const store = openStore();
    const row = put(store, "t");
    store.claimRun("t", claimOptions(A));
    store.transitionIf({ ...row, status: "cancelled" }, ["running"]);
    store.transitionIf(row, ["cancelled"]);
    expect(store.claimRun("t", claimOptions(B))).toMatchObject({ why: "earlier_run", wait: { text: "waits for the earlier run of this task to stop" } });
  });

  it("refuses a row that was rescheduled after the caller read it", () => {
    const store = openStore();
    const row = put(store, "t");
    store.upsert({ ...row, scheduledFor: iso(NOW + H) });
    expect(store.claimRun("t", claimOptions(A))).toEqual({ claimed: false, why: "not_due" });
    store.upsert({ ...row, notBefore: iso(NOW + H) });
    expect(store.claimRun("t", claimOptions(A))).toEqual({ claimed: false, why: "not_due" });
    expect(store.get("t")!.status).toBe("scheduled");
  });

  it("refuses a quota_reset row whose reset has passed", () => {
    const store = openStore();
    const resets = quotaResetConfigFromValues({ TIDEGAP_QUOTA_RESET_CLAUDE: "mon 10:00 UTC" });
    const label = Object.keys(resets)[0]!;
    const windowPassed = (row: TaskRecord<unknown>) => quotaResetPassed(resets, row, new Date(NOW));
    const quota = { deadlineKind: "quota_reset", quotaProvider: label } as const;
    // NOW is a Thursday: the last reset was 2026-11-02, the next is 2026-11-09.
    put(store, "passed", { ...quota, deadline: "2026-11-02T10:00:00.000Z" });
    put(store, "open", { ...quota, deadline: "2026-11-09T10:00:00.000Z" });
    put(store, "unknown", { ...quota, quotaProvider: "other", deadline: "2026-11-02T10:00:00.000Z" });
    expect(store.claimRun("passed", claimOptions(A, { windowPassed }))).toEqual({ claimed: false, why: "window_passed" });
    expect(store.claimRun("open", claimOptions(A, { windowPassed })).claimed).toBe(true);
    expect(store.claimRun("unknown", claimOptions(A, { windowPassed })).claimed).toBe(true);
  });

  it("rolls back status and entry when the event cannot be written", () => {
    const store = openStore();
    put(store, "t");
    (store as unknown as { insertEvent(): never }).insertEvent = () => {
      throw new Error("disk full");
    };
    expect(() => store.claimRun("t", claimOptions(A))).toThrow("disk full");
    expect(store.get("t")!.status).toBe("scheduled");
    expect(store.runRegister().size).toBe(0);
  });

  it("a batch claim writes no owner", () => {
    const store = openStore();
    put(store, "t");
    expect(store.claimScheduled("t")).toBe(true);
    expect(store.listTaskEvents("t")).toEqual([]);
    expect(store.runRegister().size).toBe(0);
  });
});

describe("recordRunStep", () => {
  const child = { pid: 4344, start: "darwin:2026-11-05T09:00:01.000Z" };

  it("writes the child, and the summary step takes the ended child out", () => {
    const store = openStore();
    put(store, "t");
    const { dispatchId } = claimed(store.claimRun("t", claimOptions(A)));
    expect(store.recordRunStep("t", dispatchId, { child })).toBe(true);
    expect(store.runRegister().get("t")).toMatchObject({ dispatchId, owner: A, phase: "claimed", child });
    expect(store.recordRunStep("t", dispatchId, { phase: "summary" })).toBe(true);
    expect(store.runRegister().get("t")).toMatchObject({ phase: "summary" });
    expect(store.runRegister().get("t")).not.toHaveProperty("child");
    expect(store.recordRunStep("t", dispatchId, { child })).toBe(true);
    expect(store.runRegister().get("t")).toMatchObject({ phase: "summary", child });
  });

  it("refuses a cancelled row and an earlier dispatch, and writes nothing", () => {
    const store = openStore();
    const row = put(store, "t");
    const first = claimed(store.claimRun("t", claimOptions(A)));
    store.transitionIf(row, ["running"]);
    const second = claimed(store.claimRun("t", claimOptions(B)));
    expect(store.recordRunStep("t", first.dispatchId, { child })).toBe(false);
    store.transitionIf({ ...row, status: "cancelled" }, ["running"]);
    expect(store.recordRunStep("t", second.dispatchId, { child })).toBe(false);
    expect(store.runRegister().get("t")).not.toHaveProperty("child");
  });

  it("throws for a running row whose entry is lost: a child nobody can find must not act", () => {
    const store = openStore();
    put(store, "t");
    const { dispatchId } = claimed(store.claimRun("t", claimOptions(A)));
    store.endRun("t", dispatchId);
    expect(() => store.recordRunStep("t", dispatchId, { child })).toThrow(/no entry/);
  });
});

describe("the owner of a run", () => {
  it("an outcome with an earlier dispatch id changes nothing; the newest is the highest id, not the latest time", () => {
    const store = openStore();
    const row = put(store, "t");
    const first = store.claimRun("t", claimOptions(A));
    store.transitionIf(row, ["running"]);
    const second = store.claimRun("t", claimOptions(B));
    if (!first.claimed || !second.claimed) throw new Error("not claimed");
    // The clock stepped back between the two claims.
    const db = (store as unknown as { db: SqliteDatabase }).db;
    db.prepare("UPDATE task_events SET at = ? WHERE id = ?").run(iso(NOW + H), first.dispatchId);
    db.prepare("UPDATE task_events SET at = ? WHERE id = ?").run(iso(NOW - H), second.dispatchId);

    const done: TaskRecord<unknown> = { ...row, status: "completed" };
    expect(store.ownsRun("t", first.dispatchId)).toBe(false);
    expect(store.transitionIf(done, ["running"], undefined, undefined, first.dispatchId)).toBe(false);
    expect(store.get("t")!.status).toBe("running");
    expect(store.runRegister().get("t")!.dispatchId).toBe(second.dispatchId);

    expect(store.ownsRun("t", second.dispatchId)).toBe(true);
    expect(store.transitionIf(done, ["running"], undefined, undefined, second.dispatchId)).toBe(true);
    expect(store.runRegister().size).toBe(0);
  });

  it("the next tick judges a row by its newest dispatch id when the times are reversed", async () => {
    const store = openStore();
    const row = put(store, "t");
    store.claimRun("t", claimOptions(A));
    store.transitionIf(row, ["running"]);
    store.claimRun("t", claimOptions(B));
    const [older] = dispatches(store, "t").sort((x, y) => x.id - y.id);
    (store as unknown as { db: SqliteDatabase }).db.prepare("UPDATE task_events SET at = ? WHERE id = ?").run("2099-01-01T00:00:00.000Z", older!.id);
    const s = locked({ id: "tick-c", pid: 1, started_at: iso(NOW) }, { lockedTick: { tick: { id: "tick-c", pid: 1, started_at: iso(NOW) }, isRunning: (t) => t.id === B.id } });
    await s.tick({});
    expect(store.get("t")!.status).toBe("running");
  });

  it("a cancel between the claim and the provider call stops the call and frees the entry", async () => {
    const store = openStore();
    const s = locked(A, { store, dbPath: undefined });
    const id = await dueTask(s);
    const claimRun = store.claimRun.bind(store);
    const other = openStore();
    store.claimRun = (taskId, opts) => {
      const res = claimRun(taskId, opts);
      if (res.claimed) other.transitionIf({ ...res.record, status: "cancelled" }, ["running"]);
      return res;
    };
    const a = adapter();
    await s.tick({ anthropic: a });
    expect(a.calls).toBe(0);
    expect(store.get(id)!.status).toBe("cancelled");
    expect(store.runRegister().size).toBe(0);
  });

  it("a locked tick writes one dispatched event per attempt and holds the entry while it runs", async () => {
    const store = openStore();
    const s = locked(A);
    const id = await dueTask(s);
    let during = 0;
    await s.tick({ anthropic: adapter(() => void (during = store.runRegister().get(id)!.dispatchId)) });
    expect(store.get(id)!.status).toBe("completed");
    expect(dispatches(store, id).map((e) => e.id)).toEqual([during]);
    expect(store.runRegister().size).toBe(0);
  });

  it("a finished row leaves the scheduler's memory when its run ends; the ledger has it", async () => {
    const store = openStore();
    const s = locked(A);
    const id = await dueTask(s);
    await s.tick({ anthropic: adapter() });
    expect((s as unknown as { tasks: Map<string, unknown> }).tasks.has(id)).toBe(false);
    expect(s.getTask(id)).toMatchObject({ status: "completed" });
    expect(store.get(id)!.status).toBe("completed");
  });

  it("a row without an adapter fails with no dispatched event and no entry", async () => {
    const store = openStore();
    const s = locked(A);
    const id = await dueTask(s);
    await s.tick({});
    expect(store.get(id)).toMatchObject({ status: "failed", error: expect.stringContaining("no adapter configured") });
    expect(dispatches(store, id)).toEqual([]);
    expect(store.runRegister().size).toBe(0);
  });

  it.each(["no adapter", "a deferral past the 8-day cap"])("a reschedule between the claim and its failure wins (%s): the row keeps its new time and the series does not roll", async (why) => {
    const store = openStore();
    const s = locked(A, { store, dbPath: undefined });
    const now = Date.now();
    const due = { scheduledFor: iso(now - 60_000), deadline: iso(now + 6 * H) };
    if (why !== "no adapter") put(store, "first", { ...due, enqueuedAt: iso(now - 9 * 24 * H) });
    put(store, "t", { ...due, enqueuedAt: iso(now - 8 * 24 * H), repeat: "daily", seriesId: "t" });
    const claimRun = store.claimRun.bind(store);
    const other = openStore();
    store.claimRun = (taskId, opts) => {
      const res = claimRun(taskId, opts);
      if (taskId === "t") {
        expect(res).toMatchObject({ claimed: false, why: "no_run" });
        other.transitionIf({ ...other.get("t")!, scheduledFor: iso(now + 3 * H) }, ["scheduled"]);
      }
      return res;
    };
    const defers = adapter(() => {
      throw new ProviderDeferError("limit", new Date(now + H));
    });
    await s.tick(why === "no adapter" ? {} : { anthropic: defers });
    expect(other.get("t")).toMatchObject({ status: "scheduled", scheduledFor: iso(now + 3 * H) });
    expect(other.listTaskEvents("t").map((e) => e.kind)).toEqual([]);
    expect(other.list({ seriesId: "t" }).map((r) => r.taskId)).toEqual(["t"]);
  });

  it("a final failure and the next occurrence of its series are one write: a crash between them loses neither", async () => {
    const store = openStore();
    const s = locked(A, { store, dbPath: undefined });
    const now = Date.now();
    put(store, "t", { scheduledFor: iso(now - 60_000), deadline: iso(now + 60_000), repeat: "daily", seriesId: "t" });
    const other = openStore();
    const seen: [string, string[]][] = [];
    const look = () => seen.push([other.get("t")!.status, other.list({ seriesId: "t" }).map((r) => r.taskId)]);
    const insert = store.insertIfAbsent.bind(store);
    store.insertIfAbsent = (...args) => {
      look();
      const inserted = insert(...args);
      look();
      return inserted;
    };
    const fails = adapter(() => {
      throw new Error("no answer");
    });
    await s.tick({ anthropic: fails });
    look();
    expect(seen).toEqual([["running", ["t"]], ["running", ["t"]], ["failed", ["t", "t~2"]]]);
  });

  it("the call that follows a failed batch submit has an owner", async () => {
    const store = openStore();
    const s = locked(A);
    const rec = await s.enqueueProviderCall(
      { type: "provider_call", provider: "anthropic", model: "claude-sonnet-4", prompt: "p", candidates: ["anthropic:claude-sonnet-4", "openai:gpt-4o"] },
      { deadline: new Date(Date.now() + 60 * H), region: "US-CAL-CISO" },
    );
    let entry: unknown;
    let atSubmit = -1;
    const a = Object.assign(adapter(() => void (entry = store.runRegister().get(rec.taskId))), {
      async dispatchBatch(): Promise<never> {
        atSubmit = store.runRegister().size;
        throw new Error("batch rejected");
      },
      retrieveBatch: async () => ({ status: "completed" as const, results: [] }),
    });
    await s.tick({ anthropic: a });
    expect(a.calls).toBe(1);
    // The submit has an entry of its own, which its dead owner would leave to the next tick.
    expect(atSubmit).toBe(1);
    expect(entry).toMatchObject({ taskId: rec.taskId, owner: A });
    expect(store.get(rec.taskId)!.status).toBe("completed");
    expect(dispatches(store, rec.taskId)).toHaveLength(1);
  });

  it("an entry whose owner died after a cancel does not hold its task for ever; a live owner's does", async () => {
    const store = openStore();
    const s = locked(B);
    const id = await dueTask(s);
    const row = store.get(id)!;
    store.claimRun(id, claimOptions(A, { now: Date.now() }));
    store.transitionIf({ ...row, status: "cancelled" }, ["running"]);
    store.transitionIf(row, ["cancelled"]);
    const live = locked({ ...B, id: "tick-c" }, { lockedTick: { tick: { ...B, id: "tick-c" }, isRunning: () => true } });
    await live.tick({ anthropic: adapter() });
    expect(store.get(id)!.status).toBe("scheduled");
    await s.tick({ anthropic: adapter() });
    expect(store.get(id)!.status).toBe("completed");
  });
});

describe("nothing is released while the work may live", () => {
  /** What the machine answers about the earlier run: its owner, and its child. */
  let ownerLives: boolean;
  let child: ChildState;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    ownerLives = false;
    child = "live";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  const KID = { pid: 4344, start: "darwin:2026-11-05T11:59:00.000Z" };
  const judge = (tick: TickDetails = B) => locked(tick, { lockedTick: { tick, isRunning: () => ownerLives, child: () => child } });
  /** Claims the row as tick A and registers its child. */
  const start = (store: TaskStore, id: string): number => {
    const { dispatchId } = claimed(store.claimRun(id, claimOptions(A)));
    expect(store.recordRunStep(id, dispatchId, { child: KID })).toBe(true);
    return dispatchId;
  };
  const warned = () => [...vi.mocked(console.warn).mock.calls, ...vi.mocked(console.log).mock.calls].map((c) => c.join(" ")).join("\n");

  it("the rule: an owner that runs, or a child that is not proven gone, keeps the run", () => {
    const entry = { taskId: "t", long: false, dispatchId: 1, owner: A, phase: "claimed" as const };
    const withChild = { ...entry, child: KID };
    for (const state of ["gone", "live", "unproved"] as const) expect(runIsOver(withChild, true, () => state)).toBe(false);
    expect(runIsOver(entry, true, undefined)).toBe(false);
    expect(runIsOver(entry, false, undefined)).toBe(true);
    expect(runIsOver(entry, undefined, undefined)).toBeUndefined();
    expect(runIsOver(withChild, false, undefined)).toBe(false);
    expect(runIsOver(withChild, false, () => "live")).toBe(false);
    expect(runIsOver(withChild, false, () => "unproved")).toBe(false);
    expect(runIsOver(withChild, false, () => "gone")).toBe(true);
    expect(runIsOver(withChild, undefined, () => "gone")).toBeUndefined();
    // A child that cannot be read is not absent.
    expect(runIsOver({ ...entry, child: null } as unknown as RunEntry, false, () => "unproved")).toBe(false);
  });

  it("a cancelled run of a job holds the next one: 20 minutes beside a blocked owner, and after its death until the child is gone", async () => {
    const store = openStore();
    const first = put(store, "job-1~1", { jobId: "job-1" });
    put(store, "job-1~2", { jobId: "job-1" });
    start(store, "job-1~1");
    store.transitionIf({ ...first, status: "cancelled" }, ["running"]);
    const a = adapter(() => expect(child).toBe("gone"));
    const s = judge();

    ownerLives = true;
    vi.setSystemTime(NOW + 20 * 60_000);
    await s.tick({ anthropic: a });
    const second = openStore();
    expect(second.claimRun("job-1~2", claimOptions(B, { now: Date.now() }))).toMatchObject({ claimed: false, why: "earlier_run" });
    expect(second.claimScheduled("job-1~2")).toBe(false);

    ownerLives = false;
    for (const state of ["live", "unproved"] as const) {
      child = state;
      await s.tick({ anthropic: a });
      expect(store.get("job-1~2")!.status).toBe("scheduled");
      expect(store.runRegister().has("job-1~1")).toBe(true);
    }
    expect(a.calls).toBe(0);
    expect(warned()).toContain("waits for the earlier run of this job to stop");

    child = "gone";
    await s.tick({ anthropic: a });
    expect(a.calls).toBe(1);
    expect(store.get("job-1~2")!.status).toBe("completed");
    expect(store.runRegister().size).toBe(0);
  });

  it("a row of a dead tick stays running until its child is gone; then it runs again, once", async () => {
    const store = openStore();
    put(store, "t");
    start(store, "t");
    const a = adapter(() => expect(child).toBe("gone"));
    const s = judge();
    for (const state of ["live", "unproved"] as const) {
      child = state;
      await s.tick({ anthropic: a });
      expect(store.get("t")!.status).toBe("running");
    }
    child = "gone";
    await s.tick({ anthropic: a });
    vi.setSystemTime(NOW + H);
    await s.tick({ anthropic: a });
    expect(a.calls).toBe(1);
    expect(store.get("t")!.status).toBe("completed");
    expect(store.runRegister().size).toBe(0);
  });

  it("without a process check a live entry is left alone: a library scheduler's tick, sweep, retry and expedite, and a locked tick without one", async () => {
    const store = openStore();
    for (const id of ["running", "failed", "again"]) put(store, id, id === "running" ? { jobId: "job-1" } : {});
    for (const id of ["running", "failed", "again"]) start(store, id);
    const row = (id: string) => store.get(id)!;
    // The entry outlives the row, as after a time limit whose child does not end.
    store.transitionIf({ ...row("failed"), status: "failed", error: "x" }, ["running"], undefined, undefined, undefined, true);
    store.transitionIf({ ...row("again"), status: "cancelled" }, ["running"]);
    store.transitionIf({ ...row("again"), status: "scheduled" }, ["cancelled"]);
    vi.setSystemTime(NOW + 3 * H);
    const library = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false });
    open.push({ close: () => library.shutdown() });
    const blind = locked(B);
    const a = adapter();
    for (const s of [library, blind]) {
      await sweepJobs(s);
      await s.tick({ anthropic: a });
      expect(row("running").status).toBe("running");
      expect(s.deadTickRun(row("running"))).toBe(false);
      await expect(s.expediteTask("again", { anthropic: a })).rejects.toThrow("again waits for the earlier run of this task to stop");
    }
    expect(await library.retryTask("failed", { anthropic: a })).toMatchObject({ status: "scheduled" });
    await library.tick({ anthropic: a });
    await blind.tick({ anthropic: a });
    expect(row("failed").status).toBe("scheduled");
    expect(a.calls).toBe(0);
    expect([...store.runRegister().keys()].sort()).toEqual(["again", "failed", "running"]);
  });

  it.each(["command_timeout", "output_limit"])("a stop (%s) whose child does not end: the outcome is stored, the next attempt waits with its text", async (stopped_by) => {
    const store = openStore();
    const s = judge(A);
    let calls = 0;
    const command: ProviderAdapter = {
      provider: "command",
      ready: true,
      async dispatch(model, _prompt, options) {
        calls++;
        if (calls > 1) {
          expect(child).toBe("gone");
          return { text: "ok", model, provider: "command", raw: null };
        }
        await options!.recordStep!({ child: KID });
        throw Object.assign(new Error("stopped"), { details: { stopped_by } });
      },
    };
    const { taskId } = await s.enqueueCommandTask({ run: "slow", cwd: "/" }, { deadline: new Date(NOW + 6 * H), region: "DE" });
    s.runNow(taskId);
    await s.tick({ command });
    expect(store.listTaskEvents(taskId).some((e) => e.kind === "attempt_failed" || e.kind === "failed")).toBe(true);
    expect(store.runRegister().get(taskId)).toMatchObject({ child: KID });
    if (store.get(taskId)!.status === "failed") s.retryLater(taskId);
    else s.runNow(taskId);
    await s.tick({ command });
    expect(calls).toBe(1);
    expect(warned()).toContain(`${taskId} waits for the earlier run of this task to stop`);
    child = "gone";
    await s.tick({ command });
    expect(calls).toBe(2);
    expect(store.get(taskId)!.status).toBe("completed");
  });

  it("a cancel that meets the stop of its run: once the stop is over, the cancelled event says so, and the entry stays for the child", async () => {
    const store = openStore();
    const s = judge(A);
    const noted = () => store.listTaskEvents(taskId).find((e) => e.kind === "cancelled")!.details?.stopped_run;
    const { taskId } = await s.enqueueCommandTask({ run: "slow", cwd: "/" }, { deadline: new Date(NOW + 6 * H), region: "DE" });
    s.runNow(taskId);
    const command: ProviderAdapter = {
      provider: "command",
      ready: true,
      async dispatch(_model, _prompt, options) {
        await options!.recordStep!({ child: KID });
        s.cancelTask(taskId);
        expect(noted()).toBeUndefined();
        // Its own time limit ended it, before the next look at the row.
        throw Object.assign(new Error("timed out after 1 s"), { details: { stopped_by: "command_timeout" } });
      },
    };
    await s.tick({ command });
    expect(store.get(taskId)!.status).toBe("cancelled");
    expect(store.runRegister().get(taskId)).toMatchObject({ child: KID });
    expect(noted()).toBe(true);
  });

  it.each(["one-off", "one-off past its deadline", "batch", "job", "job batch"])("a run that another tick started while the dead one was judged is not settled (%s row)", async (kind) => {
    const store = openStore();
    const other = openStore();
    let id = "t";
    if (kind.startsWith("job")) {
      const maker = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false });
      open.push({ close: () => maker.shutdown() });
      const job = await createJob(maker, PROMPT_JOB, { actor: "cli" });
      id = job.pendingTaskId!;
      store.transitionIf({ ...store.get(id)!, scheduledFor: iso(NOW - 60_000) }, ["scheduled"]);
    } else {
      put(store, id, kind.endsWith("deadline") ? { deadline: iso(NOW - 30_000) } : {});
    }
    start(store, id);
    if (kind.endsWith("batch")) store.transitionIf({ ...store.get(id)!, batchId: "b-1" }, ["running"]);
    let next = 0;
    const raced = locked(B, {
      lockedTick: {
        tick: B,
        isRunning: () => false,
        child: () => {
          if (next === 0) {
            other.transitionIf({ ...other.get(id)!, status: "scheduled", batchId: undefined }, ["running"]);
            next = claimed(other.claimRun(id, claimOptions({ ...A, id: "tick-c" }))).dispatchId;
          }
          return "gone";
        },
      },
    });
    if (kind.startsWith("job")) await sweepJobs(raced, new Date(NOW));
    else await raced.tick({});
    expect(next).toBeGreaterThan(0);
    expect(store.get(id)!.status).toBe("running");
    expect(store.runRegister().get(id)?.dispatchId).toBe(next);
    expect(store.listTaskEvents(id).at(-1)?.id).toBe(next);
  });

  it("one entry that cannot be judged does not keep the entries of the other runs", () => {
    const store = openStore();
    for (const id of ["bad", "good"]) {
      const row = put(store, id);
      start(store, id);
      store.transitionIf({ ...row, status: "cancelled" }, ["running"]);
    }
    const judged = locked(B, {
      lockedTick: {
        tick: B,
        isRunning: () => false,
        child: (run) => {
          if (run.taskId === "bad") throw new TypeError("not an entry");
          return "gone";
        },
      },
    });
    expect(judged.endDeadRuns()).toBe(true);
    expect([...store.runRegister().keys()]).toEqual(["bad"]);
    expect(warned()).toContain("task bad: could not judge its earlier run");
  });

  it("a forced stop settles the other rows when one write throws, and keeps the entry of that row", async () => {
    const store = openStore();
    const s = locked(A, { store, dbPath: undefined });
    const ids = ["x", "y"];
    for (const id of ids) put(store, id);
    // The serial tick holds one row at a time; the forced stop has to cope with several.
    const held = (s as unknown as { held: Map<string, unknown> }).held;
    for (const id of ids) {
      const { dispatchId } = claimed(store.claimRun(id, claimOptions(A)));
      held.set(id, { record: store.get(id)!, phase: "provider_call", dispatchId });
    }
    const write = store.transitionIf.bind(store);
    store.transitionIf = (...args) => {
      if (args[0].taskId === "x") throw new Error("database is locked");
      return write(...args);
    };
    expect(s.failHeldRuns()).toEqual(["y"]);
    expect(store.get("x")!.status).toBe("running");
    expect([...store.runRegister().keys()]).toEqual(["x"]);
    expect(store.get("y")!.status).not.toBe("running");
  });
});
