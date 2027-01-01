/** The claim of a run: status, owner and register entry in one transaction. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { JOB_INTERRUPTED_ERROR, mockGridFeed, ProviderDeferError, quotaResetPassed, Scheduler, TaskStore } from "../src/index.js";
import type { ClaimRunOptions, ProviderAdapter, SchedulerOptions, TaskRecord, TickDetails } from "../src/index.js";
import { quotaResetConfigFromValues } from "../src/quota.js";
import type { SqliteDatabase } from "../src/storage/sqlite.js";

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
    expect(atSubmit).toBe(0);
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
