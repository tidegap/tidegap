/**
 * `GET /api/view/status`: "Will tasks run?" worded on the server (one
 * status, one banner, one dialog with the fixes in order). Time is injected;
 * nothing reads the wall clock, nothing starts a process.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assessReadiness, DEFAULT_JOB_CAPS, LAST_TICK_META_KEY, mockGridFeed, runWaits, TaskStore, TICK_RUNNERS_META_KEY, TICK_SLEEP_META_KEY, type Readiness, type ReadinessFacts, type TaskRecord } from "@tidegap/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { handleApi, type ApiContext, type ReadinessRead } from "../src/ui/api.js";
import { DispatcherControl } from "../src/ui/dispatcher.js";
import { QA_TEST_MODE_LINE } from "../src/ui/qa-service-manager.js";
import { cachedReadiness, READINESS_CACHE_MS, startUiServer, type CachedReadiness, type UiServer } from "../src/ui/server.js";
import { startRun } from "./live-run.js";
import { ServiceInstaller } from "../src/ui/service-install.js";

const MIN = 60_000;
const BANNED = [/\btick/i, /dispatcher/i, /daemon/i, /ledger/i, /\bmcp\b/i, /quota reset/i, /enqueued/i, /task id/i];
/** Sat 5 Dec 2026, 14:08 in Paris. */
const T0 = Date.parse("2026-12-05T13:08:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const MACHINE = process.platform === "darwin" ? "Mac" : "computer";

function assess(facts: Partial<ReadinessFacts>): Readiness {
  return assessReadiness({ daemon: "loaded", lastTickAt: iso(T0 - 2 * MIN), runners: null, pendingByProvider: {}, now: new Date(T0), ...facts });
}

function row(id: string, extra: Partial<TaskRecord<unknown>> = {}): TaskRecord<unknown> {
  return {
    taskId: id,
    status: "scheduled",
    enqueuedAt: iso(T0 - 600 * MIN),
    scheduledFor: iso(T0 + 60 * MIN),
    region: "FR",
    title: `title ${id}`,
    bodyJson: JSON.stringify({ type: "provider_call", provider: "gemini", model: "m", prompt: `p ${id}` }),
    ...extra,
  };
}

/** Every string of an answer a person reads: the copy chips' values, Details (commands and paths may name anything) and the problem codes left out. */
function visible(body: Record<string, any>): string {
  const strip = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(strip) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== "value" && k !== "details" && k !== "code").map(([k, x]) => [k, strip(x)])) : v;
  return JSON.stringify(strip(body));
}

describe("the status view", () => {
  let dir: string;
  let store: TaskStore;
  let readiness: Readiness | undefined;
  let ctx: ApiContext;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-status-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    readiness = assess({});
    const now = () => new Date(T0);
    ctx = {
      store,
      dbPath: join(dir, "queue.db"),
      feed: mockGridFeed(now),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "not_installed",
      now,
      readiness: async () => readiness!,
      dispatcher: new DispatcherControl(store, { launcher: ["tidegap"], dbPath: join(dir, "queue.db"), daemonStatus: () => "not_installed", spawn: () => 4242, isAlive: () => false, logDir: dir, now }),
      serviceInstall: new ServiceInstaller({ launcher: ["tidegap"], dbPath: join(dir, "queue.db"), install: { platform: "macos" }, now }),
    };
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const view = async () => (await handleApi(ctx, "GET", "/api/view/status", new URLSearchParams("tz=Europe/Paris"))).body as Record<string, any>;

  it("the background service runs: tasks run, no banner, the dialog says yes", async () => {
    const v = await view();
    expect(v).toMatchObject({ state: "run", tone: "ok", title: "Tasks run", line: "Checked 2 min ago", banner: null, tz: "Europe/Paris", install: null, can_open_settings: true, as_of: "14:08" });
    expect(typeof v.version).toBe("number");
    expect(v.dialog).toMatchObject({ title: "Will tasks run? Yes.", line: "Last check 2 minutes ago; the next in 3 minutes.", problems: [] });
    expect(v.dialog.details.map((d: { label: string }) => d.label)).toEqual(["Last check", "Checks", "Started from this page", "Log file", "Data file"]);
    expect(v.dialog.details[0].value).toBe("2 min ago (14:06)");
    expect(v.dialog.details[1].value).toBe("every 5 minutes");
    expect(v.dialog.details[2].value).toBe("no");
  });

  it("the QA fake service manager is loud: every status answer says test mode; a normal server's answers have no such field", async () => {
    expect("test_mode" in (await view())).toBe(false);
    const api = async () => (await handleApi(ctx, "GET", "/api/status", new URLSearchParams())).body as Record<string, unknown>;
    expect("test_mode" in (await api())).toBe(false);
    ctx.testMode = QA_TEST_MODE_LINE;
    expect((await view()).test_mode).toBe(QA_TEST_MODE_LINE);
    expect((await api()).test_mode).toBe(QA_TEST_MODE_LINE);
  });

  it("the page and the Mac window may open Settings; the answer ends with its time in the caller's zone", async () => {
    for (const caller of ["page", "macos"] as const) {
      ctx.caller = caller;
      expect((await view()).can_open_settings).toBe(true);
    }
    const tokyo = (await handleApi(ctx, "GET", "/api/view/status", new URLSearchParams("tz=Asia/Tokyo"))).body as Record<string, unknown>;
    expect(Object.keys(tokyo).at(-1)).toBe("as_of");
    expect(tokyo.as_of).toBe("22:08");
  });

  it("the background service's line waits for a check: no OK and no failure, no banner; the dialog says checking", async () => {
    const base = assess({ daemon: "installed", lastTickAt: null });
    readiness = { ...base, notes: [], checking: "Checking whether the background service is running…" } as Readiness;
    const v = await view();
    expect(v).toMatchObject({ state: "checking", tone: "checking", title: "Will tasks run?", line: "Checking the background service…", banner: null });
    expect(v.dialog).toMatchObject({ title: "Will tasks run?", line: "Checking whether the background service is running… This updates by itself when it answers.", problems: [], notes: [] });
  });

  it("a check in flight beside another problem: that problem is shown, and the checking line is a note", async () => {
    const base = assess({ runners: { providers: [], unknown: [], source: "snapshot" }, pendingByProvider: { gemini: 2 } });
    readiness = { ...base, checking: "Checking whether the background service is running…" } as Readiness;
    const v = await view();
    expect(v.state).toBe("may_not_run");
    expect(v.dialog.problems.map((p: { code: string }) => p.code)).toEqual(["no_runner"]);
    expect(v.dialog.notes).toContain("Checking whether the background service is running…");
  });

  it("a runner fact adds that every runner is ready", async () => {
    readiness = assess({ runners: { providers: ["gemini"], unknown: [], source: "snapshot" } });
    expect((await view()).dialog.line).toBe("Last check 2 minutes ago; the next in 3 minutes. Every runner your waiting tasks need is ready.");
  });

  it("the service is off: will not run, one banner with Start it, the dialog with both fixes and the command", async () => {
    readiness = assess({ daemon: "not_installed", lastTickAt: null });
    for (let i = 0; i < 23; i++) store.upsert(row(`w${i}`));
    const v = await view();
    expect(v).toMatchObject({ state: "will_not_run", tone: "warn", title: "Tasks will not run", line: "Background service is off" });
    expect(v.banner).toEqual({
      title: `Tasks will not run: Tidegap's background service is not running on this ${MACHINE}.`,
      body: `23 waiting tasks wait for it. Start it here; it runs until the ${MACHINE} restarts.`,
      fixes: [{ kind: "start", label: "Start it", state: { allowed: true } }],
      why: "Why?",
    });
    expect(v.dialog.title).toBe("Will tasks run? No.");
    expect(v.dialog.line).toBe("1 problem stops 23 waiting tasks.");
    expect(v.dialog.problems).toEqual([
      {
        code: "no_daemon",
        tone: "danger",
        text: `Tidegap's background service is not running on this ${MACHINE}.`,
        hint: `Nothing starts until it runs. Start it here; it runs until the ${MACHINE} restarts.`,
        fixes: [
          { kind: "start", label: "Start it", state: { allowed: true } },
          { kind: "install", label: `Start it with the ${MACHINE}`, state: { allowed: true } },
          { kind: "copy", label: "Copy", lead: `To start it with the ${MACHINE}, run this once in a terminal:`, value: "tidegap install" },
        ],
      },
    ]);
  });

  it("names the jobs that wait for the service", async () => {
    readiness = assess({ daemon: "not_installed", lastTickAt: null });
    store.upsert(row("w1"));
    store.insertJob({
      jobId: "job-1",
      title: "Nightly report",
      status: "active",
      cadence: { kind: "daily" },
      timeZone: "Europe/Paris",
      template: { runner: "prompt", prompt: "p", provider: "claude-code", tools: "files" },
      caps: { ...DEFAULT_JOB_CAPS },
      notify: "every_run",
      originHost: "cli",
      createdAt: iso(T0),
      updatedAt: iso(T0),
      revision: 1,
      nextSeq: 1,
      consecutiveFailures: 0,
      retryUsed: 0,
    });
    const v = await view();
    expect(v.banner.body).toMatch(/^1 waiting task and 1 job wait for it\./);
  });

  it("a stale check: may not run, the last check in words, the command to see why", async () => {
    readiness = assess({ lastTickAt: iso(T0 - 42 * MIN) });
    const v = await view();
    expect(v).toMatchObject({ state: "may_not_run", tone: "attention", title: "Tasks may not run", line: "Last check 42 min ago" });
    expect(v.banner.title).toBe("Tasks may not run: the last check was 42 minutes ago.");
    expect(v.dialog.problems[0]).toMatchObject({
      code: "daemon_stale",
      tone: "warn",
      text: "Tasks may not run: the last check was 42 minutes ago.",
      hint: "It is set up but has not checked since.",
    });
    expect(v.dialog.problems[0].fixes.map((f: { kind: string }) => f.kind)).toEqual(["start", "copy"]);
    expect(v.dialog.problems[0].fixes[1].value).toBe("tidegap tick --once");
  });

  it("a missing Gemini key stops only those tasks: may not run (amber), the sentence, the key and the file to copy", async () => {
    for (let i = 0; i < 3; i++) store.upsert(row(`g${i}`));
    readiness = assess({ runners: { providers: ["anthropic"], unknown: [], source: "snapshot" }, pendingByProvider: { gemini: 3 } });
    const v = await view();
    expect(v).toMatchObject({ state: "may_not_run", tone: "attention", title: "Tasks may not run", line: "3 Gemini tasks cannot start" });
    expect(v.dialog.problems).toEqual([
      {
        code: "no_runner",
        tone: "warn",
        text: "3 Gemini tasks cannot start: there is no Gemini key.",
        hint: "Add GEMINI_API_KEY to Tidegap's key file; they start at their hour after that.",
        fixes: [{ kind: "copy", label: "Copy path", value: expect.stringMatching(/\.config\/tidegap\/env$/) }],
      },
    ]);
    expect(v.banner).toMatchObject({ title: "3 Gemini tasks cannot start: there is no Gemini key.", fixes: [] });
  });

  it("Cancel it… on a long run asks the task's own Cancel question: a series goes on, a job makes its next run", async () => {
    for (const [id, extra, title, after] of [
      ["series", { repeat: "daily", seriesId: "s" }, "Cancel this task?", " Its series goes on: the next run is planned as usual."],
      ["run", { jobId: "job-1" }, "Cancel this run?", " The job makes its next run by itself."],
    ] as const) {
      store.upsert(row(id, { status: "running", title: "Nightly report", ...extra }));
      readiness = assess({ oldestRun: { taskId: id, startedAt: iso(T0 - 95 * MIN) } });
      const fix = (await view()).dialog.problems[0].fixes.find((f: { kind: string }) => f.kind === "cancel_task");
      expect(fix.confirm).toEqual({ title, body: `“Nightly report” is running now. Its run is stopped and does not start again.${after}`, keep: "Keep", go: "Yes, cancel" });
    }
  });

  it("a long run holds the due tasks: its title, Open task and Cancel it", async () => {
    store.upsert(row("long", { status: "running", title: "Refactor the date helpers" }));
    store["db"].prepare(`INSERT INTO task_events (task_id, at, kind, actor, details) VALUES (?, ?, 'dispatched', 'tick', '{}')`).run("long", iso(T0 - 95 * MIN));
    readiness = assess({ oldestRun: { taskId: "long", startedAt: iso(T0 - 95 * MIN) } });
    const v = await view();
    expect(v).toMatchObject({ state: "may_not_run", line: "Waits for “Refactor the date helpers”" });
    expect(v.dialog.problems[0]).toEqual({
      code: "long_run",
      tone: "warn",
      text: "“Refactor the date helpers” has run for 95 minutes; due tasks wait until it ends.",
      hint: null,
      fixes: [
        { kind: "open_task", label: "Open task", task_id: "long" },
        {
          kind: "cancel_task",
          label: "Cancel it…",
          task_id: "long",
          confirm: {
            title: "Cancel this task?",
            body: "“Refactor the date helpers” is running now. Its run is stopped and does not start again.",
            keep: "Keep",
            go: "Yes, cancel",
          },
        },
      ],
    });
    expect(v.banner).toMatchObject({ title: "Tasks may not run: “Refactor the date helpers” has run for 95 minutes.", body: "Due tasks start when it ends." });
  });

  it("no run slot for a task past its deadline: the run in the way by its title, Open task and Cancel it, and no waiting time", async () => {
    store.upsert(row("old", { title: "Refactor the date helpers", scheduledFor: iso(T0 - 95 * MIN) }));
    store.upsert(row("due", { scheduledFor: iso(T0 - 20 * MIN), deadline: iso(T0 - MIN) }));
    startRun(store, "old", { now: T0 });
    readiness = assess({ waits: runWaits(store, { now: new Date(T0) }) });
    const v = await view();
    expect(v.line).toBe("1 late task waits for a run slot");
    expect(v.dialog.problems).toHaveLength(1);
    expect(v.dialog.problems[0]).toMatchObject({ code: "slots_full", fixes: [{ kind: "open_task", task_id: "old" }, { kind: "cancel_task", task_id: "old" }] });
    expect(v.dialog.problems[0].hint).toContain("“Refactor the date helpers”");
    expect(visible(v)).not.toMatch(/start(s)? (in|within) \d/);
  });

  it("a due task that waits before its deadline is a note, not a problem", async () => {
    store.upsert(row("old", { scheduledFor: iso(T0 - 95 * MIN) }));
    store.upsert(row("due", { scheduledFor: iso(T0 - 20 * MIN), deadline: iso(T0 + 60 * MIN) }));
    startRun(store, "old", { now: T0 });
    readiness = assess({ waits: runWaits(store, { now: new Date(T0) }) });
    const v = await view();
    expect(v.state).toBe("run");
    expect(v.dialog.problems).toEqual([]);
    expect(v.dialog.notes.join(" ")).toContain("1 due task waits for a run slot: 1 of 1 in use");
  });

  it("several problems: in order, and the dialog says to fix them in this order", async () => {
    for (let i = 0; i < 2; i++) store.upsert(row(`g${i}`));
    readiness = assess({ daemon: "not_installed", lastTickAt: null, runners: { providers: [], unknown: [], source: "probe" }, pendingByProvider: { gemini: 2 } });
    const v = await view();
    expect(v.dialog.line).toBe("2 problems stop 2 waiting tasks. Fix them in this order.");
    // One problem that stops every task makes the whole status red.
    expect([v.state, v.tone, v.title]).toEqual(["will_not_run", "warn", "Tasks will not run"]);
    expect(v.dialog.problems.map((p: { code: string; tone: string }) => [p.code, p.tone])).toEqual([
      ["no_daemon", "danger"],
      ["no_runner", "warn"],
    ]);
  });

  it("Start it is grey with its reason while a service started here runs", async () => {
    readiness = assess({ daemon: "not_installed", lastTickAt: null });
    store.setMeta("ui_dispatcher", JSON.stringify({ pid: 4242, log: join(dir, "tick-ui.log"), started_at: iso(T0 - MIN) }));
    ctx.dispatcher = new DispatcherControl(store, { launcher: ["tidegap"], dbPath: ctx.dbPath, daemonStatus: () => "not_installed", isAlive: () => true, now: () => new Date(T0) });
    const v = await view();
    expect(v.dialog.problems[0].fixes[0]).toEqual({ kind: "start", label: "Start it", state: { allowed: false, reason: "Started from this page; it runs now." } });
    expect(v.dialog.details.find((d: { label: string }) => d.label === "Started from this page").value).toBe("yes, running now");
  });

  it("no install button where no service manager can start it", async () => {
    readiness = assess({ daemon: "not_installed", lastTickAt: null });
    ctx.serviceInstall = new ServiceInstaller({ launcher: ["tidegap"], dbPath: ctx.dbPath, install: { platform: "windows" } });
    expect((await view()).dialog.problems[0].fixes.map((f: { kind: string }) => f.kind)).toEqual(["start", "copy"]);
  });

  it("a failed readiness read: an unknown state, never a 5xx", async () => {
    ctx.readiness = async () => {
      throw new Error("boom /private/path");
    };
    const v = await view();
    expect(v).toMatchObject({ state: "unknown", title: "Will tasks run?", line: "Could not check", banner: null });
    expect(JSON.stringify(v)).not.toContain("/private/path");
  });

  it("readiness.line, the agent-facing sentence, is unchanged", async () => {
    readiness = assess({ daemon: "not_installed", lastTickAt: null });
    const status = (await handleApi(ctx, "GET", "/api/status", new URLSearchParams())).body as Record<string, any>;
    expect(status.readiness.line).toBe("Tasks will not run: no tick daemon. Run `tidegap install`.");
  });

  it("no word R29 bans in any state, outside the copy chips and Details", async () => {
    for (let i = 0; i < 3; i++) store.upsert(row(`g${i}`));
    store.upsert(row("long", { status: "running" }));
    const states: Readiness[] = [
      assess({}),
      assess({ daemon: "not_installed", lastTickAt: null }),
      assess({ daemon: "installed_not_loaded", lastTickAt: null }),
      assess({ lastTickAt: iso(T0 - 42 * MIN), daemonLastExit: 1 }),
      assess({ daemon: "installed", lastTickAt: iso(T0 - 42 * MIN) }),
      assess({ oldestRun: { taskId: "long", startedAt: iso(T0 - 95 * MIN) } }),
      assess({ runners: { providers: [], unknown: [], source: "snapshot" }, pendingByProvider: { gemini: 3, command: 1, anthropic: 1, "claude-code": 1, ollama: 1, openai: 1 } }),
    ];
    for (const r of states) {
      readiness = r;
      const text = visible(await view());
      for (const word of BANNED) expect([r.problems[0]?.code, word, word.test(text)]).toEqual([r.problems[0]?.code, word, false]);
    }
  });
});

describe("the readiness read shared by the summary and the status view", () => {
  let dir: string;
  let store: TaskStore;
  let reads: ReadinessRead[];
  let now: number;
  let fail: boolean;
  let ledgerError: boolean;
  let get: CachedReadiness;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-readiness-cache-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    reads = [];
    now = T0;
    fail = false;
    ledgerError = false;
    get = cachedReadiness(
      async (read) => {
        reads.push(read);
        if (fail) throw new Error("busy");
        if (ledgerError) read.onLedgerError?.();
        return assess({});
      },
      store,
      () => now,
    );
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("the window is 30 s", () => {
    expect(READINESS_CACHE_MS).toBe(30_000);
  });

  it("reads once while nothing moved, for at most 30 s; concurrent misses share the read", async () => {
    await Promise.all([get(), get(), get()]);
    expect(reads).toHaveLength(1);
    now = T0 + READINESS_CACHE_MS - 1;
    await get();
    expect(reads).toHaveLength(1);
    now = T0 + READINESS_CACHE_MS;
    await get();
    expect(reads).toHaveLength(2);
  });

  it("a clock set back reads again", async () => {
    await get();
    now = T0 - 1;
    await get();
    expect(reads).toHaveLength(2);
  });

  it("a task written by any process is never served from an older read", async () => {
    await get();
    const other = new TaskStore({ dbPath: join(dir, "queue.db") });
    other.upsert(row("new"));
    other.close();
    await get();
    expect(reads).toHaveLength(2);
  });

  it("each meta value a check writes is read again at once", async () => {
    await get();
    for (const [i, key] of [LAST_TICK_META_KEY, TICK_RUNNERS_META_KEY, TICK_SLEEP_META_KEY].entries()) {
      store.setMeta(key, `v${i}`);
      await get();
      expect([key, reads.length]).toEqual([key, i + 2]);
    }
    await get();
    expect(reads).toHaveLength(4);
  });

  it("forget: the next read reads again and probes anew, once", async () => {
    await get();
    get.forget();
    await get();
    await get();
    const any = expect.any(Function);
    expect(reads).toEqual([
      { runs: expect.anything(), onLedgerError: any, onCheckDone: any },
      { runs: expect.anything(), fresh: true, onLedgerError: any, onCheckDone: any },
    ]);
  });

  it("a background service check that ends drops the kept answer: the next read reads again", async () => {
    await get();
    await get();
    expect(reads).toHaveLength(1);
    reads[0]!.onCheckDone!();
    await get();
    expect(reads).toHaveLength(2);
  });

  it("a failed read is not kept", async () => {
    fail = true;
    await expect(get()).rejects.toThrow("busy");
    fail = false;
    await get();
    expect(reads).toHaveLength(2);
  });

  it("an answer read without the ledger is not kept", async () => {
    ledgerError = true;
    await get();
    ledgerError = false;
    await get();
    await get();
    expect(reads).toHaveLength(2);
  });
});

describe("the server's readiness read", () => {
  const TOKEN = "readiness-cache-page-token-0123456789";
  let dir: string;
  let ui: UiServer;
  let reads: ReadinessRead[];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-readiness-srv-"));
    const assetDir = join(dir, "ui");
    mkdirSync(assetDir);
    writeFileSync(join(assetDir, "index.html"), "<!doctype html><title>tidegap</title>");
    reads = [];
    const installer = new ServiceInstaller({ launcher: ["tidegap"], dbPath: join(dir, "queue.db"), install: { platform: "windows" } });
    ui = await startUiServer({
      token: TOKEN,
      port: 0,
      dbPath: join(dir, "queue.db"),
      stateDir: dir,
      assetDir,
      feed: mockGridFeed(),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "unknown",
      readiness: async (read) => {
        reads.push(read ?? {});
        return assess({});
      },
      serviceInstall: installer,
    });
  });
  afterAll(async () => {
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = (path: string, method = "GET") => fetch(`${ui.url}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}` } });

  it("one page refresh (summary, status, needs-you) reads readiness once; an install click makes the next read probe anew", async () => {
    for (const path of ["api/summary", "api/view/status", "api/view/needs-you", "api/status"]) expect([path, (await call(path)).status]).toEqual([path, 200]);
    expect(reads).toHaveLength(1);
    await call("api/service/install", "POST");
    await call("api/view/status");
    expect(reads).toHaveLength(2);
    expect(reads[1]).toMatchObject({ fresh: true });
  });
});
