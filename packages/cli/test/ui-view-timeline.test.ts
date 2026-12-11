/**
 * The Timeline view (redesign U33): `GET /api/view/timeline` answers the
 * chart as ready positions and words, the source sentence, and the waiting
 * list by run time. Also the Timeline's word in the sidebar (the status
 * view's `timeline_hint`) and the day line the Agenda's day header shares.
 * Time is injected: the shot clock's Sat 5 Dec 2026 11:40 in Paris.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assessReadiness, mockGridFeed, TaskStore, type GridFeed, type GridForecast, type Readiness, type TaskRecord } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { handleApi, type ApiContext } from "../src/ui/api.js";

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

const band = (g: number): GridForecast["entries"][number]["band"] => (g < 100 ? "very_clean" : g < 250 ? "clean" : g < 450 ? "average" : g < 700 ? "dirty" : "very_dirty");

/** A live feed: `hours` hours from the hour under way, 300 g except where `g` says. */
function liveFeed(now: () => number, g: (at: number) => number | undefined = () => undefined, hours = 72, source: GridFeed["source"] = "entsoe"): GridFeed {
  return {
    source,
    async fetchForecast(region: string, asked: number): Promise<GridForecast> {
      const start = Math.floor(now() / HOUR) * HOUR;
      return {
        region,
        source: "entsoe",
        generatedAt: iso(paris("2026-12-05T11:00:00")),
        entries: Array.from({ length: Math.min(hours, asked) }, (_, i) => {
          const at = start + i * HOUR;
          const v = g(at) ?? 300;
          return { datetime: iso(at), carbonIntensityGCo2PerKwh: v, band: band(v) };
        }),
      } as GridForecast;
    },
  };
}

/** Sun 6 Dec 03:00 Paris is the cleanest hour; Sat 15:00 is clean too. */
const SUNDAY_3AM = paris("2026-12-06T03:00:00");
const shape = (at: number) => (at === SUNDAY_3AM ? 40 : at === paris("2026-12-05T15:00:00") ? 90 : undefined);

function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === "object") Object.entries(v).forEach(([k, x]) => (k === "cursor" || k === "task_id" || k === "group" || k === "id" || k === "marker" || k === "band" || k === "copy" ? undefined : strings(x, out)));
  return out;
}

describe("GET /api/view/timeline", () => {
  let dir: string;
  let store: TaskStore;
  let now: number;
  let ctx: ApiContext;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-timeline-"));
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

  const view = async (query = "", path = "/api/view/timeline") => {
    const res = await handleApi(ctx, "GET", path, new URLSearchParams(`tz=Europe/Paris${query}`));
    expect(res.status).toBe(200);
    return res.body as Record<string, any>;
  };

  it("a sample curve says so in words and gives no source sentence; no tasks says so under the chart and in the list", async () => {
    const body = await view();
    expect(body.title).toBe("Timeline");
    expect(body.sub).toBe("France (FR) · grams of CO₂e per kWh · next 72 hours");
    expect(body.source).toBeNull();
    expect(body.sample).toEqual({ title: "Sample curve: synthetic, not a measurement.", body: "The hours below are not real grid data. Settings › Grid region says how to get live data." });
    expect(body.chart.markers).toEqual([]);
    expect(body.chart.empty_line).toBe("No tasks in the next 72 hours.");
    expect(body.list).toMatchObject({ title: "Waiting, by run time", count: 0, items: [], more: null, empty: "No waiting tasks." });
    expect(body.legend.bands.map((b: any) => b.word)).toEqual(["very clean", "clean", "average", "dirty", "very dirty"]);
    expect(body.legend.note).toBe("● waiting tasks, number = tasks in that hour · ○ starts within 5 min, not at a clean hour · ┃ deadline");
  });

  it("a live source is a sentence with its update time; the chart is ready positions with its labels", async () => {
    ctx.feed = liveFeed(() => now, shape);
    const body = await view();
    expect(body.source).toBe("Source: ENTSO-E, live · updated 11:00");
    expect(body.sample).toBeNull();
    const chart = body.chart;
    expect(chart.now).toEqual({ x: expect.any(Number), label: "Now 11:40" });
    expect(chart.now.x).toBeGreaterThan(0);
    expect(chart.now.x).toBeLessThan(0.02);
    expect(chart.days.map((d: any) => d.label)).toEqual(["Sun 6 Dec", "Mon 7 Dec", "Tue 8 Dec"]);
    expect(chart.days[0]).toMatchObject({ cleanest: "cleanest 03:00", band: "very clean" });
    expect(chart.ticks[0]).toMatchObject({ label: "12:00" });
    expect(chart.ticks.map((t: any) => t.label).filter((l: string) => l === "00:00")).toHaveLength(3);
    expect(chart.scale.map((s: any) => s.label)).toEqual(["0", "100", "200", "300", "400"]);
    expect(chart.scale[0].y).toBe(1);
    // The band runs cover the chart once, left to right.
    expect(chart.bands[0].x0).toBe(0);
    expect(chart.bands[chart.bands.length - 1].x1).toBe(1);
    for (let i = 1; i < chart.bands.length; i++) expect(chart.bands[i].x0).toBe(chart.bands[i - 1].x1);
    expect(chart.bands.find((b: any) => b.band === "very_clean").word).toBe("very clean");
    for (const p of chart.curve) for (const v of [p.x, p.y]) expect(v >= 0 && v <= 1).toBe(true);
  });

  it("markers count each hour, a task that starts within 5 minutes is hollow at now, the list folds an hour of 10", async () => {
    ctx.feed = liveFeed(() => now, shape);
    store.upsert(row("reply", { title: "Re: Release notes", parentTaskId: "p", scheduledFor: iso(T0 - MIN), deadline: iso(T0 + HOUR) }));
    store.upsert(row("one", { scheduledFor: iso(paris("2026-12-05T15:00:00")), deadline: iso(paris("2026-12-05T23:59:00")) }));
    for (let i = 0; i < 10; i++) store.upsert(row(`sun${i}`, { scheduledFor: iso(SUNDAY_3AM), deadline: iso(paris("2026-12-06T08:00:00")) }));
    const body = await view();
    const m = body.chart.markers;
    expect(m.map((x: any) => [x.count, x.label, x.hollow])).toEqual([
      [1, null, true],
      [1, null, false],
      [10, "10", false],
    ]);
    expect(m[0]).toMatchObject({ aria: "1 task starts within 5 minutes", selected: "selected: within 5 minutes · 1 task" });
    expect(m[2]).toMatchObject({ id: "hour:2026-12-06T03", band: "very_clean", aria: "10 tasks at Sun 03:00, very clean", selected: "selected: Sun 03:00 · 10 tasks" });
    expect(m[0].x).toBe(body.chart.now.x);
    // Deadline ticks: one per minute that holds deadlines, with their count.
    expect(body.chart.deadlines.map((d: any) => d.aria)).toEqual(["1 task must finish by 12:40", "1 task must finish by 23:59", "10 tasks must finish by Sun 08:00"]);

    const list = body.list;
    expect(list.count).toBe(12);
    expect(list.items.map((i: any) => (i.kind === "more" ? i.label : `${i.time} ${i.title} · ${i.line}`))).toEqual([
      "now Re: Release notes · a reply starts within 5 minutes, not at a clean hour",
      // The mockup's words: today by its name, another day by its weekday, as the time column says it.
      "15:00 Task one · cleanest hour before today 23:59",
      "Sun 03:00 Task sun0 · cleanest hour before Sun 08:00",
      "Sun 03:00 Task sun1 · cleanest hour before Sun 08:00",
      "Show 8 more at Sun 03:00",
    ]);
    expect(list.items[2].marker).toBe("hour:2026-12-06T03");
    expect(list.items[4]).toMatchObject({ kind: "more", group: "hour:2026-12-06T03", count: 8 });
    expect(list.more).toBeNull();

    const hour = await view("&hour=hour:2026-12-06T03");
    expect(hour.items.map((i: any) => i.task_id)).toEqual(Array.from({ length: 10 }, (_, i) => `sun${i}`));
    expect(hour.more).toBeNull();
    for (const s of strings(body)) for (const re of BANNED) expect(re.test(s), s).toBe(false);
  });

  it("pages the list by cursor without a gap or a repeat", async () => {
    for (let i = 0; i < 60; i++) store.upsert(row(`t${String(i).padStart(2, "0")}`, { scheduledFor: iso(T0 + (i + 1) * 2 * HOUR) }));
    const body = await view();
    expect(body.list.items).toHaveLength(50);
    expect(body.list.more).toMatchObject({ label: "Show 10 more", count: 10 });
    const next = await view(`&cursor=${body.list.more.cursor}`);
    const ids = [...body.list.items, ...next.items].map((i: any) => i.task_id);
    expect(ids).toEqual(Array.from({ length: 60 }, (_, i) => `t${String(i).padStart(2, "0")}`));
    expect(next.more).toBeNull();
    // Only hours within the forecast (to Tue 11:00) get a marker.
    expect(body.chart.markers).toHaveLength(35);
  });

  it("a cursor page's Show more carries the server's words and count; an hour's page says its hour", async () => {
    for (let i = 0; i < 130; i++) store.upsert(row(`t${String(i).padStart(3, "0")}`, { scheduledFor: iso(T0 + (i + 1) * HOUR) }));
    const body = await view();
    expect(body.list.more).toMatchObject({ label: "Show 80 more", count: 80 });
    const second = await view(`&cursor=${body.list.more.cursor}`);
    expect(second.items).toHaveLength(50);
    expect(second.more).toMatchObject({ label: "Show 30 more", count: 30 });
    const third = await view(`&cursor=${second.more.cursor}`);
    expect(third.items).toHaveLength(30);
    expect(third.more).toBeNull();
    // A row says one reason: its line; the provider and the deadline stay out of the Timeline (meta null).
    for (const i of [...body.list.items, ...second.items]) expect(i.meta).toBeNull();

    for (let i = 0; i < 60; i++) store.upsert(row(`sun${String(i).padStart(2, "0")}`, { scheduledFor: iso(SUNDAY_3AM), deadline: iso(paris("2026-12-06T08:00:00")) }));
    // The hour holds the 60 and one of the hourly tasks above (after 03:00).
    const hour = await view("&hour=hour:2026-12-06T03");
    expect(hour.items).toHaveLength(50);
    expect(hour.more).toMatchObject({ label: "Show 11 more at Sun 03:00", count: 11 });
    const rest = await view(`&hour=hour:2026-12-06T03&cursor=${hour.more.cursor}`);
    expect(rest.items.slice(0, 10).map((i: any) => i.task_id)).toEqual(Array.from({ length: 10 }, (_, i) => `sun${50 + i}`));
    expect(rest.items).toHaveLength(11);
    expect(rest.more).toBeNull();
  });

  it("a missing forecast keeps the list and says so", async () => {
    ctx.feed = { source: "entsoe", fetchForecast: async () => Promise.reject(new Error("down")) };
    store.upsert(row("one", { scheduledFor: iso(T0 + HOUR) }));
    const body = await view();
    expect(body.chart).toBeNull();
    expect(body.chart_line).toBe("Forecast unavailable. The list below is still current.");
    expect(body.list.items.map((i: any) => i.task_id)).toEqual(["one"]);
    expect([body.source, body.sample]).toEqual([null, null]);
  });

  it("bad hour and bad cursor are 400", async () => {
    for (const q of ["hour=day:2026-12-06", "cursor=%%%"]) {
      const res = await handleApi(ctx, "GET", "/api/view/timeline", new URLSearchParams(q));
      expect(res.status, q).toBe(400);
    }
  });

  it("the sidebar word: clean now, the cleanest hour ahead, nothing on a sample curve or without a forecast", async () => {
    const hint = async () => ((await view("", "/api/view/status")) as Record<string, any>).timeline_hint;
    expect(await hint()).toBeNull();
    ctx.feed = liveFeed(() => now, shape);
    expect(await hint()).toBe("cleanest 03:00");
    // The server caches a forecast per feed source and hour: each feed here has its own source.
    ctx.feed = liveFeed(() => now, (at) => (at >= paris("2026-12-05T11:00:00") && at < paris("2026-12-05T14:00:00") ? 80 : at === SUNDAY_3AM ? 20 : undefined), 72, "wattTime");
    expect(await hint()).toBe("clean now");
    ctx.feed = liveFeed(() => now, (at) => (at === paris("2026-12-07T04:00:00") ? 20 : undefined), 72, "eia");
    expect(await hint()).toBe("cleanest Mon 04:00");
    ctx.feed = { source: "electricityMaps", fetchForecast: async () => Promise.reject(new Error("down")) };
    expect(await hint()).toBeNull();
  });

  it("the status, the Agenda and the Timeline opened together read the forecast once: the sidebar word reads none of its own", async () => {
    const live = liveFeed(() => now, shape);
    let reads = 0;
    ctx.feed = {
      source: live.source,
      fetchForecast: async (region, hours) => {
        reads++;
        return live.fetchForecast(region, hours);
      },
    };
    const [status, agenda, timeline] = await Promise.all([view("", "/api/view/status"), view("", "/api/view/agenda"), view()]);
    expect(reads).toBe(1);
    expect(status.timeline_hint).toBe("cleanest 03:00");
    expect(timeline.chart.days[0].cleanest).toBe("cleanest 03:00");
    expect(agenda.sub).toBe("Nothing waiting");
    // The next status poll within the hour reads none.
    await view("", "/api/view/status");
    expect(reads).toBe(1);
  });

  it("a late task is in the list under no marker; only a task that starts within 5 minutes makes the hollow one", async () => {
    ctx.feed = liveFeed(() => now, shape);
    store.upsert(row("late", { scheduledFor: iso(paris("2026-12-05T08:40:00")) }));
    const alone = await view();
    expect(alone.chart.markers).toEqual([]);
    expect(alone.list.items.map((i: any) => [i.task_id, i.marker, i.line])).toEqual([["late", null, "Not started at its time."]]);
    expect(alone.list.count).toBe(1);

    store.upsert(row("due", { scheduledFor: iso(T0 - MIN) }));
    const both = await view();
    expect(both.chart.markers.map((m: any) => [m.count, m.hollow, m.aria])).toEqual([[1, true, "1 task starts within 5 minutes"]]);
    const byId = new Map((both.list.items as any[]).map((i) => [i.task_id, i]));
    expect(byId.get("late").marker).toBeNull();
    expect([byId.get("due").marker, byId.get("due").line]).toEqual([both.chart.markers[0].id, "starts within 5 minutes"]);
    // The markers and the late rows add up to the list's count.
    expect(both.chart.markers.reduce((n: number, m: any) => n + m.count, 0) + 1).toBe(both.list.count);
  });

  it("tasks in a provider batch count as waiting, as the Agenda counts them, with a line for them under the list", async () => {
    store.upsert(row("one", { scheduledFor: iso(T0 + 3 * HOUR) }));
    store.upsert(row("b1", { status: "submitted", batchId: "batch-1", scheduledFor: iso(T0 - HOUR) }));
    let body = await view();
    expect([body.list.count, body.list.count_text, body.list.batch_line]).toEqual([2, "2", "1 more is in a provider batch, without a run time."]);
    expect(body.list.items.map((i: any) => i.task_id)).toEqual(["one"]);
    store.upsert(row("b2", { status: "submitted", batchId: "batch-1", scheduledFor: iso(T0 - HOUR) }));
    body = await view();
    expect([body.list.count, body.list.batch_line]).toEqual([3, "2 more are in a provider batch, without a run time."]);
    const agenda = await view("", "/api/view/agenda");
    expect(agenda.sub).toMatch(/^3 waiting/);
    store.upsert({ ...row("b1"), status: "completed", completedAt: iso(T0) });
    store.upsert({ ...row("b2"), status: "completed", completedAt: iso(T0) });
    expect((await view()).list.batch_line).toBeNull();
  });

  it("each line says why its hour was picked: a job's window, a time you picked, the earliest start, the cleanest hour for a one-off command as for a prompt", async () => {
    ctx.feed = liveFeed(() => now, shape);
    const command = JSON.stringify({ type: "provider_call", provider: "command", command: "echo hi" });
    store.upsert(row("picked", { scheduledFor: iso(paris("2026-12-05T18:00:00")), notBefore: iso(paris("2026-12-05T18:00:00")) }));
    store.upsert(row("cmd", { scheduledFor: iso(paris("2026-12-05T20:00:00")), bodyJson: command }));
    store.upsert(row("run", { jobId: "job-1", scheduledFor: iso(paris("2026-12-06T07:00:00")), notBefore: iso(paris("2026-12-06T06:00:00")), deadline: iso(paris("2026-12-06T09:00:00")) }));
    store.upsert(row("from", { scheduledFor: iso(paris("2026-12-06T10:00:00")), notBefore: iso(paris("2026-12-06T09:00:00")), deadline: iso(paris("2026-12-07T08:00:00")) }));
    const body = await view();
    expect(body.list.items.map((i: any) => [i.time, i.task_id, i.line])).toEqual([
      ["18:00", "picked", "you picked this exact time"],
      ["20:00", "cmd", "cleanest hour before Mon 11:40"],
      ["Sun 07:00", "run", "cleanest hour in its window 06:00–09:00"],
      ["Sun 10:00", "from", "cleanest hour from Sun 09:00 before Mon 08:00"],
    ]);
  });

  it("midnights and noons fall by the calendar of the answer's zone, also 45 minutes off the hour (Asia/Kathmandu)", async () => {
    ctx.feed = liveFeed(() => now, shape);
    const res = await handleApi(ctx, "GET", "/api/view/timeline", new URLSearchParams("tz=Asia/Kathmandu"));
    expect(res.status).toBe(200);
    const chart = (res.body as Record<string, any>).chart;
    // The feed starts at the hour under way (10:00 UTC) and covers 72 hours; Kathmandu is UTC+05:45.
    const t0 = Math.floor(T0 / HOUR) * HOUR;
    const x = (ms: number) => Math.round(((ms - t0) / (72 * HOUR)) * 10_000) / 10_000;
    const midnights = ["2026-12-06", "2026-12-07", "2026-12-08"].map((d) => Date.parse(`${d}T00:00:00+05:45`));
    expect(chart.now.label).toBe("Now 16:25");
    expect(chart.days.map((d: any) => [d.label, d.x])).toEqual(midnights.map((m, i) => [["Sun 6 Dec", "Mon 7 Dec", "Tue 8 Dec"][i], x(m)]));
    expect(chart.ticks.filter((t: any) => t.label === "00:00").map((t: any) => t.x)).toEqual(midnights.map(x));
    expect(chart.ticks.filter((t: any) => t.label === "12:00").map((t: any) => t.x)).toEqual(["2026-12-06", "2026-12-07", "2026-12-08"].map((d) => x(Date.parse(`${d}T12:00:00+05:45`))));
    expect(chart.ticks[0].label).toBe("17:00");
  });

  it("a day the forecast covers in part says where its forecast ends, in the Agenda's day header and the Timeline's day line alike", async () => {
    // 30 hours from 11:00: Sunday is forecast until 17:00.
    ctx.feed = liveFeed(() => now, shape, 30);
    store.upsert(row("sun", { scheduledFor: iso(paris("2026-12-06T10:00:00")), deadline: iso(paris("2026-12-07T10:00:00")) }));
    const timeline = await view();
    expect(timeline.sub).toBe("France (FR) · grams of CO₂e per kWh · next 30 hours");
    expect(timeline.chart.days[0]).toMatchObject({ label: "Sun 6 Dec", cleanest: "cleanest 03:00 · forecast until 17:00" });
    const agenda = await view("", "/api/view/agenda");
    const sunday = (agenda.groups as any[]).find((g) => g.id === "day:2026-12-06");
    expect(sunday.cleanest).toEqual({ text: "cleanest 03:00 · forecast until 17:00", band: { band: "very_clean", word: "very clean" } });
    // A day the forecast covers to its end says nothing more (another source: the cache is per source).
    ctx.feed = liveFeed(() => now, shape, 72, "wattTime");
    const whole = await view("", "/api/view/agenda");
    expect((whole.groups as any[]).find((g) => g.id === "day:2026-12-06").cleanest.text).toBe("cleanest 03:00");
  });
});
