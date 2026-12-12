/**
 * The Mac menu (redesign U37): `GET /api/view/menu` builds every line, act,
 * reason and question of the menu bar item's menu, so the app only draws.
 * Time is injected; nothing reads the wall clock.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assessReadiness, mockGridFeed, Scheduler, TaskStore, type Readiness, type TaskRecord } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { handleApi, type ApiContext } from "../src/ui/api.js";
import { ASKED, REASONS } from "../src/ui/views/actions.js";
import { lastWhen, nextWhen } from "../src/ui/views/jobs.js";
import { MENU, type MenuEntry } from "../src/ui/views/menu.js";
import { Formatter } from "../src/ui/views/words.js";
import { jobRecord, run } from "./fixtures/view-jobs.js";

const MIN = 60_000;
const HOUR_MS = 60 * MIN;
/** Sat 5 Dec 2026, 14:32 in Paris. */
const T0 = Date.parse("2026-12-05T13:32:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

const ready = (now: number): Readiness => assessReadiness({ daemon: "loaded", lastTickAt: iso(now - MIN), runners: null, pendingByProvider: {}, now: new Date(now) });
const off = (now: number): Readiness => assessReadiness({ daemon: "not_installed", lastTickAt: null, runners: null, pendingByProvider: {}, now: new Date(now) });

function task(id: string, extra: Partial<TaskRecord<unknown>> = {}): TaskRecord<unknown> {
  return {
    taskId: id,
    status: "scheduled",
    enqueuedAt: iso(T0 - 600 * MIN),
    scheduledFor: iso(T0 + 28 * MIN),
    region: "FR",
    title: `title ${id}`,
    bodyJson: JSON.stringify({ type: "provider_call", provider: "openai", model: "m", prompt: `p ${id}` }),
    ...extra,
  };
}

type Item = Extract<MenuEntry, { kind: "item" }>;

/** The item with `id` anywhere in `entries`. */
function find(entries: readonly MenuEntry[] | null, id: string): Item | undefined {
  for (const e of entries ?? []) {
    if (e.kind !== "item") continue;
    if (e.id === id) return e;
    const inner = find(e.items, id);
    if (inner) return inner;
  }
  return undefined;
}

/** One line per entry, nested by two spaces: `title / line [grey] (dot)`, headers as `# title`, separators as `--`. */
function outline(entries: readonly MenuEntry[], depth = 0): string[] {
  const pad = "  ".repeat(depth);
  return entries.flatMap((e) => {
    if (e.kind === "separator") return [`${pad}--`];
    if (e.kind === "header") return [`${pad}# ${e.title}`];
    const text = `${pad}${e.title}${e.line ? ` / ${e.line}` : ""}${e.enabled ? "" : " [grey]"}${e.dot ? " (dot)" : ""}`;
    return [text, ...(e.items ? outline(e.items, depth + 1) : [])];
  });
}

describe("GET /api/view/menu", () => {
  let dir: string;
  let store: TaskStore;
  let ctx: ApiContext;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-menu-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    ctx = {
      store,
      dbPath: join(dir, "queue.db"),
      feed: mockGridFeed(() => new Date(T0)),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "unknown",
      now: () => new Date(T0),
      readiness: async () => ready(T0),
      caller: "macos",
      jobSecretNames: () => [],
    };
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const view = async (c: ApiContext = ctx) => {
    const res = await handleApi(c, "GET", "/api/view/menu", new URLSearchParams("tz=Europe/Paris"));
    expect(res.status).toBe(200);
    return res.body as { items: MenuEntry[]; jobs: MenuEntry[]; tz: string; version: number };
  };

  it("an empty queue: no lines on top, and a Jobs submenu that says so and offers a new job", async () => {
    const body = await view();
    expect(body.items).toEqual([]);
    expect(outline(body.jobs)).toEqual(["No jobs [grey]", "New Job on Page…"]);
    expect(find(body.jobs, "jobs:new")!.act).toEqual({ open: "jobs/new" });
  });

  it("the needs-you lines: failures newest first, then late tasks, each with its acts; new results and the next run", async () => {
    store.upsert(task("f1", { status: "failed", error: "OpenAI: 401 invalid api key", completedAt: iso(T0 - 90 * MIN), scheduledFor: undefined }));
    store.upsert(task("late1", { scheduledFor: iso(T0 - 40 * MIN), title: "Summarize the standup notes" }));
    store.upsert(task("done1", { status: "completed", completedAt: iso(T0 - 10 * MIN), result: { text: "ok" } }));
    store.upsert(task("next1", { title: "Translate the onboarding guide into Polish" }));
    const body = await view();
    expect(outline(body.items)).toEqual([
      "2 need you (dot)",
      "  # Failed",
      expect.stringMatching(/^ {2}title f1 \/ failed 13:02 · .+ \(dot\)$/),
      "    Retry",
      "    Dismiss",
      "    --",
      "    Open on Page…",
      "  # Late",
      expect.stringMatching(/^ {2}Summarize the standup notes \/ due 13:52 · .+$/),
      "    Run Now",
      "    Move",
      ...outline(find(body.items, "late1:move")!.items!, 3),
      "    Cancel Task…",
      "    --",
      "    Open on Page…",
      "1 new result…",
      "Next run 15:00 / Translate the onboarding guide into Polish [grey]",
    ]);
    expect(find(body.items, "new-results")!.act).toEqual({ open: "journal" });
    expect(find(body.items, "f1:dismiss")!.act).toEqual({ send: { method: "POST", path: "/api/tasks/f1/read" } });
    expect(find(body.items, "f1:open")!.act).toEqual({ open: "agenda/task/f1" });
  });

  it("asks before Run now and Cancel, with the request to send; a Move preset sends its preset", async () => {
    store.upsert(task("late1", { scheduledFor: iso(T0 - 40 * MIN), title: "Summarize the standup notes" }));
    const body = await view();
    expect(find(body.items, "late1:run-now")!.act).toEqual({ send: { method: "POST", path: "/api/tasks/late1/run-now" }, confirm: ASKED.runNow });
    const cancel = find(body.items, "late1:cancel")!.act!;
    expect(cancel.send).toEqual({ method: "POST", path: "/api/tasks/late1/cancel", body: { waiting: true } });
    expect(cancel.confirm).toMatchObject({ title: "Cancel this task?", body: expect.stringContaining("“Summarize the standup notes” does not run."), keep: "Keep", go: "Yes, cancel" });
    const moves = find(body.items, "late1:move")!.items!;
    const preset = moves.find((e): e is Item => e.kind === "item" && e.enabled && !!e.act?.send)!;
    expect(preset.act!.send).toEqual({ method: "POST", path: "/api/tasks/late1/postpone", body: { preset: expect.any(String) } });
    expect(find(moves, "late1:move:pick")).toMatchObject({ title: "Pick a Time on Page…", act: { open: "agenda/task/late1" } });
  });

  it("every request an act carries is one the server takes as it is", async () => {
    store.upsert(task("f1", { status: "failed", error: "boom", completedAt: iso(T0 - 90 * MIN), scheduledFor: undefined }));
    store.upsert(task("f2", { status: "failed", error: "boom", completedAt: iso(T0 - 80 * MIN), scheduledFor: undefined }));
    store.upsert(task("late1", { scheduledFor: iso(T0 - 40 * MIN) }));
    store.upsert(task("late2", { scheduledFor: iso(T0 - 30 * MIN) }));
    store.upsert(task("late3", { scheduledFor: iso(T0 - 20 * MIN) }));
    const body = await view();
    const scheduler = new Scheduler({ dbPath: join(dir, "queue.db"), feed: mockGridFeed(), eager: false, signing: false });
    const writable: ApiContext = { ...ctx, scheduler };
    onTestFinished(() => scheduler.shutdown());
    for (const id of ["f1:dismiss", "f2:retry", "late1:run-now", "late2:cancel"]) {
      const send = find(body.items, id)!.act!.send!;
      const res = await handleApi(writable, send.method, send.path, new URLSearchParams(), send.body);
      expect([id, res.status < 300, res.status < 300 ? null : res.body]).toEqual([id, true, null]);
    }
    const preset = find(body.items, "late3:move")!.items!.find((e): e is Item => e.kind === "item" && e.enabled && !!e.act?.send)!;
    expect((await handleApi(writable, "POST", preset.act!.send!.path, new URLSearchParams(), preset.act!.send!.body)).status).toBeLessThan(300);
  });

  it("tasks will not run: the readiness line on top, and Run Now grey with the reason as its second line", async () => {
    store.upsert(task("late1", { scheduledFor: iso(T0 - 40 * MIN) }));
    const body = await view({ ...ctx, readiness: async () => off(T0) });
    expect(body.items[0]).toMatchObject({ id: "readiness", title: "Tasks will not run: start the background service", dot: "danger", act: { open: "agenda" } });
    expect(find(body.items, "late1:run-now")).toMatchObject({ enabled: false, line: REASONS.cannotRun, act: null });
  });

  it("a command task: Run Again asks first with its command; a job's failed run has Retry grey and the job's Run Now", async () => {
    store.upsert(task("c1", { status: "failed", error: "exit 1", completedAt: iso(T0 - 5 * MIN), scheduledFor: undefined, bodyJson: JSON.stringify({ type: "provider_call", provider: "command", model: "", prompt: "", command: { run: "make test" } }) }));
    store.upsert(run("cal~1", "cal", { status: "failed", error: "token expired", completedAt: iso(T0 - 60 * MIN) }));
    store.insertJob(jobRecord("cal", "Sync calendar", { lastTaskId: "cal~1", lastOutcome: "failed", consecutiveFailures: 1 }));
    const body = await view();
    const again = find(body.items, "c1:retry")!;
    expect(again.title).toBe("Run Again");
    expect(again.act!.confirm).toBeDefined();
    expect(find(body.items, "cal~1:retry")).toMatchObject({ enabled: false, line: expect.any(String) });
    expect(find(body.items, "cal~1:run-job-now")!.act).toMatchObject({ send: { method: "POST", path: "/api/jobs/cal/run-now" }, confirm: { title: "Run “Sync calendar” once more now?" } });
    expect(find(body.items, "cal~1:open-job")!.act).toEqual({ open: "jobs/cal" });
  });

  it("bounds the rows: the newest failures first, and a line for the rest", async () => {
    for (let i = 0; i < MENU.tasks + 2; i++) store.upsert(task(`f${i}`, { status: "failed", error: "boom", completedAt: iso(T0 - (i + 1) * MIN), scheduledFor: undefined }));
    const body = await view();
    const needs = find(body.items, "needs-you")!;
    expect(needs.title).toBe("12 need you");
    expect(needs.items!.filter((e) => e.kind === "item" && e.id.startsWith("task:")).length).toBe(MENU.tasks);
    expect(find(needs.items, "task:f0")).toBeDefined();
    expect(find(needs.items, "task:f11")).toBeUndefined();
    expect(find(needs.items, "needs-you:more")).toMatchObject({ title: "2 more on Page…", act: { open: "agenda" } });
  });

  it("Jobs: problem jobs first with a red dot, then the next ones; a running job's Run Now is grey with its reason", async () => {
    store.upsert(run("cal~1", "cal", { status: "failed", error: "token expired", completedAt: iso(T0 - 60 * MIN) }));
    store.upsert(run("cal~2", "cal", { scheduledFor: iso(T0 + 600 * MIN) }));
    store.insertJob(jobRecord("cal", "Sync calendar", { pendingTaskId: "cal~2", lastTaskId: "cal~1", lastOutcome: "failed", consecutiveFailures: 2 }));
    store.upsert(run("disk~9", "disk", { status: "running" }));
    store.recordEvent("disk~9", { kind: "dispatched", at: iso(T0 - 30 * MIN) } as never);
    store.insertJob(jobRecord("disk", "Disk check", { pendingTaskId: "disk~9" }));
    const body = await view();
    const lines = outline(body.jobs);
    expect(lines[0]).toBe("# Need you");
    expect(lines[1]).toMatch(/^Sync calendar \/ 2 runs failed · .+ \(dot\)$/);
    expect(lines).toContain("# Next");
    expect(lines.find((l) => l.startsWith("Disk check"))).toMatch(/^Disk check \/ running (since|now)/);
    expect(find(body.jobs, "job:disk:run-now")).toMatchObject({ enabled: false, line: REASONS.runRunning });
    expect(find(body.jobs, "job:disk:pause")!.act).toEqual({ send: { method: "POST", path: "/api/jobs/disk/pause" } });
    expect(find(body.jobs, "job:cal:last")).toMatchObject({ title: expect.stringMatching(/^Last run: failed/), enabled: false });
    expect(find(body.jobs, "job:cal:edit")!.act).toEqual({ open: "jobs/edit/cal" });
    expect(lines.slice(-2)).toEqual(["All 2 Jobs…", "New Job on Page…"]);
  });

  it("a caller that may not author jobs gets no New Job and no Edit", async () => {
    store.insertJob(jobRecord("cal", "Sync calendar"));
    const body = await view({ ...ctx, canAuthorJobs: false });
    expect(find(body.jobs, "jobs:new")).toBeUndefined();
    expect(find(body.jobs, "job:cal:edit")).toBeUndefined();
  });

  it("an extension token gets 403", async () => {
    expect((await handleApi({ ...ctx, caller: "extension", canReply: false }, "GET", "/api/view/menu", new URLSearchParams())).status).toBe(403);
  });
});

/**
 * The Mac app's menu fixtures (TidegapKit `MenuFixtures.swift`), from this
 * server: `TIDEGAP_MENU_FIXTURE_DIR=<dir>` writes each answer there.
 */
describe("GET /api/view/menu: the Mac app's fixtures", () => {
  const paris = (local: string) => Date.parse(`${local}+01:00`);
  let dir: string;
  let store: TaskStore;
  let ctx: ApiContext;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-menu-fx-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    ctx = {
      store,
      dbPath: join(dir, "queue.db"),
      feed: mockGridFeed(() => new Date(T0)),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "unknown",
      now: () => new Date(T0),
      readiness: async () => ready(T0),
      caller: "macos",
      jobSecretNames: () => [],
    };
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function answer(name: string, c: ApiContext = ctx): Promise<{ items: MenuEntry[]; jobs: MenuEntry[] }> {
    const res = await handleApi(c, "GET", "/api/view/menu", new URLSearchParams("tz=Europe/Paris"));
    expect(res.status).toBe(200);
    const out = process.env.TIDEGAP_MENU_FIXTURE_DIR;
    if (out) writeFileSync(join(out, `menu-${name}.json`), `${JSON.stringify(res.body, null, 2)}\n`);
    return res.body as { items: MenuEntry[]; jobs: MenuEntry[] };
  }

  /** The jobs of the `mac-menubar` mockup: two that need you, one running, two planned. */
  function seedJobs(): void {
    store.upsert(run("cal~1", "cal", { status: "failed", error: "command exited with code 1; stderr: calsync: token expired", completedAt: iso(paris("2026-12-05T05:12:00")) }));
    store.upsert(run("cal~2", "cal", { scheduledFor: iso(paris("2026-12-07T05:00:00")), deadline: iso(paris("2026-12-07T07:00:00")) }));
    store.insertJob(jobRecord("cal", "Sync calendar", { cadence: { kind: "weekdays" }, window: { start: "05:00", end: "07:00" }, template: { runner: "command", command: "calsync --quiet", secrets: [], cwd: "~" }, pendingTaskId: "cal~2", lastTaskId: "cal~1", lastOutcome: "failed", consecutiveFailures: 2 }));
    store.upsert(run("ip~1", "ip", { status: "failed", error: "Claude Code is not signed in on this Mac.", completedAt: iso(paris("2026-12-05T03:12:00")) }));
    store.insertJob(jobRecord("ip", "Inbox summary – personal", { status: "paused", pauseReason: "auto: Claude Code is not signed in on this Mac.", consecutiveFailures: 3, lastTaskId: "ip~1", lastOutcome: "failed" }));
    store.upsert(run("disk~8", "disk", { status: "completed", completedAt: iso(paris("2026-12-05T08:02:00")), result: { text: "ok" } }));
    store.upsert(run("disk~9", "disk", { status: "running" }));
    vi.useFakeTimers({ toFake: ["Date"], now: paris("2026-12-05T14:02:00") });
    store.recordEvent("disk~9", { kind: "dispatched" });
    vi.useRealTimers();
    store.insertJob(jobRecord("disk", "Disk check", { cadence: { kind: "hours", every: 6 }, window: undefined, template: { runner: "command", command: "df -h", secrets: [] }, pendingTaskId: "disk~9", lastTaskId: "disk~8", lastOutcome: "ok" }));
    store.upsert(run("night~1", "night", { status: "completed", completedAt: iso(paris("2026-12-05T03:00:00")), result: { text: "All green." } }));
    store.upsert(run("night~2", "night", { scheduledFor: iso(paris("2026-12-06T02:00:00")) }));
    store.insertJob(jobRecord("night", "Nightly report", { pendingTaskId: "night~2", lastTaskId: "night~1", lastOutcome: "ok" }));
    store.upsert(run("wd~1", "wd", { status: "completed", completedAt: iso(paris("2026-12-03T04:00:00")), result: { text: "Five quiet wins." } }));
    store.upsert(run("wd~2", "wd", { scheduledFor: iso(paris("2026-12-07T03:00:00")) }));
    store.insertJob(jobRecord("wd", "Weekly digest", { cadence: { kind: "weekly", days: ["mon", "thu"] }, pendingTaskId: "wd~2", lastTaskId: "wd~1", lastOutcome: "ok" }));
    // Seen already: the job lines still say what failed; the menu's count is the mockup's.
    for (const id of ["cal~1", "ip~1", "disk~8", "night~1", "wd~1"]) store.markRead(id, new Date(T0 - MIN));
  }

  /** The tasks of the mockup: a failure, a late task, 12 new results, the next run at 15:00. */
  function seedTasks(): void {
    store.upsert(task("tag-1", { status: "failed", title: "Tag new issues", error: "OpenAI: 429 rate limit", completedAt: iso(paris("2026-12-05T11:12:00")), scheduledFor: undefined }));
    store.upsert(task("standup", { title: "Summarize the standup notes", scheduledFor: iso(paris("2026-12-05T13:50:00")) }));
    for (let i = 1; i <= 12; i++) store.upsert(task(`res-${i}`, { status: "completed", title: `Result ${i}`, completedAt: iso(T0 - i * 20 * MIN), result: { text: "done" } }));
    store.upsert(task("polish", { title: "Translate the onboarding guide into Polish and keep the product names in English" }));
  }

  it("day (the mockup): tasks will not run, 2 need you, 12 new results, the next run, and Jobs with problem jobs first", async () => {
    seedTasks();
    seedJobs();
    const body = await answer("day", { ...ctx, readiness: async () => off(T0) });
    expect(outline(body.items).filter((l) => !l.startsWith(" "))).toEqual([
      "Tasks will not run: start the background service (dot)",
      "2 need you (dot)",
      "12 new results…",
      "Next run 15:00 / Translate the onboarding guide into Polish and keep the product names in English [grey]",
    ]);
    expect(outline(body.jobs).filter((l) => !l.startsWith(" "))).toEqual([
      "# Need you",
      "Sync calendar / 2 runs failed · next Mon 05:00 (dot)",
      "Inbox summary – personal / paused after 3 failures (dot)",
      "--",
      "# Next",
      "Disk check / running since 14:02",
      "Nightly report / next 02:00 · last ok 03:00",
      "Weekly digest / next Mon 03:00 · last ok Thu",
      "--",
      "All 5 Jobs…",
      "New Job on Page…",
    ]);
    expect(outline(find(body.jobs, "job:disk")!.items!)).toEqual(["Run Now / A run is running now [grey]", "Pause", "Last run: ok today 08:02 [grey]", "--", "Edit on Page…"]);
  });

  it("quiet: nothing needs you, the next run only", async () => {
    store.upsert(task("polish", { title: "Translate the onboarding guide into Polish" }));
    store.insertJob(jobRecord("night", "Nightly report"));
    const body = await answer("quiet");
    expect(outline(body.items)).toEqual(["Next run 15:00 / Translate the onboarding guide into Polish [grey]"]);
  });

  it("empty: no tasks and no jobs", async () => {
    const body = await answer("empty");
    expect(body.items).toEqual([]);
  });

  it("jobs12: 12 jobs, 2 failing: the failing ones first, at most 10, and All 12 Jobs…", async () => {
    for (let i = 1; i <= 12; i++) {
      const id = `j${String(i).padStart(2, "0")}`;
      const failing = i > 10;
      store.upsert(run(`${id}~1`, id, failing ? { status: "failed", error: "exit 1", completedAt: iso(T0 - i * HOUR_MS) } : { status: "completed", completedAt: iso(T0 - i * HOUR_MS), result: { text: "ok" } }));
      store.upsert(run(`${id}~2`, id, { scheduledFor: iso(T0 + i * HOUR_MS) }));
      store.insertJob(jobRecord(id, `Job ${i}`, { pendingTaskId: `${id}~2`, lastTaskId: `${id}~1`, lastOutcome: failing ? "failed" : "ok", consecutiveFailures: failing ? 1 : 0 }));
    }
    const body = await answer("jobs12");
    const titles = body.jobs.filter((e): e is Item => e.kind === "item" && e.id.startsWith("job:")).map((e) => e.title);
    expect(titles.slice(0, 2)).toEqual(["Job 11", "Job 12"]);
    expect(titles.length).toBe(MENU.jobs);
    expect(find(body.jobs, "jobs:all")!.title).toBe("All 12 Jobs…");
  });
});

describe("a job's one line: the short time form (design \"Jobs ▸\")", () => {
  // Sat 5 Dec 2026 14:32 in Paris.
  const fmt = new Formatter("Europe/Paris", new Date(T0));
  const day = 24 * 60 * MIN;

  it("the last run: the time today, the weekday within six days, else the short date", () => {
    expect(lastWhen(fmt, Date.parse("2026-12-05T02:00:00.000Z"))).toBe("03:00");
    expect(lastWhen(fmt, T0 - day)).toBe("Fri");
    expect(lastWhen(fmt, Date.parse("2026-12-03T03:00:00.000Z"))).toBe("Thu");
    expect(lastWhen(fmt, T0 - 6 * day)).toBe("Sun");
    expect(lastWhen(fmt, T0 - 7 * day)).toBe("28 Nov");
    expect(lastWhen(fmt, Date.parse("2025-12-30T12:00:00.000Z"))).toBe("30 Dec 2025");
  });

  it("the next run: the time alone within 24 hours, else the weekday or the date with the time", () => {
    expect(nextWhen(fmt, Date.parse("2026-12-06T01:00:00.000Z"), T0)).toBe("02:00");
    expect(nextWhen(fmt, T0 + day - MIN, T0)).toBe("14:31");
    expect(nextWhen(fmt, T0 + day, T0)).toBe("Sun 14:32");
    expect(nextWhen(fmt, Date.parse("2026-12-07T04:00:00.000Z"), T0)).toBe("Mon 05:00");
    expect(nextWhen(fmt, Date.parse("2026-12-14T04:00:00.000Z"), T0)).toBe("Mon 14 Dec 05:00");
  });
});

