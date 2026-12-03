/**
 * A lost Batch poll fails for good (batch 44 U5, KTD2). A Batch row whose
 * poll still fails a day after its deadline cannot have a live batch: it
 * fails with the lost marker, no path runs it again (the batch may have been
 * billed), and a job run with it frees the job. `test/fixtures/lost-batch-polls.json`
 * holds the window, the clock, the marker and the rows;
 * `packages/core-py/tests/test_lost_batch_polls.py` runs the Python core on
 * the same file. Only `Date` is faked: no sleeps.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mockGridFeed, Scheduler, sweepJobs, TaskActionError, TaskStore } from "../src/index.js";
import type { ProviderAdapter, TaskStatus } from "../src/index.js";
import { taskActions } from "../src/history.js";
import { BATCH_LOST_AFTER_MS } from "../src/jobs.js";
import { at, DAY, H, harness, job, llm } from "./jobs-harness.js";

interface LostRow {
  task_id: string;
  batch_id: string;
  deadline: string;
  poll: "error" | "in_progress";
  after: TaskStatus;
}

const fixture = JSON.parse(readFileSync(new URL("./fixtures/lost-batch-polls.json", import.meta.url), "utf8")) as {
  lost_after_ms: number;
  now: string;
  error: string;
  rows: LostRow[];
};
const NOW = Date.parse(fixture.now);
const LOST = fixture.rows.find((r) => r.after === "failed")!;
const markerFor = (batchId: string) => fixture.error.replace("{batch_id}", batchId);

/** A Batch adapter whose poll throws for an `error` batch and answers `in_progress` otherwise. */
function pollAdapter(pollOf: (batchId: string) => LostRow["poll"]) {
  const polled: string[] = [];
  const adapter: ProviderAdapter = {
    provider: "anthropic",
    ready: true,
    async dispatch() {
      throw new Error("a poll makes no sync call");
    },
    async dispatchBatch() {
      throw new Error("a poll submits no batch");
    },
    async retrieveBatch(batchId) {
      polled.push(batchId);
      if (pollOf(batchId) === "error") throw new Error("provider unreachable");
      return { status: "in_progress" };
    },
  };
  return { adapter, polled };
}

describe("a lost Batch poll (shared fixture)", () => {
  let dir: string;
  let dbPath: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-lost-"));
    dbPath = join(dir, "queue.sqlite");
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  function insert(store: TaskStore, row: LostRow): void {
    const enqueued = new Date(NOW - 4 * DAY).toISOString();
    store.upsert({
      taskId: row.task_id,
      status: "submitted",
      enqueuedAt: enqueued,
      scheduledFor: enqueued,
      region: "DE",
      bodyJson: JSON.stringify({ type: "provider_call", provider: "anthropic", model: "m", prompt: "hi" }),
      deadline: row.deadline,
      deadlineKind: "absolute",
      batchId: row.batch_id,
    });
  }

  it("the window matches the fixture", () => {
    expect(BATCH_LOST_AFTER_MS).toBe(fixture.lost_after_ms);
  });

  it("one tick fails only a row whose poll errors a day past its deadline", async () => {
    const store = new TaskStore({ dbPath });
    const s = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false });
    try {
      for (const row of fixture.rows) insert(store, row);
      const byBatch = new Map(fixture.rows.map((r) => [r.batch_id, r.poll]));
      const { adapter, polled } = pollAdapter((id) => byBatch.get(id)!);
      await s.tick({ anthropic: adapter });
      expect(polled.sort()).toEqual(fixture.rows.map((r) => r.batch_id).sort());
      expect(Object.fromEntries(fixture.rows.map((r) => [r.task_id, store.get(r.task_id)!.status]))).toEqual(
        Object.fromEntries(fixture.rows.map((r) => [r.task_id, r.after])),
      );
      expect(store.get(LOST.task_id)!.error).toBe(markerFor(LOST.batch_id));
      const events = store.listTaskEvents(LOST.task_id);
      expect(events.map((e) => e.kind)).toEqual(["failed"]);
      expect(events[0]!.details).toMatchObject({ failure_class: "permanent" });
    } finally {
      store.close();
      s.shutdown();
    }
  });

  it("retryTask refuses the lost row and runs nothing; the page offers no retry", async () => {
    const store = new TaskStore({ dbPath });
    const s = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false });
    try {
      insert(store, LOST);
      await s.tick({ anthropic: pollAdapter(() => "error").adapter });
      const lost = store.get(LOST.task_id)!;
      expect(lost.status).toBe("failed");
      expect(taskActions(lost).retry).toBe(false);
      const calls: string[] = [];
      const retry = s.retryTask(LOST.task_id, {
        anthropic: { ...llm(), async dispatch() { calls.push("dispatch"); throw new Error("no"); } },
      });
      await expect(retry).rejects.toBeInstanceOf(TaskActionError);
      await expect(retry).rejects.toThrow("check the provider's batch list");
      expect(calls).toEqual([]);
      expect(store.get(LOST.task_id)!.status).toBe("failed");
    } finally {
      store.close();
      s.shutdown();
    }
  });
});

describe("a lost Batch poll of a job run", () => {
  it("the sweep records the failure, plans no retry run, and the next occurrence can claim", async () => {
    const h = harness();
    try {
      const j = await job(h.s);
      const id = `${j.jobId}~1`;
      const deadline = Date.parse(h.store.get(id)!.deadline!);
      expect(h.store.claimScheduled(id)).toBe(true);
      expect(h.store.transitionIf({ ...h.store.get(id)!, status: "submitted", batchId: "batch-job-lost" }, ["running"])).toBe(true);
      at(deadline + BATCH_LOST_AFTER_MS + H);
      await h.s.tick({ anthropic: pollAdapter(() => "error").adapter });
      expect(h.store.get(id)).toMatchObject({ status: "failed", error: markerFor("batch-job-lost") });
      const result = await sweepJobs(h.s);
      expect(result.retried).toEqual([]);
      expect(h.store.get(`${j.jobId}~1r`)).toBeUndefined();
      const next = h.store.getJob(j.jobId)!;
      expect(next).toMatchObject({ lastOutcome: "failed", consecutiveFailures: 1, pendingTaskId: `${j.jobId}~2` });
      // The dispatch guard is free: the next occurrence runs.
      h.s.runNow(next.pendingTaskId!);
      await h.s.tick({ anthropic: llm() });
      expect(h.store.get(next.pendingTaskId!)!.status).toBe("completed");
    } finally {
      h.done();
    }
  });
});
