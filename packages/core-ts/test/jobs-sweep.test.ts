/**
 * The job sweep (U3, KTD2 and KTD9): one live occurrence per active job,
 * outcomes, one retry per slot, auto-pause after three failed slots, skips,
 * catch-up, interrupted runs and the stop-flag-first rule.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  JOB_FINAL_FAILURES_META_KEY,
  JOB_INTERRUPTED_ERROR,
  JobActionError,
  mockGridFeed,
  jobHistory,
  NonRetryableError,
  pauseJob,
  prepareTick,
  removeJob,
  resumeJob,
  runJobNow,
  Scheduler,
  sweepJobs,
  TaskActionError,
  TaskStore,
  updateJob,
} from "../src/index.js";
import type { ProviderAdapter, TaskRecord, TickDetails } from "../src/index.js";
import { BATCH_SUBMIT_INTERRUPTED_ERROR } from "../src/jobs.js";
import { DAY, GRACE, H, LLM_LIMIT, MIN, PROMPT_JOB, T0, allSends, at, harness, job, live, llm, type Harness } from "./jobs-harness.js";

describe("job sweep", () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });
  afterEach(() => h.done());

  /** Expedite the job's pending occurrence and tick it with `adapter`. */
  async function runPending(jobId: string, adapter = llm()): Promise<TaskRecord<unknown>> {
    const id = h.store.getJob(jobId)!.pendingTaskId!;
    h.s.runNow(id);
    await h.s.tick({ anthropic: adapter });
    return h.store.get(id)!;
  }

  it("sweeping twice with no change keeps exactly one live occurrence", async () => {
    const j = await job(h.s);
    await sweepJobs(h.s);
    const second = await sweepJobs(h.s);
    expect(second.materialized).toEqual([]);
    expect(live(h.store, j.jobId).map((t) => t.taskId)).toEqual([`${j.jobId}~1`]);
  });

  it("a completed occurrence gets <job>~2 and last_outcome ok, and no series successor", async () => {
    const j = await job(h.s);
    expect((await runPending(j.jobId)).status).toBe("completed");
    const result = await sweepJobs(h.s);
    expect(result.materialized).toEqual([`${j.jobId}~2`]);
    expect(h.store.getJob(j.jobId)).toMatchObject({
      lastOutcome: "ok",
      lastTaskId: `${j.jobId}~1`,
      pendingTaskId: `${j.jobId}~2`,
      lastRunStartedAt: new Date(T0).toISOString(),
    });
    expect(h.store.list().map((t) => t.taskId).sort()).toEqual([`${j.jobId}~1`, `${j.jobId}~2`]);
    // Run-anchored: due 12 h to 24 h after the run.
    expect(h.store.get(`${j.jobId}~2`)).toMatchObject({
      notBefore: new Date(T0 + 12 * H).toISOString(),
      deadline: new Date(T0 + DAY).toISOString(),
    });
  });

  it("covers AE4: an occurrence overdue by 14 h runs once; one successor anchored to that run", async () => {
    const j = await job(h.s);
    at(T0 + DAY + 14 * H); // the machine slept past the deadline
    const prep = await prepareTick(h.s, { quotaConfig: {} });
    expect(prep.join("\n")).not.toContain("materialized");
    const result = await h.s.tick({ anthropic: llm() });
    expect(result.dispatched).toBe(1);
    await sweepJobs(h.s);
    const rows = live(h.store, j.jobId);
    expect(rows.map((t) => t.taskId)).toEqual([`${j.jobId}~2`]);
    expect(rows[0]!.notBefore).toBe(new Date(T0 + DAY + 14 * H + 12 * H).toISOString());
  });

  it("covers AE9: while an occurrence runs, the sweep makes nothing even when its next window opens", async () => {
    // A long run: caps big enough that it does not count as interrupted.
    const j = await job(h.s, { window: { start: "00:00", end: "08:00" }, caps: { llmTimeoutMs: DAY } });
    at(Date.parse("2026-10-21T07:00:00.000Z"));
    let release!: () => void;
    h.s.runNow(`${j.jobId}~1`);
    const tick = h.s.tick({ anthropic: llm({ gate: new Promise<void>((r) => (release = r)) }) });
    await new Promise((r) => setTimeout(r, 10));
    at(Date.parse("2026-10-22T00:30:00.000Z")); // the next slot opened
    expect((await sweepJobs(h.s)).materialized).toEqual([]);
    release();
    await tick;
    expect((await sweepJobs(h.s)).materialized).toEqual([`${j.jobId}~2`]);
  });

  it("a failure with 5 h left retries once after 30 min; a second failure counts and moves on", async () => {
    const j = await job(h.s, { deadline: new Date(T0 + 5 * H) });
    await runPending(j.jobId, llm({ fail: "boom" }));
    const first = await sweepJobs(h.s);
    expect(first.retried).toEqual([`${j.jobId}~1r`]);
    expect(h.store.get(`${j.jobId}~1r`)).toMatchObject({
      notBefore: new Date(T0 + 30 * MIN).toISOString(),
      deadline: new Date(T0 + 5 * H).toISOString(),
    });
    expect(h.store.getJob(j.jobId)).toMatchObject({ consecutiveFailures: 0, retryUsed: 1, lastOutcome: "failed" });
    at(T0 + 40 * MIN);
    await runPending(j.jobId, llm({ fail: "boom" }));
    const second = await sweepJobs(h.s);
    expect(second.retried).toEqual([]);
    expect(second.materialized).toEqual([`${j.jobId}~2`]);
    expect(h.store.getJob(j.jobId)).toMatchObject({ consecutiveFailures: 1, retryUsed: 0 });
  });

  it("a failure after the command step ran is not retried: the retry would run the command again", async () => {
    const j = await job(h.s, { deadline: new Date(T0 + 5 * H) });
    const summarizeFailed: ProviderAdapter = {
      provider: "anthropic",
      ready: true,
      dispatch: async () => {
        throw new NonRetryableError("summarize: boom", { steps: ["command", "prompt"] });
      },
    };
    await runPending(j.jobId, summarizeFailed);
    const result = await sweepJobs(h.s);
    expect(result.retried).toEqual([]);
    expect(h.store.getJob(j.jobId)).toMatchObject({ consecutiveFailures: 1, pendingTaskId: `${j.jobId}~2` });
  });

  it("a job run failed during a Batch submit is not retried and counts toward auto-pause", async () => {
    // The provider may hold a batch for the run: a retry could run it twice.
    const j = await job(h.s, { deadline: new Date(T0 + 3 * DAY) });
    const id = `${j.jobId}~1`;
    expect(h.store.claimScheduled(id)).toBe(true);
    // What a forced stop writes (Scheduler.failHeldRuns, phase batch_submit).
    expect(
      h.store.transitionIf(
        { ...h.store.get(id)!, status: "failed", completedAt: new Date().toISOString(), error: BATCH_SUBMIT_INTERRUPTED_ERROR },
        ["running"],
        undefined,
        { kind: "failed", actor: "tick", details: { reason: "interrupted", phase: "batch_submit", job_id: j.jobId } },
      ),
    ).toBe(true);
    const result = await sweepJobs(h.s);
    expect(result.retried).toEqual([]);
    expect(h.store.getJob(j.jobId)).toMatchObject({ consecutiveFailures: 1, lastOutcome: "failed", pendingTaskId: `${j.jobId}~2` });
    expect(h.store.get(`${j.jobId}~1r`)).toBeUndefined();
  });

  it("a failure with 10 min left is not retried and counts", async () => {
    const j = await job(h.s, { deadline: new Date(T0 + 10 * MIN) });
    await runPending(j.jobId, llm({ fail: "boom" }));
    const result = await sweepJobs(h.s);
    expect(result.retried).toEqual([]);
    expect(h.store.getJob(j.jobId)).toMatchObject({ consecutiveFailures: 1, pendingTaskId: `${j.jobId}~2` });
  });

  it("a retry at 07:45 in a 00:00-08:00 slot keeps the 08:00 deadline", async () => {
    const j = await job(h.s, { window: { start: "00:00", end: "08:00" } });
    at(Date.parse("2026-10-21T07:15:00.000Z"));
    await runPending(j.jobId, llm({ fail: "boom" }));
    await sweepJobs(h.s);
    expect(h.store.get(`${j.jobId}~1r`)).toMatchObject({
      notBefore: "2026-10-21T07:45:00.000Z",
      deadline: "2026-10-21T08:00:00.000Z",
    });
  });

  it("covers AE8: three failed slots in a row pause the job with the first error line", async () => {
    const j = await job(h.s);
    let now = T0;
    for (let slot = 1; slot <= 3; slot++) {
      // Fail each slot 10 min before its deadline, so no retry fits.
      now = Date.parse(h.store.get(h.store.getJob(j.jobId)!.pendingTaskId!)!.deadline!) - 10 * MIN;
      at(now);
      await runPending(j.jobId, llm({ fail: "mailbox locked\n    at fetch (imap.js:1)" }));
      const result = await sweepJobs(h.s);
      expect(result.autoPaused).toEqual(slot === 3 ? [j.jobId] : []);
    }
    expect(h.store.getJob(j.jobId)).toMatchObject({
      status: "paused",
      pauseReason: "auto: mailbox locked",
      pausedAt: new Date(now).toISOString(),
      pauseNotifiedAt: undefined,
      consecutiveFailures: 3,
      pendingTaskId: undefined,
    });
    expect(live(h.store, j.jobId)).toEqual([]);
  });

  it("a usage-limit deferral puts the occurrence back and does not count", async () => {
    const j = await job(h.s);
    const row = await runPending(j.jobId, llm({ defer: new Date(T0 + 2 * H) }));
    expect(row.status).toBe("scheduled");
    expect((await sweepJobs(h.s)).materialized).toEqual([]);
    expect(h.store.getJob(j.jobId)).toMatchObject({ consecutiveFailures: 0, pendingTaskId: `${j.jobId}~1` });
  });

  it("a skip (plain cancel) materializes the successor, keeps the counter, is no last run and moves the deadline later", async () => {
    const j = await job(h.s);
    h.s.cancelTask(`${j.jobId}~1`);
    await sweepJobs(h.s);
    expect(h.store.getJob(j.jobId)).toMatchObject({ lastOutcome: undefined, lastTaskId: undefined, consecutiveFailures: 0 });
    const second = h.store.get(`${j.jobId}~2`)!;
    expect(Date.parse(second.deadline!)).toBeGreaterThan(Date.parse(h.store.get(`${j.jobId}~1`)!.deadline!));
    h.s.cancelTask(`${j.jobId}~2`);
    await sweepJobs(h.s);
    expect(Date.parse(h.store.get(`${j.jobId}~3`)!.deadline!)).toBeGreaterThan(Date.parse(second.deadline!));
  });

  it("a running occurrence older than its time limits fails as interrupted and gets a retry", async () => {
    const j = await job(h.s);
    const id = `${j.jobId}~1`;
    expect(h.store.claimScheduled(id)).toBe(true);
    // An event without recorded limits: the limits a run gets now apply.
    h.store.recordEvent(id, { kind: "dispatched", actor: "tick" });
    at(T0 + allSends(LLM_LIMIT) + GRACE - MIN); // each send of the anthropic call, plus grace: not yet
    expect((await sweepJobs(h.s)).interrupted).toEqual([]);
    at(T0 + allSends(LLM_LIMIT) + GRACE + MIN);
    const result = await sweepJobs(h.s);
    expect(result.interrupted).toEqual([id]);
    expect(h.store.get(id)).toMatchObject({ status: "failed", error: JOB_INTERRUPTED_ERROR });
    expect(result.retried).toEqual([`${id}r`]);
  });

  it("the time rule uses the limits the dispatched event recorded", async () => {
    const j = await job(h.s);
    const id = `${j.jobId}~1`;
    expect(h.store.claimScheduled(id)).toBe(true);
    const limits = {
      command_timeout: { value_s: 1800, source: "default" },
      llm_timeout: { value_s: 600, source: "setting" },
    };
    h.store.recordEvent(id, { kind: "dispatched", actor: "tick", details: { limits } });
    at(T0 + 30 * MIN + allSends(LLM_LIMIT) + GRACE - MIN); // 30 min, each send of 10 min, plus grace: not yet
    expect((await sweepJobs(h.s)).interrupted).toEqual([]);
    at(T0 + 30 * MIN + allSends(LLM_LIMIT) + GRACE + MIN);
    expect((await sweepJobs(h.s)).interrupted).toEqual([id]);
  });

  describe("the time rule counts each send retryWithBackoff can make of the run's call", () => {
    // The default limits: an API runner's LLM limit 10 min, claude-code's 30 min, a command 30 min.
    const LLM = LLM_LIMIT;

    /** A running occurrence of a new job whose sync dispatch at T0 recorded `details`, as the tick writes it. */
    async function running(extra: Parameters<typeof job>[1], details: Record<string, unknown>): Promise<string> {
      const j = await job(h.s, extra);
      const id = `${j.jobId}~1`;
      expect(h.store.claimScheduled(id)).toBe(true);
      h.store.recordEvent(id, { kind: "dispatched", actor: "tick", details });
      return id;
    }
    async function interruptedAt(ms: number): Promise<string[]> {
      at(ms);
      return (await sweepJobs(h.s)).interrupted;
    }

    it("an API run is kept past its limit and grace while it may resend, and freed with its retry past every send", async () => {
      const limits = { llm_timeout: { value_s: LLM / 1000, source: "default" } };
      const id = await running({}, { provider: "anthropic", model: "m", limits });
      expect(await interruptedAt(T0 + LLM + GRACE + MIN)).toEqual([]);
      expect(await interruptedAt(T0 + allSends(LLM) + GRACE - 1_000)).toEqual([]);
      expect(h.store.get(id)!.status).toBe("running");
      at(T0 + allSends(LLM) + GRACE + 1_000);
      const result = await sweepJobs(h.s);
      expect(result.interrupted).toEqual([id]);
      expect(h.store.get(id)).toMatchObject({ status: "failed", error: JOB_INTERRUPTED_ERROR });
      expect(result.retried).toEqual([`${id}r`]);
    });

    it("a claude-code run is sent once (its errors carry no status): limit plus grace, as before", async () => {
      const template = { runner: "prompt" as const, prompt: "tidy the notes", provider: "claude-code" as const, tools: "none" as const };
      const id = await running({ template }, { provider: "claude-code", model: "m" });
      expect(await interruptedAt(T0 + 30 * MIN + GRACE - 1_000)).toEqual([]);
      expect(await interruptedAt(T0 + 30 * MIN + GRACE + 1_000)).toEqual([id]);
    });

    it("a command run without a summarize step has no LLM limit: command limit plus grace, as before", async () => {
      const template = { runner: "command" as const, command: "df -h", cwd: "/tmp", secrets: [] };
      const id = await running({ template }, { provider: "command", model: "none" });
      expect(await interruptedAt(T0 + 30 * MIN + GRACE - 1_000)).toEqual([]);
      expect(await interruptedAt(T0 + 30 * MIN + GRACE + 1_000)).toEqual([id]);
    });

    it("a command run's summarize step is resent: command limit plus each send of the summarize call plus grace", async () => {
      const template = { runner: "command" as const, command: "df -h", cwd: "/tmp", secrets: [], summarize: { prompt: "anything odd?", provider: "anthropic" as const } };
      const id = await running({ template }, { provider: "command", model: "none" });
      expect(await interruptedAt(T0 + 30 * MIN + allSends(LLM) + GRACE - 1_000)).toEqual([]);
      expect(await interruptedAt(T0 + 30 * MIN + allSends(LLM) + GRACE + 1_000)).toEqual([id]);
    });

    it("a polled Batch row counts from its deadline with its limit once: the poll is not sent with the LLM limit", async () => {
      const j = await job(h.s, { deadline: new Date(T0 + 3 * DAY) });
      const id = `${j.jobId}~1`;
      h.store.recordEvent(id, { kind: "dispatched", actor: "tick", details: { batch_id: "b1" } });
      expect(h.store.claimScheduled(id)).toBe(true);
      expect(h.store.transitionIf({ ...h.store.get(id)!, batchId: "b1" }, ["running"])).toBe(true);
      at(T0 + 3 * DAY + LLM + GRACE - 1_000);
      await sweepJobs(h.s);
      expect(h.store.get(id)!.status).toBe("running");
      at(T0 + 3 * DAY + LLM + GRACE + 1_000);
      await sweepJobs(h.s);
      expect(h.store.get(id)).toMatchObject({ status: "submitted", batchId: "b1" });
    });
  });

  it("a run whose recorded limit is none is never freed by time", async () => {
    const j = await job(h.s);
    const id = `${j.jobId}~1`;
    expect(h.store.claimScheduled(id)).toBe(true);
    h.store.recordEvent(id, { kind: "dispatched", actor: "tick", details: { limits: { llm_timeout: { value_s: "none", source: "task" } } } });
    at(T0 + 2 * DAY);
    expect((await sweepJobs(h.s)).interrupted).toEqual([]);
    expect(h.store.get(id)!.status).toBe("running");
  });

  it("a run the machine slept through is not interrupted: its age counts on awake time", async () => {
    const j = await job(h.s);
    const id = `${j.jobId}~1`;
    const boot = T0 - DAY;
    expect(h.store.claimScheduled(id)).toBe(true);
    h.store.recordEvent(id, { kind: "dispatched", actor: "tick", details: { sleep: { boot_at: boot, slept_ms: 1_000 } } });
    at(T0 + 8 * H); // the Mac slept for 7 h 58 min of these 8 h
    const asleep = { boot_at: boot, slept_ms: 1_000 + 8 * H - 2 * MIN };
    expect((await sweepJobs(h.s, new Date(), { sleepNow: asleep })).interrupted).toEqual([]);
    expect((await prepareTick(h.s, { quotaConfig: {}, sleepNow: asleep })).join("\n")).not.toContain("interrupted");
    expect(h.store.get(id)!.status).toBe("running");
    // Awake for a minute more than every send of the call and grace.
    const awake = { boot_at: boot, slept_ms: 1_000 + 8 * H - (allSends(LLM_LIMIT) + GRACE + MIN) };
    expect((await sweepJobs(h.s, new Date(), { sleepNow: awake })).interrupted).toEqual([id]);
  });

  it("a page or CLI action never fails a running occurrence as interrupted", async () => {
    const j = await job(h.s);
    const id = `${j.jobId}~1`;
    expect(h.store.claimScheduled(id)).toBe(true);
    h.store.recordEvent(id, { kind: "dispatched", actor: "tick" });
    at(T0 + 8 * H);
    await pauseJob(h.s, j.jobId);
    expect(h.store.get(id)!.status).toBe("running");
  });

  it("a job's Batch row a killed tick left running goes back to submitted; the next tick polls it", async () => {
    const j = await job(h.s, { deadline: new Date(T0 + 3 * DAY) });
    const id = `${j.jobId}~1`;
    h.store.recordEvent(id, { kind: "dispatched", actor: "tick", details: { batch_id: "b1" } });
    expect(h.store.claimScheduled(id)).toBe(true);
    // The poll claims submitted -> running and writes no new event.
    expect(h.store.transitionIf({ ...h.store.get(id)!, batchId: "b1" }, ["running"])).toBe(true);
    at(T0 + DAY);
    expect((await sweepJobs(h.s)).interrupted).toEqual([]);
    expect(h.store.get(id)!.status).toBe("running");
    at(T0 + 3 * DAY + 21 * MIN);
    const result = await sweepJobs(h.s);
    expect(result.interrupted).toEqual([]);
    expect(result.messages).toEqual([`job ${j.jobId}: ${id} back to submitted: the tick stopped while it polled the batch`]);
    expect(h.store.get(id)).toMatchObject({ status: "submitted", batchId: "b1" });
    expect(h.store.get(id)!.error).toBeUndefined();
    const polled: string[] = [];
    const batch: ProviderAdapter = {
      ...llm(),
      dispatchBatch: async () => {
        throw new Error("no new batch");
      },
      retrieveBatch: async (batchId) => {
        polled.push(batchId);
        return { status: "completed", results: [{ text: "mail digest", model: "m", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }] };
      },
    };
    await h.s.tick({ anthropic: batch });
    expect(polled).toEqual(["b1"]);
    expect(h.store.get(id)).toMatchObject({ status: "completed", batchId: "b1" });
  });

  describe("under the tick lock, a run with tick details follows the tick's process, not the caps", () => {
    const DEAD: TickDetails = { id: "tick-dead", pid: 4343 };
    const LIVE: TickDetails = { id: "tick-live", pid: 4444 };
    const UNKNOWN: TickDetails = { id: "tick-unknown", pid: 4545 };
    /** A scheduler on the same ledger that holds the tick lock; LIVE's process runs, UNKNOWN's cannot be judged, every other is gone. */
    const locked = () =>
      new Scheduler({
        store: h.store,
        feed: mockGridFeed(),
        signing: false,
        rng: () => 0,
        defaultRegion: "DE",
        lockedTick: {
          tick: { id: "tick-this", pid: 4242 },
          isRunning: (t) => (t.id === LIVE.id ? true : t.id === UNKNOWN.id ? undefined : false),
        },
      });

    it("a run of a dead tick fails as interrupted at once, with no wait for the caps, and gets its retry", async () => {
      const j = await job(h.s);
      const id = `${j.jobId}~1`;
      expect(h.store.claimScheduled(id)).toBe(true);
      h.store.recordEvent(id, { kind: "dispatched", actor: "tick", details: { tick: DEAD } });
      at(T0 + MIN);
      const result = await sweepJobs(locked());
      expect(result.interrupted).toEqual([id]);
      expect(h.store.get(id)).toMatchObject({ status: "failed", error: JOB_INTERRUPTED_ERROR });
      expect(result.retried).toEqual([`${id}r`]);
    });

    it("a run of a live tick is left alone past its time limits; the same row without the lock keeps the time rule", async () => {
      const j = await job(h.s);
      const id = `${j.jobId}~1`;
      expect(h.store.claimScheduled(id)).toBe(true);
      h.store.recordEvent(id, { kind: "dispatched", actor: "tick", details: { tick: LIVE } });
      at(T0 + 8 * H);
      expect((await sweepJobs(locked())).interrupted).toEqual([]);
      expect(h.store.get(id)!.status).toBe("running");
      expect((await sweepJobs(h.s)).interrupted).toEqual([id]);
    });

    it("a run of a tick the host cannot judge keeps the time rule", async () => {
      const j = await job(h.s);
      const id = `${j.jobId}~1`;
      expect(h.store.claimScheduled(id)).toBe(true);
      h.store.recordEvent(id, { kind: "dispatched", actor: "tick", details: { tick: UNKNOWN } });
      at(T0 + MIN);
      expect((await sweepJobs(locked())).interrupted).toEqual([]);
      expect(h.store.get(id)!.status).toBe("running");
      at(T0 + 8 * H);
      expect((await sweepJobs(locked())).interrupted).toEqual([id]);
      expect(h.store.get(id)).toMatchObject({ status: "failed", error: JOB_INTERRUPTED_ERROR });
    });

    it("a Batch row of a dead tick goes back to submitted with its batch id", async () => {
      const j = await job(h.s, { deadline: new Date(T0 + 3 * DAY) });
      const id = `${j.jobId}~1`;
      h.store.recordEvent(id, { kind: "dispatched", actor: "tick", details: { batch_id: "b1", tick: DEAD } });
      expect(h.store.claimScheduled(id)).toBe(true);
      expect(h.store.transitionIf({ ...h.store.get(id)!, batchId: "b1" }, ["running"])).toBe(true);
      at(T0 + MIN);
      const result = await sweepJobs(locked());
      expect(result.interrupted).toEqual([]);
      expect(h.store.get(id)).toMatchObject({ status: "submitted", batchId: "b1" });
    });
  });

  it("a job's Batch row with an LLM limit of none still goes back to submitted after its deadline: no LLM time limit applies to a Batch run", async () => {
    const j = await job(h.s, { deadline: new Date(T0 + 3 * DAY), caps: { llmTimeoutMs: "none" } });
    const id = `${j.jobId}~1`;
    h.store.recordEvent(id, { kind: "dispatched", actor: "tick", details: { batch_id: "b1" } });
    expect(h.store.claimScheduled(id)).toBe(true);
    expect(h.store.transitionIf({ ...h.store.get(id)!, batchId: "b1" }, ["running"])).toBe(true);
    at(T0 + 3 * DAY + 4 * MIN); // the deadline plus 5 min grace: not yet
    await sweepJobs(h.s);
    expect(h.store.get(id)!.status).toBe("running");
    at(T0 + 3 * DAY + 6 * MIN);
    expect((await sweepJobs(h.s)).messages).toContain(`job ${j.jobId}: ${id} back to submitted: the tick stopped while it polled the batch`);
    expect(h.store.get(id)).toMatchObject({ status: "submitted", batchId: "b1" });
  });

  it("a running row with no dispatched event (the tick died in the claim) fails as interrupted after its deadline", async () => {
    const j = await job(h.s);
    const id = `${j.jobId}~1`;
    expect(h.store.claimScheduled(id)).toBe(true);
    at(T0 + DAY + 14 * MIN);
    expect((await sweepJobs(h.s)).interrupted).toEqual([]);
    at(T0 + DAY + 16 * MIN);
    const result = await sweepJobs(h.s);
    expect(result.interrupted).toEqual([id]);
    expect(h.store.get(id)).toMatchObject({ status: "failed", error: JOB_INTERRUPTED_ERROR });
    // Past its deadline: no retry run, so a Batch submit a killed tick cut off is not sent again.
    expect(result.retried).toEqual([]);
    expect((await sweepJobs(h.s)).retried).toEqual([]);
    expect(h.store.get(`${j.jobId}~1r`)).toBeUndefined();
  });

  it("a second pending occurrence next to the tracked one is cancelled as a duplicate", async () => {
    const j = await job(h.s);
    await h.s.materializeOccurrence(
      {
        taskId: `${j.jobId}~9`,
        jobId: j.jobId,
        earliest: new Date(T0).toISOString(),
        deadline: new Date(T0 + DAY).toISOString(),
        title: j.title,
        bodyJson: h.store.get(`${j.jobId}~1`)!.bodyJson!,
      },
      { job_id: j.jobId, seq: 9, anchor: "run" },
    );
    await sweepJobs(h.s);
    expect(live(h.store, j.jobId).map((t) => t.taskId)).toEqual([`${j.jobId}~1`]);
    expect(h.store.get(`${j.jobId}~9`)!.status).toBe("cancelled");
    expect(h.s.listTaskEvents(`${j.jobId}~9`).at(-1)!.details).toMatchObject({ reason: "duplicate" });
  });

  it("a calendar job's successor is the next local slot after the run", async () => {
    const j = await job(h.s, { window: { start: "00:00", end: "08:00" } });
    at(Date.parse("2026-10-21T03:00:00.000Z"));
    expect((await runPending(j.jobId)).status).toBe("completed");
    await sweepJobs(h.s);
    expect(h.store.get(`${j.jobId}~2`)).toMatchObject({
      notBefore: "2026-10-22T00:00:00.000Z",
      deadline: "2026-10-22T08:00:00.000Z",
    });
  });

  it("a run-now occurrence that fails before dispatch late in its slot moves on to the next slot", async () => {
    const j = await job(h.s, { window: { start: "00:00", end: "08:00" } });
    at(Date.parse("2026-10-21T07:45:00.000Z")); // 15 min left: no retry
    const id = `${j.jobId}~1`;
    h.s.runNow(id); // clears notBefore
    expect(h.store.transitionIf({ ...h.store.get(id)!, status: "failed", error: "no adapter" }, ["scheduled"])).toBe(true);
    await sweepJobs(h.s);
    expect(h.store.get(`${j.jobId}~2`)).toMatchObject({
      notBefore: "2026-10-22T00:00:00.000Z",
      deadline: "2026-10-22T08:00:00.000Z",
    });
  });

  it("resume inside a calendar slot the job already ran in waits for the next slot", async () => {
    const j = await job(h.s, { window: { start: "10:00", end: "20:00" } });
    expect((await runPending(j.jobId)).status).toBe("completed"); // ran at 12:00 in today's slot
    await sweepJobs(h.s);
    at(T0 + H);
    await pauseJob(h.s, j.jobId);
    at(T0 + 2 * H);
    await resumeJob(h.s, j.jobId);
    const rows = live(h.store, j.jobId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ notBefore: "2026-10-21T10:00:00.000Z", deadline: "2026-10-21T20:00:00.000Z" });
  });

  it("retryTask refuses a job occurrence: the job retries failed runs itself", async () => {
    const j = await job(h.s);
    await runPending(j.jobId, llm({ fail: "boom" }));
    await sweepJobs(h.s);
    await expect(h.s.retryTask(`${j.jobId}~1`, { anthropic: llm() })).rejects.toBeInstanceOf(TaskActionError);
    expect(h.store.get(`${j.jobId}~1`)!.status).toBe("failed");
  });

  it("a sweep whose insert crosses a pause cancels its own insert (stop flag first)", async () => {
    const j = await job(h.s);
    h.s.cancelTask(`${j.jobId}~1`); // skipped: the next sweep inserts ~2
    const insert = h.store.insertIfAbsent.bind(h.store);
    h.store.insertIfAbsent = (record, event) => {
      const inserted = insert(record, event);
      // Another process pauses the job right after the insert.
      const current = h.store.getJob(j.jobId)!;
      h.store.updateJobIf({ ...current, status: "paused", pauseReason: "manual" }, current.revision);
      h.store.insertIfAbsent = insert;
      return inserted;
    };
    await sweepJobs(h.s);
    expect(h.store.get(`${j.jobId}~2`)!.status).toBe("cancelled");
    expect(live(h.store, j.jobId)).toEqual([]);
    expect(h.store.getJob(j.jobId)!.status).toBe("paused");
  });

  it("an occurrence inserted without its job write is adopted, not duplicated", async () => {
    const j = await job(h.s);
    h.s.cancelTask(`${j.jobId}~1`);
    // A crash between the insert and the job write left ~2 untracked.
    await h.s.materializeOccurrence(
      {
        taskId: `${j.jobId}~2`,
        jobId: j.jobId,
        earliest: new Date(T0).toISOString(),
        deadline: new Date(T0 + DAY).toISOString(),
        title: j.title,
        bodyJson: h.store.get(`${j.jobId}~1`)!.bodyJson!,
      },
      { job_id: j.jobId, seq: 2, anchor: "run" },
    );
    await sweepJobs(h.s);
    expect(live(h.store, j.jobId).map((t) => t.taskId)).toEqual([`${j.jobId}~2`]);
    expect(h.store.getJob(j.jobId)).toMatchObject({ pendingTaskId: `${j.jobId}~2`, nextSeq: 3 });
  });

  it("a paused job's running occurrence finishes with no successor", async () => {
    const j = await job(h.s);
    let release!: () => void;
    h.s.runNow(`${j.jobId}~1`);
    const tick = h.s.tick({ anthropic: llm({ gate: new Promise<void>((r) => (release = r)) }) });
    await new Promise((r) => setTimeout(r, 10));
    await pauseJob(h.s, j.jobId);
    release();
    await tick;
    await sweepJobs(h.s);
    expect(h.store.getJob(j.jobId)).toMatchObject({ status: "paused", lastOutcome: "ok", pendingTaskId: undefined });
    expect(live(h.store, j.jobId)).toEqual([]);
  });
});

describe("prepareTick", () => {
  it("runs the job sweep and the quota sweep; a throwing job sweep is logged and the quota sweep still runs", async () => {
    const h = harness();
    try {
      await h.s.enqueueProviderCall(
        { type: "provider_call", provider: "anthropic", model: "claude-sonnet-5", prompt: "weekly report" },
        { deadline: new Date(T0 + 6 * H), deadlineKind: "quota_reset", quotaProvider: "claude" },
      );
      const j = await job(h.s);
      h.s.cancelTask(`${j.jobId}~1`);
      const ok = await prepareTick(h.s, { quotaConfig: {} });
      expect(ok).toContain(`materialized job occurrence ${j.jobId}~2`);
      expect(ok.some((m) => m.startsWith('quota provider "claude" is not configured'))).toBe(true);
      h.store.listJobs = () => {
        throw new Error("disk I/O error");
      };
      const broken = await prepareTick(h.s, { quotaConfig: {} });
      expect(broken).toContain("job sweep: cannot read the ledger: disk I/O error");
      expect(broken.some((m) => m.startsWith('quota provider "claude" is not configured'))).toBe(true);
    } finally {
      h.done();
    }
  });
});

describe("job sweep and actions under races (follow-ups U1)", () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });
  afterEach(() => h.done());

  /** Run `during` right after the next insert, as if another writer landed while the sweep awaits the forecast. */
  function afterNextInsert(during: () => void): void {
    const insert = h.store.insertIfAbsent.bind(h.store);
    h.store.insertIfAbsent = (record, event) => {
      h.store.insertIfAbsent = insert;
      const inserted = insert(record, event);
      during();
      return inserted;
    };
  }

  /** A tick claims `taskId` right after the next read of it, so the reader holds a stale pending copy. */
  function claimAfterNextRead(taskId: string): void {
    const get = h.store.get.bind(h.store);
    h.store.get = (id) => {
      const row = get(id);
      if (id === taskId) {
        h.store.get = get;
        expect(h.store.claimScheduled(taskId)).toBe(true);
      }
      return row;
    };
  }

  const reasonOf = (taskId: string) => h.s.listTaskEvents(taskId).filter((e) => e.kind === "cancelled").at(-1)?.details.reason;
  const bodyOf = (taskId: string) => JSON.parse(h.store.get(taskId)!.bodyJson!) as { prompt: string; model: string };

  /** Skip ~1, then edit the job right after the sweep inserts ~2 from the old template. */
  async function editDuringInsert(jobId: string, patch: Parameters<typeof updateJob>[2]): Promise<void> {
    h.s.cancelTask(`${jobId}~1`);
    let edit: Promise<unknown> | undefined;
    afterNextInsert(() => {
      edit = updateJob(h.s, jobId, patch);
    });
    await sweepJobs(h.s);
    await edit;
  }

  /** A crash between the sweep's insert of `taskId` (old template) and its job write left the row untracked. */
  async function crashOrphan(jobId: string, taskId: string, earliest: number, deadline: number, anchor: string): Promise<void> {
    await h.s.materializeOccurrence(
      {
        taskId,
        jobId,
        earliest: new Date(earliest).toISOString(),
        deadline: new Date(deadline).toISOString(),
        title: h.store.getJob(jobId)!.title,
        bodyJson: h.store.get(`${jobId}~1`)!.bodyJson!,
      },
      { job_id: jobId, seq: Number(/~(\d+)/.exec(taskId)![1]), anchor },
    );
  }

  it("an edit that lands after the sweep's insert cancels the stale row as edited; the live row has the new prompt", async () => {
    const j = await job(h.s);
    await editDuringInsert(j.jobId, { template: { ...PROMPT_JOB.template, prompt: "check the new inbox" } });
    expect(h.store.get(`${j.jobId}~2`)!.status).toBe("cancelled");
    expect(reasonOf(`${j.jobId}~2`)).toBe("edited");
    const rows = live(h.store, j.jobId);
    expect(rows).toHaveLength(1);
    expect(bodyOf(rows[0]!.taskId).prompt).toBe("check the new inbox");
    expect(h.store.getJob(j.jobId)!.pendingTaskId).toBe(rows[0]!.taskId);
  });

  it("the same race with a model-only edit cancels the stale row; the live row has the new model", async () => {
    const j = await job(h.s);
    await editDuringInsert(j.jobId, { template: { ...PROMPT_JOB.template, model: "claude-opus-5" } });
    expect(reasonOf(`${j.jobId}~2`)).toBe("edited");
    const rows = live(h.store, j.jobId);
    expect(rows).toHaveLength(1);
    expect(bodyOf(rows[0]!.taskId).model).toBe("claude-opus-5");
  });

  it("the same race with a title-only edit adopts the inserted row", async () => {
    const j = await job(h.s);
    await editDuringInsert(j.jobId, { title: "Inbox digest" });
    expect(live(h.store, j.jobId).map((t) => t.taskId)).toEqual([`${j.jobId}~2`]);
    expect(h.store.getJob(j.jobId)).toMatchObject({ title: "Inbox digest", pendingTaskId: `${j.jobId}~2` });
  });

  it("an edit after a crash left a stale orphan cancels it as edited and makes a live row of the new template at once", async () => {
    const j = await job(h.s);
    h.s.cancelTask(`${j.jobId}~1`);
    await crashOrphan(j.jobId, `${j.jobId}~2`, T0, T0 + DAY, "run");
    const edited = await updateJob(h.s, j.jobId, { template: { ...PROMPT_JOB.template, prompt: "check the new inbox" } });
    expect(reasonOf(`${j.jobId}~2`)).toBe("edited");
    const rows = live(h.store, j.jobId);
    expect(rows.map((t) => t.taskId)).toEqual([`${j.jobId}~3`]);
    expect(bodyOf(`${j.jobId}~3`).prompt).toBe("check the new inbox");
    expect(edited).toMatchObject({ pendingTaskId: `${j.jobId}~3`, nextSeq: 4 });
  });

  it("an edit after a crash left a stale orphan another process cancels first does not adopt it; the new row takes the next free sequence", async () => {
    const j = await job(h.s);
    h.s.cancelTask(`${j.jobId}~1`);
    await crashOrphan(j.jobId, `${j.jobId}~2`, T0, T0 + DAY, "run");
    const get = h.store.get.bind(h.store);
    h.store.get = (id) => {
      const row = get(id);
      if (id === `${j.jobId}~2`) {
        h.store.get = get;
        const other = new Scheduler({ dbPath: h.dbPath, feed: mockGridFeed(), signing: false });
        try {
          other.cancelTask(id);
        } finally {
          other.shutdown();
        }
      }
      return row;
    };
    const edited = await updateJob(h.s, j.jobId, { template: { ...PROMPT_JOB.template, prompt: "check the new inbox" } });
    // The race ran: the hook put the plain read back.
    expect(h.store.get).toBe(get);
    expect(h.store.get(`${j.jobId}~2`)!.status).toBe("cancelled");
    expect(live(h.store, j.jobId).map((t) => t.taskId)).toEqual([`${j.jobId}~3`]);
    expect(edited).toMatchObject({ pendingTaskId: `${j.jobId}~3`, nextSeq: 4 });
  });

  it("an edit after a crash left a stale retry orphan makes a regular row of the new template; the failure is not counted", async () => {
    const j = await job(h.s, { deadline: new Date(T0 + 5 * H) });
    h.s.runNow(`${j.jobId}~1`);
    await h.s.tick({ anthropic: llm({ fail: "boom" }) });
    await crashOrphan(j.jobId, `${j.jobId}~1r`, T0 + 30 * MIN, T0 + 5 * H, "retry");
    const edited = await updateJob(h.s, j.jobId, { template: { ...PROMPT_JOB.template, prompt: "check the new inbox" } });
    expect(reasonOf(`${j.jobId}~1r`)).toBe("edited");
    expect(live(h.store, j.jobId).map((t) => t.taskId)).toEqual([`${j.jobId}~2`]);
    expect(bodyOf(`${j.jobId}~2`).prompt).toBe("check the new inbox");
    expect(edited).toMatchObject({ pendingTaskId: `${j.jobId}~2`, nextSeq: 3, retryUsed: 0, consecutiveFailures: 0, lastOutcome: "failed" });
  });

  it("a pause that read the row as pending before a tick claimed it leaves the run alone; it completes with no successor", async () => {
    const j = await job(h.s);
    const id = `${j.jobId}~1`;
    claimAfterNextRead(id);
    await pauseJob(h.s, j.jobId);
    expect(h.store.get(id)!.status).toBe("running");
    expect(h.store.transitionIf({ ...h.store.get(id)!, status: "completed", completedAt: new Date().toISOString() }, ["running"])).toBe(true);
    await sweepJobs(h.s);
    expect(h.store.get(id)!.status).toBe("completed");
    expect(h.store.getJob(j.jobId)).toMatchObject({ status: "paused", lastOutcome: "ok", pendingTaskId: undefined });
    expect(live(h.store, j.jobId)).toEqual([]);
  });

  it("the sweep's duplicate cancel never cancels a row a tick claimed between its read and its cancel", async () => {
    const j = await job(h.s);
    const dup = `${j.jobId}~9`;
    await h.s.materializeOccurrence(
      {
        taskId: dup,
        jobId: j.jobId,
        earliest: new Date(T0).toISOString(),
        deadline: new Date(T0 + DAY).toISOString(),
        title: j.title,
        bodyJson: h.store.get(`${j.jobId}~1`)!.bodyJson!,
      },
      { job_id: j.jobId, seq: 9, anchor: "run" },
    );
    claimAfterNextRead(dup);
    await sweepJobs(h.s);
    expect(h.store.get(dup)!.status).toBe("running");
  });

  it.each([
    { last: "removed", row: "cancelled", reason: "removed" },
    { last: "paused", row: "cancelled", reason: "paused" },
    { last: "active", row: "scheduled", reason: undefined },
  ] as const)("a sweep whose three job writes all miss, the last leaving the job $last, leaves its insert $row", async ({ last, row, reason }) => {
    const j = await job(h.s);
    h.s.cancelTask(`${j.jobId}~1`);
    const write = h.store.updateJobIf.bind(h.store);
    let misses = 0;
    h.store.updateJobIf = (next, revision) => {
      // Another writer moves the job before each sweep write; the third time it sets the final status.
      const current = h.store.getJob(j.jobId)!;
      misses++;
      write({ ...current, status: misses === 3 ? last : current.status }, current.revision);
      if (misses === 3) h.store.updateJobIf = write;
      return write(next, revision);
    };
    const result = await sweepJobs(h.s);
    expect(misses).toBe(3);
    expect(result.messages.join("\n")).toContain("kept changing");
    expect(h.store.get(`${j.jobId}~2`)!.status).toBe(row);
    expect(reasonOf(`${j.jobId}~2`)).toBe(reason);
    if (last !== "active") {
      expect(live(h.store, j.jobId)).toEqual([]);
      return;
    }
    // An active job keeps the row: the next sweep adopts it.
    await sweepJobs(h.s);
    expect(live(h.store, j.jobId).map((t) => t.taskId)).toEqual([`${j.jobId}~2`]);
    expect(h.store.getJob(j.jobId)!.pendingTaskId).toBe(`${j.jobId}~2`);
  });

  it("run now right after the third failed slot, before any sweep, gives the auto-pause reason", async () => {
    const j = await job(h.s);
    const current = h.store.getJob(j.jobId)!;
    // Two failed slots already; this slot's retry is spent.
    expect(h.store.updateJobIf({ ...current, consecutiveFailures: 2, retryUsed: 1 }, current.revision)).toBe(true);
    h.s.runNow(`${j.jobId}~1`);
    await h.s.tick({ anthropic: llm({ fail: "mailbox quota exceeded\nat line 2" }) });
    const refusal = runJobNow(h.s, j.jobId);
    await expect(refusal).rejects.toThrow("job is paused");
    await expect(refusal).rejects.toThrow("mailbox quota exceeded");
    expect(h.store.getJob(j.jobId)!.status).toBe("paused");
  });

  it("updateJob applies with the current expected revision or none; a stale one is refused as stale_revision", async () => {
    const j = await job(h.s);
    const a = await updateJob(h.s, j.jobId, { title: "A" }, { expectedRevision: j.revision });
    expect(a.title).toBe("A");
    expect((await updateJob(h.s, j.jobId, { title: "B" })).title).toBe("B");
    const stale = updateJob(h.s, j.jobId, { title: "C" }, { expectedRevision: j.revision });
    await expect(stale).rejects.toBeInstanceOf(JobActionError);
    await expect(stale).rejects.toMatchObject({ code: "conflict", reason: "stale_revision" });
    expect(h.store.getJob(j.jobId)!.title).toBe("B");
  });

  describe("a host with no sleep reading and a dispatch that carried one", () => {
    const boot = T0 - DAY;
    async function runningWithSleep(): Promise<string> {
      const j = await job(h.s);
      const id = `${j.jobId}~1`;
      expect(h.store.claimScheduled(id)).toBe(true);
      h.store.recordEvent(id, { kind: "dispatched", actor: "tick", details: { sleep: { boot_at: boot, slept_ms: 1_000 } } });
      return id;
    }

    it("keeps the run while the wall age is past the time limits but before deadline plus the limits", async () => {
      const id = await runningWithSleep();
      at(T0 + 8 * H);
      expect((await sweepJobs(h.s)).interrupted).toEqual([]);
      expect((await sweepJobs(h.s, new Date(), { sleepNow: null })).interrupted).toEqual([]);
      at(T0 + DAY + allSends(LLM_LIMIT) + GRACE - MIN); // deadline T0 + 1 day, plus each send of the call and grace
      expect((await sweepJobs(h.s, new Date(), { sleepNow: null })).interrupted).toEqual([]);
      expect(h.store.get(id)!.status).toBe("running");
    });

    it("fails the run as interrupted once the wall age passes deadline plus the limits", async () => {
      const id = await runningWithSleep();
      at(T0 + DAY + allSends(LLM_LIMIT) + GRACE + MIN);
      expect((await sweepJobs(h.s)).interrupted).toEqual([id]);
      expect(h.store.get(id)).toMatchObject({ status: "failed", error: JOB_INTERRUPTED_ERROR });
    });

    it("a host that reads the counter and saw no sleep still fails it at the time limits (v1 rule)", async () => {
      const id = await runningWithSleep();
      at(T0 + allSends(LLM_LIMIT) + GRACE + MIN);
      expect((await sweepJobs(h.s, new Date(), { sleepNow: { boot_at: boot, slept_ms: 1_000 } })).interrupted).toEqual([id]);
    });
  });

  it("with 200 finished rows the sweep reads live rows only, and history returns the newest 20", async () => {
    const j = await job(h.s);
    const base = h.store.get(`${j.jobId}~1`)!;
    for (let i = 1; i <= 200; i++) {
      const enqueuedAt = new Date(T0 - (201 - i) * H).toISOString();
      h.store.insertIfAbsent({ ...base, taskId: `${j.jobId}~old${i}`, status: "completed", enqueuedAt, completedAt: enqueuedAt });
    }
    const filters: Array<Parameters<typeof h.store.list>[0]> = [];
    const list = h.store.list.bind(h.store);
    h.store.list = (filter) => {
      filters.push(filter);
      return list(filter);
    };
    await sweepJobs(h.s);
    const jobReads = filters.filter((f) => f?.jobId === j.jobId);
    expect(jobReads.length).toBeGreaterThan(0);
    for (const f of jobReads) expect([...(f!.status as string[])].sort()).toEqual(["queued", "running", "scheduled", "submitted"]);
    h.store.list = list;
    const history = jobHistory(h.s, j.jobId);
    expect(history).toHaveLength(20);
    expect(history.slice(0, 3).map((e) => e.taskId)).toEqual([`${j.jobId}~1`, `${j.jobId}~old200`, `${j.jobId}~old199`]);
  });

  it("a corrupt template row is skipped and the other job is still swept; resume refuses it", async () => {
    const bad = await job(h.s);
    const good = await job(h.s, { title: "Disk report" });
    const db = (h.store as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db;
    db.prepare(`UPDATE jobs SET template_json = '{not json' WHERE job_id = ?`).run(bad.jobId);
    h.s.cancelTask(`${good.jobId}~1`);
    const result = await sweepJobs(h.s);
    expect(result.materialized).toEqual([`${good.jobId}~2`]);
    expect(live(h.store, bad.jobId).map((t) => t.taskId)).toEqual([`${bad.jobId}~1`]);
    await expect(resumeJob(h.s, bad.jobId)).rejects.toThrow("corrupt template");
  });
});

describe("job lifetime", () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });
  afterEach(() => h.done());

  async function runPending(jobId: string, adapter = llm()): Promise<TaskRecord<unknown>> {
    const id = h.store.getJob(jobId)!.pendingTaskId!;
    h.s.runNow(id);
    await h.s.tick({ anthropic: adapter });
    return h.store.get(id)!;
  }

  it("covers AE1: a job with count 2 ends after its second completed slot, with no pending run", async () => {
    const j = await job(h.s, { count: 2 });
    expect(h.store.getJob(j.jobId)).toMatchObject({ runsLeft: 2 });
    await runPending(j.jobId);
    await sweepJobs(h.s);
    expect(h.store.getJob(j.jobId)).toMatchObject({ status: "active", runsLeft: 1, pendingTaskId: `${j.jobId}~2` });
    at(T0 + 13 * H);
    await runPending(j.jobId);
    const result = await sweepJobs(h.s);
    expect(result.materialized).toEqual([]);
    expect(h.store.getJob(j.jobId)).toMatchObject({
      status: "ended",
      endReason: "count",
      endedAt: new Date(T0 + 13 * H).toISOString(),
      endNotifiedAt: undefined,
      runsLeft: 0,
      pendingTaskId: undefined,
      lastTaskId: `${j.jobId}~2`,
    });
    expect(live(h.store, j.jobId)).toEqual([]);
    // An ended job is left alone by later sweeps.
    expect((await sweepJobs(h.s)).materialized).toEqual([]);
  });

  for (const hostTz of [undefined, "Pacific/Kiritimati"]) {
    it(`covers AE2: until 2026-11-17 in Europe/Berlin with a 22:00-08:00 window runs the 17 November slot, then ends (host TZ ${hostTz ?? "default"})`, async () => {
      const prev = process.env.TZ;
      if (hostTz) process.env.TZ = hostTz;
      try {
        at(Date.parse("2026-11-16T12:00:00.000Z"));
        const j = await job(h.s, { timeZone: "Europe/Berlin", window: { start: "22:00", end: "08:00" }, until: "2026-11-17" });
        expect(h.store.get(`${j.jobId}~1`)!.notBefore).toBe("2026-11-16T21:00:00.000Z");
        at(Date.parse("2026-11-16T22:00:00.000Z"));
        await runPending(j.jobId);
        at(Date.parse("2026-11-17T07:30:00.000Z"));
        await sweepJobs(h.s);
        expect(h.store.get(`${j.jobId}~2`)!.notBefore).toBe("2026-11-17T21:00:00.000Z");
        at(Date.parse("2026-11-17T22:00:00.000Z"));
        await runPending(j.jobId);
        const result = await sweepJobs(h.s);
        expect(result.ended).toEqual([j.jobId]);
        expect(h.store.getJob(j.jobId)).toMatchObject({ status: "ended", endReason: "until", pendingTaskId: undefined });
        expect(h.store.list({ jobId: j.jobId }).map((t) => t.taskId).sort()).toEqual([`${j.jobId}~1`, `${j.jobId}~2`]);
      } finally {
        if (prev === undefined) delete process.env.TZ;
        else process.env.TZ = prev;
      }
    });
  }

  it("an ISO instant until: a slot whose earliest equals the instant is not made", async () => {
    // Run-anchored daily: the second occurrence's earliest is 12 h after the first run.
    const j = await job(h.s, { until: new Date(T0 + 12 * H).toISOString() });
    await runPending(j.jobId);
    expect((await sweepJobs(h.s)).ended).toEqual([j.jobId]);
    expect(live(h.store, j.jobId)).toEqual([]);
  });

  it("a failure with a retry left takes nothing off the runs; the retry's final failure takes one", async () => {
    const j = await job(h.s, { deadline: new Date(T0 + 5 * H), count: 3 });
    await runPending(j.jobId, llm({ fail: "boom" }));
    await sweepJobs(h.s);
    expect(h.store.getJob(j.jobId)).toMatchObject({ runsLeft: 3, pendingTaskId: `${j.jobId}~1r` });
    at(T0 + 40 * MIN);
    await runPending(j.jobId, llm({ fail: "boom" }));
    await sweepJobs(h.s);
    expect(h.store.getJob(j.jobId)).toMatchObject({ runsLeft: 2, pendingTaskId: `${j.jobId}~2` });
  });

  it("a skipped slot and an edit's cancel take nothing off the runs", async () => {
    const j = await job(h.s, { count: 2 });
    h.s.cancelTask(`${j.jobId}~1`);
    await sweepJobs(h.s);
    expect(h.store.getJob(j.jobId)).toMatchObject({ runsLeft: 2, lastOutcome: undefined, pendingTaskId: `${j.jobId}~2` });
    await updateJob(h.s, j.jobId, { title: "Renamed" });
    expect(h.store.getJob(j.jobId)).toMatchObject({ runsLeft: 2, status: "active", pendingTaskId: `${j.jobId}~3` });
  });

  it("a failed slot whose retry an edit replaced takes nothing off the runs", async () => {
    const j = await job(h.s, { deadline: new Date(T0 + 5 * H), count: 2 });
    await runPending(j.jobId, llm({ fail: "boom" }));
    await sweepJobs(h.s);
    expect(h.store.getJob(j.jobId)!.pendingTaskId).toBe(`${j.jobId}~1r`);
    await updateJob(h.s, j.jobId, { template: { ...PROMPT_JOB.template, prompt: "another prompt" } });
    expect(h.store.getJob(j.jobId)).toMatchObject({ runsLeft: 2, status: "active" });
  });

  it("the third failed slot that is also the last one ends the job instead of pausing it", async () => {
    const j = await job(h.s, { count: 3 });
    let result!: Awaited<ReturnType<typeof sweepJobs>>;
    for (let slot = 1; slot <= 3; slot++) {
      at(Date.parse(h.store.get(h.store.getJob(j.jobId)!.pendingTaskId!)!.deadline!) - 10 * MIN);
      await runPending(j.jobId, llm({ fail: "mailbox locked" }));
      result = await sweepJobs(h.s);
    }
    expect(result.autoPaused).toEqual([]);
    expect(result.ended).toEqual([j.jobId]);
    expect(h.store.getJob(j.jobId)).toMatchObject({
      status: "ended",
      endReason: "count",
      lastOutcome: "failed",
      pauseReason: undefined,
      consecutiveFailures: 3,
    });
  });

  it("a paused job whose until day passed is ended by the sweep with no run", async () => {
    const j = await job(h.s, { until: "2026-10-22" });
    await pauseJob(h.s, j.jobId);
    at(Date.parse("2026-10-23T00:30:00.000Z"));
    expect((await sweepJobs(h.s)).ended).toEqual([j.jobId]);
    expect(h.store.getJob(j.jobId)).toMatchObject({ status: "ended", endReason: "until", pendingTaskId: undefined });
    expect(live(h.store, j.jobId)).toEqual([]);
  });

  it("edit: an until before the pending slot ends the job at once; none clears the bounds", async () => {
    const a = await job(h.s, { window: { start: "22:00", end: "23:00" } });
    // T0 is 12:00Z; the pending slot starts today 22:00 UTC. Ending today keeps it; an instant before it ends the job.
    await updateJob(h.s, a.jobId, { until: "2026-10-20" });
    expect(h.store.getJob(a.jobId)).toMatchObject({ status: "active", until: "2026-10-20" });
    await updateJob(h.s, a.jobId, { until: new Date(T0 + 5 * H).toISOString() });
    expect(h.store.getJob(a.jobId)).toMatchObject({ status: "ended", endReason: "until", pendingTaskId: undefined });
    expect(live(h.store, a.jobId)).toEqual([]);

    const b = await job(h.s, { until: "2026-12-01", count: 5 });
    await updateJob(h.s, b.jobId, { until: null, count: null });
    expect(h.store.getJob(b.jobId)).toMatchObject({ until: undefined, runsLeft: undefined, status: "active" });
    await updateJob(h.s, b.jobId, { count: 7 });
    expect(h.store.getJob(b.jobId)!.runsLeft).toBe(7);
  });

  it("edit: a zone change that moves the kept until day into the past is refused", async () => {
    // T0 is 20 October 12:00Z; in Pacific/Kiritimati (UTC+14) it is already 21 October.
    const j = await job(h.s, { timeZone: "UTC", window: { start: "22:00", end: "23:00" }, until: "2026-10-20" });
    await expect(updateJob(h.s, j.jobId, { timeZone: "Pacific/Kiritimati" })).rejects.toThrow(/has passed/);
    expect(h.store.getJob(j.jobId)).toMatchObject({ status: "active", timeZone: "UTC", until: "2026-10-20" });
  });

  it("run now on a job that its sweep just ended names the end", async () => {
    const j = await job(h.s, { count: 1 });
    await runPending(j.jobId);
    await expect(runJobNow(h.s, j.jobId)).rejects.toThrow("job ended (its runs are done); add a new job");
    expect(h.store.getJob(j.jobId)!.status).toBe("ended");
  });

  it("refuses a count out of range and an until in the past", async () => {
    for (const extra of [{ count: 0 }, { count: 1001 }, { count: 1.5 }, { until: "2026-10-19" }, { until: new Date(T0 - MIN).toISOString() }, { until: "next week" }]) {
      await expect(job(h.s, extra)).rejects.toMatchObject({ code: "invalid" });
    }
    // T0 is Tuesday 20 October: a Monday job that ends on Wednesday would never run.
    await expect(job(h.s, { cadence: { kind: "weekly", days: ["mon"] }, until: "2026-10-21" })).rejects.toThrow(
      /comes before the first run \(2026-10-26T00:00:00.000Z\)/,
    );
    expect(h.store.listJobs()).toEqual([]);
    const j = await job(h.s);
    await expect(updateJob(h.s, j.jobId, { until: "2026-10-19" })).rejects.toThrow(/has passed/);
  });

  it("an ended job refuses edit, pause, resume and run now; remove works", async () => {
    const j = await job(h.s, { count: 1 });
    await runPending(j.jobId);
    await sweepJobs(h.s);
    expect(h.store.getJob(j.jobId)!.status).toBe("ended");
    for (const act of [
      () => updateJob(h.s, j.jobId, { title: "x" }),
      () => pauseJob(h.s, j.jobId),
      () => resumeJob(h.s, j.jobId),
      () => runJobNow(h.s, j.jobId),
    ]) {
      await expect(act()).rejects.toThrow("job ended (its runs are done); add a new job");
    }
    const { removeJob } = await import("../src/index.js");
    expect((await removeJob(h.s, j.jobId)).status).toBe("removed");
  });
});

describe("wake for jobs: the decision after the run (KTD9)", () => {
  const S = "5e55a0b1-2222-4333-8444-955566667777";
  const S2 = "77aa0b1c-3333-4444-8555-a66677778888";
  const MATCH = { on: "match" as const, pattern: "^ALERT", sessionId: S, agent: "claude-code" };
  const FAILURES = { on: "failures" as const, sessionId: S, agent: "claude-code" };
  let h: Harness;
  beforeEach(() => {
    h = harness();
    h.store.setMeta("session_notices_since", "2026-01-01T00:00:00.000Z");
  });
  afterEach(() => h.done());

  /** An adapter whose run prints `text`, or fails with `fail`. */
  const says = (text: string): ProviderAdapter => ({
    provider: "anthropic",
    ready: true,
    async dispatch(model) {
      return { text, model, provider: "anthropic", raw: null };
    },
  });

  async function runPending(jobId: string, adapter: ProviderAdapter): Promise<TaskRecord<unknown>> {
    const id = h.store.getJob(jobId)!.pendingTaskId!;
    h.s.runNow(id);
    await h.s.tick({ anthropic: adapter });
    return h.store.get(id)!;
  }

  const notices = () => h.store.listSessionNotices({ sessionId: S });
  const events = (taskId: string) => h.store.listTaskEvents(taskId).filter((e) => e.kind === "session_notice");

  it("covers AE3: a completed run whose text matches gets one session_notice {matched, wake}; the output is not in it", async () => {
    const j = await job(h.s, { wake: MATCH });
    const run = await runPending(j.jobId, says("ALERT disk 91%"));
    const result = await sweepJobs(h.s);
    expect(result.sessionNotices).toEqual([run.taskId]);
    const [event] = events(run.taskId);
    expect(event!.details).toEqual({ reasons: ["matched"], wake: true, completed_at: run.completedAt });
    expect(JSON.stringify(event!.details)).not.toContain("disk");
    expect(notices().map((n) => [n.record.taskId, n.jobNotice])).toEqual([[run.taskId, { reasons: ["matched"], wake: true }]]);
    // A second sweep writes nothing more.
    await sweepJobs(h.s);
    expect(events(run.taskId)).toHaveLength(1);
  });

  /** The third failed slot of a job bound to a session; the sweep that pauses it has not run. */
  async function thirdFailure(): Promise<{ jobId: string; runId: string }> {
    const j = await job(h.s, { wake: FAILURES });
    const current = h.store.getJob(j.jobId)!;
    expect(h.store.updateJobIf({ ...current, consecutiveFailures: 2, retryUsed: 1 }, current.revision)).toBe(true);
    const run = await runPending(j.jobId, llm({ fail: "boom" }));
    return { jobId: j.jobId, runId: run.taskId };
  }
  /** What another process reads in the ledger file. */
  const onDisk = (jobId: string, runId: string) => {
    const other = new TaskStore({ dbPath: h.dbPath });
    try {
      return { status: other.getJob(jobId)!.status, notices: other.listTaskEvents(runId).filter((e) => e.kind === "session_notice").map((e) => e.details) };
    } finally {
      other.close();
    }
  };

  it("a process that dies right after the update that pauses a job: the notice is in the ledger", async () => {
    const { jobId, runId } = await thirdFailure();
    let seen: ReturnType<typeof onDisk> | undefined;
    const atomically = h.store.atomically.bind(h.store);
    h.store.atomically = ((fn: () => unknown) => {
      const done = atomically(fn);
      if (!seen && h.store.getJob(jobId)!.status === "paused") {
        seen = onDisk(jobId, runId);
        throw new Error("the process died");
      }
      return done;
    }) as typeof h.store.atomically;
    await sweepJobs(h.s);
    expect(seen).toMatchObject({ status: "paused", notices: [{ reasons: ["failed"], wake: true }] });
  });

  it("a process that dies inside that update leaves neither the pause nor the notice, and the next sweep writes both once", async () => {
    const { jobId, runId } = await thirdFailure();
    const write = h.store.updateJobIf.bind(h.store);
    h.store.updateJobIf = (next, revision) => {
      write(next, revision);
      throw new Error("the process died");
    };
    await sweepJobs(h.s);
    expect(onDisk(jobId, runId)).toEqual({ status: "active", notices: [] });
    h.store.updateJobIf = write;
    await sweepJobs(h.s);
    await sweepJobs(h.s);
    expect(onDisk(jobId, runId)).toMatchObject({ status: "paused", notices: [{ reasons: ["failed"] }] });
    expect(onDisk(jobId, runId).notices).toHaveLength(1);
  });

  it("a sweep of one job leaves the others as they are", async () => {
    const [a, b] = [await job(h.s), await job(h.s)];
    await runPending(a.jobId, says("ok"));
    await runPending(b.jobId, says("ok"));
    expect((await sweepJobs(h.s, new Date(), { jobId: b.jobId })).materialized).toEqual([`${b.jobId}~2`]);
    expect(h.store.getJob(a.jobId)!.pendingTaskId).toBe(`${a.jobId}~1`);
  });

  it("the wake pattern tests the run's output, never its summary", async () => {
    const summarized = (text: string, summary: string): ProviderAdapter => ({
      provider: "anthropic",
      ready: true,
      async dispatch(model) {
        return { text, summary, model, provider: "anthropic", raw: null };
      },
    });
    const onOutput = await job(h.s, { wake: { ...MATCH, pattern: "^summary: [1-9]+ WARN" } });
    const hit = await runPending(onOutput.jobId, summarized("visits|OK\nsummary: 1 WARN, 4 OK", "Referral share dropped."));
    const onSummary = await job(h.s, { wake: { ...MATCH, pattern: "^Referral" } });
    const miss = await runPending(onSummary.jobId, summarized("visits|OK\nsummary: 1 WARN, 4 OK", "Referral share dropped."));
    await sweepJobs(h.s);
    expect(notices().map((n) => n.record.taskId)).toEqual([hit.taskId]);
    expect(events(miss.taskId)).toEqual([]);
  });

  it("covers AE4: a completed run that does not match makes no event and no notice", async () => {
    const j = await job(h.s, { wake: MATCH });
    const run = await runPending(j.jobId, says("ok"));
    await sweepJobs(h.s);
    expect(events(run.taskId)).toEqual([]);
    expect(notices()).toEqual([]);
  });

  it("the pattern matches a later line (flag m)", async () => {
    const j = await job(h.s, { wake: MATCH });
    const run = await runPending(j.jobId, says("ok\nALERT x"));
    await sweepJobs(h.s);
    expect(events(run.taskId)).toHaveLength(1);
  });

  it("failures: a completed run and a failed run with a retry left make none; the retry's final failure wakes", async () => {
    const j = await job(h.s, { wake: FAILURES, deadline: new Date(T0 + 5 * H) });
    const ok = await runPending(j.jobId, says("fine"));
    await sweepJobs(h.s);
    expect(events(ok.taskId)).toEqual([]);
    const first = await runPending(j.jobId, llm({ fail: "boom" }));
    await sweepJobs(h.s);
    expect(events(first.taskId)).toEqual([]);
    at(T0 + 13 * H);
    const pending = h.store.getJob(j.jobId)!.pendingTaskId!;
    expect(pending).toMatch(/r$/);
    at(Date.parse(h.store.get(pending)!.notBefore!) + MIN);
    const retry = await runPending(j.jobId, llm({ fail: "boom" }));
    await sweepJobs(h.s);
    expect(events(retry.taskId).map((e) => e.details)).toEqual([{ reasons: ["failed"], wake: true, completed_at: retry.completedAt }]);
  });

  it("failures: a run that fails after its job was paused mid-run is a notice that does not wake", async () => {
    const j = await job(h.s, { wake: FAILURES });
    const removing: ProviderAdapter = {
      provider: "anthropic",
      ready: true,
      async dispatch() {
        await pauseJob(h.s, j.jobId);
        throw new Error("boom");
      },
    };
    const run = await runPending(j.jobId, removing);
    expect(run.status).toBe("failed");
    await sweepJobs(h.s);
    expect(events(run.taskId).map((e) => e.details)).toEqual([{ reasons: ["failed"], wake: false, completed_at: run.completedAt }]);
  });

  it("match: a slot that failed for good is a notice that does not wake", async () => {
    const j = await job(h.s, { wake: MATCH, caps: { retries: 0 } });
    const run = await runPending(j.jobId, llm({ fail: "boom" }));
    await sweepJobs(h.s);
    expect(notices().map((n) => n.jobNotice)).toEqual([{ reasons: ["failed"], wake: false }]);
    expect(run.status).toBe("failed");
  });

  it("the last run of a --count 1 bound job that matched: {matched, ended} wake, written after the job row says ended", async () => {
    const j = await job(h.s, { wake: MATCH, count: 1 });
    const run = await runPending(j.jobId, says("ALERT"));
    const write = h.store.updateJobIf.bind(h.store);
    let seenAtEnd: unknown = "not written";
    h.store.updateJobIf = ((next, rev) => {
      if (next.status === "ended") seenAtEnd = h.store.sessionNoticeOf(run);
      return write(next, rev);
    }) as typeof h.store.updateJobIf;
    await sweepJobs(h.s);
    expect(seenAtEnd).toBeUndefined();
    expect(h.store.sessionNoticeOf(h.store.get(run.taskId)!)).toEqual({ reasons: ["matched", "ended"], wake: true });
    expect(h.store.getJob(j.jobId)!.status).toBe("ended");
  });

  it("a sweep whose job write keeps losing to another writer writes no notice", async () => {
    const j = await job(h.s, { wake: MATCH, count: 1 });
    const run = await runPending(j.jobId, says("ALERT"));
    const write = h.store.updateJobIf.bind(h.store);
    h.store.updateJobIf = (() => false) as typeof h.store.updateJobIf;
    const result = await sweepJobs(h.s);
    expect(result.messages.join("\n")).toContain("kept changing");
    expect(events(run.taskId)).toEqual([]);
    h.store.updateJobIf = write;
    await sweepJobs(h.s);
    expect(events(run.taskId).map((e) => e.details)).toEqual([{ reasons: ["matched", "ended"], wake: true, completed_at: run.completedAt }]);
  });

  it("a paused bound job that ends by its date: one {ended} notice, no wake, seen once", async () => {
    const j = await job(h.s, { wake: MATCH, until: "2026-10-22" });
    const ran = await runPending(j.jobId, says("ok"));
    await sweepJobs(h.s);
    at(T0 + H);
    await pauseJob(h.s, j.jobId);
    at(Date.parse("2026-10-23T00:30:00.000Z"));
    expect((await sweepJobs(h.s)).ended).toEqual([j.jobId]);
    expect(notices().map((n) => n.jobNotice)).toEqual([{ reasons: ["ended"], wake: false }]);
    // Keyed to the newest finished row of the job: the occurrence the pause cancelled.
    expect(notices()[0]!.record.taskId).not.toBe(ran.taskId);
    expect(notices()[0]!.record.status).toBe("cancelled");
    await sweepJobs(h.s);
    expect(notices()).toHaveLength(1);
  });

  it("a paused bound job that never ran and ends by its date still gets its {ended} notice", async () => {
    const j = await job(h.s, { wake: MATCH, until: "2026-10-22" });
    await pauseJob(h.s, j.jobId);
    at(Date.parse("2026-10-23T00:30:00.000Z"));
    await sweepJobs(h.s);
    expect(h.store.getJob(j.jobId)!.status).toBe("ended");
    expect(notices().map((n) => [n.record.taskId, n.jobNotice])).toEqual([[`${j.jobId}~1`, { reasons: ["ended"], wake: false }]]);
  });

  it("a job paused during its last run: the run completes, the date passes, the job ends with one notice", async () => {
    const j = await job(h.s, { wake: MATCH, until: "2026-10-22" });
    const pausing: ProviderAdapter = {
      provider: "anthropic",
      ready: true,
      async dispatch(model) {
        await pauseJob(h.s, j.jobId);
        return { text: "ok", model, provider: "anthropic", raw: null };
      },
    };
    const run = await runPending(j.jobId, pausing);
    expect(run.status).toBe("completed");
    await sweepJobs(h.s);
    expect(h.store.getJob(j.jobId)).toMatchObject({ status: "paused", lastTaskId: run.taskId });
    at(Date.parse("2026-10-23T00:30:00.000Z"));
    await sweepJobs(h.s);
    await sweepJobs(h.s);
    expect(h.store.getJob(j.jobId)).toMatchObject({ status: "ended", endReason: "until" });
    expect(notices().map((n) => [n.record.taskId, n.jobNotice])).toEqual([[run.taskId, { reasons: ["ended"], wake: false }]]);
  });

  it("a paused job whose newest run already has its notice: {ended} goes on the newest row with none", async () => {
    const j = await job(h.s, { wake: MATCH, until: "2026-10-22" });
    const first = await runPending(j.jobId, says("ok"));
    await sweepJobs(h.s);
    at(T0 + H);
    const pausing: ProviderAdapter = {
      provider: "anthropic",
      ready: true,
      async dispatch(model) {
        await pauseJob(h.s, j.jobId);
        return { text: "ALERT disk 91%", model, provider: "anthropic", raw: null };
      },
    };
    const second = await runPending(j.jobId, pausing);
    await sweepJobs(h.s);
    expect(notices().map((n) => [n.record.taskId, n.jobNotice])).toEqual([[second.taskId, { reasons: ["matched"], wake: false }]]);
    at(Date.parse("2026-10-23T00:30:00.000Z"));
    await sweepJobs(h.s);
    expect(h.store.getJob(j.jobId)!.status).toBe("ended");
    expect(notices().map((n) => [n.record.taskId, n.jobNotice])).toEqual([
      [first.taskId, { reasons: ["ended"], wake: false }],
      [second.taskId, { reasons: ["matched"], wake: false }],
    ]);
  });

  it("a non-matching last run: {ended}, no wake", async () => {
    const j = await job(h.s, { wake: MATCH, count: 1 });
    await runPending(j.jobId, says("ok"));
    await sweepJobs(h.s);
    expect(notices().map((n) => n.jobNotice)).toEqual([{ reasons: ["ended"], wake: false }]);
  });

  it("a catastrophic pattern over a long text times out inside 500 ms and counts as matched, with one tick log line", async () => {
    const j = await job(h.s, { wake: { ...MATCH, pattern: "(a+)+$" } });
    const run = await runPending(j.jobId, says(`${"a".repeat(30)}b`));
    const start = Date.now();
    const result = await sweepJobs(h.s);
    expect(Date.now() - start).toBeLessThan(500);
    expect(result.messages.filter((m) => m.includes("timed out"))).toEqual([`job ${j.jobId}: ${run.taskId}: the wake pattern timed out; counted as matched`]);
    expect(events(run.taskId)[0]!.details).toMatchObject({ reasons: ["matched"], wake: true });
  });

  it("refuses on add and edit a pattern that does not compile, one over 200 characters, one that matches empty, and a wake without a session", async () => {
    for (const pattern of ["(x", "a".repeat(201), "x?"]) {
      await expect(job(h.s, { wake: { ...MATCH, pattern } })).rejects.toMatchObject({ code: "invalid" });
    }
    await expect(job(h.s, { wake: { on: "failures", sessionId: undefined, agent: "claude-code" } })).rejects.toThrow(/a wake needs a task queued from a Claude Code session/);
    await expect(job(h.s, { wake: { on: "failures", sessionId: S } })).rejects.toThrow(/a wake needs/);
    expect(h.store.listJobs()).toEqual([]);
    const j = await job(h.s);
    await expect(updateJob(h.s, j.jobId, { wake: { ...MATCH, pattern: "(x" } })).rejects.toMatchObject({ code: "invalid" });
  });

  it("a bound job's occurrence carries the session and jobWake, never origin; the dispatch gets no origin", async () => {
    const j = await job(h.s, { wake: MATCH });
    const row = h.store.get(j.pendingTaskId!)!;
    expect(row.originSessionId).toBe(S);
    const body = JSON.parse(row.bodyJson!);
    expect(body.jobWake).toEqual({ on: "match", session: S });
    expect(body.origin).toBeUndefined();
    expect(h.store.getJob(j.jobId)).toMatchObject({ originSessionId: S, wake: { on: "match", pattern: "^ALERT" } });
  });

  it("an edit from a second session rebinds the job: the re-made occurrence carries it; the first gets no notice of later runs", async () => {
    const j = await job(h.s, { wake: MATCH });
    const before = j.pendingTaskId!;
    const edited = await updateJob(h.s, j.jobId, { wake: { ...MATCH, sessionId: S2 } });
    expect(edited.pendingTaskId).not.toBe(before);
    expect(h.store.get(before)!.status).toBe("cancelled");
    expect(h.store.get(edited.pendingTaskId!)!.originSessionId).toBe(S2);
    const run = await runPending(j.jobId, says("ALERT"));
    await sweepJobs(h.s);
    expect(notices()).toEqual([]);
    expect(h.store.listSessionNotices({ sessionId: S2 }).map((n) => n.record.taskId)).toEqual([run.taskId]);
  });

  it("edit --wake never clears the rule and the session; the re-made occurrence has no jobWake and no session", async () => {
    const j = await job(h.s, { wake: MATCH });
    const edited = await updateJob(h.s, j.jobId, { wake: { on: "never" } });
    expect(edited.wake).toBeUndefined();
    expect(edited.originSessionId).toBeUndefined();
    const row = h.store.get(edited.pendingTaskId!)!;
    expect(row.originSessionId).toBeUndefined();
    expect(JSON.parse(row.bodyJson!).jobWake).toBeUndefined();
  });

  it("a page edit (no wake in the patch) keeps the binding", async () => {
    const j = await job(h.s, { wake: MATCH });
    const edited = await updateJob(h.s, j.jobId, { title: "Deploy monitor" });
    expect(edited).toMatchObject({ originSessionId: S, wake: { on: "match" } });
    expect(h.store.get(edited.pendingTaskId!)!.originSessionId).toBe(S);
  });
});

describe("a failed run whose planned retry is cancelled: its failure is final then", () => {
  const S = "5e55a0b1-2222-4333-8444-955566667777";
  const FAILURES = { on: "failures" as const, sessionId: S, agent: "claude-code" };
  let h: Harness;
  beforeEach(() => {
    h = harness();
    h.store.setMeta("session_notices_since", "2026-01-01T00:00:00.000Z");
  });
  afterEach(() => h.done());

  const queued = () => JSON.parse(h.store.getMeta(JOB_FINAL_FAILURES_META_KEY) ?? "[]") as string[];
  const notices = () => h.store.listSessionNotices({ sessionId: S }).map((n) => [n.record.taskId, n.jobNotice]);

  /** A bound job whose first run failed and whose retry is planned. */
  async function failedWithRetry(): Promise<{ jobId: string; failed: string }> {
    const j = await job(h.s, { wake: FAILURES });
    const failed = j.pendingTaskId!;
    h.s.runNow(failed);
    await h.s.tick({ anthropic: llm({ fail: "boom" }) });
    await sweepJobs(h.s);
    expect(h.store.getJob(j.jobId)!.pendingTaskId).toBe(`${failed}r`);
    expect(queued()).toEqual([]);
    expect(notices()).toEqual([]);
    return { jobId: j.jobId, failed };
  }

  for (const [name, act] of [
    ["pause", (id: string) => pauseJob(h.s, id)],
    ["edit", (id: string) => updateJob(h.s, id, { title: "Mail digest 2" })],
    ["remove", (id: string) => removeJob(h.s, id)],
  ] as const) {
    it(`${name}: the failed run is queued for its channel notice once and is a {failed} session notice`, async () => {
      const { jobId, failed } = await failedWithRetry();
      await act(jobId);
      expect(h.store.get(`${failed}r`)!.status).toBe("cancelled");
      expect(queued()).toEqual([failed]);
      expect(notices()).toEqual([[failed, { reasons: ["failed"], wake: name === "edit" }]]);
      await sweepJobs(h.s);
      expect(queued()).toEqual([failed]);
    });
  }

  it("an edit that cancels the retry, then the job ends by its date: {failed} on the failed run, then {ended} on the cancelled retry", async () => {
    const { jobId, failed } = await failedWithRetry();
    await updateJob(h.s, jobId, { until: new Date(Date.now() + MIN).toISOString() });
    at(Date.now() + 2 * MIN);
    await sweepJobs(h.s);
    expect(h.store.getJob(jobId)!.status).toBe("ended");
    expect(queued()).toEqual([failed]);
    expect(notices()).toEqual([
      [failed, { reasons: ["failed"], wake: true }],
      [`${failed}r`, { reasons: ["ended"], wake: false }],
    ]);
  });

  it("a skipped retry (a plain cancel) leaves the failure final too", async () => {
    const { failed } = await failedWithRetry();
    h.s.cancelTask(`${failed}r`);
    await sweepJobs(h.s);
    expect(queued()).toEqual([failed]);
  });

  it("an extra run's retry cancelled by a pause queues the extra run's failure", async () => {
    const j = await job(h.s);
    const extra = (await runJobNow(h.s, j.jobId)).taskId;
    await h.s.tick({ anthropic: llm({ fail: "boom" }) });
    await sweepJobs(h.s);
    expect(h.store.getJob(j.jobId)!.extraTaskId).toBe(`${extra}r`);
    await pauseJob(h.s, j.jobId);
    expect(queued()).toEqual([extra]);
  });

  it("a retry that ran is not a cancelled one: nothing is queued", async () => {
    const { jobId, failed } = await failedWithRetry();
    at(Date.parse(h.store.get(`${failed}r`)!.notBefore!) + MIN);
    h.s.runNow(`${failed}r`);
    await h.s.tick({ anthropic: llm({ fail: "boom" }) });
    await sweepJobs(h.s);
    await pauseJob(h.s, jobId);
    expect(queued()).toEqual([]);
    expect(notices()).toEqual([[`${failed}r`, { reasons: ["failed"], wake: true }]]);
  });
});
