/**
 * The browser extension gets no title Tidegap cut from a prompt or a command
 * (title-source U4). For an extension caller every task or job title whose
 * stored source is not exactly `typed` is the server's words (`Claude Code
 * task`, `Claude Code job`, `Task`); a typed title is as before. The page,
 * the Mac app and a direct call with no scope (CLI, MCP) get today's values.
 * The mark is per request: two requests in flight each get their own answer.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assessReadiness,
  BATCH_SUBMIT_INTERRUPTED_ERROR,
  DEFAULT_JOB_CAPS,
  type GridFeed,
  InvalidDeadlineError,
  mockGridFeed,
  resolvePostpone,
  Scheduler,
  TaskActionError,
  TaskStore,
  type JobRecord,
  type ProviderAdapter,
  type Readiness,
  type TaskRecord,
} from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runQueueList, runQueueShow, taskSummary } from "../src/commands/queue.js";
import { gatherReadiness } from "../src/readiness.js";
import { handleApi, postBodyKind, type ApiContext } from "../src/ui/api.js";
import { ClientRegistry } from "../src/ui/clients.js";
import { startUiServer, type UiServer } from "../src/ui/server.js";
import { ASKED } from "../src/ui/views/actions.js";
import { asExtension, REFUSED, shownJobRefusal, shownJobTitle, shownReadiness, shownTaskRefusal, shownTaskTitle } from "../src/ui/titles.js";

const MIN = 60_000;
const T0 = Date.parse("2026-12-05T13:08:00.000Z");
const NOW = new Date(T0);
const iso = (ms: number) => new Date(ms).toISOString();
/** Every prompt and command here carries it; no extension body may. */
const CANARY = "canary-7f3a";

const body = (provider: string, prompt = `${CANARY} summarise the inbox\nsecond line`) => JSON.stringify({ type: "provider_call", provider, model: "m", prompt });
const commandBody = JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "", command: { run: `echo ${CANARY}`, cwd: "/w" } });

function row(id: string, extra: Partial<TaskRecord<unknown>> = {}): TaskRecord<unknown> {
  return {
    taskId: id,
    status: "scheduled",
    enqueuedAt: iso(T0 - 600 * MIN),
    scheduledFor: iso(T0 + 112 * MIN),
    region: "FR",
    title: `${CANARY} summarise the inbox`,
    titleSource: "derived",
    bodyJson: body("claude-code"),
    ...extra,
  };
}

function job(jobId: string, extra: Partial<JobRecord> = {}): JobRecord {
  return {
    jobId,
    title: `${CANARY} nightly digest`,
    titleSource: "derived",
    status: "active",
    cadence: { kind: "daily" },
    timeZone: "Europe/Paris",
    template: { runner: "prompt", prompt: `${CANARY} nightly digest`, provider: "claude-code", tools: "files" },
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

/**
 * The seed U5 builds on: a derived, a typed, a NULL, an `other`, a command,
 * an unknown-runner and a titleless closure row; a derived and a typed job
 * with one run each. `title_source` NULL and `other` are written by SQL.
 */
function seed(store: TaskStore): void {
  store.upsert(row("derived"));
  store.upsert(row("typed", { title: "Mail triage", titleSource: "typed" }));
  store.upsert(row("null-src", { titleSource: undefined }));
  store.upsert(row("other-src"));
  store.upsert(row("cmd", { title: `echo ${CANARY}`, bodyJson: commandBody }));
  store.upsert(row("odd-runner", { bodyJson: body("mystery") }));
  store.upsert(row("no-title", { title: undefined, titleSource: undefined }));
  store.upsert(row("closure", { title: undefined, titleSource: undefined, bodyJson: undefined }));
  store.upsert(row("done", { status: "completed", completedAt: iso(T0 - 5 * MIN), scheduledFor: undefined }));
  store.upsert(row("run", { status: "running", scheduledFor: iso(T0 - 100 * MIN) }));
  const raw = TaskStore.handleOf(store);
  raw.prepare(`UPDATE tasks SET title_source = NULL WHERE task_id = 'null-src'`).run();
  raw.prepare(`UPDATE tasks SET title_source = 'other' WHERE task_id = 'other-src'`).run();
  store.insertJob(job("job-d"));
  store.insertJob(job("job-t", { title: "Nightly report", titleSource: "typed" }));
  store.upsert(row("run-d", { jobId: "job-d", title: `${CANARY} nightly digest` }));
  store.upsert(row("run-t", { jobId: "job-t", title: "Nightly report", titleSource: "typed" }));
}

describe("an extension caller gets the server's words for every title that is not typed", () => {
  let dir: string;
  let store: TaskStore;
  let readiness: Readiness;
  let page: ApiContext;
  let ext: ApiContext;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-ext-titles-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    readiness = assessReadiness({ daemon: "loaded", lastTickAt: iso(T0 - 2 * MIN), runners: null, pendingByProvider: {}, now: NOW });
    page = {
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
    ext = { ...page, canReply: false, canAuthorJobs: false, caller: "extension" };
    seed(store);
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const get = async (c: ApiContext, path: string, query = "") => (await handleApi(c, "GET", path, new URLSearchParams(query))).body as Record<string, any>;
  const byId = (b: Record<string, any>) => new Map<string, Record<string, any>>(b.tasks.map((t: Record<string, any>) => [t.task_id, t]));
  const names = (t: Record<string, any>) => [t.title, t.display_title];

  it("a list item of a derived task: title null, display_title the runner's words, no prompt text", async () => {
    const b = await get(ext, "/api/tasks", "states=1&tz=Europe/Paris");
    expect(names(byId(b).get("derived")!)).toEqual([null, "Claude Code task"]);
    expect(JSON.stringify(b)).not.toContain(CANARY);
  });

  it("a typed title is as before; NULL, other, a missing title, a command and an unknown runner get words; a closure keeps its id", async () => {
    const items = byId(await get(ext, "/api/tasks"));
    expect(names(items.get("typed")!)).toEqual(["Mail triage", "Mail triage"]);
    expect(names(items.get("null-src")!)).toEqual([null, "Claude Code task"]);
    expect(names(items.get("other-src")!)).toEqual([null, "Claude Code task"]);
    expect(names(items.get("no-title")!)).toEqual([null, "Claude Code task"]);
    expect(names(items.get("cmd")!)).toEqual([null, "Command task"]);
    expect(names(items.get("odd-runner")!)).toEqual([null, "Task"]);
    expect(names(items.get("closure")!)).toEqual([null, "closure"]);
  });

  it("the page and the Mac app get today's titles", async () => {
    for (const c of [page, { ...page, caller: "page" as const }, { ...page, caller: "macos" as const }]) {
      const items = byId(await get(c, "/api/tasks"));
      expect(names(items.get("derived")!)).toEqual([`${CANARY} summarise the inbox`, `${CANARY} summarise the inbox`]);
      expect(names(items.get("no-title")!)).toEqual([null, `${CANARY} summarise the inbox`]);
      expect(names(items.get("cmd")!)).toEqual([`echo ${CANARY}`, `echo ${CANARY}`]);
    }
  });

  it("the detail, the series and an act's answer carry the words", async () => {
    expect(names(await get(ext, "/api/tasks/derived", "states=1"))).toEqual([null, "Claude Code task"]);
    expect(names(await get(ext, "/api/tasks/typed"))).toEqual(["Mail triage", "Mail triage"]);
    store.upsert(row("s1", { seriesId: "ser", repeat: "daily" }));
    store.upsert(row("s2", { seriesId: "ser", repeat: "daily", title: "Typed series", titleSource: "typed" }));
    const series = (await get(ext, "/api/series/ser")).occurrences as Record<string, any>[];
    expect(series.map(names)).toEqual([
      [null, "Claude Code task"],
      ["Typed series", "Typed series"],
    ]);
    const scheduler = new Scheduler({ dbPath: join(dir, "queue.db"), feed: mockGridFeed(() => NOW), eager: false, signing: false });
    try {
      const out = await handleApi({ ...ext, scheduler }, "POST", "/api/tasks/derived/run-now", new URLSearchParams());
      expect(out.status).toBe(200);
      expect(names(out.body as Record<string, any>)).toEqual([null, "Claude Code task"]);
    } finally {
      scheduler.shutdown();
    }
  });

  it("the summary: finished items, the tooltip and the lines of a long run quote the words", async () => {
    readiness = assessReadiness({ daemon: "loaded", lastTickAt: iso(T0 - 2 * MIN), runners: null, pendingByProvider: {}, now: NOW, oldestRun: { taskId: "run", startedAt: iso(T0 - 95 * MIN) } });
    const b = await get(ext, "/api/summary", `since=${iso(T0 - 60 * MIN)}`);
    expect((b.finished as Record<string, any>[]).map((f) => [f.task_id, f.title])).toEqual([["done", "Claude Code task"]]);
    expect(b.lines.readiness).toContain("“Claude Code task”");
    expect((b.tooltip as string[]).join("\n")).toContain("“Claude Code task”");
    expect(JSON.stringify(b)).not.toContain(CANARY);
    const p = await get(page, "/api/summary", `since=${iso(T0 - 60 * MIN)}`);
    expect(p.lines.readiness).toContain(`“${CANARY} summarise the inbox”`);
  });

  it("the Cancel and Run now questions quote the words", async () => {
    const items = byId(await get(ext, "/api/tasks", "states=1&tz=Europe/Paris"));
    expect(items.get("derived")!.action_states.cancel.confirm.body).toBe("“Claude Code task” does not run.");
    expect(items.get("run")!.action_states.cancel.confirm.body).toMatch(/^“Claude Code task” is running now\./);
    expect(items.get("typed")!.action_states.cancel.confirm.body).toBe("“Mail triage” does not run.");
  });

  it("a job's title and its Run now question; a run's job_title", async () => {
    const jobs = new Map(((await get(ext, "/api/jobs", "states=1&tz=Europe/Paris")).jobs as Record<string, any>[]).map((j) => [j.job_id, j]));
    expect(jobs.get("job-d")!.title).toBe("Claude Code job");
    expect(jobs.get("job-d")!.action_states.run_now.confirm.title).toBe("Run “Claude Code job” once more now?");
    expect(jobs.get("job-t")!.title).toBe("Nightly report");
    expect(jobs.get("job-t")!.action_states.run_now.confirm.title).toBe("Run “Nightly report” once more now?");
    expect((await get(ext, "/api/jobs/job-d", "states=1")).title).toBe("Claude Code job");
    const items = byId(await get(ext, "/api/tasks"));
    expect([items.get("run-d")!.job_title, items.get("run-d")!.display_title]).toEqual(["Claude Code job", "Claude Code task"]);
    expect([items.get("run-t")!.job_title, items.get("run-t")!.display_title]).toEqual(["Nightly report", "Nightly report"]);
    expect((await get(page, "/api/jobs/job-d")).title).toBe(`${CANARY} nightly digest`);
    expect(byId(await get(page, "/api/tasks")).get("run-d")!.job_title).toBe(`${CANARY} nightly digest`);
  });

  it("a command job gets `Command job`; outside a request scope the job's own title", () => {
    const cmd = job("job-c", { title: `echo ${CANARY}`, template: { runner: "command", command: `echo ${CANARY}`, timeoutS: 60 } as unknown as JobRecord["template"] });
    expect(asExtension(() => shownJobTitle(cmd))).toBe("Command job");
    expect(shownJobTitle(cmd)).toBe(`echo ${CANARY}`);
  });

  it("a direct call with no scope (queue list --json, MCP) returns today's values", () => {
    const r = store.get("derived")!;
    expect(names(taskSummary(r))).toEqual([`${CANARY} summarise the inbox`, `${CANARY} summarise the inbox`]);
    expect(shownTaskTitle(r, "claude-code")).toEqual({ title: `${CANARY} summarise the inbox`, display_title: `${CANARY} summarise the inbox` });
    expect(asExtension(() => shownTaskTitle(r, "claude-code"))).toEqual({ title: null, display_title: "Claude Code task" });
  });

  it("fails closed: only a stored source of exactly `typed` with a title shows it; a typed title that equals the prompt's first line shows too", () => {
    const words = { title: null, display_title: "Claude Code task" };
    for (const source of [undefined, null, "", "derived", "Typed", "typed ", " typed", 1, true]) {
      const r = row("x", { titleSource: source as unknown as TaskRecord<unknown>["titleSource"] });
      expect([source, asExtension(() => shownTaskTitle(r, "claude-code"))]).toEqual([source, words]);
      expect([source, asExtension(() => shownJobTitle(job("j", { titleSource: source as unknown as JobRecord["titleSource"] })))]).toEqual([source, "Claude Code job"]);
    }
    // A record read without the column (a lean list that does not select it) has no source.
    const { titleSource: _dropped, ...lean } = row("lean", { titleSource: "typed" });
    expect(asExtension(() => shownTaskTitle(lean as TaskRecord<unknown>, "claude-code"))).toEqual(words);
    expect(asExtension(() => shownTaskTitle(row("empty", { title: "", titleSource: "typed" }), "claude-code"))).toEqual(words);
    // Known limit: a caller that types the prompt's first line as its title has typed it.
    const same = `${CANARY} summarise the inbox`;
    expect(asExtension(() => shownTaskTitle(row("same", { title: same, titleSource: "typed" }), "claude-code"))).toEqual({ title: same, display_title: same });
  });

  it("Run now on a job that paused itself: the page reads the failed run's error line, the extension only the state", () => {
    const line = `job is paused after 3 failures: exit 127: sh: echo ${CANARY}: not found`;
    expect(shownJobRefusal(line)).toBe(line);
    expect(asExtension(() => shownJobRefusal(line))).toBe("job is paused after 3 failures");
  });

  it("a job refusal fails closed for an extension: only a sentence known to name no stored text passes", () => {
    const known = [
      'job "job_1a2b" not found',
      "job was removed",
      "job ended (its end date (2026-12-31) passed); add a new job",
      "job ended (its end date (2026-12-31T22:00:00.000Z) passed); add a new job",
      "job ended (its end date passed); add a new job",
      "job ended (its runs are done); add a new job",
      "job job-d has a corrupt template; remove it and create it again",
      "job job-d changed meanwhile; try again",
      "job changed meanwhile (revision 4); reload it and try again",
      "job is already paused",
      "job is not paused",
      "job is paused",
      "an occurrence is already running",
      "a run is already starting at 14:05 (job-d~3)",
      "a run is already starting at Thu 07:00 (job-d~4x)",
    ];
    for (const sentence of known) expect([sentence, asExtension(() => shownJobRefusal(sentence))]).toEqual([sentence, sentence]);
    // A reworded or a new sentence, one that quotes stored text included: the fixed sentence; the page reads it as it is.
    const unknown = [
      `job is paused after three failures: exit 127: sh: echo ${CANARY}: not found`,
      `job paused itself: ${CANARY}`,
      `job ended (its end date (${CANARY}) passed); add a new job`,
      `a run is already starting at 14:05 (${CANARY} summarise the inbox)`,
      `job is paused (${CANARY})`,
      "",
    ];
    for (const sentence of unknown) {
      expect([sentence, asExtension(() => shownJobRefusal(sentence))]).toEqual([sentence, REFUSED]);
      expect(shownJobRefusal(sentence)).toBe(sentence);
    }
  });

  it("a task refusal fails closed for an extension: only a sentence known to name no stored text passes", () => {
    const at = "2026-12-05T13:08:00.000Z";
    const known = [
      'cancelTask: task "derived" not found',
      'runNow: task "no-such-task" not found',
      'later: task "abc-123" not found',
      'retryLater: task "done" not found',
      "runNow: task run is running; only queued or scheduled provider-call tasks can run now",
      "reschedule: task done is completed; only queued or scheduled provider-call tasks can be rescheduled",
      "reschedule: task closure is scheduled (closure-based); only queued or scheduled provider-call tasks can be rescheduled",
      "reschedule: task budget failed: No window inside the deadline keeps the task under 0.0 gCO2e. Cheapest reachable window costs 12.4 gCO2e.",
      "reschedule: task budget failed: no window",
      "reschedule: a day must span 1 to 25 hours, got 0.5 h",
      "reschedule: pass exactly one of {deadline}, {at}, {dayStart, dayEnd} or {notBefore}",
      "reschedule: {notBefore} takes only an optional deadline",
      "reschedule: a day target needs both dayStart and dayEnd",
      `reschedule: at is in the past: ${at}`,
      "later: task derived: task is running; only queued or scheduled provider-call tasks can move",
      "later: task derived: a delay must be a positive duration",
      "later: task derived: needs the reset time",
      "later: task derived: less than one hour of tonight is left",
      `later: task derived: the reset time ${at} is in the past`,
      "later: task derived: already planned for 14:05",
      "later: task derived: already planned for 2026-12-06 07:00",
      "retryLater: task cmd has status scheduled; retry is only valid on failed tasks",
      "retryTask: task x stopped during its Batch submit, and the provider may have accepted the batch; a retry could run and bill it twice, so check the provider's batch list and enqueue the task again only if no batch exists",
      "retryLater: task closure is closure-based; only provider-call tasks can be retried",
      "retryLater: task x lost its batch: its poll still failed a day after the deadline, and the batch may have run and been billed; a retry could run and bill it twice, so check the provider's batch list and enqueue the task again only if the batch has no result",
      "retryLater: task run-d is a run of job job-d, which retries failed runs itself; use run now on the job",
      "retryLater: task failed was just claimed by another process (racing tick?)",
      "cancel: task done is completed; only pending tasks can be cancelled",
      ASKED.cancelStarted,
      `Invalid deadline: expected an ISO-8601 timestamp in the future, received "${at}"`,
    ];
    for (const sentence of known) expect([sentence, asExtension(() => shownTaskRefusal(sentence))]).toEqual([sentence, sentence]);
    // Stored text, free text the caller sent, a reworded or a longer sentence: the fixed sentence; the page reads it as it is.
    const unknown = [
      `reschedule: task budget failed: exit 1: echo ${CANARY}`,
      `reschedule: task budget failed: no window ${CANARY}`,
      `reschedule: at is not an ISO-8601 instant: "${CANARY}"`,
      `later: task derived: not an ISO-8601 time: "${CANARY}"`,
      `later: task derived: unknown preset "${CANARY}"`,
      `Invalid deadline: expected an ISO-8601 timestamp in the future, received "${CANARY}"`,
      "Invalid deadline: expected an ISO-8601 timestamp in the future, received undefined",
      `runNow: task run is running; only queued or scheduled provider-call tasks can run now: ${CANARY}`,
      `cancel: task ${CANARY} summarise the inbox is completed; only pending tasks can be cancelled`,
      "reply: only completed provider-call tasks accept a reply",
      "",
    ];
    for (const sentence of unknown) {
      expect([sentence, asExtension(() => shownTaskRefusal(sentence))]).toEqual([sentence, REFUSED]);
      expect(shownTaskRefusal(sentence)).toBe(sentence);
    }
  });

  it("an act's refusal that quotes stored text: the page reads it, the extension the fixed sentence", async () => {
    const line = `runNow: task derived failed: exit 1: echo ${CANARY}`;
    const scheduler = { runNow: () => { throw new TaskActionError(line); } } as unknown as Scheduler;
    const refusal = async (c: ApiContext) => (await handleApi({ ...c, scheduler }, "POST", "/api/tasks/derived/run-now", new URLSearchParams())).body;
    expect(await refusal(page)).toEqual({ error: line });
    expect(await refusal(ext)).toEqual({ error: REFUSED });
  });

  it("readiness notes fail closed for an extension: the binary note names the setting, not the path; an unknown note is left out", () => {
    const bin = `TIDEGAP_CLAUDE_BIN=/home/someone/${CANARY}/claude is not an executable file; claude-code tasks cannot run until it points at the claude binary`;
    const kept = ["first tick within 5 minutes", "the tick daemon paused while the Mac slept (01:10–06:45)", "the tick daemon paused while the computer slept (about 42 minutes)"];
    const r = { ...readiness, notes: [bin, ...kept, `${CANARY} on host-1`] };
    expect(shownReadiness(r)).toBe(r);
    const shown = asExtension(() => shownReadiness(r));
    expect(shown.notes).toEqual(["TIDEGAP_CLAUDE_BIN is not an executable file; claude-code tasks cannot run until it points at the claude binary", ...kept]);
    expect({ ...shown, notes: r.notes }).toEqual(r);
  });

  it("an extension request that fails leaves no scope behind", async () => {
    const closed = new TaskStore({ dbPath: join(dir, "closed.db") });
    closed.close();
    await expect(handleApi({ ...ext, store: closed }, "GET", "/api/tasks", new URLSearchParams())).rejects.toThrow();
    expect(taskSummary(store.get("derived")!).title).toBe(`${CANARY} summarise the inbox`);
    expect((await get(page, "/api/tasks/derived")).title).toBe(`${CANARY} summarise the inbox`);
  });

  it("two requests in flight at once, one page and one extension, each get their own answer", async () => {
    let release!: () => void;
    const gate = new Promise<void>((done) => (release = done));
    // Both requests park on the same readiness read, so their awaits interleave.
    const held: ApiContext = { ...page, readiness: async () => (await gate, readiness) };
    const pending = [
      handleApi({ ...held, caller: "extension", canReply: false, canAuthorJobs: false }, "GET", "/api/tasks/derived", new URLSearchParams("states=1")),
      handleApi({ ...held, caller: "page" }, "GET", "/api/tasks/derived", new URLSearchParams("states=1")),
      handleApi({ ...held, caller: "extension", canReply: false, canAuthorJobs: false }, "GET", "/api/summary", new URLSearchParams(`since=${iso(T0 - 60 * MIN)}`)),
      handleApi({ ...held, caller: "page" }, "GET", "/api/summary", new URLSearchParams(`since=${iso(T0 - 60 * MIN)}`)),
    ];
    release();
    const [e, p, es, ps] = (await Promise.all(pending)).map((o) => o.body as Record<string, any>);
    expect(names(e!)).toEqual([null, "Claude Code task"]);
    expect(names(p!)).toEqual([`${CANARY} summarise the inbox`, `${CANARY} summarise the inbox`]);
    expect(es!.finished[0].title).toBe("Claude Code task");
    expect(ps!.finished[0].title).toBe(`${CANARY} summarise the inbox`);
    // After the extension's request ends, nothing outside it is in its scope.
    expect(taskSummary(store.get("derived")!).title).toBe(`${CANARY} summarise the inbox`);
  });
});

describe("through the page server: the caller decides the scope, per request", () => {
  const TOKEN = "ext-titles-page-token-0123456789";
  const EXT_ORIGIN = "chrome-extension://abcdefghijklmnop";
  let dir: string;
  let ui: UiServer;
  let extToken: string;
  let macToken: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-ext-titles-server-"));
    const assetDir = join(dir, "ui");
    mkdirSync(assetDir);
    writeFileSync(join(assetDir, "index.html"), "<!doctype html><title>tidegap</title>");
    const registry = new ClientRegistry(dir);
    extToken = registry.add({ name: "Chrome", kind: "extension" }).token;
    macToken = registry.add({ name: "Mac", kind: "macos" }).token;
    const store = new TaskStore({ dbPath: join(dir, "queue.db") });
    seed(store);
    store.close();
    ui = await startUiServer({ token: TOKEN, dbPath: join(dir, "queue.db"), stateDir: dir, assetDir, feed: mockGridFeed(() => NOW), defaultRegion: "FR", quota: () => ({}), daemonStatus: () => "unknown" });
  });
  afterEach(async () => {
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const fetchJson = async (path: string, headers: Record<string, string>) => (await (await fetch(`${ui.url}${path}`, { headers })).json()) as Record<string, any>;
  it("the extension, the page and the Mac app at once: each gets its own titles, in any order", async () => {
    const asExt = { origin: EXT_ORIGIN, authorization: `Bearer ${extToken}` };
    const asPage = { authorization: `Bearer ${TOKEN}` };
    const asMac = { authorization: `Bearer ${macToken}` };
    const paths = ["api/tasks?states=1", "api/summary?since=2026-12-05T12:00:00.000Z", "api/jobs?states=1"];
    const callers = [asExt, asPage, asMac, asExt, asPage, asMac];
    const answers = await Promise.all(callers.flatMap((h) => paths.map((p) => fetchJson(p, h))));
    answers.forEach((b, i) => {
      const ext = callers[Math.floor(i / paths.length)] === asExt;
      expect([i, "error" in b, JSON.stringify(b).includes(CANARY)]).toEqual([i, false, !ext]);
    });
    const ext = new Map((answers[0]!.tasks as Record<string, any>[]).map((t) => [t.task_id, t]));
    expect([ext.get("derived")!.display_title, ext.get("typed")!.display_title]).toEqual(["Claude Code task", "Mail triage"]);
    const mac = new Map((answers[6]!.tasks as Record<string, any>[]).map((t) => [t.task_id, t]));
    expect(mac.get("derived")!.title).toBe(`${CANARY} summarise the inbox`);
  });
});

// ── The proof on every route (title-source U5) ──────────────────────────────

/**
 * {@link seed} plus a row of each other kind a writer makes (KTD3): a typed
 * command, an MCP title, a closure with a title, a row the Python twin
 * derived, a failed unread row, a finished row with a model answer, a typed
 * and a derived finished parent with a reply under each, a series, a command
 * job an older writer left with no source and its run, an ended job. Every
 * prompt, command, error and answer carries {@link CANARY}.
 */
function sweepSeed(store: TaskStore): void {
  seed(store);
  const finished = (minutesAgo: number) => ({ status: "completed" as const, completedAt: iso(T0 - minutesAgo * MIN), scheduledFor: undefined });
  store.upsert({ ...store.get("done")!, result: { text: `${CANARY} the answer` } });
  store.upsert(row("typed-cmd", { title: "Back up the notes", titleSource: "typed", bodyJson: commandBody }));
  store.upsert(row("mcp-typed", { title: "Inbox digest", titleSource: "typed", originHost: "mcp", bodyJson: body("anthropic") }));
  store.upsert(row("closure-typed", { title: "Closure with a title", titleSource: "typed", bodyJson: undefined }));
  store.upsert(row("py-derived", { bodyJson: body("openai") }));
  store.upsert(row("failed", { status: "failed", completedAt: iso(T0 - 20 * MIN), scheduledFor: undefined, error: `exit 1: echo ${CANARY}` }));
  store.upsert(row("typed-done", { title: "Weekly report", titleSource: "typed", ...finished(30), readAt: iso(T0 - 25 * MIN), result: { text: `${CANARY} the report` } }));
  store.upsert(row("re-typed", { title: "Re: Weekly report", titleSource: "typed", parentTaskId: "typed-done", bodyJson: body("claude-code", `${CANARY} shorter, please`) }));
  store.upsert(row("re-derived", { title: `Re: ${CANARY} summarise the inbox`, parentTaskId: "done", bodyJson: body("claude-code", `${CANARY} and the attachments`) }));
  store.upsert(row("ser-1", { seriesId: "ser", repeat: "daily", ...finished(1440), readAt: iso(T0 - 1400 * MIN), deadline: iso(T0 - 1380 * MIN) }));
  store.upsert(row("ser-2", { seriesId: "ser", repeat: "daily", deadline: iso(T0 + 60 * MIN) }));
  const commandTemplate: JobRecord["template"] = { runner: "command", command: `echo ${CANARY}`, secrets: [], summarize: { prompt: `${CANARY} in one line`, provider: "anthropic" } };
  store.insertJob(job("job-c", { title: `echo ${CANARY}`, titleSource: undefined, template: commandTemplate }));
  store.insertJob(job("job-end", { status: "ended" }));
  store.upsert(row("run-c", { jobId: "job-c", title: `echo ${CANARY}`, titleSource: undefined, bodyJson: commandBody, ...finished(10), result: { text: `${CANARY} printed` } }));
  // A runner's stderr quotes the command: a failed command task, and a job that paused itself on such a line.
  store.upsert(row("failed-cmd", { title: `echo ${CANARY}`, bodyJson: commandBody, status: "failed", completedAt: iso(T0 - 25 * MIN), scheduledFor: undefined, error: `exit 127: sh: echo ${CANARY}: not found` }));
  store.insertJob(job("job-auto", { status: "paused", pauseReason: `auto: exit 127: sh: echo ${CANARY}: not found`, pausedAt: iso(T0 - 30 * MIN), consecutiveFailures: 3 }));
}

const SEED_IDS = [
  "derived", "typed", "null-src", "other-src", "cmd", "odd-runner", "no-title", "closure", "done", "run", "run-d", "run-t",
  "typed-cmd", "mcp-typed", "closure-typed", "py-derived", "failed", "typed-done", "re-typed", "re-derived", "ser-1", "ser-2", "run-c",
  "failed-cmd",
];
const JOB_IDS = ["job-d", "job-t", "job-c", "job-end", "job-auto"];
/** The typed titles of the seed: the extension gets each of them as it is. */
const TYPED = ["Mail triage", "Back up the notes", "Inbox digest", "Closure with a title", "Weekly report", "Re: Weekly report", "Nightly report"];

/**
 * The routes `docs/spec/ui-client-api.md` names (every `GET /api/…` and
 * `POST /api/…` in backticks, and one `GET /api/view/<name>` per row of its
 * views table), and the ones it forbids an extension: the bullets under its
 * scope matrix and its views rule. A route the spec adds later joins the
 * sweep with no edit here.
 */
function specRoutes(spec: string) {
  const declared = new Set([...spec.matchAll(/`(GET|POST) (\/api\/[^`\s[?]+)/g)].map((m) => `${m[1]} ${m[2]}`));
  const views = spec.slice(spec.indexOf("| View | Answer |"));
  for (const m of views.slice(0, views.indexOf("\n\n")).matchAll(/^\| `([a-z][a-z/<>-]*)` \|/gm)) declared.add(`GET /api/view/${m[1]}`);
  declared.delete("GET /api/view/<name>");
  const bullet = (label: string) => spec.split("\n").find((l) => l.startsWith(`- ${label}`)) ?? "";
  // `GET /api/usage` with `spend=1`: only that query is refused, so a route followed by "with" is no rule.
  const rules = ["Page-only:", "Page and Mac app:", "Not for an extension:"].flatMap((label) => [...bullet(label).matchAll(/`((?:GET |POST )?\/api\/[^`]*)`(?! with)/g)].map((m) => m[1]!));
  const view = /an extension token \(or any token from an extension origin\) only `([a-z-]+)`/.exec(spec)?.[1];
  const forbidden = (route: string): boolean => {
    const [method, path] = route.split(" ") as [string, string];
    if (path.startsWith("/api/view/")) return route !== `GET /api/view/${view}`;
    return rules.some((rule) => {
      const [m, p] = rule.includes(" ") ? (rule.split(" ") as [string, string]) : [undefined, rule];
      if (m !== undefined && m !== method) return false;
      return p.endsWith("*") ? path.startsWith(p.slice(0, -1)) : path === p;
    });
  };
  const all = [...declared].sort();
  return { rules, view, all, allowed: all.filter((r) => !forbidden(r)), forbidden: all.filter(forbidden) };
}

const SPEC = readFileSync(join(__dirname, "..", "..", "..", "docs", "spec", "ui-client-api.md"), "utf8");

interface Req {
  /** The spec's route this request calls. */
  route: string;
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  status: number;
}
const getReq = (route: string, path: string, status = 200): Req => ({ route, method: "GET", path, status });
const postReq = (route: string, path: string, body: unknown, status: number): Req => ({ route, method: "POST", path, body, status });
const TZ = "tz=Europe/Paris";

/** The reads an extension may make: every list, every seeded task and job, and their error answers. */
const SWEEP_READS: Req[] = [
  getReq("GET /api/summary", `/api/summary?since=${iso(T0 - 60 * MIN)}&${TZ}`),
  getReq("GET /api/summary", "/api/summary"),
  getReq("GET /api/usage", "/api/usage"),
  getReq("GET /api/usage", "/api/usage?spend=1", 403),
  getReq("GET /api/tasks", `/api/tasks?states=1&${TZ}`),
  getReq("GET /api/tasks", "/api/tasks?unread=1"),
  getReq("GET /api/tasks", "/api/tasks?status=failed,completed"),
  getReq("GET /api/tasks", "/api/tasks?status=nonsense", 400),
  ...SEED_IDS.map((id) => getReq("GET /api/tasks/<id>", `/api/tasks/${id}?states=1&${TZ}`)),
  getReq("GET /api/tasks/<id>", "/api/tasks/no-such-task", 404),
  getReq("GET /api/forecast", "/api/forecast"),
  getReq("GET /api/series/<id>", `/api/series/ser?${TZ}`),
  getReq("GET /api/series/<id>", "/api/series/no-such-series", 404),
  getReq("GET /api/jobs", `/api/jobs?states=1&${TZ}`),
  getReq("GET /api/jobs", "/api/jobs?status=active,paused,removed,ended"),
  ...JOB_IDS.map((id) => getReq("GET /api/jobs/<id>", `/api/jobs/${id}?states=1&${TZ}`)),
  // A task's id asked as a job's.
  getReq("GET /api/jobs/<id>", "/api/jobs/derived", 404),
  ...JOB_IDS.map((id) => getReq("GET /api/jobs/<id>/history", `/api/jobs/${id}/history`)),
  getReq("GET /api/jobs/<id>/history", "/api/jobs/job-d/history?limit=0", 400),
  getReq("GET /api/view/words", "/api/view/words"),
];

/** Every act an extension may take, each once as it works and once refused. */
const SWEEP_ACTS: Req[] = [
  postReq("POST /api/summary", "/api/summary", undefined, 405),
  postReq("POST /api/tasks/<id>/read", "/api/tasks/done/read", undefined, 204),
  postReq("POST /api/tasks/<id>/unread", "/api/tasks/done/unread", undefined, 204),
  postReq("POST /api/tasks/<id>/read", "/api/tasks/derived/read", undefined, 409),
  postReq("POST /api/tasks/<id>/read", "/api/tasks/no-such-task/read", undefined, 404),
  postReq("POST /api/tasks/<id>/unread", "/api/tasks/no-such-task/unread", undefined, 404),
  postReq("POST /api/tasks/<id>/postpone", "/api/tasks/derived/postpone", { delay_minutes: 60 }, 200),
  postReq("POST /api/tasks/<id>/postpone", "/api/tasks/derived/postpone", { preset: "soon" }, 400),
  // A start before the planned one moves nothing.
  postReq("POST /api/tasks/<id>/postpone", "/api/tasks/derived/postpone", { until: iso(T0) }, 409),
  postReq("POST /api/tasks/<id>/postpone", "/api/tasks/done/postpone", { delay_minutes: 60 }, 409),
  // After the server's clock (NOW), before the real one: core refuses the deadline and echoes it.
  postReq("POST /api/tasks/<id>/reschedule", "/api/tasks/derived/reschedule", { deadline: iso(T0 + 60 * MIN) }, 409),
  postReq("POST /api/tasks/<id>/reschedule", "/api/tasks/ser-2/reschedule", { deadline: "2099-01-01T00:00:00.000Z" }, 200),
  postReq("POST /api/tasks/<id>/reschedule", "/api/tasks/done/reschedule", { deadline: "2099-01-01T00:00:00.000Z" }, 409),
  postReq("POST /api/tasks/<id>/run-now", "/api/tasks/py-derived/run-now", undefined, 200),
  postReq("POST /api/tasks/<id>/run-now", "/api/tasks/no-such-task/run-now", undefined, 404),
  postReq("POST /api/tasks/<id>/run-now", "/api/tasks/run/run-now", undefined, 409),
  postReq("POST /api/tasks/<id>/retry", "/api/tasks/failed/retry", undefined, 200),
  postReq("POST /api/tasks/<id>/retry", "/api/tasks/cmd/retry", undefined, 409),
  postReq("POST /api/tasks/<id>/cancel", "/api/tasks/odd-runner/cancel", {}, 200),
  postReq("POST /api/tasks/<id>/cancel", "/api/tasks/done/cancel", {}, 409),
  postReq("POST /api/tasks/<id>/cancel", "/api/tasks/run/cancel", { waiting: true }, 409),
  postReq("POST /api/tasks/<id>/cancel", "/api/tasks/cmd/cancel", { series: "yes" }, 400),
  postReq("POST /api/jobs/<id>/pause", "/api/jobs/job-d/pause", undefined, 200),
  postReq("POST /api/jobs/<id>/run-now", "/api/jobs/job-d/run-now", undefined, 409),
  postReq("POST /api/jobs/<id>/resume", "/api/jobs/job-d/resume", undefined, 200),
  // Its next run starts within the minute: the refusal names the run, never the command.
  postReq("POST /api/jobs/<id>/run-now", "/api/jobs/job-c/run-now", undefined, 409),
  postReq("POST /api/jobs/<id>/resume", "/api/jobs/job-end/resume", undefined, 409),
  // The page's refusal names the failed run's error line; the extension's does not.
  postReq("POST /api/jobs/<id>/run-now", "/api/jobs/job-auto/run-now", undefined, 409),
  postReq("POST /api/jobs/<id>/pause", "/api/jobs/job-auto/pause", undefined, 409),
  postReq("POST /api/jobs/<id>/resume", "/api/jobs/job-t/resume", undefined, 409),
  postReq("POST /api/jobs/<id>/pause", "/api/jobs/no-such-job/pause", undefined, 404),
];

/** The routes a sweep has a request for (the event stream has its own test). */
const SWEPT = new Set([...SWEEP_READS, ...SWEEP_ACTS].map((q) => q.route).concat("GET /api/events"));

/** The spec's routes an extension may call that the sweep has no request for. */
const unswept = (spec: string) => specRoutes(spec).allowed.filter((r) => !SWEPT.has(r));

/** One request of each route the spec forbids an extension, `<id>` and `<n>` filled in. */
function forbiddenReqs(): Req[] {
  return specRoutes(SPEC).forbidden.map((route) => {
    const [method, pattern] = route.split(" ") as ["GET" | "POST", string];
    const path = pattern.replace("<id>", pattern.includes("/jobs/") || pattern.includes("/job/") ? "job-d" : "derived").replace("<n>", "1");
    return { route, method, path, body: method === "POST" && postBodyKind(path) === "json" ? {} : undefined, status: 403 };
  });
}

const EXT_ORIGIN = "chrome-extension://abcdefghijklmnop";

interface Answer {
  status: number;
  text: string;
  headers: string;
}

async function call(base: string, headers: Record<string, string>, q: Req): Promise<Answer> {
  const json = q.body !== undefined;
  const res = await fetch(`${base}${q.path.slice(1)}`, {
    method: q.method,
    headers: { ...headers, ...(json ? { "content-type": "application/json" } : {}) },
    ...(json ? { body: JSON.stringify(q.body) } : {}),
  });
  return { status: res.status, text: await res.text(), headers: [...res.headers].map(([k, v]) => `${k}: ${v}`).join("\n") };
}

interface SweepServer {
  ui: UiServer;
  dir: string;
  ext: Record<string, string>;
  page: Record<string, string>;
  mac: Record<string, string>;
}

/** A page server on a free loopback port over the sweep's seed, in a temp folder; `leak` is a test-only route answer, `extra` replaces options. */
async function startSweepServer(leak?: () => unknown, extra: Partial<Parameters<typeof startUiServer>[0]> = {}): Promise<SweepServer> {
  const dir = mkdtempSync(join(tmpdir(), "tidegap-ext-sweep-"));
  const assetDir = join(dir, "ui");
  mkdirSync(assetDir);
  writeFileSync(join(assetDir, "index.html"), "<!doctype html><title>tidegap</title>");
  const registry = new ClientRegistry(dir);
  const extToken = registry.add({ name: "Chrome", kind: "extension" }).token;
  const macToken = registry.add({ name: "Mac", kind: "macos" }).token;
  const store = new TaskStore({ dbPath: join(dir, "queue.db") });
  sweepSeed(store);
  store.close();
  const token = "ext-sweep-page-token-0123456789ab";
  const ui = await startUiServer({
    token,
    dbPath: join(dir, "queue.db"),
    stateDir: dir,
    assetDir,
    feed: mockGridFeed(() => NOW),
    defaultRegion: "FR",
    quota: () => ({}),
    daemonStatus: () => "unknown",
    jobSecretNames: () => [],
    now: () => NOW,
    // The running row holds the tick, so the summary's lines and tooltip quote a title.
    readiness: async () => assessReadiness({ daemon: "loaded", lastTickAt: iso(T0 - 2 * MIN), runners: null, pendingByProvider: {}, now: NOW, oldestRun: { taskId: "run", startedAt: iso(T0 - 95 * MIN) } }),
    usage: async () => (leak ? leak() : { schema: "usage/v1", claude: null }) as never,
    ...extra,
  });
  return {
    ui,
    dir,
    ext: { origin: EXT_ORIGIN, authorization: `Bearer ${extToken}` },
    page: { authorization: `Bearer ${token}` },
    mac: { authorization: `Bearer ${macToken}` },
  };
}

/** Each request in order; the ones whose status, body or headers break the rule, as `path: what`. */
async function sweep(s: SweepServer, reqs: readonly Req[]): Promise<{ answers: Map<string, Answer>; findings: string[] }> {
  const answers = new Map<string, Answer>();
  const findings: string[] = [];
  for (const q of reqs) {
    const a = await call(s.ui.url, s.ext, q);
    answers.set(`${q.method} ${q.path}`, a);
    if (a.status !== q.status) findings.push(`${q.method} ${q.path}: status ${a.status}, expected ${q.status} ${a.text.slice(0, 120)}`);
    if (a.text.includes(CANARY)) findings.push(`${q.method} ${q.path}: body`);
    if (a.headers.includes(CANARY)) findings.push(`${q.method} ${q.path}: headers`);
  }
  return { answers, findings };
}

describe("the route sweep: no extension answer carries text cut from a prompt or a command", () => {
  let s: SweepServer | undefined;
  afterEach(async () => {
    await s?.ui.close();
    if (s) rmSync(s.dir, { recursive: true, force: true });
    s = undefined;
  });

  it("reads the routes from the spec: its scope bullets and its views rule parse", () => {
    const spec = specRoutes(SPEC);
    expect(spec.view).toBe("words");
    expect(spec.rules).toEqual(expect.arrayContaining(["/api/clients*", "POST /api/tasks", "/api/settings*", "POST /api/tasks/<id>/reply", "/api/status"]));
    expect(spec.rules).not.toContain("GET /api/usage");
    expect(spec.allowed).toEqual(expect.arrayContaining(["GET /api/tasks", "GET /api/summary", "GET /api/usage", "GET /api/view/words", "POST /api/jobs/<id>/run-now"]));
    expect(spec.forbidden).toEqual(expect.arrayContaining(["POST /api/tasks", "GET /api/view/agenda", "GET /api/view/task/<id>", "POST /api/jobs"]));
  });

  it("has a request for every route the spec lets an extension call, and none the spec does not name", () => {
    expect(unswept(SPEC)).toEqual([]);
    const { all, allowed, forbidden } = specRoutes(SPEC);
    const moved = "the spec's routes changed: add a sweep request for each new allowed route, check the parse still reads the scope bullets, then update this count";
    expect(allowed.length, moved).toBe(22);
    expect(forbidden.length, moved).toBe(54);
    expect([...SWEPT].filter((r) => !all.includes(r))).toEqual([]);
    expect([...SWEPT].filter((r) => !allowed.includes(r))).toEqual([]);
  });

  it("fails on an allowed route the spec adds and the sweep has no request for", () => {
    expect(unswept(`${SPEC}\n### \`GET /api/tasks/<id>/title\`\n`)).toEqual(["GET /api/tasks/<id>/title"]);
    expect(unswept(`${SPEC}\n| \`POST /api/jobs/<id>/rename\` | page, client | none | 200 |\n`)).toEqual(["POST /api/jobs/<id>/rename"]);
  });

  it("every allowed route, read before and after every act: no canary in a body or a header; the typed titles and every row are there", async () => {
    s = await startSweepServer();
    const { answers, findings } = await sweep(s, [...SWEEP_READS, ...SWEEP_ACTS, ...SWEEP_READS]);
    expect(findings).toEqual([]);
    const json = (path: string) => JSON.parse(answers.get(`GET ${path}`)!.text) as Record<string, any>;
    const list = json(`/api/tasks?states=1&${TZ}`);
    expect((list.tasks as Record<string, any>[]).map((t) => t.task_id)).toEqual(expect.arrayContaining(SEED_IDS));
    const text = [...answers.values()].map((a) => a.text).join("\n");
    for (const title of TYPED) expect([title, text.includes(`"${title}"`)]).toEqual([title, true]);
    expect(json(`/api/summary?since=${iso(T0 - 60 * MIN)}&${TZ}`).finished.length).toBeGreaterThan(0);
    expect(json(`/api/series/ser?${TZ}`).occurrences).toHaveLength(2);
    expect((json(`/api/jobs?status=active,paused,removed,ended`).jobs as Record<string, any>[]).map((j) => j.job_id).sort()).toEqual([...JOB_IDS].sort());
    expect(json("/api/jobs/job-c/history").runs.length).toBeGreaterThan(0);
    expect(json(`/api/tasks/run?states=1&${TZ}`).action_states.cancel.confirm.body).toMatch(/^“Claude Code task” is running now\./);
    // Every job refusal core gives here is one the extension may read as it is: a reworded one shows up as the fixed sentence.
    const refusals = [...answers].filter(([key, a]) => key.startsWith("POST /api/jobs/") && a.status >= 400).map(([key, a]) => [key, JSON.parse(a.text).error as string]);
    expect(refusals.map(([, e]) => e)).toEqual(expect.arrayContaining(["job is already paused", "job is not paused", "job is paused after 3 failures", "job ended (its runs are done); add a new job"]));
    expect(refusals.filter(([, e]) => e === REFUSED)).toEqual([]);
    // The same for every task refusal: a core reword shows up here as the fixed sentence.
    const taskRefusals = [...answers].filter(([key, a]) => key.startsWith("POST /api/tasks/") && a.status === 409).map(([key, a]) => [key, JSON.parse(a.text).error as string]);
    expect(taskRefusals.filter(([, e]) => e === REFUSED)).toEqual([]);
    expect(taskRefusals).toHaveLength(9);
    for (const shape of [
      /^cancel: task done is completed; only pending tasks can be cancelled$/,
      /^runNow: task run is running; only queued or scheduled provider-call tasks can run now$/,
      /^retryLater: task cmd has status scheduled; retry is only valid on failed tasks$/,
      /^reschedule: task done is completed; only queued or scheduled provider-call tasks can be rescheduled$/,
      /^Invalid deadline: expected an ISO-8601 timestamp in the future, received "2026-12-05T14:08:00\.000Z"$/,
      /^later: task derived: already planned for /,
      /^later: task done: task is completed; only queued or scheduled provider-call tasks can move$/,
    ]) {
      expect([shape, taskRefusals.some(([, e]) => shape.test(e!))]).toEqual([shape, true]);
    }
  });

  it("the page and the Mac app read every task refusal the sweep triggers as core words it", async () => {
    s = await startSweepServer();
    const refused = SWEEP_ACTS.filter((q) => q.path.startsWith("/api/tasks/") && q.status === 409);
    for (const q of refused) {
      const [ext, page, mac] = [await call(s.ui.url, s.ext, q), await call(s.ui.url, s.page, q), await call(s.ui.url, s.mac, q)];
      expect([q.path, ext.status, page.status, mac.status]).toEqual([q.path, 409, 409, 409]);
      expect(page.text).toBe(mac.text);
      // A Cancel that came too late is worded for each caller; every other sentence is core's, the same for all three.
      if (q.path === "/api/tasks/run/cancel") expect(JSON.parse(ext.text).error).toBe(ASKED.cancelStarted);
      else expect([q.path, ext.text]).toEqual([q.path, page.text]);
    }
  });

  it("a configured claude path that cannot run: the summary's note names the setting for an extension, the path for the page and the Mac app", async () => {
    const home = mkdtempSync(join(tmpdir(), "tidegap-ext-home-"));
    const bin = join(home, CANARY, "claude");
    mkdirSync(join(home, ".config", "tidegap"), { recursive: true });
    writeFileSync(join(home, ".config", "tidegap", "env"), `TIDEGAP_CLAUDE_BIN=${bin}\n`);
    try {
      s = await startSweepServer(undefined, {
        readiness: () =>
          gatherReadiness({
            dbPath: join(s!.dir, "queue.db"),
            platform: "linux",
            home,
            exec: () => ({ status: 1 }),
            creds: { claudeCodeDisabled: false },
            envFile: join(home, ".config", "tidegap", "env"),
            claudeLookup: { path: "", isExecutable: () => false, loginShell: async () => undefined },
            sleepNow: null,
            now: NOW,
          }),
      });
      const tail = " is not an executable file; claude-code tasks cannot run until it points at the claude binary";
      const note = (headers: Record<string, string>) => call(s!.ui.url, headers, getReq("GET /api/summary", "/api/summary")).then((a) => [a.text, JSON.parse(a.text).readiness.notes as string[]] as const);
      const [extText, extNotes] = await note(s.ext);
      expect(extNotes).toEqual([`TIDEGAP_CLAUDE_BIN${tail}`]);
      expect(extText).not.toContain(home);
      for (const h of [s.page, s.mac]) expect((await note(h))[1]).toEqual([`TIDEGAP_CLAUDE_BIN=${bin}${tail}`]);
      const { findings } = await sweep(s, SWEEP_READS);
      expect(findings).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("every route the spec forbids an extension answers 403, with no canary", async () => {
    s = await startSweepServer();
    const { findings } = await sweep(s, forbiddenReqs());
    expect(forbiddenReqs().length).toBeGreaterThan(40);
    expect(findings).toEqual([]);
  });

  it("the event stream an extension opens: a few events after a change, no canary", async () => {
    s = await startSweepServer();
    const res = await fetch(`${s.ui.url}api/events`, { headers: s.ext });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      const until = Date.now() + 3_000;
      const readUntil = async (marker: string) => {
        while (!buf.includes(marker) && Date.now() < until) {
          const next = await Promise.race([reader.read(), new Promise<{ done: true; value: undefined }>((done) => setTimeout(() => done({ done: true, value: undefined }), Math.max(0, until - Date.now())))]);
          if (next.done) break;
          buf += decoder.decode(next.value);
        }
      };
      await readUntil("event: hello");
      expect((await call(s.ui.url, s.ext, postReq("POST /api/tasks/<id>/cancel", "/api/tasks/derived/cancel", {}, 200))).status).toBe(200);
      await call(s.ui.url, s.ext, postReq("POST /api/jobs/<id>/pause", "/api/jobs/job-d/pause", undefined, 200));
      await readUntil('"jobs":true');
    } finally {
      await reader.cancel();
    }
    expect(buf).toContain('"derived"');
    expect(buf).toContain('"jobs":true');
    expect(buf).not.toContain(CANARY);
    expect([...res.headers].join("\n")).not.toContain(CANARY);
  });

  it("a reschedule that planning refuses names the carbon budget, never the task's stored error", async () => {
    // Every hour is dirtier than the budget, so planning fails the task and core quotes `record.error` in its refusal.
    const dirty = mockGridFeed(() => NOW);
    const feed = Object.assign(Object.create(dirty) as typeof dirty, {
      fetchForecast: async (region: string, hours: number) => {
        const forecast = await dirty.fetchForecast(region, hours);
        return { ...forecast, entries: forecast.entries.map((e) => ({ ...e, carbonIntensityGCo2PerKwh: 400 })) };
      },
    });
    s = await startSweepServer(undefined, { feed, now: undefined });
    const ledger = new TaskStore({ dbPath: join(s.dir, "queue.db") });
    const at = Date.now();
    ledger.upsert(row("budget", { bodyJson: body("anthropic"), carbonBudgetG: 0.01, error: `exit 1: echo ${CANARY}`, scheduledFor: iso(at + 60 * MIN), deadline: iso(at + 300 * MIN) }));
    ledger.close();
    const a = await call(s.ui.url, s.ext, postReq("POST /api/tasks/<id>/reschedule", "/api/tasks/budget/reschedule", { deadline: iso(at + 600 * MIN) }, 409));
    expect(a.status).toBe(409);
    expect(JSON.parse(a.text).error).toMatch(/^reschedule: task budget failed: No window inside the deadline keeps the task under [\d.]+ gCO2e\. Cheapest reachable window costs [\d.]+ gCO2e\.$/);
  });

  it("one slow readiness read shared by extension and page requests in flight: each gets its own titles", async () => {
    let release!: () => void;
    const gate = new Promise<void>((done) => (release = done));
    let reads = 0;
    const held = assessReadiness({ daemon: "loaded", lastTickAt: iso(T0 - 2 * MIN), runners: null, pendingByProvider: {}, now: NOW });
    s = await startSweepServer(undefined, { readiness: async () => (reads++, await gate, held) });
    const since = `since=${iso(T0 - 60 * MIN)}&${TZ}`;
    const order: [Record<string, string>, string][] = [
      [s.ext, `/api/summary?${since}`],
      [s.page, `/api/summary?${since}`],
      [s.ext, `/api/tasks?states=1&${TZ}`],
      [s.page, `/api/jobs?states=1&${TZ}`],
      [s.ext, `/api/jobs?states=1&${TZ}`],
    ];
    const pending = order.map(([h, path]) => call(s!.ui.url, h, getReq("", path)));
    await new Promise((done) => setTimeout(done, 50));
    release();
    const answers = await Promise.all(pending);
    // The page server's readiness cache gave every request the promise the first extension request made.
    expect(reads).toBe(1);
    answers.forEach((a, i) => expect([i, a.status, a.text.includes(CANARY)]).toEqual([i, 200, order[i]![0] === s!.page]));
  });

  it("can fail: a test-only route that answers a stored title as it is", async () => {
    let raw: string | undefined;
    s = await startSweepServer(() => ({ title: raw }));
    const ledger = new TaskStore({ dbPath: join(s.dir, "queue.db") });
    raw = ledger.get("derived")!.title;
    ledger.close();
    const { findings } = await sweep(s, SWEEP_READS);
    expect(findings).toEqual(["GET /api/usage: body"]);
  });
});

/** An answer without the fields that change with the ledger's change count or the clock. */
function steady(text: string): string {
  return JSON.stringify(JSON.parse(text), (key, value) => (key === "version" || key === "generated_at" || key === "as_of" ? undefined : value));
}

describe("the page, the Mac app and the CLI: every answer is the same whatever a title's stored source", () => {
  let s: SweepServer;
  afterEach(async () => {
    await s.ui.close();
    rmSync(s.dir, { recursive: true, force: true });
  });

  /** The reads that carry a title for the page and the Mac app: the extension's reads and the page's views. */
  const PAGE_READS: Req[] = [
    ...SWEEP_READS.filter((q) => q.status === 200 || q.path.includes("spend=1")).map((q) => ({ ...q, status: 200 })),
    ...["agenda", "journal", "jobs", "needs-you", "menu", "timeline"].map((v) => getReq(`GET /api/view/${v}`, `/api/view/${v}?${TZ}`)),
    ...SEED_IDS.map((id) => getReq("GET /api/view/task/<id>", `/api/view/task/${id}?${TZ}`)),
    getReq("GET /api/view/move/<id>", `/api/view/move/derived?${TZ}`),
    ...JOB_IDS.map((id) => getReq("GET /api/view/job/<id>", `/api/view/job/${id}?${TZ}`)),
  ];

  it("typed, derived or NULL in every row and job: byte-equal page, Mac app, `queue list --json` and `queue show --json`; extension requests first", async () => {
    s = await startSweepServer();
    const db = join(s.dir, "queue.db");
    const read = async (): Promise<Map<string, string>> => {
      // The extension asks first, so a scope left behind would show in the answers after it.
      await sweep(s, SWEEP_READS);
      const out = new Map<string, string>();
      for (const [who, headers] of [["page", s.page], ["mac", s.mac]] as const) {
        for (const q of PAGE_READS) {
          const a = await call(s.ui.url, headers, q);
          expect([who, q.path, a.status]).toEqual([who, q.path, 200]);
          out.set(`${who} ${q.path}`, steady(a.text));
        }
      }
      out.set("queue list --json", (await runQueueList({ db, json: true })).rendered);
      for (const id of SEED_IDS) out.set(`queue show ${id} --json`, (await runQueueShow(id, { db, json: true, markRead: false, config: join(s.dir, "config") })).rendered);
      return out;
    };
    const setSource = (value: string | null) => {
      const store = new TaskStore({ dbPath: db });
      try {
        const raw = TaskStore.handleOf(store);
        raw.prepare("UPDATE tasks SET title_source = ?").run(value);
        raw.prepare("UPDATE jobs SET title_source = ?").run(value);
      } finally {
        store.close();
      }
    };
    const seeded = await read();
    expect(seeded.get(`page /api/tasks?states=1&${TZ}`)).toContain(`"${CANARY} summarise the inbox"`);
    expect(seeded.get(`mac /api/jobs/job-c?states=1&${TZ}`)).toContain(`"echo ${CANARY}"`);
    expect(seeded.get("queue list --json")).toContain(`${CANARY} summarise the inbox`);
    for (const value of ["typed", "derived", null]) {
      setSource(value);
      const now = await read();
      expect([...now.keys()]).toEqual([...seeded.keys()]);
      for (const [key, text] of now) expect([value, key, text]).toEqual([value, key, seeded.get(key)]);
    }
  });
});

/**
 * The refusals and notes the route sweep cannot cause (a lost or an
 * interrupted batch, a racing tick, a day span, a carbon budget, the Later
 * reasons, the reschedule shapes), each built by core itself: a core reword
 * of any of them fails here instead of turning the extension's answer into
 * the fixed sentence unnoticed.
 */
describe("every task refusal and readiness note core builds passes for an extension as it is", () => {
  let dir: string;
  let store: TaskStore;
  let s: Scheduler;
  const HOUR = 60 * MIN;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-ext-refusals-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    // Every hour costs something, so a budget of 0 g leaves no window.
    const mock = mockGridFeed();
    const feed: GridFeed = {
      ...mock,
      fetchForecast: async (region, hours) => {
        const f = await mock.fetchForecast(region, hours);
        return { ...f, entries: f.entries.map((e) => ({ ...e, carbonIntensityGCo2PerKwh: e.carbonIntensityGCo2PerKwh + 500 })) };
      },
    };
    s = new Scheduler({ dbPath: join(dir, "queue.db"), feed, eager: false, signing: false });
  });
  afterEach(() => {
    vi.useRealTimers();
    s.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** The message of the refusal `act` throws. */
  async function refused(act: () => unknown): Promise<string> {
    try {
      await act();
    } catch (err) {
      if (err instanceof TaskActionError || err instanceof InvalidDeadlineError) return err.message;
      throw err;
    }
    throw new Error("the action was not refused");
  }

  /** A provider-call row of the real clock (core plans against `Date.now()`). */
  function put(id: string, extra: Partial<TaskRecord<unknown>> = {}): void {
    const now = Date.now();
    store.upsert({
      taskId: id,
      status: "scheduled",
      enqueuedAt: new Date(now - HOUR).toISOString(),
      scheduledFor: new Date(now + 2 * HOUR).toISOString(),
      deadline: new Date(now + 6 * HOUR).toISOString(),
      deadlineKind: "absolute",
      region: "FR",
      bodyJson: JSON.stringify({ type: "provider_call", provider: "anthropic", model: "m", prompt: `${CANARY} summarise` }),
      ...extra,
    });
  }

  /** Each sentence passes for an extension; the same sentence with stored text after it, a second line or another case does not. */
  function expectKnown(sentences: string[]): void {
    for (const sentence of sentences) {
      expect([sentence, asExtension(() => shownTaskRefusal(sentence))]).toEqual([sentence, sentence]);
      for (const near of [`${sentence}: ${CANARY}`, `${sentence} ${CANARY}`, `${sentence}\n${CANARY}`, sentence.toUpperCase()]) {
        expect([near, asExtension(() => shownTaskRefusal(near))]).toEqual([near, REFUSED]);
      }
    }
  }

  it("the refusals of cancel, run now, reschedule, Later and retry", async () => {
    // A Batch row whose poll still fails a day past its deadline: the tick fails it as lost.
    const old = Date.now() - 3 * 24 * HOUR;
    put("lost", { status: "submitted", batchId: "batch-1", scheduledFor: new Date(old).toISOString(), deadline: new Date(old + HOUR).toISOString() });
    const poll: ProviderAdapter = {
      provider: "anthropic",
      ready: true,
      dispatch: () => Promise.reject(new Error("no sync call")),
      retrieveBatch: () => Promise.reject(new Error("provider unreachable")),
    };
    await s.tick({ anthropic: poll });
    expect(store.get("lost")!.status).toBe("failed");

    const now = Date.now();
    put("task");
    put("budget", { carbonBudgetG: 0 });
    put("far", { scheduledFor: new Date(now + 72 * HOUR).toISOString(), deadline: new Date(now + 96 * HOUR).toISOString() });
    put("done", { status: "completed", completedAt: new Date(now - HOUR).toISOString() });
    put("closure", { bodyJson: undefined });
    put("submit", { status: "failed", error: BATCH_SUBMIT_INTERRUPTED_ERROR });
    put("closure-failed", { status: "failed", error: "x", bodyJson: undefined });
    put("job-run", { status: "failed", error: "x", jobId: "job-1" });
    put("racing", { status: "failed", error: "x" });
    put("racing-2", { status: "failed", error: "x" });
    const at = (ms: number) => new Date(now + ms);

    const sentences = [
      await refused(() => s.cancelTask("nope")),
      await refused(() => s.runNow("nope")),
      await refused(() => s.rescheduleTask("nope", { deadline: at(HOUR) })),
      await refused(() => s.postponeTask("nope", { delayMs: MIN })),
      await refused(() => s.retryLater("nope")),
      await refused(() => s.retryTask("nope", {})),
      await refused(() => s.runNow("done")),
      await refused(() => s.rescheduleTask("closure", { deadline: at(HOUR) })),
      await refused(() => s.rescheduleTask("budget", { deadline: at(6 * HOUR) })),
      await refused(() => s.rescheduleTask("task", { dayStart: at(HOUR), dayEnd: at(1.5 * HOUR) })),
      await refused(() => s.rescheduleTask("task", {} as never)),
      await refused(() => s.rescheduleTask("task", { notBefore: at(HOUR), at: at(HOUR) } as never)),
      await refused(() => s.rescheduleTask("task", { dayStart: at(HOUR) } as never)),
      await refused(() => s.rescheduleTask("task", { at: at(-HOUR) })),
      await refused(() => s.rescheduleTask("task", { dayStart: at(-3 * HOUR), dayEnd: at(-HOUR) })),
      await refused(() => s.rescheduleTask("task", { deadline: at(-HOUR) })),
      await refused(() => s.postponeTask("done", { delayMs: MIN })),
      await refused(() => s.postponeTask("task", { delayMs: -1 })),
      await refused(() => s.postponeTask("task", { preset: "after_limit_reset" })),
      await refused(() => s.postponeTask("task", { preset: "after_limit_reset", resetAt: at(-HOUR) })),
      await refused(() => s.postponeTask("task", { until: at(MIN) })),
      await refused(() => s.postponeTask("far", { until: at(MIN) })),
      await refused(() => s.retryLater("task")),
      await refused(() => s.retryLater("submit")),
      await refused(() => s.retryTask("closure-failed", {})),
      await refused(() => s.retryLater("lost")),
      await refused(() => s.retryLater("job-run")),
    ];
    // Another process moved the row between the read and the write.
    (s as unknown as { writeIf: () => boolean }).writeIf = () => false;
    sentences.push(await refused(() => s.retryLater("racing")));
    sentences.push(await refused(() => s.retryTask("racing-2", { anthropic: { ...poll, ready: true } })));

    // "Tonight" with less than one hour left: the local hour core refuses it at, then the real refusal there.
    const today = new Date(now);
    const late = Array.from({ length: 48 }, (_, i) => new Date(today.getFullYear(), today.getMonth(), today.getDate(), Math.floor(i / 2), (i % 2) * 30 + 15)).find(
      (d) => {
        const r = resolvePostpone(store.get("task")!, { preset: "tonight" }, d, null);
        return !r.ok && r.reason !== "" && !r.reason.startsWith("already planned");
      },
    );
    expect(late).toBeDefined();
    vi.useFakeTimers({ toFake: ["Date"], now: late! });
    sentences.push(await refused(() => s.postponeTask("task", { preset: "tonight" })));
    vi.useRealTimers();

    expect(new Set(sentences).size).toBe(sentences.length);
    expectKnown(sentences);
  });

  it("the readiness notes core and the CLI write: the first tick and a sleep on the Mac or another computer", () => {
    const now = Date.now();
    const last = now - 70 * MIN;
    const slept = { lastTickAt: new Date(last).toISOString(), lastTickSleep: { boot_at: 1, slept_ms: 0, at: last } };
    const notes = [
      ...assessReadiness({ daemon: "loaded", lastTickAt: null, runners: null, pendingByProvider: {}, now: new Date(now) }).notes,
      ...assessReadiness({ daemon: "loaded", ...slept, sleepNow: { boot_at: 1, slept_ms: 65 * MIN, woke_at: now - 2 * MIN }, platform: "darwin", runners: null, pendingByProvider: {}, now: new Date(now) }).notes,
      ...assessReadiness({ daemon: "loaded", ...slept, sleepNow: { boot_at: 1, slept_ms: 65 * MIN }, platform: "linux", runners: null, pendingByProvider: {}, now: new Date(now) }).notes,
    ];
    expect(notes).toHaveLength(3);
    const r = { notes };
    expect(asExtension(() => shownReadiness(r)).notes).toEqual(notes);
  });
});
