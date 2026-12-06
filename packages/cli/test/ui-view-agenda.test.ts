/**
 * The Agenda view (redesign U16): `GET /api/view/agenda` answers the whole
 * Agenda ready to draw, and pages each group by cursor. Time is injected:
 * the shot clock's Sat 5 Dec 2026 11:40 in Paris, a midnight and a DST day.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { assessReadiness, DEFAULT_JOB_CAPS, mockGridFeed, TaskStore, type JobRecord, type Readiness, type TaskRecord } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { handleApi, type ApiContext } from "../src/ui/api.js";

interface RawDb {
  exec(sql: string): void;
  prepare(sql: string): { run(...a: unknown[]): unknown };
  close(): void;
}

/** A raw connection for rows the store does not write (an event's time): node:sqlite, else better-sqlite3 (Node 20). */
function openRawDb(path: string): RawDb {
  try {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (p: string) => RawDb };
    return new DatabaseSync(path);
  } catch {
    const core = join(dirname(fileURLToPath(import.meta.url)), "../../core-ts/package.json");
    const Database = createRequire(core)("better-sqlite3") as new (p: string) => RawDb;
    return new Database(path);
  }
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const BANNED = [/\btick/i, /dispatcher/i, /daemon/i, /ledger/i, /\bmcp\b/i, /quota reset/i, /enqueued/i, /task id/i, /\bnull\b/, /\bundefined\b/, /NaN/];
/** Sat 5 Dec 2026, 11:40 in Paris: the shot clock. */
const T0 = Date.parse("2026-12-05T11:40:00+01:00");
const iso = (ms: number) => new Date(ms).toISOString();
const paris = (local: string) => Date.parse(`${local}+01:00`);

function ready(now: number): Readiness {
  return assessReadiness({ daemon: "loaded", lastTickAt: iso(now - MIN), runners: null, pendingByProvider: {}, now: new Date(now) });
}

function row(id: string, extra: Partial<TaskRecord<unknown>> = {}): TaskRecord<unknown> {
  return {
    taskId: id,
    status: "scheduled",
    enqueuedAt: iso(T0 - 10 * HOUR),
    region: "FR",
    title: `Task ${id}`,
    deadline: iso(T0 + 2 * DAY),
    bodyJson: JSON.stringify({ type: "provider_call", provider: "anthropic", model: "claude-sonnet-4-6", prompt: `p ${id}` }),
    ...extra,
  };
}

/** Every string in an answer, keys excluded. */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === "object") Object.entries(v).forEach(([k, x]) => (k === "cursor" || k === "task_id" || k === "ids" || k === "group" || k === "id" || k === "at" || k === "copy" ? undefined : strings(x, out)));
  return out;
}

describe("GET /api/view/agenda", () => {
  let dir: string;
  let store: TaskStore;
  let now: number;
  let ctx: ApiContext;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-agenda-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    now = T0;
    ctx = {
      store,
      dbPath: join(dir, "queue.db"),
      feed: mockGridFeed(() => new Date(now)),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "unknown",
      now: () => new Date(now),
      readiness: async () => ready(now),
      caller: "page",
    };
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const get = async (query = "") => handleApi(ctx, "GET", "/api/view/agenda", new URLSearchParams(`tz=Europe/Paris${query}`));
  const view = async (query = "") => (await get(query)).body as Record<string, any>;
  const group = (body: Record<string, any>, id: string) => (body.groups as any[]).find((g) => g.id === id);
  const items = (g: any) => (g.sections as any[]).flatMap((s) => s.items);

  it("fresh: nothing waiting, the three first steps, no groups", async () => {
    const body = await view();
    expect(body.sub).toBe("Nothing waiting");
    expect(body.groups).toEqual([]);
    expect(body.empty.title).toBe("Nothing waiting.");
    expect(body.empty.steps.map((s: any) => s.title)).toEqual(["Queue a task from Claude Code", "Or make a job that repeats", "Check your grid"]);
    expect(body.empty.steps[0].copy).toBe("/tidegap:defer summarize my notes --by tomorrow 9am");
    expect(body.empty.steps[2].text).toBe("France (FR), set when Tidegap started. Sample data, not a measurement.");
    // The empty Agenda draws no strip and no filter (`agenda-empty`).
    expect([body.strip, body.filter]).toEqual([null, null]);
    store.upsert(row("one", { scheduledFor: iso(T0 + HOUR) }));
    const one = await view();
    expect(one.strip.lead).toBe("Grid FR");
    expect(one.strip.ribbon.length).toBeGreaterThan(60);
    expect(one.strip.sample).toBe("Sample curve: synthetic, not a measurement.");
  });

  it("Needs you says how many more need you when a narrow layout draws only the first items", async () => {
    for (const [i, error] of ["429 Too Many Requests", "fetch failed", "boom"].entries()) {
      store.upsert(row(`f${i}`, { status: "failed", error, completedAt: iso(T0 - (i + 1) * HOUR) }));
    }
    const needs = group(await view(), "needs_you");
    expect(needs.cut_lines).toEqual(["3 more need you", "2 more need you", "1 more needs you", null]);
  });

  it("day: Needs you, Running, Today and Tomorrow open, later days folded, words of the design", async () => {
    store.upsert(row("failed", { status: "failed", error: "OpenAI refused the request: too many requests this minute.", completedAt: iso(paris("2026-12-05T07:36:00")) }));
    store.upsert(row("r1", { status: "completed", completedAt: iso(paris("2026-12-05T10:12:00")), result: { text: "I grouped 31 changes.\nShould the breaking change go first?" } }));
    store.upsert(row("r2", { status: "completed", completedAt: iso(paris("2026-12-05T09:40:00")), result: { text: "1. Five quiet wins" } }));
    store.upsert(row("late", { scheduledFor: iso(paris("2026-12-05T08:40:00")) }));
    store.upsert(row("run", { status: "running", originCwd: "/home/u/river-studio", bodyJson: JSON.stringify({ type: "provider_call", provider: "claude-code", model: "default", prompt: "p" }) }));
    store.recordEvent("run", { kind: "dispatched" });
    // Events carry the wall clock: set this one to the test's.
    const db = openRawDb(ctx.dbPath);
    db.prepare("UPDATE task_events SET at = ? WHERE task_id = 'run' AND kind = 'dispatched'").run(iso(T0 - 95 * MIN));
    db.close();
    store.upsert(row("batch", { status: "submitted", deadline: iso(paris("2026-12-07T09:00:00")) }));
    store.upsert(row("t1", { scheduledFor: iso(paris("2026-12-05T15:00:00")), deadline: iso(paris("2026-12-05T23:59:00")) }));
    store.upsert(row("t2", { scheduledFor: iso(paris("2026-12-05T15:00:00")) }));
    store.upsert(row("t3", { scheduledFor: iso(paris("2026-12-05T16:00:00")), repeat: "daily", seriesId: "t3" }));
    store.upsert(row("t4", { scheduledFor: iso(paris("2026-12-05T22:00:00")) }));
    store.upsert(row("t5", { scheduledFor: iso(paris("2026-12-05T23:00:00")) }));
    store.upsert(row("s1", { scheduledFor: iso(paris("2026-12-06T02:00:00")) }));
    store.upsert(row("m1", { scheduledFor: iso(paris("2026-12-07T04:00:00")) }));
    store.upsert(row("l1", { scheduledFor: iso(paris("2026-12-12T04:00:00")), deadline: iso(paris("2026-12-13T00:00:00")) }));
    store.upsert(row("l2", { scheduledFor: iso(paris("2026-12-20T04:00:00")), deadline: iso(paris("2026-12-21T00:00:00")) }));
    const body = await view();

    expect(body.title).toBe("Agenda");
    expect(body.sub).toBe("11 waiting · next run 15:00");
    expect(body.dense).toBe(false);
    expect(body.jumps).toEqual([]);
    expect(body.needs_you).toEqual({ count: 2, failed: 1, late: 1, new_results: 2 });
    expect(body.groups.map((g: any) => g.id)).toEqual(["needs_you", "running", "day:2026-12-05", "day:2026-12-06", "day:2026-12-07", "later"]);

    const needs = group(body, "needs_you");
    expect(needs.count).toBe(4);
    expect(needs.sections.map((s: any) => [s.id, s.title])).toEqual([["failed", null], ["results", null], ["late", null]]);
    expect(needs.acts.map((a: any) => a.label)).toEqual(["Mark 2 results read"]);
    const [failed, r1, r2, late] = items(needs);
    expect([failed.time, failed.title, failed.line, failed.tags.map((t: any) => t.text), failed.acts.map((a: any) => a.label)]).toEqual([
      "07:36",
      "Task failed",
      // The plain sentence of the error, named for the task's runner.
      "Anthropic refused the request: too many requests this minute.",
      ["Failed"],
      ["Retry", "Dismiss"],
    ]);
    expect([r1.time, r1.line, r1.acts.map((a: any) => a.label)]).toEqual(["10:12", "I grouped 31 changes.  Should the breaking change go first?", ["Reply", "Mark read"]]);
    expect(r2.tags.map((t: any) => t.text)).toEqual(["New result"]);
    expect([late.time, late.tags.map((t: any) => t.text), late.line]).toEqual(["08:40", ["Late 3 h"], "Not started at its time."]);

    const running = group(body, "running");
    expect(items(running).map((r: any) => [r.time, r.meta, r.acts.map((a: any) => a.label)])).toEqual([
      ["95 min", "Claude Code · river-studio", ["Cancel"]],
      ["Batch", "In a provider batch · answer by Mon 09:00", []],
    ]);

    const today = group(body, "day:2026-12-05");
    expect([today.title, today.sub, today.folded]).toEqual(["Today", "Sat 5 Dec · 5", false]);
    expect(today.cleanest.text).toMatch(/^cleanest (now|\d\d:00)$/);
    expect(today.cleanest.band.word).toBeTruthy();
    const todayItems = items(today);
    expect(todayItems.map((i: any) => i.time)).toEqual(["15:00", "15:00", "16:00", "22:00"]);
    expect(todayItems[0].meta).toBe("by 23:59 · Anthropic");
    expect(todayItems[0].acts.map((a: any) => a.label)).toEqual(["Run now", "Move…"]);
    expect(todayItems[2].tags.map((t: any) => t.text)).toEqual(["Repeats daily"]);
    expect(today.sections[0].more).toMatchObject({ label: "Show 1 more today", group: "day:2026-12-05", count: 1 });

    const tomorrow = group(body, "day:2026-12-06");
    expect([tomorrow.title, tomorrow.sub, tomorrow.folded]).toEqual(["Tomorrow", "Sun 6 Dec · 1", false]);
    // The daily series' next run, not queued yet, sits among tomorrow's rows.
    expect(items(tomorrow).map((i: any) => [i.kind, i.time])).toEqual([
      ["task", "02:00"],
      ["projected", "~16:00"],
    ]);
    expect(items(tomorrow)[1].tags[0].text).toBe("Next in series · not queued yet");

    const mon = group(body, "day:2026-12-07");
    expect([mon.title, mon.sub, mon.folded, mon.expand.label]).toEqual(["Mon 7 Dec", "1", true, "Show 1"]);
    const later = group(body, "later");
    expect([later.title, later.sub, later.cleanest.text, later.folded]).toEqual(["Later", "2 · 12 to 20 Dec", "forecast not available yet", true]);
    expect(body.strip.text).toMatch(/^(clean|cleanest)/);
    expect(body.empty).toBeNull();
  });

  it("pages a day: the rest of today, then nothing", async () => {
    for (let i = 0; i < 7; i++) store.upsert(row(`t${i}`, { scheduledFor: iso(paris(`2026-12-05T${13 + i}:30:00`)) }));
    const body = await view();
    const more = group(body, "day:2026-12-05").sections[0].more;
    expect(more.label).toBe("Show 3 more today");
    const page = (await view(`&group=day:2026-12-05&cursor=${more.cursor}`)) as any;
    expect(page.items.map((i: any) => i.task_id)).toEqual(["t4", "t5", "t6"]);
    expect(page.more).toBeNull();
  });

  it("10 tasks in one hour are one bucket row; Show 10 pages them", async () => {
    const at = iso(paris("2026-12-05T21:00:00"));
    for (let i = 0; i < 10; i++) store.upsert(row(`h${i}`, { scheduledFor: at, title: `Hour task ${i}` }));
    store.upsert(row("before", { scheduledFor: iso(paris("2026-12-05T15:00:00")) }));
    store.upsert(row("after", { scheduledFor: iso(paris("2026-12-05T22:30:00")) }));
    const today = group(await view(), "day:2026-12-05");
    const [first, bucket, last] = items(today);
    expect(first.task_id).toBe("before");
    expect([bucket.kind, bucket.time, bucket.title, bucket.line, bucket.count, bucket.acts[0].label]).toEqual([
      "bucket",
      "21:00",
      "10 tasks at 21:00",
      "Hour task 0, Hour task 1, Hour task 2, and 7 more",
      10,
      "Show 10",
    ]);
    expect(bucket.band).not.toBeNull();
    expect(last.task_id).toBe("after");
    expect(today.sections[0].more).toBeNull();
    const page = (await view(`&group=${bucket.group}`)) as any;
    expect(page.items.map((i: any) => i.task_id)).toEqual([...Array(10).keys()].map((i) => `h${i}`));
  });

  it("volume: dense, jump chips, sub-heads, failures merged by cause, 2 results and Show 18 more", async () => {
    for (let i = 0; i < 20; i++) store.upsert(row(`res${String(i).padStart(2, "0")}`, { status: "completed", completedAt: iso(T0 - (i + 1) * MIN), result: { text: `result ${i}` } }));
    for (let i = 0; i < 3; i++) store.upsert(row(`cc${i}`, { status: "failed", error: "Claude Code is not signed in on this Mac", completedAt: iso(T0 - (100 + i) * MIN) }));
    store.upsert(row("f-other", { status: "failed", error: "too many requests", completedAt: iso(T0 - 5 * MIN) }));
    store.upsert(row("f-third", { status: "failed", error: "boom", completedAt: iso(T0 - 6 * MIN) }));
    for (let i = 0; i < 10; i++) store.upsert(row(`w${i}`, { scheduledFor: iso(paris("2026-12-05T21:00:00")) }));
    for (let i = 0; i < 5; i++) store.upsert(row(`tw${i}`, { scheduledFor: iso(paris("2026-12-06T03:00:00")) }));
    const body = await view();
    expect(body.dense).toBe(true);
    expect(body.filter.open).toBe(true);
    expect(body.jumps.map((j: any) => [j.label, j.count])).toEqual([
      ["Needs you", 25],
      ["Today", 10],
      ["Tomorrow", 5],
    ]);
    const needs = group(body, "needs_you");
    expect(needs.acts.map((a: any) => a.label)).toEqual(["Dismiss 5 failures", "Mark 20 results read"]);
    expect(needs.acts[1].bulk.ids).toHaveLength(20);
    expect(needs.sections.map((s: any) => s.title)).toEqual(["Failed · 5", "New results · 20"]);
    const failedItems = needs.sections[0].items;
    const bucket = failedItems.find((i: any) => i.kind === "bucket");
    expect([bucket.time, bucket.title, bucket.tags[0].text, bucket.acts.map((a: any) => a.label)]).toEqual([
      "3 tasks",
      "Claude Code is not signed in on this Mac",
      "Same cause · 3 failed",
      ["Retry 3", "Show 3"],
    ]);
    // No Failed tag under the Failed sub-head.
    expect(failedItems.filter((i: any) => i.kind === "task").every((i: any) => i.tags.length === 0)).toBe(true);
    const results = needs.sections[1];
    expect(results.items).toHaveLength(2);
    expect(results.more.label).toBe("Show 18 more results");
    // Tomorrow is folded at volume.
    expect(group(body, "day:2026-12-06").folded).toBe(true);

    // The cursor stays put while a newer result lands.
    store.upsert(row("newer", { status: "completed", completedAt: iso(T0), result: { text: "new" } }));
    const page = (await view(`&group=results&cursor=${results.more.cursor}`)) as any;
    expect(page.items.map((i: any) => i.task_id)).toEqual([...Array(18).keys()].map((i) => `res${String(i + 2).padStart(2, "0")}`));
    const shown = (await view(`&group=${bucket.group}`)) as any;
    expect(shown.items.map((i: any) => i.task_id).sort()).toEqual(["cc0", "cc1", "cc2"]);
  });

  it("a day past the forecast says so; the day header never prints null", async () => {
    store.upsert(row("wed", { scheduledFor: iso(paris("2026-12-09T10:00:00")), deadline: iso(paris("2026-12-10T10:00:00")) }));
    const body = await view();
    const wed = group(body, "day:2026-12-09");
    expect(wed.cleanest).toEqual({ text: "forecast not available yet", band: null });
    for (const s of strings(body)) for (const re of BANNED) expect([s, re.test(s)]).toEqual([s, false]);
  });

  it("a due task that is not late starts within 5 minutes, in Today, with Run now and Move", async () => {
    store.upsert(row("reply", { scheduledFor: iso(T0 - MIN), parentTaskId: "x" }));
    const today = group(await view(), "day:2026-12-05");
    const [r] = items(today);
    expect([r.time, r.line]).toEqual(["now", "a reply starts within 5 minutes, not at a clean hour"]);
    expect(today.sub).toBe("Sat 5 Dec · 1");
  });

  it("across midnight: Tomorrow becomes Today", async () => {
    now = paris("2026-12-05T23:50:00");
    store.upsert(row("night", { scheduledFor: iso(paris("2026-12-06T00:10:00")) }));
    expect(group(await view(), "day:2026-12-06").title).toBe("Tomorrow");
    now = paris("2026-12-06T00:05:00");
    const today = group(await view(), "day:2026-12-06");
    expect([today.title, today.sub]).toEqual(["Today", "Sun 6 Dec · 1"]);
  });

  it("a DST day keeps its tasks in one day, by the wall clock", async () => {
    // Sun 28 Mar 2027: Paris skips 02:00-03:00.
    now = Date.parse("2027-03-27T12:00:00+01:00");
    store.upsert(row("a", { scheduledFor: "2027-03-28T00:30:00.000Z", deadline: "2027-03-29T00:00:00.000Z" }));
    store.upsert(row("b", { scheduledFor: "2027-03-28T01:30:00.000Z", deadline: "2027-03-29T00:00:00.000Z" }));
    store.upsert(row("c", { scheduledFor: "2027-03-28T21:30:00.000Z", deadline: "2027-03-29T00:00:00.000Z" }));
    const body = await view();
    const sun = group(body, "day:2027-03-28");
    expect([sun.title, sun.sub]).toEqual(["Tomorrow", "Sun 28 Mar 2027 · 3".replace(" 2027", "")]);
    expect(items(sun).map((i: any) => i.time)).toEqual(["01:30", "03:30", "23:30"]);
  });

  it("version moves on a task write", async () => {
    const a = (await view()).version;
    store.upsert(row("x", { scheduledFor: iso(T0 + HOUR) }));
    expect((await view()).version).toBeGreaterThan(a);
  });

  it("filters by title, job or runner and says how many match", async () => {
    store.upsert(row("a", { title: "Inbox summary", scheduledFor: iso(T0 + HOUR) }));
    store.upsert(row("b", { title: "Weekly digest", scheduledFor: iso(T0 + 2 * HOUR) }));
    const body = await view("&q=inbox");
    expect(items(group(body, "day:2026-12-05")).map((i: any) => i.task_id)).toEqual(["a"]);
    expect(body.filter.line).toBe("1 task matches “inbox”.");
  });

  it("refuses an unknown group, a bad cursor and an extension token", async () => {
    expect((await get("&group=nope")).status).toBe(400);
    expect((await get("&group=results&cursor=***")).status).toBe(400);
    ctx = { ...ctx, caller: "extension" };
    expect((await get()).status).toBe(403);
  });

  it("a second Agenda request reads no forecast: the cache outlives each request's context", async () => {
    let calls = 0;
    const inner = ctx.feed;
    const feed = { ...inner, fetchForecast: (r: string, h: number) => (calls++, inner.fetchForecast(r, h)) };
    store.upsert(row("one", { scheduledFor: iso(T0 + HOUR) }));
    // The page server spreads a new context per request, as here.
    const once = () => handleApi({ ...ctx, feed }, "GET", "/api/view/agenda", new URLSearchParams("tz=Europe/Paris"));
    await once();
    await once();
    expect(calls).toBe(1);
  });

  it("the next run is the first planned time after now, also beside a task that starts within 5 minutes", async () => {
    store.upsert(row("due", { scheduledFor: iso(T0 - MIN) }));
    store.upsert(row("later", { scheduledFor: iso(paris("2026-12-05T15:00:00")) }));
    expect((await view()).sub).toBe("2 waiting · next run 15:00");
  });

  it("the background service off: the header says none can start", async () => {
    ctx.readiness = async () => assessReadiness({ daemon: "not_installed", lastTickAt: null, runners: null, pendingByProvider: {}, now: new Date(now) });
    store.upsert(row("a", { scheduledFor: iso(paris("2026-12-05T15:00:00")) }));
    const body = await view();
    expect(body.sub).toBe("1 waiting · none can start");
    // The status banner says it; Needs you does not repeat it, and with nothing else in it is not drawn.
    expect(group(body, "needs_you")).toBeUndefined();
  });

  it("tasks without a planned time are 'not planned yet', in Today, and their bucket pages", async () => {
    for (let i = 0; i < 3; i++) store.upsert(row(`u${i}`, { status: "queued" }));
    store.upsert(row("soon", { scheduledFor: iso(T0 - MIN) }));
    store.upsert(row("next", { scheduledFor: iso(paris("2026-12-05T15:00:00")) }));
    const today = group(await view(), "day:2026-12-05");
    const [soon, bucket, next] = items(today);
    expect([soon.task_id, soon.time, soon.line]).toEqual(["soon", "now", "starts within 5 minutes"]);
    expect([bucket.kind, bucket.time, bucket.title, bucket.band]).toEqual(["bucket", "", "3 tasks not planned yet", null]);
    expect(next.task_id).toBe("next");
    const page = await get(`&group=${bucket.group}`);
    expect(page.status).toBe(200);
    expect((page.body as any).items.map((i: any) => [i.task_id, i.time, i.line])).toEqual([0, 1, 2].map((i) => [`u${i}`, "", "not planned yet"]));
  });

  it("three due tasks are one 'start within 5 minutes' bucket, in Today only", async () => {
    for (let i = 0; i < 3; i++) store.upsert(row(`d${i}`, { scheduledFor: iso(T0 - (i + 1) * MIN) }));
    store.upsert(row("tomorrow", { scheduledFor: iso(paris("2026-12-06T09:00:00")) }));
    const body = await view();
    const [bucket] = items(group(body, "day:2026-12-05"));
    expect([bucket.title, bucket.time, bucket.line]).toEqual(["3 tasks start within 5 minutes", "now", "Task d2, Task d1, Task d0"]);
    expect(items(group(body, "day:2026-12-06")).map((i: any) => i.task_id)).toEqual(["tomorrow"]);
    const page = (await view(`&group=${bucket.group}`)) as any;
    expect(page.items.map((i: any) => i.task_id)).toEqual(["d2", "d1", "d0"]);
  });

  it("pages one hour held in mixed stored time forms in time order: every task once", async () => {
    // 15:00-15:59 Paris in both cores' form, with an offset, without seconds, as the Python core writes, and one planned a day ahead without a zone.
    const forms = ["2026-12-05T14:00:00.000Z", "2026-12-05T15:05:00+01:00", "2026-12-05T14:10:00Z", "2026-12-05T14:20:00.000456+00:00", "2026-12-05T14:30:00.000Z", "2026-12-05T20:10:00+05:30", "2026-12-05T14:50:00.000Z"];
    forms.forEach((f, i) => store.upsert(row(`m${i}`, { scheduledFor: f })));
    store.upsert(row("early", { scheduledFor: "2026-12-05T13:30:00.000Z" }));
    store.upsert(row("late", { scheduledFor: "2026-12-05T16:00:00+01:00" }));
    const body = await view();
    const today = group(body, "day:2026-12-05");
    expect(today.sub).toBe("Sat 5 Dec · 9");
    const bucket = items(today).find((i: any) => i.kind === "bucket");
    expect([bucket.title, bucket.count]).toEqual(["7 tasks from 15:00 to 15:50", 7]);
    // The day's page keeps the crowded hour as one bucket; the hour's page holds every task of it, once, in time order.
    const day = (await view("&group=day:2026-12-05")) as any;
    expect(day.items.map((i: any) => (i.kind === "task" ? i.task_id : `${i.count} in ${i.group}`))).toEqual(["early", "7 in hour:2026-12-05T15", "late"]);
    const hour = (await view(`&group=${bucket.group}`)) as any;
    expect(hour.items.map((i: any) => [i.task_id, i.time])).toEqual([
      ["m0", "15:00"],
      ["m1", "15:05"],
      ["m2", "15:10"],
      ["m3", "15:20"],
      ["m4", "15:30"],
      ["m5", "15:40"],
      ["m6", "15:50"],
    ]);
  });

  it("the answer and a group page end with their time in the caller's zone (As of)", async () => {
    store.upsert(row("w1", { scheduledFor: iso(paris("2026-12-05T15:00:00")) }));
    for (const [query, want] of [["tz=Europe/Paris", "11:40"], ["tz=Asia/Kolkata", "16:10"], ["tz=Europe/Paris&group=day:2026-12-05", "11:40"]] as const) {
      const body = (await handleApi(ctx, "GET", "/api/view/agenda", new URLSearchParams(query))).body as Record<string, unknown>;
      expect([query, Object.keys(body).at(-1), body.as_of]).toEqual([query, "as_of", want]);
    }
  });

  it("a bucket in a half-hour zone names its real time", async () => {
    for (let i = 0; i < 3; i++) store.upsert(row(`k${i}`, { scheduledFor: "2026-12-05T20:30:00.000Z" }));
    const body = (await handleApi(ctx, "GET", "/api/view/agenda", new URLSearchParams("tz=Asia/Kolkata"))).body as any;
    const bucket = items(group(body, "day:2026-12-06")).find((i: any) => i.kind === "bucket");
    expect([bucket.time, bucket.title]).toEqual(["02:00", "3 tasks at 02:00"]);
  });

  it("opens Today and Tomorrow by date: with nothing today, Tomorrow is open and the day after folded", async () => {
    store.upsert(row("sun", { scheduledFor: iso(paris("2026-12-06T09:00:00")) }));
    store.upsert(row("mon", { scheduledFor: iso(paris("2026-12-07T09:00:00")) }));
    const body = await view();
    expect([group(body, "day:2026-12-06").folded, group(body, "day:2026-12-07").folded]).toEqual([false, true]);
  });

  it("dense from 30 tasks in all, not at 29: the layout rule of agenda and agenda-many", async () => {
    for (let i = 0; i < 29; i++) store.upsert(row(`w${String(i).padStart(2, "0")}`, { scheduledFor: iso(paris("2026-12-06T09:00:00")) }));
    expect((await view()).dense).toBe(false);
    store.upsert(row("w29", { scheduledFor: iso(paris("2026-12-06T09:00:00")) }));
    const body = await view();
    expect(body.dense).toBe(true);
    expect(body.jumps.map((j: any) => j.label)).toEqual(["Tomorrow"]);
    // Dense: only Today opens.
    expect(group(body, "day:2026-12-06").folded).toBe(true);
  });

  it("3 new results open, 2 at volume, each with Show N more", async () => {
    for (let i = 0; i < 4; i++) store.upsert(row(`res${i}`, { status: "completed", completedAt: iso(T0 - (i + 1) * MIN), result: { text: `r ${i}` } }));
    let results = group(await view(), "needs_you").sections.find((s: any) => s.id === "results");
    expect([results.items.length, results.more.label]).toEqual([3, "Show 1 more result"]);
    for (let i = 0; i < 26; i++) store.upsert(row(`w${i}`, { scheduledFor: iso(paris("2026-12-06T09:00:00")) }));
    results = group(await view(), "needs_you").sections.find((s: any) => s.id === "results");
    expect([results.items.length, results.more.label]).toEqual([2, "Show 2 more results"]);
    // A page of a group at volume keeps the sub-head's rule: no New result tag.
    const page = (await view(`&group=results&cursor=${results.more.cursor}`)) as any;
    expect(page.items.map((i: any) => i.tags.map((t: any) => t.text))).toEqual([[], []]);
  });

  it("Show N more failures counts the hidden tasks, not their causes", async () => {
    for (let c = 0; c < 6; c++) store.upsert(row(`f${c}`, { status: "failed", error: `cause ${c}`, completedAt: iso(T0 - (c + 1) * MIN) }));
    for (let i = 0; i < 3; i++) store.upsert(row(`old${i}`, { status: "failed", error: "cause 6", completedAt: iso(T0 - (100 + i) * MIN) }));
    const failed = group(await view(), "needs_you").sections.find((s: any) => s.id === "failed");
    expect([failed.items.length, failed.more.label, failed.more.count, failed.note]).toEqual([5, "Show 4 more failures", 4, null]);
  });

  it("Needs you counts agree with the needs-you view and the summary at one instant", async () => {
    store.upsert(row("f", { status: "failed", error: "boom", completedAt: iso(T0 - MIN) }));
    store.upsert(row("r", { status: "completed", completedAt: iso(T0 - MIN), result: { text: "x" } }));
    store.upsert(row("late", { scheduledFor: iso(T0 - 3 * HOUR) }));
    store.upsert(row("soon", { scheduledFor: iso(T0 - MIN) }));
    const agenda = await view();
    const nv = (await handleApi(ctx, "GET", "/api/view/needs-you", new URLSearchParams("tz=Europe/Paris"))).body as any;
    const summary = (await handleApi(ctx, "GET", "/api/summary", new URLSearchParams("tz=Europe/Paris"))).body as any;
    const pick = (o: any) => ({ count: o.count, failed: o.failed, late: o.late, new_results: o.new_results });
    expect(agenda.needs_you).toEqual(pick(nv));
    expect(agenda.needs_you).toEqual(pick(summary.needs_you));
    expect(agenda.needs_you).toEqual({ count: 2, failed: 1, late: 1, new_results: 1 });
  });

  it("a filter that reads to its bound says exactly what it searched", async () => {
    const db = openRawDb(ctx.dbPath);
    db.exec("BEGIN");
    const insert = db.prepare("INSERT INTO tasks (task_id, status, enqueued_at, region, title, scheduled_for, deadline) VALUES (?, 'scheduled', ?, 'FR', ?, ?, ?)");
    for (let i = 0; i < 1002; i++) insert.run(`b${String(i).padStart(4, "0")}`, iso(T0), i === 1001 ? "Inbox far" : `Inbox ${i}`, iso(T0 + HOUR + i * MIN), iso(T0 + 3 * DAY));
    db.exec("COMMIT");
    db.close();
    const body = await view("&q=inbox");
    // 1,000 rows read; the 1,001st is the bound, the 1,002nd beyond it.
    expect(body.filter.line).toBe("1,000 tasks match “inbox”. Searched only the waiting tasks planned before Sun 05:20.");
    const under = await view("&q=inbox 5");
    expect(under.filter.line).toMatch(/^\d+ tasks match “inbox 5”\. Searched only the waiting tasks planned before /);
  });

  it("the jobs line: the next run from each job's pending run; a job paused by its failures needs you, one paused by hand does not", async () => {
    const job = (jobId: string, title: string, status: JobRecord["status"], extra: Partial<JobRecord> = {}): JobRecord => ({
      jobId,
      title,
      status,
      cadence: { kind: "daily" },
      timeZone: "Europe/Paris",
      template: { runner: "prompt", prompt: "p", provider: "claude-code", tools: "files" },
      caps: { ...DEFAULT_JOB_CAPS },
      notify: "every_run",
      originHost: "cli",
      createdAt: iso(T0 - DAY),
      updatedAt: iso(T0 - DAY),
      revision: 1,
      nextSeq: 2,
      consecutiveFailures: 0,
      retryUsed: 0,
      ...extra,
    });
    // Many waiting tasks before the job's run: the line still finds it.
    for (let i = 0; i < 12; i++) store.upsert(row(`w${i}`, { scheduledFor: iso(T0 + HOUR + i * MIN) }));
    store.upsert(row("run", { jobId: "j1", scheduledFor: iso(paris("2026-12-06T02:00:00")) }));
    store.insertJob(job("j1", "Nightly report", "active", { pendingTaskId: "run" }));
    store.insertJob(job("j2", "Weekly report", "paused", { pauseReason: "manual", consecutiveFailures: 3 }));
    expect((await view()).jobs_line.text).toBe("Jobs: 1 active, 1 paused · next Nightly report at Sun 02:00");
    store.insertJob(job("j3", "Calendar sync", "paused", { pauseReason: "auto: token expired", consecutiveFailures: 3 }));
    expect((await view()).jobs_line.text).toBe("Jobs: 3 · 1 needs you (1 paused after 3 failures)");
  });
});
