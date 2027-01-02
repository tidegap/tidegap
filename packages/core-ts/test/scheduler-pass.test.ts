/** A pass and the runs it starts: they overlap, and each keeps to its own row. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createJob, JOB_INTERRUPTED_ERROR, ProviderDeferError, Scheduler } from "../src/index.js";
import type { SchedulerOptions, TaskRecord } from "../src/index.js";
import { quotaResetConfigFromValues, resolveQuotaDeadline } from "../src/quota.js";
import { PROMPT_JOB } from "./jobs-harness.js";
import { A, body, counting, H, iso, MIN, never, NOW, passHarness, settle, type PassHarness } from "./pass-harness.js";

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
      // The result file is written between the refused write and the end of the run.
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
