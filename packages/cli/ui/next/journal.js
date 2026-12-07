// The Journal (design.md "Journal"; mockups `journal`, `journal-find`,
// `journal-empty`): every finished task, newest finish first, by day. Drawn
// from `GET /api/view/journal` as it comes: the day heads and counts, the
// rows, their order, the filter labels, the search sentence, the end line,
// the empty and no-match states and Mark all read are the server's
// (docs/spec/ui-client-api.md "Views for the page").
//
// - The search, the filters, the date pickers and a jump live in the route
//   (`#/journal?q=…&status=…`): a reload or Back draws the same list. Typing
//   waits FILTER_WAIT_MS and cancels the older request; an older answer is
//   never drawn over a newer one.
// - Pages: 1,000 rows each, read with the server's keyset cursor ("Load
//   1,000 older"); a page is appended under the rows, scroll and focus stay.
//   The page keeps the server's `bound.rows` drawn at most: past them the
//   newest pages leave the DOM and "Back to newest" reads the top again.
//   Day groups skip their layout while off screen (journal.css).
// - A row opens the task pane; j/k move the selection and the pane follows,
//   in the Journal's order. `.` and right-click open the row menu.
// - The feed: a `tasks` event reads the first page again, once, when the
//   list is at its top; lower down the "N new events" pill shows instead,
//   so no row moves under the reader. A menu or a popover open: the read
//   waits until it closes.
// - Titles, results and errors are untrusted: text nodes only. Search marks
//   are the server's ranges (`marks`), never found in the page.

import { ApiError, SessionExpired } from "./api.js";
import { BOOT_WORDS, fill } from "./boot-words.js";
import { button, confirmDialog, emptyBlock, errorCard, h, icon, loadingBlock, openMenu, openPopover, row, unreadDot } from "./kit.js";
import { ACT_POSTS, DANGER_ACTS, actButtons, actLabel, bandChip, isControl, markSelected, moreButton, named, rowAttrs, tags } from "./row.js";
import { openRowMenu } from "./row-menu.js";
import { routeHash } from "./shell.js";
import { openReplyOn } from "./task-pane.js";

export const FILTER_WAIT_MS = 250;
/** The route's query keys, in the order the address writes them. */
export const QUERY_KEYS = ["q", "status", "job", "date", "from", "to", "runner", "new", "jump"];
/** The list counts as at its top within this many pixels: a feed event reads it again there. */
const TOP_PX = 4;

/** The route's query as the Journal's parameters (unknown keys are dropped). */
export function readQuery(query) {
  const out = {};
  const params = new URLSearchParams(query ?? "");
  for (const k of QUERY_KEYS) {
    const v = params.get(k);
    if (v) out[k] = v;
  }
  return out;
}

/** The parameters as the route's query, keys in a fixed order. */
export function writeQuery(params) {
  const out = new URLSearchParams();
  for (const k of QUERY_KEYS) if (params[k]) out.set(k, params[k]);
  return out.toString();
}

/** `text` with the server's `[start, end)` ranges drawn as marks; text nodes only. */
export function marked(text, ranges) {
  if (!text || !Array.isArray(ranges) || !ranges.length) return text;
  const out = [];
  let at = 0;
  // The server gives the ranges in order and apart.
  for (const [s, e] of ranges) {
    const from = Math.max(at, s);
    const to = Math.min(text.length, e);
    if (to <= from) continue;
    if (from > at) out.push(text.slice(at, from));
    out.push(h("span", { class: "mark" }, text.slice(from, to)));
    at = to;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/** What leads a Journal row: the failure mark, the unread dot, the cancelled mark, else the check. */
function lead(item) {
  if (item.status === "failed") return { icon: "xc", tone: "failed" };
  if (item.unread) return { node: unreadDot() };
  if (item.status === "cancelled") return { icon: "x", tone: "off" };
  return { icon: "check", tone: "off" };
}

/**
 * A Journal row (mockup `journal`): the outcome mark, the finish time, the
 * title with its tags, the first line of the result or the error under it,
 * the band and the grams at the end, and ⋯ (shown on hover and selection).
 * Handlers: onMenu(anchor), onOpen().
 */
export function journalRow(item, { words, selected, onMenu, onOpen }) {
  const more = moreButton(words.shortcuts.menu, onMenu);
  const meta = [bandChip(item.band), item.meta ? h("span", {}, item.meta) : null];
  const el = row({
    lead: lead(item),
    time: item.time,
    title: marked(item.title, item.marks?.title),
    after: tags(item.tags),
    preview: item.line ? marked(item.line, item.marks?.line) : undefined,
    previewTone: item.status === "failed" ? "failed" : undefined,
    end: h("span", { class: ["rm", "jr-rm"] }, meta, more),
    unread: item.unread,
    selected,
    dim: item.status === "cancelled",
    attrs: rowAttrs(item.task_id, "task", selected),
  });
  named(el, item.state);
  el.addEventListener("click", (e) => {
    if (!isControl(e.target, el)) onOpen();
  });
  el.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    onMenu(more);
  });
  return el;
}

export function render(root, words, ctx) {
  const doc = root.ownerDocument ?? globalThis.document;
  let params = readQuery(ctx.route?.query);
  /** The pages read, first to last: the answer of the first, then each "Load older". */
  let pages = [];
  /**
   * The cursor the first page drawn was read from: null at the top. Past the
   * server's `bound.rows` the newest pages leave the page; it then reads from
   * here, and "Back to newest" reads the top again.
   */
  let from = null;
  let failure = null;
  /** The query the drawn pages answer. */
  let drawnQuery = null;
  let seq = 0;
  let reading = null;
  let searchTimer = null;
  /** The page's own writes since the person last pressed Show: their events are not news. */
  let own = 0;
  let selected = null;
  /** The open menu or popover: a refetch is drawn when it closes. */
  let menu = null;
  let drawWaits = false;
  let readWaits = false;
  let left = false;
  const items = new Map();

  const searchInput = h("input", { type: "search", class: "inp", autocomplete: "off", spellcheck: "false" });
  // The × empties the search; its name is the server's.
  const searchClear = h("button", { type: "button", class: "jr-sx", onclick: () => clearSearch() }, icon("x", "s"));
  const searchBox = h("label", { class: "jr-sr" }, icon("search", "s"), searchInput, searchClear);
  const showClear = () => (searchClear.hidden = !searchInput.value);
  searchInput.value = params.q ?? "";
  showClear();
  searchInput.addEventListener("input", () => {
    showClear();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => setParams({ ...params, q: searchInput.value.trim() || undefined, jump: undefined }), FILTER_WAIT_MS);
  });
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      clearTimeout(searchTimer);
      setParams({ ...params, q: searchInput.value.trim() || undefined, jump: undefined });
    }
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    if (searchInput.value) clearSearch();
    else focusRow(selectedRow() ?? rows()[0]);
  });

  function clearSearch() {
    searchInput.value = "";
    showClear();
    clearTimeout(searchTimer);
    setParams({ ...params, q: undefined });
    searchInput.focus();
  }

  /** New parameters: the address follows (`push`: Back returns to the ones before), then the first page is read. */
  function setParams(next, { push = false } = {}) {
    const clean = Object.fromEntries(Object.entries(next).filter(([, v]) => v));
    if (writeQuery(clean) === writeQuery(params)) return;
    params = clean;
    from = null;
    ctx.setQuery?.(writeQuery(params), { push });
    void load();
  }

  // ── loading ────────────────────────────────────────────────────────────
  /**
   * Reads the first page, and as many pages after it as were drawn (a write
   * or a feed event keeps "Load older" pressed three times three pages
   * long); draws them unless a newer read started. The read before is
   * cancelled.
   */
  async function load({ keep = 0 } = {}) {
    const mine = ++seq;
    reading?.abort();
    const ctrl = new AbortController();
    reading = ctrl;
    try {
      const first = await ctx.api.view("journal", pageParams(from), { signal: ctrl.signal });
      const next = [first];
      let count = rowCount(first);
      while (count < keep && next.at(-1).end?.more?.cursor) {
        const page = await ctx.api.view("journal", pageParams(next.at(-1).end.more.cursor), { signal: ctrl.signal });
        next.push(page);
        count += rowCount(page);
      }
      if (mine !== seq || left) return;
      pages = next;
      drawnQuery = writeQuery(params);
      failure = null;
    } catch (err) {
      if (mine !== seq || left || ctrl.signal.aborted) return;
      if (err instanceof SessionExpired) return ctx.refused("", err);
      // A read again of the same query keeps its rows; the rows of another query do not stand for this one.
      if (pages.length && drawnQuery === writeQuery(params)) return ctx.toasts?.show({ text: BOOT_WORDS.refresh_failed, tone: "error" });
      pages = [];
      failure = err instanceof ApiError ? "error" : "unreachable";
    }
    draw();
  }

  /** The read of a page: the top with the route's parameters, or the page after `cursor` (a cursor carries the jump day itself). */
  function pageParams(cursor) {
    if (!cursor) return params;
    const { jump: _jump, ...rest } = params;
    return { ...rest, cursor };
  }

  const rowCount = (page) => (page?.groups ?? []).reduce((n, g) => n + g.items.length, 0);
  const loaded = () => pages.reduce((n, p) => n + rowCount(p), 0);

  // ── drawing ────────────────────────────────────────────────────────────
  // The search and the filters stay in place while the rows below are drawn again: a field being typed in keeps its focus.
  const filterRow = h("div", { class: "jr-fl" });
  const searchLine = h("div", { class: ["hint", "jr-sl"] });
  const controls = h("div", { class: "jr-ct" }, searchBox, filterRow, searchLine);
  const body = h("div", { class: "jr-bd" });
  const list = h("div", { class: "jr-l", role: "list" });
  const endSlot = h("div", { class: "jr-end" });
  /** Above the rows once the newest pages left them: the server's line and "Back to newest". */
  const topSlot = h("div", { class: ["jr-top", "pg"], role: "status" });
  // The day heads stick under the controls: their top is the controls' height.
  let headTop = 0;
  const sizer = globalThis.ResizeObserver
    ? new globalThis.ResizeObserver(() => {
        headTop = controls.offsetHeight;
        for (const head of list.querySelectorAll(".gh")) head.style.top = `${headTop}px`;
      })
    : null;
  sizer?.observe(controls);

  function drawHeader() {
    const first = pages[0];
    const end = first?.acts?.length ? actButtons(first.acts, (a) => markAllRead(a), { quiet: true, off: ctx.offline?.() ? BOOT_WORDS.offline_reason : null }) : null;
    ctx.setHeader({ sub: first?.sub ?? "", end });
  }

  function drawControls(first) {
    searchInput.setAttribute("placeholder", first.search.placeholder);
    searchInput.setAttribute("aria-label", first.search.placeholder);
    if (doc.activeElement !== searchInput) searchInput.value = first.search.query ?? params.q ?? "";
    searchClear.setAttribute("aria-label", first.search.clear);
    searchClear.setAttribute("title", first.search.clear);
    showClear();
    const buttons = first.filters.map(filterButton);
    if (first.clear) buttons.push(button({ label: first.clear.label, kind: "quiet", size: "sm", onClick: clearAll }));
    filterRow.replaceChildren(...buttons);
    searchLine.textContent = first.search.line ?? "";
  }

  function draw() {
    if (left) return;
    if (menu?.open) {
      drawWaits = true;
      return;
    }
    drawWaits = false;
    items.clear();
    const top = root.scrollTop ?? 0;
    const hadFocus = root.contains(doc.activeElement) && doc.activeElement !== root && doc.activeElement !== searchInput;
    const order = rows().map((r) => r.getAttribute("data-id"));
    const at = order.indexOf(selected);
    const near = at < 0 ? [] : order.slice(at + 1).concat(order.slice(0, at).reverse());
    // The task in the pane is the selected row (a reload with the pane open).
    if (selected === null && ctx.route?.pane?.kind === "task") selected = ctx.route.pane.id;
    drawHeader();
    const first = pages[0];
    if (!first) {
      root.replaceChildren(
        failure
          ? errorCard({ title: words.loading.failed.journal, body: failure === "error" ? words.loading.answeredError : words.loading.noAnswer, actions: [button({ label: words.loading.retry, icon: "retry", onClick: () => void load() })] })
          : loadingBlock({ label: words.loading.loading, lines: [70, 45, 60, 52] }),
      );
      return;
    }
    if (first.empty) {
      root.replaceChildren(emptyState(first.empty));
      return;
    }
    drawControls(first);
    list.replaceChildren();
    for (const page of pages) appendPage(page);
    const parts = [first.jump?.line ? h("div", { class: ["hh", "jr-j"], role: "status" }, first.jump.line) : null];
    if (first.no_match) parts.push(emptyState(first.no_match));
    else parts.push(topSlot, list, endSlot);
    body.replaceChildren(...parts.filter(Boolean));
    if (root.firstChild !== controls || root.lastChild !== body) root.replaceChildren(controls, body);
    drawEnd();
    drawTop();
    root.scrollTop = top;
    const all = rows();
    for (const r of all) markSelected(r, false);
    let keep = selectedRow();
    if (!keep && selected !== null) {
      const id = near.find((x) => all.some((r) => r.getAttribute("data-id") === x));
      keep = all.find((r) => r.getAttribute("data-id") === id) ?? null;
      selected = keep ? keep.getAttribute("data-id") : null;
    }
    if (keep) {
      markSelected(keep, true);
      if (hadFocus) keep.focus({ preventScroll: true });
    } else {
      all[0]?.setAttribute("tabindex", "0");
      if (hadFocus) all[0]?.focus({ preventScroll: true });
    }
  }

  /** A page's days under the rows drawn: a day the page before ended in goes on in the same group. Returns the first new row. */
  function appendPage(page) {
    let firstRow = null;
    for (const g of page.groups) {
      let box = list.children[list.children.length - 1] ?? null;
      if (!box || box.getAttribute("data-group") !== g.id) {
        const head = h("div", { class: ["gh", "stk"] }, h("span", { class: "ghh", role: "heading", "aria-level": "2" }, h("span", { class: "gt" }, g.title), " ", h("span", { class: "c" }, g.sub || String(g.count))));
        head.style.top = `${headTop}px`;
        box = h("div", { class: "jr-g", role: "group", "data-group": g.id, "aria-label": g.title }, head, h("div", { class: "rows", role: "none" }));
        list.append(box);
      }
      const body = box.querySelector(".rows");
      for (const item of g.items) {
        const el = rowEl(item);
        body.append(el);
        firstRow ??= el;
      }
    }
    return firstRow;
  }

  function rowEl(item) {
    const el = journalRow(item, {
      words,
      selected: item.task_id === selected,
      onMenu: (anchor) => openMenuFor(item, anchor),
      onOpen: () => openTask(item, el),
    });
    items.set(el, item);
    el.addEventListener("focus", () => {
      if (selected === el.getAttribute("data-id")) return;
      for (const r of rows()) if (r !== el) markSelected(r, false);
      selected = el.getAttribute("data-id");
      markSelected(el, true);
    });
    return el;
  }

  /** The end of the loaded rows: the server's line, "Load 1,000 older" and "Jump to a date…". */
  function drawEnd() {
    const end = pages.at(-1)?.end;
    if (!end) return endSlot.replaceChildren();
    const acts = [];
    if (end.more?.cursor) acts.push(olderButton(end.more));
    if (end.jump) acts.push(button({ label: end.jump.label, kind: "quiet", onClick: (e) => openJump(e.currentTarget, end.jump.label) }));
    endSlot.classList.toggle("pg", acts.length > 0);
    endSlot.replaceChildren(h("div", { class: acts.length ? "hint" : ["hh", "jr-done"] }, end.line));
    if (acts.length) endSlot.append(h("div", { class: "acts" }, acts));
  }

  /** "Load 1,000 older": one page per press, appended under the rows; the focus goes to its first row, the scroll stays. */
  function olderButton(more) {
    let busy = false;
    const go = button({
      label: more.label,
      onClick: async () => {
        if (busy) return;
        busy = true;
        go.setAttribute("aria-disabled", "true");
        // The page belongs to the pages it was asked under: a read that starts or lands meanwhile (a search, a refetch)
        // aborts it or replaces them, and it has no place.
        const mine = seq;
        const base = pages;
        const stale = () => left || mine !== seq || pages !== base;
        const free = () => {
          busy = false;
          go.removeAttribute("aria-disabled");
        };
        const signal = reading?.signal;
        let page;
        try {
          page = await ctx.api.view("journal", pageParams(more.cursor), { signal });
        } catch (err) {
          free();
          return stale() || signal?.aborted ? undefined : ctx.refused(more.label, err);
        }
        if (stale()) return free();
        pages.push(page);
        const first = appendPage(page);
        trim();
        drawEnd();
        if (first) focusRow(first);
      },
    });
    return go;
  }

  /**
   * Keeps the drawn rows within the server's `bound.rows`: the newest pages
   * leave the page, whole, and the next read starts at the first one kept.
   */
  function trim() {
    const cap = pages[0]?.bound?.rows;
    if (!cap) return;
    let gone = false;
    while (pages.length > 1 && loaded() > cap) {
      const page = pages.shift();
      from = page.end.more.cursor;
      const ids = new Set(page.groups.flatMap((g) => g.items.map((i) => i.task_id)));
      for (const el of rows()) {
        if (!ids.has(el.getAttribute("data-id"))) continue;
        items.delete(el);
        el.remove();
      }
      gone = true;
    }
    if (!gone) return;
    for (const box of [...list.children]) if (!box.querySelector(".rows .row")) box.remove();
    drawTop();
  }

  /** The line above the rows while the newest pages are out, with the way back to them. */
  function drawTop() {
    const bound = pages[0]?.bound;
    topSlot.hidden = !from || !bound;
    if (topSlot.hidden) return topSlot.replaceChildren();
    topSlot.replaceChildren(
      h("div", { class: "hint" }, bound.line),
      h("div", { class: "acts" }, button({ label: bound.newest.label, onClick: () => void backToNewest() })),
    );
  }

  /** "Back to newest": the first page read again, the list at its top, the focus on its first row. */
  async function backToNewest() {
    from = null;
    await load();
    root.scrollTop = 0;
    const first = rows()[0];
    if (first) focusRow(first);
  }

  function emptyState(empty) {
    const go = button({ label: empty.action.label, onClick: () => (empty.action.key === "clear" ? clearAll() : ctx.go(`#/${empty.action.key}`)) });
    if (empty.action.key !== "clear") go.append(icon("right", "s"));
    return emptyBlock({ title: empty.title, body: empty.body, actions: [go] });
  }

  // ── filters ────────────────────────────────────────────────────────────
  /** A filter button: its label is the server's; on, it is drawn accent; a press opens its options (New only toggles). */
  function filterButton(f) {
    const clears = f.on && f.key !== "date" && f.options.length > 0;
    const b = button({ label: f.label, size: "sm", attrs: { class: ["btn", "sm", "jr-fb", f.on && "on"], "data-filter": f.key } });
    if (f.key === "new") {
      b.setAttribute("aria-pressed", String(f.on));
      b.addEventListener("click", () => setParams({ ...params, new: f.on ? undefined : "1", jump: undefined }, { push: true }));
      return b;
    }
    b.append(icon(clears ? "x" : "down", "s"));
    b.setAttribute("aria-haspopup", f.key === "date" ? "dialog" : "menu");
    b.setAttribute("aria-expanded", "false");
    b.addEventListener("click", (e) => {
      // The × of an active filter clears it; its options stay one press away.
      if (clears && onCross(e.target, b)) return setParams({ ...params, [f.key]: undefined, jump: undefined }, { push: true });
      if (f.key === "date") openDate(b, f);
      else openOptions(b, f);
    });
    return b;
  }

  function onCross(target, b) {
    for (let n = target; n && n !== b; n = n.parentNode) if (n.classList?.contains("i-x")) return true;
    return false;
  }

  /** The options of a filter as a menu; the chosen one is checked, and choosing it again clears it. */
  function openOptions(anchor, f) {
    menu = openMenu(anchor, {
      label: f.label,
      items: f.options.map((o) => ({ icon: o.selected ? "check" : undefined, label: o.label, onSelect: () => setParams({ ...params, [f.key]: o.selected ? undefined : o.value, jump: undefined }, { push: true }) })),
      onClose: popoverClosed,
    });
    markChosen(menu, f.options);
  }

  function markChosen(handle, options) {
    const entries = handle?.element?.querySelectorAll?.(".mi") ?? [];
    options.forEach((o, i) => {
      if (!o.selected || !entries[i]) return;
      entries[i].classList.add("hl");
      entries[i].setAttribute("aria-checked", "true");
    });
  }

  /** The date filter: the presets, then "Or between" with two day pickers holding the server's days. */
  function openDate(anchor, f) {
    const choose = (value) => {
      menu?.close(true);
      setParams({ ...params, date: value, from: undefined, to: undefined, jump: undefined }, { push: true });
    };
    const presets = h(
      "div",
      { role: "menu", "aria-label": f.label },
      f.options.map((o) => h("button", { type: "button", class: ["mi", o.selected && "hl"], role: "menuitemradio", "aria-checked": String(o.selected), onclick: () => choose(o.selected ? undefined : o.value) }, o.selected ? icon("check", "s") : h("span", {}), h("span", {}, o.label))),
    );
    const between = f.between;
    const content = [...(f.heading ? [h("div", { class: "mh" }, f.heading)] : []), presets];
    if (between) {
      const from = dayInput(between.from, between.from_name, between.from_label);
      const to = dayInput(between.to, between.to_name, between.to_label);
      const pick = () => {
        if (!from.value || !to.value) return;
        menu?.close(true);
        setParams({ ...params, date: undefined, from: from.value, to: to.value, jump: undefined }, { push: true });
      };
      from.addEventListener("change", pick);
      to.addEventListener("change", pick);
      content.push(h("div", { class: "msep", role: "separator" }), h("div", { class: "mh" }, between.label), h("div", { class: ["pair", "jr-dp"] }, from.parentNode, to.parentNode));
    }
    menu = openPopover(anchor, h("div", { class: "jr-dm" }, content), { label: f.label, onClose: popoverClosed });
  }

  /**
   * A day picker: the native date input, drawn over by the server's words for
   * the day (`Sat 28 Nov`) and the calendar icon; a click opens the browser's
   * own picker. Returns the input (its `.jr-day` label holds it).
   */
  function dayInput(value, name, words) {
    const input = h("input", { type: "date", class: "jr-di", value, "aria-label": `${name}: ${words}` });
    input.value = value;
    const shown = h("span", { class: "jr-dv" }, words);
    h("label", { class: ["inp", "jr-day"], title: words }, icon("cal", "s"), shown, input);
    input.addEventListener("click", () => {
      try {
        input.showPicker?.();
      } catch {
        // A browser without showPicker opens its picker on the click itself.
      }
    });
    return input;
  }

  /** "Jump to a date…": one day picker; the list starts at the end of that day. */
  function openJump(anchor, label) {
    const day = h("input", { type: "date", class: "inp", "aria-label": label, value: params.jump ?? "" });
    day.addEventListener("change", () => {
      if (!day.value) return;
      menu?.close(true);
      setParams({ ...params, jump: day.value }, { push: true });
    });
    menu = openPopover(anchor, h("div", { class: "jr-jp" }, h("div", { class: "mh" }, label), day), { label, onClose: popoverClosed });
  }

  function clearAll() {
    clearTimeout(searchTimer);
    searchInput.value = "";
    setParams({}, { push: true });
  }

  /** A menu or popover closed: a draw or a feed read that waited for it runs now. */
  function popoverClosed() {
    menu = null;
    if (readWaits) {
      readWaits = false;
      void load({ keep: loaded() });
    } else if (drawWaits) draw();
  }

  // ── selection and keys ─────────────────────────────────────────────────
  function rows() {
    return [...root.querySelectorAll(".row[tabindex]")];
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
    // The pane follows the selection when it is open: the Journal's order.
    if (ctx.route.pane) openTask(items.get(next), next);
  }

  /** Opens the task in the pane; the route keeps the Journal's query, so the list stays as it is. */
  function openTask(item, el) {
    if (el) focusRow(el);
    if (!item) return;
    ctx.go(routeHash({ view: "journal", query: writeQuery(params), pane: { kind: "task", id: item.task_id, group: "journal" } }));
  }

  async function openMenuFor(item, anchor) {
    const el = anchor.closest?.(".row") ?? selectedRow();
    if (el) focusRow(el);
    if (ctx.offline()) return ctx.toasts?.show({ text: BOOT_WORDS.offline_reason });
    menu = null;
    const handle = await openRowMenu(anchor, item, { api: ctx.api, refused: ctx.refused, words }, {
      run: (entry) => menuAct(item, entry, el),
      onClose: () => {
        if (menu === handle) popoverClosed();
      },
    });
    if (handle?.open) menu = handle;
  }

  /** One item of the row menu: open, copy, the job, or a task act by its server state. Move lives in the pane. */
  async function menuAct(item, entry, el) {
    if (entry.key === "open") return openTask(item, el);
    if (entry.copy !== undefined) {
      try {
        await globalThis.navigator.clipboard.writeText(entry.copy);
      } catch (err) {
        return ctx.refused(entry.label, err);
      }
      return ctx.toasts?.show({ text: BOOT_WORDS.copied });
    }
    if (entry.key === "open_job") return ctx.go(routeHash({ view: "jobs", pane: { kind: "job", id: entry.job_id ?? item.job_id } }));
    const state = entry.state;
    if (!state) return;
    if (!state.allowed) return ctx.toasts?.show({ text: state.reason });
    if (ctx.offline()) return ctx.toasts?.show({ text: BOOT_WORDS.offline_reason });
    if (entry.key === "reply") {
      openReplyOn(item.task_id);
      return openTask(item, el);
    }
    if (entry.key === "later" || entry.key === "reschedule") return openTask(item, el);
    let path;
    let body;
    if (entry.key === "run_job_now") path = `/api/jobs/${encodeURIComponent(entry.job_id)}/run-now`;
    else {
      const req = ACT_POSTS[entry.key];
      if (!req) return;
      path = `/api/tasks/${encodeURIComponent(item.task_id)}/${req.path}`;
      body = req.body;
    }
    if (state.confirm && !(await confirmDialog(state.confirm, { danger: DANGER_ACTS.has(entry.key) })).go) return refocus(item.task_id);
    try {
      await ctx.api.post(path, body);
      own++;
    } catch (err) {
      ctx.refused(entry.key === "run_job_now" ? entry.label : actLabel(words, entry.key) || entry.label, err);
    }
    await load({ keep: loaded() });
    refocus(item.task_id);
  }

  function refocus(id) {
    const el = rows().find((r) => r.getAttribute("data-id") === id);
    if (el) focusRow(el);
  }

  /** Mark all read: the ids as the answer gave them, the server's sentence in a toast; the sidebar's count is read again. */
  async function markAllRead(act) {
    if (!act.state?.allowed) return ctx.toasts?.show({ text: act.state?.reason ?? "" });
    if (ctx.offline()) return ctx.toasts?.show({ text: BOOT_WORDS.offline_reason });
    try {
      const res = await ctx.api.post("/api/view/bulk", { act: act.bulk.act, group: act.bulk.group, version: pages[0].version, ids: act.bulk.ids });
      if (res.done > 0) own++;
      ctx.toasts?.show({ text: res.line });
    } catch (err) {
      ctx.refused(act.label, err);
    }
    void ctx.refetch?.(["needs-you"]);
    await load({ keep: loaded() });
  }

  const atTop = () => (root.scrollTop ?? 0) <= TOP_PX;
  const popoverOpen = () => Boolean(menu?.open);

  void load();

  const view = {
    async reload() {
      own = 0;
      if (from) return backToNewest();
      await load({ keep: loaded() });
      const active = doc.activeElement;
      if (!left && (!active || active === doc.body || !doc.body.contains(active))) focusRow(selectedRow() ?? rows()[0]);
    },
    /**
     * The words of the "N new events" pill, or none. At the top of the list
     * the first page is read again instead (once per change; after a menu
     * closes when one is open), and no pill shows.
     */
    pill(n) {
      const e = words.events;
      const fresh = n - own;
      if (!e || fresh <= 0) return null;
      // Past the bound the top of the list is not the newest: the pill, and Show reads the top.
      if (atTop() && pages.length && !from) {
        own = n;
        if (popoverOpen()) readWaits = true;
        else setTimeout(() => !left && void load({ keep: loaded() }), 0);
        return null;
      }
      const text = fresh === 1 ? e.one : fresh <= e.max ? fill(e.many, { n: fresh }) : e.more;
      return { text, show: e.show };
    },
  };

  return {
    reload: () => view.reload(),
    pill: (n) => view.pill(n),
    offline: () => {
      if (pages.length) drawHeader();
    },
    actions: {
      next: () => step(1),
      previous: () => step(-1),
      open: () => {
        const el = selectedRow();
        if (!el) return step(0);
        openTask(items.get(el), el);
      },
      menu: () => {
        const el = selectedRow();
        if (el) openMenuFor(items.get(el), el.querySelector(".more") ?? el);
      },
      filter: () => {
        if (root.contains(searchInput)) searchInput.focus();
      },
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
      void load({ keep: loaded() });
    },
    opened: () => {
      own++;
    },
    leave() {
      left = true;
      reading?.abort();
      sizer?.disconnect();
      clearTimeout(searchTimer);
      menu?.close(false);
    },
  };
}
