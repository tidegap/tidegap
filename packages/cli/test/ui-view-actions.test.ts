/**
 * Action states with reasons (redesign U4): each status, runner and caller
 * against a table; jobs in every state; `states=1` on the task and job
 * routes adds the states after the old fields and changes nothing else.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assessReadiness, DEFAULT_JOB_CAPS, mockGridFeed, TaskStore, type JobRecord, type Readiness, type TaskRecord, type TaskStatus } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { handleApi, type ApiContext } from "../src/ui/api.js";
import { jobActionStates, NOTES, REASONS, taskActionStates, type ActionStates } from "../src/ui/views/actions.js";
import { Formatter } from "../src/ui/views/words.js";

const NOW = new Date("2026-12-05T13:32:00.000Z");
const fmt = new Formatter("Europe/Paris", NOW);
/** The core's `BATCH_SUBMIT_INTERRUPTED_ERROR` (not exported). */
const BATCH_SUBMIT_INTERRUPTED_ERROR =
  "interrupted: the tick stopped during the Batch submit; the provider may have accepted the batch, so check the provider's batch list before you enqueue the task again";
const BANNED = [/\btick/i, /dispatcher/i, /daemon/i, /ledger/i, /\bmcp\b/i, /quota reset/i, /enqueued/i, /task id/i];

type Runner = "model" | "claude-code" | "command" | "job";

function body(runner: Runner): string {
  if (runner === "command") return JSON.stringify({ type: "provider_call", provider: "command", model: "", prompt: "", command: { run: "make report" } });
  return JSON.stringify({ type: "provider_call", provider: runner === "model" ? "anthropic" : "claude-code", model: "m", prompt: "p" });
}

function task(status: TaskStatus, runner: Runner, extra: Partial<TaskRecord<unknown>> = {}): TaskRecord<unknown> {
  return {
    taskId: `t-${status}-${runner}`,
    status,
    enqueuedAt: "2026-12-05T10:00:00.000Z",
    region: "FR",
    title: "Weekly digest",
    bodyJson: body(runner),
    scheduledFor: status === "scheduled" ? "2026-12-05T15:00:00.000Z" : undefined,
    completedAt: ["completed", "failed", "cancelled"].includes(status) ? "2026-12-05T12:00:00.000Z" : undefined,
    error: status === "failed" ? "boom" : undefined,
    jobId: runner === "job" ? "job-1" : undefined,
    ...extra,
  };
}

/** `ok`, `ok?` (asks first) or the reason, per action. */
function shape(states: ActionStates): Record<string, string> {
  return Object.fromEntries(Object.entries(states).map(([k, s]) => [k, s.allowed ? (s.confirm ? "ok?" : "ok") : s.reason]));
}

const MOVE = { reschedule: "ok", runNow: "ok", later: "ok" };
const page = { canReply: true, serviceOff: false, fmt };
const extension = { ...page, canReply: false };

describe("task action states", () => {
  const table: Array<[TaskStatus, Runner, typeof page, Record<string, string>, string | null]> = [
    ["scheduled", "model", page, { cancel: "ok", ...MOVE }, null],
    ["queued", "claude-code", page, { cancel: "ok", ...MOVE }, null],
    ["scheduled", "model", { ...page, serviceOff: true }, { cancel: "ok", ...MOVE, runNow: REASONS.cannotRun }, null],
    ["scheduled", "command", page, { cancel: "ok" }, NOTES.command],
    ["scheduled", "job", page, { cancel: "ok", ...MOVE }, null],
    ["running", "model", page, { cancel: "ok", reschedule: REASONS.whileRunning, runNow: REASONS.whileRunning, later: REASONS.whileRunning }, null],
    ["running", "command", page, { cancel: "ok" }, NOTES.command],
    ["submitted", "model", page, { cancel: "ok", reschedule: REASONS.sentToProvider, runNow: REASONS.sentToProvider, later: REASONS.sentToProvider }, null],
    ["completed", "model", page, { reply: "ok", markRead: "ok" }, null],
    ["completed", "model", extension, { markRead: "ok" }, null],
    ["completed", "claude-code", page, { reply: "ok", markRead: "ok" }, null],
    ["completed", "command", page, { markRead: "ok" }, NOTES.command],
    ["completed", "job", extension, { markRead: "ok" }, null],
    ["failed", "model", page, { markRead: "ok", retry: "ok" }, null],
    ["failed", "model", extension, { markRead: "ok", retry: "ok" }, null],
    ["failed", "command", page, { markRead: "ok", retry: "ok?" }, NOTES.command],
    ["failed", "job", page, { markRead: "ok" }, NOTES.jobRetry],
    ["cancelled", "model", page, {}, NOTES.cancelled],
    ["cancelled", "command", page, {}, NOTES.cancelled],
  ];

  it.each(table)("%s %s task: states and note", (status, runner, input, want, note) => {
    const out = taskActionStates(task(status, runner), input);
    expect(shape(out.states)).toEqual(want);
    expect(out.note).toBe(note);
  });

  it("AE3: with the service off, Run now on a waiting model task is grey with the reason", () => {
    expect(taskActionStates(task("scheduled", "model"), { ...page, serviceOff: true }).states.runNow).toEqual({ allowed: false, reason: "Tasks cannot run now" });
  });

  it("a command task has no Run now, Move or Reply in any state, for any caller", () => {
    for (const status of ["queued", "scheduled", "running", "submitted", "completed", "failed", "cancelled"] as TaskStatus[]) {
      for (const input of [page, extension, { ...page, serviceOff: true }]) {
        const { states } = taskActionStates(task(status, "command"), input);
        for (const key of ["runNow", "reschedule", "later", "reply"]) expect([status, key, key in states]).toEqual([status, key, false]);
      }
    }
  });

  it("an extension caller never gets reply", () => {
    for (const status of ["completed", "failed", "scheduled"] as TaskStatus[]) {
      expect("reply" in taskActionStates(task(status, "model"), extension).states).toBe(false);
    }
  });

  it("Retry of a command task asks first and shows the command; Stop series asks first with the waiting run's time", () => {
    expect(taskActionStates(task("failed", "command"), page).states.retry).toEqual({
      allowed: true,
      confirm: { title: "Run the command again?", body: "Within 5 minutes Tidegap runs this on this Mac, as you:", keep: "Keep", go: "Run again", command: "make report" },
    });
    const series = taskActionStates(task("scheduled", "model", { repeat: "daily", seriesId: "s" }), page).states.stopSeries;
    expect(series).toEqual({
      allowed: true,
      confirm: { title: "Stop this series?", body: "“Weekly digest” will not repeat. Its waiting run at 16:00 is cancelled too. Earlier results stay in the Journal.", keep: "Keep", go: "Stop series" },
    });
  });

  it("a failed job run has no Retry and says why, with the job's failure count", () => {
    const job = { ...jobRecord("job-1", "active"), consecutiveFailures: 2 };
    const out = taskActionStates(task("failed", "job"), { ...page, job });
    expect("retry" in out.states).toBe(false);
    expect(out.note).toBe("No Retry on a job's run: the job retries by itself. This is failure 2 of 3; after 3 in a row the job pauses itself.");
  });

  it("a run that stopped during its Batch submit has no Retry", () => {
    expect("retry" in taskActionStates(task("failed", "model", { error: BATCH_SUBMIT_INTERRUPTED_ERROR }), page).states).toBe(false);
  });
});

function jobRecord(jobId: string, status: JobRecord["status"], extra: Partial<JobRecord> = {}): JobRecord {
  return {
    jobId,
    title: "Nightly report",
    status,
    cadence: { kind: "daily" },
    timeZone: "Europe/Paris",
    template: { runner: "prompt", prompt: "p", provider: "claude-code", tools: "files" },
    caps: { ...DEFAULT_JOB_CAPS },
    notify: "every_run",
    originHost: "cli",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    revision: 1,
    nextSeq: 3,
    consecutiveFailures: 0,
    retryUsed: 0,
    ...extra,
  };
}

describe("job action states", () => {
  let dir: string;
  let store: TaskStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-actions-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const states = (job: JobRecord, extra: Partial<Parameters<typeof jobActionStates>[1]> = {}) =>
    jobActionStates(job, { store, canAuthor: true, missingSecrets: [], deferredUntil: null, now: NOW, fmt, ...extra });

  const run = (id: string, status: TaskStatus, scheduledFor?: string) =>
    store.upsert({ taskId: id, status, enqueuedAt: "2026-12-04T10:00:00.000Z", region: "FR", title: "run", jobId: "job-1", bodyJson: body("claude-code"), scheduledFor });

  it("an active job with a planned run: every action; Remove asks first with its counts", () => {
    run("job-1~1", "completed");
    run("job-1~2", "failed");
    run("job-1~3", "scheduled", "2026-12-06T02:00:00.000Z");
    const s = states(jobRecord("job-1", "active", { pendingTaskId: "job-1~3" }));
    expect(shape(s)).toEqual({ edit: "ok", pause: "ok", run_now: "ok", remove: "ok?" });
    expect(s.remove).toEqual({
      allowed: true,
      confirm: { title: "Remove the job “Nightly report”?", body: "Its waiting run is cancelled. Its 2 finished runs stay in the Journal. This cannot be undone.", keep: "Keep", go: "Remove job" },
    });
  });

  it("a running run, a run due within 5 minutes, a missing secret, a Claude limit", () => {
    run("job-1~3", "running");
    expect(states(jobRecord("job-1", "active", { pendingTaskId: "job-1~3" })).run_now).toEqual({ allowed: false, reason: "A run is running now" });
    run("job-1~3", "scheduled", "2026-12-05T13:35:00.000Z");
    expect(states(jobRecord("job-1", "active", { pendingTaskId: "job-1~3" })).run_now).toEqual({ allowed: false, reason: "A run already starts at 14:35, within 5 minutes." });
    run("job-1~3", "scheduled", "2026-12-06T02:00:00.000Z");
    const job = jobRecord("job-1", "active", { pendingTaskId: "job-1~3" });
    expect(states(job, { missingSecrets: ["MAIL_PASSWORD"] }).run_now).toEqual({ allowed: false, reason: "A secret is missing" });
    expect(states(job, { deferredUntil: "2026-12-05T15:30:00.000Z" }).run_now).toEqual({ allowed: false, reason: "Claude limit until 16:30" });
  });

  it("paused: Resume, Run now grey with Resume it first; ended: only Remove; removed: nothing; an extension never edits or removes", () => {
    expect(shape(states(jobRecord("job-1", "paused")))).toEqual({ edit: "ok", resume: "ok", run_now: REASONS.resumeFirst, remove: "ok?" });
    expect(shape(states(jobRecord("job-1", "ended")))).toEqual({ remove: "ok?" });
    expect(shape(states(jobRecord("job-1", "removed")))).toEqual({});
    expect(shape(states(jobRecord("job-1", "active"), { canAuthor: false }))).toEqual({ pause: "ok", run_now: "ok" });
    expect(states(jobRecord("job-1", "ended")).remove).toMatchObject({ confirm: { body: "Nothing waits to run. This cannot be undone." } });
  });
});

describe("states=1 on the task and job routes", () => {
  let dir: string;
  let store: TaskStore;
  let ctx: ApiContext;
  let readiness: Readiness;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-actions-api-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    readiness = assessReadiness({ daemon: "not_installed", lastTickAt: null, runners: null, pendingByProvider: {}, now: NOW });
    ctx = {
      store,
      dbPath: ":memory:",
      feed: mockGridFeed(() => NOW),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "unknown",
      now: () => NOW,
      jobSecretNames: () => [],
      readiness: async () => readiness,
    };
    store.insertJob(jobRecord("job-1", "active"));
    for (const [status, runner] of [["scheduled", "model"], ["scheduled", "command"], ["completed", "model"], ["failed", "job"], ["cancelled", "model"]] as const) store.upsert(task(status, runner));
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const get = async (path: string, query: string, c: ApiContext = ctx) => (await handleApi(c, "GET", path, new URLSearchParams(query))).body as Record<string, any>;
  const without = (o: Record<string, unknown>, keys: string[]) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

  it("adds action_states and action_note after the old fields; without them the answer is the old one", async () => {
    const plain = await get("/api/tasks", "");
    const withStates = await get("/api/tasks", "states=1&tz=Europe/Paris");
    expect(withStates.tasks.map((t: Record<string, unknown>) => without(t, ["action_states", "action_note"]))).toEqual(plain.tasks);
    expect(JSON.stringify(withStates.tasks.map((t: Record<string, unknown>) => without(t, ["action_states", "action_note"])))).toBe(JSON.stringify(plain.tasks));
    for (const t of withStates.tasks) expect(Object.keys(t).slice(-2)).toEqual(["action_states", "action_note"]);
    const waiting = withStates.tasks.find((t: { task_id: string }) => t.task_id === "t-scheduled-model");
    // The background service is not installed: Run now is grey (AE3).
    expect(waiting.action_states.runNow).toEqual({ allowed: false, reason: "Tasks cannot run now" });
    expect(waiting.actions.runNow).toBe(true);
    const detailPlain = await get("/api/tasks/t-failed-job", "");
    const detail = await get("/api/tasks/t-failed-job", "states=1");
    expect(JSON.stringify(without(detail, ["action_states", "action_note"]))).toBe(JSON.stringify(detailPlain));
    expect(detail.action_note).toBe(NOTES.jobRetry);
  });

  it("an extension caller's states have no reply; a ready server's Run now is allowed", async () => {
    const ext = await get("/api/tasks/t-completed-model", "states=1", { ...ctx, canReply: false });
    expect(ext.action_states).toEqual({ markRead: { allowed: true } });
    readiness = assessReadiness({ daemon: "loaded", lastTickAt: new Date(NOW.getTime() - 60_000).toISOString(), runners: null, pendingByProvider: {}, now: NOW });
    expect((await get("/api/tasks/t-scheduled-model", "states=1")).action_states.runNow).toEqual({ allowed: true });
    // A readiness read that fails leaves Run now as the task's own rule.
    expect((await get("/api/tasks/t-scheduled-model", "states=1", { ...ctx, readiness: async () => Promise.reject(new Error("x")) })).action_states.runNow).toEqual({ allowed: true });
  });

  it("jobs: action_states after the old fields of the list and the detail, for this caller", async () => {
    const plain = await get("/api/jobs", "");
    const states = await get("/api/jobs", "states=1");
    expect(JSON.stringify(states.jobs.map((j: Record<string, unknown>) => without(j, ["action_states"])))).toBe(JSON.stringify(plain.jobs));
    expect(states.jobs[0].action_states).toMatchObject({ edit: { allowed: true }, pause: { allowed: true }, run_now: { allowed: true }, remove: { allowed: true } });
    const ext = await get("/api/jobs/job-1", "states=1", { ...ctx, canAuthorJobs: false });
    expect(Object.keys(ext.action_states)).toEqual(["pause", "run_now"]);
    expect(JSON.stringify(without(ext, ["action_states"]))).toBe(JSON.stringify(await get("/api/jobs/job-1", "", { ...ctx, canAuthorJobs: false })));
  });

  it("every reason, note and confirmation holds no word R29 bans", async () => {
    const texts = [
      ...Object.values(REASONS),
      ...Object.values(NOTES),
      JSON.stringify((await get("/api/tasks", "states=1")).tasks.map((t: Record<string, unknown>) => [t.action_states, t.action_note])),
      JSON.stringify((await get("/api/jobs", "states=1")).jobs.map((j: Record<string, unknown>) => j.action_states)),
    ];
    for (const text of texts) for (const word of BANNED) expect([text, word.test(text)]).toEqual([text, false]);
  });
});
