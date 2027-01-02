/** A pass and the runs it starts: they overlap, and each keeps to its own row. */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createJob, JOB_INTERRUPTED_ERROR, mockGridFeed, parseWorkOwner, ProviderDeferError, Scheduler, WORK_OWNER_META_KEY } from "../src/index.js";
import type { SchedulerOptions, TaskRecord } from "../src/index.js";
import { quotaResetConfigFromValues, resolveQuotaDeadline } from "../src/quota.js";
import { PROMPT_JOB } from "./jobs-harness.js";
import { A, B, body, counting, H, iso, MIN, never, NOW, passHarness, settle, type PassHarness } from "./pass-harness.js";

let h: PassHarness;
const start = (opts: Partial<SchedulerOptions> = {}) => (h = passHarness(opts));
afterEach(() => h.done());

const ids = (runs: { taskId: string }[]) => runs.map((r) => r.taskId);

/** A run claimed by this process that it does not hold. */
function claimUnheld(taskId: string): void {
  const res = h.store.claimRun(taskId, {
    owner: A,
    now: Date.now(),
    describe: () => ({ long: false, event: { kind: "dispatched", details: { tick: A } } }),
  });
  expect(res.claimed).toBe(true);
}

/** A job whose first occurrence is due now; its row's id. */
async function dueJobRow(): Promise<string> {
  const job = await createJob(h.s, PROMPT_JOB);
  const id = h.store.getJob(job.jobId)!.pendingTaskId!;
  h.store.upsert({ ...h.store.get(id)!, scheduledFor: iso(NOW - MIN), notBefore: undefined });
  return id;
}

describe("a pass beside a run", () => {
  it("needs the tick lock", async () => {
    start({ lockedTick: undefined });
    await expect(h.s.pass({})).rejects.toThrow("tick lock");
  });

  it("starts a second row while the first never ends, and holds to its total", async () => {
    const { s, put, status } = start({ maxRuns: 2 });
    const c = counting({ direct: never });
    put("a", { originCwd: "/a" });
    expect(ids((await s.pass({ anthropic: c.adapter })).started)).toEqual(["a"]);
    put("b", { originCwd: "/b" });
    put("c", { originCwd: "/c", scheduledFor: iso(NOW - 1) });
    expect(ids((await s.pass({ anthropic: c.adapter })).started)).toEqual(["b"]);
    expect(["a", "b", "c"].map(status)).toEqual(["running", "running", "scheduled"]);
    expect(h.store.runRegister().size).toBe(2);
  });

  it("starts one run at a time without a total, and the next one when it ends", async () => {
    const { s, put } = start();
    const c = counting();
    put("a", { scheduledFor: iso(NOW - 2 * MIN) });
    put("b");
    const first = await s.pass({ anthropic: c.adapter });
    expect(await first.started[0]!.done).toMatchObject({ taskId: "a", status: "completed" });
    expect(s.getTask("a")!.status).toBe("completed");
    expect(ids((await s.pass({ anthropic: c.adapter })).started)).toEqual(["b"]);
  });

  it("settles a run of its own id that is not in the held map, and leaves one that is", async () => {
    const { s, put, status } = start({ maxRuns: 3 });
    const c = counting({ direct: never });
    put("held");
    await s.pass({ anthropic: c.adapter });
    put("lost");
    claimUnheld("lost");
    const { entries } = await s.pass({ anthropic: c.adapter });
    expect(entries).toEqual([expect.objectContaining({ taskId: "lost", error: expect.stringContaining(JOB_INTERRUPTED_ERROR) })]);
    expect(status("held")).toBe("running");
    expect([...h.store.runRegister().keys()]).toEqual(["held"]);
  });

  it("does the same in the job sweep", async () => {
    const { s, status } = start();
    const c = counting({ direct: never });
    const held = await dueJobRow();
    expect(ids((await s.pass({ anthropic: c.adapter })).started)).toEqual([held]);
    await s.pass({ anthropic: c.adapter });
    expect(status(held)).toBe("running");
    h.done();

    start();
    const lost = await dueJobRow();
    claimUnheld(lost);
    await h.s.pass({ anthropic: counting({ direct: never }).adapter });
    expect(h.status(lost)).not.toBe("running");
    expect(h.store.get(lost)!.error).toContain(JOB_INTERRUPTED_ERROR);
  });

  it("gives the run its own copy of the row", async () => {
    const { s, put, store } = start();
    let end!: () => void;
    const c = counting({ direct: () => new Promise<void>((resolve) => (end = resolve)) });
    put("a");
    const { started } = await s.pass({ anthropic: c.adapter });
    s.getTask("a")!.region = "FR";
    await s.pass({ anthropic: c.adapter });
    s.getTask("a")!.region = "FR";
    end();
    await started[0]!.done;
    expect(store.get("a")).toMatchObject({ status: "completed", region: "DE" });
  });

  it("fails a row without its provider at the claim, with no slot", async () => {
    const { s, put, store } = start();
    const c = counting({ direct: never });
    put("a", { scheduledFor: iso(NOW - 2 * MIN), bodyJson: body({ provider: "openai" }) });
    put("b");
    const { entries, started } = await s.pass({ anthropic: c.adapter });
    expect(entries).toEqual([expect.objectContaining({ taskId: "a", status: "failed" })]);
    expect(ids(started)).toEqual(["b"]);
    expect([...store.runRegister().keys()]).toEqual(["b"]);
  });

  it("leaves a row that this host does not serve, with holdUnserved", async () => {
    const { s, put, status } = start();
    put("a", { bodyJson: body({ provider: "openai" }) });
    expect(await s.pass({ anthropic: counting().adapter }, { holdUnserved: true })).toMatchObject({ entries: [], started: [] });
    expect(status("a")).toBe("scheduled");
  });
});

describe("whether a pass was complete", () => {
  it("yes with nothing to do, with a claim, and with a typed answer; onClaim is called for the claim only", async () => {
    const { s, put } = start();
    const c = counting({ direct: never });
    const onClaim = vi.fn();
    expect((await s.pass({ anthropic: c.adapter }, { onClaim })).complete).toBe(true);
    expect(onClaim).not.toHaveBeenCalled();
    put("a");
    put("b");
    expect((await s.pass({ anthropic: c.adapter }, { onClaim })).complete).toBe(true);
    expect(onClaim).toHaveBeenCalledTimes(1);
    // "b" waits for the end of "a": an answer.
    expect((await s.pass({ anthropic: c.adapter }, { onClaim })).complete).toBe(true);
    expect(onClaim).toHaveBeenCalledTimes(1);
  });

  it("no when a picked row is neither claimed nor answered", async () => {
    const { s, put, status } = start();
    put("a");
    vi.spyOn(h.store, "claimRun").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    const c = counting();
    expect(await s.pass({ anthropic: c.adapter })).toMatchObject({ started: [], complete: false });
    expect(status("a")).toBe("scheduled");
    expect((await s.pass({ anthropic: c.adapter })).complete).toBe(true);
  });

  it("no when the ledger is busy at a claim: the pass tries no other row", async () => {
    const { s, put, store } = start();
    for (let i = 0; i < 200; i++) put(`t${i}`);
    put("batch", { deadline: iso(NOW + 48 * H) });
    const busy = () => {
      throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    };
    const claimRun = vi.spyOn(store, "claimRun").mockImplementation(busy);
    const claimBatch = vi.spyOn(store, "claimBatch").mockImplementation(busy);
    const direct = { anthropic: counting({ batch: false }).adapter };
    expect(await s.pass(direct)).toMatchObject({ started: [], complete: false });
    expect(claimRun).toHaveBeenCalledTimes(1);
    expect(await s.pass({ anthropic: counting().adapter })).toMatchObject({ started: [], complete: false });
    expect(claimBatch).toHaveBeenCalledTimes(1);
    expect(claimRun).toHaveBeenCalledTimes(1);
    claimRun.mockRestore();
    expect((await s.pass(direct)).started).toHaveLength(1);
  });

  it("no when a step failed, when the list of runs cannot be read, and when another process may work", async () => {
    let broken = true;
    const quotaConfig = () => {
      if (broken) throw new Error("no such file");
      return {};
    };
    const { s, put } = start({ lockedTick: { tick: A, isRunning: () => true }, quotaConfig });
    expect((await s.pass({})).complete).toBe(false);
    broken = false;
    expect((await s.pass({})).complete).toBe(true);
    h.store.setMeta("run_register", "{ cut");
    expect((await s.pass({})).complete).toBe(false);
    h.store.setMeta("run_register", "{}");
    h.store.setMeta(WORK_OWNER_META_KEY, JSON.stringify({ ...B, kind: "update", beat: NOW }));
    put("a");
    expect(await s.pass({ anthropic: counting().adapter })).toMatchObject({ refused: true, complete: false });
  });
});

describe("the planning of a pass", () => {
  it("starts due rows first and ends after 20 seconds when forecasts hang, in the job sweep too", async () => {
    const { s, put, feed, store } = start();
    const c = counting({ direct: never });
    const job = await createJob(s, PROMPT_JOB);
    // The occurrence is cancelled, so the sweep makes the next one.
    const first = store.getJob(job.jobId)!.pendingTaskId!;
    s.cancelTask(first);
    feed.hangs = true;
    feed.asked = 0;
    put("due");
    put("unplanned", { scheduledFor: iso(NOW + 5 * H), notBefore: iso(NOW + H), deadline: iso(NOW + 20 * H) });
    let over = false;
    const pass = s.pass({ anthropic: c.adapter }).finally(() => (over = true));
    await settle();
    expect(c.direct).toEqual(["p"]);
    expect(feed.asked).toBe(1);
    const next = store.getJob(job.jobId)!.pendingTaskId!;
    expect(next).not.toBe(first);
    expect(store.get(next)!.status).toBe("scheduled");
    await vi.advanceTimersByTimeAsync(19_999);
    expect(over).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(over).toBe(true);
    await pass;
  });

  it("inserts an occurrence without a forecast and plans it in the same pass", async () => {
    const { s, feed, store } = start();
    const job = await createJob(s, PROMPT_JOB);
    s.cancelTask(store.getJob(job.jobId)!.pendingTaskId!);
    feed.asked = 0;
    const insert = store.insertIfAbsent.bind(store);
    let askedAtInsert = -1;
    vi.spyOn(store, "insertIfAbsent").mockImplementation((...args) => {
      askedAtInsert = feed.asked;
      return insert(...args);
    });
    const { messages } = await s.pass({});
    const next = store.getJob(job.jobId)!.pendingTaskId!;
    expect(askedAtInsert).toBe(0);
    expect(messages).toContain(`materialized job occurrence ${next}`);
    expect(messages.some((m) => m.includes(next) && m.includes("planned"))).toBe(true);
  });

  it("does not ask again for a forecast that is still out", async () => {
    const { s, put, feed } = start();
    feed.hangs = true;
    put("unplanned", { scheduledFor: iso(NOW + 5 * H), notBefore: iso(NOW + H), deadline: iso(NOW + 20 * H) });
    const first = s.pass({});
    await vi.advanceTimersByTimeAsync(20_000);
    await first;
    await s.pass({});
    expect(feed.asked).toBe(1);
  });

  it("stops waiting when the tick is told to stop", async () => {
    const { s, put, feed } = start();
    feed.hangs = true;
    put("unplanned", { scheduledFor: iso(NOW + 5 * H), notBefore: iso(NOW + H), deadline: iso(NOW + 20 * H) });
    const stop = new AbortController();
    const pass = s.pass({}, { signal: stop.signal });
    await settle();
    stop.abort();
    await expect(pass).resolves.toMatchObject({ started: [] });
  });
});

describe("usage limits", () => {
  it("defers the waiting rows after the first one met the limit, and one asks again after 5 minutes", async () => {
    const { s, put, store } = start();
    const reset = NOW + 3 * H;
    const c = counting({
      provider: "claude-code",
      batch: false,
      direct: () => {
        throw new ProviderDeferError("usage limit", new Date(reset));
      },
    });
    const adapters = { "claude-code": c.adapter };
    const row = (i: number) => ({ scheduledFor: iso(NOW - MIN + i), bodyJson: body({ provider: "claude-code", prompt: `p${i}` }) });
    for (let i = 0; i < 10; i++) put(`t${i}`, row(i));
    const first = await s.pass(adapters);
    expect(await first.started[0]!.done).toMatchObject({ taskId: "t0", status: "deferred" });
    const second = await s.pass(adapters);
    expect(c.direct).toEqual(["p0"]);
    expect(second.started).toEqual([]);
    for (let i = 0; i < 10; i++) {
      const rec = store.get(`t${i}`)!;
      expect(rec.status).toBe("scheduled");
      expect(Date.parse(rec.scheduledFor!)).toBeGreaterThanOrEqual(reset);
      expect(store.listTaskEvents(`t${i}`).map((e) => e.kind)).not.toContain("attempt_failed");
    }

    await vi.advanceTimersByTimeAsync(5 * MIN);
    put("u1", row(21));
    put("u2", row(22));
    const third = await s.pass(adapters);
    expect(ids(third.started)).toEqual(["u1"]);
    await third.started[0]!.done;
    await s.pass(adapters);
    expect(c.direct).toEqual(["p0", "p21"]);
  });

  const resets = quotaResetConfigFromValues({ TIDEGAP_QUOTA_RESET_CLAUDE: "mon 10:00 UTC" });
  const label = Object.keys(resets)[0]!;
  /** Its reset, the Monday before NOW, passed while nothing ran. */
  const passed = { deadlineKind: "quota_reset", quotaProvider: label, deadline: "2026-11-02T10:00:00.000Z", scheduledFor: "2026-11-02T09:00:00.000Z" } as const;
  const named = (prompt: string): Partial<TaskRecord<unknown>> => ({ bodyJson: body({ prompt }) });

  it("plans a row whose window passed before it may start; another due row starts first", async () => {
    const { s, put, feed } = start({ maxRuns: 5, quotaConfig: () => resets });
    const c = counting({ direct: never });
    put("window", { ...passed, ...named("window") });
    put("other", named("other"));
    feed.hangs = true;
    const pass = s.pass({ anthropic: c.adapter });
    await settle();
    expect(c.direct).toEqual(["other"]);
    expect(c.submits).toEqual([]);
    await vi.advanceTimersByTimeAsync(20_000);
    await pass;
    h.done();

    start({ maxRuns: 5, quotaConfig: () => resets });
    h.put("window", { ...passed, ...named("window") });
    const { messages } = await h.s.pass({ anthropic: c.adapter });
    expect(h.store.get("window")!.deadline).toBe(resolveQuotaDeadline(resets[label]!, new Date(NOW)).deadline.toISOString());
    expect(Date.parse(h.store.get("window")!.deadline!)).toBeGreaterThan(NOW);
    expect(messages).toContainEqual(expect.stringContaining("passed for window"));
  });

  it("starts a row whose label is no longer configured", async () => {
    const { s, put } = start({ quotaConfig: () => ({}) });
    put("window", passed);
    expect(ids((await s.pass({ anthropic: counting().adapter })).started)).toEqual(["window"]);
  });

  it("starts a row whose repair ends with an error", async () => {
    const { s, put } = start({ quotaConfig: () => resets });
    vi.spyOn(s, "rescheduleIfPending").mockRejectedValue(new Error("no"));
    put("window", passed);
    expect(ids((await s.pass({ anthropic: counting().adapter })).started)).toEqual(["window"]);
  });

  it("starts a row whose repair hangs, after the third pass", async () => {
    const { s, put } = start({ quotaConfig: () => resets });
    vi.spyOn(s, "rescheduleIfPending").mockImplementation(never);
    put("window", passed);
    const started: string[][] = [];
    for (let i = 0; i < 3; i++) {
      const pass = s.pass({ anthropic: counting().adapter });
      await vi.advanceTimersByTimeAsync(20_000);
      started.push(ids((await pass).started));
    }
    expect(started).toEqual([[], [], ["window"]]);
  });

  it("counts no try for a repair whose turn did not come, and starts it as it is after 10 minutes", async () => {
    const { s, put } = start({ quotaConfig: () => resets, maxRuns: 10 });
    vi.spyOn(s, "rescheduleIfPending").mockImplementation(never);
    for (const id of ["w0", "w1", "w2", "w3", "w4"]) put(id, { ...passed, originCwd: `/${id}` });
    const started: string[][] = [];
    const pass = async () => {
      const made = s.pass({ anthropic: counting({ direct: never }).adapter });
      await vi.advanceTimersByTimeAsync(20_000);
      started.push(ids((await made).started));
    };
    for (let i = 0; i < 3; i++) await pass();
    expect(started).toEqual([[], [], ["w0"]]);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    await pass();
    expect(started[3]!.sort()).toEqual(["w1", "w2", "w3", "w4"]);
  });
});

describe("an outcome that the ledger refuses", () => {
  /** The next `times` writes of a completed row throw; resolves at the first. */
  function refuse(times: number): Promise<void> {
    const write = h.store.transitionIf.bind(h.store);
    return new Promise((resolve) => {
      vi.spyOn(h.store, "transitionIf").mockImplementation((...args) => {
        if (args[0].status === "completed" && times-- > 0) {
          resolve();
          throw new Error("database is locked");
        }
        return write(...args);
      });
    });
  }

  it("keeps the slot and the entry of the run until the third pass stores it", async () => {
    const { s, put, store, status } = start();
    const c = counting();
    put("a", { scheduledFor: iso(NOW - 2 * MIN), repeat: "daily", seriesId: "a" });
    put("b");
    refuse(2);
    let stored = false;
    const first = await s.pass({ anthropic: c.adapter });
    const done = first.started[0]!.done.finally(() => (stored = true));
    await settle();
    expect((await s.pass({ anthropic: c.adapter })).started).toEqual([]);
    expect(stored).toBe(false);
    expect(status("a")).toBe("running");
    expect([...store.runRegister().keys()]).toEqual(["a"]);
    expect(ids((await s.pass({ anthropic: c.adapter })).started)).toEqual(["b"]);
    expect(await done).toMatchObject({ taskId: "a", status: "completed" });
    expect(status("a")).toBe("completed");
    expect(c.direct).toHaveLength(2);
    expect(store.list({ seriesId: "a" })).toHaveLength(2);
  });

  it("ends the run also when a pass stores it before the run has looked", async () => {
    const { s, put, store } = start();
    const dir = mkdtempSync(join(tmpdir(), "tidegap-pass-out-"));
    try {
      put("a", { scheduledFor: iso(NOW - 2 * MIN), originCwd: dir, bodyJson: body({ outputPath: join(dir, "a.json") }) });
      put("b");
      const refused = refuse(1);
      const anthropic = counting().adapter;
      const first = await s.pass({ anthropic });
      await refused;
      expect(ids((await s.pass({ anthropic })).started)).toEqual(["b"]);
      expect(await first.started[0]!.done).toMatchObject({ taskId: "a", status: "completed" });
      await settle();
      expect(store.runRegister().size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["stored", "cancelled", "claimed again"])("is reported, with its result file, only when it was %s as the run's own", async (then) => {
    const { s, put, store, status } = start();
    const dir = mkdtempSync(join(tmpdir(), "tidegap-pass-out-"));
    const file = join(dir, "a.json");
    try {
      put("a", { originCwd: dir, bodyJson: body({ outputPath: file }) });
      refuse(1);
      const { started } = await s.pass({ anthropic: counting().adapter });
      await settle();
      expect(existsSync(file)).toBe(false);
      if (then !== "stored") store.transitionIf({ ...store.get("a")!, status: "cancelled" }, ["running"]);
      if (then === "claimed again") {
        store.endRun("a", store.runRegister().get("a")!.dispatchId);
        store.transitionIf({ ...store.get("a")!, status: "scheduled" }, ["cancelled"]);
        claimUnheld("a");
      }
      await s.pass({ anthropic: counting({ direct: never }).adapter });
      const entry = await started[0]!.done;
      const own = then === "stored";
      expect(entry).toMatchObject(own ? { taskId: "a", status: "completed" } : { taskId: "a", status: "failed", dropped: true });
      expect(existsSync(file)).toBe(own);
      if (own) expect(status("a")).toBe("completed");
      else expect(status("a")).not.toBe("completed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("of a batch poll stays when the calls are stopped: the answer is stored, and nothing asks for it again", async () => {
    const { s, put, status } = start();
    put("poll", { status: "submitted", batchId: "batch-1", deadline: iso(NOW + 48 * H) });
    const c = counting({ poll: async () => ({ status: "completed", results: [{ text: "ok", model: "m", provider: "anthropic", raw: null }] }) });
    refuse(1);
    const { started } = await s.pass({ anthropic: c.adapter });
    await settle();
    expect(status("poll")).toBe("running");
    s.stopCalls();
    await settle();
    expect(status("poll")).toBe("running");
    await s.pass({ anthropic: c.adapter });
    expect(await started[0]!.done).toMatchObject({ taskId: "poll", status: "completed" });
    expect(status("poll")).toBe("completed");
    expect(c.polls).toEqual(["batch-1"]);
  });

  it("is tried once more when the process is told to stop", async () => {
    const { s, put, status } = start();
    put("a");
    refuse(1);
    await s.pass({ anthropic: counting().adapter });
    await settle();
    expect(status("a")).toBe("running");
    s.failHeldRuns();
    expect(status("a")).toBe("completed");
  });
});

describe("the right to start work", () => {
  const owner = () => parseWorkOwner(h.store.getMeta(WORK_OWNER_META_KEY));
  const hold = (beat: number) => h.store.setMeta(WORK_OWNER_META_KEY, JSON.stringify({ ...B, kind: "tick", beat }));

  it("is taken with the first claim, not by an idle pass, and given back", async () => {
    const { s, put, store } = start();
    await s.pass({ anthropic: counting().adapter });
    expect(owner()).toBeUndefined();
    put("a");
    await s.pass({ anthropic: counting().adapter });
    expect(owner()).toMatchObject({ ...A, kind: "tick", beat: NOW });
    hold(NOW);
    s.releaseWork();
    expect(owner()!.id).toBe(B.id);
    store.deleteMeta(WORK_OWNER_META_KEY);
    expect(s.takeWork()).toBe(true);
    vi.spyOn(store, "setMetaIf").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    expect(() => s.releaseWork()).toThrow("database is locked");
    s.releaseWork();
    expect(store.getMeta(WORK_OWNER_META_KEY)).toBeUndefined();
  });

  it.each([
    ["ended", () => false, 0, true],
    ["lives, with an old mark", () => true, 60 * MIN, false],
    ["may live, with a mark of 9 minutes ago", () => undefined, 9 * MIN, false],
    ["may live, with a mark of 10 minutes ago", () => undefined, 10 * MIN, true],
  ])("a holder that %s", async (_what, isRunning, age, taken) => {
    const { s, put, status } = start({ lockedTick: { tick: A, isRunning } });
    hold(NOW - age);
    put("a");
    put("batch", { deadline: iso(NOW + 48 * H) });
    const c = counting({ direct: never });
    const pass = await s.pass({ anthropic: c.adapter });
    expect(pass.refused).toBe(!taken);
    expect(ids(pass.started).sort()).toEqual(taken ? ["a", "batch"] : []);
    expect(status("a")).toBe(taken ? "running" : "scheduled");
    expect(owner()!.id).toBe(taken ? A.id : B.id);
  });

  it("goes to one of two processes that both believe they hold the lock", async () => {
    const { s, put, store } = start({ maxRuns: 5, lockedTick: { tick: A, isRunning: () => true } });
    const other = new Scheduler({ dbPath: h.dbPath, feed: mockGridFeed(), signing: false, maxRuns: 5, lockedTick: { tick: B, isRunning: () => true } });
    try {
      const c = counting({ direct: never });
      put("a", { originCwd: "/a" });
      // Both read a free key; the other one writes first.
      const write = store.setMetaIf.bind(store);
      vi.spyOn(store, "setMetaIf").mockImplementationOnce((...args) => {
        expect(other.takeWork()).toBe(true);
        return write(...args);
      });
      expect(await s.pass({ anthropic: c.adapter })).toMatchObject({ refused: true, started: [] });
      expect(ids((await other.pass({ anthropic: c.adapter })).started)).toEqual(["a"]);
      put("b", { originCwd: "/b" });
      expect(await s.pass({ anthropic: c.adapter })).toMatchObject({ refused: true, started: [] });
      expect(ids((await other.pass({ anthropic: c.adapter })).started)).toEqual(["b"]);
    } finally {
      other.shutdown();
    }
  });

  it("is checked again inside each claim", async () => {
    const { s, put, store } = start({ maxRuns: 5 });
    put("a", { originCwd: "/a", scheduledFor: iso(NOW - 2 * MIN) });
    put("b", { originCwd: "/b" });
    const claim = store.claimRun.bind(store);
    vi.spyOn(store, "claimRun").mockImplementation((id, opts) => {
      if (id === "b") hold(NOW);
      return claim(id, opts);
    });
    const pass = await s.pass({ anthropic: counting({ direct: never }).adapter });
    expect(ids(pass.started)).toEqual(["a"]);
    expect(pass.refused).toBe(true);
    expect(store.claimBatch("b", { phase: "batch_submit", owner: A, checkRight: true })).toEqual({ claimed: false, why: "other_owner" });
  });
});

describe("the end of the process", () => {
  it("names a row that became due after the pass, and none that the pass left", async () => {
    const { s, put } = start();
    const adapters = { anthropic: counting({ direct: never }).adapter };
    put("a", { scheduledFor: iso(NOW - 2 * MIN) });
    put("b");
    put("later", { scheduledFor: iso(NOW + MIN) });
    await s.pass(adapters);
    expect(s.hasNewDue(adapters)).toBe(false);
    await vi.advanceTimersByTimeAsync(MIN);
    expect(s.hasNewDue(adapters)).toBe(true);
  });

  it("names a batch row that became due while the pass planned, and the next pass submits it", async () => {
    const mock = mockGridFeed();
    const { s, put, status } = start({
      feed: {
        source: mock.source,
        fetchForecast(region, hours) {
          put("batch", { deadline: iso(NOW + 48 * H) });
          return mock.fetchForecast(region, hours);
        },
      },
    });
    const adapters = { anthropic: counting().adapter };
    put("unplanned", { scheduledFor: iso(NOW + 5 * H), notBefore: iso(NOW + H), deadline: iso(NOW + 20 * H) });
    expect((await s.pass(adapters)).started).toEqual([]);
    expect(status("batch")).toBe("scheduled");
    expect(s.hasNewDue(adapters)).toBe(true);
    const { started } = await s.pass(adapters);
    expect(ids(started)).toEqual(["batch"]);
    expect(await started[0]!.done).toMatchObject({ status: "submitted" });
    expect(s.hasNewDue(adapters)).toBe(false);
  });

  it("ends a provider call as interrupted, and a poll as submitted; a submit goes on", async () => {
    const { s, put, store, status } = start();
    let answer!: () => void;
    const c = counting({ direct: never, poll: never, submit: () => new Promise<void>((resolve) => (answer = resolve)) });
    const adapters = { anthropic: c.adapter };
    put("direct");
    put("poll", { status: "submitted", batchId: "batch-1", deadline: iso(NOW + 48 * H) });
    const first = await s.pass(adapters);
    expect(ids(first.started).sort()).toEqual(["direct", "poll"]);
    s.stopCalls();
    const ended = await Promise.all(first.started.map((run) => run.done));
    expect(ended.map((e) => e!.status).sort()).toEqual(["retrying", "submitted"]);
    expect(store.listTaskEvents("direct").at(-1)).toMatchObject({ kind: "attempt_failed", details: { reason: "interrupted" } });
    expect(status("poll")).toBe("submitted");
    expect(store.runRegister().size).toBe(0);

    put("submit", { deadline: iso(NOW + 48 * H) });
    const second = await s.pass(adapters);
    const submit = second.started.find((run) => run.taskId === "submit")!;
    s.stopCalls();
    await settle();
    expect(status("submit")).toBe("running");
    answer();
    expect(await submit.done).toMatchObject({ status: "submitted" });
    expect(store.get("submit")!.batchId).toBe("batch-p");
  });

  it("reads the carbon budget at each check", async () => {
    let thresholdG = 1e9;
    const alerts: number[] = [];
    const { s, put } = start({ carbonBudget: () => ({ windowKind: "daily", thresholdG }), onCarbonAlert: (a) => void alerts.push(a.thresholdG) });
    put("a");
    await (await s.pass({ anthropic: counting().adapter })).started[0]!.done;
    await s.checkCarbonBudget(["a"]);
    thresholdG = 1e-9;
    await s.checkCarbonBudget(["a"]);
    expect(alerts).toEqual([1e-9]);
  });
});
