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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleApi, type ApiContext } from "../src/ui/api.js";
import { isJobFormCheckRoute, isJobPreviewRoute } from "../src/ui/jobs-api.js";
import { jobRecord } from "./fixtures/view-jobs.js";

const T0 = Date.parse("2026-12-05T11:40:00+01:00");

describe("the job form's view and check", () => {
  let dir: string;
  let store: TaskStore;
  let scheduler: Scheduler;
  let ctx: ApiContext;

  const make = (feed: GridFeed) => {
    scheduler = new Scheduler({ store, feed, signing: false, eager: false, rng: () => 0, defaultRegion: "FR" });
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
      // Never the real secrets file: the names the server knows here.
      jobSecretNames: () => ["RIVER_API_KEY"],
    };
  };

  beforeEach(() => {
    // The scheduler reads the wall clock (deadline checks, forecast horizon): pin it to the shot clock.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-job-form-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    make(mockGridFeed(() => new Date(T0)));
  });
  afterEach(() => {
    vi.useRealTimers();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const check = async (fields: Record<string, unknown>, touched: string[] = [], c: ApiContext = ctx) =>
    (await handleApi(c, "POST", "/api/view/job-form/check", new URLSearchParams("tz=Europe/Paris"), { fields, touched })).body as Record<string, any>;
  const prompt = { title: "Summarize inbox", runner: "prompt", prompt: "Summarize my inbox.", provider: "claude-code", cadence: { kind: "weekdays" }, window: { start: "00:00", end: "08:00" }, time_zone: "Europe/Paris" };

  it("a form the check accepts is a form the save accepts, over generated forms", async () => {
    // `createJob` reads the wall clock; the end dates here are decades away from it on either side.
    const command = { title: "Nightly report", runner: "command", command: "./report.sh", secrets: ["RIVER_API_KEY"], cadence: { kind: "daily" }, window: { start: "00:00", end: "06:00" }, time_zone: "Europe/Paris" };
    const values: Record<string, unknown[]> = {
      title: ["", " ", 5, null, "Report"],
      runner: ["bogus", "prompt", "command", null],
      prompt: ["", null, 5, "Summarize."],
      command: ["ls -la", "", null],
      provider: ["bogus", null, "anthropic", "claude-code"],
      model: ["", null, "claude-sonnet-4-5"],
      tools: ["bogus", "web", "files", "none", null],
      cwd: ["", "rel/dir", "~/x", "/tmp/x", "~bob/x", null],
      secrets: [["A"], ["a b"], "A", [], null],
      cadence: [{ kind: "daily" }, { kind: "daily", x: 1 }, { kind: "weekly", days: ["mon"] }, { kind: "weekly", days: [] }, { kind: "weekly", days: ["xyz"] }, { kind: "hours", every: 6 }, { kind: "hours", every: "6" }, { kind: "hours", every: 1 }, { kind: "bogus" }, null],
      window: [null, { start: "00:00", end: "08:00" }, { start: "22:00", end: "02:00" }, { start: "9:00", end: "17:00" }, { start: "08:00", end: "08:00" }, { start: "00:00", end: "08:00", x: 1 }],
      time_zone: ["Europe/Paris", "America/New_York", "Mars/Olympus", "", 5],
      notify: ["every_run", "failures", "bogus", null],
      until: ["2099-01-01", "2020-01-01", "", 5, "someday", null],
      count: [3, "3", 0, 1001, null, ""],
      caps: [null, {}, { retries: 2 }, { retries: 11 }, { constructor: null }, { bogus: 1 }, { command_timeout_s: "none" }],
      bogus: [1],
      caps_set: [[]],
      revision: [3],
    };
    let seed = 11;
    const rand = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    const forms: Record<string, unknown>[] = [];
    for (const base of [prompt, command]) {
      forms.push({ ...base });
      for (const [key, list] of Object.entries(values)) for (const v of list) forms.push({ ...base, [key]: v });
    }
    const keys = Object.keys(values);
    for (let i = 0; i < 150; i++) {
      const form: Record<string, unknown> = { ...(rand(2) === 0 ? prompt : command) };
      for (let k = 0; k < 2 + rand(2); k++) {
        const key = keys[rand(keys.length)]!;
        form[key] = values[key]![rand(values[key]!.length)];
      }
      forms.push(form);
    }
    let accepted = 0;
    for (const form of forms) {
      const body = await check(form, ["*"]);
      const { revision: _r, ...input } = form;
      const saved = await handleApi(ctx, "POST", "/api/jobs", new URLSearchParams(), input);
      const label = JSON.stringify(form);
      if (body.save.allowed) {
        accepted++;
        expect([label, saved.status, (saved.body as { error?: string }).error]).toEqual([label, 201, undefined]);
      } else {
        // Every refusal names a field and a sentence; none echoes what was typed.
        expect(Object.keys(body.errors).length, label).toBeGreaterThan(0);
        for (const sentence of Object.values(body.errors) as string[]) expect(sentence, label).toMatch(/^[A-Z].*[.:]$/);
      }
    }
    expect(accepted).toBeGreaterThan(40);
    expect(forms.length - accepted).toBeGreaterThan(80);
  });

  it("an untouched form answers no error; Save says what to fill in", async () => {
    const body = await check({ runner: "prompt", cadence: { kind: "daily" } });
    expect(body.errors).toEqual({});
    expect(body.save).toEqual({
      allowed: false,
      reason: "Fill in Title, Prompt to save.",
      // The same sentence in parts: the page links each field's name to its field and searches no string.
      reason_parts: [{ text: "Fill in " }, { field: "title", label: "Title" }, { text: ", " }, { field: "prompt", label: "Prompt" }, { text: " to save." }],
    });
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
    expect(some.save.reason_parts).toEqual([{ text: "Fix 2 fields to save: " }, { field: "title", label: "Title" }, { text: ", " }, { field: "window.start", label: "Window start" }]);
    // The days' word is the form's own (the label of the days' group).
    expect((await check({ ...prompt, cadence: { kind: "weekly", days: [] } }, ["*"])).save.reason_parts).toContainEqual({ field: "cadence.days", label: "Days" });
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

  it("the first run in parts: the bold time, the band chip, the small note, the toast", async () => {
    const body = await check(prompt);
    const fr = body.first_run;
    expect(fr.at).toMatch(/^First run Mon 7 Dec \d\d:\d\d$/);
    expect(fr.band).toEqual({ band: expect.any(String), word: expect.any(String) });
    expect(fr.note).toMatch(/^\d+ g\/kWh · picked from the forecast; later runs pick their own hour$/);
    expect(fr.text).toBe(`${fr.at} · ${fr.band.word} · ${fr.note}`);
    expect(fr.toast).toBe(`Job saved. ${fr.at}.`);
    // A forecast hour without an intensity: no band, no grams, never "0 g/kWh".
    scheduler.previewProviderCall = async () => ({ scheduledFor: "2026-12-07T03:00:00.000Z", intensityGCo2PerKwh: null }) as never;
    const none = (await check(prompt)).first_run;
    expect(none.band).toBeNull();
    expect(none.note).toBe("picked from the forecast; later runs pick their own hour");
    expect(none.text).not.toMatch(/g\/kWh/);
  });

  it("secret states beside each name: set, not set with the line that sets it, never a value", async () => {
    const command = { title: "Nightly", runner: "command", command: "./r.sh", secrets: ["RIVER_API_KEY", "MAIL_PASSWORD", "bad name"], cadence: { kind: "daily" }, time_zone: "Europe/Paris" };
    const body = await check(command);
    expect(body.secrets).toEqual([
      { name: "RIVER_API_KEY", state: "set", label: "set", copy: null },
      { name: "MAIL_PASSWORD", state: "not_set", label: "not set", copy: "tidegap jobs secrets set MAIL_PASSWORD" },
    ]);
    expect(body.secrets_note).toBeNull();
    expect((await check(prompt)).secrets).toEqual([]);
    const unread = await check(command, [], { ...ctx, jobSecretNames: () => { throw new Error("no file"); } });
    expect(unread.secrets.map((x: { state: string }) => x.state)).toEqual(["unknown", "unknown"]);
    expect(unread.secrets_note).toBe("Could not read the secret names.");
    store.insertJob(jobRecord("s", "Labels", { template: { runner: "command", command: "./l.sh", secrets: ["MAIL_PASSWORD"] } }));
    const edit = (await handleApi(ctx, "GET", "/api/view/job-form", new URLSearchParams("job=s"))).body as Record<string, any>;
    expect(edit.secrets).toEqual([{ name: "MAIL_PASSWORD", state: "not_set", label: "not set", copy: "tidegap jobs secrets set MAIL_PASSWORD" }]);
    // A caller that may only read jobs gets no names and no states, in the answer or the check.
    const reader = { ...ctx, canAuthorJobs: false };
    const readOnly = (await handleApi(reader, "GET", "/api/view/job-form", new URLSearchParams("job=s"))).body as Record<string, any>;
    expect([readOnly.values.secrets, readOnly.secrets]).toEqual([[], []]);
    expect((await check(command, [], reader)).secrets).toEqual([]);
  });

  it("an edit: the job changed elsewhere turns Save off with the conflict words; a removed job is read-only", async () => {
    store.insertJob(jobRecord("j", "Inbox", {}));
    const job = store.getJob("j")!;
    const at = async (revision: number, id = "j") =>
      (await handleApi(ctx, "POST", "/api/view/job-form/check", new URLSearchParams("tz=Europe/Paris"), { fields: { ...prompt, revision }, touched: [], job_id: id })).body as Record<string, any>;
    const fresh = await at(job.revision);
    expect([fresh.save, fresh.changed_elsewhere, fresh.read_only]).toEqual([{ allowed: true }, null, null]);
    const stale = await at(job.revision - 1);
    expect(stale.changed_elsewhere).toEqual({ title: "This job changed while you edited it.", body: "Reload shows the new version; the fields you typed stay.", action: "Reload", save_off: "Save is off until you reload." });
    expect(stale.save).toEqual({ allowed: false, reason: "Save is off until you reload.", reason_parts: [{ text: "Save is off until you reload." }] });
    const view = (await handleApi(ctx, "GET", "/api/view/job-form", new URLSearchParams("job=j"))).body as Record<string, any>;
    expect(view.conflict).toEqual(stale.changed_elsewhere);
    const gone = await at(1, "nope");
    expect([gone.read_only, gone.save]).toEqual([{ line: "This job does not exist any more." }, { allowed: false, reason: "This job does not exist any more.", reason_parts: [{ text: "This job does not exist any more." }] }]);
  });

  it("Discard names the changed fields in the form's words, or is null when nothing changed", async () => {
    const ask = async (fields: Record<string, unknown>, given: Record<string, unknown>) =>
      ((await handleApi(ctx, "POST", "/api/view/job-form/check", new URLSearchParams("tz=Europe/Paris"), { fields, touched: [], given })).body as Record<string, any>).discard;
    expect(await ask(prompt, { ...prompt, secrets: [], model: "" })).toBeNull();
    expect(await ask({ ...prompt, cadence: { kind: "daily" }, window: null }, prompt)).toEqual({
      title: "Discard your changes?",
      body: "You changed Repeats and Window in “Summarize inbox”. Closing now loses them.",
      keep: "Keep editing",
      discard: "Discard",
    });
    expect((await ask({ ...prompt, until: "2027-01-01" }, prompt)).body).toBe("You changed Until in “Summarize inbox”. Closing now loses it.");
    expect((await ask({ title: "x" }, {})).body).toBe("You changed Title in “x”. Closing now loses it.");
  });

  it("the choices the form draws: values and words, Runs on with the default and each unavailable one off with its reason", async () => {
    const readiness = { runners: { source: "snapshot", providers: ["claude-code", "anthropic"], unknown: ["ollama"] } };
    const c = { ...ctx, readiness: async () => readiness } as unknown as ApiContext;
    const body = (await handleApi(c, "GET", "/api/view/job-form", new URLSearchParams("tz=Europe/Paris"))).body as Record<string, any>;
    const ch = body.choices;
    expect(ch.days.map((d: { label: string }) => d.label)).toEqual(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);
    expect(ch.days[0].value).toBe("mon");
    expect(ch.cadence.map((x: { value: string }) => x.value)).toEqual(["daily", "weekdays", "weekly", "hours"]);
    expect(ch.until.map((x: { label: string }) => x.label)).toEqual(["No end", "A date", "A number of runs"]);
    expect(ch.notify.map((x: { value: string }) => x.value)).toEqual(["every_run", "failures", "summary"]);
    expect(ch.tools.map((x: { value: string }) => x.value)).toEqual(["none", "files", "web"]);
    expect(ch.runner.map((x: { label: string }) => x.label)).toEqual(["A prompt", "A command, then a summary"]);
    // An unavailable place is off; its option's text carries the short reason (nothing is listed under the field).
    const off = (o: { label: string }) => expect.stringMatching(/^(OpenAI|Gemini) · \S+ — no (OpenAI|Gemini) key$/);
    expect(ch.runs_on).toEqual([
      { provider: "claude-code", model: null, label: "Claude Code · default model", default: true, disabled: false, reason: null, option: "Claude Code · default model", warning: null },
      { provider: "anthropic", model: null, label: expect.stringMatching(/^Anthropic · (?!claude-)\S+$/), default: false, disabled: false, reason: null, option: expect.stringMatching(/^Anthropic · \S+$/), warning: null },
      { provider: "openai", model: null, label: expect.stringMatching(/^OpenAI · /), default: false, disabled: true, reason: "There is no OpenAI key.", option: off({ label: "" }), warning: null },
      { provider: "gemini", model: null, label: expect.stringMatching(/^Gemini · /), default: false, disabled: true, reason: "There is no Gemini key.", option: off({ label: "" }), warning: null },
      { provider: "ollama", model: null, label: expect.stringMatching(/^Ollama · /), default: false, disabled: false, reason: null, option: expect.stringMatching(/^Ollama · /), warning: null },
    ]);
    expect(ch.runs_on[2].option).toBe(`${ch.runs_on[2].label} — no OpenAI key`);
    // The window's times: every half hour, as selects; turned on, a window starts at the answer's default.
    expect(ch.window_times.length).toBe(48);
    expect(ch.window_times.slice(0, 3)).toEqual([{ value: "00:00", label: "00:00" }, { value: "00:30", label: "00:30" }, { value: "01:00", label: "01:00" }]);
    expect(body.window_default).toEqual({ start: "00:00", end: "08:00" });
    // Runners not known: nothing is off.
    expect(((await handleApi(ctx, "GET", "/api/view/job-form", new URLSearchParams())).body as Record<string, any>).choices.runs_on.every((x: { disabled: boolean }) => !x.disabled)).toBe(true);
    // A job's own model stays listed beside its provider.
    store.insertJob(jobRecord("m", "Model", { template: { runner: "prompt", prompt: "Hi.", provider: "anthropic", model: "claude-haiku-4-5", tools: "none" } }));
    const edit = (await handleApi(c, "GET", "/api/view/job-form", new URLSearchParams("job=m"))).body as Record<string, any>;
    expect(edit.choices.runs_on[2]).toEqual({ provider: "anthropic", model: "claude-haiku-4-5", label: "Anthropic · haiku-4-5", default: false, disabled: false, reason: null, option: "Anthropic · haiku-4-5", warning: null });
    // A saved job whose place is unavailable now: its own choice stays on and chosen, with the reason as a warning; switching TO another unavailable place is off.
    store.insertJob(jobRecord("o", "Gone key", { template: { runner: "prompt", prompt: "Hi.", provider: "openai", model: "gpt-x-own", tools: "none" }, window: { start: "22:15", end: "06:00" } }));
    const stays = (await handleApi(c, "GET", "/api/view/job-form", new URLSearchParams("job=o"))).body as Record<string, any>;
    const openai = stays.choices.runs_on.filter((x: { provider: string }) => x.provider === "openai");
    expect(openai.map((x: { model: string | null; disabled: boolean; warning: string | null }) => [x.model, x.disabled, x.warning])).toEqual([
      [null, true, null],
      ["gpt-x-own", false, "There is no OpenAI key."],
    ]);
    expect(stays.choices.runs_on.find((x: { provider: string }) => x.provider === "gemini").disabled).toBe(true);
    expect((await check({ ...stays.values, revision: stays.revision }, ["*"])).save).toEqual({ allowed: true });
    // A saved window time off the half hour stays in the list, in order.
    expect(stays.choices.window_times.map((t: { value: string }) => t.value)).toContain("22:15");
    expect(stays.choices.window_times.findIndex((t: { value: string }) => t.value === "22:15")).toBe(45);
    const zones = ch.time_zone as { value: string; label: string }[];
    expect(zones.length).toBeGreaterThan(100);
    expect(zones.find((z) => z.value === "Europe/Paris")?.label).toMatch(/^Paris \((CET|GMT\+1)\)/);
    expect(body.limits.map((l: { key: string }) => l.key)).toEqual(expect.arrayContaining(["llm_timeout_s", "retries"]));
    expect(body.limits.find((l: { key: string }) => l.key === "retries")).toEqual({ key: "retries", label: "Retries", value: expect.stringMatching(/retr/), from: "settings" });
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

  it("the check has its own limit, apart from the job previews", () => {
    expect(isJobFormCheckRoute("POST", ["view", "job-form", "check"])).toBe(true);
    expect(isJobPreviewRoute("POST", ["view", "job-form", "check"])).toBe(false);
    expect(isJobPreviewRoute("POST", ["jobs", "preview"])).toBe(true);
    expect(isJobFormCheckRoute("GET", ["view", "job-form", "check"])).toBe(false);
    expect(isJobFormCheckRoute("POST", ["view", "job-form"])).toBe(false);
  });

  it("the read side: a new form with templates, an ended job read-only with Remove, a removed one, a reader", async () => {
    const form = async (q: string, c: ApiContext = ctx) => (await handleApi(c, "GET", "/api/view/job-form", new URLSearchParams(`tz=Europe/Paris${q}`))).body as Record<string, any>;
    const fresh = await form("");
    expect([fresh.title, fresh.read_only, fresh.values.time_zone, fresh.templates.length]).toEqual(["New job", null, "Europe/Paris", 2]);
    expect(fresh.limits_line).toMatch(/^Limits: from Settings · /);
    const tpl = await form("&template=inbox-summary");
    expect(tpl.values).toMatchObject({ title: "Morning inbox summary", cadence: { kind: "weekdays" }, window: { start: "00:00", end: "08:00" } });
    store.insertJob(jobRecord("e", "Holiday promo copy", { status: "ended", endReason: "count", endedAt: "2026-11-30T01:00:00.000Z", window: { start: "00:00", end: "06:00" }, until: "2026-11-30T22:59:00.000Z" }));
    const ended = await form("&job=e");
    // Design "job-read-only": the job's own title and its group's tag, the reason, what it did, and Remove… with the job pane's question.
    expect(ended.read_only).toMatchObject({ line: "This job ended 30 Nov: its runs are done. An ended job cannot be edited.", remove: "Remove…", title: "Holiday promo copy", tag: { text: "Ended", tone: null }, icon: "info" });
    expect(ended.read_only.rows.map((r: { label: string }) => r.label)).toEqual(["Runs", "Repeated", "Ran", "Prompt"]);
    expect(ended.read_only.rows[0].value).toMatch(/^A prompt · /);
    expect(ended.read_only.rows[1].value).toBe("Every day, 00:00–06:00, until 30 Nov");
    expect(ended.read_only.rows[2].value).toBe("0 times");
    expect(ended.read_only.remove_state).toEqual({ allowed: true, confirm: { title: "Remove the job “Holiday promo copy”?", body: "Nothing waits to run. This cannot be undone.", keep: expect.any(String), go: "Remove job" } });
    expect(ended.title).toBe("Edit “Holiday promo copy”");
    store.insertJob(jobRecord("r", "Old", { status: "removed" }));
    expect((await form("&job=r")).read_only.line).toBe("This job was removed. Changes can no longer be saved.");
    store.insertJob(jobRecord("c", "Labels", { template: { runner: "command", command: "TOKEN=x ~/bin/labels.sh", secrets: [] } }));
    expect((await form("&job=c")).values.command).toBe("TOKEN=x ~/bin/labels.sh");
    const reader = await form("&job=c", { ...ctx, canAuthorJobs: false });
    expect(reader.values.command).toBeNull();
    expect(reader.read_only.line).toMatch(/^You can look at this job but not change it/);
    // A reader: the lock, what comes next, and no Remove.
    expect(reader.read_only).toMatchObject({ title: "Labels", tag: { text: "Planned", tone: null }, icon: "lock", remove: null, remove_state: null });
    expect(reader.read_only.rows.map((r: { label: string }) => r.label)).toEqual(["Runs", "Repeats", "Next run", "Tell me"]);
    expect((await form("&job=r")).read_only).toMatchObject({ tag: null, remove: null });
    expect((await handleApi(ctx, "GET", "/api/view/job-form", new URLSearchParams("job=none"))).status).toBe(404);
  });

  it("the values the read side gives are values the check and the save take back as they are", async () => {
    const form = async (q: string) => (await handleApi(ctx, "GET", "/api/view/job-form", new URLSearchParams(`tz=Europe/Paris${q}`))).body as Record<string, any>;
    const tpl = await form("&template=inbox-summary");
    expect((await check(tpl.values, ["*"])).save).toEqual({ allowed: true });
    const made = await handleApi(ctx, "POST", "/api/jobs", new URLSearchParams(), tpl.values);
    expect(made.status).toBe(201);
    const id = (made.body as { job_id: string }).job_id;
    const edit = await form(`&job=${id}`);
    expect(Object.keys(edit.values)).not.toContain("caps_set");
    expect(Array.isArray(edit.caps_set)).toBe(true);
    expect((await check({ ...edit.values, revision: edit.revision }, ["*"])).save).toEqual({ allowed: true });
    const saved = await handleApi(ctx, "POST", `/api/jobs/${id}/update`, new URLSearchParams(), { ...edit.values, revision: edit.revision });
    expect(saved.status).toBe(200);
  });
});
