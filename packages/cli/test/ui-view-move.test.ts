/**
 * Move (redesign U20): `GET /api/view/move/<id>` answers the presets with
 * their times, hours and reasons, and checks a picked time in the caller's
 * zone. The preview and the write agree: what the page sends lands inside
 * the hours the preview named. The server and the page run in Paris here
 * (the presets follow the server's local day, as the CLI's do).
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assessReadiness, mockGridFeed, Scheduler, TaskStore, type LimitResetSource, type TaskRecord } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleApi, type ApiContext } from "../src/ui/api.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();
const paris = (local: string) => Date.parse(`${local}+01:00`);
/** Sat 5 Dec 2026, 11:40 in Paris: the shot clock. */
const T0 = paris("2026-12-05T11:40:00");

function row(id: string, extra: Partial<TaskRecord<unknown>> = {}): TaskRecord<unknown> {
  return {
    taskId: id,
    status: "scheduled",
    enqueuedAt: iso(T0 - HOUR),
    region: "FR",
    title: `Task ${id}`,
    deadline: iso(T0 + 2 * DAY),
    scheduledFor: iso(T0 - MIN),
    bodyJson: JSON.stringify({ type: "provider_call", provider: "anthropic", model: "claude-sonnet-4-6", prompt: `p ${id}` }),
    ...extra,
  };
}

describe("GET /api/view/move/<id>", () => {
  let dir: string;
  let store: TaskStore;
  let scheduler: Scheduler;
  let now: number;
  let reset: LimitResetSource | undefined;
  let ctx: ApiContext;
  let tz: string | undefined;

  beforeEach(() => {
    tz = process.env.TZ;
    process.env.TZ = "Europe/Paris";
    vi.useFakeTimers({ toFake: ["Date"] });
    now = T0;
    vi.setSystemTime(now);
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-move-"));
    const dbPath = join(dir, "queue.db");
    store = new TaskStore({ dbPath });
    const feed = mockGridFeed(() => new Date(now));
    scheduler = new Scheduler({ dbPath, feed, defaultRegion: "FR", signing: false, eager: false });
    reset = undefined;
    ctx = {
      store,
      dbPath,
      feed,
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "unknown",
      now: () => new Date(now),
      readiness: async () => assessReadiness({ daemon: "loaded", lastTickAt: iso(now - MIN), runners: null, pendingByProvider: {}, now: new Date(now) }),
      scheduler,
      limitReset: (task, at) => (reset ? reset(task, at) : null),
      caller: "page",
      actor: "page",
    };
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  });

  const at = (ms: number) => {
    now = ms;
    vi.setSystemTime(ms);
  };
  const get = (id: string, query = "") => handleApi(ctx, "GET", `/api/view/move/${id}`, new URLSearchParams(`tz=Europe/Paris${query}`));
  const view = async (id: string, query = "") => (await get(id, query)).body as Record<string, any>;
  const preset = (b: Record<string, any>, p: string) => (b.presets as any[]).find((x) => x.preset === p);
  /** Send what the page sends, then the stored planned time. */
  const send = async (s: { path: string; body: Record<string, unknown> }) => {
    const out = await handleApi(ctx, "POST", s.path, new URLSearchParams(), s.body);
    expect(out.status, JSON.stringify(out.body)).toBe(200);
    return Date.parse(store.get("t")!.scheduledFor!);
  };
  /** The written hour lies within the preview's first and last hour (each an hour start, or the start itself). */
  const within = (ms: number, hours: [string, string]) => {
    expect(ms).toBeGreaterThanOrEqual(Date.parse(hours[0]) - HOUR);
    expect(ms).toBeLessThan(Date.parse(hours[1]) + HOUR);
  };

  it("the presets at 22:30, 23:30 and 00:10, with their times and words", async () => {
    for (const [local, expected] of [
      ["2026-12-05T22:30:00", { "1h": "23:30", tonight: "22:30", tomorrow_morning: "tomorrow 09:00" }],
      ["2026-12-05T23:30:00", { "1h": "tomorrow 00:30", tonight: "23:30", tomorrow_morning: "tomorrow 09:00" }],
      ["2026-12-06T00:10:00", { "1h": "01:10", tonight: "00:10", tomorrow_morning: "tomorrow 09:00" }],
    ] as const) {
      at(paris(local));
      store.upsert(row("t", { scheduledFor: iso(now - MIN), deadline: iso(now + 2 * DAY) }));
      const b = await view("t");
      expect(b.title).toBe("Move “Task t”");
      expect(b.note).toBe("These choices never move a task earlier. You can undo a move for 5 seconds.");
      expect(b.presets.map((p: any) => p.label)).toEqual(["One hour later", "Tonight", "Tomorrow morning", "After the Claude limit resets"]);
      for (const [p, time] of Object.entries(expected)) expect([p, preset(b, p).time]).toEqual([p, time]);
      expect(preset(b, "1h").undo.send).toEqual({ method: "POST", path: "/api/tasks/t/postpone", body: { preset: "1h" } });
      expect(preset(b, "tonight").line).toMatch(/^Runs /);
      // One undo shape on every act: the toast, the toast after Undo, and here what is sent after the window.
      expect(Object.keys(preset(b, "1h").undo)).toEqual(["line", "kept", "send"]);
      expect(preset(b, "1h").undo.kept).toBe("Kept “Task t”.");
    }
  });

  it("After the Claude limit resets: unknown (with Connect), known, passed", async () => {
    store.upsert(row("t"));
    let p = preset(await view("t"), "after_limit_reset");
    expect(p.state).toEqual({ allowed: false, reason: "Tidegap does not know when your limit resets: Claude Code does not share its limits yet." });
    expect(p.act).toEqual({ key: "connect_claude_code", label: "Connect it" });
    reset = () => ({ at: new Date(T0 + 2 * HOUR), source: "usage" });
    p = preset(await view("t"), "after_limit_reset");
    expect([p.state.allowed, p.time]).toEqual([true, "13:45"]);
    reset = () => ({ at: new Date(T0 - HOUR), source: "usage" });
    p = preset(await view("t"), "after_limit_reset");
    expect([p.state.allowed, p.time]).toEqual([true, "11:45"]);
  });

  it("a preset never moves a task earlier: the reason says when it runs", async () => {
    store.upsert(row("t", { scheduledFor: iso(paris("2026-12-05T23:00:00")) }));
    const b = await view("t");
    expect(preset(b, "tonight").state).toEqual({ allowed: false, reason: "It already runs later, at 23:00." });
    expect(preset(b, "1h").time).toBe("tomorrow 00:00");
  });

  it("each preset: the write lands in the hours the preview named", async () => {
    for (const p of ["1h", "tonight", "tomorrow_morning"]) {
      store.upsert(row("t"));
      const b = await view("t");
      const choice = preset(b, p);
      expect(choice.state.allowed, p).toBe(true);
      const written = await send(choice.undo.send);
      if (choice.hours) within(written, choice.hours);
    }
  });

  it("Pick a time: the three ways, their first values, and the write agrees with each preview", async () => {
    store.upsert(row("t"));
    const pick = (await view("t")).pick;
    expect(pick.modes.map((m: any) => [m.mode, m.label, m.fields])).toEqual([
      ["exact", "Exact", ["day", "time"]],
      ["day", "Cleanest that day", ["day"]],
      ["before", "Cleanest before", ["day", "time"]],
    ]);
    // The first time is an hour after now, on the 30-minute step the times are offered at.
    expect(pick.values).toMatchObject({ day: "2026-12-05", time: "13:00" });
    expect(pick.head).toBe("Pick a time");
    expect(pick.hint).toBe("exact or cleanest");

    const exact = await view("t", "&mode=exact&day=2026-12-06&time=03:00");
    expect(exact.line).toBe("Runs Sun 6 Dec at 03:00. No carbon choice.");
    expect(exact.undo.line).toBe("Moved to Sun 6 Dec · runs 03:00.");
    expect(await send(exact.undo.send)).toBe(paris("2026-12-06T03:00:00"));

    store.upsert(row("t"));
    const day = await view("t", "&mode=day&day=2026-12-06");
    // One hour, or the first and the last of the hours as clean as the cleanest (the write picks one of them).
    // The day's hours only: never the next day's 00:00.
    // The mock feed is the sample curve: the band's word, no number, and the sample's sentence.
    expect(day.line).toMatch(/^Runs (Sun 6 Dec at \d\d:\d\d|Sun 6 Dec between \d\d:\d\d and \d\d:\d\d) · (very clean|clean|average|dirty|very dirty)$/);
    expect([day.line.startsWith(day.runs), day.grams, day.sample]).toEqual([true, null, "Sample curve: synthetic, not a measurement."]);
    expect(day.undo.send.body).toEqual({ day_start: iso(paris("2026-12-06T00:00:00")), day_end: iso(paris("2026-12-06T23:59:00")) });
    within(await send(day.undo.send), day.hours);
    expect(store.get("t")!.scheduledFor! < iso(paris("2026-12-07T00:00:00"))).toBe(true);

    store.upsert(row("t"));
    const before = await view("t", "&mode=before&day=2026-12-05&time=20:00");
    expect(before.undo.send.body).toEqual({ deadline: iso(paris("2026-12-05T20:00:00")) });
    within(await send(before.undo.send), before.hours);
  });

  it("refused picks: the error under its field and Move's reason", async () => {
    store.upsert(row("t", { deadline: iso(paris("2026-12-05T23:59:00")), repeat: "daily", seriesId: "s1" }));
    const passed = await view("t", "&mode=exact&day=2026-12-05&time=10:00");
    expect(passed.error).toEqual({ field: "time", text: "That time has passed. Pick a time after 11:40." });
    expect(passed.go).toEqual({ allowed: false, reason: "Move needs a later time" });
    expect((await view("t", "&mode=day&day=2026-12-04")).error).toEqual({ field: "day", text: "That day is over. Pick a later day." });
    at(paris("2026-12-05T23:30:00"));
    expect((await view("t", "&mode=day&day=2026-12-05")).error).toEqual({ field: "day", text: "That day is over. Pick a later day." });
    at(T0);
    expect((await view("t", "&mode=exact&day=2026-12-07&time=10:00")).error).toEqual({
      field: "time",
      text: "A daily task cannot move past its next run, tomorrow 23:59. Pick an earlier time.",
    });
    expect((await view("t", "&mode=exact&day=2026-13-40&time=10:00")).error).toEqual({ field: "day", text: "Pick a valid day and time." });
    expect((await get("t", "&mode=sideways")).status).toBe(400);
  });

  it("the night the clocks go forward: the day is 23 hours, a time in the gap runs after it", async () => {
    at(Date.parse("2027-03-27T20:00:00+01:00"));
    store.upsert(row("t", { scheduledFor: iso(now - MIN), deadline: iso(now + 3 * DAY) }));
    const day = await view("t", "&mode=day&day=2027-03-28");
    expect(Date.parse(day.undo.send.body.day_end) - Date.parse(day.undo.send.body.day_start)).toBe(23 * HOUR - MIN);
    const gap = await view("t", "&mode=exact&day=2027-03-28&time=02:30");
    expect(gap.undo.send.body).toEqual({ at: "2027-03-28T01:00:00.000Z" });
    expect(gap.line).toBe("Runs Sun 28 Mar at 03:00. No carbon choice.");
  });

  it("a carbon limit: the hours under it only; none under it refuses the choice as the write would", async () => {
    // Only the mock curve's cleanest night hours are under this limit; today's hours before 20:00 are all over it.
    store.upsert(row("t", { carbonBudgetG: 0.0001 }));
    const b = await view("t");
    // The mock curve's night hours are clamped to 0: never printed as "0 g/kWh".
    expect(preset(b, "tonight").line).toMatch(/ · very clean$/);
    expect(preset(b, "tonight").grams).toBeNull();
    const before = await view("t", "&mode=before&day=2026-12-05&time=20:00");
    expect(before.error).toEqual({ field: "time", text: "No hour then keeps this task under its carbon limit of 0.0 g CO₂e." });
    expect(before.go.allowed).toBe(false);
    // The write refuses the same pick (and fails the task): the preview never offers it.
    const out = await handleApi(ctx, "POST", "/api/tasks/t/reschedule", new URLSearchParams(), { deadline: iso(paris("2026-12-05T20:00:00")) });
    expect(out.status).toBe(409);
  });

  it("a series' preset past its next run is off with the same words as a picked time; no limit-reset preset off Claude", async () => {
    reset = () => ({ at: new Date(T0 + 3 * DAY), source: "usage" });
    store.upsert(row("t", { deadline: iso(paris("2026-12-05T23:59:00")), repeat: "daily", seriesId: "s1" }));
    expect(preset(await view("t"), "after_limit_reset").state).toEqual({
      allowed: false,
      reason: "A daily task cannot move past its next run, tomorrow 23:59. Pick an earlier time.",
    });
    store.upsert(row("o", { bodyJson: JSON.stringify({ type: "provider_call", provider: "openai", model: "gpt-4o", prompt: "p" }) }));
    expect((await view("o")).presets.map((p: any) => p.preset)).toEqual(["1h", "tonight", "tomorrow_morning"]);
  });

  it("a command task moves as any task; a task that cannot move: never (it ended, 409 with the reason) or not now (running)", async () => {
    store.upsert(row("cmd", { bodyJson: JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "", command: { run: "make", cwd: "/w" } }) }));
    const cmd = await view("cmd");
    expect(cmd.state).toEqual({ allowed: true });
    expect(cmd.presets.length).toBeGreaterThan(0);
    expect(preset(cmd, "1h").undo.send).toEqual({ method: "POST", path: "/api/tasks/cmd/postpone", body: { preset: "1h" } });
    store.upsert(row("done", { status: "completed", completedAt: iso(T0 - DAY) }));
    const done = await get("done");
    expect(done.status).toBe(409);
    expect((done.body as any).reason).toBe("This task cannot move now.");
    store.upsert(row("run", { status: "running" }));
    const run = await view("run");
    expect(run.state).toEqual({ allowed: false, reason: "Run now and Move are off while a task runs." });
    expect(run.presets).toEqual([]);
    expect((await get("nope")).status).toBe(404);
  });
  it("Pick a time offers days and times ready to draw: Today, Tomorrow, then dates; 24-hour times every 30 minutes", async () => {
    store.upsert(row("t", { deadline: iso(paris("2026-12-05T23:59:00")) }));
    const pick = (await view("t")).pick;
    expect(pick.choices.days.slice(0, 3)).toEqual([
      { value: "2026-12-05", label: "Today" },
      { value: "2026-12-06", label: "Tomorrow" },
      { value: "2026-12-07", label: "Mon 7 Dec" },
    ]);
    expect(pick.choices.days).toHaveLength(14);
    expect(pick.choices.days.at(-1)).toEqual({ value: "2026-12-18", label: "Fri 18 Dec" });
    const times = pick.choices.times.map((t: any) => t.value);
    expect(times.slice(0, 3)).toEqual(["00:00", "00:30", "01:00"]);
    // The deadline's 23:59 is a first value off the step: it is offered, in its place.
    expect(times.slice(-2)).toEqual(["23:30", "23:59"]);
    expect(pick.choices.times.every((t: any) => t.value === t.label)).toBe(true);
    expect(pick.values.finish_by).toEqual({ day: "2026-12-05", time: "23:59" });
    // Every first value is one of the choices.
    for (const v of [pick.values.day, pick.values.finish_by.day]) expect(pick.choices.days.map((d: any) => d.value)).toContain(v);
    for (const v of [pick.values.time, pick.values.finish_by.time]) expect(times).toContain(v);
  });

  it("Pick a time's days stop at a repeating task's next run, and keep a far deadline's day", async () => {
    store.upsert(row("t", { deadline: iso(paris("2026-12-05T23:59:00")), repeat: "daily", seriesId: "s1" }));
    expect((await view("t")).pick.choices.days.map((d: any) => d.label)).toEqual(["Today", "Tomorrow"]);
    store.upsert(row("t", { deadline: iso(paris("2026-12-30T10:00:00")) }));
    const days = (await view("t")).pick.choices.days;
    expect(days.at(-1)).toEqual({ value: "2026-12-30", label: "Wed 30 Dec" });
  });

  it("the presets' note comes with the presets only, never with a picked time's preview", async () => {
    store.upsert(row("t"));
    expect((await view("t")).note).toBe("These choices never move a task earlier. You can undo a move for 5 seconds.");
    for (const q of ["&mode=exact&day=2026-12-06&time=03:00", "&mode=day&day=2026-12-06", "&mode=before&day=2026-12-06&time=09:00"]) expect((await view("t", q)).note).toBeUndefined();
  });

  it("a live forecast: the grams of the hour it runs at; a value the feed left out is never printed as 0", async () => {
    // A measured feed (not the sample curve): 40 g/kWh at 10:00 UTC each day, more after it; with `gap`, that hour of 6 Dec is missing.
    const live = (gap: boolean): ApiContext["feed"] => ({
      // Two names: the page server caches a forecast by its feed's source.
      source: gap ? "electricityMaps" : "entsoe",
      async fetchForecast(region: string, hours: number) {
        const start = Math.floor(now / HOUR) * HOUR;
        const entries = Array.from({ length: hours }, (_, i) => {
          const g = gap && i === 24 ? (null as unknown as number) : 40 + (i % 24) * 10;
          return { datetime: iso(start + i * HOUR), carbonIntensityGCo2PerKwh: g, band: "clean" as const };
        });
        return { region, source: gap ? ("electricityMaps" as const) : ("entsoe" as const), generatedAt: iso(now), kind: "forecast" as const, entries };
      },
    });
    ctx = { ...ctx, feed: live(false) };
    store.upsert(row("t"));
    const day = await view("t", "&mode=day&day=2026-12-06");
    expect([day.grams, day.sample]).toEqual(["40 g/kWh", null]);
    expect(day.line).toBe(`${day.runs} · very clean 40 g/kWh`);
    // A missing hour (null from the feed) reads as the cleanest by the picker; its number is not printed.
    ctx = { ...ctx, feed: live(true) };
    const gap = await view("t", "&mode=day&day=2026-12-06");
    expect(gap.grams).toBeNull();
    expect(gap.line).not.toMatch(/g\/kWh/);
  });
});
