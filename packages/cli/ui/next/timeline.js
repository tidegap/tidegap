// The Timeline (design.md "Timeline"; mockup `timeline`): the region's
// forecast with the waiting tasks on it, then the same tasks as a list.
// Drawn from `GET /api/view/timeline` as it comes: the title line, the
// source sentence or the sample banner, the chart's positions and labels,
// the legend, the list's rows, their order and reasons, its folds and its
// end are the server's (docs/spec/ui-client-api.md "Views for the page").
//
// - The chart is inline SVG built with DOM calls. The only arithmetic here
//   is its geometry: a position between 0 and 1 from the answer, put on the
//   chart's pixels. The chart is as wide as its column (it shrinks, it
//   never scrolls sideways); its words stay at their size.
// - Without colour it still reads: the bands carry their words (a title on
//   each, the legend's chips, a chip on each row). The chart's text is the
//   answer's aria sentence; the list is the markers' accessible form.
// - A marker is a control. One task: the task pane. Several: the marker is
//   selected, the list header says which, and its rows light up and come
//   into view (pages and a folded hour are read as far as needed).
// - Rows are row.js task rows with the Agenda's acts: Move, Run now, Cancel
//   held 5 seconds in the page's one held-act store (undo.js).
// - The feed: a `tasks` event reads the view again, once. No event names a
//   new forecast, so the view also reads itself every REFRESH_MS while the
//   page is shown. An answer equal to the one drawn draws nothing; another
//   is drawn in place (same chart element, scroll and focus kept).

import { ApiError, SessionExpired } from "./api.js";
import { BOOT_WORDS, fill } from "./boot-words.js";
import { taskActs } from "./acts.js";
import { banner, button, chip, emptyBlock, errorCard, h, loadingBlock } from "./kit.js";
import { BANDS, markSelected, taskRow } from "./row.js";
import { routeHash } from "./shell.js";

const SVG_NS = "http://www.w3.org/2000/svg";
/** The chart in pixels, as the mockup draws it: plot margins left and right, the plot's top and height, the whole height. */
const PLOT = { left: 40, right: 20, top: 20, height: 180, total: 236 };
/** The width drawn before the column is measured (the mockup's). */
const FIRST_WIDTH = 860;
/** No event names a new forecast: the view reads itself this often while the page is shown. */
export const REFRESH_MS = 60_000;
/** Pages read at most to bring a marker's rows into the list; an hour's pages at most. */
const FIND_PAGES = 20;

/** An SVG element with attributes and children; text is a text node. */
function svg(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null && v !== false) el.setAttribute(k, String(v));
  for (const c of children.flat()) if (c !== null && c !== undefined) el.append(typeof c === "string" ? document.createTextNode(c) : c);
  return el;
}

/** A marker's circle: a dot for one task, larger with its count inside (the mockup's sizes). */
function radius(m) {
  if (m.hollow) return 6;
  if (!m.label) return 5;
  return m.label.length > 2 ? 12 : m.count < 4 ? 9 : 10;
}

/** The chart's labels are 11 px (`--fs-tiny`): a label's width, estimated (a digit or a letter is at most 0.62 em), and the space kept between two. */
const labelWidth = (text) => Math.ceil(text.length * 11 * 0.62);
const LABEL_GAP = 6;

/**
 * The chart's children for a plot `width` pixels wide; `marker` is the
 * selected marker's id. Markers are `<g data-marker>` controls.
 */
export function chartParts(chart, width, marker) {
  const span = width - PLOT.left - PLOT.right;
  const px = (x) => Math.round((PLOT.left + x * span) * 10) / 10;
  const py = (y) => Math.round((PLOT.top + y * PLOT.height) * 10) / 10;
  const bottom = PLOT.top + PLOT.height;
  const parts = [];
  for (const b of chart.bands) {
    parts.push(svg("rect", { class: `fb${BANDS[b.band] ?? 3}`, x: px(b.x0), y: PLOT.top, width: Math.max(0, px(b.x1) - px(b.x0)), height: PLOT.height }, svg("title", {}, b.word)));
  }
  for (const s of chart.scale) {
    parts.push(svg("line", { class: "grd", x1: PLOT.left, y1: py(s.y), x2: width - PLOT.right, y2: py(s.y), "stroke-dasharray": s.y < 1 ? "3 4" : null }));
    parts.push(svg("text", { x: 4, y: py(s.y) + 4 }, s.label));
  }
  chart.days.forEach((d, i) => {
    parts.push(svg("line", { class: "grd", x1: px(d.x), y1: 14, x2: px(d.x), y2: bottom }));
    // A day's name that does not fit before the next day's line is left out.
    const room = (i + 1 < chart.days.length ? px(chart.days[i + 1].x) : width) - px(d.x) - 4;
    if (labelWidth(d.label) <= room) parts.push(svg("text", { x: px(d.x) + 4, y: 12 }, d.label, d.cleanest ? svg("title", {}, d.cleanest) : null));
  });
  parts.push(svg("polyline", { class: "crv", points: chart.curve.map((p) => `${px(p.x)},${py(p.y)}`).join(" ") }));
  if (chart.now) {
    parts.push(svg("line", { class: "now", x1: px(chart.now.x), y1: 14, x2: px(chart.now.x), y2: bottom }));
    parts.push(svg("text", { class: "nwl", x: px(chart.now.x) + 4, y: 30, "text-anchor": chart.now.x > 0.9 ? "end" : null, dx: chart.now.x > 0.9 ? -8 : null }, chart.now.label));
  }
  for (const d of chart.deadlines) parts.push(svg("line", { class: "dl", x1: px(d.x), y1: bottom - 4, x2: px(d.x), y2: bottom + 6 }, svg("title", {}, d.aria)));
  // An hour label that would touch the one before it is left out.
  let lastRight = -Infinity;
  for (const t of chart.ticks) {
    const x = px(t.x);
    const w = labelWidth(t.label);
    const anchor = x < PLOT.left + 16 ? "start" : x > width - PLOT.right - 16 ? "end" : "middle";
    const left = anchor === "start" ? x : anchor === "end" ? x - w : x - w / 2;
    if (left < lastRight + LABEL_GAP) continue;
    lastRight = left + w;
    parts.push(svg("text", { x, y: PLOT.total - 12, "text-anchor": anchor }, t.label));
  }
  // A marker stays inside the plot (off the hour labels); one that would lie over a marker already drawn steps up above
  // it (mockup `timeline`: the hollow marker and the "2" at Now).
  const placed = [];
  for (const m of chart.markers) {
    const r = radius(m);
    const cx = px(m.x);
    let cy = Math.min(py(m.y), bottom - r - 1);
    const over = () => placed.find((o) => Math.hypot(o.cx - cx, o.cy - cy) < o.r + r + 1);
    for (let hit = over(); hit; hit = over()) cy = hit.cy - hit.r - r - 2;
    placed.push({ cx, cy, r });
    const on = m.id === marker;
    parts.push(
      svg(
        "g",
        { class: ["mk", on && "s"].filter(Boolean).join(" "), tabindex: "0", role: "button", "aria-label": m.aria, "aria-pressed": m.count > 1 ? String(on) : null, "data-marker": m.id },
        svg("circle", { class: ["mkr", m.hollow && "h", on && "s"].filter(Boolean).join(" "), cx, cy, r }),
        m.label ? svg("text", { class: "mkn", x: cx, y: cy, "text-anchor": "middle", "dominant-baseline": "central" }, m.label) : null,
      ),
    );
  }
  return parts;
}

export function render(root, words, ctx) {
  const doc = root.ownerDocument ?? globalThis.document;
  let answer = null;
  /** The list as drawn: the first page's items, then each page read after it. */
  let listed = [];
  let nextCursor = null;
  /** The server's words for the next page ("Show 30 more"), from the last page read. */
  let nextLabel = null;
  /** Pages read after the first: a refetch reads as many again. */
  let pagesRead = 0;
  /** Folded hours opened ("Show 4 more at Sun 03:00"), by group: their rows. */
  let hours = new Map();
  let drawnKey = null;
  let failure = null;
  let seq = 0;
  let reading = null;
  let selected = null;
  /** The selected marker's id: its rows are lit. */
  let marker = null;
  let menu = null;
  let drawWaits = false;
  let readWaits = false;
  let readQueued = false;
  let own = 0;
  let left = false;
  let width = FIRST_WIDTH;
  const items = new Map();
  // The row acts (acts.js); its hooks are the functions below, called only once the screen is drawn.
  const acts = taskActs({
    root,
    words,
    ctx,
    left: () => left,
    rows,
    selectedRow,
    focusRow,
    openTask,
    run,
    load,
    wrote: () => {
      own++;
    },
    menu: { get: () => menu, set: (m) => (menu = m) },
    popoverClosed,
    connectClaude: () => doc.querySelector(".sbf .stat[data-tone] .stb")?.click(),
  });
  const { store, refocus, heldLook, tick } = acts;

  // The parts stay in place while their insides are drawn again: the chart does not flash and the scroll stays.
  const topSlot = h("div", { class: "tl-top" });
  const chartSvg = svg("svg", { class: "chart", role: "img", viewBox: `0 0 ${FIRST_WIDTH} ${PLOT.total}` });
  const chartLine = h("div", { class: ["hint", "tl-el"] });
  const chartBox = h("div", { class: "tl-ch" }, chartSvg, chartLine);
  const legend = h("div", { class: "tl-lg" });
  const listHead = h("div", { class: "gh" });
  const listRows = h("div", { class: "rows", role: "list" });
  const listEnd = h("div", { class: "tl-end" });
  const list = h("div", { class: "tl-l" }, listHead, listRows, listEnd);

  const sizer = globalThis.ResizeObserver
    ? new globalThis.ResizeObserver(() => {
        const w = Math.round(chartBox.clientWidth);
        if (!w || w === width) return;
        width = w;
        if (answer?.chart) drawChart();
      })
    : null;
  sizer?.observe(chartBox);

  chartSvg.addEventListener("click", (e) => {
    const g = markerOf(e.target);
    if (g) void pressMarker(g.getAttribute("data-marker"));
  });
  chartSvg.addEventListener("keydown", (e) => {
    // Space presses a marker as it presses a button; Enter is the frame's `open` (keys.js).
    if (e.key !== " ") return;
    const g = markerOf(e.target);
    if (!g) return;
    e.preventDefault();
    void pressMarker(g.getAttribute("data-marker"));
  });
  chartSvg.addEventListener("mouseover", (e) => hoverRows(markerOf(e.target)?.getAttribute("data-marker") ?? null));
  chartSvg.addEventListener("mouseout", () => hoverRows(null));
  chartSvg.addEventListener("focusin", (e) => hoverRows(markerOf(e.target)?.getAttribute("data-marker") ?? null));
  chartSvg.addEventListener("focusout", () => hoverRows(null));

  function markerOf(target) {
    for (let n = target; n && n !== chartSvg; n = n.parentNode) if (n.getAttribute?.("data-marker")) return n;
    return null;
  }

  // ── loading ────────────────────────────────────────────────────────────
  /** Reads the view, the pages read after it and the opened hours again; draws only when the answer changed. */
  async function load() {
    const mine = ++seq;
    reading?.abort();
    const ctrl = new AbortController();
    reading = ctrl;
    try {
      const first = await ctx.api.view("timeline", {}, { signal: ctrl.signal });
      const all = [...first.list.items];
      let more = first.list.more ?? null;
      for (let i = 0; i < pagesRead && more?.cursor; i++) {
        const page = await ctx.api.view("timeline", { cursor: more.cursor }, { signal: ctrl.signal });
        all.push(...page.items);
        more = page.more ?? null;
      }
      const cursor = more?.cursor ?? null;
      const opened = new Map();
      for (const group of hours.keys()) if (all.some((i) => i.kind === "more" && i.group === group)) opened.set(group, await hourRows(group, ctrl.signal));
      if (mine !== seq || left) return;
      failure = null;
      // The answer's own clock is no change: an equal answer draws nothing.
      const key = JSON.stringify([{ ...first, generated_at: null }, all, more, [...opened]]);
      if (key === drawnKey) return;
      answer = first;
      listed = all;
      nextCursor = cursor;
      nextLabel = more?.label ?? null;
      hours = opened;
      drawnKey = key;
    } catch (err) {
      if (mine !== seq || left || ctrl.signal.aborted) return;
      if (err instanceof SessionExpired) return ctx.refused("", err);
      if (answer) return ctx.toasts?.show({ text: BOOT_WORDS.refresh_failed, tone: "error" });
      failure = err instanceof ApiError ? "error" : "unreachable";
    }
    draw();
  }

  /** Every row of one hour (`?hour=`), its pages followed. */
  async function hourRows(group, signal) {
    const out = [];
    let cursor = null;
    for (let i = 0; i < FIND_PAGES; i++) {
      const page = await ctx.api.view("timeline", cursor ? { hour: group, cursor } : { hour: group }, { signal });
      out.push(...page.items);
      cursor = page.more?.cursor ?? null;
      if (!cursor) break;
    }
    return out;
  }

  /** One read for a burst of events; while a menu is open, after it closes. */
  function readSoon() {
    if (menu?.open) {
      readWaits = true;
      return;
    }
    if (readQueued) return;
    readQueued = true;
    setTimeout(() => {
      readQueued = false;
      if (!left) void load();
    }, 0);
  }

  // ── drawing ────────────────────────────────────────────────────────────
  function drawHeader() {
    ctx.setHeader({ sub: answer?.sub ?? "", end: answer?.source ? h("span", { class: "hint" }, answer.source) : null });
  }

  function draw() {
    if (left) return;
    if (menu?.open) {
      drawWaits = true;
      return;
    }
    drawWaits = false;
    drawHeader();
    if (!answer) {
      root.replaceChildren(
        failure
          ? errorCard({ title: words.loading.failed.timeline, body: failure === "error" ? words.loading.answeredError : words.loading.noAnswer, actions: [button({ label: words.loading.retry, icon: "retry", onClick: () => void load() })] })
          : loadingBlock({ label: words.loading.loading, lines: [100, 70, 45, 60] }),
      );
      return;
    }
    const top = root.scrollTop ?? 0;
    const active = doc.activeElement;
    const focusMarker = chartSvg.contains?.(active) ? active.getAttribute?.("data-marker") : null;
    const hadFocus = !focusMarker && root.contains(active) && active !== root;
    if (selected === null && ctx.route?.pane?.kind === "task") selected = ctx.route.pane.id;

    const a = answer;
    if (marker && !a.chart?.markers.some((m) => m.id === marker)) marker = null;
    const sample = a.sample ? banner({ title: a.sample.title, detail: a.sample.body }) : null;
    const noChart = !a.chart && a.chart_line ? banner({ tone: "plain", icon: "info", title: a.chart_line }) : null;
    topSlot.replaceChildren(...[sample, noChart].filter(Boolean));
    chartBox.hidden = !a.chart;
    legend.hidden = !a.chart;
    if (a.chart) {
      drawChart();
      legend.replaceChildren(...a.legend.bands.map((b) => chip(BANDS[b.band] ?? 3, b.word)), h("span", { class: "nt" }, a.legend.note));
    }
    drawList();
    if (root.firstChild !== topSlot || root.lastChild !== list) root.replaceChildren(topSlot, chartBox, legend, list);
    root.scrollTop = top;

    const all = rows();
    for (const r of all) markSelected(r, false);
    let keep = selectedRow();
    if (!keep && selected !== null) selected = null;
    if (keep) markSelected(keep, true);
    else all[0]?.setAttribute("tabindex", "0");
    keep ??= all[0];
    lightRows();
    if (focusMarker) chartSvg.querySelector(`[data-marker="${focusMarker}"]`)?.focus({ preventScroll: true });
    else if (hadFocus) keep?.focus({ preventScroll: true });
  }

  /** The chart's insides at the column's width: the same element, drawn again. */
  function drawChart() {
    const chart = answer.chart;
    chartSvg.setAttribute("viewBox", `0 0 ${width} ${PLOT.total}`);
    chartSvg.setAttribute("aria-label", chart.aria);
    chartSvg.replaceChildren(...chartParts(chart, width, marker));
    chartLine.textContent = chart.empty_line ?? "";
    chartLine.hidden = !chart.empty_line;
  }

  function drawList() {
    const l = answer.list;
    const picked = marker ? answer.chart?.markers.find((m) => m.id === marker)?.selected : null;
    listHead.replaceChildren(...[l.title, h("span", { class: "c" }, l.count_text), picked ? h("span", { class: "m" }, picked) : null].filter(Boolean));
    items.clear();
    const els = [];
    // An opened hour answers all its tasks, the ones shown before its fold too.
    const shown = new Set(listed.map((i) => i.task_id).filter(Boolean));
    for (const item of listed) {
      if (item.kind === "more" && hours.has(item.group)) for (const one of hours.get(item.group)) shown.has(one.task_id) || els.push(rowEl(one));
      else els.push(item.kind === "more" ? foldRow(item) : rowEl(item));
    }
    listRows.replaceChildren(...els);
    if (l.empty && !listed.length) listRows.replaceChildren(emptyBlock({ title: l.empty }));
    const end = [];
    if (nextCursor) end.push(h("div", { class: ["hh", "tl-mo"] }, button({ label: nextLabel ?? words.acts.showMore, kind: "quiet", size: "sm", onClick: () => void nextPage() })));
    if (l.batch_line) end.push(h("div", { class: ["hint", "tl-bl"] }, l.batch_line));
    listEnd.replaceChildren(...end);
  }

  function rowEl(item) {
    const late = (item.tags ?? []).some((t) => t.kind === "late");
    const el = taskRow(item, {
      where: late ? "late" : "waiting",
      layout: "list",
      words,
      off: ctx.offline?.() ? BOOT_WORDS.offline_reason : null,
      selected: item.task_id === selected,
      onAct: (act) => run(item, act.key, act.state),
      onMenu: (anchor) => openMenuFor(item, anchor),
      onOpen: () => openTask(item, el),
    });
    if (item.marker) el.setAttribute("data-marker", item.marker);
    items.set(el, item);
    el.addEventListener("focus", () => {
      if (selected === el.getAttribute("data-id")) return;
      for (const r of rows()) if (r !== el) markSelected(r, false);
      selected = el.getAttribute("data-id");
      markSelected(el, true);
    });
    heldLook(el, store()?.holds(item.task_id) ?? null);
    return el;
  }

  /** "Show 4 more at Sun 03:00": the hour's rows in its place. */
  function foldRow(item) {
    return h("div", { class: ["hh", "tl-mo"], "data-marker": item.marker, role: "listitem" }, button({ label: item.label, kind: "quiet", size: "sm", onClick: () => void openHour(item.group) }));
  }

  async function openHour(group) {
    const mine = seq;
    let got;
    try {
      got = await hourRows(group);
    } catch (err) {
      return ctx.refused(listed.find((i) => i.group === group)?.label ?? "", err);
    }
    if (left || mine !== seq) return;
    hours.set(group, got);
    drawnKey = null;
    draw();
    const first = rows().find((r) => r.getAttribute("data-marker") === group && got.some((g) => g.task_id === r.getAttribute("data-id")));
    if (first && !marker) focusRow(first);
  }

  /** The next page of the list, under the rows. */
  async function nextPage() {
    if (!nextCursor) return;
    const mine = seq;
    let page;
    try {
      page = await ctx.api.view("timeline", { cursor: nextCursor });
    } catch (err) {
      ctx.refused(nextLabel ?? words.acts.showMore, err);
      return false;
    }
    if (left || mine !== seq) return false;
    const before = rows().length;
    listed = [...listed, ...page.items];
    nextCursor = page.more?.cursor ?? null;
    nextLabel = page.more?.label ?? null;
    pagesRead++;
    drawnKey = null;
    draw();
    if (!marker) focusRow(rows()[before]);
    return true;
  }

  // ── markers ────────────────────────────────────────────────────────────
  /** A marker pressed: one task opens in the pane; several are selected and their rows come into view. */
  async function pressMarker(id) {
    const m = answer?.chart?.markers.find((x) => x.id === id);
    if (!m) return;
    await reveal(id);
    if (left) return;
    if (m.count === 1) {
      const el = rows().find((r) => r.getAttribute("data-marker") === id);
      if (el) return openTask(items.get(el), el);
    }
    marker = marker === id && m.count > 1 ? null : id;
    drawChart();
    drawList();
    rebind();
    chartSvg.querySelector(`[data-marker="${id}"]`)?.focus({ preventScroll: true });
    const lit = rows().filter((r) => r.getAttribute("data-marker") === marker);
    if (!lit.length) return;
    for (const r of rows()) markSelected(r, false);
    selected = lit[0].getAttribute("data-id");
    markSelected(lit[0], true);
    lit.at(-1).scrollIntoView?.({ block: "nearest" });
    lit[0].scrollIntoView?.({ block: "nearest" });
  }

  /** Reads pages until the marker's rows are in the list, and opens its folded hour. */
  async function reveal(id) {
    const has = () => listed.some((i) => i.marker === id);
    for (let i = 0; i < FIND_PAGES && !has() && nextCursor; i++) if ((await nextPage()) === false) return;
    const fold = listed.find((i) => i.kind === "more" && i.marker === id);
    if (fold && !hours.has(fold.group)) await openHour(fold.group);
  }

  /** After a list redraw outside draw(): the selected row keeps its place in the tab order. */
  function rebind() {
    const all = rows();
    for (const r of all) markSelected(r, false);
    const keep = selectedRow();
    if (keep) markSelected(keep, true);
    else all[0]?.setAttribute("tabindex", "0");
    lightRows();
  }

  function lightRows() {
    for (const r of listRows.querySelectorAll("[data-marker]")) r.classList[marker && r.getAttribute("data-marker") === marker ? "add" : "remove"]("lit");
  }

  /** A marker under the pointer or the focus: its rows show as hovered. */
  function hoverRows(id) {
    for (const r of listRows.querySelectorAll("[data-marker]")) r.classList[id && r.getAttribute("data-marker") === id ? "add" : "remove"]("hov");
  }

  // ── selection ──────────────────────────────────────────────────────────
  function rows() {
    return [...listRows.querySelectorAll(".row[tabindex]")];
  }

  function selectedRow() {
    if (selected === null) return null;
    return rows().find((el) => el.getAttribute("data-id") === selected) ?? null;
  }

  function focusRow(el) {
    if (!el) return;
    for (const r of rows()) if (r !== el) markSelected(r, false);
    selected = el.getAttribute("data-id");
    markSelected(el, true);
    el.focus({ preventScroll: true });
    el.scrollIntoView?.({ block: "nearest" });
  }

  function step(by) {
    const all = rows();
    if (!all.length) return;
    const at = all.indexOf(selectedRow());
    const next = all[Math.max(0, Math.min(all.length - 1, at < 0 ? 0 : at + by))];
    focusRow(next);
    if (ctx.route.pane) openTask(items.get(next), next);
  }

  function openTask(item, el) {
    if (el) focusRow(el);
    if (!item?.task_id) return;
    ctx.go(routeHash({ view: "timeline", pane: { kind: "task", id: item.task_id } }));
  }

  async function openMenuFor(item, anchor) {
    return acts.openMenuFor(item, anchor);
  }

  /** A menu or Move closed: a draw or a read that waited for it runs now. */
  function popoverClosed(handle) {
    if (handle && menu !== handle) return;
    menu = null;
    if (readWaits) {
      readWaits = false;
      void load();
    } else if (drawWaits) draw();
  }

  // ── acts (the Agenda's, acts.js) ───────────────────────────────────────
  /** One act of `item`: the open act opens its pane here; the rest as the server's state says (acts.js). */
  async function run(item, key, state, opts) {
    if (key === "open_task") return openTask(item, rows().find((r) => r.getAttribute("data-id") === item.task_id));
    return acts.run(item, key, state, opts);
  }


  const watching = store().watch((e) => {
    if (left) return;
    if (e.kind === "restore" || e.kind === "refused") return void load();
    const el = rows().find((r) => r.getAttribute("data-id") === e.id);
    if (el) heldLook(el, store()?.holds(e.id) ?? null);
    if (e.kind === "hold") tick();
    else if (e.kind === "undo" && !doc.getElementById?.("pane")?.contains(doc.activeElement)) refocus(e.id);
    else if (e.kind === "sent") {
      own++;
      void load();
    }
  });

  /** A key on the selected row: the first of its action keys the row has a state for. */
  function keyAct(action) {
    const el = selectedRow();
    const item = el ? items.get(el) : null;
    if (item) acts.keyAct(item, action);
  }

  // The forecast changes with no event: the view reads itself while the page is shown, and once when it is shown again.
  const refresher = setInterval(() => {
    if (!doc.hidden) readSoon();
  }, REFRESH_MS);
  const onVisible = () => {
    if (!doc.hidden) readSoon();
  };
  doc.addEventListener?.("visibilitychange", onVisible);

  void load();

  return {
    async reload() {
      own = 0;
      await load();
      const active = doc.activeElement;
      if (!left && (!active || active === doc.body || !doc.body.contains(active))) focusRow(selectedRow() ?? rows()[0]);
    },
    pill(n) {
      const e = words.events;
      const fresh = n - own;
      if (!e || fresh <= 0) return null;
      const text = fresh === 1 ? e.one : fresh <= e.max ? fill(e.many, { n: fresh }) : e.more;
      return { text, show: e.show };
    },
    /** A `tasks` event: the view is read again, once; no pill. */
    changed: () => readSoon(),
    offline: () => {
      if (answer) {
        drawnKey = null;
        draw();
      }
    },
    actions: {
      next: () => step(1),
      previous: () => step(-1),
      open: () => {
        const g = markerOf(doc.activeElement);
        if (g) return void pressMarker(g.getAttribute("data-marker"));
        const el = selectedRow();
        if (!el) return step(0);
        openTask(items.get(el), el);
      },
      menu: () => {
        const el = selectedRow();
        if (el) openMenuFor(items.get(el), el.querySelector(".more") ?? el);
      },
      runNow: () => keyAct("runNow"),
      move: () => keyAct("move"),
      cancel: () => keyAct("cancel"),
      stopSeries: () => keyAct("stopSeries"),
      read: () => keyAct("read"),
      reply: () => keyAct("reply"),
      dismiss: () => keyAct("dismiss"),
      undo: () => store().undoLast(),
    },
    paneShown(pane) {
      if (pane?.kind !== "task" || pane.id === selected) return;
      const el = rows().find((r) => r.getAttribute("data-id") === pane.id);
      if (!el) return;
      for (const r of rows()) if (r !== el) markSelected(r, false);
      selected = pane.id;
      markSelected(el, true);
      el.scrollIntoView?.({ block: "nearest" });
    },
    focusSelected() {
      const el = selectedRow();
      if (!el) return false;
      focusRow(el);
      return true;
    },
    wrote: () => {
      own++;
      void load();
    },
    opened: () => {
      own++;
    },
    leave() {
      left = true;
      reading?.abort();
      watching();
      sizer?.disconnect();
      clearInterval(refresher);
      doc.removeEventListener?.("visibilitychange", onVisible);
      acts.stop();
      menu?.close(false);
    },
  };
}
