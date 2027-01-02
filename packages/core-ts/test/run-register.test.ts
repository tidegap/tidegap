/** The run register: what cannot be read is not "no run", and each run and each batch call has an identity of its own. */

import { afterEach, describe, expect, it, vi } from "vitest";

import { createJob, mockGridFeed, parseRunRegister, RunRegisterError, runKey, Scheduler, TaskStore } from "../src/index.js";
import type { ProviderAdapter, SchedulerOptions } from "../src/index.js";
import { RUN_REGISTER_META_KEY } from "../src/run-register.js";
import { PROMPT_JOB } from "./jobs-harness.js";
import { A, B, body, counting, H, iso, MIN, never, NOW, passHarness, settle, type PassHarness } from "./pass-harness.js";

let h: PassHarness;
const open: { close(): void }[] = [];
const start = (opts: Partial<SchedulerOptions> = {}) => (h = passHarness(opts));
afterEach(() => {
  for (const o of open.splice(0)) o.close();
  h.done();
});

const UNREADABLE = new RunRegisterError().message;
const write = (value: unknown) => h.store.setMeta(RUN_REGISTER_META_KEY, typeof value === "string" ? value : JSON.stringify(value));
const stored = () => JSON.parse(h.store.getMeta(RUN_REGISTER_META_KEY) ?? "{}") as Record<string, unknown>;
const command = (extra: Record<string, unknown> = {}) => body({ provider: "command", model: "shell", prompt: "true", ...extra });

describe("a register that cannot be read", () => {
  it.each(["{", "null", "7", "[]"])("%s starts no run, says so once, and keeps the value", async (raw) => {
    const { s, put, store, status } = start();
    const c = counting();
    put("a");
    write(raw);
    const first = await s.pass({ anthropic: c.adapter });
    expect(first).toMatchObject({ started: [], entries: [], messages: [UNREADABLE] });
    expect((await s.pass({ anthropic: c.adapter })).messages).toEqual([]);
    expect(await s.tick({ anthropic: c.adapter })).toMatchObject({ dispatched: 0, results: [] });
    await expect(s.expediteTask("a", { anthropic: c.adapter })).rejects.toThrow(UNREADABLE);
    expect(c.direct).toEqual([]);
    expect(status("a")).toBe("scheduled");
    expect(store.getMeta(RUN_REGISTER_META_KEY)).toBe(raw);
  });

  it("is cleared on the user's word only while it cannot be read", async () => {
    const { s, put, store } = start();
    put("a");
    write("{");
    expect(store.clearUnreadableRuns()).toBe(true);
    expect((await s.pass({ anthropic: counting({ direct: never }).adapter })).started).toHaveLength(1);
    expect(store.clearUnreadableRuns()).toBe(false);
    expect([...store.runRegister().keys()]).toEqual(["a"]);
  });

  it("does not lose the outcome of a run that goes on", async () => {
    const { s, put, status } = start();
    let end!: () => void;
    const c = counting({ direct: () => new Promise((resolve) => (end = resolve)) });
    put("a");
    const { started } = await s.pass({ anthropic: c.adapter });
    await settle();
    write("{");
    end();
    expect(await started[0]!.done).toMatchObject({ status: "completed" });
    expect(status("a")).toBe("completed");
  });
});

describe("one entry of a wrong shape", () => {
  const good = { taskId: "a", long: false, dispatchId: 1, owner: B, phase: "claimed" };
  it.each([
    ["no object", null],
    ["no dispatch id", { ...good, dispatchId: undefined }],
    ["another task's id", { ...good, taskId: "z" }],
    ["a pid that is text", { ...good, child: { pid: "4344", start: null } }],
    ["pid 1", { ...good, child: { pid: 1, start: "x" } }],
    ["a start that is a number", { ...good, child: { pid: 4344, start: 7 } }],
    ["a start that is cut", { ...good, child: { pid: 4344, start: "darwin:2026-11-05T09:3" } }],
    ["a linux start without its ticks", { ...good, child: { pid: 4344, start: "linux:boot-a:" } }],
    ["a start of no platform", { ...good, child: { pid: 4344, start: "Thu" } }],
    ["no phase", { ...good, phase: undefined }],
    ["a phase that is cut", { ...good, phase: "summ" }],
    ["a cut phase and a child", { ...good, phase: "summ", child: { pid: 4344, start: "linux:boot-a:5021" } }],
  ])("%s holds its own task and its job, and no other", async (_name, entry) => {
    // No process check can find the child, also where each other child is gone.
    const child = vi.fn((run: { unread?: unknown }) => (run.unread ? ("unproved" as const) : ("gone" as const)));
    const { s, put, store, status } = start({ lockedTick: { tick: A, isRunning: () => false, child } });
    const c = counting();
    put("a", { jobId: "job-1" });
    put("sibling", { jobId: "job-1" });
    put("free");
    write({ a: entry });
    for (let i = 0; i < 3; i++) await Promise.all((await s.pass({ anthropic: c.adapter })).started.map((r) => r.done));
    expect(["a", "sibling", "free"].map(status)).toEqual(["scheduled", "scheduled", "completed"]);
    expect(store.runRegister().get("a")).toMatchObject({ taskId: "a", jobId: "job-1", unread: { stored: JSON.parse(JSON.stringify(entry)) } });
    // The writes for the other run put back what was stored.
    expect(stored()).toEqual({ a: JSON.parse(JSON.stringify(entry)) });
  });

  it("goes when the user frees it", () => {
    const { put, store } = start();
    put("a");
    write({ a: null });
    expect(store.endRun("a", runKey(store.runRegister().get("a")!))).toBe(true);
    expect(store.runRegister().size).toBe(0);
  });

  it("reads each correct form of a child", () => {
    start();
    const starts = [null, "darwin:2026-11-05T09:30:00.000Z", "linux:4f1c-boot:5021"];
    const entries = [{ ...good }, ...starts.map((start) => ({ ...good, child: { pid: 4344, start } }))];
    for (const entry of entries) expect(parseRunRegister(JSON.stringify({ a: entry })).get("a")).toEqual(entry);
  });
});

describe("the identity of a batch claim", () => {
  const polls = { deadline: iso(NOW + 60 * H), scheduledFor: iso(NOW + 30 * H), status: "submitted" as const, batchId: "batch-x" };
  const claim = () => {
    const got = h.store.claimBatch("x", { phase: "batch_poll", owner: B, accepts: () => true });
    if (!got.claimed) throw new Error(got.why);
    return got;
  };

  it("differs for two claims of one row that share their dispatch id", () => {
    const { put, store } = start();
    put("x", polls);
    const first = claim();
    store.endRun("x", first.token!);
    store.upsert({ ...store.get("x")!, status: "submitted" });
    const second = claim();
    expect(second.dispatchId).toBe(first.dispatchId);
    const done = { ...store.get("x")!, status: "completed" as const };
    expect(store.endRun("x", first.token!)).toBe(false);
    expect(store.transitionIf(done, ["running"], undefined, undefined, first.token)).toBe(false);
    // A writer that knows only the dispatch is not this claim either.
    expect(store.transitionIf(done, ["running"], undefined, undefined, second.dispatchId)).toBe(false);
    expect(store.get("x")!.status).toBe("running");
    expect(store.transitionIf(done, ["running"], undefined, undefined, second.token)).toBe(true);
    expect(store.runRegister().size).toBe(0);
  });

  it("a late answer of an earlier poll neither settles nor frees the later one", async () => {
    const { s, put, store, status } = start();
    let answer!: (r: Awaited<ReturnType<NonNullable<ProviderAdapter["retrieveBatch"]>>>) => void;
    const c = counting({ poll: () => new Promise((resolve) => (answer = resolve)) });
    put("x", polls);
    const { started } = await s.pass({ anthropic: c.adapter });
    await settle();
    expect(c.polls).toEqual(["batch-x"]);
    // Another process judged the first poll dead and asks again.
    store.endRun("x", runKey(store.runRegister().get("x")!));
    store.upsert({ ...store.get("x")!, status: "submitted" });
    const later = claim();
    answer({ status: "completed", results: [{ text: "ok", model: "m" }] });
    expect(await started[0]!.done).toMatchObject({ status: "failed", dropped: true });
    expect(status("x")).toBe("running");
    expect(store.runRegister().get("x")!.token).toBe(later.token);
  });
});

describe("a direct start of a command", () => {
  const other = (tick = B): Scheduler => {
    const s = new Scheduler({ dbPath: h.dbPath, feed: mockGridFeed(), signing: false, lockedTick: { tick, isRunning: (t) => t.pid === process.pid } });
    open.push({ close: () => s.shutdown() });
    return s;
  };

  it.each(["command", "claude-code"] as const)("has an entry in the register while it runs (%s)", async (provider) => {
    const { put, store, status } = start();
    const library = new Scheduler({ dbPath: h.dbPath, feed: mockGridFeed(), signing: false });
    open.push({ close: () => library.shutdown() });
    let end!: () => void;
    const c = counting({ provider, batch: false, direct: () => new Promise((resolve) => (end = resolve)) });
    put("a", { jobId: "job-1", scheduledFor: iso(NOW + H), bodyJson: command({ provider, model: provider === "command" ? "shell" : "default" }) });
    put("sibling", { jobId: "job-1" });
    const run = library.expediteTask("a", { [provider]: c.adapter });
    await settle();
    expect(store.runRegister().get("a")).toMatchObject({ jobId: "job-1", owner: { pid: process.pid } });
    // A tick of another process neither judges it dead nor starts the next run of its job.
    const tick = other();
    const api = counting();
    await tick.pass({ [provider]: c.adapter, anthropic: api.adapter });
    await expect(library.expediteTask("sibling", { anthropic: api.adapter })).rejects.toThrow("sibling waits for the earlier run");
    expect([status("a"), status("sibling"), api.direct.length, c.direct.length]).toEqual(["running", "scheduled", 0, 1]);
    end();
    expect(await run).toMatchObject({ taskId: "a", status: "completed" });
    expect(store.runRegister().size).toBe(0);
  });

  it("waits for an earlier run of the task, and makes no call", async () => {
    const { s, put, store, status } = start({ lockedTick: undefined });
    const c = counting({ provider: "command", batch: false });
    put("a", { bodyJson: command() });
    write({ a: { taskId: "a", long: false, dispatchId: 1, owner: B, phase: "claimed" } });
    await expect(s.expediteTask("a", { command: c.adapter })).rejects.toThrow("a waits for the earlier run of this task to stop");
    expect([c.direct.length, status("a"), store.runRegister().size]).toEqual([0, "scheduled", 1]);
  });

  it("without its runner fails, with no entry", async () => {
    const { s, put, store } = start();
    put("a", { bodyJson: command({ provider: "claude-code", model: "default" }) });
    expect(await s.expediteTask("a", {})).toMatchObject({ taskId: "a", status: "failed" });
    expect(store.runRegister().size).toBe(0);
  });
});

describe("a job whose runs this host cannot start", () => {
  it("is not paused by four passes in two minutes, and is after three times the interval of a tick", async () => {
    const { s, store } = start();
    const { jobId } = await createJob(s, PROMPT_JOB);
    const pass = async () => {
      const id = store.getJob(jobId)!.pendingTaskId;
      if (id && store.get(id)!.status === "scheduled") store.upsert({ ...store.get(id)!, scheduledFor: iso(Date.now() - MIN), notBefore: undefined });
      return (await s.pass({})).entries.filter((e) => e.status === "failed").length;
    };
    let failed = 0;
    for (let i = 0; i < 4; i++) {
      failed += await pass();
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(failed).toBe(1);
    expect(store.getJob(jobId)).toMatchObject({ status: "active", consecutiveFailures: 1 });
    // The sweep of the pass after the third failure pauses it.
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(5 * MIN);
      await pass();
    }
    await pass();
    expect(store.getJob(jobId)!.status).toBe("paused");
  });
});
