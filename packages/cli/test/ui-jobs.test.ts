/**
 * The new page's Jobs list and job pane (ui/jobs.js, job-pane.js): they
 * draw the server's answers as they come, keep the acts in fixed places,
 * carry out acts by their server states (a row moves only after the server
 * answered), page with the server's cursors and read a job change from the
 * feed once (docs/spec/ui-client-api.md "Views for the page").
 */

import { describe, expect, it, vi } from "vitest";

import { WORDS } from "../src/ui/views/words.js";
import { doc, FakeEl, installNextDom, texts, win } from "./fixtures/page-dom.js";

installNextDom();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const jobs = (await import("../ui/jobs.js")) as Any;
const jobPane = (await import("../ui/job-pane.js")) as Any;
const { BOOT_WORDS } = (await import("../ui/boot-words.js")) as Any;

const flush = async (n = 10) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

const REMOVE_ASK = { title: "Remove the job “Release notes”?", body: "Nothing waits to run. This cannot be undone.", keep: "Keep", go: "Remove job" };

function row(id: string, title: string, extra: Any = {}): Any {
  return {
    job_id: id,
    title,
    state: "planned",
    group: "planned",
    runs: "Claude Code · site",
    schedule: "Every day, 06:00–09:00",
    schedule_short: "Every day, 06:00–09:00",
    badge: null,
    about: "Every day, 06:00–09:00",
    line: null,
    short: null,
    next: { text: "Sun 07:00", sub: null, band: { band: "very_clean", word: "very clean" }, short: "Sun 07:00" },
    last: { text: "no runs yet", tone: "muted" },
    action_states: { edit: { allowed: true }, pause: { allowed: true }, run_now: { allowed: true } },
    act: null,
    run_now_toast: { text: `“${title}” runs once more within 5 minutes. Its planned run Sun 07:00 stays.`, fix: null },
    ...extra,
  };
}

const FAILING = row("job-cal", "Calendar sync", {
  state: "failing",
  group: "needs_you",
  line: { text: "2 runs in a row failed: “token expired”.", tone: "danger", hint: "One more failure pauses the job.", copy: null },
  last: { text: "failed today 02:41", tone: "danger" },
});
const DIGEST = row("job-digest", "Grid digest", { action_states: { edit: { allowed: true }, pause: { allowed: true }, run_now: { allowed: false, reason: "A run already starts at 11:40, within 5 minutes." } }, run_now_toast: null });
const INBOX = row("job-inbox", "Inbox summary");
const ENDED = row("job-rel", "Release notes", { state: "ended", group: "ended", badge: null, action_states: { remove: { allowed: true, confirm: REMOVE_ASK } }, run_now_toast: null });
const PAUSED = row("job-week", "Weekly report", {
  state: "paused",
  group: "paused",
  line: { text: "Paused by you on 5 Dec · Every Mon", tone: "muted", hint: null, copy: null },
  action_states: { edit: { allowed: true }, resume: { allowed: true }, run_now: { allowed: false, reason: "Resume it first" } },
  run_now_toast: null,
});

function group(id: string, title: string, rows: Any[], extra: Any = {}): Any {
  return { id, title, count: rows.length, line: null, open: true, expand: null, rows, more: null, ...extra };
}

function list(groups: Any[], extra: Any = {}): Any {
  return {
    version: 1,
    tz: "Europe/Paris",
    title: "Jobs",
    sub: "5 jobs · 1 needs you",
    need_you: 1,
    dense: false,
    columns: ["Job", "Next run", "Last run"],
    new_job: { label: "New job", state: { allowed: true } },
    filter: { query: "", open: false, placeholder: "Filter jobs", line: null },
    states: [],
    sort_line: null,
    groups,
    none_line: null,
    empty: null,
    ...extra,
  };
}

const DAY = () => list([group("needs_you", "Needs you", [FAILING]), group("planned", "Planned", [DIGEST, INBOX]), group("paused_and_ended", "Paused and ended", [ENDED, PAUSED])]);

function setup({ answers = [DAY()], pages = {}, post = async () => ({}), route = { view: "jobs", pane: null, query: "" } }: Any = {}) {
  const root = new FakeEl("div");
  doc.body.append(root);
  const views: Any[] = [];
  const queue = [...answers];
  const header: Any = {};
  const toasts: Any[] = [];
  const refused: Any[] = [];
  const posts: Any[] = [];
  const ctx: Any = {
    words: WORDS,
    route,
    go: (hash: string) => {
      win.location.hash = hash;
      const m = /job\/(.+)$/.exec(hash);
      ctx.route = { ...ctx.route, pane: m ? { kind: "job", id: decodeURIComponent(m[1]!) } : null };
    },
    offline: () => false,
    refused: (label: string, err: Error) => refused.push([label, err.message]),
    toasts: { show: (t: Any) => (toasts.push(t), { dismiss: () => {} }) },
    setHeader: (parts: Any) => Object.assign(header, parts),
    api: {
      view: async (name: string, params: Any = {}) => {
        views.push({ name, ...params });
        if (params.group) {
          const key = `${params.group}${params.cursor ? `@${params.cursor}` : ""}`;
          if (!pages[key]) throw new Error(`no page ${key}`);
          return pages[key];
        }
        const next = queue.length > 1 ? queue.shift() : queue[0];
        if (next instanceof Error) throw next;
        return next;
      },
      post: async (path: string, body: Any) => {
        posts.push([path, body]);
        return post(path, body);
      },
    },
  };
  const handle = jobs.render(root, { ...WORDS }, ctx);
  return { root, handle, ctx, views, header, toasts, refused, posts };
}

const rowIds = (root: FakeEl) => root.querySelectorAll(".jr[data-id]").map((r) => r.getAttribute("data-id"));
const rowOf = (root: FakeEl, id: string) => root.querySelectorAll(".jr[data-id]").find((r) => r.getAttribute("data-id") === id)!;
const buttonNamed = (root: FakeEl, label: string) => root.querySelectorAll("button").find((b) => b.textContent === label)!;
const groupOf = (root: FakeEl, id: string) => root.querySelectorAll(".jg").find((g) => g.getAttribute("data-group") === id)!;

describe("the Jobs list draws the answer", () => {
  it("draws the groups, rows, columns and header as the answer gives them", async () => {
    const { root, header } = setup();
    await flush();
    expect(header.sub).toBe("5 jobs · 1 needs you");
    expect(root.querySelectorAll(".jg").map((g) => g.getAttribute("data-group"))).toEqual(["needs_you", "planned", "paused_and_ended"]);
    expect(texts(root.querySelector(".jhd")!)).toEqual(["Job", "Next run", "Last run"]);
    expect(texts(groupOf(root, "planned").querySelector(".gh")!)).toEqual(["Planned", "2"]);
    expect(rowIds(root)).toEqual(["job-cal", "job-digest", "job-inbox", "job-rel", "job-week"]);
    // The problem line in its tone, with what helps after it.
    const cal = rowOf(root, "job-cal");
    expect(cal.querySelector(".jln")!.getAttribute("data-tone")).toBe("danger");
    expect(texts(cal.querySelector(".jln")!)).toEqual(["2 runs in a row failed: “token expired”.", "One more failure pauses the job."]);
    expect(texts(rowOf(root, "job-rel").querySelector(".tt")!)).toEqual(["Release notes"]);
    // The one-line row's short words are drawn beside the full ones; CSS shows one or the other.
    expect(rowOf(root, "job-inbox").querySelector(".jns")!.textContent).toBe("Sun 07:00");
    expect(rowOf(root, "job-inbox").querySelector(".jnt")!.textContent).toBe("Sun 07:00");
  });

  it("keeps the acts in fixed places: the state act, Run now, ⋯; an empty place stays", async () => {
    const { root } = setup();
    await flush();
    const places = (id: string) => rowOf(root, id).querySelectorAll(".jpl").map((p) => p.querySelector(".btn")?.textContent ?? null);
    expect(places("job-inbox")).toEqual(["Pause", "Run now"]);
    expect(places("job-week")).toEqual(["Resume", "Run now"]);
    expect(places("job-rel")).toEqual(["Remove…", null]);
    for (const id of rowIds(root)) expect(rowOf(root, id!).querySelector(".jac")!.children.length).toBe(3);
    // A grey act keeps the server's reason as visible text.
    const digest = rowOf(root, "job-digest");
    expect(buttonNamed(digest, "Run now").getAttribute("aria-disabled")).toBe("true");
    expect(digest.querySelector(".why")!.textContent).toBe("A run already starts at 11:40, within 5 minutes.");
  });

  it("draws the dense list exactly when the answer says so: the filter across, the state buttons, closed groups", async () => {
    const dense = list([group("needs_you", "Needs you", [{ ...FAILING, act: "pause" }]), group("planned", "Planned", [], { count: 171, open: false, expand: { label: "Show 171", group: "planned" } })], {
      dense: true,
      columns: ["Job", "Repeats", "Next run", "Last run"],
      filter: { query: "", open: true, placeholder: "Filter jobs", line: null },
      states: [
        { key: "all", label: "All", count: 172, selected: true },
        { key: "planned", label: "Planned", count: 171, selected: false },
      ],
      sort_line: "Sorted by next run",
    });
    const pages = { planned: { rows: [INBOX], more: { label: "Show 50 more", cursor: "c1" } }, "planned@c1": { rows: [DIGEST], more: null } };
    const { root, views, header } = setup({ answers: [dense, { ...dense, states: dense.states.map((s: Any) => ({ ...s, selected: s.key === "planned" })) }], pages });
    await flush();
    expect(root.querySelector(".jb")!.classList.contains("dn")).toBe(true);
    // The filter is not in the header but across the list.
    expect(header.end.flat().some((n: Any) => n?.querySelector?.(".jf"))).toBe(false);
    expect(root.querySelector(".jfb .jf")).toBeTruthy();
    expect(root.querySelectorAll(".jst").map((b) => b.textContent)).toEqual(["All 172", "Planned 171"]);
    expect(root.querySelector(".jso")!.textContent).toBe("Sorted by next run");
    // A dense row is one line: its runs beside the title, its state word in place of the next run.
    const cal = rowOf(root, "job-cal");
    expect(cal.querySelector(".jru")!.textContent).toBe("Claude Code · site");
    // One act, the one the server names (mockup `jobs-many`), then ⋯.
    expect(cal.querySelectorAll(".jpl").map((p) => p.querySelector(".btn")?.textContent ?? null)).toEqual(["Pause"]);
    expect(cal.querySelector(".jln")).toBeNull();
    // The closed group opens on its head with its first page, then pages with the server's cursor.
    expect(groupOf(root, "planned").querySelectorAll(".jr").length).toBe(0);
    buttonNamed(root, "Show 171").click();
    await flush();
    expect(rowIds(root)).toEqual(["job-cal", "job-inbox"]);
    buttonNamed(root, "Show 50 more").click();
    await flush();
    expect(rowIds(root)).toEqual(["job-cal", "job-inbox", "job-digest"]);
    expect(views.filter((v) => v.group).map((v) => [v.group, v.cursor ?? null])).toEqual([
      ["planned", null],
      ["planned", "c1"],
    ]);
    // A state button keeps one group.
    root.querySelectorAll(".jst")[1]!.click();
    await flush();
    expect(views.filter((v) => !v.group).at(-1)).toEqual({ name: "jobs", state: "planned" });
  });

  it("says what is missing when a state has no job", async () => {
    const { root } = setup({ answers: [list([], { none_line: "No job is running." })] });
    await flush();
    expect(root.querySelector(".jno")!.textContent).toBe("No job is running.");
  });

  it("draws no jobs yet with its templates, which open the form with the template id", async () => {
    const empty = list([], {
      sub: "No jobs yet",
      filter: null,
      empty: { title: "No jobs yet.", text: "A job runs a prompt…", new_job: "New job", templates: [{ id: "inbox-summary", title: "Morning inbox summary", line: "A prompt to Claude Code", kind: "prompt" }], ask: "Or ask your agent." },
    });
    const { root, header } = setup({ answers: [empty] });
    await flush();
    expect(header.end).toEqual([]);
    expect(root.querySelector("h2")!.textContent).toBe("No jobs yet.");
    buttonNamed(root, "New job").click();
    expect(win.location.hash).toBe("#/jobs/new");
    // The template's icon says what it runs.
    expect(root.querySelector(".jtl .i")!.classList.contains("i-spark")).toBe(true);
    root.querySelector(".jtl")!.click();
    expect(win.location.hash).toBe("#/jobs/new?template=inbox-summary");
  });

  it("shows Retry when the list did not load", async () => {
    const { root } = setup({ answers: [new Error("down"), DAY()] });
    await flush();
    expect(texts(root)).toContain(WORDS.loading.failed.jobs);
    buttonNamed(root, WORDS.loading.retry).click();
    await flush();
    expect(rowIds(root)).toContain("job-cal");
  });
});

describe("acts on a row", () => {
  it("Pause moves the row to its group after the server answered, not before", async () => {
    let answer: (v: Any) => void = () => {};
    const after = list([group("needs_you", "Needs you", [FAILING]), group("planned", "Planned", [DIGEST]), group("paused_and_ended", "Paused and ended", [ENDED, { ...INBOX, state: "paused", group: "paused" }, PAUSED])]);
    const { root, posts } = setup({ answers: [DAY(), after], post: () => new Promise((r) => (answer = r)) });
    await flush();
    buttonNamed(rowOf(root, "job-inbox"), "Pause").click();
    await flush();
    expect(posts).toEqual([["/api/jobs/job-inbox/pause", undefined]]);
    expect(groupOf(root, "planned").querySelectorAll(".jr").map((r) => r.getAttribute("data-id"))).toContain("job-inbox");
    answer({});
    await flush();
    expect(groupOf(root, "planned").querySelectorAll(".jr").map((r) => r.getAttribute("data-id"))).toEqual(["job-digest"]);
    expect(groupOf(root, "paused_and_ended").querySelectorAll(".jr").map((r) => r.getAttribute("data-id"))).toEqual(["job-rel", "job-inbox", "job-week"]);
  });

  it("Run now shows the server's toast; refused, the server's sentence", async () => {
    const { root, toasts } = setup();
    await flush();
    buttonNamed(rowOf(root, "job-inbox"), "Run now").click();
    await flush();
    expect(toasts).toEqual([{ text: INBOX.run_now_toast.text }]);

    const err = Object.assign(new Error("A run is running now."), { status: 409 });
    const refusing = setup({ post: async () => Promise.reject(err) });
    await flush();
    buttonNamed(rowOf(refusing.root, "job-inbox"), "Run now").click();
    await flush();
    expect(refusing.refused).toEqual([["Run now", "A run is running now."]]);
    expect(refusing.toasts).toEqual([]);
  });

  it("a refused act reads the list again, once, so the row shows what the server holds", async () => {
    const err = Object.assign(new Error("The job is already paused."), { status: 409 });
    const after = list([group("planned", "Planned", [DIGEST]), group("paused_and_ended", "Paused and ended", [ENDED, { ...INBOX, state: "paused", group: "paused" }, PAUSED])]);
    const { root, views, refused } = setup({ answers: [DAY(), after], post: async () => Promise.reject(err) });
    await flush();
    const reads = () => views.filter((v) => !v.group).length;
    expect(reads()).toBe(1);
    buttonNamed(rowOf(root, "job-inbox"), "Pause").click();
    await flush();
    expect(refused).toEqual([["Pause", "The job is already paused."]]);
    expect(reads()).toBe(2);
    expect(groupOf(root, "paused_and_ended").querySelectorAll(".jr").map((r) => r.getAttribute("data-id"))).toContain("job-inbox");
  });

  it("with the service off Run now's toast carries the status's Start it, which runs that fix", async () => {
    const fix = { kind: "start", label: "Start it", state: { allowed: true } };
    const off = row("job-inbox", "Inbox summary", { run_now_toast: { text: "“Inbox summary” will run once more, but tasks cannot run: the background service is off.", fix } });
    const { root, toasts, ctx } = setup({ answers: [list([group("planned", "Planned", [off])])] });
    const fixes: Any[] = [];
    ctx.runFix = (f: Any) => fixes.push(f);
    await flush();
    buttonNamed(rowOf(root, "job-inbox"), "Run now").click();
    await flush();
    expect(toasts.map((t) => [t.text, t.action?.label])).toEqual([[off.run_now_toast.text, "Start it"]]);
    toasts[0].action.onClick();
    expect(fixes).toEqual([fix]);
  });

  it("a grey act sends nothing; a grey item of the menu says its reason", async () => {
    const { root, toasts, posts } = setup();
    await flush();
    buttonNamed(rowOf(root, "job-digest"), "Run now").click();
    await flush();
    expect(posts).toEqual([]);
    expect(toasts).toEqual([]);
    rowOf(root, "job-digest").querySelector(".more")!.click();
    const grey = doc.body.querySelectorAll(".pop .mi").find((m) => m.textContent.includes("Run now"))!;
    expect(grey.getAttribute("aria-disabled")).toBe("true");
    expect(grey.querySelector(".r")!.textContent).toBe("A run already starts at 11:40, within 5 minutes.");
    doc.body.querySelector(".pop")!.fire("keydown", { key: "Escape" });
  });

  it("Remove… asks first in the server's words; Keep sends nothing", async () => {
    const { root, posts } = setup();
    await flush();
    buttonNamed(rowOf(root, "job-rel"), "Remove…").click();
    await flush();
    let dlg = doc.body.querySelector(".dlg")!;
    expect(texts(dlg)).toEqual([REMOVE_ASK.title, REMOVE_ASK.body, "Keep", "Remove job"]);
    buttonNamed(dlg, "Keep").click();
    await flush();
    expect(posts).toEqual([]);
    buttonNamed(rowOf(root, "job-rel"), "Remove…").click();
    await flush();
    dlg = doc.body.querySelector(".dlg")!;
    buttonNamed(dlg, "Remove job").click();
    await flush();
    expect(posts).toEqual([["/api/jobs/job-rel/remove", undefined]]);
  });

  it("offline, every act is grey with the reason once", async () => {
    const { root, ctx, handle } = setup();
    await flush();
    ctx.offline = () => true;
    handle.offline();
    const inbox = rowOf(root, "job-inbox");
    expect(inbox.querySelectorAll(".btn").every((b) => b.getAttribute("aria-disabled") === "true")).toBe(true);
    expect(inbox.querySelectorAll(".why").map((w) => w.textContent)).toEqual([BOOT_WORDS.offline_reason]);
  });
});

describe("the feed, the keys and the pane", () => {
  it("reads the list again once on a job change; a task change alone and the page's own write are not news", async () => {
    const { handle, views, root } = setup();
    await flush();
    const reads = () => views.filter((v) => !v.group).length;
    expect(reads()).toBe(1);
    handle.changed({ ids: ["t-1"] });
    await flush();
    expect(reads()).toBe(1);
    handle.changed({ ids: [], jobs: true });
    await flush();
    expect(reads()).toBe(2);
    buttonNamed(rowOf(root, "job-inbox"), "Pause").click();
    await flush();
    expect(reads()).toBe(3);
    handle.changed({ ids: ["job-inbox~1"], jobs: true });
    await flush();
    expect(reads()).toBe(3);
  });

  it("a refetch waits while the row's menu is open, and keeps the filter typed", async () => {
    const changed = list([group("planned", "Planned", [INBOX])]);
    const { handle, root } = setup({ answers: [DAY(), changed] });
    await flush();
    rowOf(root, "job-cal").querySelector(".more")!.click();
    expect(doc.body.querySelector(".pop")).toBeTruthy();
    handle.changed({ ids: [], jobs: true });
    await flush();
    expect(rowIds(root)).toContain("job-cal");
    const menuItems = doc.body.querySelectorAll(".pop .mi").map((m) => m.textContent);
    expect(menuItems[0]).toContain("Open");
    expect(menuItems.some((t) => t.includes("Pause"))).toBe(true);
    // Escape closes it: the waiting answer is drawn.
    doc.body.querySelector(".pop")!.fire("keydown", { key: "Escape" });
    await flush();
    expect(rowIds(root)).toEqual(["job-inbox"]);
  });

  it("never draws an older list over a newer one", async () => {
    const pending: Any[] = [];
    const deferred = () => new Promise((resolve) => pending.push(resolve));
    const { handle, root } = setup({ answers: [DAY(), deferred(), deferred()] });
    await flush();
    void handle.reload();
    void handle.reload();
    await flush();
    pending[1](list([group("planned", "Planned", [INBOX])]));
    await flush();
    pending[0](list([group("needs_you", "Needs you", [FAILING])]));
    await flush();
    expect(rowIds(root)).toEqual(["job-inbox"]);
  });

  it("j, k and Enter move the selection and open the job's pane; the pane follows the selection", async () => {
    const { handle, root } = setup();
    await flush();
    handle.actions.next();
    expect(root.querySelector(".jr.sel")!.getAttribute("data-id")).toBe("job-cal");
    handle.actions.next();
    handle.actions.open();
    expect(win.location.hash).toBe("#/jobs/job/job-digest");
    handle.actions.next();
    expect(win.location.hash).toBe("#/jobs/job/job-inbox");
    handle.actions.previous();
    expect(win.location.hash).toBe("#/jobs/job/job-digest");
    handle.paneShown({ kind: "job", id: "job-week" });
    expect(root.querySelector(".jr.sel")!.getAttribute("data-id")).toBe("job-week");
  });
});

// ── the job pane ─────────────────────────────────────────────────────────

function paneAnswer(extra: Any = {}): Any {
  return {
    version: 1,
    tz: "Europe/Paris",
    job_id: "job-cal",
    title: "Calendar sync",
    state: "failing",
    group: "needs_you",
    line: FAILING.line,
    guarantee: "Runs every weekday between 05:00 and 07:00, at the cleanest hour.",
    summary: "Every weekday, 05:00–07:00, at the cleanest hour · A command",
    facts: [
      { label: "Repeats", value: "Every weekday, 05:00–07:00" },
      { label: "Folder", value: "~/projects/site" },
    ],
    prompt: null,
    command: { text: "calsync --quiet", note: "It runs on this Mac as you, through the shell." },
    action_states: { edit: { allowed: true }, pause: { allowed: true }, run_now: { allowed: false, reason: "A run is running now" }, remove: { allowed: true, confirm: REMOVE_ASK } },
    run_now_toast: null,
    runs: {
      title: "Runs · 22",
      total: "4.2 g CO₂e in all",
      count: 22,
      live: { task_id: "job-cal~23", label: "Planned", text: "Mon 06:00", sub: null, band: { band: "very_clean", word: "very clean" } },
      empty: null,
      items: [{ task_id: "job-cal~22", outcome: "failed", tone: "danger", when: "today 02:41", grams: null, receipt: false, said: "token expired", note: "retry planned 05:42" }],
      more: { label: "Show 20 older", line: "21 older runs", cursor: "r1" },
    },
    ...extra,
  };
}

function paneSetup({ answers = [paneAnswer()] as Any[], pages = {} as Any, post = async (_path: string, _body: Any): Promise<Any> => ({}) } = {}) {
  const root = new FakeEl("section");
  root.setAttribute("id", "pane");
  const app = new FakeEl("div");
  app.append(root);
  doc.body.append(app);
  const gets: string[] = [];
  const posts: Any[] = [];
  const toasts: Any[] = [];
  const refused: Any[] = [];
  const wrote = vi.fn();
  const queue = [...answers];
  const ctx: Any = {
    id: "job-cal",
    words: WORDS,
    route: { view: "jobs", pane: { kind: "job", id: "job-cal" }, query: "" },
    go: (hash: string) => (win.location.hash = hash),
    offline: () => false,
    refused: (label: string, err: Error) => refused.push([label, err.message]),
    toasts: { show: (t: Any) => (toasts.push(t), { dismiss: () => {} }) },
    wrote,
    api: {
      get: async (path: string) => {
        gets.push(path.replace(/[?&]tz=[^&]*/, ""));
        const cursor = /[?&]cursor=([^&]+)/.exec(path)?.[1];
        if (cursor) return pages[cursor];
        const next = queue.length > 1 ? queue.shift() : queue[0];
        if (next instanceof Error) throw next;
        return next;
      },
      post: async (path: string, body: Any) => {
        posts.push([path, body]);
        return post(path, body);
      },
    },
  };
  const handle = jobPane.render(root, { ...WORDS }, ctx);
  return { root, app, handle, ctx, gets, posts, toasts, refused, wrote };
}

describe("the job pane", () => {
  it("draws the head, the acts with their reasons, the runs and the folded details", async () => {
    const { root } = paneSetup();
    await flush();
    expect(root.querySelector("h2")!.textContent).toBe("Calendar sync");
    expect(texts(root.querySelector(".meta")!)).toEqual([WORDS.jobs.needsYou, "Every weekday, 05:00–07:00, at the cleanest hour · A command"]);
    expect(root.querySelectorAll(".jpa .btn").map((b) => b.textContent)).toEqual(["Run now", "Pause", "Edit"]);
    expect(root.querySelector(".jpa .why")!.textContent).toBe("A run is running now");
    expect(texts(root.querySelector(".jrn h3")!)).toEqual(["Runs · 22", "4.2 g CO₂e in all"]);
    expect(root.querySelectorAll(".jrr").map((r) => r.getAttribute("data-id"))).toEqual(["job-cal~23", "job-cal~22"]);
    expect(texts(root.querySelectorAll(".jrr")[1]!)).toEqual(["today 02:41", "failed", "token expired", "retry planned 05:42"]);
    expect(root.querySelector("[data-section=details]")!.getAttribute("open")).toBeNull();
    // No place in a list: no Previous and Next.
    expect(root.querySelector(".pnv")!.hidden).toBe(true);
  });

  it("Show 20 older appends the next page with the server's cursor", async () => {
    const older = { runs: { items: [{ task_id: "job-cal~21", outcome: "ok", tone: "ok", when: "Fri 05:30", grams: "0.1 g", receipt: true, said: "done", note: null }], more: null } };
    const { root, gets } = paneSetup({ pages: { r1: older } });
    await flush();
    buttonNamed(root, "Show 20 older").click();
    await flush();
    expect(gets.at(-1)).toBe("/api/view/job/job-cal?cursor=r1");
    expect(root.querySelectorAll(".jrr").map((r) => r.getAttribute("data-id"))).toEqual(["job-cal~23", "job-cal~22", "job-cal~21"]);
    expect(buttonNamed(root, "Show 20 older")).toBeUndefined();
  });

  it("a run opens its task pane, whose Back and Close return to the job", async () => {
    const { root } = paneSetup();
    await flush();
    root.querySelectorAll(".jrr")[1]!.click();
    expect(win.location.hash).toBe("#/jobs/task/job-cal~22");
    const taskPane = (await import("../ui/task-pane.js")) as Any;
    const paneRoot = new FakeEl("section");
    new FakeEl("div").append(paneRoot);
    const ctx: Any = {
      id: "job-cal~22",
      route: { view: "jobs", pane: { kind: "task", id: "job-cal~22" }, query: "" },
      go: (hash: string) => (win.location.hash = hash),
      offline: () => false,
      refused: () => {},
      toasts: { show: () => ({ dismiss: () => {} }) },
      api: { get: async () => Promise.reject(new Error("down")), post: async () => ({}) },
    };
    const handle = taskPane.render(paneRoot, { ...WORDS }, ctx);
    await flush();
    expect(paneRoot.querySelector(".pbk")!.textContent).toBe("Calendar sync");
    paneRoot.querySelector(".pcl")!.click();
    expect(win.location.hash).toBe("#/jobs/job/job-cal");
    win.location.hash = "#/jobs/task/job-cal~22";
    handle.actions.close();
    expect(win.location.hash).toBe("#/jobs/job/job-cal");
    handle.leave();
  });

  it("Edit routes to the form; Remove… asks, then the pane closes with the server's sentence", async () => {
    const removed = paneAnswer({ state: "removed", group: "ended", line: { text: "This job does not exist any more.", tone: "muted", hint: null, copy: null }, action_states: {} });
    const { root, posts, toasts, wrote } = paneSetup({ answers: [paneAnswer(), removed] });
    await flush();
    buttonNamed(root, "Edit").click();
    expect(win.location.hash).toBe("#/jobs/edit/job-cal");
    win.location.hash = "#/jobs/job/job-cal";
    root.querySelector(".jpa .more")!.click();
    const remove = doc.body.querySelectorAll(".pop .mi").find((m) => m.textContent.includes("Remove…"))!;
    remove.click();
    await flush();
    buttonNamed(doc.body.querySelector(".dlg")!, "Remove job").click();
    await flush();
    expect(posts).toEqual([["/api/jobs/job-cal/remove", undefined]]);
    expect(wrote).toHaveBeenCalled();
    expect(toasts.map((t) => t.text)).toEqual(["This job does not exist any more."]);
    expect(win.location.hash).toBe("#/jobs");
  });

  it("a load that failed shows Retry; a job that is not here says so", async () => {
    const { root } = paneSetup({ answers: [new Error("down"), paneAnswer()] });
    await flush();
    expect(root.querySelector("h2")!.textContent).toBe(WORDS.loading.failed.job);
    buttonNamed(root, WORDS.loading.retry).click();
    await flush();
    expect(root.querySelector("h2")!.textContent).toBe("Calendar sync");

    const { ApiError } = (await import("../ui/api.js")) as Any;
    const gone = new ApiError(404, "job not found", { body: { error: "job not found", text: "This job does not exist any more." } });
    const missing = paneSetup({ answers: [gone] });
    await flush();
    expect(missing.root.querySelector("h2")!.textContent).toBe("This job does not exist any more.");
  });

  it("reads the job again on a job change or a change of a run it shows; not on another task, not on its own write", async () => {
    const { handle, gets, root } = paneSetup();
    await flush();
    const reads = () => gets.filter((g) => !g.includes("cursor")).length;
    handle.changed(["t-other"], { ids: ["t-other"] });
    await flush();
    expect(reads()).toBe(1);
    handle.changed(["job-cal~22"], { ids: ["job-cal~22"] });
    await flush();
    expect(reads()).toBe(2);
    handle.changed([], { ids: [], jobs: true });
    await flush();
    expect(reads()).toBe(3);
    buttonNamed(root, "Pause").click();
    await flush();
    expect(reads()).toBe(4);
    handle.changed(["job-cal~23"], { ids: ["job-cal~23"], jobs: true });
    await flush();
    expect(reads()).toBe(4);
  });

  it("a refused act reads the pane again, once, and is not the page's own write", async () => {
    const err = Object.assign(new Error("The job is already paused."), { status: 409 });
    const { gets, root, refused, wrote } = paneSetup({ post: async () => Promise.reject(err) });
    await flush();
    const reads = () => gets.filter((g) => !g.includes("cursor")).length;
    expect(reads()).toBe(1);
    buttonNamed(root, "Pause").click();
    await flush();
    expect(refused).toEqual([["Pause", "The job is already paused."]]);
    expect(reads()).toBe(2);
    expect(wrote).not.toHaveBeenCalled();
  });
});
