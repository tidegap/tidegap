/**
 * One request reads the run register at most once: a page view, the app's
 * poll, a write, a command and the change feed. The count covers every open
 * store, the one the readiness read opens included.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LAST_TICK_META_KEY, mockGridFeed, RUN_REGISTER_META_KEY, runRead, Scheduler, TaskStore, type TaskRecord } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runJobsList, runJobsShow } from "../src/commands/jobs.js";
import { runQueueList, runQueueRunNow, runQueueShow } from "../src/commands/queue.js";
import { runStatus } from "../src/commands/status.js";
import { gatherReadiness } from "../src/readiness.js";
import { handleApi, type ApiContext } from "../src/ui/api.js";
import { TaskEvents } from "../src/ui/events.js";
import { cachedReadiness } from "../src/ui/server.js";
import { jobRecord } from "./fixtures/view-jobs.js";
import { freeSlot, startRun } from "./live-run.js";

const SLOT = "waits for a run slot: 1 of 1 in use";
const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();

let dir: string;
let db: string;
let store: TaskStore;
/** Statements that read the register, and reads of the live run's row. */
let reads: { register: number; live: number };

function due(taskId: string, over: Partial<TaskRecord<unknown>> = {}): void {
  store.upsert({
    taskId,
    status: "scheduled",
    enqueuedAt: at(-60),
    scheduledFor: at(-5),
    deadline: at(600),
    region: "FR",
    title: `title ${taskId}`,
    bodyJson: JSON.stringify({ type: "provider_call", provider: "anthropic", model: "m", prompt: "p" }),
    ...over,
  });
}

const machine = () => ({ platform: "linux" as const, home: dir, exec: () => ({ status: 1, stdout: "" }), creds: { claudeCodeDisabled: true }, envFile: join(dir, "env"), claudeLookup: { isExecutable: () => false }, sleepNow: null });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-register-reads-"));
  db = join(dir, "queue.db");
  store = new TaskStore({ dbPath: db });
  store.setMeta(LAST_TICK_META_KEY, at(0));
  due("live-1");
  due("wait-1");
  due("later-1", { scheduledFor: at(120) });
  for (const n of [1, 2]) {
    store.insertJob(jobRecord(`job-${n}`, `Digest ${n}`, { pendingTaskId: `job-${n}~1` }));
    due(`job-${n}~1`, { jobId: `job-${n}` });
  }
  startRun(store, "live-1");
  reads = { register: 0, live: 0 };
  const { getMeta, changeCountAndMeta, get } = TaskStore.prototype;
  vi.spyOn(TaskStore.prototype, "getMeta").mockImplementation(function (this: TaskStore, key) {
    if (key === RUN_REGISTER_META_KEY) reads.register++;
    return getMeta.call(this, key);
  });
  vi.spyOn(TaskStore.prototype, "changeCountAndMeta").mockImplementation(function (this: TaskStore, keys) {
    if (keys.includes(RUN_REGISTER_META_KEY)) reads.register++;
    return changeCountAndMeta.call(this, keys);
  });
  vi.spyOn(TaskStore.prototype, "get").mockImplementation(function (this: TaskStore, id) {
    if (id === "live-1") reads.live++;
    return get.call(this, id);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const context = (): ApiContext => ({
  store,
  dbPath: db,
  feed: mockGridFeed(),
  defaultRegion: "FR",
  quota: () => ({}),
  daemonStatus: () => "installed",
  readiness: cachedReadiness((read) => gatherReadiness({ ...machine(), dbPath: db, ...read }), store),
});
const get = async (ctx: ApiContext, url: string) => {
  const [path = "", query = ""] = url.split("?");
  const res = await handleApi(ctx, "GET", path, new URLSearchParams(`tz=UTC&${query}`));
  expect(res.status).toBe(200);
  return res.body as Record<string, any>;
};

describe("a request of the page or the app", () => {
  it.each([
    "/api/view/needs-you",
    "/api/view/status",
    "/api/view/agenda",
    "/api/view/timeline",
    "/api/view/menu",
    "/api/view/jobs",
    "/api/view/job/job-1",
    "/api/view/job-form?job=job-1",
    "/api/view/task/wait-1",
    "/api/view/move/wait-1",
    "/api/tasks?states=1",
    "/api/jobs?states=1",
    "/api/summary",
  ])("%s reads the register once, with or without a kept readiness", async (path) => {
    const ctx = context();
    await get(ctx, path);
    expect(reads.register).toBe(1);
    reads.register = 0;
    await get(ctx, path);
    expect(reads.register).toBe(1);
  });

  it("the summary reads the live run's row once, and its readiness and its counts name the same runs", async () => {
    const ctx = context();
    const body = await get(ctx, "/api/summary");
    expect(reads.live).toBe(1);
    expect(body.readiness.slots).toMatchObject({ in_use: 1, waiting: 3 });
  });

  it.each(["later-1", "job-1~1"])("a run now of %s reads it once, after the write", async (id) => {
    const ctx = { ...context(), scheduler: new Scheduler({ store, feed: mockGridFeed() }) };
    const res = await handleApi(ctx, "POST", `/api/tasks/${id}/run-now`, new URLSearchParams("tz=UTC"));
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain(SLOT);
    expect(reads.register).toBe(1);
  });

  it("a run that ends is gone from the next request", async () => {
    const ctx = context();
    expect(JSON.stringify(await get(ctx, "/api/tasks"))).toContain(SLOT);
    freeSlot(store, "live-1");
    expect(JSON.stringify(await get(ctx, "/api/tasks"))).not.toContain(SLOT);
  });
});

describe("the change feed", () => {
  it("a poll reads the register in the statement of its change counter", () => {
    const counter = vi.spyOn(store, "ledgerChangeCount");
    const events = new TaskEvents(store, 60_000);
    events.start();
    const stop = events.subscribe(() => {});
    try {
      expect(reads.register).toBe(1);
      const other = new TaskStore({ dbPath: db });
      other.setMeta("unrelated", "1");
      other.close();
      reads.register = 0;
      events.poll();
      expect(reads.register).toBe(1);
      expect(counter).not.toHaveBeenCalled();
    } finally {
      stop();
      events.stop();
    }
  });
});

describe("a command", () => {
  it.each<[string, () => Promise<unknown>]>([
    ["status", () => runStatus({ ...machine(), db })],
    ["queue list", () => runQueueList({ db })],
    ["queue show", () => runQueueShow("job-1~1", { db })],
    ["jobs list", () => runJobsList({ db })],
    ["jobs show", () => runJobsShow("job-1", { db })],
  ])("%s reads the register once", async (_name, run) => {
    await run();
    expect(reads.register).toBe(1);
  });

  it("the answer of a run now reads it once after the write", async () => {
    expect(JSON.stringify(await runQueueRunNow("later-1", { db }))).toContain(SLOT);
    expect(reads.register).toBe(1);
  });
});

describe("the one read of a request", () => {
  it("keeps a register that cannot be read, and takes no second value", () => {
    store.setMeta(RUN_REGISTER_META_KEY, "not json");
    const runs = runRead(store);
    expect(() => runs.runRegister()).toThrow(/run/);
    expect(runs.adopt("{}")).toBe(false);
    reads.register = 0;
    expect(() => runs.runRegister()).toThrow(/run/);
    expect(reads.register).toBe(0);
  });

  it("an adopted value costs no statement", () => {
    const runs = runRead(store);
    expect(runs.adopt(undefined)).toBe(true);
    expect(runs.runRegister().size).toBe(0);
    expect(reads.register).toBe(0);
  });
});
