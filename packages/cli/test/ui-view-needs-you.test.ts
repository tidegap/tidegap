/**
 * Needs you, the late rule and the badge (redesign U5): one count for the
 * page, the Mac menu bar and the extension badge, from `/api/summary` and
 * `GET /api/view/needs-you`. Time is injected; nothing reads the wall clock.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assessReadiness, mockGridFeed, TaskStore, type Readiness, type TaskRecord } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { handleApi, type ApiContext } from "../src/ui/api.js";
import { badgeOf, lateCauses, menuBarOf } from "../src/ui/views/needs-you.js";
import { startRun } from "./live-run.js";
import type { CleanWindow } from "../src/ui/summary.js";

const MIN = 60_000;
const BANNED = [/\btick/i, /dispatcher/i, /daemon/i, /ledger/i, /\bmcp\b/i, /quota reset/i, /enqueued/i, /task id/i];
/** Sat 5 Dec 2026, 14:08 in Paris. */
const T0 = Date.parse("2026-12-05T13:08:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

/** The background service runs and checked a minute ago. */
function ready(now: number): Readiness {
  return assessReadiness({ daemon: "loaded", lastTickAt: iso(now - MIN), runners: null, pendingByProvider: {}, now: new Date(now) });
}

/** The background service is not installed. */
function off(now: number): Readiness {
  return assessReadiness({ daemon: "not_installed", lastTickAt: null, runners: null, pendingByProvider: {}, now: new Date(now) });
}

function row(id: string, extra: Partial<TaskRecord<unknown>>): TaskRecord<unknown> {
  return {
    taskId: id,
    status: "scheduled",
    enqueuedAt: iso(T0 - 600 * MIN),
    region: "FR",
    title: `title ${id}`,
    bodyJson: JSON.stringify({ type: "provider_call", provider: "anthropic", model: "m", prompt: `p ${id}` }),
    ...extra,
  };
}

describe("needs you through the summary and the view", () => {
  let dir: string;
  let store: TaskStore;
  let now: number;
  let readiness: Readiness | undefined;
  let ctx: ApiContext;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-needs-you-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    now = T0;
    readiness = ready(T0);
    ctx = {
      store,
      dbPath: ":memory:",
      feed: mockGridFeed(() => new Date(now)),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "unknown",
      now: () => new Date(now),
      readiness: async () => readiness!,
    };
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const summary = async (query = "tz=Europe/Paris") => (await handleApi(ctx, "GET", "/api/summary", new URLSearchParams(query))).body as Record<string, any>;
  const view = async () => (await handleApi(ctx, "GET", "/api/view/needs-you", new URLSearchParams("tz=Europe/Paris"))).body as Record<string, any>;

  function failed(id: string, error: string, minutesAgo: number): void {
    store.upsert(row(id, { status: "failed", error, completedAt: iso(T0 - minutesAgo * MIN), scheduledFor: undefined }));
  }

  it("AE1: 2 unread failures, 1 late task and 12 unread results", async () => {
    failed("f1", "OpenAI refused the request: too many requests", 30);
    failed("f2", "OpenAI refused the request: too many requests", 20);
    store.upsert(row("late", { scheduledFor: iso(T0 - 30 * MIN) }));
    for (let i = 0; i < 12; i++) store.upsert(row(`c${i}`, { status: "completed", completedAt: iso(T0 - i * MIN), scheduledFor: undefined }));
    const body = await summary();
    expect(body.needs_you).toEqual({ count: 3, failed: 2, late: 1, new_results: 12 });
    expect(body.badge).toEqual({ text: "3", tone: "attention" });
    expect(body.tooltip[0]).toBe("Tidegap");
    expect(body.tooltip).toContain("3 need you · 12 new results · 1 waiting");
    // The new fields come after every older one, in this order.
    expect(Object.keys(body).slice(-6)).toEqual(["needs_you", "badge", "tooltip", "lines", "menu_bar", "notices"]);
    expect(body.menu_bar).toEqual({ text: "3", state: "needs_you", label: "Tidegap: 3 need you" });
    const v = await view();
    expect(v).toMatchObject({ count: 3, failed: 2, late: 1, new_results: 12, tz: "Europe/Paris", readiness_line: null });
    expect(v.failed_groups).toEqual([
      { cause: "OpenAI refused the request: too many requests", count: 2, task_ids: ["f2", "f1"], title: "title f2", line: "Same cause · 2 failed" },
    ]);
    expect(v.late_groups).toEqual([{ cause: "not_started", count: 1, task_ids: ["late"], line: "Late: not started at its time · oldest due 13:38" }]);
    expect(typeof v.version).toBe("number");
  });

  it("AE2: a reply sent at 14:06 is not late at 14:08; after two checks without a start it is late with its cause", async () => {
    store.upsert(row("reply", { scheduledFor: iso(T0 - 2 * MIN), notBefore: iso(T0 - 2 * MIN), parentTaskId: "c0" }));
    expect((await summary()).needs_you).toMatchObject({ late: 0, count: 0 });
    // Two checks of 5 minutes after 14:06 end at 14:16.
    now = T0 + 7 * MIN + 59_000;
    readiness = ready(now);
    expect((await summary()).needs_you.late).toBe(0);
    now = T0 + 8 * MIN;
    readiness = ready(now);
    expect((await summary()).needs_you.late).toBe(1);
    expect((await view()).late_groups[0]).toMatchObject({ cause: "not_started", task_ids: ["reply"] });
  });

  it("a Run now task 3 minutes after its press is not late", async () => {
    store.upsert(row("ran-now", { status: "queued", scheduledFor: iso(T0 - 3 * MIN), intensitySource: "expedited" }));
    expect((await summary()).needs_you.late).toBe(0);
  });

  it("with the service off every due task is late at once, with one cause; the badge is ! with the number", async () => {
    readiness = off(T0);
    store.upsert(row("a", { scheduledFor: iso(T0 - 1 * MIN) }));
    store.upsert(row("b", { scheduledFor: iso(T0 - 300 * MIN) }));
    store.upsert(row("later", { scheduledFor: iso(T0 + 60 * MIN) }));
    const body = await summary();
    expect(body.needs_you).toEqual({ count: 2, failed: 0, late: 2, new_results: 0 });
    expect(body.badge).toEqual({ text: "! 2", tone: "warn" });
    expect(body.tooltip[1]).toBe("Tasks will not run: the background service is off.");
    const v = await view();
    expect(v.readiness_line).toBe("Tasks will not run: the background service is off.");
    expect(v.late_groups).toEqual([{ cause: "cannot_run", count: 2, task_ids: ["b", "a"], line: "Late because tasks cannot run · oldest due 09:08" }]);
  });

  it("reads only rows planned by now, and finds the same late tasks as the full read", async () => {
    readiness = off(T0);
    const odd = ["", "soon", "2026-12-05", "2026-12-05T13:07:00", "2026-12-05T13:07:00+01:00", iso(T0), iso(T0 + 30_000), iso(T0 - 5 * MIN)];
    odd.forEach((at, i) => store.upsert(row(`s${i}`, { scheduledFor: at })));
    odd.forEach((at, i) => store.upsert(row(`q${i}`, { status: "queued", scheduledFor: at, notBefore: iso(T0 - MIN) })));
    store.upsert(row("none", { scheduledFor: undefined }));
    store.upsert(row("held", { scheduledFor: iso(T0 - 10 * MIN), notBefore: iso(T0 + 10 * MIN) }));
    const full = [...store.list({ status: "scheduled" }), ...store.list({ status: "queued" })];
    const expected = [...lateCauses(full, new Date(T0), readiness).keys()].sort();
    expect(expected.length).toBeGreaterThan(2);
    expect((await view()).late_groups.flatMap((g: { task_ids: string[] }) => g.task_ids).sort()).toEqual(expected);
  });

  it("a long run holds due tasks: they wait for it, by name", async () => {
    store.upsert(row("long", { status: "running", title: "Translate the guide" }));
    // The store stamps events with the wall clock: this one is written at the run's start.
    store["db"].prepare(`INSERT INTO task_events (task_id, at, kind, actor, details) VALUES (?, ?, 'dispatched', 'tick', '{}')`).run("long", iso(T0 - 95 * MIN));
    store.upsert(row("due", { scheduledFor: iso(T0 - 20 * MIN) }));
    const base = ready(T0);
    readiness = { ...base, ready: false, problems: [{ code: "long_run", message: "m", fix: "f", task_id: "long" }] };
    const v = await view();
    expect(v.readiness_line).toBe("“Translate the guide” has run for 95 min; due tasks wait until it ends.");
    expect(v.late_groups).toEqual([{ cause: "waits_for", count: 1, task_ids: ["due"], line: "Waits for “Translate the guide”, which has run for 95 min. Due tasks start when it ends." }]);
  });

  it("a wait for a run slot is late only past the deadline", async () => {
    store.upsert(row("run", { scheduledFor: iso(T0 - 90 * MIN) }));
    startRun(store, "run", { now: T0 });
    store.upsert(row("due", { scheduledFor: iso(T0 - 40 * MIN), deadline: iso(T0 + 60 * MIN) }));
    expect((await view()).late_groups).toEqual([]);
    store.upsert(row("due", { scheduledFor: iso(T0 - 40 * MIN), deadline: iso(T0 - MIN) }));
    expect((await view()).late_groups).toMatchObject([{ cause: "no_slot", count: 1, task_ids: ["due"] }]);
    expect((await view()).late_groups[0].line).toMatch(/run slot/);
  });

  it("a task held by its own earlier run is late with that cause", async () => {
    store.upsert(row("again", { scheduledFor: iso(T0 - 90 * MIN) }));
    startRun(store, "again", { now: T0 });
    store.upsert(row("again", { scheduledFor: iso(T0 - 40 * MIN), deadline: iso(T0 + 60 * MIN) }));
    expect((await view()).late_groups).toMatchObject([{ cause: "earlier_run", count: 1, task_ids: ["again"] }]);
  });

  it("asleep: a late task after the computer slept names the sleep", async () => {
    const base = ready(T0);
    readiness = { ...base, ticker: { ...base.ticker, slept_s: 1800 } };
    store.upsert(row("due", { scheduledFor: iso(T0 - 40 * MIN) }));
    expect(lateCauses(store.list({ status: "scheduled" }), new Date(T0), readiness).get("due")).toBe("asleep");
    expect((await view()).late_groups[0].line).toMatch(/^Late because the (Mac|computer) was off or asleep · oldest due 13:28$/);
  });

  it("while the background service's line waits for a check, time passed makes no task late; the summary has no warning", async () => {
    readiness = { ...ready(T0 - 40 * MIN), checking: "Checking whether the background service is running…" } as Readiness;
    store.upsert(row("due", { scheduledFor: iso(T0 - 40 * MIN) }));
    expect(lateCauses(store.list({ status: "scheduled" }), new Date(T0), readiness).size).toBe(0);
    const s = await summary();
    expect(s.needs_you.late).toBe(0);
    expect(s.badge.tone).not.toBe("warn");
    expect(s.menu_bar.state).not.toBe("cannot_run");
  });

  it("a failure opened or dismissed leaves the count", async () => {
    failed("f1", "boom", 10);
    failed("f2", "other", 5);
    expect((await summary()).needs_you).toMatchObject({ count: 2, failed: 2 });
    store.markRead("f1", new Date(T0));
    expect((await summary()).needs_you).toMatchObject({ count: 1, failed: 1 });
    expect((await view()).failed_groups.map((g: { task_ids: string[] }) => g.task_ids)).toEqual([["f2"]]);
  });

  it("groups only the newest 100 unread failures; the count stays exact and the rest are named", async () => {
    for (let i = 0; i < 130; i++) {
      store.upsert(row(`f${i}`, { status: "failed", error: `cause ${i % 2}`, enqueuedAt: iso(T0 - (200 - i) * MIN), completedAt: iso(T0 - (130 - i) * MIN), scheduledFor: undefined }));
    }
    const v = await view();
    expect(v).toMatchObject({ failed: 130, count: 130, failed_more: 30, failed_more_line: "30 older failures are not listed here." });
    const ids = v.failed_groups.flatMap((g: { task_ids: string[] }) => g.task_ids);
    expect(ids).toHaveLength(100);
    expect(ids).not.toContain("f29");
    expect(ids).toContain("f30");
    expect((await summary()).needs_you.failed).toBe(130);
    store.markRead("f129", new Date(T0));
    expect((await view()).failed_more).toBe(29);
  });

  it("no word R29 bans in the tooltip, the readiness line or the groups", async () => {
    readiness = off(T0);
    failed("f1", "boom", 10);
    store.upsert(row("a", { scheduledFor: iso(T0 - MIN) }));
    const text = JSON.stringify([(await summary()).tooltip, (await summary()).badge, await view()]);
    for (const word of BANNED) expect([word, word.test(text)]).toEqual([word, false]);
  });

  it("one late task reads 1 needs you", async () => {
    store.upsert(row("a", { scheduledFor: iso(T0 - 30 * MIN) }));
    expect((await summary()).tooltip).toContain("1 needs you · 1 waiting");
  });

  it("a failure in the new fields leaves them out and keeps the 0.32.0 answer", async () => {
    // A readiness without its problem list: the old fields carry it as they always did.
    readiness = { ...ready(T0), problems: undefined } as unknown as Readiness;
    const res = await handleApi(ctx, "GET", "/api/summary", new URLSearchParams());
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    for (const key of ["needs_you", "badge", "tooltip", "lines", "menu_bar"]) expect([key, key in body]).toEqual([key, false]);
    // The notices are built on their own, so they stay.
    expect(Object.keys(body).slice(-3)).toEqual(["region_source", "readiness", "notices"]);
  });

  it("a summary without readiness never adds the !", async () => {
    ctx.readiness = undefined;
    store.upsert(row("a", { scheduledFor: iso(T0 - 30 * MIN) }));
    expect((await summary()).badge).toEqual({ text: "1", tone: "attention" });
  });
});

describe("the Mac menu bar title", () => {
  it("! before the number when tasks will not run, the number, a dot while a task runs, else nothing", () => {
    expect(menuBarOf(2, false, 1)).toEqual({ text: "! 2", state: "cannot_run", label: "Tidegap: tasks will not run, 2 need you" });
    expect(menuBarOf(0, false, 0)).toEqual({ text: "!", state: "cannot_run", label: "Tidegap: tasks will not run" });
    expect(menuBarOf(1, true, 1)).toEqual({ text: "1", state: "needs_you", label: "Tidegap: 1 needs you" });
    expect(menuBarOf(120, true, 0)).toEqual({ text: "99+", state: "needs_you", label: "Tidegap: 120 need you" });
    expect(menuBarOf(0, true, 1)).toEqual({ text: "•", state: "runs", label: "Tidegap: a task runs" });
    expect(menuBarOf(0, true, 3)).toEqual({ text: "•", state: "runs", label: "Tidegap: 3 tasks run" });
    expect(menuBarOf(0, true, 0)).toEqual({ text: "", state: "quiet", label: "Tidegap: nothing needs you" });
  });

  it("a summary without readiness never adds the !", () => {
    expect(menuBarOf(0, undefined, 0).state).toBe("quiet");
    expect(menuBarOf(2, undefined, 0).text).toBe("2");
  });
});

describe("the badge", () => {
  const now = new Date(T0);
  const window = (startMin: number, isNow = false): CleanWindow => ({
    start: iso(T0 + startMin * MIN),
    end: iso(T0 + (startMin + 120) * MIN),
    band: "clean",
    g: 90,
    now: isNow,
    fallback: false,
  });

  it("the number for 1, 99 and 100; else now, else the time to the next window, else empty", () => {
    expect(badgeOf(1, true, null, now)).toEqual({ text: "1", tone: "attention" });
    expect(badgeOf(99, true, null, now)).toEqual({ text: "99", tone: "attention" });
    expect(badgeOf(100, true, null, now)).toEqual({ text: "99+", tone: "attention" });
    expect(badgeOf(0, true, window(-30, true), now)).toEqual({ text: "now", tone: "clean" });
    expect(badgeOf(0, true, window(45), now)).toEqual({ text: "45m", tone: "none" });
    expect(badgeOf(0, true, window(5 * 60 + 10), now)).toEqual({ text: "5h", tone: "none" });
    expect(badgeOf(0, true, null, now)).toEqual({ text: "", tone: "none" });
  });

  it("minutes up to 59, whole hours from 60", () => {
    expect(badgeOf(0, true, window(59), now).text).toBe("59m");
    expect(badgeOf(0, true, window(60), now).text).toBe("1h");
    expect(badgeOf(0, true, window(119), now).text).toBe("1h");
    expect(badgeOf(0, true, window(0.2), now).text).toBe("1m");
  });

  it("not ready: ! alone, or with the number", () => {
    expect(badgeOf(0, false, window(-30, true), now)).toEqual({ text: "!", tone: "warn" });
    expect(badgeOf(2, false, null, now)).toEqual({ text: "! 2", tone: "warn" });
    expect(badgeOf(100, false, null, now)).toEqual({ text: "! 99+", tone: "warn" });
  });
});
