/** Batch calls of a pass, what a dead owner leaves of one, and the direct run after a failed submit. */

import { afterEach, describe, expect, it, vi } from "vitest";

import { createJob, NonRetryableError, ProviderDeferError } from "../src/index.js";
import type { ProviderAdapter, SchedulerOptions, TaskRecord, TaskStore } from "../src/index.js";
import { BATCH_DOWNLOAD_LIMIT_MS, BATCH_LATE_DOWNLOAD_LIMIT_MS, BATCH_POLL_INTERVAL_MS, BATCH_STATUS_LIMIT_MS, BatchLane } from "../src/batch-lane.js";
import { BATCH_SUBMIT_INTERRUPTED_ERROR } from "../src/jobs.js";
import type { BatchPhase } from "../src/run-register.js";
import { PROMPT_JOB } from "./jobs-harness.js";
import { A, B, body, counting, H, iso, MIN, never, NOW, passHarness, settle, type PassHarness } from "./pass-harness.js";

let h: PassHarness;
const start = (opts: Partial<SchedulerOptions> = {}) => (h = passHarness(opts));
afterEach(() => h.done());

/** More than 24 h to its deadline, so it goes to the Batch API. */
const batchRow = (prompt = "p"): Partial<TaskRecord<unknown>> => ({ deadline: iso(NOW + 60 * H), scheduledFor: iso(NOW + 30 * H), bodyJson: body({ prompt }) });
const submitted = (id: string): Partial<TaskRecord<unknown>> => ({ ...batchRow(id), status: "submitted", batchId: `batch-${id}` });
/** Chosen among candidates. */
const routed: Partial<TaskRecord<unknown>> = {
  routingDecision: {
    weights: { carbon: 1, cost: 0, latency: 0 },
    considered: [{ provider: "anthropic", model: "m", estCarbonG: 1, estCostUsd: 0.01, latencyClass: 1, score: 0 }],
    chosen: "anthropic:m",
    reasoning: "lowest carbon",
  },
};
const spec = (id: string) => JSON.parse(h.store.get(id)!.bodyJson!) as Record<string, unknown>;

describe("the order of batch calls", () => {
  const rows = (...ids: string[]) => ids.map((taskId) => ({ taskId }) as TaskRecord<unknown>);

  it("takes turns, and asks for the row asked longest ago", () => {
    start();
    const lane = new BatchLane();
    const next = (submits: string[], polls: string[], now: number) => {
      const [call] = lane.order(rows(...submits), rows(...polls), now);
      if (call) lane.started(call, now);
      return call && `${call.phase} ${call.row.taskId}`;
    };
    expect(next(["s1"], ["a", "b"], 0)).toBe("batch_submit s1");
    expect(next(["s2"], ["a", "b"], 1)).toBe("batch_poll a");
    expect(next(["s2"], ["a", "b"], 2)).toBe("batch_submit s2");
    expect(next([], ["a", "b"], 3)).toBe("batch_poll b");
    expect(next([], ["a", "b"], 4)).toBeUndefined();
    expect(next([], ["b", "a"], 3 + BATCH_POLL_INTERVAL_MS)).toBe("batch_poll a");
  });
});

describe("the batch lane of a pass", () => {
  it("makes one call at a time, without a run slot", async () => {
    const { s, put, store } = start();
    const c = counting({ submit: never, direct: never });
    put("x", batchRow("x"));
    put("y", batchRow("y"));
    put("direct");
    const { started } = await s.pass({ anthropic: c.adapter });
    await s.pass({ anthropic: c.adapter });
    expect(started.map((r) => r.phase)).toEqual(["batch_submit", "provider_call"]);
    expect(c.submits).toHaveLength(1);
    expect(store.runRegister().size).toBe(2);
  });

  it("gives a poll its turn among 20 submits, and asks for a row once in 5 minutes", async () => {
    const { s, put, store } = start();
    const c = counting();
    for (let i = 0; i < 20; i++) put(`s${i}`, batchRow(`s${i}`));
    put("waits", submitted("waits"));
    const pass = async () => {
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all((await s.pass({ anthropic: c.adapter })).started.map((r) => r.done));
    };
    await pass();
    await pass();
    expect([c.submits.length, c.polls]).toEqual([1, ["batch-waits"]]);
    for (let i = 0; i < 19; i++) await pass();
    expect([c.submits.length, c.polls]).toEqual([20, ["batch-waits"]]);
    expect(store.list({ status: "submitted" })).toHaveLength(21);
    await vi.advanceTimersByTimeAsync(BATCH_POLL_INTERVAL_MS);
    await pass();
    await pass();
    // s0 was sent before the first poll, so it is asked for first.
    expect(c.polls).toEqual(["batch-waits", "batch-s0", "batch-waits"]);
    expect(store.runRegister().size).toBe(0);
  });

  it("keeps the batch id when the ledger refuses it, and sends the batch once", async () => {
    const { s, put, store, status } = start();
    const c = counting();
    put("x", batchRow("x"));
    const write = store.transitionIf.bind(store);
    vi.spyOn(store, "transitionIf").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    await s.pass({ anthropic: c.adapter });
    await settle();
    expect(status("x")).toBe("running");
    vi.mocked(store.transitionIf).mockImplementation(write);
    await s.pass({ anthropic: c.adapter });
    await settle();
    expect(store.get("x")).toMatchObject({ status: "submitted", batchId: "batch-x" });
    expect(c.submits).toEqual(["x"]);
  });
});

describe("our time limits of a batch read", () => {
  const late = { deadline: iso(NOW - 48 * H) };

  const download: ProviderAdapter["retrieveBatch"] = (_id, options) => {
    options?.onDownload?.();
    return never();
  };

  it.each<[string, number, ProviderAdapter["retrieveBatch"], Partial<TaskRecord<unknown>>]>([
    ["a status read, days past the deadline,", BATCH_STATUS_LIMIT_MS, never, late],
    ["a download, days past the deadline,", BATCH_LATE_DOWNLOAD_LIMIT_MS, download, late],
    ["a download before the deadline", BATCH_DOWNLOAD_LIMIT_MS, download, {}],
  ])("%s that runs into it leaves the row submitted", async (_what, limit, poll, deadline) => {
    const { s, put, store } = start();
    const c = counting({ poll });
    put("x", { ...submitted("x"), ...deadline });
    const { started } = await s.pass({ anthropic: c.adapter });
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(store.get("x")!.status).toBe("running");
    await vi.advanceTimersByTimeAsync(1);
    await started[0]!.done;
    expect(store.get("x")).toMatchObject({ status: "submitted", batchId: "batch-x" });
    expect(c.polls).toHaveLength(1);
  });

  it("an answer of the provider that late still ends the row as lost", async () => {
    const { s, put, status } = start();
    const c = counting({
      poll: () => {
        throw new NonRetryableError("no such batch");
      },
    });
    put("x", { ...submitted("x"), ...late });
    await (await s.pass({ anthropic: c.adapter })).started[0]!.done;
    expect(status("x")).toBe("failed");
  });
});

describe("a dead owner", () => {
  /** A row of a job, or a one-off row, which tick B claimed for a batch call before it died. */
  async function dead(phase: BatchPhase, job: boolean): Promise<string> {
    let id = "x";
    const row = phase === "batch_poll" ? submitted("x") : batchRow("x");
    if (job) {
      id = h.store.getJob((await createJob(h.s, PROMPT_JOB)).jobId)!.pendingTaskId!;
      h.store.upsert({ ...h.store.get(id)!, ...row, notBefore: undefined });
    } else h.put(id, row);
    expect(h.store.claimBatch(id, { phase, owner: B }).claimed).toBe(true);
    return id;
  }

  it.each([false, true])("in a poll leaves the row submitted (job row: %s)", async (job) => {
    const { s, store } = start();
    const c = counting();
    const id = await dead("batch_poll", job);
    await s.pass({ anthropic: c.adapter });
    await settle();
    expect(store.get(id)).toMatchObject({ status: "submitted", batchId: "batch-x" });
    expect(c.polls).toEqual(["batch-x"]);
    expect(store.runRegister().size).toBe(0);
  });

  // Right after the claim and in the submit are one state of the ledger.
  it.each([false, true])("in a submit fails the row for good, with nothing sent again (job row: %s)", async (job) => {
    const { s, store } = start();
    const c = counting();
    const id = await dead("batch_submit", job);
    await s.pass({ anthropic: c.adapter });
    await settle();
    expect(store.get(id)).toMatchObject({ status: "failed", error: expect.stringContaining(BATCH_SUBMIT_INTERRUPTED_ERROR) });
    expect([c.submits, c.direct]).toEqual([[], []]);
    expect(store.runRegister().size).toBe(0);
  });

  it("in a submit is settled by the serial tick too", async () => {
    const { s, store } = start();
    const c = counting();
    const id = await dead("batch_submit", false);
    await s.tick({ anthropic: c.adapter });
    expect(store.get(id)!.status).toBe("failed");
    expect([c.submits, c.direct]).toEqual([[], []]);
  });
});

describe("a poll that another tick registered, 10 minutes past its deadline", () => {
  it.each([
    [true, "running", []],
    [false, "submitted", ["batch-x"]],
  ])("is left to a live owner only (owner lives: %s)", async (lives, status, polls) => {
    const { s, put, store } = start({ lockedTick: { tick: A, isRunning: () => lives } });
    const c = counting();
    put("x", { ...submitted("x"), deadline: iso(NOW - 10 * MIN) });
    expect(store.claimBatch("x", { phase: "batch_poll", owner: B }).claimed).toBe(true);
    await s.tick({ anthropic: c.adapter });
    expect([store.get("x")!.status, c.polls]).toEqual([status, polls]);
  });
});

describe("a batch submit that fails", () => {
  const rejected = () => {
    throw Object.assign(new Error("batch rejected"), { status: 400 });
  };
  const overloaded = () => {
    throw Object.assign(new Error("overloaded"), { status: 503 });
  };

  it("puts a routed row back for a direct run, which the batch filter refuses", async () => {
    const { s, put, store } = start();
    const c = counting({ submit: rejected, direct: never });
    put("x", { ...batchRow("x"), ...routed });
    put("slot");
    const { started } = await s.pass({ anthropic: c.adapter });
    expect(await started[0]!.done).toBeUndefined();
    expect(store.get("x")).toMatchObject({ status: "scheduled", scheduledFor: iso(NOW) });
    expect(spec("x")).toMatchObject({ preferBatch: false });
    await s.pass({ anthropic: c.adapter });
    expect([c.submits, c.direct]).toEqual([["x"], ["p"]]);
  });

  it("makes its direct call in a later pass, under a claim of its own", async () => {
    const { s, put, status } = start();
    const c = counting({ submit: rejected });
    put("x", { ...batchRow("x"), ...routed });
    for (let i = 0; i < 2; i++) {
      await s.pass({ anthropic: c.adapter });
      await settle();
    }
    expect([c.submits, c.direct, status("x")]).toEqual([["x"], ["x"], "completed"]);
  });

  it("does not take the next occurrence of the series off the Batch API", async () => {
    const { s, put, store } = start();
    const c = counting({ submit: rejected });
    put("x", { ...batchRow("x"), ...routed, repeat: "daily", seriesId: "x" });
    await s.tick({ anthropic: c.adapter });
    const next = store.list({ seriesId: "x" }).find((r) => r.taskId !== "x")!;
    expect(next).toBeDefined();
    expect(spec(next.taskId)).not.toHaveProperty("preferBatch");
    expect(spec(next.taskId)).not.toHaveProperty("batchFailed");
  });

  const limited = () => {
    throw new ProviderDeferError("usage limit", new Date(Date.now() + 30 * MIN));
  };
  it.each([
    ["a retry after the direct run failed", overloaded],
    ["a direct run deferred by a usage limit", limited],
  ])("%s may batch again", async (_name, direct) => {
    const { s, put, status } = start();
    let works = false;
    const c = counting({ submit: () => (works ? undefined : rejected()), direct });
    put("x", { ...batchRow("x"), ...routed });
    const tick = s.tick({ anthropic: c.adapter });
    await vi.advanceTimersByTimeAsync(MIN);
    await tick;
    const calls = c.direct.length;
    expect([c.submits, calls > 0, status("x")]).toEqual([["x"], true, "scheduled"]);
    expect(spec("x")).not.toHaveProperty("preferBatch");
    expect(spec("x")).not.toHaveProperty("batchFailed");
    works = true;
    vi.setSystemTime(NOW + 2 * H);
    await s.tick({ anthropic: c.adapter });
    expect([c.submits, c.direct.length, status("x")]).toEqual([["x", "x"], calls, "submitted"]);
  });

  it.each([1, 2])("keeps a row off the Batch API that a usage limit refuses before its direct call (ticks in a row: %i)", async (times) => {
    const { s, put, status } = start();
    let limits = times;
    const c = counting({ submit: rejected, direct: () => (limits-- > 0 ? limited() : undefined) });
    // Its direct call, the first of each tick, meets the limit.
    put("a", { ...batchRow("a"), ...routed });
    put("b", { ...batchRow("b"), ...routed });
    const ofB = (calls: string[]) => calls.filter((prompt) => prompt === "b").length;
    for (let i = 0; i < times; i++) {
      vi.setSystemTime(NOW + i * H);
      await s.tick({ anthropic: c.adapter });
      expect([ofB(c.submits), ofB(c.direct), status("b")]).toEqual([1, 0, "scheduled"]);
    }
    vi.setSystemTime(NOW + times * H);
    await s.tick({ anthropic: c.adapter });
    expect([ofB(c.submits), ofB(c.direct), status("b")]).toEqual([1, 1, "completed"]);
  });

  describe("when the ledger refuses to queue the direct run", () => {
    /** The next `times` such writes throw, after `first`. */
    function refuse(times: number, first?: (write: TaskStore["transitionIf"]) => void): ReturnType<typeof vi.fn> {
      const write = h.store.transitionIf.bind(h.store);
      const refused = vi.fn();
      vi.spyOn(h.store, "transitionIf").mockImplementation((...args) => {
        if (args[0].status === "scheduled" && times-- > 0) {
          refused();
          first?.(write);
          throw new Error("database is locked");
        }
        return write(...args);
      });
      return refused;
    }

    it("writes it again before the due sweep of the same tick", async () => {
      const { s, put, status } = start();
      const c = counting({ submit: rejected });
      put("x", { ...batchRow("x"), ...routed });
      refuse(1);
      const result = await s.tick({ anthropic: c.adapter });
      expect([c.submits, c.direct, status("x")]).toEqual([["x"], ["x"], "completed"]);
      expect(result).toMatchObject({ inspected: 1, dispatched: 1, failed: 0, results: [{ taskId: "x", status: "completed" }] });
    });

    it("queues the rows at the end of the tick when the ledger is busy for longer: the next tick makes each direct call", async () => {
      const { s, put, status } = start();
      const c = counting({ submit: rejected });
      for (const id of ["x", "y"]) put(id, { ...batchRow(id), ...routed });
      refuse(5);
      const first = await s.tick({ anthropic: c.adapter });
      expect([c.direct, status("x"), status("y"), first.failed]).toEqual([[], "scheduled", "scheduled", 0]);
      await s.tick({ anthropic: c.adapter });
      expect([c.submits.sort(), c.direct.sort(), status("x"), status("y")]).toEqual([["x", "y"], ["x", "y"], "completed", "completed"]);
    });

    it("gives up after three more refusals at each try, with one failed entry and no direct call", async () => {
      const { s, put, status } = start();
      const c = counting({ submit: rejected });
      put("x", { ...batchRow("x"), ...routed });
      const refused = refuse(Infinity);
      const result = await s.tick({ anthropic: c.adapter });
      expect(refused).toHaveBeenCalledTimes(7);
      expect([c.submits, c.direct, status("x")]).toEqual([["x"], [], "running"]);
      expect(result).toMatchObject({ inspected: 1, failed: 1, results: [{ taskId: "x", status: "failed", error: expect.stringContaining("it was not run") }] });
    });

    it("leaves a row that was cancelled in between", async () => {
      const { s, put, store, status } = start();
      const c = counting({ submit: rejected });
      put("x", { ...batchRow("x"), ...routed });
      refuse(1, (write) => write({ ...store.get("x")!, status: "cancelled" }, ["running"]));
      const result = await s.tick({ anthropic: c.adapter });
      expect([c.submits, c.direct, status("x")]).toEqual([["x"], [], "cancelled"]);
      expect(result.results).toEqual([{ taskId: "x", status: "failed", error: expect.stringContaining("cancelled") }]);
    });
  });

  it("makes no direct call when its claim throws", async () => {
    const { s, put, store, status } = start();
    const c = counting({ submit: rejected });
    put("x", { ...batchRow("x"), ...routed });
    const claim = vi.spyOn(store, "claimRun").mockImplementation(() => {
      throw new Error("database is locked");
    });
    await s.tick({ anthropic: c.adapter });
    expect([c.submits, c.direct, status("x")]).toEqual([["x"], [], "scheduled"]);
    claim.mockRestore();
    await s.tick({ anthropic: c.adapter });
    expect([c.submits, c.direct, status("x")]).toEqual([["x"], ["x"], "completed"]);
  });

  // The counts of the release before the batch lane, for one tick.
  it.each([
    ["a rejected submit, routed", rejected, routed, 1, 1],
    ["a rejected submit", rejected, {}, 1, 0],
    ["an overloaded provider, routed", overloaded, routed, 4, 1],
    ["an overloaded provider", overloaded, {}, 4, 0],
  ])("calls the provider as often as before: %s", async (_name, submit, extra, submits, direct) => {
    const { s, put } = start();
    const c = counting({ submit });
    put("x", { ...batchRow("x"), ...extra });
    const tick = s.tick({ anthropic: c.adapter });
    await vi.advanceTimersByTimeAsync(MIN);
    await tick;
    expect([c.submits.length, c.direct.length]).toEqual([submits, direct]);
  });
});
