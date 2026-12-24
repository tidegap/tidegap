/**
 * The extension's popup and options read their words from the server (PR11
 * fix unit): the summary's named lines, a row's short time, its one reason
 * line and its failure line, the questions it asks before each act, and the
 * refusal of a Cancel that came after the question. The page's answers stay
 * as they were. Time is injected; nothing reads the wall clock.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { assessReadiness, DEFAULT_JOB_CAPS, mockGridFeed, Scheduler, TaskStore, type JobRecord, type Readiness, type ReadinessFacts, type TaskRecord } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CANCEL_STARTED, handleApi, type ApiContext } from "../src/ui/api.js";
import { ASKED, askedJobStates, askedTaskStates, NOTES, popupActionLine, REASONS, taskActionStates } from "../src/ui/views/actions.js";
import { queueLine, summaryLines } from "../src/ui/views/needs-you.js";
import { clipWords } from "../src/ui/views/rows.js";
import { Formatter, WORDS } from "../src/ui/views/words.js";

const MIN = 60_000;
/** Sat 5 Dec 2026, 14:08 in Paris. */
const T0 = Date.parse("2026-12-05T13:08:00.000Z");
const NOW = new Date(T0);
const iso = (ms: number) => new Date(ms).toISOString();
const fmt = new Formatter("Europe/Paris", NOW);

function assess(facts: Partial<ReadinessFacts> = {}): Readiness {
  return assessReadiness({ daemon: "loaded", lastTickAt: iso(T0 - 2 * MIN), runners: null, pendingByProvider: {}, now: NOW, ...facts });
}

function row(id: string, extra: Partial<TaskRecord<unknown>> = {}): TaskRecord<unknown> {
  return {
    taskId: id,
    status: "scheduled",
    enqueuedAt: iso(T0 - 600 * MIN),
    scheduledFor: iso(T0 + 112 * MIN),
    region: "FR",
    title: `title ${id}`,
    titleSource: "typed",
    bodyJson: JSON.stringify({ type: "provider_call", provider: "openai", model: "m", prompt: `p ${id}` }),
    ...extra,
  };
}

function job(jobId: string, title: string): JobRecord {
  return {
    jobId,
    title,
    titleSource: "typed",
    status: "active",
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
  };
}

describe("the extension's own tests", () => {
  it("quote the server's current notes: a note fixture is a note the server still sends", () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), "../../../apps/extension/test");
    const quoted = readdirSync(dir)
      .filter((f) => f.endsWith(".js"))
      .flatMap((f) => [...readFileSync(join(dir, f), "utf8").matchAll(/(?:action_note:|_NOTE =) "((?:[^"\\]|\\.)*)"/g)].map((m): [string, string] => [f, m[1]!]));
    expect(quoted.length).toBeGreaterThan(0);
    const notes: string[] = Object.values(NOTES);
    for (const [f, text] of quoted) expect([f, text, notes.includes(text)]).toEqual([f, text, true]);
  });
});

describe("the popup's reason line names each act as its button does", () => {
  const states = (r: TaskRecord<unknown>, serviceOff = false) => taskActionStates(r, { canReply: false, serviceOff, fmt }).states;

  it("running and in a batch: one sentence with Later, never Move", () => {
    expect(popupActionLine(states(row("r", { status: "running" })))).toBe("Later and Run now are off while a task runs.");
    expect(popupActionLine(states(row("s", { status: "submitted" })))).toBe("Later and Run now are off: already sent to the provider.");
    for (const r of [row("r", { status: "running" }), row("s", { status: "submitted" })]) expect(popupActionLine(states(r))).not.toMatch(/Move/);
  });

  it("only Run now off: its own reason; every act allowed: no line", () => {
    expect(popupActionLine(states(row("w"), true))).toBe(REASONS.cannotRun);
    expect(popupActionLine(states(row("w")))).toBeNull();
    expect(popupActionLine({ runNow: { allowed: false, reason: REASONS.whileRunning } })).toBe("Run now is off while a task runs.");
  });
});

describe("the questions of a caller that asks first", () => {
  it("Cancel of a waiting task asks and sends waiting: true; Run now asks; nothing offers Undo", () => {
    const r = row("w");
    const asked = askedTaskStates(r, taskActionStates(r, { canReply: false, serviceOff: false, fmt }).states);
    expect(asked.cancel).toEqual({
      allowed: true,
      confirm: { title: "Cancel this task?", body: "“title w” does not run.", keep: "Keep", go: "Yes, cancel" },
      send: { method: "POST", path: "/api/tasks/w/cancel", body: { waiting: true } },
    });
    expect(asked.runNow).toEqual({ allowed: true, confirm: { title: "Run this task within 5 minutes?", body: "", keep: "Not now", go: "Yes, run now" } });
    expect(JSON.stringify(asked)).not.toMatch(/undo/i);
  });

  it("a started task keeps its own question; a refused act stays refused", () => {
    const r = row("r", { status: "running" });
    const plain = taskActionStates(r, { canReply: false, serviceOff: false, fmt }).states;
    expect(askedTaskStates(r, plain)).toEqual(plain);
  });

  it("a job's Run now asks with its title as text", () => {
    expect(askedJobStates(job("j", "Nightly‮report"), { run_now: { allowed: true }, pause: { allowed: true } })).toEqual({
      run_now: { allowed: true, confirm: { title: "Run “Nightlyreport” once more now?", body: "", keep: "Not now", go: "Yes, run now" } },
      pause: { allowed: true },
    });
    expect(askedJobStates(job("j", "x"), { run_now: { allowed: false, reason: REASONS.runRunning } })).toEqual({ run_now: { allowed: false, reason: REASONS.runRunning } });
  });
});

describe("the summary's named lines", () => {
  const base = { needs: { count: 2, failed: 1, late: 1, new_results: 0 }, readinessLine: null, window: null, forecastOk: false, region: "FR", running: 1, waiting: 23, fmt };

  it("the limit line ends with tasks run when nothing stops them, and not when the readiness sentence says why", () => {
    const limits = { window: "five_hour", pct: 72.4, resets_at: "2026-12-05T15:30:00.000Z" };
    expect(summaryLines({ ...base, limits }).limits).toBe("Claude 5h 72% · resets 16:30 · tasks run");
    expect(summaryLines({ ...base, readinessLine: "Tasks will not run: the background service is off.", limits }).limits).toBe("Claude 5h 72% · resets 16:30");
    expect(summaryLines({ ...base, limits: null }).limits).toBeNull();
  });

  it("while the background service's line waits for a check, the limit line says neither tasks run nor why not", () => {
    const limits = { window: "five_hour", pct: 72.4, resets_at: "2026-12-05T15:30:00.000Z" };
    const lines = summaryLines({ ...base, checking: true, limits });
    expect(lines.limits).toBe("Claude 5h 72% · resets 16:30");
    expect(lines.readiness).toBeNull();
  });

  it("the options' line in the mockup's words", () => {
    expect(summaryLines({ ...base, limits: null }).queue).toBe("23 waiting tasks, 2 need you.");
    expect(queueLine({ count: 1, failed: 1, late: 0, new_results: 0 }, 1)).toBe("1 waiting task, 1 needs you.");
    expect(queueLine({ count: 0, failed: 0, late: 0, new_results: 0 }, 0)).toBe("No waiting tasks.");
  });
});

describe("the routes, for an extension caller and for the page", () => {
  let dir: string;
  let store: TaskStore;
  let readiness: Readiness;
  let ctx: ApiContext;
  let ext: ApiContext;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-extension-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    readiness = assess();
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
    ext = { ...ctx, canReply: false, canAuthorJobs: false, caller: "extension" };
    store.upsert(row("wait"));
    store.upsert(row("run", { status: "running", scheduledFor: iso(T0 - 5 * MIN) }));
    store.upsert(row("batch", { status: "submitted", scheduledFor: iso(T0 - 50 * MIN) }));
    store.upsert(row("fail", { status: "failed", error: "429 Too Many Requests", completedAt: iso(T0 - 32 * MIN), scheduledFor: undefined }));
    store.insertJob(job("job-1", "Nightly report"));
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const get = async (c: ApiContext, path: string, query: string) => (await handleApi(c, "GET", path, new URLSearchParams(query))).body as Record<string, any>;
  const byId = (body: Record<string, any>) => new Map<string, Record<string, any>>(body.tasks.map((t: Record<string, any>) => [t.task_id, t]));

  it("a task row: its short time or state word, one reason line, the failure line, questions instead of undo", async () => {
    const rows = byId(await get(ext, "/api/tasks", "status=queued,scheduled,running,submitted,failed&states=1&tz=Europe/Paris"));
    expect(["wait", "run", "batch", "fail"].map((id) => rows.get(id)!.when_short)).toEqual(["16:00", WORDS.extension.running, "in a batch", "13:36"]);
    expect(rows.get("batch")!.action_line).toBe("Later and Run now are off: already sent to the provider.");
    expect(rows.get("run")!.action_line).toBe("Later and Run now are off while a task runs.");
    expect(rows.get("wait")!.action_line).toBeNull();
    expect(rows.get("fail")!.failure_line).toBe("OpenAI refused the request: too many requests this minute.");
    expect("failure_line" in rows.get("wait")!).toBe(false);
    expect(rows.get("wait")!.action_states.cancel.confirm.title).toBe("Cancel this task?");
    expect(rows.get("wait")!.action_states.cancel.send.body).toEqual({ waiting: true });
    expect(JSON.stringify([...rows.values()].map((t) => t.action_states))).not.toMatch(/undo/i);
  });

  it("a command task: Later and Run now as any task has them (asked first), never Reply", async () => {
    const command = JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "", command: { run: "true", cwd: "/w" } });
    store.upsert(row("cmd-wait", { bodyJson: command }));
    store.upsert(row("cmd-run", { bodyJson: command, status: "running", scheduledFor: iso(T0 - 5 * MIN) }));
    store.upsert(row("cmd-done", { bodyJson: command, status: "completed", completedAt: iso(T0 - 5 * MIN), scheduledFor: undefined }));
    const rows = byId(await get(ext, "/api/tasks", "status=scheduled,running,completed&states=1&tz=Europe/Paris"));
    const wait = rows.get("cmd-wait")!;
    expect(wait.action_states.later).toEqual({ allowed: true });
    expect(wait.action_states.runNow).toEqual({ allowed: true, confirm: { ...ASKED.runNow } });
    expect(wait.action_line).toBeNull();
    expect(wait.action_note).toBeNull();
    expect(rows.get("cmd-run")!.action_line).toBe("Later and Run now are off while a task runs.");
    // Only the popup's buttons: Mark read is the page's.
    expect(rows.get("cmd-done")!.action_states).toEqual({});
  });

  it("a failed command task's Retry question, with its command and folder, stays with the page and the Mac app", async () => {
    const command = JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "", command: { run: "fixture-cmd --x", cwd: "~/fixture-folder" } });
    store.upsert(row("cmd-fail", { bodyJson: command, status: "failed", error: "exit 1", completedAt: iso(T0 - 5 * MIN), scheduledFor: undefined }));
    for (const path of ["/api/tasks", "/api/tasks/cmd-fail"]) {
      const extBody = await get(ext, path, "status=failed&unread=1&states=1&tz=Europe/Paris");
      expect(JSON.stringify(extBody), path).not.toMatch(/fixture-cmd|fixture-folder/);
      const t = path === "/api/tasks" ? byId(extBody).get("cmd-fail")! : extBody;
      expect(Object.keys(t.action_states)).toEqual([]);
      const page = await get(ctx, path, "status=failed&states=1&tz=Europe/Paris");
      const p = path === "/api/tasks" ? byId(page).get("cmd-fail")! : page;
      expect(p.action_states.retry.confirm).toMatchObject({ command: "fixture-cmd --x", folder: "~/fixture-folder" });
    }
  });

  it("a waiting task's extension states are Later, Cancel and Run now only", async () => {
    store.upsert(row("series", { seriesId: "s-1", repeat: "daily" }));
    const rows = byId(await get(ext, "/api/tasks", "status=scheduled&states=1&tz=Europe/Paris"));
    for (const t of rows.values()) for (const key of Object.keys(t.action_states)) expect(["later", "cancel", "runNow"]).toContain(key);
    expect(Object.keys(rows.get("wait")!.action_states).sort()).toEqual(["cancel", "later", "runNow"]);
  });

  it("/api/status is the page's and the Mac app's: 403 for the extension, which reads readiness from the summary", async () => {
    const res = await handleApi(ext, "GET", "/api/status", new URLSearchParams());
    expect(res).toEqual({ status: 403, body: { error: "forbidden" } });
    const page = await handleApi(ctx, "GET", "/api/status", new URLSearchParams());
    expect(page.status).toBe(200);
    expect((page.body as Record<string, unknown>).db_path).toBe(":memory:");
  });

  it("the extension may not start the dispatcher, whose answer names its pid and log", async () => {
    expect(await handleApi(ext, "POST", "/api/dispatcher/start", new URLSearchParams())).toEqual({ status: 403, body: { error: "forbidden" } });
  });

  it("the extension's summary is built from the fields it reads; the page's keeps every field", async () => {
    const since = "since=2000-01-01T00:00:00.000Z&tz=Europe/Paris";
    const extBody = await get(ext, "/api/summary", since);
    expect(Object.keys(extBody).sort()).toEqual(["active", "badge", "clean_window", "cursor", "finished", "forecast_ok", "jobs", "lines", "needs_you", "readiness", "region", "tooltip"]);
    expect(extBody.finished).toEqual([{ task_id: "fail", title: "title fail", status: "failed", completed_at: iso(T0 - 32 * MIN) }]);
    const page = await get(ctx, "/api/summary", since);
    for (const key of ["counts", "unread", "next_run", "next_job_run", "region_source", "menu_bar", "notices", "generated_at"]) expect(Object.hasOwn(page, key), key).toBe(true);
    expect(page.finished[0].error).toBe("429 Too Many Requests");
    for (const key of Object.keys(extBody)) if (key !== "finished") expect(extBody[key], key).toEqual(page[key]);
  });

  it("a job whose secret is not set: the extension's line names no secret; the page's names it", async () => {
    store.insertJob({ ...job("job-2", "Mail"), template: { runner: "command", command: "true", secrets: ["FIXTURE_SECRET"] } } as JobRecord);
    const line = async (c: ApiContext) => ((await get(c, "/api/jobs", "states=1&tz=Europe/Paris")).jobs as Record<string, any>[]).find((j) => j.job_id === "job-2")!.status_line;
    expect(await line(ext)).toBe("a secret is not set");
    expect(await line(ctx)).toBe("FIXTURE_SECRET is not set");
  });

  it("the extension's list comes soonest start first, no start last; the page's list keeps the store's order", async () => {
    store.upsert(row("later", { scheduledFor: iso(T0 + 300 * MIN) }));
    store.upsert(row("soon", { scheduledFor: iso(T0 + MIN) }));
    const query = "status=queued,scheduled,running,submitted,failed&states=1&tz=Europe/Paris";
    const ids = (body: Record<string, any>) => body.tasks.map((t: Record<string, any>) => t.task_id);
    const at = (body: Record<string, any>) => body.tasks.map((t: Record<string, any>) => (t.scheduled_for ? Date.parse(t.scheduled_for) : Infinity));
    const extOrder = at(await get(ext, "/api/tasks", query));
    expect(extOrder).toEqual([...extOrder].sort((a: number, b: number) => a - b));
    expect(ids(await get(ext, "/api/tasks", query)).at(-1)).toBe("fail");
    expect(ids(await get(ctx, "/api/tasks", query))).toEqual(ids(await get(ctx, "/api/tasks", query.replace("&states=1", ""))));
    expect(ids(await get({ ...ext, caller: "page" }, "/api/tasks", query))).toEqual(ids(await get(ctx, "/api/tasks", query)));
  });

  it("an error of no known kind reaches the extension as a fixed sentence, never its text; the page's row has no failure_line", async () => {
    const error = `fixture-cmd ~/fixture-folder: ${Array.from({ length: 30 }, (_, i) => `retry ${1000 + i}`).join(" ")}`;
    store.upsert(row("long", { status: "failed", error, completedAt: iso(T0 - MIN), scheduledFor: undefined }));
    const query = "status=failed&states=1&tz=Europe/Paris";
    expect(byId(await get(ext, "/api/tasks", query)).get("long")!.failure_line).toBe("Open Tidegap to read the cause.");
    expect(byId(await get(ctx, "/api/tasks", query)).get("long")!.failure_line).toBeUndefined();
    expect(clipWords("a 123456", 6)).toBe("a…");
    expect(clipWords("short", 200)).toBe("short");
    expect(clipWords("abcdefghij", 5)).toBe("abcd…");
    expect(clipWords("retry 1000 retr…", 200)).toBe("retry 1000…");
  });

  it("the page's rows stay as before: undo, no popup words", async () => {
    const rows = byId(await get(ctx, "/api/tasks", "status=queued,scheduled,running,submitted,failed&states=1&tz=Europe/Paris"));
    for (const t of rows.values()) expect(Object.keys(t).slice(-2)).toEqual(["action_states", "action_note"]);
    expect(rows.get("wait")!.action_states.cancel.undo).toBeDefined();
  });

  it("a Cancel that came after the question, when the task started meanwhile: the asking words for the extension, the undo words for the page", async () => {
    const scheduler = new Scheduler({ dbPath: join(dir, "queue.db"), feed: mockGridFeed(() => NOW), eager: false, signing: false });
    try {
      const post = (c: ApiContext) => handleApi({ ...c, scheduler }, "POST", "/api/tasks/run/cancel", new URLSearchParams(), { waiting: true });
      expect(await post(ext)).toMatchObject({ status: 409, body: { error: ASKED.cancelStarted } });
      expect(ASKED.cancelStarted).not.toMatch(/undo/i);
      expect(await post(ctx)).toMatchObject({ status: 409, body: { error: CANCEL_STARTED } });
    } finally {
      scheduler.shutdown();
    }
  });

  it("a job's Run now asks the extension, not the page", async () => {
    const extJob = (await get(ext, "/api/jobs", "states=1&tz=Europe/Paris")).jobs[0];
    expect(extJob.action_states.run_now.confirm.title).toBe("Run “Nightly report” once more now?");
    const pageJob = (await get(ctx, "/api/jobs", "states=1&tz=Europe/Paris")).jobs[0];
    expect(pageJob.action_states.run_now.confirm).toBeUndefined();
  });

  it("the summary's lines: the page banner's sentence, no path; the counts of the tooltip by name", async () => {
    for (let i = 0; i < 3; i++) store.upsert(row(`g${i}`, { bodyJson: JSON.stringify({ type: "provider_call", provider: "gemini", model: "m", prompt: "p" }) }));
    readiness = assess({ runners: { providers: ["openai"], unknown: [], source: "snapshot" }, pendingByProvider: { gemini: 3 } });
    const body = await get(ext, "/api/summary", "tz=Europe/Paris");
    expect(body.lines.readiness).toBe("3 Gemini tasks cannot start: there is no Gemini key.");
    expect(body.lines.readiness).not.toMatch(/\//);
    expect(body.tooltip).toEqual(["Tidegap", body.lines.readiness, body.lines.window, body.lines.counts]);
    expect(body.lines.limits).toBeNull();
    expect(body.lines.queue).toBe(`5 waiting tasks, ${body.needs_you.count} ${body.needs_you.count === 1 ? "needs" : "need"} you.`);
  });
});
