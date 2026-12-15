/**
 * The new page's Agenda (ui/agenda.js): it draws the server's answer as
 * it comes, keeps the reader's place while answers change, appends pages
 * without drawing again what is there, and carries out acts and group acts
 * by their server states (docs/spec/ui-client-api.md "Views for the page").
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { WORDS } from "../src/ui/views/words.js";
import { BUCKET, dayAnswer, EMPTY, SERIES, waiting } from "./fixtures/agenda-answers.js";
import { doc, FakeEl, installNextDom, texts, win } from "./fixtures/page-dom.js";

installNextDom();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const agenda = (await import("../ui/agenda.js")) as Any;
const { BOOT_WORDS } = (await import("../ui/boot-words.js")) as Any;

const flush = async (n = 8) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};


/** A context as the app hands one to a view, with the server's answers queued per request. */
function setup({ answers = [dayAnswer()], pages = {}, gets = {}, words = WORDS as Any, post = async () => ({}) }: Any = {}) {
  const root = new FakeEl("div");
  doc.body.append(root);
  const views: Any[] = [];
  const queue = [...answers];
  const header: Any = {};
  const toasts: Any[] = [];
  const refused: Any[] = [];
  const posts: Any[] = [];
  const ctx: Any = {
    route: { view: "agenda", pane: null, query: "" },
    go: (hash: string) => {
      win.location.hash = hash;
      ctx.route = { ...ctx.route, pane: /task\/(.+)$/.exec(hash) ? { kind: "task", id: decodeURIComponent(/task\/(.+)$/.exec(hash)![1]!) } : null };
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
          const page = pages[key];
          if (!page) throw new Error(`no page ${key}`);
          return page;
        }
        const next = queue.length > 1 ? queue.shift() : queue[0];
        if (next instanceof Error) throw next;
        return next;
      },
      get: async (path: string) => {
        views.push({ get: path.replace(/\?.*$/, "") });
        const hit = gets[path.replace(/[?&]tz=[^&]*/, "")] ?? gets[path.replace(/\?.*$/, "")];
        if (hit instanceof Error) throw hit;
        if (!hit) throw new Error(`no get ${path}`);
        return typeof hit === "function" ? hit(path) : hit;
      },
      post: async (path: string, body: Any) => {
        posts.push([path, body]);
        return post(path, body);
      },
    },
  };
  const handle = agenda.render(root, { ...words }, ctx);
  return { root, handle, ctx, views, header, toasts, refused, posts };
}

const rowIds = (root: FakeEl) => root.querySelectorAll(".row[tabindex]").map((r) => r.getAttribute("data-id"));
const rowOf = (root: FakeEl, id: string) => root.querySelectorAll(".row[tabindex]").find((r) => r.getAttribute("data-id") === id)!;
const buttonNamed = (root: FakeEl, label: string) => root.querySelectorAll("button").find((b) => b.textContent === label)!;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the Agenda draws the answer", () => {
  it("draws the groups in the answer's order with their words, the strip, the header and the jobs line", async () => {
    const { root, header } = setup();
    await flush();
    expect(root.querySelectorAll(".grp").map((g) => g.getAttribute("data-group"))).toEqual(["needs_you", "running", "day:2026-12-05", "day:2026-12-06"]);
    expect(header.sub).toBe("23 waiting · next run 15:00");
    expect(texts(root.querySelector(".strip")!)).toEqual(["Grid FR", " · ", "clean now until 17:00", "next 72 h", "Timeline"]);
    expect(root.querySelector(".strip .nw")!.style.left).toBe("0%");
    expect(rowIds(root)).toEqual(["t-failed", "t-job-failed", "t-result", "t-running", "t-a", "t-series", "hour:2026-12-05T21"]);
    // A folded day draws its head only, with the server's words; Tomorrow has no rows.
    const tomorrow = root.querySelector("[data-group=day:2026-12-06]")!;
    expect(texts(tomorrow)).toEqual(["Tomorrow", "Sun 6 Dec · 8", "cleanest 03:00", "very clean"]);
    expect(tomorrow.querySelector(".gtg")!.getAttribute("aria-expanded")).toBe("false");
    expect(texts(root.querySelector(".jl")!)).toEqual(["Jobs: 4 · 1 needs you", " · ", "Jobs"]);
    // The failure's line under its title, in the failure tone; the acts are the answer's.
    const failed = rowOf(root, "t-failed");
    expect(failed.querySelector(".pv.er")!.textContent).toBe("OpenAI refused the request: too many requests this minute. Tried 2 times.");
    expect(failed.querySelectorAll(".ac .btn").map((b) => b.textContent)).toEqual(["Retry", "Dismiss"]);
  });

  it("draws a grey act with the server's reason as visible text", async () => {
    const { root } = setup();
    await flush();
    const series = rowOf(root, "t-series");
    const runNow = buttonNamed(series, "Run now");
    expect(runNow.getAttribute("aria-disabled")).toBe("true");
    expect(series.querySelector(".why")!.textContent).toBe("Tasks cannot run now");
  });

  it("draws the empty Agenda's steps and their buttons", async () => {
    const { root, header } = setup({ answers: [EMPTY] });
    await flush();
    expect(header.sub).toBe("Nothing waiting");
    expect(root.querySelector("h2")!.textContent).toBe("Nothing waiting.");
    expect(root.querySelector(".cpy span")!.textContent).toBe("/tidegap:defer summarize my notes --by tomorrow 9am");
    buttonNamed(root, "New job").click();
    expect(win.location.hash).toBe("#/jobs/new");
    expect(root.querySelector(".ef a")!.getAttribute("href")).toBe("#/settings/notifications");
  });

  it("a first load that fails says so with Retry, and Retry loads again", async () => {
    const { root } = setup({ answers: [new Error("down"), dayAnswer()] });
    await flush();
    expect(texts(root.querySelector(".ec")!)).toEqual([WORDS.loading.failed.agenda, WORDS.loading.noAnswer, WORDS.loading.retry]);
    buttonNamed(root, WORDS.loading.retry).click();
    await flush();
    expect(root.querySelector(".grp")).not.toBeNull();
  });
});

describe("blocks and questions as the server sends them", () => {
  it("Needs you with nothing in it is not drawn", async () => {
    const answer = dayAnswer();
    answer.groups[0].sections = answer.groups[0].sections.map((x: Any) => ({ ...x, items: [], more: null }));
    const { root } = setup({ answers: [answer] });
    await flush();
    expect(root.querySelector("[data-group=needs_you]")).toBeNull();
    expect(root.querySelector("[data-group=running]")).not.toBeNull();
  });

  it("a Cancel the server undoes is held: the row shows it, Undo sends nothing, the end of the bar sends it as waiting only", async () => {
    const undo = { line: "Cancelled “Translate”.", kept: "Kept “Translate”." };
    const answer = dayAnswer();
    answer.groups[2].sections[0].items[0].action_states.cancel = { allowed: true, undo };
    const { root, handle, posts, toasts, views } = setup({ answers: [answer] });
    await flush();
    rowOf(root, "t-a").click();
    handle.actions.cancel();
    await flush();
    expect(doc.body.querySelector("[role=alertdialog]")).toBeNull();
    expect(posts).toEqual([]);
    expect(toasts.at(-1).text).toBe(undo.line);
    expect(toasts.at(-1).undo.label).toBe(WORDS.acts.undo);
    // The row in its after-state while the act is held.
    expect(rowOf(root, "t-a").classList.contains("dim")).toBe(true);
    expect(rowOf(root, "t-a").querySelector(".tt .x")!.classList.contains("del")).toBe(true);
    // ⌘Z: nothing is sent, the server's "kept" says so, the row is back.
    handle.actions.undo();
    expect(toasts.at(-1)).toEqual({ text: undo.kept });
    expect(rowOf(root, "t-a").classList.contains("dim")).toBe(false);
    // Again, and the bar runs out: Cancel goes as "only if it still waits", then one refetch.
    handle.actions.cancel();
    views.length = 0;
    toasts.at(-1).undo.onExpire();
    await flush();
    expect(posts).toEqual([["/api/tasks/t-a/cancel", { waiting: true }]]);
    expect(views).toEqual([{ name: "agenda" }]);
  });

  it("a held Cancel the server refuses (the task started) is the server's sentence, then a refetch", async () => {
    const answer = dayAnswer();
    answer.groups[2].sections[0].items[0].action_states.cancel = { allowed: true, undo: { line: "Cancelled.", kept: "Kept." } };
    const { root, handle, toasts, refused } = setup({
      answers: [answer],
      post: async () => {
        throw new Error("It started before the undo time ended, so it was not cancelled. Cancel it again to stop its run.");
      },
    });
    await flush();
    rowOf(root, "t-a").click();
    handle.actions.cancel();
    toasts.at(-1).undo.onExpire();
    await flush();
    expect(refused).toEqual([[WORDS.acts.cancel, "It started before the undo time ended, so it was not cancelled. Cancel it again to stop its run."]]);
  });

  it("a Cancel with a question (running) asks first and has no undo", async () => {
    const ask = { title: "Cancel this task?", body: "Its run is stopped.", keep: "Keep", go: "Yes, cancel" };
    const answer = dayAnswer();
    answer.groups[1].sections[0].items[0].acts[0].state = { allowed: true, confirm: ask };
    const { root, posts } = setup({ answers: [answer] });
    await flush();
    buttonNamed(rowOf(root, "t-running"), "Cancel").click();
    await flush();
    const dlg = doc.body.querySelector("[role=alertdialog]")!;
    expect(texts(dlg)).toEqual([ask.title, ask.body, ask.keep, ask.go]);
    buttonNamed(dlg, "Yes, cancel").click();
    await flush();
    expect(posts).toEqual([["/api/tasks/t-running/cancel", {}]]);
  });

  it("the pane opens with the list the row came from", async () => {
    const { root } = setup();
    await flush();
    rowOf(root, "t-a").click();
    expect(win.location.hash).toBe("#/agenda/task/t-a?group=day%3A2026-12-05");
    rowOf(root, "t-result").click();
    expect(win.location.hash).toBe("#/agenda/task/t-result?group=results");
  });
});

describe("the reader's place", () => {
  it("Show N more appends the next page under the rows; the rows above are the same elements", async () => {
    const next = [waiting("t-b", "Second"), waiting("t-c", "Third")];
    const { root, views } = setup({ pages: { "day:2026-12-05@c-today": { items: next, more: null } } });
    await flush();
    const before = root.querySelectorAll(".row[tabindex]");
    views.length = 0;
    buttonNamed(root, "Show 1 more today").click();
    await flush();
    expect(views).toEqual([{ name: "agenda", group: "day:2026-12-05", cursor: "c-today" }]);
    const after = root.querySelectorAll(".row[tabindex]");
    expect(after.slice(0, before.length)).toEqual(before);
    expect(rowIds(root).slice(-2)).toEqual(["t-b", "t-c"]);
    expect(buttonNamed(root, "Show 1 more today")).toBeUndefined();
    expect(doc.activeElement).toBe(rowOf(root, "t-b"));
  });

  it("200 rows and a page of 50 more: the 200 stay the same elements", async () => {
    const many = Array.from({ length: 200 }, (_, i) => waiting(`w-${i}`, `Task ${i}`));
    const answer = dayAnswer();
    answer.groups[2].sections[0].items = many;
    const page = { items: Array.from({ length: 50 }, (_, i) => waiting(`p-${i}`, `Page ${i}`)), more: { cursor: "c2" } };
    const { root } = setup({ answers: [answer], pages: { "day:2026-12-05@c-today": page } });
    await flush();
    const before = root.querySelectorAll("[data-group=day:2026-12-05] .row[tabindex]");
    expect(before).toHaveLength(200);
    buttonNamed(root, "Show 1 more today").click();
    await flush();
    const after = root.querySelectorAll("[data-group=day:2026-12-05] .row[tabindex]");
    expect(after).toHaveLength(250);
    expect(after.slice(0, 200)).toEqual(before);
    // The page's next page: the word list's Show more.
    expect(buttonNamed(root, WORDS.acts.showMore)).toBeDefined();
  });

  it("a folded day opens on click with its first page and stays open across a refetch", async () => {
    const page = { items: [waiting("t-tomorrow", "Tomorrow's task")], more: null };
    const { root, handle, views } = setup({ pages: { "day:2026-12-06": page } });
    await flush();
    root.querySelector("[data-group=day:2026-12-06]")!.querySelector(".gtg")!.click();
    await flush();
    expect(rowIds(root)).toContain("t-tomorrow");
    views.length = 0;
    await handle.reload();
    await flush();
    // One request for the Agenda, one for the page the person opened, from its start.
    expect(views).toEqual([{ name: "agenda" }, { name: "agenda", group: "day:2026-12-06" }]);
    expect(rowIds(root)).toContain("t-tomorrow");
    // Folded again by the person: it stays folded.
    root.querySelector("[data-group=day:2026-12-06]")!.querySelector(".gtg")!.click();
    await flush();
    expect(rowIds(root)).not.toContain("t-tomorrow");
  });

  it("a bucket's Show draws its tasks in its place", async () => {
    const page = { items: [waiting("t-h1", "One"), waiting("t-h2", "Two")], more: null };
    const { root } = setup({ pages: { [BUCKET.group]: page } });
    await flush();
    buttonNamed(root, "Show 10").click();
    await flush();
    expect(rowIds(root)).not.toContain(BUCKET.group);
    expect(rowIds(root).slice(-2)).toEqual(["t-h1", "t-h2"]);
  });

  it("a refetch keeps the selected row and the scroll position", async () => {
    const { root, handle } = setup();
    await flush();
    handle.actions.next();
    handle.actions.next();
    expect(doc.activeElement!.getAttribute("data-id")).toBe("t-job-failed");
    (root as Any).scrollTop = 420;
    await handle.reload();
    await flush();
    const sel = rowOf(root, "t-job-failed");
    expect(sel.getAttribute("aria-current")).toBe("true");
    expect(doc.activeElement).toBe(sel);
    expect((root as Any).scrollTop).toBe(420);
  });
});

describe("live changes (R9)", () => {
  it("the pill takes the word list's words; the page's own writes are no news", async () => {
    const plain = setup({ words: { ...WORDS, events: undefined } });
    await flush();
    // Without the pill's words (an older server), no pill.
    expect(plain.handle.pill(2)).toBeNull();
    const { root, handle } = setup();
    await flush();
    expect(handle.pill(3)).toEqual({ text: "3 new events", show: "Show" });
    expect(handle.pill(500)).toEqual({ text: "99+ new events", show: "Show" });
    buttonNamed(rowOf(root, "t-failed"), "Dismiss").click();
    await flush();
    expect(handle.pill(1)).toBeNull();
    expect(handle.pill(2)).toEqual({ text: "1 new event", show: "Show" });
    // Show (the app's reload) starts the count over.
    await handle.reload();
    expect(handle.pill(1)).toEqual({ text: "1 new event", show: "Show" });
  });
});

describe("acts", () => {
  it("a row act posts once and refetches once; focus comes back to the row", async () => {
    const { root, posts, views } = setup();
    await flush();
    views.length = 0;
    buttonNamed(rowOf(root, "t-failed"), "Retry").click();
    await flush();
    expect(posts).toEqual([["/api/tasks/t-failed/retry", undefined]]);
    expect(views).toEqual([{ name: "agenda" }]);
    expect(doc.activeElement).toBe(rowOf(root, "t-failed"));
  });

  it("a refused act says the server's sentence through the app", async () => {
    const { root, refused } = setup({
      post: async () => {
        throw new Error("already planned");
      },
    });
    await flush();
    buttonNamed(rowOf(root, "t-failed"), "Dismiss").click();
    await flush();
    expect(refused).toEqual([["Dismiss", "already planned"]]);
  });

  it("a group act posts the answer's ids and version, shows the server's sentence and refetches", async () => {
    const { root, posts, toasts, views } = setup({ post: async () => ({ version: 67, done: 1, already: 0, skipped: [], line: "Marked 1 result read." }) });
    await flush();
    views.length = 0;
    buttonNamed(root.querySelector(".need .gh")!, "Mark 1 result read").click();
    await flush();
    expect(posts).toEqual([["/api/view/bulk", { act: "read", group: "results", version: 66, ids: ["t-result"] }]]);
    expect(toasts).toEqual([{ text: "Marked 1 result read." }]);
    expect(views).toEqual([{ name: "agenda" }]);
  });

  it("keys act on the selected row by its states: allowed posts, grey says its reason, a question asks first", async () => {
    const { root, handle, posts, toasts } = setup();
    await flush();
    rowOf(root, "t-a").focus();
    handle.actions.next(); // first row
    for (let i = 0; i < 5; i++) handle.actions.next();
    expect(doc.activeElement!.getAttribute("data-id")).toBe("t-series");
    handle.actions.runNow();
    await flush();
    expect(toasts).toEqual([{ text: "Tasks cannot run now" }]);
    expect(posts).toEqual([]);
    handle.actions.stopSeries();
    await flush();
    const dlg = doc.body.querySelector(".dlg")!;
    expect(texts(dlg)).toEqual(["Stop this series?", "It will not repeat.", "Keep", "Stop series"]);
    buttonNamed(dlg, "Stop series").click();
    await flush();
    expect(posts).toEqual([["/api/tasks/t-series/cancel", { series: true }]]);
    handle.actions.previous();
    handle.actions.runNow();
    await flush();
    expect(posts.at(-1)).toEqual(["/api/tasks/t-a/run-now", undefined]);
  });

  it("Enter opens the selected task in the pane, and the pane follows j and k", async () => {
    const { root, handle } = setup();
    await flush();
    handle.actions.next();
    handle.actions.open();
    expect(win.location.hash).toBe("#/agenda/task/t-failed?group=failed");
    handle.actions.next();
    expect(win.location.hash).toBe("#/agenda/task/t-job-failed?group=failed");
    // A click on the row (not on its buttons) opens it too.
    rowOf(root, "t-result").click();
    expect(win.location.hash).toBe("#/agenda/task/t-result?group=results");
  });

  it("f opens the filter, and typing asks the server once the typing stops", async () => {
    const { header, handle, views } = setup();
    await flush();
    handle.actions.filter();
    const input = header.end.querySelector("input");
    expect(doc.activeElement).toBe(input);
    expect(input.getAttribute("placeholder")).toBe("Filter by title, job or runner");
    views.length = 0;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 5, 12, 0, 0));
    for (const v of ["i", "in", "inb"]) {
      input.value = v;
      input.fire("input");
    }
    vi.advanceTimersByTime(agenda.FILTER_WAIT_MS);
    vi.useRealTimers();
    await flush();
    expect(views).toEqual([{ name: "agenda", q: "inb" }]);
  });

  it("an act while the page is offline sends nothing and says why", async () => {
    const { root, ctx, posts, toasts } = setup();
    await flush();
    ctx.offline = () => true;
    buttonNamed(rowOf(root, "t-failed"), "Retry").click();
    await flush();
    expect(posts).toEqual([]);
    expect(toasts).toEqual([{ text: BOOT_WORDS.offline_reason }]);
  });

  it("never draws a row of a series twice for a refetch that lands after a newer one", async () => {
    const older = dayAnswer({ sub: "older" });
    const newer = dayAnswer({ sub: "newer" });
    const { root, ctx, header, handle } = setup();
    await flush();
    let release: (v: Any) => void = () => {};
    ctx.api.view = () => new Promise((ok) => (release = ok));
    const first = handle.reload();
    const releaseOld = release;
    ctx.api.view = async () => newer;
    await handle.reload();
    releaseOld(older);
    await first;
    await flush();
    expect(header.sub).toBe("newer");
    expect(root.querySelectorAll("[data-id=t-series]")).toHaveLength(1);
    expect(SERIES.task_id).toBe("t-series");
  });
});

describe("held acts, the list's place and the link (review of PR8)", () => {
  /** The day answer with a Cancel the server undoes on t-a. */
  function heldAnswer(): Any {
    const answer = dayAnswer();
    answer.groups[2].sections[0].items[0].action_states.cancel = { allowed: true, undo: { line: "Cancelled “Translate”.", kept: "Kept “Translate”." } };
    return answer;
  }

  it("a held row says Cancelling… and its count where its acts were; a second act on it holds nothing and sends nothing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date(2026, 11, 5, 12, 0, 0));
    const { root, handle, posts, toasts, views } = setup({ answers: [heldAnswer()] });
    await vi.advanceTimersByTimeAsync(0);
    rowOf(root, "t-a").click();
    handle.actions.cancel();
    const row = rowOf(root, "t-a");
    expect(row.classList.contains("held")).toBe(true);
    expect(row.querySelector(".tt .hld")!.textContent).toBe(WORDS.held.cancelling);
    expect(row.querySelector(".hc")!.textContent).toBe("Undo in 5 s");
    await vi.advanceTimersByTimeAsync(1000);
    expect(rowOf(root, "t-a").querySelector(".hc")!.textContent).toBe("Undo in 4 s");
    const shown = toasts.length;
    views.length = 0;
    handle.actions.cancel();
    handle.actions.move();
    handle.actions.runNow();
    handle.actions.menu();
    await vi.advanceTimersByTimeAsync(0);
    expect([toasts.length, posts, views, doc.body.querySelector(".pop")]).toEqual([shown, [], [], null]);
    handle.actions.undo();
    expect(rowOf(root, "t-a").classList.contains("held")).toBe(false);
    expect(rowOf(root, "t-a").querySelector(".hc")).toBeNull();
    handle.leave();
  });

  it("a held act the server refuses: the row is drawn as it was, even when the refetch fails", async () => {
    const { root, handle, toasts, refused } = setup({
      answers: [heldAnswer(), new Error("down")],
      post: async () => {
        throw new Error("It started before the undo time ended, so it was not cancelled.");
      },
    });
    await flush();
    rowOf(root, "t-a").click();
    handle.actions.cancel();
    toasts.at(-1).undo.onExpire();
    await flush();
    expect(refused).toHaveLength(1);
    expect(rowOf(root, "t-a").classList.contains("dim")).toBe(false);
    expect(rowOf(root, "t-a").querySelector(".tt .x")!.classList.contains("del")).toBe(false);
  });

  it("a refetch keeps the rows whose item did not change as the same elements, and makes a changed one again", async () => {
    const changed = dayAnswer();
    changed.groups[2].sections[0].items[0] = { ...changed.groups[2].sections[0].items[0], title: "Renamed" };
    const { root, handle } = setup({ answers: [dayAnswer(), changed] });
    await flush();
    const series = rowOf(root, "t-series");
    const a = rowOf(root, "t-a");
    await handle.reload();
    await flush();
    expect(rowOf(root, "t-series")).toBe(series);
    expect(rowOf(root, "t-a")).not.toBe(a);
    expect(rowOf(root, "t-a").querySelector(".tt .x")!.textContent).toBe("Renamed");
  });

  it("the selected row is gone after a refetch (cancelled meanwhile): the selection goes to its neighbour, not to the top", async () => {
    const without = dayAnswer();
    without.groups[2].sections[0].items = without.groups[2].sections[0].items.filter((x: Any) => x.task_id !== "t-a");
    const { root, handle } = setup({ answers: [dayAnswer(), without] });
    await flush();
    rowOf(root, "t-a").focus();
    rowOf(root, "t-a").fire("focus");
    await handle.reload();
    await flush();
    expect(doc.activeElement!.getAttribute("data-id")).toBe("t-series");
    expect(rowOf(root, "t-series").getAttribute("aria-current")).toBe("true");
  });

  it("Show N more pressed twice while it loads asks once; a refetch reads every page that was open", async () => {
    const page1 = { items: [waiting("t-b", "Second")], more: { cursor: "c2" } };
    const page2 = { items: [waiting("t-c", "Third")], more: null };
    const fromStart = { items: [waiting("t-a", "Translate"), waiting("t-series", "Series")], more: { cursor: "s2" } };
    const fromStart2 = { items: [waiting("t-b", "Second"), waiting("t-c", "Third")], more: null };
    const { root, handle, views } = setup({ pages: { "day:2026-12-05@c-today": page1, "day:2026-12-05@c2": page2, "day:2026-12-05": fromStart, "day:2026-12-05@s2": fromStart2 } });
    await flush();
    views.length = 0;
    const more = buttonNamed(root, "Show 1 more today");
    more.click();
    more.click();
    await flush();
    expect(views).toEqual([{ name: "agenda", group: "day:2026-12-05", cursor: "c-today" }]);
    buttonNamed(root, WORDS.acts.showMore).click();
    await flush();
    const shown = rowIds(root).filter((id) => ["t-a", "t-series", "t-b", "t-c"].includes(id ?? ""));
    expect(shown).toEqual(["t-a", "t-series", "t-b", "t-c"]);
    views.length = 0;
    await handle.reload();
    await flush();
    // Two rows of the answer and two pages: read again from the start until four rows are back.
    expect(views).toEqual([{ name: "agenda" }, { name: "agenda", group: "day:2026-12-05" }, { name: "agenda", group: "day:2026-12-05", cursor: "s2" }]);
    expect(rowIds(root).filter((id) => ["t-a", "t-series", "t-b", "t-c"].includes(id ?? ""))).toEqual(["t-a", "t-series", "t-b", "t-c"]);
  });

  it("while the link is lost the row acts are grey with the frame's reason; back, they are the server's again", async () => {
    const { root, handle, ctx } = setup();
    await flush();
    let off = true;
    ctx.offline = () => off;
    handle.offline();
    const a = rowOf(root, "t-a");
    expect(buttonNamed(a, "Run now").getAttribute("aria-disabled")).toBe("true");
    expect(a.querySelector(".why.off")!.textContent).toBe(BOOT_WORDS.offline_reason);
    off = false;
    handle.offline();
    expect(buttonNamed(rowOf(root, "t-a"), "Run now").hasAttribute("aria-disabled")).toBe(false);
  });

  it("u marks a read task unread and an unread one read", async () => {
    const answer = dayAnswer();
    const results = answer.groups[0].sections[1].items;
    results[0] = { ...results[0], unread: false };
    const { root, handle, posts } = setup({ answers: [answer] });
    await flush();
    rowOf(root, "t-result").focus();
    rowOf(root, "t-result").fire("focus");
    handle.actions.read();
    await flush();
    expect(posts.at(-1)).toEqual(["/api/tasks/t-result/unread", undefined]);
  });

  it("a refetch that lands while a menu is open waits for it to close", async () => {
    const menu = { menu: [{ key: "open", label: "Open", state: { allowed: true }, shortcut: "↵" }] };
    const changed = dayAnswer();
    changed.sub = "24 waiting";
    const { root, handle, header } = setup({ answers: [dayAnswer(), changed], gets: { "/api/view/task/t-a": menu } });
    await flush();
    rowOf(root, "t-a").focus();
    rowOf(root, "t-a").fire("focus");
    handle.actions.menu();
    await flush();
    expect(doc.body.querySelector(".pop [role=menu]")).not.toBeNull();
    const before = rowOf(root, "t-a");
    await handle.reload();
    await flush();
    expect(doc.body.querySelector(".pop [role=menu]")).not.toBeNull();
    doc.body.querySelector(".pop")!.fire("keydown", { key: "Escape" });
    await flush();
    expect(header.sub).toBe("24 waiting");
    expect(rowOf(root, "t-a")).toBe(before);
  });

  it("Copy title: Copied. only when the clipboard took it; a refused write is the app's refusal", async () => {
    const menu = { menu: [{ key: "copyTitle", label: "Copy title", state: { allowed: true }, shortcut: null, copy: "Check the weekly limit list" }] };
    const { root, handle, toasts, refused } = setup({ gets: { "/api/view/task/t-a": menu } });
    await flush();
    const copyTitle = async (writeText: (text: string) => Promise<void>) => {
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      rowOf(root, "t-a").fire("focus");
      handle.actions.menu();
      await flush();
      doc.body.querySelector(".pop .mi")!.click();
      await flush();
    };
    const written: string[] = [];
    await copyTitle(async (text) => void written.push(text));
    expect(written).toEqual(["Check the weekly limit list"]);
    expect(toasts.map((t: Any) => t.text)).toEqual([BOOT_WORDS.copied]);
    await copyTitle(async () => Promise.reject(new Error("Write permission denied.")));
    expect(refused).toEqual([["Copy title", "Write permission denied."]]);
    expect(toasts).toHaveLength(1);
  });

  it("a group act that wrote nothing is no own write: the next event still shows in the pill", async () => {
    const { root, handle } = setup({ post: async () => ({ version: 66, done: 0, already: 1, skipped: [], line: "Already read." }) });
    await flush();
    buttonNamed(root.querySelector(".need .gh")!, "Mark 1 result read").click();
    await flush();
    expect(handle.pill(1)).toEqual({ text: WORDS.events.one, show: WORDS.events.show });
  });
});
