/**
 * What each list and pane says of a due task that waits and of a cancelled
 * one whose run has not stopped: the same words in `queue list`, `queue
 * show`, `jobs`, and the page's API. The reasons themselves are tested in
 * core (`run-waits.test.ts`).
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LAST_TICK_META_KEY, mockGridFeed, TaskStore, type TaskRecord } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runJobsList, runJobsShow } from "../src/commands/jobs.js";
import { runQueueList, runQueueRunNow, runQueueShow } from "../src/commands/queue.js";
import { handleApi, type ApiContext } from "../src/ui/api.js";
import { jobRecord } from "./fixtures/view-jobs.js";
import { startRun } from "./live-run.js";

const SLOT = "waits for a run slot: 1 of 1 in use";
const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();

let dir: string;
let db: string;
let store: TaskStore;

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

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-wait-surfaces-"));
  db = join(dir, "queue.db");
  store = new TaskStore({ dbPath: db });
  due("run-1");
  due("run-2");
  due("wait-1");
  due("later-1", { scheduledFor: at(120) });
  startRun(store, "run-1");
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const list = async () => (await runQueueList({ db })).rendered;
const show = async (id: string, json = false) => (await runQueueShow(id, { db, json })).rendered;
const lineOf = (text: string, id: string) => text.split("\n").find((l) => l.startsWith(id))!;
const cancelled = (id: string) => store.upsert({ ...store.get(id)!, status: "cancelled", completedAt: at(0) });

describe("queue list and queue show", () => {
  it("name the wait of a due task, and nothing for a task whose time has not come", async () => {
    const text = await list();
    expect(text.split("\n").some((l) => /region\s+note$/.test(l))).toBe(true);
    expect(lineOf(text, "wait-1")).toContain(SLOT);
    expect(lineOf(text, "later-1")).not.toContain("waits");
    expect(await show("wait-1")).toContain("\nwaits: for a run slot: 1 of 1 in use\n");
    expect(await show("later-1")).not.toContain("waits:");
  });

  it("carry the same words in JSON, and no key on a task that does not wait", async () => {
    const tasks = JSON.parse((await runQueueList({ db, json: true })).rendered).tasks as Record<string, unknown>[];
    const byId = new Map(tasks.map((t) => [t.taskId ?? t.task_id, t]));
    expect(byId.get("wait-1")).toMatchObject({ waits: SLOT });
    expect(byId.get("later-1")).not.toHaveProperty("waits");
    expect(JSON.parse(await show("wait-1", true))).toMatchObject({ waits: SLOT });
  });

  it("show a cancelled task whose run has not stopped as stopping, until the run is gone", async () => {
    cancelled("run-1");
    expect(lineOf(await list(), "run-1")).toMatch(/stopping$/);
    expect(await show("run-1")).toContain("status: cancelled (stopping: its run has not ended yet)");
    expect(JSON.parse(await show("run-1", true))).toMatchObject({ status: "cancelled", stopping: true });
    store.upsert({ ...store.get("wait-1")!, status: "cancelled", completedAt: at(0) });
    expect(await show("wait-1")).toMatch(/status: cancelled$/m);
  });

  it("name the earlier run of the same task, with a new attempt that is due", async () => {
    cancelled("run-1");
    due("run-1");
    expect(lineOf(await list(), "run-1")).toContain("waits for the earlier run of this task to stop");
  });

  it("no note column when no task has a note", async () => {
    store.setMeta("run_register", "{}");
    expect(await list()).not.toMatch(/\bnote$/m);
  });

  it("run now answers with the wait, never with the next tick", async () => {
    store.setMeta(LAST_TICK_META_KEY, at(0));
    const out = JSON.stringify(await runQueueRunNow("later-1", { db }));
    expect(out).toContain(SLOT);
    expect(out).not.toContain("runs on the next tick");
  });
});

describe("a job whose next run waits", () => {
  beforeEach(() => store.insertJob(jobRecord("job-1", "Digest", { pendingTaskId: "job-1~1" })));

  it("says so in `jobs list` and `jobs show`", async () => {
    due("job-1~1", { jobId: "job-1" });
    expect(await runJobsList({ db })).toContain(SLOT);
    expect(await runJobsShow("job-1", { db })).toContain(SLOT);
    expect(JSON.parse(await runJobsShow("job-1", { db, json: true })).next_run.waits).toBe(SLOT);
  });

  it("says nothing before the run is due", async () => {
    due("job-1~1", { jobId: "job-1", scheduledFor: at(60) });
    expect(await runJobsList({ db })).not.toContain("waits");
    expect(JSON.parse(await runJobsShow("job-1", { db, json: true })).next_run).not.toHaveProperty("waits");
  });
});

describe("the page's API", () => {
  const api = async (path: string, caller?: ApiContext["caller"], query = "tz=Europe/Paris") => {
    const ctx: ApiContext = { store, dbPath: db, feed: mockGridFeed(), defaultRegion: "FR", quota: () => ({}), daemonStatus: () => "installed", ...(caller ? { caller } : {}) };
    const res = await handleApi(ctx, "GET", path, new URLSearchParams(query));
    expect(res.status).toBe(200);
    return res.body as Record<string, any>;
  };
  const find = (body: Record<string, any>, id: string) => body.tasks.find((t: { task_id: string }) => t.task_id === id);

  it("two running tasks and one that waits: only the one that waits has the text", async () => {
    store.setMeta("run_register", "{}");
    startRun(store, "run-2");
    store.setMeta("run_register", "{}");
    due("run-1");
    startRun(store, "run-1");
    const body = await api("/api/tasks", undefined, "");
    expect(["run-1", "run-2"].map((id) => [find(body, id).status, find(body, id).waits])).toEqual([["running", undefined], ["running", undefined]]);
    expect(find(body, "wait-1")).toMatchObject({ status: "scheduled", waits: SLOT });
    expect(find(body, "later-1")).not.toHaveProperty("waits");
  });

  it("a cancelled task whose run has not stopped carries stopping", async () => {
    cancelled("run-1");
    expect(find(await api("/api/tasks", undefined, ""), "run-1")).toMatchObject({ status: "cancelled", stopping: true });
  });

  it("the extension's popup gets the text in the line it already shows", async () => {
    const body = await api("/api/tasks", "extension", "tz=Europe/Paris&states=1");
    expect(find(body, "wait-1").action_line).toMatch(/^Waits for a run slot: 1 of 1 in use/);
  });

  it("the task pane says why the task waits, and that a cancelled run is stopping", async () => {
    expect(JSON.stringify(await api("/api/view/task/wait-1"))).toMatch(/[Ww]aits for a run slot: 1 of 1 in use/);
    cancelled("run-1");
    expect(JSON.stringify(await api("/api/view/task/run-1"))).toContain("stopping: its run has not ended yet");
  });
});
