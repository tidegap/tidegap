/**
 * The browser extension gets no title Tidegap cut from a prompt or a command
 * (title-source U4). For an extension caller every task or job title whose
 * stored source is not exactly `typed` is the server's words (`Claude Code
 * task`, `Claude Code job`, `Task`); a typed title is as before. The page,
 * the Mac app and a direct call with no scope (CLI, MCP) get today's values.
 * The mark is per request: two requests in flight each get their own answer.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assessReadiness, DEFAULT_JOB_CAPS, mockGridFeed, Scheduler, TaskStore, type JobRecord, type Readiness, type TaskRecord } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { taskSummary } from "../src/commands/queue.js";
import { handleApi, type ApiContext } from "../src/ui/api.js";
import { ClientRegistry } from "../src/ui/clients.js";
import { startUiServer, type UiServer } from "../src/ui/server.js";
import { asExtension, shownJobTitle, shownTaskTitle } from "../src/ui/titles.js";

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
