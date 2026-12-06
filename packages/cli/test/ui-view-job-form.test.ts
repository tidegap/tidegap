/**
 * The job form's words (redesign U26): `POST /api/view/job-form/check`
 * answers the errors of touched fields only, why Save is off, the guarantee
 * of each cadence, the first run, the folder hint and the zone's name;
 * `GET /api/view/job-form` the form's read side. Shot clock: Sat 5 Dec 2026
 * 11:40 in Paris.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockGridFeed, Scheduler, TaskStore, type GridFeed } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { handleApi, type ApiContext } from "../src/ui/api.js";
import { isJobPreviewRoute } from "../src/ui/jobs-api.js";
import { jobRecord } from "./fixtures/view-jobs.js";

const T0 = Date.parse("2026-12-05T11:40:00+01:00");

describe("the job form's view and check", () => {
  let dir: string;
  let store: TaskStore;
  let scheduler: Scheduler;
  let ctx: ApiContext;

  const make = (feed: GridFeed) => {
    scheduler = new Scheduler({ store, feed, signing: false, eager: false, rng: () => 0, defaultRegion: "FR", now: () => new Date(T0) } as ConstructorParameters<typeof Scheduler>[0]);
    ctx = {
      store,
      dbPath: join(dir, "queue.db"),
      feed,
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "unknown",
      now: () => new Date(T0),
      caller: "page",
      scheduler,
    };
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-job-form-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    make(mockGridFeed(() => new Date(T0)));
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const check = async (fields: Record<string, unknown>, touched: string[] = [], c: ApiContext = ctx) =>
    (await handleApi(c, "POST", "/api/view/job-form/check", new URLSearchParams("tz=Europe/Paris"), { fields, touched })).body as Record<string, any>;
  const prompt = { title: "Summarize inbox", runner: "prompt", prompt: "Summarize my inbox.", provider: "claude-code", cadence: { kind: "weekdays" }, window: { start: "00:00", end: "08:00" }, time_zone: "Europe/Paris" };

  it("an untouched form answers no error; Save says what to fill in", async () => {
    const body = await check({ runner: "prompt", cadence: { kind: "daily" } });
    expect(body.errors).toEqual({});
    expect(body.save).toEqual({ allowed: false, reason: "Fill in Title, Prompt to save." });
  });

  it("each field error, for touched fields only, and the Fix line beside Save", async () => {
    const bad = {
      title: " ",
      runner: "command",
      command: "",
      cwd: "relative/dir",
      cadence: { kind: "weekly", days: [] },
      window: { start: "25:00", end: "08:00" },
      time_zone: "Mars/Olympus",
      until: "someday",
      count: 0,
      caps: { retries: 11 },
    };
    const all = await check(bad, ["*"]);
    expect(all.errors).toEqual({
      title: "Give the job a title.",
      command: "Enter the command to run.",
      cwd: "Use ~ or a full path.",
      "cadence.days": "Pick at least one day.",
      "window.start": "Use a time from 00:00 to 23:59.",
      time_zone: "Unknown time zone.",
      until: "Use a date such as 2026-12-14.",
      count: "Use a whole number of runs from 1 to 1,000.",
      caps: expect.stringMatching(/^[A-Z].*\.$/),
    });
    expect(all.save.reason).toBe("Fix 9 fields to save: Title, Command, Folder, Days, Window start, Time zone, End date, Number of runs, Limits");
    const some = await check(bad, ["title", "window"]);
    expect(Object.keys(some.errors)).toEqual(["title", "window.start"]);
    expect(some.save.reason).toBe("Fix 2 fields to save: Title, Window start");
    expect((await check({ ...prompt, cadence: { kind: "hours", every: 1 }, window: null }, ["cadence"])).errors).toEqual({ "cadence.every": "Every N hours needs a whole N from 2 to 168." });
    expect((await check({ ...prompt, cadence: { kind: "hours", every: 6 } }, ["window"])).errors).toEqual({ "window.start": "A window works with every day, weekdays or some days." });
    expect((await check({ ...prompt, window: { start: "08:00", end: "08:00" } }, ["window"])).errors).toEqual({ "window.end": "The window needs two different times." });
    expect((await check({ ...prompt, until: "2026-12-01" }, ["until"])).errors).toEqual({ until: "Pick a day from today on." });
    expect((await check({ ...prompt, prompt: "" }, ["prompt"])).errors).toEqual({ prompt: "Enter the prompt." });
  });

  it("each cadence gives its design sentence", async () => {
    const g = async (cadence: unknown, window: unknown = null) => (await check({ ...prompt, cadence, window })).guarantee;
    expect(await g({ kind: "weekdays" }, { start: "00:00", end: "08:00" })).toBe("Runs every weekday between 00:00 and 08:00, at the cleanest hour.");
    expect(await g({ kind: "weekdays" })).toBe("Runs once every weekday, Monday to Friday, at the cleanest hour of the day.");
    expect(await g({ kind: "weekly", days: ["mon", "wed", "fri"] }, { start: "22:00", end: "06:00" })).toBe("Runs every Mon, Wed and Fri between 22:00 and 06:00 the next morning, at the cleanest hour.");
    expect(await g({ kind: "hours", every: 6 })).toBe("Runs about every 6 hours: at most 6 hours apart, at least 3, each time at the cleanest hour in between.");
    expect(await g({ kind: "daily" }, { start: "22:00", end: "08:00" })).toBe("Runs every day between 22:00 and 08:00 the next morning, at the cleanest hour.");
    expect(await g({ kind: "daily" })).toBe("Runs about once a day: at most 24 hours apart, at least 12, each time at the cleanest hour in between.");
    expect(await g({ kind: "weekly", days: ["sun"] })).toBe("Runs once every Sun, at the cleanest hour of the day.");
  });

  it("the first run from the forecast; a missing forecast says so and Save still works", async () => {
    const body = await check(prompt);
    expect(body.save).toEqual({ allowed: true });
    expect(body.first_run.text).toMatch(/^First run Mon 7 Dec \d\d:\d\d · [a-z ]+ · \d+ g\/kWh · picked from the forecast; later runs pick their own hour$/);
    scheduler.previewProviderCall = async () => Promise.reject(new Error("forecast offline"));
    const missing = await check(prompt);
    expect(missing.first_run).toEqual({ text: "Could not check the first run: the forecast is not available yet. Save works; the hour is picked when the forecast covers it.", tone: "warn" });
    expect(missing.save).toEqual({ allowed: true });
  });

  it("a folder in Documents gets the hint on a Mac; an unknown zone gets no zone name; the zone's name", async () => {
    const body = await check({ ...prompt, cwd: "~/Documents/reports" });
    expect(body.folder_hint).toBe(
      process.platform === "darwin" ? "This folder is in Documents: macOS must let Tidegap's background service read it. System Settings › Privacy & Security › Files and Folders." : null,
    );
    expect((await check({ ...prompt, cwd: "~/work" })).folder_hint).toBeNull();
    expect((await check({ ...prompt, time_zone: "Nowhere/Land" })).zone).toBeNull();
    expect((await check(prompt)).zone.label).toMatch(/^Paris \((CET|GMT\+1)\)( · this (Mac|computer))?$/);
  });

  it("the check counts in the job preview limit", () => {
    expect(isJobPreviewRoute("POST", ["view", "job-form", "check"])).toBe(true);
    expect(isJobPreviewRoute("POST", ["jobs", "preview"])).toBe(true);
    expect(isJobPreviewRoute("GET", ["view", "job-form", "check"])).toBe(false);
    expect(isJobPreviewRoute("POST", ["view", "job-form"])).toBe(false);
  });

  it("the read side: a new form with templates, an ended job read-only with Remove, a removed one, a reader", async () => {
    const form = async (q: string, c: ApiContext = ctx) => (await handleApi(c, "GET", "/api/view/job-form", new URLSearchParams(`tz=Europe/Paris${q}`))).body as Record<string, any>;
    const fresh = await form("");
    expect([fresh.title, fresh.read_only, fresh.values.time_zone, fresh.templates.length]).toEqual(["New job", null, "Europe/Paris", 2]);
    expect(fresh.limits_line).toMatch(/^Limits: from Settings · /);
    const tpl = await form("&template=inbox-summary");
    expect(tpl.values).toMatchObject({ title: "Morning inbox summary", cadence: { kind: "weekdays" }, window: { start: "00:00", end: "08:00" } });
    store.insertJob(jobRecord("e", "Holiday promo copy", { status: "ended", endReason: "count", endedAt: "2026-11-30T01:00:00.000Z" }));
    const ended = await form("&job=e");
    expect(ended.read_only).toEqual({ line: "This job ended 30 Nov: its runs are done. An ended job cannot be edited.", remove: "Remove…" });
    expect(ended.title).toBe("Edit “Holiday promo copy”");
    store.insertJob(jobRecord("r", "Old", { status: "removed" }));
    expect((await form("&job=r")).read_only.line).toBe("This job was removed. Changes can no longer be saved.");
    store.insertJob(jobRecord("c", "Labels", { template: { runner: "command", command: "TOKEN=x ~/bin/labels.sh", secrets: [] } }));
    expect((await form("&job=c")).values.command).toBe("TOKEN=x ~/bin/labels.sh");
    const reader = await form("&job=c", { ...ctx, canAuthorJobs: false });
    expect(reader.values.command).toBeNull();
    expect(reader.read_only.line).toMatch(/^You can look at this job but not change it/);
    expect((await handleApi(ctx, "GET", "/api/view/job-form", new URLSearchParams("job=none"))).status).toBe(404);
  });
});
