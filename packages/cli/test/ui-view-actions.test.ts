/**
 * Action states with reasons (redesign U4): each status, runner and caller
 * against a table; jobs in every state; `states=1` on the task and job
 * routes adds the states after the old fields and changes nothing else.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assessReadiness, DEFAULT_JOB_CAPS, mockGridFeed, Scheduler, TaskStore, type JobRecord, type Readiness, type TaskRecord, type TaskStatus } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CommandAdapter } from "../src/providers/command.js";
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
  if (runner === "command") return JSON.stringify({ type: "provider_call", provider: "command", model: "", prompt: "", command: { run: "make report", cwd: "~/reports" } });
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

/** `ok`, `ok?` (asks first), `undo` (undoes for 5 seconds) or the reason, per action. */
function shape(states: ActionStates): Record<string, string> {
  return Object.fromEntries(Object.entries(states).map(([k, s]) => [k, s.allowed ? (s.confirm ? "ok?" : s.undo ? "undo" : "ok") : s.reason]));
}

const MOVE = { reschedule: "ok", runNow: "ok", later: "ok" };
/** The tables below write Cancel as allowed: a waiting task's undoes, a started one's asks first (both checked on their own below). */
function cancelAs(status: TaskStatus, want: Record<string, string>): Record<string, string> {
  if (want.cancel !== "ok") return { ...want };
  return { ...want, cancel: status === "running" || status === "submitted" ? "ok?" : "undo" };
}
const page = { canReply: true, serviceOff: false, fmt };
const extension = { ...page, canReply: false };

describe("task action states", () => {
  const table: Array<[TaskStatus, Runner, typeof page, Record<string, string>, string | null]> = [
    ["scheduled", "model", page, { cancel: "ok", ...MOVE }, null],
    ["queued", "claude-code", page, { cancel: "ok", ...MOVE }, null],
    ["scheduled", "model", { ...page, serviceOff: true }, { cancel: "ok", ...MOVE, runNow: REASONS.cannotRun }, null],
    ["scheduled", "command", page, { cancel: "ok", ...MOVE }, null],
    ["scheduled", "command", { ...page, serviceOff: true }, { cancel: "ok", ...MOVE, runNow: REASONS.cannotRun }, null],
    ["scheduled", "job", page, { cancel: "ok", ...MOVE }, null],
    ["running", "model", page, { cancel: "ok", reschedule: REASONS.whileRunning, runNow: REASONS.whileRunning, later: REASONS.whileRunning }, null],
    ["running", "command", page, { cancel: "ok", reschedule: REASONS.whileRunning, runNow: REASONS.whileRunning, later: REASONS.whileRunning }, null],
    ["submitted", "model", page, { cancel: "ok", reschedule: REASONS.sentToProvider, runNow: REASONS.sentToProvider, later: REASONS.sentToProvider }, null],
    ["completed", "model", page, { reply: "ok", markRead: "ok" }, null],
    ["completed", "model", extension, { markRead: "ok" }, null],
    ["completed", "claude-code", page, { reply: "ok", markRead: "ok" }, null],
    ["completed", "command", page, { reply: REASONS.commandReply, markRead: "ok" }, null],
    ["completed", "command", extension, { markRead: "ok" }, null],
    ["completed", "job", extension, { markRead: "ok" }, null],
    ["failed", "model", page, { markRead: "ok", retry: "ok" }, null],
    ["failed", "model", extension, { markRead: "ok", retry: "ok" }, null],
    ["failed", "command", page, { markRead: "ok", retry: "ok?" }, null],
    ["failed", "job", page, { markRead: "ok", retry: NOTES.jobRetry }, null],
    ["cancelled", "model", page, {}, NOTES.cancelled],
    ["cancelled", "command", page, {}, NOTES.cancelledCommand],
    ["cancelled", "job", page, {}, NOTES.cancelledJobRun],
  ];

  it.each(table)("%s %s task: states and note", (status, runner, input, want, note) => {
    const out = taskActionStates(task(status, runner), input);
    expect(shape(out.states)).toEqual(cancelAs(status, want));
    expect(out.note).toBe(note);
  });

  it("AE3: with the service off, Run now on a waiting model task is grey with the reason", () => {
    expect(taskActionStates(task("scheduled", "model"), { ...page, serviceOff: true }).states.runNow).toEqual({ allowed: false, reason: "Tasks cannot run now: the background service is off." });
  });

  it("a command task has Run now and Move as a prompt task has them, in every state and for every caller; only Reply differs", () => {
    for (const status of ["queued", "scheduled", "running", "submitted", "completed", "failed", "cancelled"] as TaskStatus[]) {
      for (const input of [page, extension, { ...page, serviceOff: true }]) {
        const command = taskActionStates(task(status, "command"), input).states;
        const prompt = taskActionStates(task(status, "model"), input).states;
        for (const key of ["runNow", "reschedule", "later"]) expect([status, key, command[key]]).toEqual([status, key, prompt[key]]);
      }
    }
    // Reply: grey with the reason on a finished command, for a caller that may reply; absent for an extension.
    expect(taskActionStates(task("completed", "command"), page).states.reply).toEqual({ allowed: false, reason: "A command has no conversation to answer." });
    expect(taskActionStates(task("completed", "command"), { ...page, serviceOff: true }).states.reply).toEqual({ allowed: false, reason: "A command has no conversation to answer." });
    expect("reply" in taskActionStates(task("completed", "command"), extension).states).toBe(false);
  });

  it("a command job's run: Move, Run now and Retry follow the job rules as a prompt job's run does", () => {
    for (const status of ["queued", "scheduled", "running", "submitted", "completed", "failed", "cancelled"] as TaskStatus[]) {
      for (const input of [page, extension, { ...page, serviceOff: true }]) {
        const command = taskActionStates(task(status, "command", { jobId: "job-1" }), input);
        const prompt = taskActionStates(task(status, "job"), input);
        for (const key of ["runNow", "reschedule", "later", "retry", "cancel"]) expect([status, key, command.states[key]]).toEqual([status, key, prompt.states[key]]);
        expect([status, command.note]).toEqual([status, prompt.note]);
      }
    }
    expect(taskActionStates(task("failed", "command", { jobId: "job-1" }), page).states.retry).toEqual({ allowed: false, reason: NOTES.jobRetry });
  });

  it("an extension caller never gets reply", () => {
    for (const status of ["completed", "failed", "scheduled"] as TaskStatus[]) {
      expect("reply" in taskActionStates(task(status, "model"), extension).states).toBe(false);
    }
  });

  it("Retry of a command task asks first and shows the command; Stop series asks first with the waiting run's time", () => {
    expect(taskActionStates(task("failed", "command"), page).states.retry).toEqual({
      allowed: true,
      confirm: {
        title: "Run the command again?",
        body: `Within 5 minutes Tidegap runs this on this ${process.platform === "darwin" ? "Mac" : "computer"}, as you:`,
        keep: "Keep",
        go: "Run again",
        command: "make report",
        folder: "~/reports",
      },
    });
    const series = taskActionStates(task("scheduled", "model", { repeat: "daily", seriesId: "s" }), page).states.stopSeries;
    expect(series).toEqual({
      allowed: true,
      confirm: { title: "Stop this series?", body: "“Weekly digest” will not repeat. Its waiting run at 16:00 is cancelled too. Earlier results stay in the Journal.", keep: "Keep", go: "Stop series" },
    });
  });

  it("a failed job run has Retry grey with why; the failure count only on the active job's latest run", () => {
    const out = (job: JobRecord | undefined, nextRun?: { at: string }) => taskActionStates(task("failed", "job"), { ...page, ...(job ? { job } : {}), ...(nextRun ? { nextRun } : {}) });
    const reason = (job: JobRecord | undefined) => {
      const retry = out(job).states.retry;
      return retry && !retry.allowed ? retry.reason : retry;
    };
    const latest = { lastTaskId: "t-failed-job" };
    const active = jobRecord("job-1", "active", { ...latest, consecutiveFailures: 2 });
    expect(out(active).note).toBe("This is failure 2 of 3; after 3 in a row the job pauses itself.");
    expect(out(active, { at: "2026-12-06T04:42:00.000Z" }).states.retry).toEqual({ allowed: false, reason: "The job retries its runs. Next try tomorrow 05:42." });
    expect(reason(active)).toBe(NOTES.jobRetry);
    expect(out(jobRecord("job-1", "active", { ...latest, consecutiveFailures: 0 })).note).toBeNull();
    // An older run: the count is not this run's.
    expect(out(jobRecord("job-1", "active", { lastTaskId: "t-other", consecutiveFailures: 2 })).note).toBeNull();
    expect(reason(jobRecord("job-1", "paused", { ...latest, consecutiveFailures: 3, pauseReason: "3 failures" }))).toBe(NOTES.jobPaused);
    expect(reason(jobRecord("job-1", "paused", { ...latest, consecutiveFailures: 1 }))).toBe(NOTES.jobPausedByYou);
    expect(reason(jobRecord("job-1", "ended", latest))).toBe(NOTES.jobStopped);
    expect(reason(jobRecord("job-1", "removed", latest))).toBe(NOTES.jobStopped);
    expect(reason(undefined)).toBe(NOTES.jobRetry);
    expect(out(undefined).note).toBeNull();
  });

  it("a run the provider may have billed (Batch submit cut off, batch lost) has no Retry and says why, job run or not", () => {
    for (const runner of ["model", "job"] as const) {
      const out = taskActionStates(task("failed", runner, { error: BATCH_SUBMIT_INTERRUPTED_ERROR }), page);
      expect("retry" in out.states).toBe(false);
      expect(out.note).toBe(NOTES.mayHaveBilled);
    }
  });
});

const STATUSES: TaskStatus[] = ["queued", "scheduled", "running", "submitted", "completed", "failed", "cancelled"];
const RUNNERS: Runner[] = ["model", "claude-code", "command", "job"];
const ACTIONS = ["cancel", "stopSeries", "reschedule", "runNow", "later", "reply", "markRead", "retry"] as const;

/**
 * Every status and runner for the page with the service running: each
 * action's state (`ok`, `ok?` asks first, the reason; absent = not in the
 * row) and the note. Written from design.md and core `taskActions`, one
 * row per pair, so a change in any cell fails here.
 */
const MATRIX: Record<TaskStatus, Record<Runner, [Record<string, string>, string | null]>> = {
  queued: {
    model: [{ cancel: "ok", ...MOVE }, null],
    "claude-code": [{ cancel: "ok", ...MOVE }, null],
    command: [{ cancel: "ok", ...MOVE }, null],
    job: [{ cancel: "ok", ...MOVE }, null],
  },
  scheduled: {
    model: [{ cancel: "ok", ...MOVE }, null],
    "claude-code": [{ cancel: "ok", ...MOVE }, null],
    command: [{ cancel: "ok", ...MOVE }, null],
    job: [{ cancel: "ok", ...MOVE }, null],
  },
  running: {
    model: [{ cancel: "ok", reschedule: REASONS.whileRunning, runNow: REASONS.whileRunning, later: REASONS.whileRunning }, null],
    "claude-code": [{ cancel: "ok", reschedule: REASONS.whileRunning, runNow: REASONS.whileRunning, later: REASONS.whileRunning }, null],
    command: [{ cancel: "ok", reschedule: REASONS.whileRunning, runNow: REASONS.whileRunning, later: REASONS.whileRunning }, null],
    job: [{ cancel: "ok", reschedule: REASONS.whileRunning, runNow: REASONS.whileRunning, later: REASONS.whileRunning }, null],
  },
  submitted: {
    model: [{ cancel: "ok", reschedule: REASONS.sentToProvider, runNow: REASONS.sentToProvider, later: REASONS.sentToProvider }, null],
    "claude-code": [{ cancel: "ok", reschedule: REASONS.sentToProvider, runNow: REASONS.sentToProvider, later: REASONS.sentToProvider }, null],
    command: [{ cancel: "ok", reschedule: REASONS.sentToProvider, runNow: REASONS.sentToProvider, later: REASONS.sentToProvider }, null],
    job: [{ cancel: "ok", reschedule: REASONS.sentToProvider, runNow: REASONS.sentToProvider, later: REASONS.sentToProvider }, null],
  },
  completed: {
    model: [{ reply: "ok", markRead: "ok" }, null],
    "claude-code": [{ reply: "ok", markRead: "ok" }, null],
    command: [{ reply: REASONS.commandReply, markRead: "ok" }, null],
    job: [{ reply: "ok", markRead: "ok" }, null],
  },
  failed: {
    model: [{ markRead: "ok", retry: "ok" }, null],
    "claude-code": [{ markRead: "ok", retry: "ok" }, null],
    command: [{ markRead: "ok", retry: "ok?" }, null],
    job: [{ markRead: "ok", retry: NOTES.jobRetry }, null],
  },
  cancelled: {
    model: [{}, NOTES.cancelled],
    "claude-code": [{}, NOTES.cancelled],
    command: [{}, NOTES.cancelledCommand],
    job: [{}, NOTES.cancelledJobRun],
  },
};

const CASES = STATUSES.flatMap((status) =>
  RUNNERS.flatMap((runner) =>
    [true, false].flatMap((canReply) => [false, true].map((serviceOff) => ({ status, runner, canReply, serviceOff, repeat: false }))),
  ),
).concat(STATUSES.flatMap((status) => RUNNERS.map((runner) => ({ status, runner, canReply: true, serviceOff: false, repeat: true }))));

describe("every status × runner × caller × service state × action", () => {
  it.each(CASES)("$status $runner canReply=$canReply serviceOff=$serviceOff repeat=$repeat", ({ status, runner, canReply, serviceOff, repeat }) => {
    const [base, note] = MATRIX[status][runner];
    const want: Record<string, string> = cancelAs(status, base);
    if (!canReply) delete want.reply;
    if (serviceOff && want.runNow === "ok") want.runNow = REASONS.cannotRun;
    if (repeat && ["queued", "scheduled", "running", "submitted"].includes(status)) want.stopSeries = "ok?";
    const out = taskActionStates(task(status, runner, repeat ? { repeat: "daily", seriesId: "s" } : {}), { canReply, serviceOff, fmt });
    const got = shape(out.states);
    for (const action of ACTIONS) expect([action, got[action] ?? "absent"]).toEqual([action, want[action] ?? "absent"]);
    expect(Object.keys(got).every((k) => (ACTIONS as readonly string[]).includes(k))).toBe(true);
    expect(out.note).toBe(note);
  });
});

describe("the page carries out every task action", () => {
  it("each action key the server can send has its case in the page's acts: a write, Reply or Move", async () => {
    // The page drops a key it has no case for (acts.js run): the button would do nothing.
    const { ACT_POSTS } = (await import("../ui/row.js")) as { ACT_POSTS: Record<string, unknown> };
    const own = ["reply", "later", "reschedule"];
    expect(ACTIONS.filter((key) => !own.includes(key) && !(key in ACT_POSTS))).toEqual([]);
  });
});

/**
 * Cancel per status and runner: a waiting task undoes for 5 seconds, with the
 * toast that says what happens to its series or job; a started one asks first
 * with what Cancel does to it (core `cancelTask`).
 */
const ASKS: Record<"running" | "submitted", string> = {
  running: "“Weekly digest” is running now. Its run is stopped and does not start again.",
  submitted: "“Weekly digest” is in a provider batch. Tidegap stops waiting for its answer, but the provider may still run it and bill it.",
};
const AFTER = { job: " The job makes its next run by itself.", series: " Its series goes on: the next run is planned as usual.", none: "" };

describe("Cancel: a waiting task undoes, a started one asks first", () => {
  const inputs = [page, extension, { ...page, serviceOff: true }];
  const cases = (["queued", "scheduled", "running", "submitted"] as const).flatMap((status) =>
    RUNNERS.flatMap((runner) => [false, true].map((repeat) => ({ status, runner, repeat }))),
  );
  it.each(cases)("$status $runner repeat=$repeat", ({ status, runner, repeat }) => {
    const job = runner === "job";
    const after = job ? AFTER.job : repeat ? AFTER.series : AFTER.none;
    const r = task(status, runner, repeat ? { repeat: "daily", seriesId: "s" } : {});
    const want =
      status === "running" || status === "submitted"
        ? { allowed: true, confirm: { title: job ? "Cancel this run?" : "Cancel this task?", body: `${ASKS[status]}${after}`, keep: "Keep", go: "Yes, cancel" } }
        : { allowed: true, undo: { line: `Cancelled “Weekly digest”.${after}`, kept: "Kept “Weekly digest”." } };
    for (const input of inputs) expect(taskActionStates(r, input).states.cancel).toEqual(want);
  });
});

/** The route and body of each task action, as the page posts it. */
const ROUTES: Record<(typeof ACTIONS)[number], [string, Record<string, unknown>]> = {
  cancel: ["cancel", {}],
  stopSeries: ["cancel", { series: true }],
  reschedule: ["reschedule", { deadline: "2026-12-09T12:00:00.000Z" }],
  runNow: ["run-now", {}],
  later: ["postpone", { delay_minutes: 600 }],
  reply: ["reply", { text: "And the totals?" }],
  markRead: ["read", {}],
  retry: ["retry", {}],
};

describe("the server's own routes agree with the states", () => {
  let dir: string;
  let store: TaskStore;
  let scheduler: Scheduler;
  let ctx: ApiContext;

  beforeEach(() => {
    // The scheduler reads Date: the clock is the test's NOW, never the wall clock.
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-actions-agree-"));
    const dbPath = join(dir, "queue.db");
    store = new TaskStore({ dbPath });
    scheduler = new Scheduler({ dbPath, feed: mockGridFeed(() => NOW), eager: false, signing: false });
    store.insertJob(jobRecord("job-1", "active"));
    ctx = { store, dbPath, feed: mockGridFeed(() => NOW), defaultRegion: "FR", quota: () => ({}), daemonStatus: () => "unknown", now: () => NOW, scheduler, actor: "page", canReply: true, jobSecretNames: () => [] };
  });
  afterEach(() => {
    scheduler.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it.each(STATUSES.flatMap((status) => RUNNERS.map((runner) => ({ status, runner }))))(
    "$status $runner: an allowed action succeeds, an absent or refused one is refused",
    async ({ status, runner }) => {
      const extra = { repeat: "daily", seriesId: `s-${status}-${runner}` } as const;
      const { states } = taskActionStates(task(status, runner, extra), { canReply: true, serviceOff: false, fmt });
      for (const action of ACTIONS) {
        const id = `t-${status}-${runner}-${action}`;
        store.upsert({ ...task(status, runner, extra), taskId: id, ...(status === "scheduled" ? { scheduledFor: "2026-12-05T15:00:00.000Z" } : {}) });
        const [route, body] = ROUTES[action];
        const res = await handleApi(ctx, "POST", `/api/tasks/${id}/${route}`, new URLSearchParams(), body);
        const ok = res.status < 300;
        // Mark read has no refusal of its own: on a waiting task it is absent, not refused.
        if (action === "markRead" && !states.markRead) continue;
        expect([action, ok, res.status === 409 || res.status === 400 || ok ? "" : JSON.stringify(res.body)]).toEqual([action, states[action]?.allowed === true, ""]);
      }
    },
  );
});

describe("a command task: the page's Move and Run now routes move it and start it", () => {
  let dir: string;
  let scheduler: Scheduler;
  let ctx: ApiContext;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-actions-command-"));
    const dbPath = join(dir, "queue.db");
    scheduler = new Scheduler({ dbPath, feed: mockGridFeed(), eager: false, signing: false });
    ctx = { store: scheduler.ledger()!, dbPath, feed: mockGridFeed(), defaultRegion: "FR", quota: () => ({}), daemonStatus: () => "unknown", scheduler, actor: "page", canReply: true, jobSecretNames: () => [] };
  });
  afterEach(() => {
    scheduler.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  const post = (id: string, route: string, body: Record<string, unknown> = {}) => handleApi(ctx, "POST", `/api/tasks/${id}/${route}`, new URLSearchParams(), body);
  const due = (id: string) => Date.parse(ctx.store.get(id)!.scheduledFor!);

  it("Move to an exact time, Later and Run now each change its time; the tick then runs the harmless command", async () => {
    const t = await scheduler.enqueueCommandTask({ run: "true", cwd: dir }, { deadline: new Date(Date.now() + 20 * 3_600_000), region: "FR" });
    const { states } = taskActionStates(ctx.store.get(t.taskId)!, page);
    expect(shape(states)).toMatchObject(MOVE);
    const at = new Date(Date.now() + 5 * 3_600_000);
    expect((await post(t.taskId, "reschedule", { at: at.toISOString() })).status).toBe(200);
    expect(due(t.taskId)).toBe(at.getTime());
    expect((await post(t.taskId, "postpone", { delay_minutes: 60 })).status).toBe(200);
    expect(due(t.taskId)).toBeGreaterThan(at.getTime());
    expect((await post(t.taskId, "run-now")).status).toBe(200);
    expect(due(t.taskId)).toBeLessThanOrEqual(Date.now());
    const command = new CommandAdapter({ adapters: {}, jobRunner: () => undefined, readSecrets: () => ({ values: {}, missing: [] }), env: { PATH: "/usr/bin:/bin", HOME: dir }, home: dir });
    await scheduler.tick({ command });
    expect(ctx.store.get(t.taskId)!.status).toBe("completed");
    // A finished command: Reply is grey with its reason, and the route refuses it.
    expect(taskActionStates(ctx.store.get(t.taskId)!, page).states.reply).toEqual({ allowed: false, reason: REASONS.commandReply });
    expect((await post(t.taskId, "reply", { text: "And?" })).status).toBe(409);
  }, 20_000);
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

  // A finished run has its finish time, as both cores write it.
  const run = (id: string, status: TaskStatus, scheduledFor?: string) =>
    store.upsert({
      taskId: id,
      status,
      enqueuedAt: "2026-12-04T10:00:00.000Z",
      ...(["completed", "failed", "cancelled"].includes(status) ? { completedAt: "2026-12-04T10:05:00.000Z" } : {}),
      region: "FR",
      title: "run",
      jobId: "job-1",
      bodyJson: body("claude-code"),
      scheduledFor,
    });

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
    expect(shape(states(jobRecord("job-1", "paused"), { canAuthor: false }))).toEqual({ resume: "ok", run_now: REASONS.resumeFirst });
    expect(shape(states(jobRecord("job-1", "ended"), { canAuthor: false }))).toEqual({});
    expect(states(jobRecord("job-1", "ended")).remove).toMatchObject({ confirm: { body: "Nothing waits to run. This cannot be undone." } });
  });

  it("a job whose template does not parse: only Remove, as core refuses the rest", () => {
    const corrupt = jobRecord("job-1", "paused", { pauseReason: "corrupt template" });
    expect(shape(states(corrupt))).toEqual({ remove: "ok?" });
    expect(shape(states(corrupt, { canAuthor: false }))).toEqual({});
  });

  it("Remove counts what core removeJob does: every queued and scheduled run is cancelled, a running one finishes", () => {
    run("job-1~1", "completed");
    run("job-1~2", "running");
    run("job-1~3", "scheduled", "2026-12-06T02:00:00.000Z");
    run("job-1~4", "queued");
    const body = (job: JobRecord) => (states(job).remove as { confirm: { body: string } }).confirm.body;
    expect(body(jobRecord("job-1", "active", { pendingTaskId: "job-1~3", extraTaskId: "job-1~2" }))).toBe(
      "Its 2 waiting runs are cancelled. Its run that is running now is not stopped; it finishes. Its finished run stays in the Journal. This cannot be undone.",
    );
    run("job-1~3", "completed");
    run("job-1~4", "failed");
    expect(body(jobRecord("job-1", "active"))).toBe("Its run that is running now is not stopped; it finishes. Its 3 finished runs stay in the Journal. This cannot be undone.");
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
    expect(waiting.action_states.runNow).toEqual({ allowed: false, reason: "Tasks cannot run now: the background service is off." });
    expect(waiting.actions.runNow).toBe(true);
    const detailPlain = await get("/api/tasks/t-failed-job", "");
    const detail = await get("/api/tasks/t-failed-job", "states=1");
    expect(JSON.stringify(without(detail, ["action_states", "action_note"]))).toBe(JSON.stringify(detailPlain));
    expect(detail.action_states.retry).toEqual({ allowed: false, reason: NOTES.jobRetry });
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
    // Only the keys states=1 adds, in this order, after the old ones: `action_states`, then the Jobs list's `group` and `status_line` (U24).
    const added = ["action_states", "group", "status_line"];
    states.jobs.forEach((j: Record<string, unknown>, i: number) => expect(Object.keys(j)).toEqual([...Object.keys(plain.jobs[i]), ...added]));
    expect(JSON.stringify(states.jobs.map((j: Record<string, unknown>) => without(j, added)))).toBe(JSON.stringify(plain.jobs));
    expect(states.jobs[0].action_states).toMatchObject({ edit: { allowed: true }, pause: { allowed: true }, run_now: { allowed: true }, remove: { allowed: true } });
    const ext = await get("/api/jobs/job-1", "states=1", { ...ctx, canAuthorJobs: false });
    expect(Object.keys(ext.action_states)).toEqual(["pause", "run_now"]);
    const extPlain = await get("/api/jobs/job-1", "", { ...ctx, canAuthorJobs: false });
    expect(Object.keys(ext)).toEqual([...Object.keys(extPlain), ...added]);
    expect(JSON.stringify(without(ext, added))).toBe(JSON.stringify(extPlain));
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
