/**
 * The page's frame (ui): routes, the state and its live feed
 * (state.js), the window (shell.js), the status and the Claude limit
 * (status.js), the boot words, the API client and the app that ties them
 * (app.js). The word list is the server's own; the view answers are shaped
 * as docs/spec/ui-client-api.md "Views for the page" says.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WORDS } from "../src/ui/views/words.js";
import { doc, FakeEl, installNextDom, texts, win } from "./fixtures/page-dom.js";

installNextDom();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const state = (await import("../ui/state.js")) as Any;
const shell = (await import("../ui/shell.js")) as Any;
const status = (await import("../ui/status.js")) as Any;
const api = (await import("../ui/api.js")) as Any;
const app = (await import("../ui/app.js")) as Any;
const { CHECK_PAUSE_MS } = (await import("../ui/job-form.js")) as Any;
const { BOOT_WORDS, fill } = (await import("../ui/boot-words.js")) as Any;

const enc = new TextEncoder();
const flush = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

const START = { kind: "start", label: "Start it", state: { allowed: true } };
const STATUS_RUN = {
  version: 10,
  tz: "Europe/Paris",
  state: "run",
  tone: "ok",
  title: "Tasks run",
  line: "Checked 2 min ago",
  banner: null,
  dialog: { title: "Will tasks run? Yes.", line: "Last check 2 minutes ago; the next in 3 minutes.", problems: [], notes: [], details_title: "Details", details: [{ label: "Checks", value: "every 5 minutes" }] },
  can_open_settings: true,
  install: null,
  timeline_hint: "clean now",
};
const STATUS_OFF = {
  ...STATUS_RUN,
  state: "will_not_run",
  tone: "warn",
  title: "Tasks will not run",
  line: "Background service is off",
  banner: { title: "Tasks will not run: Tidegap's background service is not running on this Mac.", body: "23 waiting tasks wait for it.", fixes: [START], why: "Why?" },
  dialog: {
    title: "Will tasks run? No.",
    line: "1 problem stops 23 waiting tasks.",
    problems: [
      {
        code: "no_daemon",
        text: "Tidegap's background service is not running on this Mac.",
        hint: "Nothing starts until it runs.",
        fixes: [START, { kind: "install", label: "Start it with the Mac", state: { allowed: true } }, { kind: "copy", label: "Copy", lead: "To start it with the Mac, run this once in a terminal:", value: "tidegap install" }],
      },
    ],
    notes: [],
    details_title: "Details",
    details: [{ label: "Data file", value: "~/.tidegap/tidegap.db", copy: true }],
  },
};
const NEEDS = { version: 10, tz: "Europe/Paris", count: 4, failed: 1, late: 3, new_results: 2 };
const USAGE = {
  tz: "Europe/Paris",
  control: { state: "ok", title: "Claude 5h · 72%", line: "Resets 16:30", action: null, pct: 72, tone: "ok" },
  panel: {
    title: "Claude limits",
    note: "Tidegap only reads these.",
    claude: { sub: "from Claude Code · 14:26, 6 min ago", windows: [{ label: "5 hours", pct: 72, text: "72%", resets: "resets 16:30", tone: "ok" }], message: null },
    codex: null,
    show_spend: { label: "Show spend", hint: "Reads your local Claude Code logs; takes a few seconds.", scanning: "Scanning…" },
    spend: null,
    setup: null,
    other_way: "Other way.",
  },
};
const USAGE_SETUP = {
  tz: "Europe/Paris",
  control: { state: "setup", title: "Claude limits", line: "No reading yet", action: "Set up", pct: null, tone: "none" },
  panel: {
    ...USAGE.panel,
    claude: { sub: null, windows: [], message: null },
    setup: {
      state: "absent",
      text: "Claude Code does not send its limits to Tidegap yet.",
      hint: "Connect Claude Code adds one line.",
      action: "Connect Claude Code",
      after: "Connected before and the reading stopped?",
      command: "node tidegap.js usage install-hook",
      connected: "Connected. Limits appear after Claude Code's next reply.",
      failed: "Could not connect Claude Code. Run this command instead:",
    },
  },
};

describe("routes", () => {
  it("reads a view, a pane, the job form, a settings section and a query; anything else is the Agenda", () => {
    expect(shell.parseRoute("#/journal")).toMatchObject({ view: "journal", pane: null, form: null, section: null, query: "" });
    expect(shell.parseRoute("#/agenda/task/seed-done")).toMatchObject({ view: "agenda", pane: { kind: "task", id: "seed-done" } });
    expect(shell.parseRoute("#/jobs/job/job-1")).toMatchObject({ view: "jobs", pane: { kind: "job", id: "job-1" } });
    expect(shell.parseRoute("#/jobs/job-1")).toMatchObject({ view: "jobs", pane: { kind: "job", id: "job-1" } });
    // An id of dots only would read another API path: the view alone, never a pane or a form.
    for (const hash of ["#/task/..", "#/agenda/task/.", "#/jobs/..", "#/jobs/edit/..", "#/journal/task/%2E%2E", "#/jobs/job/%2F"]) {
      expect([hash, shell.parseRoute(hash)]).toMatchObject([hash, { pane: null, form: null }]);
    }
    expect(shell.parseRoute("#/jobs/new")).toMatchObject({ view: "jobs", form: { id: null } });
    expect(shell.parseRoute("#/jobs/edit/job-1")).toMatchObject({ view: "jobs", form: { id: "job-1" } });
    expect(shell.parseRoute("#/settings/region")).toMatchObject({ view: "settings", section: "region" });
    expect(shell.parseRoute("#/journal?q=inbox%20summary")).toMatchObject({ view: "journal", query: "q=inbox%20summary" });
    expect(shell.parseRoute("#/agenda/task/a%2Fb")).toMatchObject({ pane: { id: "a/b" } });
    for (const odd of ["", "#", "#/nowhere", "#/../ui/app.js", "#token=x"]) expect(shell.parseRoute(odd).view).toBe("agenda");
  });

  it("writes back what it reads", () => {
    for (const hash of ["#/agenda", "#/journal/task/seed-done", "#/jobs/new", "#/jobs/edit/job-1", "#/jobs/job/job-1", "#/settings/limits", "#/journal?q=x"]) {
      expect(shell.routeHash(shell.parseRoute(hash))).toBe(hash);
    }
    expect(shell.mainKey(shell.parseRoute("#/agenda/task/a"))).toBe("#/agenda");
    // A pane's group stays with the pane: the view under it is the same view.
    const withGroup = shell.parseRoute("#/agenda/task/a?group=day%3A2026-12-05");
    expect(withGroup.pane).toEqual({ kind: "task", id: "a", group: "day:2026-12-05" });
    expect(shell.mainKey(withGroup)).toBe("#/agenda");
    expect(shell.routeHash(withGroup)).toBe("#/agenda/task/a?group=day%3A2026-12-05");
  });
});

/**
 * The old page's routes (0.32.0) that a released client still opens: the Mac
 * app 0.32 restores the last hash and opens `settings`, `jobs/new` and
 * `jobs/<id>`; a notification or a bookmark may hold any of them. Each one
 * lands on the nearest view of the page (the U55 table).
 */
describe("old routes", () => {
  const lands = (old: string) => shell.routeHash(shell.parseRoute(old));

  it("the table is data: one row per old form that differs", () => {
    expect(shell.OLD_ROUTES).toHaveLength(6);
  });

  it("#/task/<id> opens the task in the Agenda's pane", () => {
    expect(lands("#/task/t-1")).toBe("#/agenda/task/t-1");
    expect(shell.parseRoute("#/task/a%2Fb").pane).toMatchObject({ kind: "task", id: "a/b" });
  });

  it("#/jobs/<id>/history opens the job's pane, its history", () => {
    expect(lands("#/jobs/j1/history")).toBe("#/jobs/job/j1");
  });

  it("the Journal's old provider filter is the runner filter; provider=none has no counterpart and goes", () => {
    expect(lands("#/journal?provider=openai")).toBe("#/journal?runner=openai");
    expect(lands("#/journal?status=failed&provider=none")).toBe("#/journal?status=failed");
  });

  it("the Journal's old unread filter is New; the old kind filter has no counterpart and goes", () => {
    expect(lands("#/journal?status=unread")).toBe("#/journal?new=1");
    expect(lands("#/journal?kind=repeating")).toBe("#/journal");
    expect(lands("#/journal?status=failed&provider=openai&kind=absolute")).toBe("#/journal?status=failed&runner=openai");
  });

  it("old forms the page reads as they are: the views, #/settings, #/jobs/new and #/jobs/<id> (the job's pane)", () => {
    for (const same of ["#/agenda", "#/timeline", "#/journal", "#/jobs", "#/settings", "#/jobs/new", "#/journal?status=cancelled"]) expect(lands(same)).toBe(same);
    // A dots-only id would read another API path, as the old page guarded: the list alone.
    expect(lands("#/jobs/..")).toBe("#/jobs");
    // A dots-only id would read another API path, as the old page guarded: the list alone.
    expect(lands("#/jobs/..")).toBe("#/jobs");
    expect(lands("#/nowhere")).toBe("#/agenda");
  });

  it("a token link's old view names read the same way (the Mac app 0.32 and the extension send them)", () => {
    for (const [view, to] of [["agenda", "#/agenda"], ["jobs", "#/jobs"], ["settings", "#/settings"], ["jobs/new", "#/jobs/new"], ["jobs/j1", "#/jobs/job/j1"], ["task/t-1", "#/agenda/task/t-1"]]) {
      expect([view, lands(`#/${view}`)]).toEqual([view, to]);
    }
  });
});

/** A fake server for the state: view answers by name, and event streams the test feeds. */
function fakeApi(answers: Record<string, unknown>) {
  const calls: string[] = [];
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const fail = new Set<string>();
  return {
    calls,
    streams,
    fail,
    answers,
    view: vi.fn(async (name: string) => {
      calls.push(name);
      if (fail.has(name)) throw new api.ApiError(500, "internal error");
      return structuredClone(answers[name]);
    }),
    request: vi.fn(async () => {
      let ctl!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({ start: (c) => void (ctl = c) });
      streams.push(ctl);
      ctl.enqueue(enc.encode("event: hello\ndata: {}\n\n"));
      return new Response(body, { status: 200 });
    }),
    send(text: string, i = streams.length - 1) {
      streams[i]!.enqueue(enc.encode(text));
    },
  };
}

function views(): Record<string, unknown> {
  return { words: { version: "v", words: WORDS }, status: STATUS_RUN, "needs-you": NEEDS, usage: USAGE };
}

describe("state: load", () => {
  it("loads the word list, then the shell's views", async () => {
    const f = fakeApi(views());
    const st = state.createState({ api: f, doc });
    await st.load();
    expect(st.state.phase).toBe("ready");
    expect(f.calls).toEqual(["words", "needs-you", "status", "usage"]);
    expect(st.state.words.nav.agenda).toBe("Agenda");
    expect(st.state.answers["needs-you"].count).toBe(4);
  });

  it("a failed first load says whether the server answered with an error or did not answer", async () => {
    const f = fakeApi(views());
    f.fail.add("status");
    const st = state.createState({ api: f, doc });
    await st.load();
    expect([st.state.phase, st.state.failure]).toEqual(["failed", "error"]);
    const g = { view: vi.fn(async () => Promise.reject(new TypeError("fetch failed"))), request: vi.fn() };
    const st2 = state.createState({ api: g, doc });
    await st2.load();
    expect([st2.state.phase, st2.state.failure]).toEqual(["failed", "unreachable"]);
  });

  it("usage is optional: a failed usage read still draws the frame", async () => {
    const f = fakeApi(views());
    f.fail.add("usage");
    const st = state.createState({ api: f, doc });
    await st.load();
    expect(st.state.phase).toBe("ready");
    expect(st.state.answers.usage).toBeNull();
  });

  it("a 401 anywhere is the expired state", async () => {
    const g = { view: vi.fn(async () => Promise.reject(new api.SessionExpired())), request: vi.fn() };
    const st = state.createState({ api: g, doc });
    await st.load();
    expect(st.state.phase).toBe("expired");
  });
});

describe("state: live feed", () => {
  let st: Any;
  let f: ReturnType<typeof fakeApi>;
  const view = { reload: vi.fn() };
  beforeEach(async () => {
    f = fakeApi(views());
    st = state.createState({ api: f, doc, onTheme: vi.fn() });
    await st.load();
    f.calls.length = 0;
    view.reload.mockClear();
    st.setView(view);
  });
  afterEach(() => st.stop());

  it("three changes refetch the sidebar's views and count three for the open view; Show refetches it once", async () => {
    for (const id of ["a", "b", "c"]) st.handle(`event: tasks\ndata: {"ids":["${id}"]}`, false);
    await flush();
    expect(st.state.pending).toBe(3);
    expect(view.reload).not.toHaveBeenCalled();
    // Coalesced: one fetch in flight per view, then one more for what came during it.
    expect(f.calls.filter((c) => c === "needs-you").length).toBeLessThanOrEqual(2);
    expect(f.calls).not.toContain("usage");
    st.showPending();
    expect(view.reload).toHaveBeenCalledOnce();
    expect(st.state.pending).toBe(0);
  });

  it("an event without ids reloads everything at once, the open view included, with no pill", async () => {
    st.handle('event: tasks\ndata: {"ids":[],"jobs":true}', false);
    await flush();
    expect(new Set(f.calls)).toEqual(new Set(["needs-you", "status", "usage"]));
    expect(view.reload).toHaveBeenCalledOnce();
    expect(st.state.pending).toBe(0);
  });

  it("a hidden page refetches nothing and catches up once when shown", async () => {
    doc.setHidden(true);
    st.start();
    await flush();
    for (const id of ["a", "b"]) st.handle(`event: tasks\ndata: {"ids":["${id}"]}`, false);
    await flush();
    expect(f.calls).toEqual([]);
    expect(view.reload).not.toHaveBeenCalled();
    doc.setHidden(false);
    await flush();
    expect(f.calls.sort()).toEqual(["needs-you", "status"]);
    expect(view.reload).toHaveBeenCalledOnce();
    doc.setHidden(false);
    await flush();
    expect(f.calls.length).toBe(2);
  });

  it("an event without ids while hidden: nothing then, everything once when shown, the pane included", async () => {
    const pane = { changed: vi.fn() };
    st.setPane(pane);
    doc.setHidden(true);
    st.start();
    await flush();
    st.handle('event: tasks\ndata: {"ids":[]}', false);
    await flush();
    expect([f.calls, view.reload.mock.calls.length, pane.changed.mock.calls]).toEqual([[], 0, []]);
    doc.setHidden(false);
    await flush();
    expect(new Set(f.calls)).toEqual(new Set(["needs-you", "status", "usage"]));
    expect(view.reload).toHaveBeenCalledOnce();
    expect(pane.changed.mock.calls).toEqual([[null]]);
  });

  it("a catch-up that fails keeps the last answers and says so", async () => {
    doc.setHidden(true);
    st.start();
    await flush();
    st.handle('event: tasks\ndata: {"ids":["a"]}', false);
    f.fail.add("needs-you");
    doc.setHidden(false);
    await flush();
    expect(f.calls).toContain("needs-you");
    expect(st.state.refreshFailed).toBe(true);
    expect(st.state.answers["needs-you"].count).toBe(4);
  });

  it("an older answer never replaces a newer one", async () => {
    st.state.answers["needs-you"] = { ...NEEDS, version: 12, count: 9 };
    f.answers["needs-you"] = { ...NEEDS, version: 11, count: 1 };
    await st.refetch(["needs-you"]);
    expect(st.state.answers["needs-you"].count).toBe(9);
    f.answers["needs-you"] = { ...NEEDS, version: 13, count: 2 };
    await st.refetch(["needs-you"]);
    expect(st.state.answers["needs-you"].count).toBe(2);
  });

  it("a failed refresh keeps the last answers and says so until a refetch works", async () => {
    f.fail.add("needs-you");
    await st.refetch(["needs-you", "status"]);
    expect(st.state.refreshFailed).toBe(true);
    expect(st.state.answers["needs-you"].count).toBe(4);
    f.fail.clear();
    await st.refetch(["status"]);
    expect(st.state.refreshFailed).toBe(true);
    await st.refetch(["needs-you"]);
    expect(st.state.refreshFailed).toBe(false);
  });

  it("an appearance event sets the theme; an unknown event is ignored", () => {
    const onTheme = vi.fn();
    const s2 = state.createState({ api: f, doc, onTheme });
    s2.handle('event: appearance\ndata: {"theme":"dark"}', false);
    s2.handle('event: novel\ndata: {"x":1}', false);
    expect(onTheme).toHaveBeenCalledExactlyOnceWith("dark");
  });

  it("an appearance or settings event reaches the open view's setting()", () => {
    const s2 = state.createState({ api: f, doc });
    const setting = vi.fn();
    s2.setView({ setting, changed() {} });
    s2.handle('event: appearance\ndata: {"theme":"dark"}', false);
    s2.handle('event: settings\ndata: {"section":"region"}', false);
    expect(setting.mock.calls).toEqual([["appearance", { theme: "dark" }], ["settings", { section: "region" }]]);
  });

  it("parses a message and finds the next midnight", () => {
    expect(state.parseEvent('event: tasks\ndata: {"ids":["a"]}')).toEqual({ name: "tasks", data: { ids: ["a"] } });
    expect(state.parseEvent("event: hello\ndata: not json")).toEqual({ name: "hello", data: null });
    const at = new Date(2026, 11, 5, 23, 59, 30).getTime();
    expect(state.untilMidnight(at)).toBe(30_000);
  });
});

describe("state: the stream and the timers", () => {
  afterEach(() => vi.useRealTimers());

  it("reconnects with backoff, says when it retries, and a reconnect's hello reloads everything", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(new Date(2026, 11, 5, 12, 0, 0));
    const f = fakeApi(views());
    // The top of each step's jitter range, so the waits read as the steps themselves.
    const st = state.createState({ api: f, doc, random: () => 1 });
    await st.load();
    const reload = vi.fn();
    st.setView({ reload });
    st.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(st.state.connection).toBe("live");
    // The first hello is not a reconnect.
    expect(reload).not.toHaveBeenCalled();
    f.streams[0]!.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(st.state.connection).toBe("down");
    expect(st.state.retryAt - Date.now()).toBe(state.RETRY_FIRST_MS);
    f.calls.length = 0;
    await vi.advanceTimersByTimeAsync(state.RETRY_FIRST_MS);
    expect(st.state.connection).toBe("live");
    expect(new Set(f.calls)).toEqual(new Set(["needs-you", "status", "usage"]));
    expect(reload).toHaveBeenCalledOnce();
    // A stream that drops soon after it opened was not healthy: the wait keeps doubling; Retry now cuts it.
    f.request.mockImplementation(async () => Promise.reject(new TypeError("fetch failed")));
    f.streams[1]!.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(st.state.retryAt - Date.now()).toBe(2 * state.RETRY_FIRST_MS);
    await vi.advanceTimersByTimeAsync(2 * state.RETRY_FIRST_MS);
    expect(st.state.retryAt - Date.now()).toBe(4 * state.RETRY_FIRST_MS);
    const before = f.request.mock.calls.length;
    st.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.request.mock.calls.length).toBe(before + 1);
    st.stop();
  });

  it("each wait is drawn from the upper half of its step; a stream that stayed up starts the steps over", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(new Date(2026, 11, 5, 12, 0, 0));
    const f = fakeApi(views());
    const st = state.createState({ api: f, doc, random: () => 0 });
    await st.load();
    st.start();
    await vi.advanceTimersByTimeAsync(0);
    f.streams[0]!.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(st.state.retryAt - Date.now()).toBe(state.RETRY_FIRST_MS / 2);
    await vi.advanceTimersByTimeAsync(state.RETRY_FIRST_MS / 2);
    expect(st.state.connection).toBe("live");
    f.streams[1]!.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(st.state.retryAt - Date.now()).toBe(state.RETRY_FIRST_MS);
    await vi.advanceTimersByTimeAsync(state.RETRY_FIRST_MS);
    // Up for longer than STREAM_HEALTHY_MS (keep-alives keep it from going silent): the next drop waits the first step again.
    for (let t = 0; t < state.STREAM_HEALTHY_MS; t += 10_000) {
      f.send(": keep-alive\n\n");
      await vi.advanceTimersByTimeAsync(10_000);
    }
    f.streams[2]!.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(st.state.retryAt - Date.now()).toBe(state.RETRY_FIRST_MS / 2);
    st.stop();
  });

  it("a stream silent for longer than three keep-alives is dropped, and stop() closes the open one", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(new Date(2026, 11, 5, 12, 0, 0));
    const f = fakeApi(views());
    const aborted: number[] = [];
    // The fake stream errors when its request is aborted, as fetch's body does.
    f.request.mockImplementation((async (_path: string, init?: { signal?: AbortSignal }) => {
      let ctl!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({ start: (c) => void (ctl = c) });
      const i = f.streams.push(ctl) - 1;
      init?.signal?.addEventListener("abort", () => {
        aborted.push(i);
        ctl.error(new DOMException("aborted", "AbortError"));
      });
      ctl.enqueue(enc.encode("event: hello\ndata: {}\n\n"));
      return new Response(body, { status: 200 });
    }) as () => Promise<Response>);
    const st = state.createState({ api: f, doc, random: () => 1 });
    await st.load();
    st.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(state.STREAM_SILENT_MS - 1);
    expect(st.state.connection).toBe("live");
    await vi.advanceTimersByTimeAsync(1);
    expect(aborted).toEqual([0]);
    expect(st.state.connection).toBe("down");
    await vi.advanceTimersByTimeAsync(state.RETRY_FIRST_MS);
    expect(st.state.connection).toBe("live");
    st.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(aborted).toEqual([0, 1]);
    expect(f.request).toHaveBeenCalledTimes(2);
  });

  it("a handler that throws is not a dropped stream", async () => {
    const f = fakeApi(views());
    const st = state.createState({ api: f, doc, onTheme: () => { throw new Error("draw failed"); } });
    // The browser's reportError (absent in Node): the error still reaches the console.
    const reported = vi.fn();
    (globalThis as { reportError?: (e: unknown) => void }).reportError = reported;
    await st.load();
    st.start();
    await new Promise((r) => setTimeout(r, 0));
    f.send('event: appearance\ndata: {"theme":"dark"}\n\n');
    await new Promise((r) => setTimeout(r, 0));
    expect(reported).toHaveBeenCalledOnce();
    expect(st.state.connection).toBe("live");
    expect(f.request).toHaveBeenCalledOnce();
    st.stop();
    delete (globalThis as { reportError?: unknown }).reportError;
  });

  it("the status and usage views are refetched every 60 s while shown, not faster, and not while hidden", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(new Date(2026, 11, 5, 12, 0, 0));
    // Midday: a local midnight inside the test adds the day's refetch of every view.
    const f = fakeApi(views());
    const st = state.createState({ api: f, doc });
    await st.load();
    st.start();
    await vi.advanceTimersByTimeAsync(0);
    f.calls.length = 0;
    await vi.advanceTimersByTimeAsync(state.STATUS_POLL_MS - 1);
    expect(f.calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.calls.sort()).toEqual(["status", "usage"]);
    doc.hidden = true;
    f.calls.length = 0;
    await vi.advanceTimersByTimeAsync(3 * state.STATUS_POLL_MS);
    expect(f.calls).toEqual([]);
    doc.setHidden(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.calls.sort()).toEqual(["status", "usage"]);
    st.stop();
  });

  it("refetches every view at local midnight", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(new Date(2026, 11, 5, 23, 59, 50));
    const f = fakeApi(views());
    const st = state.createState({ api: f, doc });
    await st.load();
    const reload = vi.fn();
    st.setView({ reload });
    st.start();
    await vi.advanceTimersByTimeAsync(0);
    f.calls.length = 0;
    await vi.advanceTimersByTimeAsync(11_000);
    expect(new Set(f.calls)).toEqual(new Set(["needs-you", "status", "usage"]));
    expect(reload).toHaveBeenCalledOnce();
    st.stop();
  });
});

describe("boot words and the API client", () => {
  it("the frame's view names are the word list's", () => {
    expect(BOOT_WORDS.views).toEqual({ agenda: WORDS.nav.agenda, journal: WORDS.nav.journal, jobs: WORDS.nav.jobs, timeline: WORDS.nav.timeline, settings: WORDS.nav.settings });
  });

  it("fills a template and leaves unknown keys", () => {
    expect(fill(BOOT_WORDS.retrying_in, { n: 4 })).toBe("Retrying in 4 s");
    expect(fill("{a} {b}", { a: 1 })).toBe("1 {b}");
  });

  it("asks every view in the page's zone, sends the token as a header, and turns 401 into SessionExpired", async () => {
    const seen: [string, Record<string, string>][] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init: { headers: Record<string, string> }) => {
        seen.push([path, init.headers]);
        return path.includes("status") ? new Response("{}", { status: 401 }) : new Response('{"error":"Nope."}', { status: 409 });
      }),
    );
    api.setToken("tok");
    expect(api.viewPath("usage", { spend: "1" })).toMatch(/^\/api\/view\/usage\?spend=1&tz=/);
    await expect(api.view("status")).rejects.toBeInstanceOf(api.SessionExpired);
    await expect(api.post("/api/dispatcher/start")).rejects.toMatchObject({ status: 409, message: "Nope." });
    expect(seen[0]![1].authorization).toBe("Bearer tok");
    // A body-less POST sends no content type (the server refuses a body there).
    expect(seen[1]![1]["content-type"]).toBeUndefined();
    vi.unstubAllGlobals();
  });

  it("tells the Mac app once that the token expired", () => {
    const postMessage = vi.fn();
    const ch = api.appChannel({ webkit: { messageHandlers: { tidegap: { postMessage } } } });
    ch.expired();
    ch.expired();
    expect(postMessage).toHaveBeenCalledExactlyOnceWith("expired");
    expect(api.appChannel({}).inApp).toBe(false);
  });
});

describe("the window", () => {
  it("setHeader: a view's own title in the header and the top bar, and its way back before the title; the next view's setHeader takes both back", () => {
    const root = new FakeEl("div");
    const s = shell.buildShell(root, WORDS, { onSearch: vi.fn(), onShortcuts: vi.fn() });
    s.setRoute(shell.parseRoute("#/jobs/new"));
    const onClick = vi.fn();
    const back = { label: WORDS.form.back, onClick };
    s.setHeader({ title: "New job", back });
    const title = root.querySelector("#view-title")!;
    expect(title.textContent).toBe("New job");
    expect(texts(root.querySelector(".ntop")!)).toContain("New job");
    const way = root.querySelector(".vh .vbk")!;
    expect(way.textContent).toBe(WORDS.form.back);
    expect(title.parentNode!.children.indexOf(way)).toBeLessThan(title.parentNode!.children.indexOf(title));
    way.click();
    expect(onClick).toHaveBeenCalledOnce();
    // The same way back again keeps the one button.
    s.setHeader({ title: "Edit “Nightly”", back });
    expect(root.querySelectorAll(".vh .vbk")).toHaveLength(1);
    s.setRoute(shell.parseRoute("#/agenda"));
    s.setHeader();
    expect(title.textContent).toBe("Agenda");
    expect(root.querySelector(".vh .vbk")).toBeNull();
  });

  it("draws the views with their counts, the foot and the bottom bar from the word list; Settings waits for the status", () => {
    const root = new FakeEl("div");
    const s = shell.buildShell(root, WORDS, { onSearch: vi.fn(), onShortcuts: vi.fn() });
    const nav = root.querySelector(".sb")!;
    expect(texts(nav)).toEqual(expect.arrayContaining(["Tidegap", "Agenda", "Journal", "Jobs", "Timeline", "Shortcuts", "?", "/"]));
    const settings = nav.querySelector("a[href=#/settings]")!;
    expect(settings.hidden).toBe(true);
    s.setSettings(true);
    expect(settings.hidden).toBe(false);
    // "As of 14:31" stands in for the view's line while the link is lost.
    s.setHeader({ sub: "23 waiting" });
    s.setAsOf(fill(BOOT_WORDS.as_of, { time: "14:31" }));
    expect(root.querySelector(".vh .asof")!.textContent).toBe("As of 14:31");
    expect(root.querySelectorAll(".vh .sub")[0]!.hidden).toBe(true);
    s.setAsOf(null);
    expect(root.querySelectorAll(".vh .sub")[0]!.hidden).toBe(false);
    s.setCounts(NEEDS);
    // Each count is named for a screen reader by the word list: "4 Needs you", "2 New results".
    expect(texts(nav.querySelector("a[href=#/agenda] .n")!)).toEqual(["4", WORDS.agenda.needsYou]);
    expect(nav.querySelector("a[href=#/agenda] .n .sr")).not.toBeNull();
    expect(nav.querySelector("a[href=#/agenda] .n")!.classList.contains("a")).toBe(true);
    expect(texts(nav.querySelector("a[href=#/journal] .n")!)).toEqual(["2", WORDS.agenda.newResults]);
    expect(nav.querySelector("a[href=#/jobs] .n")).toBeNull();
    expect(texts(root.querySelector(".tabbar a[href=#/agenda] .n")!)).toEqual(["4", WORDS.agenda.needsYou]);
    // A count of nothing draws nothing.
    s.setCounts({ ...NEEDS, count: 0 });
    expect(nav.querySelector("a[href=#/agenda] .n")).toBeNull();
    s.setRoute(shell.parseRoute("#/journal/task/x"));
    expect(nav.querySelector("a[href=#/journal]")!.getAttribute("aria-current")).toBe("page");
    expect(nav.querySelector("a[href=#/agenda]")!.hasAttribute("aria-current")).toBe(false);
    expect(root.querySelector("#view-title")!.textContent).toBe("Journal");
    expect(s.app.dataset.pane).toBe("task");
    // The skip link goes to the list without changing the route.
    const skip = root.querySelector(".skip")!;
    expect(skip.textContent).toBe("Skip to tasks");
    expect(skip.click().defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(s.content);
  });

  it("the rail ends with the status dot and Settings (mockup task-scheduled); Settings waits for the status", () => {
    const root = new FakeEl("div");
    const s = shell.buildShell(root, WORDS, { onSearch: vi.fn(), onShortcuts: vi.fn() });
    const rail = root.querySelector(".rail")!;
    const settings = rail.querySelector("a[href=#/settings]")!;
    expect(settings.hidden).toBe(true);
    s.setSettings(true);
    expect(settings.hidden).toBe(false);
    expect(rail.children.at(-1)).toBe(settings);
    expect(rail.children.at(-2)).toBe(s.railStatus);
    s.setRoute(shell.parseRoute("#/settings"));
    expect(settings.getAttribute("aria-current")).toBe("page");
    const onOpen = vi.fn();
    const dot = status.statusRailDot(STATUS_RUN, { onOpen });
    expect(dot.getAttribute("aria-label")).toBe("Tasks run");
    expect(dot.querySelector(".sdot")!.classList.contains("o")).toBe(true);
    dot.click();
    expect(onOpen).toHaveBeenCalledOnce();
    expect(status.statusRailDot(null, { onOpen })).toBeNull();
  });

  it("the search field opens the Journal's search on Enter", () => {
    const onSearch = vi.fn();
    const root = new FakeEl("div");
    shell.buildShell(root, WORDS, { onSearch, onShortcuts: vi.fn() });
    const input = root.querySelector(".sb input")!;
    input.value = "inbox summary";
    input.fire("keydown", { key: "Enter" });
    expect(onSearch).toHaveBeenCalledWith("inbox summary");
  });

  it("draws the boot frame and the expired page from the boot words only", () => {
    const root = new FakeEl("div");
    // The view's title is a name of the frame: it shows before the word list, loading or failed.
    shell.bootFrame(root, { phase: "loading", view: "journal" });
    expect(root.dataset.state).toBe("loading");
    expect(texts(root)).toEqual([BOOT_WORDS.views.journal, BOOT_WORDS.loading, BOOT_WORDS.loading]);
    expect(root.querySelector(".vh h1")!.textContent).toBe(BOOT_WORDS.views.journal);
    const retry = vi.fn();
    shell.bootFrame(root, { phase: "failed", failure: "error", view: "journal", onRetry: retry });
    expect(texts(root)).toEqual([BOOT_WORDS.views.journal, BOOT_WORDS.load_failed, BOOT_WORDS.load_failed_body, BOOT_WORDS.retry]);
    // The failure is the error card: a danger callout, announced.
    const card = root.querySelector(".call.f.ec")!;
    expect(card.getAttribute("role")).toBe("alert");
    expect(card.querySelector("b")!.textContent).toBe(BOOT_WORDS.load_failed);
    root.querySelector("button")!.click();
    expect(retry).toHaveBeenCalledOnce();
    shell.bootFrame(root, { phase: "failed", failure: "unreachable" });
    expect(texts(root)).toContain(BOOT_WORDS.load_unreachable_body);
    shell.expiredPage(root, { inApp: false });
    expect(root.dataset.state).toBe("link-expired");
    expect(root.querySelector("main h1")).not.toBeNull();
    expect(texts(root)).toEqual([BOOT_WORDS.link_expired, BOOT_WORDS.link_expired_body, BOOT_WORDS.link_expired_command, BOOT_WORDS.copy, BOOT_WORDS.link_expired_mac]);
    const reload = vi.fn();
    shell.expiredPage(root, { inApp: true, reload });
    expect(root.dataset.state).toBe("reconnecting");
    expect(texts(root)).toEqual([BOOT_WORDS.reconnecting, BOOT_WORDS.reconnecting_body, BOOT_WORDS.reload]);
    root.querySelector("button")!.click();
    expect(reload).toHaveBeenCalledOnce();
  });
});

describe("status and the Claude limit", () => {
  const onFix = vi.fn();
  const words = WORDS;

  it("each readiness problem takes its own tone; the banner the first problem's", () => {
    const two = {
      ...STATUS_OFF,
      dialog: {
        ...STATUS_OFF.dialog,
        problems: [
          { ...STATUS_OFF.dialog.problems[0]!, tone: "danger" },
          { code: "no_runner", tone: "warn", text: "1 Gemini task cannot start: there is no Gemini key.", hint: "Add the key.", fixes: [] },
        ],
      },
    };
    const box = new FakeEl("div");
    box.append(...status.readinessContent(two, { words, offline: false, onFix, onClose: vi.fn(), titleId: "t" }).flat().filter(Boolean));
    expect(box.querySelector(".probs")!.children.map((c) => c.getAttribute("class"))).toEqual(["call f", "call w"]);
    const amber = { ...STATUS_OFF, tone: "attention", dialog: { ...STATUS_OFF.dialog, problems: [two.dialog.problems[1]] } };
    expect(status.statusBanner(amber, { offline: false, onFix, onWhy: vi.fn() }).classList.contains("d")).toBe(false);
    expect(status.statusBanner(two, { offline: false, onFix, onWhy: vi.fn() }).classList.contains("d")).toBe(true);
  });

  it("the narrow Claude pill draws the server's short label; the lost link says when, from the last answer's time", () => {
    const pill = status.usagePill({ control: { ...USAGE.control, short: "Claude 72%" } }, { onOpen: vi.fn() });
    expect(texts(pill)).toEqual(["Claude 72%"]);
    expect(texts(status.offlineBanner(words, { asOf: "14:31", onRetry: vi.fn() }))).toContain(fill(BOOT_WORDS.disconnected_body_at, { time: "14:31" }));
    expect(texts(status.offlineBanner(words, { asOf: null, onRetry: vi.fn() }))).toContain(BOOT_WORDS.disconnected_body);
  });

  it("draws each status state in its tone, with Start it only when the server offers it now", () => {
    const run = status.statusSidebar(STATUS_RUN, { connection: "live", words, onOpen: vi.fn(), onFix });
    expect(texts(run)).toEqual(["Tasks run", "Checked 2 min ago"]);
    expect(run.querySelector(".okd")).not.toBeNull();
    const may = status.statusSidebar({ ...STATUS_RUN, tone: "attention", title: "Tasks may not run", line: "Last check 42 min ago" }, { connection: "live", words, onOpen: vi.fn(), onFix });
    expect(may.classList.contains("w")).toBe(true);
    const off = status.statusSidebar(STATUS_OFF, { connection: "live", words, onOpen: vi.fn(), onFix });
    expect(off.classList.contains("d")).toBe(true);
    expect(texts(off)).toEqual(["Tasks will not run", "Background service is off", "Start it"]);
    off.querySelector(".sta button")!.click();
    expect(onFix).toHaveBeenCalledWith(START, expect.anything());
    const started = { ...STATUS_OFF, banner: { ...STATUS_OFF.banner, fixes: [{ ...START, state: { allowed: false, reason: "Started from this page; it runs now." } }] } };
    expect(texts(status.statusSidebar(started, { connection: "live", words, onOpen: vi.fn(), onFix }))).toEqual(["Tasks will not run", "Background service is off"]);
    const down = status.statusSidebar(STATUS_RUN, { connection: "down", retryIn: 4, words, onOpen: vi.fn(), onFix });
    expect(texts(down)).toEqual(["Disconnected", "Retrying in 4 s"]);
  });

  it("checking: no OK dot, no alert, no banner; the dot is the quiet one", () => {
    const checking = { ...STATUS_RUN, state: "checking", tone: "checking", title: "Will tasks run?", line: "Checking the background service…", banner: null };
    const block = status.statusSidebar(checking, { connection: "live", words, onOpen: vi.fn(), onFix });
    expect(texts(block)).toEqual(["Will tasks run?", "Checking the background service…"]);
    expect(block.querySelector(".okd")).toBeNull();
    expect(block.querySelector(".i-alert")).toBeNull();
    expect(block.classList.contains("w") || block.classList.contains("d")).toBe(false);
    expect(status.statusBanner(checking, { onFix, onWhy: vi.fn() })).toBeNull();
    expect(status.statusRailDot(checking, { onOpen: vi.fn() }).querySelector(".sdot")!.classList.contains("off")).toBe(true);
  });

  it("the banner carries the fixes and Why?; offline, a fix that writes is grey with the reason", () => {
    expect(status.statusBanner(STATUS_RUN, { onFix, onWhy: vi.fn() })).toBeNull();
    const onWhy = vi.fn();
    const b = status.statusBanner(STATUS_OFF, { offline: false, onFix, onWhy });
    expect(texts(b)).toEqual([STATUS_OFF.banner.title, STATUS_OFF.banner.body, "Start it", "Why?"]);
    b.querySelectorAll("button")[1]!.click();
    expect(onWhy).toHaveBeenCalledOnce();
    const offline = status.statusBanner(STATUS_OFF, { offline: true, onFix, onWhy });
    expect(texts(offline)).toContain(BOOT_WORDS.offline_reason);
    expect(offline.querySelector("button")!.getAttribute("aria-disabled")).toBe("true");
  });

  it("the update callout: the line as text with Dismiss; none without a line or once dismissed", () => {
    const line = "Tidegap 0.35.0 is out. Run tidegap update. <i>x</i>";
    const onDismiss = vi.fn();
    expect(shell.updateCallout(null, { words, dismissed: null, onDismiss })).toBeNull();
    const c = shell.updateCallout(line, { words, dismissed: null, onDismiss });
    expect(texts(c)).toEqual([line, WORDS.acts.dismiss]);
    expect(c.querySelector("i")).toBeNull();
    c.querySelector("button")!.click();
    expect(onDismiss).toHaveBeenCalledWith(line);
    expect(shell.updateCallout(line, { words, dismissed: line, onDismiss })).toBeNull();
  });

  it("test mode: the server's line as a plain notice; none on a real server", () => {
    expect(status.testModeBanner(STATUS_RUN)).toBeNull();
    const line = "Test mode: the background service is simulated.";
    expect(texts(status.testModeBanner({ ...STATUS_RUN, test_mode: line }))).toEqual([line]);
  });

  it("the readiness dialog: each problem with its buttons and copy chips, Details folded, Close", () => {
    const onClose = vi.fn();
    const box = new FakeEl("div");
    box.append(...status.readinessContent(STATUS_OFF, { words, offline: false, onFix, onClose, titleId: "t" }).flat().filter(Boolean));
    const t = texts(box);
    expect(t.slice(0, 2)).toEqual(["Will tasks run? No.", "1 problem stops 23 waiting tasks."]);
    expect(t).toEqual(expect.arrayContaining(["Start it", "Start it with the Mac", "Details", "Data file", "~/.tidegap/tidegap.db", "Close"]));
    // One way to do one thing: with the "Start it with the Mac" button, its terminal line is not drawn.
    expect(t).not.toContain("tidegap install");
    expect(box.querySelectorAll(".probs .cpy")).toHaveLength(0);
    expect(box.querySelector("details")!.hasAttribute("open")).toBe(false);
    box.querySelectorAll(".probs button")[1]!.click();
    expect(onFix).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "install" }), expect.anything());
    box.querySelector(".dft button")!.click();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("the readiness dialog: the terminal line shows when the server does not offer the button, or refused it", () => {
    const problem = STATUS_OFF.dialog.problems[0]!;
    const noButton = { ...STATUS_OFF, dialog: { ...STATUS_OFF.dialog, problems: [{ ...problem, fixes: problem.fixes.filter((f) => f.kind !== "install") }] } };
    const box = new FakeEl("div");
    box.append(...status.readinessContent(noButton, { words, offline: false, onFix, onClose: vi.fn(), titleId: "t" }).flat().filter(Boolean));
    expect(texts(box)).toEqual(expect.arrayContaining(["Start it", "To start it with the Mac, run this once in a terminal:", "tidegap install"]));
    expect(texts(box)).not.toContain("Start it with the Mac");
    const refused = { ...STATUS_OFF, install: { state: "failed", line: "Start it with the Mac failed: launchctl refused. Nothing changed.", command: "tidegap install" } };
    const box2 = new FakeEl("div");
    box2.append(...status.readinessContent(refused, { words, offline: false, onFix, onClose: vi.fn(), titleId: "t" }).flat().filter(Boolean));
    expect(box2.querySelectorAll(".probs .cpy")).toHaveLength(0);
    expect(texts(box2)).toEqual(expect.arrayContaining([refused.install.line, "tidegap install"]));
  });

  it("the Claude limit: its block and bar, and nothing when limit reads are off", () => {
    const onOpen = vi.fn();
    const ok = status.usageSidebar(USAGE, { onOpen });
    expect(texts(ok)).toEqual(["Claude 5h · 72%", "Resets 16:30"]);
    expect(ok.querySelector(".meter i")!.style.width).toBe("72%");
    const setup = status.usageSidebar(USAGE_SETUP, { onOpen });
    expect(texts(setup)).toEqual(["Claude limits", "No reading yet", "Set up"]);
    expect(setup.querySelector(".meter")).toBeNull();
    expect(status.usageSidebar({ tz: "x", control: null, panel: null }, { onOpen })).toBeNull();
  });

  it("the usage panel: the windows and Show spend; with no reading, Connect Claude Code", () => {
    const box = new FakeEl("div");
    box.append(...status.usagePanel(USAGE, { words, onSpend: vi.fn(), onConnect: vi.fn() }));
    expect(texts(box)).toEqual(expect.arrayContaining(["Claude limits", "5 hours", "72%", "resets 16:30", "Show spend"]));
    const box2 = new FakeEl("div");
    const onConnect = vi.fn();
    box2.append(...status.usagePanel(USAGE_SETUP, { words, onSpend: vi.fn(), onConnect }));
    expect(texts(box2)).toEqual(expect.arrayContaining(["Claude Code does not send its limits to Tidegap yet.", "Connect Claude Code"]));
    box2.querySelector(".btn.pri")!.click();
    expect(onConnect).toHaveBeenCalledOnce();
    const failed = new FakeEl("div");
    failed.append(...status.usagePanel(USAGE_SETUP, { words, ui: { connect: "failed" }, onSpend: vi.fn(), onConnect }));
    expect(texts(failed)).toEqual(expect.arrayContaining([USAGE_SETUP.panel.setup.failed, USAGE_SETUP.panel.setup.command]));
  });
});

/** A fake page server for the app: view answers, POST answers by path, and one event stream at a time. */
function fakeServer(answers = views(), posts: Record<string, () => Response> = {}, gets: Record<string, () => Response> = {}) {
  const calls: string[] = [];
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const fetch = vi.fn(async (path: string, init: { method?: string } = {}) => {
    calls.push(`${init.method ?? "GET"} ${path.replace(/\?.*$/, "")}`);
    if (path === "/api/events") {
      let ctl!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({ start: (c) => void (ctl = c) });
      streams.push(ctl);
      ctl.enqueue(enc.encode("event: hello\ndata: {}\n\n"));
      return new Response(body, { status: 200 });
    }
    if (init.method === "POST") return posts[path]?.() ?? new Response("{}", { status: 200 });
    if (gets[path]) return gets[path]();
    const name = /^\/api\/view\/([\w-]+)/.exec(path)?.[1] ?? "";
    const a = (answers as Record<string, unknown>)[name];
    return a === undefined ? new Response('{"error":"not found"}', { status: 404 }) : new Response(JSON.stringify(a), { status: 200 });
  });
  vi.stubGlobal("fetch", fetch);
  return {
    calls,
    streams,
    send(text: string) {
      streams.at(-1)!.enqueue(enc.encode(text));
    },
  };
}

describe("the app", () => {
  let running: Any = null;
  afterEach(async () => {
    running?.stop();
    running = null;
    vi.unstubAllGlobals();
  });

  async function startApp(hash = "#/agenda", extra: Record<string, unknown> = {}) {
    win.location._hash = hash;
    const root = new FakeEl("div");
    doc.body.append(root);
    running = await app.start(root, "tok", { win: { ...win, ...extra, location: win.location, addEventListener: win.addEventListener.bind(win) }, doc });
    await flush();
    return root;
  }

  it("draws the window, the view the route names and follows the route; the token stays out of the address", async () => {
    // A Settings section the page does not know (every section of today is built): the frame's not-built state under the server's label.
    const nav = [{ id: "general", label: "General", hint: null, tone: null, aria: "" }, { id: "later", label: "Later", hint: null, tone: null, aria: "" }];
    fakeServer({ ...views(), settings: { title: "Settings", nav, general: null, region: null, limits: null } });
    const root = await startApp("#/settings/later");
    expect(root.dataset.state).toBe("view");
    expect(root.dataset.view).toBe("settings");
    expect(texts(root.querySelector(".content .sbody")!)).toEqual(["Later", BOOT_WORDS.not_built]);
    expect(root.querySelector(".sb a[href=#/settings]")!.hidden).toBe(false);
    // The Timeline's word in the sidebar is the status view's.
    expect(root.querySelector(".sb a[href=#/timeline] small")!.textContent).toBe("clean now");
    win.location.hash = "#/journal";
    expect(root.dataset.view).toBe("journal");
    expect(doc.activeElement?.getAttribute("id")).toBe("view-title");
    // A pane opens beside the list and leaves the list as it is.
    const list = root.querySelector(".content")!.firstElementChild;
    win.location.hash = "#/journal/task/seed-done";
    expect(root.querySelector(".content")!.firstElementChild).toBe(list);
    expect(root.querySelector(".app")!.dataset.pane).toBe("task");
    // The task pane draws its own frame (task-pane.js; its own tests).
    expect(root.querySelector(".pn .pnh")).not.toBeNull();
    // Escape closes the pane.
    doc.key("Escape");
    expect(win.location.hash).toBe("#/journal");
    expect(root.querySelector(".app")!.dataset.pane).toBeUndefined();
  });

  it("a Journal search beside an open pane reads the pane's place again with the new query", async () => {
    const journal = { version: 1, sub: "", acts: [], search: { query: "", placeholder: "Search", clear: "Clear the search", line: null }, filters: [], clear: null, groups: [], end: null, jump: null, empty: null, no_match: null };
    fakeServer({ ...views(), journal });
    const set = (_s: unknown, _t: string, h: string) => (win.location._hash = h);
    const root = await startApp(shell.routeHash({ view: "journal", query: "", pane: { kind: "task", id: "seed-done", group: "journal" } }), { history: { pushState: set, replaceState: set } });
    const placeReads = () => (globalThis.fetch as Any).mock.calls.map((c: Any) => String(c[0])).filter((p: string) => p.startsWith("/api/view/task/seed-done"));
    const before = placeReads().length;
    expect(before).toBeGreaterThan(0);
    const input = root.querySelector(".content input")!;
    input.value = "inbox";
    input.fire("keydown", { key: "Enter" });
    await flush();
    expect(win.location.hash).toContain("q=inbox");
    expect(placeReads().slice(before).some((p: string) => p.includes("group=journal") && p.includes("q=inbox"))).toBe(true);
  });

  it("keys: 1 to 4 open the views, / the search, ? toggles the shortcuts dialog", async () => {
    fakeServer();
    const root = await startApp();
    doc.key("2");
    expect(root.dataset.view).toBe("journal");
    doc.key("3");
    expect(root.dataset.view).toBe("jobs");
    doc.key("/");
    expect(doc.activeElement?.tagName).toBe("input");
    doc.activeElement = null;
    doc.key("?");
    const dlg = doc.body.querySelector(".dlg")!;
    expect(texts(dlg)).toEqual(expect.arrayContaining(["Keyboard shortcuts", "Move around", "The selected task", "Close"]));
    doc.key("?");
    expect(doc.body.querySelector(".dlg")).toBeNull();
    root.querySelector("button[aria-keyshortcuts=?]")!.click();
    expect(doc.body.querySelector(".dlg")).not.toBeNull();
    doc.key("Escape");
    expect(doc.body.querySelector(".dlg")).toBeNull();
  });

  describe("the router's one guard: a changed job form asks before any way out", () => {
    const FORM = {
      version: 12,
      title: "New job",
      job_id: null,
      revision: null,
      hints: {},
      values: { runner: "prompt", provider: "claude-code", tools: "none", cadence: { kind: "daily" }, notify: "every_run", time_zone: "Europe/Paris" },
      read_only: null,
      templates: [],
      save: "Save job",
    };
    const DISCARD = { title: "Discard your changes?", body: "You changed Title in “x”. Closing now loses it.", keep: "Keep editing", discard: "Discard" };
    const CHECK = { errors: {}, save: { allowed: true }, guarantee: "", first_run: null, folder_hint: null };
    const formServer = () => {
      const checked = () => new Response(JSON.stringify({ ...CHECK, discard: DISCARD }), { status: 200 });
      return fakeServer({ ...views(), "job-form": FORM }, { [`/api/view/job-form/check?${new URLSearchParams({ tz: Intl.DateTimeFormat().resolvedOptions().timeZone })}`]: checked });
    };
    const typeTitle = async (root: FakeEl) => {
      const title = root.querySelector("[data-k=title]")!;
      title.value = "x";
      title.fire("input");
      await flush();
    };
    const scrim = () => doc.body.querySelector(".scrim");
    const answer = async (label: string) => {
      await flush();
      scrim()!.querySelectorAll("button").find((b) => b.textContent === label)!.click();
      await flush();
    };

    it("stopping the app clears the form's check timer: no check is asked after the stop", async () => {
      const server = formServer();
      const root = await startApp("#/jobs/new");
      await new Promise((r) => setTimeout(r, CHECK_PAUSE_MS + 50));
      const title = root.querySelector("[data-k=title]")!;
      title.value = "x";
      title.fire("input");
      const before = server.calls.filter((c) => c.endsWith("/check")).length;
      running.stop();
      await new Promise((r) => setTimeout(r, CHECK_PAUSE_MS + 100));
      expect(server.calls.filter((c) => c.endsWith("/check")).length).toBe(before);
    });

    it("an unchanged form never asks: a view key leaves at once, and the tab closes without the browser's prompt", async () => {
      formServer();
      const root = await startApp("#/jobs/new");
      expect(root.querySelector("[data-k=title]")).not.toBeNull();
      const unload = { defaultPrevented: false, returnValue: undefined as unknown, preventDefault() { this.defaultPrevented = true; } };
      for (const fn of win.listeners.beforeunload ?? []) fn(unload as Any);
      expect(unload.defaultPrevented).toBe(false);
      doc.key("2");
      await flush();
      expect(scrim()).toBeNull();
      expect(root.dataset.view).toBe("journal");
    });

    it("a view key, a nav link and Escape ask the server's question: Keep stays on the form, Discard goes where the way out pointed", async () => {
      formServer();
      const root = await startApp("#/jobs/new");
      await typeTitle(root);
      doc.key("2");
      await answer(DISCARD.keep);
      expect([win.location.hash, root.querySelector("[data-k=title]")!.value]).toEqual(["#/jobs/new", "x"]);
      doc.activeElement = null;
      doc.key("Escape");
      await answer(DISCARD.keep);
      expect(win.location.hash).toBe("#/jobs/new");
      const link = root.querySelector(".sb a[href=#/timeline]")!;
      expect(link.click().defaultPrevented).toBe(true);
      await answer(DISCARD.keep);
      expect(win.location.hash).toBe("#/jobs/new");
      // A second way out while the question is open is not a second question.
      doc.key("4");
      await flush();
      expect(doc.body.querySelectorAll(".scrim")).toHaveLength(1);
      await answer(DISCARD.discard);
      expect([win.location.hash, root.dataset.view]).toEqual(["#/timeline", "timeline"]);
    });

    it("browser Back: the form's route comes back and the form asks; Discard follows the browser, Keep stays", async () => {
      formServer();
      const pushed: string[] = [];
      const history = { pushState: (_s: unknown, _t: string, h: string) => (pushed.push(h), (win.location._hash = h)) };
      const root = await startApp("#/jobs/new", { history });
      await typeTitle(root);
      win.location.hash = "#/agenda";
      expect(pushed).toEqual(["#/jobs/new"]);
      await answer(DISCARD.keep);
      expect([win.location.hash, root.dataset.view, root.querySelector("[data-k=title]")!.value]).toEqual(["#/jobs/new", "jobs", "x"]);
      win.location.hash = "#/agenda";
      await answer(DISCARD.discard);
      expect([win.location.hash, root.dataset.view]).toEqual(["#/agenda", "agenda"]);
    });

    it("closing or reloading the tab: the browser's own prompt only while the form is changed", async () => {
      formServer();
      const root = await startApp("#/jobs/new");
      await typeTitle(root);
      const unload = { defaultPrevented: false, returnValue: undefined as unknown, preventDefault() { this.defaultPrevented = true; } };
      for (const fn of win.listeners.beforeunload ?? []) fn(unload as Any);
      expect([unload.defaultPrevented, unload.returnValue]).toEqual([true, ""]);
    });
  });

  it("the needs-you view's update line shows once above the view; Dismiss hides it", async () => {
    const line = "Tidegap 0.35.0 is out. Run tidegap update.";
    fakeServer({ ...views(), "needs-you": { ...NEEDS, update_line: line } });
    const root = await startApp();
    expect(texts(root.querySelector(".notices")!).filter((t) => t === line)).toHaveLength(1);
    root.querySelector('.notices [data-k="dismiss-update"]')!.click();
    await flush();
    expect(texts(root.querySelector(".notices")!)).not.toContain(line);
  });

  it("no update line, no callout", async () => {
    fakeServer(views());
    const root = await startApp();
    expect(root.querySelector('.notices [data-k="dismiss-update"]')).toBeNull();
  });

  it("a refused Start it says so with the server's sentence; the status refetches after", async () => {
    const srv = fakeServer({ ...views(), status: STATUS_OFF }, { "/api/dispatcher/start": () => new Response('{"error":"The service manager refused it."}', { status: 409 }) });
    const root = await startApp();
    expect(texts(root.querySelector(".notices")!)).toContain(STATUS_OFF.banner.title);
    srv.calls.length = 0;
    root.querySelector(".notices .btn.pri")!.click();
    await flush();
    expect(srv.calls).toEqual(["POST /api/dispatcher/start", "GET /api/view/status"]);
    const toast = root.querySelector(".toast")!;
    expect(toast.textContent).toBe("Start it failed: The service manager refused it. Nothing changed.");
    expect(toast.getAttribute("role")).toBe("alert");
  });

  it("the readiness dialog opens from the status and closes with Close", async () => {
    fakeServer({ ...views(), status: STATUS_OFF });
    const root = await startApp();
    root.querySelector(".sbf .stb")!.click();
    const dlg = doc.body.querySelector(".dlg")!;
    expect(dlg.getAttribute("role")).toBe("dialog");
    expect(texts(dlg)[0]).toBe("Will tasks run? No.");
    dlg.querySelector(".dft button")!.click();
    expect(doc.body.querySelector(".dlg")).toBeNull();
  });

  it("Connect Claude Code posts once, however often it is pressed", async () => {
    const srv = fakeServer({ ...views(), usage: USAGE_SETUP });
    const root = await startApp();
    root.querySelectorAll(".sbf .stb")[1]!.click();
    await flush();
    const pop = doc.body.querySelector(".pop")!;
    const connect = () => pop.querySelector(".btn.pri")!.click();
    connect();
    connect();
    await flush();
    expect(srv.calls.filter((c) => c === "POST /api/usage/statusline")).toHaveLength(1);
    expect(texts(pop)).toContain(USAGE_SETUP.panel.setup.connected);
  });

  it("the usage panel is placed again when its setup arrives, so a taller panel stays inside the window", async () => {
    fakeServer({ ...views(), usage: USAGE_SETUP });
    const root = await startApp();
    const anchor = root.querySelectorAll(".sbf .stb")[1]!;
    // The first panel fits below the control; the setup makes it too tall for that.
    anchor.getBoundingClientRect = () => ({ top: 500, bottom: 530, left: 20, right: 220, width: 200, height: 30, x: 20, y: 500, toJSON: () => ({}) });
    anchor.click();
    const pop = doc.body.querySelector(".pop")!;
    expect(pop.getAttribute("data-side")).toBe("below");
    Object.defineProperty(pop, "offsetHeight", { configurable: true, get: () => 400 });
    await flush();
    expect(texts(pop)).toContain("Connect Claude Code");
    expect(pop.getAttribute("data-side")).toBe("above");
    expect(pop.style.top).toBe(`${500 - 4 - 400}px`);
  });

  it("an appearance event switches the theme without a reload; a change refetches the counts", async () => {
    const srv = fakeServer();
    await startApp();
    srv.send('event: appearance\ndata: {"theme":"dark"}\n\n');
    await flush();
    expect(doc.documentElement.getAttribute("data-theme")).toBe("dark");
    srv.calls.length = 0;
    srv.send('event: tasks\ndata: {"ids":["a"]}\n\n');
    await flush();
    expect(srv.calls.sort()).toEqual(["GET /api/view/needs-you", "GET /api/view/status"]);
    expect(win.reloads).toBe(0);
  });

  it("a dropped stream shows the lost connection and Retry now; it clears when the stream is back", async () => {
    const srv = fakeServer();
    const root = await startApp();
    srv.streams.at(-1)!.close();
    await flush();
    expect(texts(root.querySelector(".notices")!)).toEqual(expect.arrayContaining([BOOT_WORDS.disconnected, "Retry now"]));
    expect(texts(root.querySelector(".sbf")!)).toContain("Disconnected");
    root.querySelector(".notices button")!.click();
    await flush(10);
    expect(root.querySelector(".notices .ban.q")).toBeNull();
  });

  it("a 401 shows the expired page in a browser, and tells the Mac window, which reconnects", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    const root = await startApp();
    expect(root.dataset.state).toBe("link-expired");
    const postMessage = vi.fn();
    const root2 = await startApp("#/agenda", { webkit: { messageHandlers: { tidegap: { postMessage } } } });
    expect(root2.dataset.state).toBe("reconnecting");
    expect(postMessage).toHaveBeenCalledExactlyOnceWith("expired");
  });

  it("a first load that fails says so with Retry, and Retry loads again", async () => {
    let fail = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (fail) return new Response('{"error":"internal error"}', { status: 500 });
        return fakeServerAnswer(path);
      }),
    );
    const root = await startApp();
    expect(root.dataset.state).toBe("failed");
    fail = false;
    root.querySelector("button")!.click();
    await flush(10);
    expect(root.dataset.state).toBe("view");
  });

  it("Cancel it… asks the question the fix carries, then cancels; Keep sends nothing; not allowed is grey with its reason", async () => {
    const LONG = {
      ...STATUS_OFF,
      state: "may_not_run",
      tone: "attention",
      title: "Tasks may not run",
      banner: { ...STATUS_OFF.banner, fixes: [] },
      dialog: {
        ...STATUS_OFF.dialog,
        problems: [
          {
            code: "long_run",
            text: "“Build” has run for 95 minutes; due tasks wait until it ends.",
            hint: null,
            fixes: [
              { kind: "open_task", label: "Open task", task_id: "t 1" },
              { kind: "cancel_task", label: "Cancel it…", task_id: "t 1" },
            ],
          },
        ],
      },
    };
    const confirm = { title: "Cancel this task?", body: "It stops now.", keep: "Keep", go: "Yes, cancel" };
    const withFix = (fix: Record<string, unknown>) => ({ ...LONG, dialog: { ...LONG.dialog, problems: [{ ...LONG.dialog.problems[0]!, fixes: [LONG.dialog.problems[0]!.fixes[0]!, { kind: "cancel_task", label: "Cancel it…", task_id: "t 1", ...fix }] }] } });
    const answers: Record<string, unknown> = { ...views(), status: withFix({ state: { allowed: true }, confirm }) };
    const srv = fakeServer(answers);
    const root = await startApp();
    const press = async () => {
      root.querySelector(".sbf .stb")!.click();
      const button = doc.body.querySelectorAll(".dlg .probs button").find((b: FakeEl) => texts(b)[0] === "Cancel it…")!;
      srv.calls.length = 0;
      button.click();
      await flush();
    };
    await press();
    // The readiness dialog gives way to the server's question.
    let ask = doc.body.querySelector("[role=alertdialog]")!;
    expect(texts(ask)).toEqual([confirm.title, confirm.body, confirm.keep, confirm.go]);
    ask.querySelectorAll("button")[1]!.click();
    await flush();
    // The fix carries the question: nothing is fetched before it is asked.
    expect(srv.calls).toEqual(["POST /api/tasks/t%201/cancel", "GET /api/view/status", "GET /api/view/needs-you"]);
    await press();
    ask = doc.body.querySelector("[role=alertdialog]")!;
    ask.querySelectorAll("button")[0]!.click();
    await flush();
    expect(srv.calls.filter((c) => c.startsWith("POST"))).toEqual([]);
    answers.status = withFix({ state: { allowed: false, reason: "It finished meanwhile." } });
    await running.store.refetch(["status"]);
    await press();
    expect(doc.body.querySelector("[role=alertdialog]")).toBeNull();
    expect(srv.calls.filter((c) => c.startsWith("POST"))).toEqual([]);
    // Not allowed now: the fix is grey with the server's reason under it, and pressing it does nothing.
    const grey = doc.body.querySelectorAll(".dlg .probs button").find((b: FakeEl) => texts(b)[0] === "Cancel it…")!;
    expect(grey.getAttribute("aria-disabled")).toBe("true");
    expect(texts(grey.parentNode!)).toContain("It finished meanwhile.");
  });

  it("while a dialog is open the page's keys wait; ? still closes the shortcuts dialog", async () => {
    fakeServer({ ...views(), status: STATUS_OFF });
    const root = await startApp();
    root.querySelector(".sbf .stb")!.click();
    expect(doc.body.querySelector(".dlg")).not.toBeNull();
    doc.key("2");
    doc.key("/");
    expect(root.dataset.view).toBe("agenda");
    doc.key("Escape");
    expect(doc.body.querySelector(".dlg")).toBeNull();
    doc.key("?");
    doc.key("3");
    expect(root.dataset.view).toBe("agenda");
    doc.key("?");
    expect(doc.body.querySelector(".dlg")).toBeNull();
    doc.key("3");
    expect(root.dataset.view).toBe("jobs");
  });

  it("an expired link closes the open panel and sends no request after", async () => {
    const srv = fakeServer({ ...views(), usage: USAGE_SETUP });
    const root = await startApp();
    root.querySelectorAll(".sbf .stb")[1]!.click();
    await flush();
    expect(doc.body.querySelector(".pop")).not.toBeNull();
    running.store.expire();
    await flush();
    expect(root.dataset.state).toBe("link-expired");
    expect(doc.body.querySelector(".pop")).toBeNull();
    srv.calls.length = 0;
    await running.store.refetch(["status"]);
    await expect(api.get("/api/view/status")).rejects.toBeInstanceOf(api.SessionExpired);
    expect(srv.calls).toEqual([]);
  });

  it("a new #token= link in the address reloads the page", async () => {
    fakeServer();
    await startApp();
    win.location.hash = "#token=new";
    expect(win.reloads).toBe(1);
  });
});

function fakeServerAnswer(path: string): Response {
  if (path === "/api/events") return new Response(new ReadableStream(), { status: 200 });
  const name = /^\/api\/view\/([\w-]+)/.exec(path)?.[1] ?? "";
  return new Response(JSON.stringify((views() as Record<string, unknown>)[name] ?? {}), { status: 200 });
}
