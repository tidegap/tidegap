/**
 * The new page's Timeline (ui/next/timeline.js): it draws the server's
 * answer as it comes (the chart as SVG from the answer's positions, the
 * source or the sample banner, the legend, the list with its reasons and
 * folds), makes the markers controls (one task opens the pane, several
 * light their rows), keeps the Agenda's acts on the rows and reads the
 * view again once per feed event, drawing nothing when nothing changed
 * (docs/spec/ui-client-api.md "Views for the page").
 */

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import { WORDS } from "../src/ui/views/words.js";
import { doc, FakeEl, installNextDom } from "./fixtures/next-dom.js";

installNextDom();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const timeline = (await import("../ui/next/timeline.js")) as Any;

const flush = async (n = 10) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

const VERY_CLEAN = { band: "very_clean", word: "very clean" };

function task(id: string, title: string, extra: Any = {}): Any {
  return {
    kind: "task",
    task_id: id,
    status: "queued",
    state: "Waiting",
    time: "15:00",
    title,
    line: "cleanest hour before today 23:59",
    tags: [],
    band: VERY_CLEAN,
    meta: null,
    unread: false,
    job_id: null,
    acts: [
      { key: "runNow", label: "Run now", state: { allowed: true } },
      { key: "later", label: "Move", state: { allowed: true } },
      { key: "cancel", label: "Cancel", state: { allowed: true, undo: { line: `Cancelled “${title}”.`, kept: `Kept “${title}”.` } } },
    ],
    marker: "hour:2026-12-05T15",
    ...extra,
  };
}

const SOON = task("t-soon", "Re: Release notes draft", { time: "11:42", line: "a reply starts within 5 minutes, not at a clean hour", marker: "hour:2026-12-05Tsoon" });
const ONE = task("t-one", "Translate the onboarding guide");
const SUN_A = task("t-sun-a", "Nightly report", { time: "Sun 03:00", line: "cleanest hour in its window 00:00–08:00", marker: "hour:2026-12-06T03", tags: [{ kind: "job_run", text: "Job run" }] });
const SUN_B = task("t-sun-b", "Summarize the support threads", { time: "Sun 03:00", line: "cleanest hour before Sun 08:00", marker: "hour:2026-12-06T03" });
const SUN_REST = ["c", "d", "e", "f"].map((x) => task(`t-sun-${x}`, `Sunday task ${x}`, { time: "Sun 03:00", marker: "hour:2026-12-06T03" }));
const FOLD = { kind: "more", label: "Show 4 more at Sun 03:00", group: "hour:2026-12-06T03", marker: "hour:2026-12-06T03", count: 4 };
const MON = task("t-mon", "Weekly digest", { time: "Mon 04:00", marker: "hour:2026-12-07T04" });

function chart(extra: Any = {}): Any {
  return {
    aria: "Forecast for the next 72 hours; the list below holds the same tasks",
    scale: [
      { y: 1, label: "0" },
      { y: 0.6667, label: "100" },
      { y: 0.3333, label: "200" },
    ],
    days: [{ x: 0.1641, label: "Sun 6 Dec", cleanest: "cleanest 03:00", band: "very clean" }],
    ticks: [
      { x: 0.0046, label: "12:00" },
      { x: 0.1641, label: "00:00" },
    ],
    bands: [
      { x0: 0, x1: 0.1, band: "very_clean", word: "very clean" },
      { x0: 0.1, x1: 0.5, band: "average", word: "average" },
      { x0: 0.5, x1: 1, band: "very_dirty", word: "very dirty" },
    ],
    curve: [
      { x: 0, y: 0.8 },
      { x: 0.5, y: 0.4 },
      { x: 1, y: 0.2 },
    ],
    now: { x: 0, label: "Now 11:40" },
    deadlines: [{ x: 0.3, count: 2, aria: "2 tasks must finish by Sun 08:00" }],
    markers: [
      { id: "hour:2026-12-05Tsoon", x: 0, y: 0.8, count: 1, label: null, hollow: true, band: "very_clean", aria: "1 task starts within 5 minutes", selected: "selected: within 5 minutes · 1 task" },
      { id: "hour:2026-12-05T15", x: 0.05, y: 0.8, count: 1, label: null, hollow: false, band: "very_clean", aria: "1 task at 15:00, very clean", selected: "selected: 15:00 · 1 task" },
      { id: "hour:2026-12-06T03", x: 0.2, y: 0.7, count: 6, label: "6", hollow: false, band: "very_clean", aria: "6 tasks at Sun 03:00, very clean", selected: "selected: Sun 03:00 · 6 tasks" },
      { id: "hour:2026-12-07T04", x: 0.6, y: 0.7, count: 1, label: null, hollow: false, band: "very_clean", aria: "1 task at Mon 04:00, very clean", selected: "selected: Mon 04:00 · 1 task" },
    ],
    empty_line: null,
    ...extra,
  };
}

function answer(extra: Any = {}, list: Any = {}): Any {
  return {
    version: 4,
    tz: "Europe/Paris",
    generated_at: "2026-12-05T10:40:00Z",
    title: "Timeline",
    sub: "France (FR) · grams of CO₂e per kWh · next 72 hours",
    source: "Source: ENTSO-E, live · updated 11:00",
    sample: null,
    chart: chart(),
    chart_line: null,
    legend: {
      bands: ["very_clean", "clean", "average", "dirty", "very_dirty"].map((band) => ({ band, word: band.replace("_", " ") })),
      note: "● waiting tasks, number = tasks in that hour · ○ starts within 5 min, not at a clean hour · ┃ deadline",
    },
    list: {
      title: "Waiting, by run time",
      count: 9,
      count_text: "9",
      items: [SOON, ONE, SUN_A, SUN_B, FOLD],
      more: { label: "Show 1 more", cursor: "p2", count: 1 },
      batch_line: "2 more are in a provider batch, without a run time.",
      empty: null,
      ...list,
    },
    ...extra,
  };
}

const handles: Any[] = [];
afterEach(() => {
  for (const h of handles.splice(0)) h.leave();
});

function setup({ answers = [answer()], post = async () => ({}), route = { view: "timeline", pane: null, query: "" } }: Any = {}) {
  const root = new FakeEl("div");
  doc.body.append(root);
  const views: Any[] = [];
  const queue = [...answers];
  const header: Any = {};
  const toasts: Any[] = [];
  const refused: Any[] = [];
  const posts: Any[] = [];
  const gone: string[] = [];
  const ctx: Any = {
    words: WORDS,
    route,
    go: (hash: string) => gone.push(hash),
    offline: () => false,
    refused: (label: string, err: Error) => refused.push([label, err.message]),
    toasts: { show: (t: Any) => (toasts.push(t), { dismiss: () => {} }) },
    setHeader: (parts: Any) => Object.assign(header, parts),
    api: {
      view: async (name: string, params: Any = {}) => {
        views.push({ name, ...params });
        if (params.hour) return { version: 4, tz: "Europe/Paris", items: [SUN_A, SUN_B, ...SUN_REST], more: null };
        if (params.cursor === "p2") return { version: 4, tz: "Europe/Paris", items: [MON], more: null };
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
  const handle = timeline.render(root, { ...WORDS }, ctx);
  handles.push(handle);
  return { root, handle, ctx, views, header, toasts, refused, posts, gone };
}

const texts = (els: FakeEl[]) => els.map((e) => e.textContent);
const rowIds = (root: FakeEl) => root.querySelectorAll(".row[tabindex]").map((r) => r.getAttribute("data-id"));
const rowOf = (root: FakeEl, id: string) => root.querySelectorAll(".row[tabindex]").find((r) => r.getAttribute("data-id") === id)!;
const markerEl = (root: FakeEl, id: string) => root.querySelectorAll("[data-marker]").find((m) => m.tagName === "g" && m.getAttribute("data-marker") === id)!;

describe("the Timeline: the server's answer as it comes", () => {
  it("draws the header, the chart from the answer's positions, the legend and the list with its reasons", async () => {
    const { root, header } = setup();
    await flush();
    expect(header.sub).toBe("France (FR) · grams of CO₂e per kWh · next 72 hours");
    expect(header.end.textContent).toBe("Source: ENTSO-E, live · updated 11:00");
    const svg = root.querySelector("svg")!;
    expect(svg.getAttribute("role")).toBe("img");
    expect(svg.getAttribute("aria-label")).toBe("Forecast for the next 72 hours; the list below holds the same tasks");
    // The bands, each with its word; the plot runs from 40 to width − 20 (860 before the column is measured).
    const rects = svg.querySelectorAll("rect");
    expect(rects.map((r) => r.getAttribute("class"))).toEqual(["fb1", "fb3", "fb5"]);
    expect(rects.map((r) => r.textContent)).toEqual(["very clean", "average", "very dirty"]);
    expect(rects.map((r) => [r.getAttribute("x"), r.getAttribute("width")])).toEqual([
      ["40", "80"],
      ["120", "320"],
      ["440", "400"],
    ]);
    expect(svg.querySelector("polyline")!.getAttribute("points")).toBe("40,164 440,92 840,56");
    // A day label carries its cleanest hour as its title.
    const labels = svg.querySelectorAll("text").map((t) => t.textContent);
    for (const l of ["0", "100", "200", "Sun 6 Deccleanest 03:00", "12:00", "00:00", "Now 11:40", "6"]) expect(labels).toContain(l);
    expect(svg.querySelector(".dl")!.textContent).toBe("2 tasks must finish by Sun 08:00");
    // The markers are controls, named by the answer.
    const markers = svg.querySelectorAll("g");
    expect(markers.map((m) => m.getAttribute("aria-label"))).toEqual(["1 task starts within 5 minutes", "1 task at 15:00, very clean", "6 tasks at Sun 03:00, very clean", "1 task at Mon 04:00, very clean"]);
    expect(markers.every((m) => m.getAttribute("tabindex") === "0" && m.getAttribute("role") === "button")).toBe(true);
    expect(markers[0]!.querySelector("circle")!.classList.contains("h")).toBe(true);
    expect(texts(root.querySelectorAll(".tl-lg .chip"))).toEqual(["very clean", "clean", "average", "dirty", "very dirty"]);
    expect(root.querySelector(".tl-lg")!.textContent).toContain("○ starts within 5 min");
    expect(root.querySelector(".tl-l .gh")!.textContent).toBe("Waiting, by run time9");
    expect(rowIds(root)).toEqual(["t-soon", "t-one", "t-sun-a", "t-sun-b"]);
    expect(rowOf(root, "t-sun-a").querySelector(".rm")!.textContent).toContain("cleanest hour in its window 00:00–08:00");
    expect(rowOf(root, "t-sun-a").querySelector(".tm")!.textContent).toBe("Sun 03:00");
    expect(rowOf(root, "t-sun-a").textContent).toContain("very clean");
    expect(texts(root.querySelectorAll(".tl-l .hh.tl-mo button"))).toEqual(["Show 4 more at Sun 03:00", "Show 1 more"]);
    expect(root.querySelector(".tl-bl")!.textContent).toBe("2 more are in a provider batch, without a run time.");
  });

  it("a sample curve says so in the banner, and no source sentence shows", async () => {
    const { root, header } = setup({ answers: [answer({ source: null, sample: { title: "Sample curve: synthetic, not a measurement.", body: "The hours below are not real grid data." } })] });
    await flush();
    expect(header.end).toBeNull();
    expect(root.querySelector(".tl-top .ban")!.textContent).toBe("Sample curve: synthetic, not a measurement.The hours below are not real grid data.");
    expect(root.querySelector("svg")).not.toBeNull();
  });

  it("without a forecast: the server's line, no chart, the list still drawn", async () => {
    const { root } = setup({ answers: [answer({ chart: null, chart_line: "Forecast unavailable. The list below is still current.", source: null })] });
    await flush();
    expect(root.querySelector(".tl-top .ban")!.textContent).toBe("Forecast unavailable. The list below is still current.");
    expect(root.querySelector(".tl-ch")!.hidden).toBe(true);
    expect(root.querySelector(".tl-lg")!.hidden).toBe(true);
    expect(rowIds(root)).toEqual(["t-soon", "t-one", "t-sun-a", "t-sun-b"]);
  });

  it("nothing waiting: the chart's line and the list's empty words", async () => {
    const { root } = setup({ answers: [answer({ chart: chart({ markers: [], deadlines: [], empty_line: "No tasks in the next 72 hours." }) }, { items: [], count: 0, count_text: "0", more: null, batch_line: null, empty: "No waiting tasks." })] });
    await flush();
    expect(root.querySelector(".tl-el")!.textContent).toBe("No tasks in the next 72 hours.");
    expect(root.querySelector(".tl-l .empty h2")!.textContent).toBe("No waiting tasks.");
    expect(root.querySelectorAll("g")).toEqual([]);
  });

  it("a failed first load: the card with Retry, which reads again", async () => {
    const { root, views } = setup({ answers: [new Error("down"), answer()] });
    await flush();
    expect(root.querySelector(".ec b")!.textContent).toBe(WORDS.loading.failed.timeline);
    root.querySelector(".ec button")!.click();
    await flush();
    expect(views.length).toBe(2);
    expect(rowIds(root)).toEqual(["t-soon", "t-one", "t-sun-a", "t-sun-b"]);
  });
});

describe("the chart in a narrow column", () => {
  // 72 hourly labels, a day that is one hour long at Now, and two markers at Now (mockup `timeline`).
  const dense: Any = {
    bands: [],
    scale: [],
    curve: [],
    deadlines: [],
    now: { x: 0, label: "Now 23:59" },
    days: [
      { x: 0, label: "Mon 7 Dec" },
      { x: 1 / 72, label: "Tue 8 Dec" },
      { x: 25 / 72, label: "Wed 9 Dec" },
    ],
    ticks: Array.from({ length: 73 }, (_, i) => ({ x: i / 72, label: `${String(i % 24).padStart(2, "0")}:00` })),
    markers: [
      { id: "hollow", x: 0, y: 1, count: 1, hollow: true, label: null, aria: "one" },
      { id: "two", x: 0.004, y: 1, count: 2, label: "2", aria: "two" },
      { id: "dot", x: 0.01, y: 0.98, count: 1, label: null, aria: "three" },
    ],
  };
  const parts = (width: number): Any[] => timeline.chartParts(dense, width, null);
  const num = (el: Any, k: string) => Number(el.getAttribute(k));

  it("an hour label or a day's name that does not fit is left out; the rest keep apart", () => {
    for (const width of [360, 600, 860]) {
      const ticks = parts(width).filter((el) => el.tagName === "text" && num(el, "y") > 200);
      expect(ticks.length).toBeGreaterThan(1);
      // An "00:00" label at 11 px is at most 35 px wide: two kept ones stand 35 px apart at least.
      for (let i = 1; i < ticks.length; i++) expect(num(ticks[i], "x") - num(ticks[i - 1], "x"), `${width}: ${ticks[i].textContent}`).toBeGreaterThanOrEqual(35);
      const days = parts(width).filter((el) => el.tagName === "text" && num(el, "y") === 12).map((el) => el.textContent);
      expect(days[0], `${width}: the one-hour day's name`).not.toBe("Mon 7 Dec");
    }
  });

  it("markers at one place step aside, never over each other, and stay inside the plot", () => {
    for (const width of [360, 860]) {
      const circles = parts(width).filter((el) => el.tagName === "g").map((g) => g.querySelector("circle"));
      expect(circles).toHaveLength(3);
      for (const c of circles) expect(num(c, "cy") + num(c, "r"), `${width}: off the hour labels`).toBeLessThanOrEqual(200);
      for (let i = 0; i < circles.length; i++) {
        for (let j = i + 1; j < circles.length; j++) {
          const [a, b] = [circles[i], circles[j]];
          expect(Math.hypot(num(a, "cx") - num(b, "cx"), num(a, "cy") - num(b, "cy")), `${width}: markers ${i} and ${j}`).toBeGreaterThanOrEqual(num(a, "r") + num(b, "r"));
        }
      }
    }
  });
});

describe("the markers", () => {
  it("a marker of several selects it: its folded hour is read, the header says which, its rows light up", async () => {
    const { root, views, gone } = setup();
    await flush();
    markerEl(root, "hour:2026-12-06T03").click();
    await flush();
    expect(views.at(-1)).toEqual({ name: "timeline", hour: "hour:2026-12-06T03" });
    expect(gone).toEqual([]);
    expect(root.querySelector(".tl-l .gh .m")!.textContent).toBe("selected: Sun 03:00 · 6 tasks");
    const lit = root.querySelectorAll(".row.lit").map((r) => r.getAttribute("data-id"));
    expect(lit).toEqual(["t-sun-a", "t-sun-b", "t-sun-c", "t-sun-d", "t-sun-e", "t-sun-f"]);
    expect(root.querySelector(".row.sel")!.getAttribute("data-id")).toBe("t-sun-a");
    const m = markerEl(root, "hour:2026-12-06T03");
    expect(m.getAttribute("aria-pressed")).toBe("true");
    expect(m.querySelector("circle")!.classList.contains("s")).toBe(true);
    expect(texts(root.querySelectorAll(".tl-l .hh.tl-mo button"))).toEqual(["Show 1 more"]);
  });

  it("a marker of one task opens the task pane; one beyond the first page reads the pages first", async () => {
    const { root, gone, views } = setup();
    await flush();
    markerEl(root, "hour:2026-12-05T15").click();
    await flush();
    expect(gone).toEqual(["#/timeline/task/t-one"]);
    markerEl(root, "hour:2026-12-07T04").click();
    await flush();
    expect(views.some((v) => v.cursor === "p2")).toBe(true);
    expect(gone.at(-1)).toBe("#/timeline/task/t-mon");
  });

  it("Show more says the last page's words and count: the server's, never the page's own", async () => {
    const { root, ctx, refused } = setup();
    await flush();
    const first = ctx.api.view;
    ctx.api.view = async (name: string, params: Any = {}) =>
      params.cursor === "p2" ? { version: 4, tz: "Europe/Paris", items: [MON], more: { label: "Show 30 more", cursor: "p3", count: 30 } } : params.cursor === "p3" ? Promise.reject(new Error("down")) : first(name, params);
    root.querySelectorAll(".tl-l .hh.tl-mo button").at(-1)!.click();
    await flush();
    expect(texts(root.querySelectorAll(".tl-l .hh.tl-mo button")).at(-1)).toBe("Show 30 more");
    root.querySelectorAll(".tl-l .hh.tl-mo button").at(-1)!.click();
    await flush();
    expect(refused.at(-1)).toEqual(["Show 30 more", "down"]);
  });

  it("Enter on a focused marker is the frame's open: it presses the marker", async () => {
    const { root, handle } = setup();
    await flush();
    markerEl(root, "hour:2026-12-06T03").focus();
    handle.actions.open();
    await flush();
    expect(root.querySelector(".tl-l .gh .m")!.textContent).toBe("selected: Sun 03:00 · 6 tasks");
  });
});

describe("the rows: the Agenda's acts", () => {
  it("Run now posts and reads once; a Cancel the server undoes is held", async () => {
    const { root, handle, posts, toasts, views } = setup();
    await flush();
    rowOf(root, "t-one").click();
    views.length = 0;
    handle.actions.runNow();
    await flush();
    expect(posts).toEqual([["/api/tasks/t-one/run-now", undefined]]);
    expect(views).toEqual([{ name: "timeline" }]);
    rowOf(root, "t-one").click();
    handle.actions.cancel();
    await flush();
    expect(posts.length).toBe(1);
    expect(toasts.at(-1).text).toBe("Cancelled “Translate the onboarding guide”.");
    expect(rowOf(root, "t-one").classList.contains("dim")).toBe(true);
    handle.actions.undo();
    expect(rowOf(root, "t-one").classList.contains("dim")).toBe(false);
  });

  it("an act the server does not allow is grey with its reason", async () => {
    const off = task("t-off", "Backup check", { acts: [{ key: "runNow", label: "Run now", state: { allowed: false, reason: "Tasks do not start: the background service is off." } }] });
    const { root, posts } = setup({ answers: [answer({}, { items: [off] })] });
    await flush();
    const b = rowOf(root, "t-off").querySelector(".ac button")!;
    expect(b.getAttribute("aria-disabled")).toBe("true");
    expect(rowOf(root, "t-off").querySelector(".why")!.textContent).toBe("Tasks do not start: the background service is off.");
    b.click();
    await flush();
    expect(posts).toEqual([]);
  });
});

describe("the feed", () => {
  it("a burst of task events reads the view once; an equal answer draws nothing", async () => {
    const { root, handle, views } = setup();
    await flush();
    const svg = root.querySelector("svg")!;
    const row = rowOf(root, "t-one");
    views.length = 0;
    handle.changed({ ids: ["t-one"] });
    handle.changed({ ids: ["t-one"] });
    handle.changed({ ids: ["t-two"] });
    await flush();
    expect(views).toEqual([{ name: "timeline" }]);
    expect(root.querySelector("svg")).toBe(svg);
    expect(rowOf(root, "t-one")).toBe(row);
  });

  it("a changed answer is drawn in place: the same chart element, the new rows", async () => {
    const next = answer({ generated_at: "2026-12-05T10:41:00Z", chart: chart({ now: { x: 0.01, label: "Now 11:41" } }) }, { items: [ONE] });
    const { root, handle } = setup({ answers: [answer(), next] });
    await flush();
    const svg = root.querySelector("svg")!;
    handle.changed({ ids: ["t-soon"] });
    await flush();
    expect(root.querySelector("svg")).toBe(svg);
    expect(svg.querySelectorAll("text").map((t) => t.textContent)).toContain("Now 11:41");
    expect(rowIds(root)).toEqual(["t-one"]);
  });

  it("the page shown again reads the view once (no event names a new forecast)", async () => {
    const { views } = setup();
    await flush();
    views.length = 0;
    doc.setHidden(true);
    doc.setHidden(false);
    await flush();
    expect(views).toEqual([{ name: "timeline" }]);
    expect(timeline.REFRESH_MS).toBe(60_000);
  });
});

describe("the row acts are one module (ui/next/acts.js)", () => {
  it("the Agenda and the Timeline both build their row acts from it and keep no copy of their own", async () => {
    const acts = (await import("../ui/next/acts.js")) as Any;
    expect(typeof acts.taskActs).toBe("function");
    for (const f of ["agenda.js", "timeline.js"]) {
      const src = readFileSync(new URL(`../ui/next/${f}`, import.meta.url), "utf8");
      expect([f, src.includes('import { taskActs } from "./acts.js";'), /taskActs\(\{/.test(src)]).toEqual([f, true, true]);
      // The act code lives once: no screen holds the store, Move or the hold itself.
      expect([f, /pageUndo|openMove|openRowMenu|function holdAct|function heldLook/.test(src)]).toEqual([f, false]);
    }
  });
});
