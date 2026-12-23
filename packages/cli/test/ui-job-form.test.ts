/**
 * The new page's job form (ui/job-form.js), its layout and controls:
 * it draws the answer of `GET /api/view/job-form` for a new job, a template
 * and an edit, keeps what was typed across Runs, Repeats and Until, asks
 * `POST /api/view/job-form/check` for the schedule's sentence, the first run
 * and the folder hint, and puts untrusted text in as text only
 * (docs/spec/ui-client-api.md "Job form").
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WORDS } from "../src/ui/views/words.js";
import { doc, FakeEl, installNextDom, texts, win } from "./fixtures/page-dom.js";

installNextDom();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const jobForm = (await import("../ui/job-form.js")) as Any;
const { ApiError } = (await import("../ui/api.js")) as Any;

const HINTS = {
  prompt: "A prompt goes to a model or to Claude Code; its answer is the result.",
  command: "It runs on this Mac as you, through the shell, while nobody watches. Add only a command you trust.",
  secrets: "passed to the command as environment variables",
  secretValue: "Set its value in a terminal; values never show on this page.",
  summary: "The summary step has no tools: it only reads the output.",
  notify: "Through the channels set in Settings › Notifications.",
  window: "A window works with every day, weekdays or some days.",
};
const ZONE = { value: "Europe/Paris", label: "Paris (CET)" };

/** Choices as the server gives them (`choices`). */
const F = WORDS.form;
const CHOICES = {
  runner: [
    { value: "prompt", label: F.aPrompt },
    { value: "command", label: F.aCommand },
  ],
  tools: [
    { value: "none", label: F.toolsNone },
    { value: "files", label: F.toolsFiles },
    { value: "web", label: F.toolsWeb },
  ],
  cadence: [
    { value: "daily", label: F.everyDay },
    { value: "weekdays", label: F.weekdays },
    { value: "weekly", label: F.someDays },
    { value: "hours", label: F.everyFewHours },
  ],
  until: [
    { value: "none", label: F.noEnd },
    { value: "date", label: F.aDate },
    { value: "count", label: F.aNumberOfRuns },
  ],
  notify: [
    { value: "every_run", label: F.everyRun },
    { value: "failures", label: F.onlyFailures },
    { value: "summary", label: F.onlySummary },
  ],
  days: [
    { value: "mon", label: "Mon" },
    { value: "tue", label: "Tue" },
    { value: "wed", label: "Wed" },
    { value: "thu", label: "Thu" },
    { value: "fri", label: "Fri" },
    { value: "sat", label: "Sat" },
    { value: "sun", label: "Sun" },
  ],
  runs_on: [
    { provider: "claude-code", model: null, label: "Claude Code", default: true, disabled: false, reason: null, option: "Claude Code", warning: null },
    { provider: "openai", model: null, label: "OpenAI · gpt-6-sol", default: false, disabled: true, reason: "There is no OpenAI key.", option: "OpenAI · gpt-6-sol — no OpenAI key", warning: null },
    { provider: "gemini", model: "gemini-own", label: "Gemini · own", default: false, disabled: false, reason: "There is no Gemini key.", option: "Gemini · own", warning: "There is no Gemini key." },
  ],
  window_times: ["00:00", "01:00", "05:00", "06:00", "08:00", "22:00"].map((t) => ({ value: t, label: t })),
  time_zone: [ZONE, { value: "Asia/Tokyo", label: "Tokyo (JST)" }],
};
/** The answer for a new job, as the server sends it. */
function newAnswer(values: Any = {}): Any {
  return {
    version: 12,
    tz: "Europe/Paris",
    hints: HINTS,
    title: "New job",
    job_id: null,
    revision: null,
    values: { runner: "prompt", provider: "claude-code", tools: "none", cadence: { kind: "daily" }, notify: "every_run", time_zone: "Europe/Paris", ...values },
    read_only: null,
    zone: ZONE,
    limits_line: "Limits: from Settings · 30 min, 1 retry after 30 min",
    templates: [],
    choices: CHOICES,
    save: "Save job",
  };
}

/** The answer for an existing job. */
function editAnswer(values: Any = {}): Any {
  return {
    ...newAnswer(),
    title: "Edit “Nightly report”",
    job_id: "job-night",
    revision: 4,
    values: {
      title: "Nightly report",
      runner: "command",
      prompt: "In three lines: sign-ups, revenue, anything unusual.",
      command: "./scripts/nightly-report.sh --since yesterday",
      provider: "anthropic",
      model: null,
      tools: null,
      cwd: "~/projects/reports",
      secrets: ["RIVER_API_KEY"],
      cadence: { kind: "weekly", days: ["mon", "wed", "fri"] },
      window: { start: "22:00", end: "06:00" },
      time_zone: "Europe/Paris",
      notify: "failures",
      caps: null,
      until: null,
      count: 12,
      ...values,
    },
    caps_set: [],
    guarantee: "Runs every Mon, Wed and Fri between 22:00 and 06:00 the next morning, at the cleanest hour.",
    save: "Save changes",
    conflict: { title: "This job changed while you edited it.", body: "Reload shows the new version; the fields you typed stay.", action: "Reload", save_off: "Save is off until you reload." },
  };
}

const CHECKED = {
  tz: "Europe/Paris",
  errors: {},
  save: { allowed: true },
  guarantee: "Runs once every day at the cleanest hour of the day.",
  first_run: { text: "First run Mon 7 Dec 03:00 · very clean · 31 g/kWh · picked from the forecast; later runs pick their own hour", tone: "ok" },
  folder_hint: null,
  zone: ZONE,
};

function mount(answer: Any, { route = { view: "jobs", form: { id: answer?.job_id ?? null }, query: "" }, check = (_b: Any): Any => CHECKED, save = (_p: string, _b: Any): Any => ({ job_id: "job-new" }) } = {}) {
  const header = new FakeEl("div");
  header.setAttribute("class", "vh");
  const title = new FakeEl("h1");
  title.setAttribute("id", "view-title");
  title.textContent = "Jobs";
  header.append(title);
  const root = new FakeEl("div");
  doc.body.append(header, root);
  const views: Any[] = [];
  const checks: Any[] = [];
  const saves: Any[] = [];
  const refused: Any[] = [];
  const headers: Any[] = [];
  const toasts: Any[] = [];
  const ctx: Any = {
    words: WORDS,
    route,
    offline: () => false,
    // The app's go, as far as the form needs it: the router asks the view's mayLeave before it moves.
    go: async (hash: string) => {
      const view = handles.get(root);
      if (view?.mayLeave && !(await view.mayLeave(hash))) return;
      win.location.hash = hash;
    },
    refused: (label: string, err: Error) => refused.push([label, err.message]),
    toasts: { show: (t: Any) => (toasts.push(t), { dismiss: () => {} }) },
    // The shell's setHeader, as far as the form uses it: the title and the way back.
    setHeader: (parts: Any = {}) => {
      headers.push(parts);
      title.textContent = parts.title ?? "Jobs";
    },
    api: {
      view: async (name: string, params: Any = {}) => {
        views.push({ name, ...params });
        if (answer instanceof Error) throw answer;
        return answer;
      },
      post: async (path: string, body: Any) => {
        if (path.startsWith("/api/view/job-form/check")) {
          checks.push(body);
          return check(body);
        }
        saves.push([path, body]);
        return save(path, body);
      },
    },
  };
  const handle = jobForm.render(root, { ...WORDS }, ctx);
  handles.set(root, handle);
  return { root, title, header, handle, ctx, views, checks, saves, refused, headers, toasts };
}

/** Each mounted form's handle, by its root. */
const handles = new WeakMap<FakeEl, Any>();
const jobFormHandle = (root: FakeEl): Any => handles.get(root);

const settle = async () => {
  await vi.advanceTimersByTimeAsync(jobForm.CHECK_PAUSE_MS + 50);
};
const buttonNamed = (root: FakeEl, label: string) => root.querySelectorAll("button").find((b) => b.textContent === label)!;
const radio = (root: FakeEl, label: string) => root.querySelectorAll("[role=radio]").find((b) => b.textContent === label)!;
const control = (root: FakeEl, key: string) => root.querySelector(`[data-k=${key}]`)!;
const type = (el: FakeEl, value: string) => {
  el.value = value;
  el.fire("input");
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the job form draws the server's answer", () => {
  it("a new job: the answer's title as the heading (through the shell's setHeader), which takes the focus, and the way back", async () => {
    const { root, title, views, headers } = mount(newAnswer());
    expect(texts(root)).toContain(WORDS.loading.loading);
    // Before the answer: the word list's "New job", with the way back already there.
    expect(headers[0]).toMatchObject({ title: WORDS.form.newJob, back: { label: WORDS.form.back } });
    await settle();
    expect(views).toEqual([{ name: "job-form" }]);
    expect(title.textContent).toBe("New job");
    expect(headers.at(-1).back).toBe(headers[0].back);
    expect(doc.activeElement).toBe(title);
  });

  it("the sections in order, each label from the word list and each hint from the answer", async () => {
    const { root } = mount(newAnswer());
    await settle();
    expect(root.querySelectorAll(".fs h4").map((x) => x.textContent)).toEqual([WORDS.form.whatItDoes, WORDS.form.when, WORDS.form.until, WORDS.form.tellMe]);
    const words = texts(root);
    for (const w of [WORDS.form.title, WORDS.form.runs, WORDS.form.aPrompt, WORDS.form.aCommand, WORDS.form.prompt, WORDS.form.tools, WORDS.form.folder, WORDS.jobs.repeats, WORDS.form.everyDay, WORDS.form.weekdays, WORDS.form.someDays, WORDS.form.everyFewHours, WORDS.form.timeZone, WORDS.form.noEnd, WORDS.form.aDate, WORDS.form.aNumberOfRuns, WORDS.form.everyRun, WORDS.form.onlyFailures, WORDS.form.onlySummary, HINTS.prompt, HINTS.notify, ZONE.label, "Limits: from Settings · 30 min, 1 retry after 30 min", WORDS.form.cancel, "Save job"]) {
      expect([w, words.includes(w)]).toEqual([w, true]);
    }
    // Tools: a native select of the three values, the default chosen.
    const tools = control(root, "tools");
    expect(tools.tagName).toBe("select");
    expect(tools.children.map((o) => [o.getAttribute("value"), o.textContent])).toEqual([
      ["none", WORDS.form.toolsNone],
      ["files", WORDS.form.toolsFiles],
      ["web", WORDS.form.toolsWeb],
    ]);
    expect(tools.value).toBe("none");
    expect(radio(root, WORDS.form.aPrompt).getAttribute("aria-checked")).toBe("true");
    expect(radio(root, WORDS.form.everyDay).getAttribute("aria-checked")).toBe("true");
    expect(radio(root, WORDS.form.noEnd).getAttribute("aria-checked")).toBe("true");
    expect(radio(root, WORDS.form.everyRun).getAttribute("aria-checked")).toBe("true");
  });

  it("asks the check once the form is drawn, with no touched field, and draws its sentence and first run", async () => {
    const { root, checks } = mount(newAnswer());
    await settle();
    expect(checks).toHaveLength(1);
    expect(checks[0].touched).toEqual([]);
    expect(checks[0].fields).toMatchObject({ runner: "prompt", cadence: { kind: "daily" }, time_zone: "Europe/Paris", notify: "every_run" });
    expect(root.querySelector(".call.a")!.textContent).toBe(CHECKED.guarantee);
    expect(root.querySelector(".ftr .prev")!.textContent).toBe(CHECKED.first_run.text);
  });

  it("a template's values fill the form; the route's template goes to the view", async () => {
    const answer = newAnswer({ title: "Nightly report", runner: "command", command: "", prompt: "Summarize this output in three short lines.", window: { start: "00:00", end: "06:00" } });
    const { root, views } = mount(answer, { route: { view: "jobs", form: { id: null }, query: "template=nightly-report" } });
    await settle();
    expect(views).toEqual([{ name: "job-form", template: "nightly-report" }]);
    expect(control(root, "title").value).toBe("Nightly report");
    expect(radio(root, WORDS.form.aCommand).getAttribute("aria-checked")).toBe("true");
    expect(texts(root)).toContain(HINTS.command);
    expect(control(root, "summarize").hasAttribute("checked")).toBe(true);
    expect(control(root, "prompt").value).toBe("Summarize this output in three short lines.");
    expect(texts(root)).toContain(HINTS.summary);
  });

  it("an edit: the job's values, the answer's sentence until the check answers, and the answer's Save", async () => {
    const { root, title, views } = mount(editAnswer(), { check: () => new Promise(() => {}) });
    await settle();
    expect(views).toEqual([{ name: "job-form", job: "job-night" }]);
    expect(title.textContent).toBe("Edit “Nightly report”");
    expect(control(root, "command").value).toBe("./scripts/nightly-report.sh --since yesterday");
    expect(root.querySelectorAll(".jfo-secret .mono").map((x) => x.textContent)).toEqual(["RIVER_API_KEY"]);
    expect(texts(root)).toContain(HINTS.secrets);
    expect(texts(root)).toContain(HINTS.secretValue);
    expect(radio(root, WORDS.form.someDays).getAttribute("aria-checked")).toBe("true");
    expect(radio(root, WORDS.form.aNumberOfRuns).getAttribute("aria-checked")).toBe("true");
    expect(control(root, "count").value).toBe("12");
    expect(radio(root, WORDS.form.onlyFailures).getAttribute("aria-checked")).toBe("true");
    expect(root.querySelector(".call.a")!.textContent).toBe(editAnswer().guarantee);
    expect(buttonNamed(root, "Save changes")).toBeTruthy();
    // While the check runs, the footer shows the spinner, no words of its own.
    expect(root.querySelector(".ftr .prev")!.getAttribute("aria-busy")).toBe("true");
  });

  it("untrusted text goes in as input values and text nodes, never as markup", async () => {
    const evil = "<img src=x onerror=alert(1)>";
    const { root } = mount(editAnswer({ title: evil, command: evil, cwd: evil, secrets: [evil] }));
    await settle();
    expect(control(root, "title").value).toBe(evil);
    expect(control(root, "command").value).toBe(evil);
    expect(control(root, "cwd").value).toBe(evil);
    expect(root.querySelectorAll("img")).toHaveLength(0);
    expect(root.querySelector(".jfo-secret .mono")!.textContent).toBe(evil);
  });
});

describe("what was typed stays", () => {
  it("Runs: the prompt typed stays when the command is chosen and back; the command part draws its trust note and secrets", async () => {
    const { root, checks } = mount(newAnswer());
    await settle();
    type(control(root, "title"), "Inbox");
    type(control(root, "prompt"), "Read my mail.");
    radio(root, WORDS.form.aCommand).click();
    expect(texts(root)).toContain(HINTS.command);
    expect(root.querySelector(".call.w")!.textContent).toBe(HINTS.command);
    expect(texts(root)).toContain(HINTS.secrets);
    expect(control(root, "title").value).toBe("Inbox");
    type(control(root, "command"), "./run.sh");
    radio(root, WORDS.form.aPrompt).click();
    expect(control(root, "prompt").value).toBe("Read my mail.");
    radio(root, WORDS.form.aCommand).click();
    expect(control(root, "command").value).toBe("./run.sh");
    await settle();
    // A command job without the summary sends no prompt and no tools.
    const last = checks.at(-1).fields;
    expect(last).toMatchObject({ runner: "command", command: "./run.sh", secrets: [] });
    expect("prompt" in last).toBe(false);
    expect("tools" in last).toBe(false);
  });

  it("secrets: a name is added with Add or Enter, once", async () => {
    const { root } = mount(newAnswer({ runner: "command", command: "x" }));
    await settle();
    type(control(root, "secret-new"), "MAIL_PASSWORD");
    buttonNamed(root, WORDS.form.add).click();
    type(control(root, "secret-new"), "MAIL_PASSWORD");
    control(root, "secret-new").fire("keydown", { key: "Enter" });
    type(control(root, "secret-new"), "RIVER_KEY");
    control(root, "secret-new").fire("keydown", { key: "Enter" });
    expect(root.querySelectorAll(".jfo-secret .mono").map((x) => x.textContent)).toEqual(["MAIL_PASSWORD", "RIVER_KEY"]);
    expect(control(root, "secret-new").getAttribute("placeholder")).toBe(WORDS.form.addSecret);
  });

  it("Repeats: every few hours draws its number, named by its word; another kind and back keeps it; a schedule change asks the check again", async () => {
    const { root, checks } = mount(newAnswer());
    await settle();
    expect(control(root, "every")).toBeNull();
    radio(root, WORDS.form.everyFewHours).click();
    const every = control(root, "every");
    expect(every.getAttribute("type")).toBe("number");
    expect(every.getAttribute("aria-label")).toBe(WORDS.form.everyFewHours);
    type(control(root, "every"), "6");
    radio(root, WORDS.form.weekdays).click();
    expect(control(root, "every")).toBeNull();
    radio(root, WORDS.form.everyFewHours).click();
    expect(control(root, "every").value).toBe("6");
    await settle();
    expect(checks.at(-1).fields.cadence).toEqual({ kind: "hours", every: 6 });
    // Typing stops before the check is asked: several changes, one check.
    expect(checks).toHaveLength(2);
  });

  it("Until: a date or a number, each named by its label; only the chosen one is sent", async () => {
    const { root, checks } = mount(newAnswer());
    await settle();
    radio(root, WORDS.form.aDate).click();
    expect(control(root, "until").getAttribute("type")).toBe("date");
    expect(control(root, "until").getAttribute("aria-label")).toBe(WORDS.form.endDate);
    type(control(root, "until"), "2026-12-24");
    radio(root, WORDS.form.aNumberOfRuns).click();
    type(control(root, "count"), "5");
    await settle();
    expect(checks.at(-1).fields).toMatchObject({ until: null, count: 5 });
    radio(root, WORDS.form.aDate).click();
    expect(control(root, "until").value).toBe("2026-12-24");
    await settle();
    expect(checks.at(-1).fields).toMatchObject({ until: "2026-12-24", count: null });
  });

  it("the folder hint is the check's, under the folder", async () => {
    const hint = "This folder is in Documents: macOS must let Tidegap's background service read it. System Settings › Privacy & Security › Files and Folders.";
    const { root } = mount(newAnswer(), { check: (b: Any) => ({ ...CHECKED, folder_hint: b.fields.cwd?.startsWith("~/Documents") ? hint : null }) });
    await settle();
    expect(texts(root)).not.toContain(hint);
    type(control(root, "cwd"), "~/Documents/reports");
    await settle();
    expect(root.querySelectorAll(".jfo-warn").find((x) => !x.hidden)!.textContent).toBe(hint);
  });
});

describe("the check while typing", () => {
  it("waits for the typing to stop: no check during the pause, one check after it with the last text", async () => {
    const { root, checks } = mount(newAnswer());
    await settle();
    expect(checks).toHaveLength(1);
    for (const text of ["W", "We", "Wee", "Week"]) {
      type(control(root, "title"), text);
      await vi.advanceTimersByTimeAsync(jobForm.CHECK_PAUSE_MS - 50);
    }
    expect(checks).toHaveLength(1);
    await settle();
    expect(checks).toHaveLength(2);
    expect(checks[1].fields.title).toBe("Week");
  });

  it("never draws an older check's answer over a newer one", async () => {
    const pending: Any[] = [];
    const firstRun = (text: string) => ({ ...CHECKED, first_run: { text, tone: "ok" } });
    const { root } = mount(newAnswer(), { check: () => (pending.length ? new Promise((resolve) => pending.push(resolve)) : (pending.push(null), CHECKED)) });
    await settle();
    type(control(root, "title"), "Weekly");
    await settle();
    type(control(root, "title"), "Weekly report");
    await settle();
    expect(pending).toHaveLength(3);
    pending[2](firstRun("First run of the newer check"));
    await vi.advanceTimersByTimeAsync(0);
    pending[1](firstRun("First run of the older check"));
    await vi.advanceTimersByTimeAsync(0);
    expect(root.querySelector(".ftr .prev")!.textContent).toBe("First run of the newer check");
  });
});

describe("leaving and saving", () => {
  it("a form that left asks no check: a typed change waiting, or a field losing the focus as it goes", async () => {
    const { root, handle, checks } = mount(newAnswer());
    await settle();
    const before = checks.length;
    type(control(root, "title"), "Inbox");
    handle.leave();
    // The fields leave the page: a focusout fires on each.
    control(root, "title").fire("focusout");
    await settle();
    expect(checks).toHaveLength(before);
  });

  it("Cancel and the way back go to the Jobs list, or to the job's pane for an edit", async () => {
    const a = mount(newAnswer());
    await settle();
    buttonNamed(a.root, WORDS.form.cancel).click();
    await settle();
    expect(win.location.hash).toBe("#/jobs");
    a.handle.leave();
    win.location.hash = "";
    doc.body.replaceChildren();
    const b = mount(editAnswer());
    await settle();
    b.headers.at(-1).back.onClick();
    await settle();
    expect(win.location.hash).toBe("#/jobs/job/job-night");
  });

  it("Save on a new job sends the set fields and opens the new job's pane", async () => {
    const { root, saves } = mount(newAnswer());
    await settle();
    type(control(root, "title"), "Inbox");
    type(control(root, "prompt"), "Read my mail.");
    buttonNamed(root, "Save job").click();
    await settle();
    expect(saves).toHaveLength(1);
    expect(saves[0][0]).toBe("/api/jobs");
    expect(saves[0][1]).toEqual({ title: "Inbox", runner: "prompt", prompt: "Read my mail.", tools: "none", notify: "every_run", cadence: { kind: "daily" }, time_zone: "Europe/Paris", provider: "claude-code" });
    expect(win.location.hash).toBe("#/jobs/job/job-new");
  });

  it("Save on an edit sends only what changed and the revision", async () => {
    const { root, saves } = mount(editAnswer(), { save: () => ({ job_id: "job-night" }) });
    await settle();
    type(control(root, "title"), "Nightly numbers");
    buttonNamed(root, "Save changes").click();
    await settle();
    expect(saves).toEqual([["/api/jobs/job-night/update", { title: "Nightly numbers", revision: 4 }]]);
  });

  it("Save on an edit that switches Runs sends every set field: the update route starts the other runner from an empty template", async () => {
    const { root, saves } = mount(editAnswer(), { save: () => ({ job_id: "job-night" }) });
    await settle();
    radio(root, WORDS.form.aPrompt).click();
    buttonNamed(root, "Save changes").click();
    await settle();
    expect(saves).toHaveLength(1);
    expect(saves[0][1]).toMatchObject({ runner: "prompt", title: "Nightly report", prompt: "In three lines: sign-ups, revenue, anything unusual.", cwd: "~/projects/reports", provider: "anthropic", notify: "failures", revision: 4 });
    // No template field goes as null (the route refuses tools: null); the command's own fields are left out.
    expect(Object.entries(saves[0][1]).filter(([, v]) => v === null).map(([k]) => k)).toEqual([]);
    expect(["command", "secrets"].filter((k) => k in saves[0][1])).toEqual([]);
  });

  it("Save on an edit that switches a prompt job to a command sends no tools: null", async () => {
    const answer = editAnswer({ runner: "prompt", tools: "files", command: null, secrets: null });
    const { root, saves } = mount(answer, { save: () => ({ job_id: "job-night" }) });
    await settle();
    radio(root, WORDS.form.aCommand).click();
    type(control(root, "command"), "./run.sh");
    buttonNamed(root, "Save changes").click();
    await settle();
    expect(saves[0][1]).toMatchObject({ runner: "command", command: "./run.sh", cwd: "~/projects/reports", provider: "anthropic", revision: 4 });
    expect("tools" in saves[0][1]).toBe(false);
  });

  it("Save on an unchanged edit sends nothing and opens the job's pane", async () => {
    const { root, saves } = mount(editAnswer());
    await settle();
    buttonNamed(root, "Save changes").click();
    await settle();
    expect(saves).toEqual([]);
    expect(win.location.hash).toBe("#/jobs/job/job-night");
  });

  it("A number of runs left empty is sent empty, so the check can name it", async () => {
    const { root, checks } = mount(newAnswer());
    await settle();
    radio(root, WORDS.form.aNumberOfRuns).click();
    await settle();
    expect(checks.at(-1).fields.count).toBe("");
  });

  it("a change typed while Save's check runs: the check is asked again and the save sends what that check saw", async () => {
    const slowCheck = () => new Promise((resolve) => setTimeout(() => resolve(CHECKED), 1000));
    const { root, saves, checks } = mount(newAnswer(), { check: slowCheck });
    await vi.advanceTimersByTimeAsync(1500);
    type(control(root, "title"), "Inbox");
    type(control(root, "prompt"), "Read my mail.");
    await vi.advanceTimersByTimeAsync(1500);
    const before = checks.length;
    buttonNamed(root, "Save job").click();
    type(control(root, "title"), "Inbox two");
    await vi.advanceTimersByTimeAsync(5000);
    expect(saves).toHaveLength(1);
    expect(saves[0][1].title).toBe("Inbox two");
    expect(checks.at(-1).fields.title).toBe("Inbox two");
    expect(checks.length).toBeGreaterThan(before + 1);
  });

  it("a refused save is the server's sentence, and the form stays as typed", async () => {
    const { root, refused } = mount(newAnswer(), {
      save: () => {
        throw new ApiError(400, "title is required");
      },
    });
    await settle();
    buttonNamed(root, "Save job").click();
    await settle();
    expect(refused).toEqual([["Save job", "title is required"]]);
    expect(buttonNamed(root, "Save job")).toBeTruthy();
  });

  it("a create whose job stayed in the ledger opens that job with the server's sentence, so Save is not pressed twice", async () => {
    const sentence = "the ledger is busy (another process held its write lock too long) after the job was written: job job-left is in the ledger and its first run is job-left~1.";
    const { root, refused, toasts, saves } = mount(newAnswer(), {
      save: () => {
        throw new ApiError(409, sentence, { code: "job_left_in_ledger", body: { error: sentence, code: "job_left_in_ledger", job_id: "job-left", task_id: "job-left~1" } });
      },
    });
    await settle();
    type(control(root, "title"), "Inbox");
    type(control(root, "prompt"), "Read my mail.");
    buttonNamed(root, "Save job").click();
    await settle();
    expect(saves).toHaveLength(1);
    expect(refused).toEqual([]);
    expect(toasts).toEqual([{ text: sentence, tone: "error" }]);
    expect(win.location.hash).toBe("#/jobs/job/job-left");
  });
});

describe("a form that could not load", () => {
  it("a job that is not there: the server's sentence", async () => {
    const { root } = mount(new ApiError(404, "job not found", { body: { error: "job not found", text: "This job does not exist any more." } }), { route: { view: "jobs", form: { id: "job-gone" }, query: "" } });
    await settle();
    expect(texts(root)).toEqual(["This job does not exist any more."]);
  });

  it("no answer: the job's failed heading and Retry, which reads again", async () => {
    const { root, views, ctx } = mount(new Error("down"));
    await settle();
    expect(texts(root)).toContain(WORDS.loading.failed.job);
    expect(texts(root)).toContain(WORDS.loading.noAnswer);
    ctx.api.view = async () => newAnswer();
    buttonNamed(root, WORDS.loading.retry).click();
    await settle();
    expect(views).toHaveLength(1);
    expect(root.querySelectorAll(".fs")).toHaveLength(4);
  });
});

const ERRORS = { title: "Give the job a title.", prompt: "Enter the prompt.", cwd: "Use ~ or a full path." };
/** The check after Save on an empty form: three wrong fields. */
const REFUSED = {
  ...CHECKED,
  errors: ERRORS,
  save: {
    allowed: false,
    reason: "Fix 3 fields to save: Title, Prompt, Folder",
    reason_parts: [{ text: "Fix 3 fields to save: " }, { field: "title", label: "Title" }, { text: ", " }, { field: "prompt", label: "Prompt" }, { text: ", " }, { field: "cwd", label: "Folder" }],
  },
  save_fields: [
    { key: "title", label: "Title" },
    { key: "prompt", label: "Prompt" },
    { key: "cwd", label: "Folder" },
  ],
  first_run: null,
};
const DISCARD = { title: "Discard your changes?", body: "You changed Title in “Nightly report”. Closing now loses them.", keep: "Keep editing", discard: "Discard" };
const scrim = () => doc.body.querySelector(".scrim");

describe("the fields the answer gives", () => {
  it("Runs on: each place, an unavailable one off with its short reason in its own option; no reason lines under the field", async () => {
    const { root, checks } = mount({ ...newAnswer(), choices: CHOICES });
    await settle();
    const on = control(root, "provider");
    expect(on.children.map((o) => [o.textContent, o.getAttribute("disabled")])).toEqual([
      ["Claude Code", null],
      ["OpenAI · gpt-6-sol — no OpenAI key", ""],
      ["Gemini · own", null],
    ]);
    expect(texts(root)).not.toContain("There is no OpenAI key.");
    const warn = root.querySelector("#jfo-runs-on-warn")!;
    expect([warn.hidden, texts(warn)]).toEqual([true, []]);
    on.value = "openai|";
    on.fire("change");
    await settle();
    expect(checks.at(-1).fields).toMatchObject({ provider: "openai", model: null });
  });

  it("Runs on: the job's own unavailable place stays chosen with the server's warning under the field, described by it, and Save works", async () => {
    const { root, saves, checks } = mount({ ...editAnswer({ runner: "prompt", provider: "gemini", model: "gemini-own" }), choices: CHOICES });
    await settle();
    const on = control(root, "provider");
    expect(on.value).toBe("gemini|gemini-own");
    const warn = root.querySelector("#jfo-runs-on-warn")!;
    expect([warn.hidden, texts(warn)]).toEqual([false, ["There is no Gemini key."]]);
    expect(on.getAttribute("aria-describedby")).toContain("jfo-runs-on-warn");
    on.value = "claude-code|";
    on.fire("change");
    expect(warn.hidden).toBe(true);
    on.value = "gemini|gemini-own";
    on.fire("change");
    expect(texts(warn)).toEqual(["There is no Gemini key."]);
    type(control(root, "title"), "Nightly numbers");
    buttonNamed(root, "Save changes").click();
    await settle();
    expect(checks.at(-1).fields).toMatchObject({ provider: "gemini", model: "gemini-own" });
    expect(saves.map((x) => x[0])).toEqual(["/api/jobs/job-night/update"]);
  });

  it("the summary's model sits in the summary's field, under its prompt and above its hint, named by the word list", async () => {
    const { root } = mount(editAnswer({ provider: "claude-code" }));
    await settle();
    const model = control(root, "provider");
    const box = model.parentNode!;
    expect(box.querySelector('[data-k="summarize"]')).toBeTruthy();
    expect(model.getAttribute("aria-label")).toBe(WORDS.form.summaryModel);
    const order = box.children.map((c) => c.getAttribute("data-k") ?? c.textContent);
    expect(order.indexOf("prompt")).toBeLessThan(order.indexOf("provider"));
    expect(order.indexOf("provider")).toBeLessThan(order.indexOf(HINTS.summary));
    expect(texts(root)).not.toContain(WORDS.form.runsOn);
  });

  it("Some days: a pressed button per day in the answer's order; pressing one sends the days and names the field", async () => {
    const { root, checks } = mount({ ...newAnswer({ cadence: { kind: "weekly", days: ["mon"] } }), choices: CHOICES });
    await settle();
    const days = control(root, "days");
    // The group's name is the form's word for the field (the reason line and the error use it too).
    expect(days.getAttribute("aria-label")).toBe(WORDS.form.days);
    expect(days.querySelectorAll("button").map((b) => [b.textContent, b.getAttribute("aria-pressed")]).slice(0, 3)).toEqual([
      ["Mon", "true"],
      ["Tue", "false"],
      ["Wed", "false"],
    ]);
    buttonNamed(days, "Wed").click();
    await settle();
    expect(checks.at(-1).fields.cadence).toEqual({ kind: "weekly", days: ["mon", "wed"] });
    expect(checks.at(-1).touched).toContain("cadence.days");
    expect(buttonNamed(days, "Wed").getAttribute("aria-pressed")).toBe("true");
  });

  it("Only between: two selects of the answer's times; off they show greyed at the answer's default; for every few hours off with the reason and no window sent", async () => {
    const { root, checks } = mount({ ...newAnswer(), choices: CHOICES, window_default: { start: "00:00", end: "08:00" } });
    await settle();
    const start = () => control(root, "window-start");
    expect(start().tagName.toLowerCase()).toBe("select");
    expect(start().children.map((o) => o.textContent)).toEqual(CHOICES.window_times.map((t) => t.label));
    expect([start().value, control(root, "window-end").value, start().getAttribute("disabled")]).toEqual(["00:00", "08:00", ""]);
    expect(root.querySelector(".jfo-win")!.getAttribute("class")).toContain("off");
    const on = control(root, "window-on");
    on.checked = true;
    on.fire("change");
    await settle();
    expect(checks.at(-1).fields.window).toEqual({ start: "00:00", end: "08:00" });
    expect(start().getAttribute("disabled")).toBeNull();
    start().value = "22:00";
    start().fire("change");
    const end = control(root, "window-end");
    end.value = "06:00";
    end.fire("change");
    await settle();
    expect(checks.at(-1).fields.window).toEqual({ start: "22:00", end: "06:00" });
    // Off and on again: the last times come back.
    control(root, "window-on").checked = false;
    control(root, "window-on").fire("change");
    await settle();
    expect([checks.at(-1).fields.window, start().value]).toEqual([null, "22:00"]);
    control(root, "window-on").checked = true;
    control(root, "window-on").fire("change");
    await settle();
    expect(checks.at(-1).fields.window).toEqual({ start: "22:00", end: "06:00" });
    expect(texts(root)).toContain(WORDS.form.onlyBetween);
    expect(texts(root)).toContain(WORDS.form.and);
    radio(root, WORDS.form.everyFewHours).click();
    await settle();
    expect(control(root, "window-on").getAttribute("aria-disabled")).toBe("true");
    expect(texts(root)).toContain(HINTS.window);
    expect(root.querySelector("[data-k=window-start]")).toBeNull();
    expect(checks.at(-1).fields.window).toBeNull();
    expect(texts(root)).toContain(WORDS.form.every);
    expect(texts(root)).toContain(WORDS.form.hours);
  });

  it("Time zone: the answer's list, the job's zone chosen", async () => {
    const { root, checks } = mount({ ...newAnswer(), choices: CHOICES });
    await settle();
    const tz = control(root, "time_zone");
    expect(tz.children.map((o) => o.textContent)).toEqual(["Paris (CET)", "Tokyo (JST)"]);
    tz.value = "Asia/Tokyo";
    tz.fire("change");
    await settle();
    expect(checks.at(-1).fields.time_zone).toBe("Asia/Tokyo");
  });

  it("secrets: each name with its state from the check, the copy line for one not set, never a value", async () => {
    const { root } = mount(editAnswer({ secrets: ["RIVER_API_KEY", "MAIL_PASSWORD"] }), {
      check: () => ({
        ...CHECKED,
        secrets: [
          { name: "RIVER_API_KEY", state: "set", label: "set", copy: null },
          { name: "MAIL_PASSWORD", state: "not_set", label: "not set", copy: "tidegap jobs secrets set MAIL_PASSWORD" },
        ],
      }),
    });
    await settle();
    const rows = root.querySelectorAll(".jfo-secret");
    expect(rows.map((r) => texts(r))).toEqual([
      ["RIVER_API_KEY", "set", WORDS.form.removeSecret],
      ["MAIL_PASSWORD", "not set", WORDS.form.removeSecret],
    ]);
    expect(rows.map((r) => r.classList.contains("bad"))).toEqual([false, true]);
    expect(rows.map((r) => r.querySelector(".sdot")!.getAttribute("class"))).toEqual(["sdot o", "sdot w"]);
    expect(texts(root)).toContain("tidegap jobs secrets set MAIL_PASSWORD");
    expect(root.querySelectorAll("input[type=password]")).toHaveLength(0);
  });

  it("the limits: the answer's line, opening to its rows", async () => {
    const { root } = mount({ ...newAnswer(), limits: [{ key: "retries", label: "Retries", value: "1 retry", from: "settings" }] });
    await settle();
    const lim = root.querySelector("details.jfo-lim")!;
    expect(texts(lim)).toEqual(["Limits: from Settings · 30 min, 1 retry after 30 min", "Retries", "1 retry"]);
  });

  it("the first run in parts: the time in bold, the band chip and the note", async () => {
    const { root } = mount(newAnswer(), { check: () => ({ ...CHECKED, first_run: { text: "x", tone: "ok", at: "First run Mon 7 Dec 03:00", band: { band: "very_clean", word: "very clean" }, note: "31 g/kWh · picked from the forecast" } }) });
    await settle();
    const prev = root.querySelector(".ftr .prev")!;
    expect(prev.querySelector("b")!.textContent).toBe("First run Mon 7 Dec 03:00");
    expect(texts(prev)).toContain("very clean");
    expect(prev.querySelector("small")!.textContent).toBe("31 g/kWh · picked from the forecast");
  });
});

describe("errors and Save", () => {
  it("an untouched form shows no error; a field left sends its name and shows its error under it", async () => {
    const { root, checks } = mount(newAnswer(), { check: (b: Any) => ({ ...CHECKED, errors: b.touched.includes("title") ? { title: ERRORS.title } : {} }) });
    await settle();
    expect(checks[0].touched).toEqual([]);
    expect(root.querySelectorAll(".err")).toHaveLength(0);
    const title = control(root, "title");
    title.fire("focusout");
    await settle();
    expect(checks.at(-1).touched).toEqual(["title"]);
    const err = root.querySelector(".err")!;
    expect(err.textContent).toBe(ERRORS.title);
    expect(title.getAttribute("aria-invalid")).toBe("true");
    expect(title.getAttribute("aria-describedby")).toContain(err.getAttribute("id"));
  });

  it("a refused Save: every error under its field, the reason beside Save with the names as links, the focus on the first wrong field", async () => {
    const { root, checks, saves } = mount(newAnswer(), { check: (b: Any) => (b.touched.includes("*") ? REFUSED : CHECKED) });
    await settle();
    buttonNamed(root, "Save job").click();
    await settle();
    expect(checks.at(-1).touched).toContain("*");
    expect(saves).toEqual([]);
    expect(root.querySelectorAll(".err").map((e) => e.textContent)).toEqual([ERRORS.title, ERRORS.prompt, ERRORS.cwd]);
    expect(doc.activeElement).toBe(control(root, "title"));
    const prev = root.querySelector(".ftr .prev")!;
    expect(texts(prev).join("")).toBe("Fix 3 fields to save: Title, Prompt, Folder");
    // Off, Save stays a focusable button described by the reason; a click puts the focus on the first wrong field.
    const save = buttonNamed(root, "Save job");
    expect([save.getAttribute("aria-disabled"), save.getAttribute("disabled"), save.getAttribute("aria-describedby")]).toEqual(["true", null, prev.getAttribute("id")]);
    buttonNamed(prev, "Folder").click();
    expect(doc.activeElement).toBe(control(root, "cwd"));
    buttonNamed(root, "Save job").click();
    await settle();
    expect(doc.activeElement).toBe(control(root, "title"));
    expect(saves).toEqual([]);
  });

  it("the reason is built from its parts only: a part's text is text, a field's name is a link, the joined sentence is never read", async () => {
    const parts = { ...REFUSED, save: { allowed: false, reason: "IGNORED", reason_parts: [{ text: "Fill in " }, { field: "prompt", label: "<b>Prompt</b>" }, { text: " to save." }] } };
    const { root } = mount(newAnswer(), { check: (b: Any) => (b.touched.includes("*") ? parts : CHECKED) });
    await settle();
    buttonNamed(root, "Save job").click();
    await settle();
    const prev = root.querySelector(".ftr .prev")!;
    expect(texts(prev).join("")).toBe("Fill in <b>Prompt</b> to save.");
    expect(prev.querySelectorAll("b")).toHaveLength(0);
    buttonNamed(prev, "<b>Prompt</b>").click();
    expect(doc.activeElement).toBe(control(root, "prompt"));
  });

  it("the check fails: its words, Try again, and Save waits for the check", async () => {
    let down = true;
    const { root } = mount(newAnswer(), {
      check: () => {
        if (down) throw new ApiError(500, "boom");
        return CHECKED;
      },
    });
    await settle();
    expect(texts(root)).toEqual(expect.arrayContaining([WORDS.form.checkFailed, WORDS.form.checkFailedNote, WORDS.form.tryAgain, WORDS.form.needsCheck]));
    expect(buttonNamed(root, "Save job").getAttribute("aria-disabled")).toBe("true");
    down = false;
    buttonNamed(root, WORDS.form.tryAgain).click();
    await settle();
    expect(texts(root)).not.toContain(WORDS.form.checkFailed);
    expect(buttonNamed(root, "Save job").getAttribute("aria-disabled")).toBeNull();
  });

  it("checking: the card while Save waits for the check", async () => {
    let release: (v: Any) => void = () => {};
    let waiting = false;
    const { root } = mount(newAnswer(), { check: () => (waiting ? new Promise((r) => (release = r)) : CHECKED) });
    await settle();
    waiting = true;
    buttonNamed(root, "Save job").click();
    await vi.advanceTimersByTimeAsync(0);
    expect(texts(root)).toEqual(expect.arrayContaining([WORDS.form.checking, WORDS.form.checkingNote]));
    release(CHECKED);
    await settle();
    expect(texts(root)).not.toContain(WORDS.form.checking);
  });

  it("a saved job: the check's toast, or the word list's", async () => {
    const { root, toasts } = mount(newAnswer(), { check: () => ({ ...CHECKED, first_run: { ...CHECKED.first_run, toast: "Job saved. First run Mon 7 Dec 03:00." } }) });
    await settle();
    buttonNamed(root, "Save job").click();
    await settle();
    expect(toasts).toEqual([{ text: "Job saved. First run Mon 7 Dec 03:00." }]);
    expect(win.location.hash).toBe("#/jobs/job/job-new");
  });
});

describe("a job changed elsewhere", () => {
  const elsewhere = editAnswer().conflict;

  it("the check's conflict: its title, body and Reload; Save is off; Reload keeps the typed fields", async () => {
    let changed = true;
    const { root, views, saves } = mount(editAnswer(), { check: () => ({ ...CHECKED, changed_elsewhere: changed ? elsewhere : null, save: changed ? { allowed: false, reason: elsewhere.save_off } : { allowed: true } }) });
    await settle();
    type(control(root, "title"), "Nightly report v2");
    await settle();
    expect(texts(root)).toEqual(expect.arrayContaining([elsewhere.title, elsewhere.body, elsewhere.save_off]));
    expect(buttonNamed(root, "Save changes").getAttribute("aria-disabled")).toBe("true");
    buttonNamed(root, "Save changes").click();
    await settle();
    expect(saves).toEqual([]);
    changed = false;
    buttonNamed(root, "Reload").click();
    await settle();
    expect(views).toHaveLength(2);
    expect(control(root, "title").value).toBe("Nightly report v2");
    expect(texts(root)).not.toContain(elsewhere.title);
    expect(buttonNamed(root, "Save changes").getAttribute("aria-disabled")).toBeNull();
  });

  it("a save answered 409 draws the answer's conflict", async () => {
    const { root } = mount(editAnswer(), {
      save: () => {
        throw new ApiError(409, "conflict");
      },
    });
    await settle();
    type(control(root, "title"), "Nightly report v2");
    await settle();
    buttonNamed(root, "Save changes").click();
    await settle();
    expect(texts(root)).toEqual(expect.arrayContaining([elsewhere.title, elsewhere.save_off]));
  });
});

describe("a read-only job", () => {
  const REMOVE = { allowed: true, confirm: { title: "Remove the job “Holiday promo copy”?", body: "Nothing waits to run. This cannot be undone.", keep: "Keep", go: "Remove job" } };
  const ended = (more: Any = {}) => ({
    ...editAnswer(),
    read_only: {
      line: "This job ended on 1 Dec. It no longer runs.",
      title: "Holiday promo copy",
      tag: { text: "Ended", tone: null },
      icon: "info",
      remove: "Remove…",
      remove_state: REMOVE,
      rows: [{ label: "Runs", value: "A command" }, { label: "Repeated", value: "Every day, 00:00–06:00, until 30 Nov" }, { label: "Ran", value: "14 times · 3.1 g CO₂e" }],
      ...more,
    },
  });

  it("rows in place of the fields, the job's title and tag in the header, the server's reason, Close", async () => {
    const { root, checks, headers, title } = mount(ended());
    await settle();
    expect(checks).toEqual([]);
    expect(root.querySelectorAll("input, textarea, select")).toHaveLength(0);
    expect(texts(root)).toEqual(expect.arrayContaining(["This job ended on 1 Dec. It no longer runs.", "Runs", "A command", "Repeated", "Every day, 00:00–06:00, until 30 Nov", "Ran", "14 times · 3.1 g CO₂e", WORDS.form.close, WORDS.form.removeJob]));
    expect(title.textContent).toBe("Holiday promo copy");
    expect(texts(headers.at(-1).end[0])).toEqual(["Ended"]);
    buttonNamed(root, WORDS.form.close).click();
    await settle();
    expect(win.location.hash).toBe("#/jobs/job/job-night");
  });

  it("Remove job… asks the job pane's question in place: Keep stays, Remove job posts and goes to Jobs", async () => {
    win.location.hash = "#/jobs/job/job-night/edit";
    const { root, saves } = mount(ended());
    await settle();
    buttonNamed(root, WORDS.form.removeJob).click();
    await settle();
    expect(texts(scrim()!)).toEqual(expect.arrayContaining([REMOVE.confirm.title, REMOVE.confirm.body]));
    buttonNamed(scrim()!, "Keep").click();
    await settle();
    expect([saves, win.location.hash]).toEqual([[], "#/jobs/job/job-night/edit"]);
    buttonNamed(root, WORDS.form.removeJob).click();
    await settle();
    buttonNamed(scrim()!, "Remove job").click();
    await settle();
    expect(saves.map((x) => x[0])).toEqual(["/api/jobs/job-night/remove"]);
    expect(win.location.hash).toBe("#/jobs");
  });

  it("a reader: the lock, no Remove job…; no tag for a removed job", async () => {
    const { root, headers } = mount(ended({ icon: "lock", remove: null, remove_state: null, tag: null }));
    await settle();
    expect(root.querySelector(".ban .i")!.getAttribute("class")).toContain("i-lock");
    expect(texts(root)).not.toContain(WORDS.form.removeJob);
    expect(headers.at(-1).end ?? []).toEqual([]);
  });
});

describe("Discard", () => {
  it("an unchanged form leaves at once", async () => {
    const { root } = mount(newAnswer());
    await settle();
    buttonNamed(root, WORDS.form.cancel).click();
    await settle();
    expect(scrim()).toBeNull();
    expect(win.location.hash).toBe("#/jobs");
  });

  it("a changed form asks the server's question: Keep stays, Discard leaves", async () => {
    const { root, checks } = mount(editAnswer(), { check: (b: Any) => ({ ...CHECKED, discard: b.fields.title !== b.given.title ? DISCARD : null }) });
    await settle();
    type(control(root, "title"), "Nightly v2");
    buttonNamed(root, WORDS.form.cancel).click();
    await settle();
    expect(checks.at(-1).given.title).toBe("Nightly report");
    expect(texts(scrim()!)).toEqual(expect.arrayContaining([DISCARD.title, DISCARD.body, DISCARD.keep, DISCARD.discard]));
    buttonNamed(scrim()!, DISCARD.keep).click();
    await settle();
    expect(scrim()).toBeNull();
    expect(win.location.hash).toBe("");
    // Escape asks too.
    jobFormHandle(root).actions.close();
    await settle();
    buttonNamed(scrim()!, DISCARD.discard).click();
    await settle();
    expect(win.location.hash).toBe("#/jobs/job/job-night");
  });

  it("mayLeave and unsaved: an unchanged form never asks; a changed one asks and answers the choice; a saved one leaves", async () => {
    const { root } = mount(editAnswer(), { check: () => ({ ...CHECKED, discard: DISCARD }) });
    await settle();
    const view = jobFormHandle(root);
    expect(view.unsaved()).toBe(false);
    expect(await view.mayLeave("#/agenda")).toBe(true);
    expect(scrim()).toBeNull();
    type(control(root, "title"), "Nightly v2");
    await settle();
    expect(view.unsaved()).toBe(true);
    const keep = view.mayLeave("#/agenda");
    await settle();
    buttonNamed(scrim()!, DISCARD.keep).click();
    expect(await keep).toBe(false);
    const go = view.mayLeave("#/agenda");
    await settle();
    buttonNamed(scrim()!, DISCARD.discard).click();
    expect(await go).toBe(true);
    // Back to what the answer gave: nothing to lose, no question.
    type(control(root, "title"), "Nightly report");
    await settle();
    expect(view.unsaved()).toBe(false);
  });
});
