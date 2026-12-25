/**
 * Job routes of `tidegap ui` (jobs U7, KTD13): the scope matrix (the page
 * and a `macos` token author jobs, an extension never does), the body
 * rules, `actions` per caller, secrets by name only, history paging, the
 * summary fields and the change stream.
 */

import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockGridFeed, pauseJob, Scheduler, TaskStore, updateJob } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { listJobSecretNames, setJobSecret } from "../src/jobs/secrets.js";
import { ClientRegistry } from "../src/ui/clients.js";
import { EXTENSION_FIELDS, isJobWriteRoute, JOB_FORM_CHECKS_PER_MINUTE, JOB_PREVIEWS_PER_MINUTE, JOB_WRITES_PER_MINUTE } from "../src/ui/jobs-api.js";
import { startUiServer, type UiServer } from "../src/ui/server.js";
import type { UpdateView } from "../src/update/cache.js";

const PAGE = "page-token-jobs-0123456789";
const EXT_ORIGIN = "chrome-extension://abcdefghijklmnop";
const SECRET = "imap-fixture-Q7f3kLm9";
const UPDATE_VIEW: UpdateView = { state: "unknown", running: "1.0.0", installed: "1.0.0", latest: null, checked_at: null, restart_needed: false, command: "tidegap update", run: null };

let dir: string;
let ui: UiServer;
let mac: string;
let ext: string;
let secretsFile: string;
/** Raw response texts: none may hold the secret value. */
let texts: string[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-ui-jobs-"));
  secretsFile = join(dir, "job-secrets.json");
  texts = [];
  const registry = new ClientRegistry(dir);
  mac = registry.add({ name: "Mac", kind: "macos" }).token;
  ext = registry.add({ name: "Chrome", kind: "extension" }).token;
  ui = await startUiServer({
    token: PAGE,
    dbPath: join(dir, "queue.db"),
    stateDir: dir,
    assetDir: dir,
    feed: mockGridFeed(),
    defaultRegion: "FR",
    quota: () => ({}),
    daemonStatus: () => "unknown",
    pollMs: 50,
    jobSecretNames: () => listJobSecretNames(secretsFile),
    update: () => UPDATE_VIEW,
  });
});
afterEach(async () => {
  vi.useRealTimers();
  for (const t of texts) expect(t).not.toContain(SECRET);
  await ui.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Call {
  token?: string;
  origin?: string;
  json?: unknown;
  type?: string;
  method?: string;
  headers?: Record<string, string>;
}
async function api(path: string, call: Call = {}): Promise<{ status: number; body: Record<string, any> }> {
  const headers: Record<string, string> = { authorization: `Bearer ${call.token ?? PAGE}`, ...call.headers };
  if (call.origin) headers.origin = call.origin;
  let body: string | undefined;
  if (call.json !== undefined) {
    headers["content-type"] = call.type ?? "application/json";
    body = JSON.stringify(call.json);
  }
  const res = await fetch(`${ui.url}${path.replace(/^\//, "")}`, { method: call.method ?? (body === undefined ? "GET" : "POST"), headers, body });
  const text = await res.text();
  texts.push(text);
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, any>) : {} };
}
const post = (path: string, json?: unknown, call: Call = {}) => api(path, { method: "POST", ...(json === undefined ? {} : { json }), ...call });

const PROMPT_JOB = { title: "Mail triage", cadence: { kind: "daily" }, window: { start: "00:00", end: "08:00" }, time_zone: "Europe/Berlin", runner: "prompt", prompt: "check mail" };
const COMMAND_JOB = { title: "Logs", cadence: { kind: "hours", every: 6 }, runner: "command", command: "echo x", prompt: "say what broke", secrets: ["IMAP_PASSWORD"], caps: { command_timeout_s: 60 } };

// Tomorrow 11:07:30 UTC, midday in Berlin: the 00:00-08:00 window is hours away, so the first run
// cannot start within the 5 minutes that turn run_now off, and the day cannot roll over mid-test.
function freezeMidday(): void {
  const d = new Date();
  vi.useFakeTimers({ now: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 11, 7, 30), toFake: ["Date"] });
}

async function created(job: unknown = PROMPT_JOB): Promise<Record<string, any>> {
  const res = await post("/api/jobs", job);
  expect(res.status).toBe(201);
  return res.body;
}

describe("job routes: create, read, change", () => {
  it("POST /api/jobs creates a job with its guarantee and first run; GET lists and shows it", async () => {
    freezeMidday();
    const job = await created();
    expect(job).toMatchObject({
      title: "Mail triage",
      status: "active",
      revision: expect.any(Number),
      guarantee: "runs every day between 00:00 and 08:00",
      runner: "prompt",
      provider: "claude-code",
      tools: "none",
      cwd: "~",
      notify: "every_run",
      origin_host: "page",
      // Effective values: a prompt job runs no command; claude-code gets 30 minutes.
      caps: { command_timeout_s: null, llm_timeout_s: 1800, max_budget_usd: 1, output_cap_bytes: 10485760 },
      actions: { edit: true, pause: true, resume: false, run_now: true, remove: true },
    });
    expect(job.next_run.task_id).toBe(`${job.job_id}~1`);
    const list = await api("/api/jobs");
    expect(list.body.jobs.map((j: { job_id: string }) => j.job_id)).toEqual([job.job_id]);
    const detail = await api(`/api/jobs/${job.job_id}`);
    expect(detail.body.recent).toHaveLength(1);
    expect(detail.body.recent[0]).toMatchObject({ task_id: `${job.job_id}~1`, receipt_id: null, preview: null });
    expect((await api("/api/jobs/job-00000000")).status).toBe(404);
  });

  it("Job.wake is null for an unbound job and names the rule and session of a bound one; the page cannot set it, and its edit keeps it", async () => {
    const plain = await created();
    expect(plain.wake).toBeNull();
    const S = "5e55a0b1-2222-4333-8444-955566667777";
    const other = new Scheduler({ dbPath: join(dir, "queue.db"), feed: mockGridFeed(), eager: false, signing: false });
    try {
      await updateJob(other, plain.job_id, { wake: { on: "match", pattern: "^ALERT", sessionId: S, agent: "claude-code" } });
    } finally {
      other.shutdown();
    }
    const bound = (await api(`/api/jobs/${plain.job_id}`)).body;
    expect(bound.wake).toEqual({ on: "match", pattern: "^ALERT", session_id: S });
    const edited = await post(`/api/jobs/${plain.job_id}/update`, { revision: bound.revision, title: "Deploy monitor" });
    expect(edited.status).toBe(200);
    expect(edited.body.wake).toEqual({ on: "match", pattern: "^ALERT", session_id: S });
    const refused = await post(`/api/jobs/${plain.job_id}/update`, { revision: edited.body.revision, wake: null });
    expect(refused.status).toBe(400);
    expect((await post("/api/jobs", { ...PROMPT_JOB, wake: { on: "failures" } })).status).toBe(400);
  });

  it("until and count: create stores the end, the Job shows ends, null clears one, a bad value gets 400 with the rule", async () => {
    const plain = await created();
    expect(plain.ends).toBeNull();
    const job = await created({ ...PROMPT_JOB, until: "2099-11-17", count: 3 });
    expect(job).toMatchObject({ ends: { until: "2099-11-17", runs_left: 3 }, ended_at: null, end_reason: null });
    const cleared = await post(`/api/jobs/${job.job_id}/update`, { revision: job.revision, count: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.ends).toEqual({ until: "2099-11-17", runs_left: null });
    const bad = await post(`/api/jobs/${job.job_id}/update`, { revision: cleared.body.revision, count: 0 });
    expect(bad).toMatchObject({ status: 400, body: { error: "count must be a whole number from 1 to 1000" } });
    expect((await post("/api/jobs", { ...PROMPT_JOB, until: "2020-01-01" })).status).toBe(400);
  });

  it("an ended job: hidden from GET /api/jobs, listed by ?status=ended with when and why, and only remove is offered", async () => {
    const job = await created({ ...PROMPT_JOB, count: 1 });
    const store = new TaskStore({ dbPath: join(dir, "queue.db") });
    const row = store.getJob(job.job_id)!;
    store.updateJobIf({ ...row, status: "ended", endReason: "count", runsLeft: 0, endedAt: "2026-11-17T22:00:00.000Z", pendingTaskId: undefined }, row.revision);
    store.close();
    expect((await api("/api/jobs")).body.jobs).toEqual([]);
    const ended = await api("/api/jobs?status=ended");
    expect(ended.status).toBe(200);
    expect(ended.body.jobs).toHaveLength(1);
    expect(ended.body.jobs[0]).toMatchObject({
      status: "ended",
      ended_at: "2026-11-17T22:00:00.000Z",
      end_reason: "count",
      ends: { until: null, runs_left: 0 },
      actions: { edit: false, pause: false, resume: false, run_now: false, remove: true },
    });
    expect((await api("/api/jobs?status=gone")).status).toBe(400);
  });

  it("a command job: the summarize prompt shows as prompt, caps in seconds, missing_secrets names an unset secret", async () => {
    const job = await created(COMMAND_JOB);
    expect(job).toMatchObject({ runner: "command", command: "echo x", prompt: "say what broke", secrets: ["IMAP_PASSWORD"], missing_secrets: ["IMAP_PASSWORD"] });
    expect(job.caps.command_timeout_s).toBe(60);
    setJobSecret("IMAP_PASSWORD", SECRET, secretsFile);
    expect((await api(`/api/jobs/${job.job_id}`)).body.missing_secrets).toEqual([]);
    expect((await api("/api/jobs/secrets")).body).toEqual({ names: ["IMAP_PASSWORD"] });
  });

  it("time limits: none and seconds are stored, caps_set and limits name the job's own, null hands one back to the setting, 0 gets 400 naming none", async () => {
    const job = await created({ ...PROMPT_JOB, caps: { llm_timeout_s: "none" } });
    expect(job.caps).toMatchObject({ command_timeout_s: null, llm_timeout_s: "none" });
    expect(job.caps_set).toEqual(["llm_timeout_s"]);
    expect(job.limits).toEqual({ llm_timeout: { value_s: "none", source: "task" }, retries: { value: 1, source: "default" }, retry_delay: { value_s: 1800, source: "default" } });
    const zero = await post(`/api/jobs/${job.job_id}/update`, { revision: job.revision, caps: { llm_timeout_s: 0 } });
    expect(zero).toMatchObject({ status: 400, body: { error: "caps.llm_timeout_s: 0 is not a time limit; use none for no time limit." } });
    const text = await post(`/api/jobs/${job.job_id}/update`, { revision: job.revision, caps: { llm_timeout_s: "30m" } });
    expect(text).toMatchObject({ status: 400, body: { error: 'caps.llm_timeout_s must be seconds or "none"' } });
    const cleared = await post(`/api/jobs/${job.job_id}/update`, { revision: job.revision, caps: { llm_timeout_s: null } });
    expect(cleared.status).toBe(200);
    expect(cleared.body.caps_set).toEqual([]);
    expect(cleared.body.limits).toEqual({ llm_timeout: { value_s: 1800, source: "default" }, retries: { value: 1, source: "default" }, retry_delay: { value_s: 1800, source: "default" } });
    // A create without caps stores none of its own.
    expect((await created()).caps_set).toEqual([]);
  });

  it("retries: retries and retry_delay_s are stored as the job's own, null hands them back, bad values get 400", async () => {
    const job = await created({ ...PROMPT_JOB, caps: { retries: 0, retry_delay_s: 120 } });
    expect(job.caps).toMatchObject({ retries: 0, retry_delay_s: 120 });
    expect(job.caps_set).toEqual(["retries", "retry_delay_s"]);
    expect(job.limits).toMatchObject({ retries: { value: 0, source: "task" }, retry_delay: { value_s: 120, source: "task" } });
    const eleven = await post(`/api/jobs/${job.job_id}/update`, { revision: job.revision, caps: { retries: 11 } });
    expect(eleven).toMatchObject({ status: 400, body: { error: "caps.retries: Retries must be a whole number from 0 to 10; 0 turns automatic retries off." } });
    const none = await post(`/api/jobs/${job.job_id}/update`, { revision: job.revision, caps: { retry_delay_s: "none" } });
    expect(none.status).toBe(400);
    const cleared = await post(`/api/jobs/${job.job_id}/update`, { revision: job.revision, caps: { retries: null, retry_delay_s: null } });
    expect(cleared.body.caps_set).toEqual([]);
    expect(cleared.body.limits).toMatchObject({ retries: { value: 1, source: "default" } });
  });

  it("GET /api/jobs adds run_limits: what a job that sets none gets now, per runner", async () => {
    const list = await api("/api/jobs");
    expect(list.body.run_limits.command).toEqual({ command_timeout: { value_s: 1800, source: "default" }, retries: { value: 1, source: "default" }, retry_delay: { value_s: 1800, source: "default" } });
    expect(list.body.run_limits["claude-code"]).toEqual({ llm_timeout: { value_s: 1800, source: "default" }, retries: { value: 1, source: "default" }, retry_delay: { value_s: 1800, source: "default" } });
    expect(list.body.run_limits.ollama).toEqual({ llm_timeout: { value_s: 600, source: "default" }, retries: { value: 1, source: "default" }, retry_delay: { value_s: 1800, source: "default" } });
  });

  it("update needs the current revision: a stale one gets 409; a partial body changes only its fields", async () => {
    const job = await created();
    const stale = await post(`/api/jobs/${job.job_id}/update`, { revision: job.revision - 1, title: "x" });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "stale_revision", error: expect.stringMatching(/^job changed meanwhile \(revision \d+\)/) });
    const ok = await post(`/api/jobs/${job.job_id}/update`, { revision: job.revision, title: "Mail", window: null, notify: "failures" });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ title: "Mail", window: null, notify: "failures", prompt: "check mail", guarantee: "runs at least every 24 h, never sooner than 12 h after the last run" });
    expect(ok.body.revision).toBeGreaterThan(job.revision);
    expect((await post(`/api/jobs/${job.job_id}/update`, { title: "x" })).status).toBe(400);
  });

  it("pause, run now on a paused job (409), resume, run now, remove; the core's sentences come back", async () => {
    freezeMidday();
    const job = await created();
    expect((await post(`/api/jobs/${job.job_id}/pause`)).body).toMatchObject({ status: "paused", pause_reason: "manual", actions: { resume: true, pause: false } });
    expect(await post(`/api/jobs/${job.job_id}/run-now`)).toEqual({ status: 409, body: { error: "job is paused" } });
    expect((await post(`/api/jobs/${job.job_id}/resume`)).body.status).toBe("active");
    const run = await post(`/api/jobs/${job.job_id}/run-now`);
    expect(run.status).toBe(200);
    expect(run.body.next_run.task_id).toMatch(new RegExp(`^${job.job_id}~`));
    expect(await post(`/api/jobs/${job.job_id}/remove`)).toEqual({ status: 200, body: { job_id: job.job_id, status: "removed" } });
    expect((await api("/api/jobs")).body.jobs).toEqual([]);
    expect((await api("/api/jobs?status=removed")).body.jobs).toHaveLength(1);
    expect((await api("/api/jobs?status=gone")).status).toBe(400);
  });

  it("run now on a run of a job while another run of the job is active answers waits_for with that run's id; with none, no waits_for", async () => {
    freezeMidday();
    const job = await created();
    const planned = job.next_run.task_id as string;
    const extra = (await post(`/api/jobs/${job.job_id}/run-now`)).body.next_run.task_id as string;
    expect(extra).not.toBe(planned);
    const alone = await post(`/api/tasks/${encodeURIComponent(extra)}/run-now`);
    expect(alone.status).toBe(200);
    expect(alone.body).toMatchObject({ task_id: extra, status: "scheduled" });
    expect(alone.body).not.toHaveProperty("waits_for");
    const store = new TaskStore({ dbPath: join(dir, "queue.db") });
    expect(store.claimScheduled(extra)).toBe(true);
    store.close();
    const waits = await post(`/api/tasks/${encodeURIComponent(planned)}/run-now`);
    expect(waits.status).toBe(200);
    expect(waits.body).toMatchObject({ task_id: planned, status: "scheduled", waits_for: extra });
  });

  it("/api/summary: while the extra run runs, next_job_run is the planned occurrence", async () => {
    freezeMidday();
    const job = await created();
    const planned = job.next_run.task_id as string;
    const extra = (await post(`/api/jobs/${job.job_id}/run-now`)).body.next_run.task_id as string;
    const store = new TaskStore({ dbPath: join(dir, "queue.db") });
    expect(store.claimScheduled(extra)).toBe(true);
    const plannedAt = store.get(planned)!;
    store.close();
    const summary = await api("/api/summary");
    expect(summary.body.next_job_run).toEqual({ job_id: job.job_id, title: "Mail triage", at: plannedAt.scheduledFor ?? plannedAt.notBefore });
  });

  it("run previews use the core's rule: one redacted line, at most 300 code points; a failed run shows its first error line", async () => {
    const job = await created();
    const store = new TaskStore({ dbPath: join(dir, "queue.db") });
    const at = (i: number) => new Date(Date.now() + i * 1000).toISOString();
    const run = (i: number, over: Record<string, unknown>) => store.upsert({ taskId: `${job.job_id}~${i}`, enqueuedAt: at(i), completedAt: at(i), region: "FR", jobId: job.job_id, ...over } as never);
    run(2, { status: "completed", result: { text: "€".repeat(400) } });
    run(3, { status: "failed", error: "\n\u0007\nexit 2: sk-ant-AAAAABBBBBBCCCCCCDDDDDD\nmore" });
    run(4, { status: "completed", result: { text: "a\n\n  b" } });
    store.close();
    const recent = (await api(`/api/jobs/${job.job_id}`)).body.recent as Array<{ task_id: string; preview: string | null; error: string | null }>;
    const of = (i: number) => recent.find((r) => r.task_id === `${job.job_id}~${i}`)!;
    expect(Array.from(of(2).preview!)).toHaveLength(300);
    expect(of(2).preview!.endsWith("€…")).toBe(true);
    expect(of(3)).toMatchObject({ preview: null, error: "exit 2: [REDACTED]" });
    expect(of(4)).toMatchObject({ preview: "a b", error: null });
  });

  it("history pages with before; next_before is null at the end", async () => {
    const job = await created();
    const store = new TaskStore({ dbPath: join(dir, "queue.db") });
    for (let i = 2; i <= 3; i++) {
      store.upsert({ taskId: `${job.job_id}~${i}`, status: "cancelled", enqueuedAt: new Date(Date.now() + i * 1000).toISOString(), region: "FR", jobId: job.job_id } as never);
    }
    store.close();
    const first = await api(`/api/jobs/${job.job_id}/history?limit=2`);
    expect(first.body.runs.map((r: { task_id: string }) => r.task_id)).toEqual([`${job.job_id}~3`, `${job.job_id}~2`]);
    expect(first.body.next_before).toBe(`${job.job_id}~2`);
    const second = await api(`/api/jobs/${job.job_id}/history?limit=2&before=${first.body.next_before}`);
    expect(second.body).toEqual({ runs: [expect.objectContaining({ task_id: `${job.job_id}~1` })], next_before: null });
    expect((await api(`/api/jobs/${job.job_id}/history?limit=0`)).status).toBe(400);
    expect((await api(`/api/jobs/${job.job_id}/history?before=nope`)).status).toBe(400);
  });

  it("preview answers the guarantee and the first run without writing", async () => {
    const res = await post("/api/jobs/preview", { cadence: { kind: "daily" }, window: { start: "22:00", end: "06:00" }, time_zone: "Europe/Paris" });
    expect(res.status).toBe(200);
    expect(res.body.guarantee).toBe("runs every day between 22:00 and 06:00");
    expect(Object.keys(res.body.first_run).sort()).toEqual(["deadline", "earliest", "intensity_g_per_kwh", "planned_at"]);
    expect((await api("/api/jobs")).body.jobs).toEqual([]);
    expect((await post("/api/jobs/preview", { cadence: { kind: "hours", every: 1 } })).status).toBe(400);
  });

  it("task items carry job_id and job_title; /api/summary has job counts and the next job run", async () => {
    const job = await created();
    const second = await created({ ...PROMPT_JOB, title: "Other" });
    await post(`/api/jobs/${second.job_id}/pause`);
    const tasks = await api("/api/tasks");
    expect(tasks.body.tasks.find((t: { task_id: string }) => t.task_id === `${job.job_id}~1`)).toMatchObject({ job_id: job.job_id, job_title: "Mail triage" });
    const summary = await api("/api/summary");
    expect(summary.body.jobs).toEqual({ active: 1, paused: 1 });
    expect(summary.body.next_job_run).toMatchObject({ job_id: job.job_id, title: "Mail triage", at: expect.any(String) });
  });
});

describe("job status fields (KTD15)", () => {
  /** Change one occurrence row and add events to it, from a second store (the tick's view). */
  function ledger(fn: (store: TaskStore) => void): void {
    const store = new TaskStore({ dbPath: join(dir, "queue.db") });
    try {
      fn(store);
    } finally {
      store.close();
    }
  }

  it("a running occurrence has next_run.started_at from its dispatched event; a scheduled one has null", async () => {
    const job = await created();
    const taskId = job.next_run.task_id as string;
    expect(job.next_run).toMatchObject({ started_at: null, deferred_until: null });
    let dispatchedAt = "";
    ledger((store) => {
      store.upsert({ ...store.get(taskId)!, status: "running" });
      store.recordEvent(taskId, { kind: "dispatched", actor: "tick" });
      dispatchedAt = store.listTaskEvents(taskId).at(-1)!.at;
    });
    const running = (await api(`/api/jobs/${job.job_id}`)).body;
    expect(running.next_run).toMatchObject({ status: "running", started_at: dispatchedAt, deferred_until: null });
  });

  it("deferred_until is the retry_at of the newest deferred event while it is ahead; a past one or a later dispatch gives null", async () => {
    const job = await created();
    const taskId = job.next_run.task_id as string;
    const ahead = new Date(Date.now() + 3_600_000).toISOString();
    ledger((store) => {
      // The tick's deferral: the row waits until retry_at.
      store.upsert({ ...store.get(taskId)!, notBefore: ahead });
      store.recordEvent(taskId, { kind: "dispatched", actor: "tick" });
      store.recordEvent(taskId, { kind: "deferred", actor: "tick", details: { retry_at: ahead, reason: "usage limit" } });
    });
    expect((await api(`/api/jobs/${job.job_id}`)).body.next_run).toMatchObject({ status: "scheduled", started_at: null, deferred_until: ahead });
    ledger((store) => store.recordEvent(taskId, { kind: "dispatched", actor: "tick" }));
    expect((await api(`/api/jobs/${job.job_id}`)).body.next_run.deferred_until).toBeNull();

    const other = await created({ ...PROMPT_JOB, title: "Past" });
    const past = new Date(Date.now() - 60_000).toISOString();
    ledger((store) => store.recordEvent(other.next_run.task_id, { kind: "deferred", actor: "tick", details: { retry_at: past } }));
    expect((await api(`/api/jobs/${other.job_id}`)).body.next_run.deferred_until).toBeNull();
  });

  it("Run now on a deferred run adds an extra run due now; the deferred run keeps waiting for retry_at", async () => {
    freezeMidday();
    const job = await created();
    const taskId = job.next_run.task_id as string;
    const ahead = new Date(Date.now() + 3_600_000).toISOString();
    ledger((store) => {
      store.upsert({ ...store.get(taskId)!, notBefore: ahead });
      store.recordEvent(taskId, { kind: "deferred", actor: "tick", details: { retry_at: ahead, reason: "usage limit" } });
    });
    expect((await api(`/api/jobs/${job.job_id}`)).body.next_run.deferred_until).toBe(ahead);
    const run = await post(`/api/jobs/${job.job_id}/run-now`);
    expect(run.status).toBe(200);
    // The next run is the extra run, which runs first; run now is off until it ran.
    expect(run.body.next_run).toMatchObject({ task_id: `${job.job_id}~2x`, status: "scheduled", deferred_until: null });
    expect(run.body.actions.run_now).toBe(false);
    let notBefore: string | undefined;
    ledger((store) => (notBefore = store.get(taskId)!.notBefore));
    expect(notBefore).toBe(ahead);
  });

  it("late is true for a run that finished after its deadline, false before; last_run matches", async () => {
    const job = await created();
    const base = Date.parse("2026-10-20T00:00:00.000Z");
    ledger((store) => {
      const row = store.get(job.next_run.task_id)!;
      for (const [n, finishMs] of [[2, base + 3_600_000], [3, base - 3_600_000]] as const) {
        store.upsert({
          ...row,
          taskId: `${job.job_id}~${n}`,
          status: "completed",
          enqueuedAt: new Date(Date.now() + n * 1000).toISOString(),
          deadline: new Date(base).toISOString(),
          completedAt: new Date(finishMs).toISOString(),
        });
      }
      store.updateJobIf({ ...store.getJob(job.job_id)!, lastTaskId: `${job.job_id}~2`, lastOutcome: "ok" }, store.getJob(job.job_id)!.revision);
    });
    const runs = (await api(`/api/jobs/${job.job_id}/history`)).body.runs as Array<{ task_id: string; late: boolean }>;
    expect(Object.fromEntries(runs.map((r) => [r.task_id, r.late]))).toEqual({ [`${job.job_id}~3`]: false, [`${job.job_id}~2`]: true, [`${job.job_id}~1`]: false });
    expect((await api(`/api/jobs/${job.job_id}`)).body.last_run).toMatchObject({ task_id: `${job.job_id}~2`, late: true });
  });

  it("a stale revision from a second writer gets the core's stale_revision refusal as 409", async () => {
    const job = await created();
    const first = await post(`/api/jobs/${job.job_id}/update`, { revision: job.revision, title: "First" });
    expect(first.status).toBe(200);
    const second = await post(`/api/jobs/${job.job_id}/update`, { revision: job.revision, title: "Second" });
    expect(second).toEqual({ status: 409, body: { error: `job changed meanwhile (revision ${first.body.revision}); reload it and try again`, code: "stale_revision" } });
    expect((await api(`/api/jobs/${job.job_id}`)).body.title).toBe("First");
  });

  it("a stale partial patch that no longer fits the job still gets 409 stale_revision, not a 400 rule", async () => {
    const job = await created(COMMAND_JOB);
    const switched = await post(`/api/jobs/${job.job_id}/update`, { revision: job.revision, runner: "prompt", prompt: "check mail", secrets: [] });
    expect(switched.status).toBe(200);
    const stale = await post(`/api/jobs/${job.job_id}/update`, { revision: job.revision, command: "echo y" });
    expect(stale).toEqual({ status: 409, body: { error: `job changed meanwhile (revision ${switched.body.revision}); reload it and try again`, code: "stale_revision" } });
  });
});

describe("job routes: scopes and body rules (KTD13)", () => {
  it("the page and a macos token create; an extension token or origin gets 403 on create, update, remove, preview and secrets", async () => {
    expect((await post("/api/jobs", PROMPT_JOB, { token: mac })).status).toBe(201);
    const job = await created();
    const update = { revision: job.revision, title: "x" };
    for (const call of [{ token: ext }, { token: ext, origin: EXT_ORIGIN }, { token: mac, origin: EXT_ORIGIN }]) {
      expect((await post("/api/jobs", PROMPT_JOB, call)).status).toBe(403);
      expect((await post(`/api/jobs/${job.job_id}/update`, update, call)).status).toBe(403);
      expect((await post(`/api/jobs/${job.job_id}/remove`, undefined, call)).status).toBe(403);
      expect((await post("/api/jobs/preview", { cadence: { kind: "daily" } }, call)).status).toBe(403);
      expect((await api("/api/jobs/secrets", call)).status).toBe(403);
    }
    expect((await post(`/api/jobs/${job.job_id}/pause`, undefined, { token: ext, origin: EXT_ORIGIN })).status).toBe(200);
    expect((await post(`/api/jobs/${job.job_id}/resume`, undefined, { token: ext })).status).toBe(200);
  });

  it("actions follow the caller: edit and remove are false for an extension token; a macos token matches the page", async () => {
    const job = await created();
    const page = (await api(`/api/jobs/${job.job_id}`)).body.actions;
    expect((await api(`/api/jobs/${job.job_id}`, { token: mac })).body.actions).toEqual(page);
    expect((await api(`/api/jobs/${job.job_id}`, { token: ext })).body.actions).toEqual({ ...page, edit: false, remove: false });
    expect((await api("/api/jobs", { token: ext, origin: EXT_ORIGIN })).body.jobs[0].actions).toMatchObject({ edit: false, remove: false, pause: true });
  });

  it("GET on an action is 405; /api//jobs routes like /api/jobs (and keeps the scope); text/plain is 415; an unknown key is 400; a body on an action is 400", async () => {
    const job = await created();
    expect((await api(`/api/jobs/${job.job_id}/pause`)).status).toBe(405);
    expect((await api("/api//jobs")).status).toBe(200);
    expect((await post("/api//jobs", PROMPT_JOB, { token: ext })).status).toBe(403);
    expect((await post("/api/jobs", PROMPT_JOB, { type: "text/plain" })).status).toBe(415);
    expect(await post("/api/jobs", { ...PROMPT_JOB, shell: true })).toEqual({ status: 400, body: { error: "unknown field shell" } });
    expect((await post(`/api/jobs/${job.job_id}/pause`, {})).status).toBe(400);
    expect((await post("/api/jobs", { ...PROMPT_JOB, runner: "command" })).body.error).toBe("command must be a non-empty string");
    expect((await post("/api/jobs", { ...PROMPT_JOB, cadence: { kind: "hourly" } })).status).toBe(400);
  });
});

describe("an extension token gets only the listed fields of a job or a task (#377)", () => {
  const SCOPED = { ...COMMAND_JOB, command: "fixture-cmd --flag=fixture-arg", prompt: "fixture-llm-step", cwd: "~/fixture-folder" };
  const HIDDEN = ["fixture-cmd", "fixture-arg", "fixture-llm-step", "fixture-folder", "fixture-output", "IMAP_PASSWORD"];
  const EXTENSIONS: Call[] = [{ token: "ext" }, { token: "ext", origin: EXT_ORIGIN }, { token: "mac", origin: EXT_ORIGIN }];
  const as = (call: Call): Call => ({ ...call, token: call.token === "ext" ? ext : mac });
  const holdsNone = (path: string, body: unknown) => {
    const text = JSON.stringify(body);
    for (const h of HIDDEN) expect(text, path).not.toContain(h);
  };
  const JOB_KEYS = [...EXTENSION_FIELDS.job, "next_run", "last_run"].sort();

  /** A failed and a completed run whose texts quote the command, its folder and output; the job paused by its failures. */
  function ranAndPaused(jobId: string): void {
    const store = new TaskStore({ dbPath: join(dir, "queue.db") });
    try {
      const at = (i: number) => new Date(Date.now() - 60_000 + i * 1000).toISOString();
      const run = (i: number, over: Record<string, unknown>) =>
        store.upsert({ taskId: `${jobId}~${i}`, enqueuedAt: at(i), completedAt: at(i), region: "FR", jobId, title: "Logs", ...over } as never);
      run(2, { status: "completed", result: { text: "fixture-output in ~/fixture-folder" } });
      run(3, { status: "failed", error: "fixture-cmd: ~/fixture-folder: no such file" });
      const job = store.getJob(jobId)!;
      store.updateJobIf({ ...job, status: "paused", pauseReason: "auto: fixture-cmd: ~/fixture-folder: no such file", consecutiveFailures: 3, lastTaskId: `${jobId}~3`, lastOutcome: "failed" }, job.revision);
    } finally {
      store.close();
    }
  }

  it("no job, run, task or summary route gives an extension a command, LLM step, folder, output, error line or secret name", async () => {
    freezeMidday();
    const id = (await created(SCOPED)).job_id as string;
    ranAndPaused(id);
    const reads = [
      "/api/jobs",
      "/api/jobs?states=1",
      `/api/jobs/${id}`,
      `/api/jobs/${id}?states=1`,
      `/api/jobs/${id}?kind=page&caller=macos&full=1&fields=command`,
      `/api/jobs/${id}/history`,
      "/api/summary?since=2000-01-01T00:00:00.000Z",
      "/api/tasks?states=1",
      "/api/tasks?status=failed&unread=1&states=1",
      `/api/tasks/${id}~1`,
      `/api/tasks/${id}~3`,
      `/api/tasks/${id}~3?states=1`,
    ];
    for (const call of EXTENSIONS) {
      for (const path of reads) {
        const res = await api(path, as(call));
        expect(res.status, path).toBe(200);
        holdsNone(path, res.body);
      }
      // A job write answers the same cut Job.
      for (const act of ["resume", "pause"]) {
        const res = await post(`/api/jobs/${id}/${act}`, undefined, as(call));
        expect(res.status, act).toBe(200);
        holdsNone(act, res.body);
      }
      ranAndPaused(id);
    }
    // The popup's fields stay: the kind, the paused-by-failures class, the failed row's cause as a fixed sentence.
    const listed = (await api("/api/jobs?states=1", { token: ext })).body;
    expect(Object.keys(listed)).toEqual(["jobs"]);
    expect(Object.keys(listed.jobs[0]).sort()).toEqual(JOB_KEYS);
    expect(listed.jobs[0]).toMatchObject({ runner: "command", status: "paused", pause_reason: "auto", consecutive_failures: 3, last_run: { task_id: `${id}~3`, outcome: "failed" } });
    const failed = (await api("/api/tasks?status=failed&unread=1&states=1", { token: ext })).body.tasks[0];
    expect(failed.failure_line).toBe("Open Tidegap to read the cause.");
    const runs = (await api(`/api/jobs/${id}/history`, { token: ext })).body.runs as Record<string, unknown>[];
    for (const r of runs) expect(Object.keys(r).sort()).toEqual([...EXTENSION_FIELDS.run].sort());
  });

  it("the change stream gives an extension only ids, the jobs flag and the theme while a command job runs, fails and pauses", async () => {
    for (const call of EXTENSIONS) {
      // A new job each time: a run that ends the same way again is no change.
      const id = (await created(SCOPED)).job_id as string;
      const headers: Record<string, string> = { authorization: `Bearer ${as(call).token}` };
      if (call.origin) headers.origin = call.origin;
      const res = await fetch(`${ui.url}api/events`, { headers });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (!buf.includes("event: hello")) buf += decoder.decode((await reader.read()).value);
      const store = new TaskStore({ dbPath: join(dir, "queue.db") });
      try {
        store.upsert({ taskId: `${id}~1`, enqueuedAt: new Date().toISOString(), status: "running", region: "FR", jobId: id, title: "Logs" } as never);
      } finally {
        store.close();
      }
      ranAndPaused(id);
      // Bounded by the stream's own reads: the poll (50 ms) reports the failed run and the paused job.
      const until = Date.now() + 2_000;
      while (!(buf.includes(`${id}~3`) && buf.includes('"jobs":true')) && Date.now() < until) {
        const next = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), Math.max(1, until - Date.now())))]);
        if (!next || next.done) break;
        buf += decoder.decode(next.value);
      }
      await reader.cancel();
      holdsNone("events", buf);
      const frames = [...buf.matchAll(/^event: (\w+)\ndata: (.*)$/gm)].map((m) => [m[1], JSON.parse(m[2]!)] as const);
      expect(frames.some(([e, d]) => e === "tasks" && d.ids.includes(`${id}~3`))).toBe(true);
      expect(frames.some(([, d]) => d.jobs === true)).toBe(true);
      for (const [event, data] of frames) {
        expect(["hello", "tasks", "appearance"]).toContain(event);
        for (const key of Object.keys(data)) expect(["ids", "jobs", "theme"]).toContain(key);
        for (const taskId of data.ids ?? []) expect(taskId).toMatch(new RegExp(`^${id}~\\d+$`));
      }
    }
  }, 15_000);

  it("a prompt job's prompt and folder stay with the page and the Mac app too", async () => {
    const job = await created({ ...PROMPT_JOB, cwd: "~/fixture-folder" });
    const body = (await api(`/api/jobs/${job.job_id}?states=1`, { token: ext })).body;
    expect(Object.keys(body).sort()).toEqual(JOB_KEYS);
    expect(body).toMatchObject({ runner: "prompt", title: "Mail triage" });
    holdsNone("prompt job", body);
    expect((await api(`/api/jobs/${job.job_id}`, { token: mac })).body).toMatchObject({ prompt: "check mail", cwd: "~/fixture-folder" });
  });

  it("the page and a macos token get the same job, run and task as before; the extension's job is the listed part of it", async () => {
    freezeMidday();
    const id = (await created(SCOPED)).job_id as string;
    ranAndPaused(id);
    for (const path of ["/api/jobs", `/api/jobs/${id}`, `/api/jobs/${id}?states=1`, `/api/jobs/${id}/history`, `/api/tasks/${id}~3`, "/api/summary?since=2000-01-01T00:00:00.000Z"]) {
      const page = await api(path);
      expect((await api(path, { token: mac })).body, path).toEqual(page.body);
    }
    const page = (await api(`/api/jobs/${id}`)).body;
    expect(page).toMatchObject({ command: "fixture-cmd --flag=fixture-arg", prompt: "fixture-llm-step", cwd: "~/fixture-folder", secrets: ["IMAP_PASSWORD"] });
    expect(page.pause_reason).toContain("fixture-cmd");
    const pick = (from: Record<string, any>, keys: readonly string[]) => Object.fromEntries(keys.map((k) => [k, from[k]]));
    const extension = (await api(`/api/jobs/${id}`, { token: ext })).body;
    expect(extension).toEqual({
      ...pick(page, EXTENSION_FIELDS.job),
      next_run: page.next_run && pick(page.next_run, EXTENSION_FIELDS.next_run),
      last_run: pick(page.last_run, EXTENSION_FIELDS.last_run),
      pause_reason: "auto",
      actions: { ...page.actions, edit: false, remove: false },
    });
    const pageRun = (await api(`/api/tasks/${id}~3`)).body;
    expect(pageRun).toMatchObject({ error: "fixture-cmd: ~/fixture-folder: no such file" });
  });
});

describe("job rate limits", () => {
  it("the limits keep their numbers: 60 job writes and 20 previews per minute", () => {
    expect(JOB_WRITES_PER_MINUTE).toBe(60);
    expect(JOB_PREVIEWS_PER_MINUTE).toBe(20);
    expect(JOB_FORM_CHECKS_PER_MINUTE).toBe(120);
  });

  it("over 60 job writes a minute from one token gets 429 with retry_after_s; another token is not limited", async () => {
    let last = 0;
    for (let i = 0; i < 61; i++) last = (await post("/api/jobs/nope/remove")).status;
    expect(last).toBe(429);
    const limited = await post("/api/jobs", PROMPT_JOB);
    expect(limited.status).toBe(429);
    expect(limited.body.retry_after_s).toBeGreaterThan(0);
    expect((await post("/api/jobs", PROMPT_JOB, { token: mac })).status).toBe(201);
    expect((await api("/api/jobs")).status).toBe(200);
  });

  it("pause, resume and run now count in the 60 job writes; a preview and another token are not limited by them", async () => {
    freezeMidday();
    const job = await created();
    const actions = ["pause", "resume", "run-now"];
    for (let i = 1; i < JOB_WRITES_PER_MINUTE; i++) {
      expect((await post(`/api/jobs/${job.job_id}/${actions[i % actions.length]}`)).status).not.toBe(429);
    }
    const limited = await post(`/api/jobs/${job.job_id}/pause`);
    expect(limited.status).toBe(429);
    expect(limited.body.retry_after_s).toBeGreaterThan(0);
    expect((await post("/api/jobs/preview", { cadence: { kind: "daily" } })).status).toBe(200);
    expect((await post(`/api/jobs/${job.job_id}/pause`, undefined, { token: mac })).status).not.toBe(429);
  });

  it("an extension token may pause and resume (no 403), within the same limit", async () => {
    const job = await created();
    const call = { token: ext, origin: EXT_ORIGIN };
    for (let i = 0; i < JOB_WRITES_PER_MINUTE; i++) {
      expect((await post(`/api/jobs/${job.job_id}/${i % 2 ? "resume" : "pause"}`, undefined, call)).status).toBe(200);
    }
    expect((await post(`/api/jobs/${job.job_id}/pause`, undefined, call)).status).toBe(429);
  });

  it("isJobWriteRoute: create and the five job actions, never a read, a preview or the secrets list", () => {
    expect(isJobWriteRoute("POST", ["jobs"])).toBe(true);
    for (const action of ["update", "remove", "pause", "resume", "run-now"]) expect(isJobWriteRoute("POST", ["jobs", "job-1", action])).toBe(true);
    expect(isJobWriteRoute("GET", ["jobs"])).toBe(false);
    expect(isJobWriteRoute("POST", ["jobs", "preview"])).toBe(false);
    expect(isJobWriteRoute("GET", ["jobs", "secrets"])).toBe(false);
    expect(isJobWriteRoute("POST", ["jobs", "secrets"])).toBe(false);
    expect(isJobWriteRoute("POST", ["jobs", "job-1", "history"])).toBe(false);
    expect(isJobWriteRoute("POST", ["tasks", "t", "pause"])).toBe(false);
  });

  it(`previews have their own limit of ${JOB_PREVIEWS_PER_MINUTE} a minute and do not spend the write budget`, async () => {
    let last = 0;
    for (let i = 0; i <= JOB_PREVIEWS_PER_MINUTE; i++) last = (await post("/api/jobs/preview", { cadence: { kind: "daily" } })).status;
    expect(last).toBe(429);
    expect((await post("/api/jobs", PROMPT_JOB)).status).toBe(201);
    expect((await post("/api/jobs/preview", { cadence: { kind: "daily" } }, { token: mac })).status).toBe(200);
  });

  it(`the job form's check: page and Mac only, its own limit of ${JOB_FORM_CHECKS_PER_MINUTE} a minute, no preview budget spent`, async () => {
    const form = { fields: { title: "T", runner: "prompt", prompt: "p", cadence: { kind: "daily" } }, touched: ["*"] };
    // An extension token is refused, as on every job author route.
    expect((await post("/api/view/job-form/check", form, { token: ext })).status).toBe(403);
    expect((await post("/api/view/job-form/check", form, { token: mac })).status).toBe(200);
    let last = 0;
    for (let i = 0; i < JOB_FORM_CHECKS_PER_MINUTE; i++) last = (await post("/api/view/job-form/check", form)).status;
    expect(last).toBe(200);
    expect((await post("/api/view/job-form/check", form)).status).toBe(429);
    // The previews and the Mac app's own checks keep their budgets.
    expect((await post("/api/jobs/preview", { cadence: { kind: "daily" } })).status).toBe(200);
    expect((await post("/api/view/job-form/check", form, { token: mac })).status).toBe(200);
  });

  it("/api//jobs/preview and /api/jobs//preview keep the preview scope and spend the preview limit", async () => {
    const body = { cadence: { kind: "daily" } };
    for (const path of ["/api//jobs/preview", "/api/jobs//preview"]) {
      expect((await post(path, body, { token: ext })).status).toBe(403);
      expect((await post(path, body)).status).toBe(200);
    }
    let last = 0;
    for (let i = 0; i < JOB_PREVIEWS_PER_MINUTE - 2; i++) last = (await post("/api/jobs/preview", body)).status;
    expect(last).toBe(200);
    expect((await post("/api/jobs//preview", body)).status).toBe(429);
    expect((await post("/api/jobs", PROMPT_JOB)).status).toBe(201);
  });
});

describe("job changes on the stream", () => {
  it("a pause from another store reaches subscribers with jobs: true within one poll", async () => {
    const job = await created();
    const seen: Array<{ ids: string[]; jobs?: boolean }> = [];
    ui.events.subscribe((ids, jobs) => seen.push({ ids, jobs }));
    const other = new Scheduler({ dbPath: join(dir, "queue.db"), feed: mockGridFeed(), eager: false, signing: false });
    await pauseJob(other, job.job_id);
    other.shutdown();
    ui.events.poll();
    expect(seen.some((e) => e.jobs === true && e.ids.includes(`${job.job_id}~1`))).toBe(true);
  });

  it("the server's own job write sends jobs: true", async () => {
    const seen: Array<boolean | undefined> = [];
    ui.events.subscribe((_ids, jobs) => seen.push(jobs));
    await created();
    expect(seen).toContain(true);
  });
});

describe("POST /api/update: the page and the Mac app only", () => {
  const CONFIRM = { "x-tidegap-confirm": "update" };
  it("an extension token, an extension origin or a macos token from an extension origin gets 403; the page token from an extension origin gets 403", async () => {
    for (const call of [{ token: ext }, { token: ext, origin: EXT_ORIGIN }, { token: mac, origin: EXT_ORIGIN }]) {
      expect(await post("/api/update", { target: "cli" }, call)).toEqual({ status: 403, body: { error: "forbidden" } });
    }
    expect((await post("/api/update", { target: "cli" }, { origin: EXT_ORIGIN })).status).toBe(403);
  });

  it("the app and extension targets keep the CLI's gates: an extension token 403, no confirm header 403; nothing on disk changes", async () => {
    // The client-token use record is written by every client request; the route itself writes nothing.
    const files = () => readdirSync(dir, { recursive: true }).filter((f) => !String(f).startsWith("ui-clients")).sort();
    const before = files();
    for (const target of ["app", "extension"]) {
      expect(await post("/api/update", { target }, { token: ext, headers: CONFIRM })).toEqual({ status: 403, body: { error: "forbidden" } });
      for (const call of [{}, { token: mac }]) {
        expect(await post("/api/update", { target }, call)).toEqual({ status: 403, body: { error: "missing confirm header", code: "confirm_header" } });
      }
    }
    expect(files()).toEqual(before);
  });

  it("a foreign origin or no Authorization header gets the refusal every route gets", async () => {
    expect(await post("/api/update", { target: "cli" }, { origin: "https://evil.example", headers: CONFIRM })).toEqual({ status: 403, body: { error: "forbidden origin" } });
    expect(await post("/api/update", { target: "cli" }, { token: mac, origin: "https://evil.example", headers: CONFIRM })).toEqual({ status: 403, body: { error: "forbidden origin" } });
    const res = await fetch(`${ui.url}api/update`, { method: "POST", headers: { "content-type": "application/json", ...CONFIRM }, body: JSON.stringify({ target: "cli" }) });
    expect([res.status, await res.json()]).toEqual([401, { error: "unauthorized" }]);
  });

  it("the body rules of every write route: no token 401, no confirm header 403, text/plain 415, an unknown key or target 400, GET 405", async () => {
    expect((await post("/api/update", { target: "cli" }, { token: "no-such-token", headers: CONFIRM })).status).toBe(401);
    expect(await post("/api/update", { target: "cli" })).toEqual({ status: 403, body: { error: "missing confirm header", code: "confirm_header" } });
    expect((await post("/api/update", { target: "cli" }, { type: "text/plain", headers: CONFIRM })).status).toBe(415);
    expect(await post("/api/update", { target: "cli", version: "9.9.9" }, { headers: CONFIRM })).toEqual({ status: 400, body: { error: "unknown field version" } });
    expect((await post("/api/update", { target: "daemon" }, { headers: CONFIRM })).status).toBe(400);
    expect((await api("/api/update")).status).toBe(405);
  });

  it("the extension's summary holds exactly its listed fields, update among them", async () => {
    expect(EXTENSION_FIELDS.summary).toContain("update");
    const body = (await api("/api/summary", { token: ext, origin: EXT_ORIGIN })).body;
    expect(Object.keys(body)).toEqual(EXTENSION_FIELDS.summary.filter((k) => k in body));
    // A null key is left out of the answer.
    expect(body.update).toEqual({ state: "unknown", running: "1.0.0", installed: "1.0.0", restart_needed: false, command: "tidegap update" });
  });
});
