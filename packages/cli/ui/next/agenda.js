// The Agenda (design.md "Agenda"; mockups `agenda`, `agenda-many`,
// `agenda-empty`): what needs the person first, then running work, then the
// days with their cleanest hour. Drawn from `GET /api/view/agenda` as it
// comes: the groups, their order, counts, folds, words, acts and action
// states are the server's (docs/spec/ui-client-api.md "Views for the page").
//
// - Live changes never move a row under the reader (R9): the app counts the
//   change feed's events and asks `pill(n)` for the pill's words; Show
//   refetches once. The page's own acts refetch at once and do not count.
// - A refetch keeps the scroll position, the selected row and the folds the
//   person opened; a page opened with "Show N more" is fetched again from its
//   group's start, as the spec says.
// - "Show N more" appends the next page under what is drawn, without
//   redrawing it. Folded days open on click and stay open for the session.
// - Keys (keys.js): j/k move the selection, Enter opens, `.` the row's menu,
//   `f` the filter, and n, m, c, ⇧C, u, R the selected row's acts, each by
//   its server action state: a grey act says its reason, an act that asks
//   asks in the server's words, and focus comes back to the row.

import { ApiError, SessionExpired } from "./api.js";
import { BOOT_WORDS, fill } from "./boot-words.js";
import { announce, button, confirmDialog, copyChip, emptyBlock, errorCard, h, icon, loadingBlock, ribbon, tag } from "./kit.js";
import { BANDS, actButtons, bandChip, itemRow, markSelected } from "./row.js";
import { openMove } from "./move.js";
import { openRowMenu } from "./row-menu.js";
import { routeHash } from "./shell.js";
import { createUndo } from "./undo.js";

/** Waiting this long after the last key before the filter asks the server. */
export const FILTER_WAIT_MS = 250;
/** Folds the person changed, by group id: kept while the page is open (the session). */
const FOLDS = new Map();
/** The posts of the row's acts, by action key. */
const POSTS = {
  runNow: { path: "run-now" },
  retry: { path: "retry" },
  dismiss: { path: "read" },
  markRead: { path: "read" },
  markUnread: { path: "unread" },
  cancel: { path: "cancel", body: {} },
  stopSeries: { path: "cancel", body: { series: true } },
};
/** Acts that ask with the danger button (the others ask with the primary one: Run again). */
const DANGER = new Set(["cancel", "stopSeries"]);
/** The key actions of keys.js and the action keys they run on the selected row. */
const KEY_ACTS = { runNow: ["runNow"], move: ["later", "reschedule"], cancel: ["cancel"], stopSeries: ["stopSeries"], read: ["markRead", "markUnread"], reply: ["reply"], dismiss: ["dismiss"] };
/**
 * The acts held for their 5 seconds (Cancel and Move), one store for the
 * page: made at the first one, they outlive the Agenda that held them (a
 * held act is sent even after the view left), and the Agenda shown now
 * draws them, undoes them with ⌘Z and reads the list again after each send.
 */
let undo = null;
/** The Agenda shown now, as the held acts reach it; null while another view shows. */
let shown = null;
/**
 * The page's second clock (after "Retrying in {n} s"): the whole seconds a
 * held row has left, "Undo in 4 s", redrawn once a second while an act is held.
 */
let heldTicker = null;

/** Where the empty Agenda's buttons and links go. */
const EMPTY_ROUTES = { new_job: "#/jobs/new", change_region: "#/settings/region", notifications: "#/settings/notifications", extension: "#/settings/extension" };

/** The label of an act's action key in the word list (for a refusal's toast). */
function actLabel(words, key) {
  return { later: words.acts.move, reschedule: words.acts.move, stopSeries: words.acts.stopSeries, markRead: words.acts.markRead, markUnread: words.acts.markUnread }[key] ?? words.acts[key] ?? "";
}

/** Draws the Agenda in `root`; returns the handle the app drives (reload, pill, actions, leave). */
export function render(root, words, ctx) {
  const doc = root.ownerDocument ?? globalThis.document;
  let answer = null;
  let failure = null;
  let q = "";
  let filterOpen = false;
  let filterTimer = null;
  let seq = 0;
  /** The page's own writes since the person last pressed Show: their events are not news (each write the server takes sends one event). */
  let own = 0;
  let selected = null;
  let menu = null;
  let left = false;
  /** A refetch arrived while a menu or Move was open: drawn when it closes, so a popover is never pulled from under the person. */
  let drawWaits = false;
  /** Pages opened with Show more or a fold, by group id: { items, more } as drawn now. */
  const pages = new Map();
  /** Each drawn row's item, by row element. */
  const items = new Map();
  /** The rows drawn last, by what they were drawn from: a refetch keeps a row whose item did not change. */
  let drawnRows = new Map();

  const list = h("div", { class: "ag-l" });
  const filterInput = h("input", { type: "search", class: "inp" });
  const filterBox = h("label", { class: "agf" }, icon("filter", "s"), filterInput);
  filterInput.addEventListener("input", () => {
    q = filterInput.value;
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => void load(), FILTER_WAIT_MS);
  });
  filterInput.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    if (filterInput.value) {
      filterInput.value = "";
      q = "";
      void load();
    } else if (!answer?.filter?.open) {
      filterOpen = false;
      drawHeader();
      focusRow(selectedRow() ?? rows()[0]);
    }
  });

  const params = (extra = {}) => (q ? { q, ...extra } : extra);

  // ── loading ────────────────────────────────────────────────────────────
  /** Fetches the Agenda (and, from their start, the pages the person opened); draws it unless a newer fetch started. */
  async function load() {
    const mine = ++seq;
    try {
      const next = await ctx.api.view("agenda", params());
      const opened = [...pages.keys()].filter((id) => isOpenedPage(next, id));
      const reread = await Promise.all(opened.map((id) => rereadPage(id, pages.get(id))));
      if (mine !== seq || left) return;
      pages.clear();
      opened.forEach((id, i) => pages.set(id, reread[i]));
      for (const g of next.groups) if (isOpen(g) && g.folded && !pages.has(g.id)) void openGroup(g, next);
      answer = next;
      failure = null;
    } catch (err) {
      if (mine !== seq || left) return;
      if (err instanceof SessionExpired) return ctx.refused("", err);
      // A refetch that failed keeps what is drawn and says so.
      if (answer) return ctx.toasts?.show({ text: BOOT_WORDS.refresh_failed, tone: "error" });
      failure = err instanceof ApiError ? "error" : "unreachable";
    }
    draw();
  }

  /**
   * A page the person opened, read again from its group's start, page by
   * page, until it holds as many rows as were drawn: "Show N more" pressed
   * three times stays three pages long after a refetch.
   */
  async function rereadPage(id, was) {
    const want = (was?.fromStart ? 0 : sectionCount(id)) + (was?.items.length ?? 0);
    const page = await ctx.api.view("agenda", params({ group: id }));
    const out = { items: [...page.items], more: page.more, fromStart: true };
    while (out.items.length < want && out.more?.cursor) {
      const next = await ctx.api.view("agenda", params({ group: id, cursor: out.more.cursor }));
      out.items.push(...next.items);
      out.more = next.more;
    }
    return out;
  }

  /** The rows the last answer drew itself under the more line of `id` (a page then adds to them). */
  function sectionCount(id) {
    for (const g of answer?.groups ?? []) for (const s of g.sections) if (s.more?.group === id) return s.items.length;
    return 0;
  }

  /** True when `id` still names something of `next` that a page can open: a group, a section's more, or a bucket. */
  function isOpenedPage(next, id) {
    for (const g of next.groups) {
      if (g.id === id) return isOpen(g);
      for (const s of g.sections) if (s.more?.group === id || s.items.some((it) => it.kind === "bucket" && it.group === id)) return true;
    }
    return false;
  }

  // ── drawing ────────────────────────────────────────────────────────────
  function drawHeader() {
    const f = answer?.filter;
    let end = null;
    if (f) {
      filterInput.setAttribute("placeholder", f.placeholder);
      filterInput.setAttribute("aria-label", f.placeholder);
      if (doc.activeElement !== filterInput) filterInput.value = q;
      end = f.open || filterOpen || q ? filterBox : button({ label: words.agenda.filter, kind: "quiet", icon: "filter", attrs: { "aria-keyshortcuts": "f" }, onClick: openFilter });
    }
    ctx.setHeader({ sub: answer?.sub ?? "", end });
  }

  function draw() {
    if (left) return;
    // A menu or Move is open: the list is drawn when it closes.
    if (menu?.open) {
      drawWaits = true;
      return;
    }
    drawWaits = false;
    items.clear();
    const scroller = root;
    const top = scroller.scrollTop ?? 0;
    const hadFocus = root.contains(doc.activeElement) && doc.activeElement !== root;
    // The rows around the selected one, nearest first: when it is gone (cancelled, dismissed), the selection goes to a neighbour, not to the top.
    const order = rows().map((r) => r.getAttribute("data-id"));
    const at = order.indexOf(selected);
    const near = at < 0 ? [] : order.slice(at + 1).concat(order.slice(0, at).reverse());
    const before = drawnRows;
    drawnRows = new Map();
    reuse = before;
    drawHeader();
    if (!answer) {
      root.replaceChildren(
        failure
          ? errorCard({ title: words.loading.failed.agenda, body: failure === "error" ? words.loading.answeredError : words.loading.noAnswer, actions: [button({ label: words.loading.retry, icon: "retry", onClick: () => void load() })] })
          : loadingBlock({ label: words.loading.loading, lines: [70, 45, 60, 52] }),
      );
      return;
    }
    if (answer.empty) {
      root.replaceChildren(emptyState(answer.empty));
      return;
    }
    // A block with nothing in it is not drawn (Needs you when nothing needs the person).
    list.replaceChildren(...answer.groups.filter((g) => g.folded || g.sections.some((x) => x.items.length)).map(groupEl));
    const parts = [
      answer.strip ? stripEl(answer.strip) : null,
      answer.jumps.length ? jumpsEl(answer.jumps) : null,
      answer.filter?.line ? h("div", { class: ["hh", "agl"] }, answer.filter.line) : null,
      list,
      answer.jobs_line ? jobsLineEl(answer.jobs_line) : null,
    ];
    root.replaceChildren(...parts.filter(Boolean));
    reuse = null;
    scroller.scrollTop = top;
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
      const first = all[0];
      if (first) first.setAttribute("tabindex", "0");
      if (hadFocus) first?.focus({ preventScroll: true });
    }
  }

  /** The rows of the draw before, while a draw runs: a row whose item and place did not change is moved, not made again. */
  let reuse = null;

  function stripEl(strip) {
    const cells = strip.ribbon.map((r) => BANDS[r.band] ?? 3);
    const bar = ribbon(cells);
    const now = strip.ribbon.findIndex((r) => r.now);
    if (now >= 0 && cells.length) {
      const mark = h("span", { class: "nw" });
      mark.style.left = `${(now / cells.length) * 100}%`;
      bar.append(mark);
    }
    return h(
      "div",
      { class: "strip" },
      icon("wave", "s"),
      h("span", {}, h("b", {}, strip.lead), " · ", strip.text),
      bar,
      h("span", {}, strip.ribbon_label),
      strip.sample ? h("span", { class: "smp" }, strip.sample) : null,
      h("span", { class: "sp" }),
      h("a", { href: "#/timeline" }, strip.link),
    );
  }

  function jumpsEl(jumps) {
    return h(
      "div",
      { class: "jumps" },
      jumps.map((j) =>
        h(
          "button",
          {
            type: "button",
            class: ["tag", "ln"],
            onclick: () => {
              // A jump moves the reader there: the group comes to the top and its head takes the focus.
              const box = root.querySelector(`[data-group="${j.group}"]`);
              box?.scrollIntoView?.({ block: "start" });
              (box?.querySelector(".gtg") ?? box?.querySelector(".gt"))?.focus({ preventScroll: true });
            },
          },
          j.label,
          " ",
          String(j.count),
        ),
      ),
    );
  }

  function jobsLineEl(line) {
    return h("div", { class: ["hh", "jl"] }, icon("jobs", "s"), line.text, " · ", h("a", { href: "#/jobs" }, line.link));
  }

  function emptyState(empty) {
    const step = (s) => ({
      title: s.title,
      body: [
        h("span", { class: "hint" }, s.text),
        s.copy ? h("div", { class: "sa" }, copyChip({ value: s.copy, label: words.acts.copy, copied: BOOT_WORDS.copied })) : null,
        s.action ? h("div", { class: "sa" }, button({ label: s.action.label, kind: s.action.key === "new_job" ? "secondary" : "quiet", icon: s.action.key === "new_job" ? "plus" : undefined, onClick: () => ctx.go(EMPTY_ROUTES[s.action.key]) })) : null,
      ],
    });
    const links = empty.footer.links.map((l, i) => [i ? " · " : null, h("a", { href: EMPTY_ROUTES[l.key] ?? "#/agenda", onclick: l.key === "limits" ? openLimits : undefined }, l.label)]);
    const block = emptyBlock({ title: empty.title, body: empty.body, steps: empty.steps.map(step) });
    block.append(h("p", { class: ["hint", "ef"] }, empty.footer.lead, " ", links, "."));
    return block;
  }

  /** "Claude limits in the sidebar": the sidebar's Claude limit control opens its panel. */
  function openLimits(e) {
    e.preventDefault();
    doc.querySelector(".sbf .stat[data-tone] .stb")?.click();
  }

  function isOpen(g) {
    return FOLDS.has(g.id) ? FOLDS.get(g.id) : !g.folded;
  }

  function groupEl(g) {
    const open = isOpen(g);
    // A group, not a landmark: a list of 30 days is not 30 regions. Its head is a heading.
    const box = h("div", { class: ["grp", `k-${g.kind}`, g.kind === "needs_you" && "need"], role: "group", "data-group": g.id, "aria-label": g.title });
    box.append(groupHead(g, open));
    if (!open) return box;
    const page = g.folded ? pages.get(g.id) : null;
    if (g.folded) box.append(sectionEl(g, { id: "items", title: null, items: [], more: null, note: null }, page));
    else for (const s of g.sections) box.append(sectionEl(g, s, s.more ? pages.get(s.more.group) : null));
    return box;
  }

  function groupHead(g, open) {
    const end = [];
    if (g.cleanest) end.push(g.cleanest.text, bandChip(g.cleanest.band));
    if (g.acts.length) end.push(actButtons(g.acts, (a) => groupAct(a), { quiet: true, off: ctx.offline?.() ? BOOT_WORDS.offline_reason : null }));
    const parts = [h("span", { class: "gt" }, g.title), h("span", { class: "c" }, g.sub), end.length ? h("span", { class: "m" }, end) : null];
    if (g.kind === "needs_you") return h("div", { class: "gh" }, h("span", { class: "ghh", role: "heading", "aria-level": "2" }, parts.slice(0, 2)), parts[2]);
    // Running, a day and Later fold; the head is the button that folds them, inside the heading.
    const head = h("div", { class: ["gh", "fh", !open && "cl", g.kind === "day" && "stk"] });
    const toggle = h("button", { type: "button", class: "gtg", "aria-expanded": String(open), onclick: () => fold(g, !open) }, open ? null : icon("right", "s"), parts.slice(0, 2));
    head.append(...[h("span", { class: "ghh", role: "heading", "aria-level": "2" }, toggle), parts[2], !open && g.expand && g.kind === "running" ? button({ label: g.expand.label, kind: "quiet", size: "sm", onClick: () => fold(g, true) }) : null].filter(Boolean));
    return head;
  }

  /** Opens or folds a group; a folded group's rows come from its first page. */
  async function fold(g, open) {
    FOLDS.set(g.id, open);
    if (open && g.folded && !pages.has(g.id)) await openGroup(g, answer);
    else redrawGroup(g.id);
    root.querySelector(`[data-group="${g.id}"]`)?.querySelector(".gtg")?.focus({ preventScroll: true });
  }

  async function openGroup(g, from) {
    try {
      const page = await ctx.api.view("agenda", params({ group: g.id }));
      if (left || answer !== from) return;
      pages.set(g.id, { items: page.items, more: page.more, fromStart: true });
    } catch (err) {
      return ctx.refused(g.expand?.label ?? "", err);
    }
    redrawGroup(g.id);
  }

  function redrawGroup(id) {
    const g = answer?.groups.find((x) => x.id === id);
    const old = root.querySelector(`[data-group="${id}"]`);
    if (!g || !old) return;
    for (const el of old.querySelectorAll(".row")) items.delete(el);
    const next = groupEl(g);
    list.replaceChildren(...[...list.children].map((c) => (c === old ? next : c)));
    const keep = selectedRow();
    if (keep) markSelected(keep, true);
  }

  /**
   * A section: its sub-head, its rows, and its more line. `page` is what the
   * person opened under it: rows added with Show more after the answer's
   * own, or, once fetched again from the group's start, in their place.
   */
  function sectionEl(g, s, page) {
    // `group`: the id the pane is opened with, to say where the task sits (a needs-you section, else the group).
    const opts = { where: s.id, group: g.kind === "needs_you" ? s.id : g.id, layout: g.kind === "needs_you" ? "acts" : g.kind === "running" ? "running" : "list" };
    const body = h("div", { class: "rows", role: "list" });
    appendRows(body, page?.fromStart ? page.items : [...s.items, ...(page?.items ?? [])], opts);
    return h(
      "div",
      { class: "sec", "data-section": s.id },
      s.title ? h("div", { class: "hh" }, s.title) : null,
      body,
      moreSlot(body, page ? page.more : s.more, page ? null : s.more?.line, s.more?.group ?? g.id, opts),
      s.note ? h("div", { class: ["hh", "nt"] }, s.note) : null,
    );
  }

  /**
   * The more line under `body`: "Show 7 more today · showing 14 of 21", or a
   * page's next page. Pressed, it appends the next page under the rows
   * drawn; nothing above it is drawn again.
   */
  function moreSlot(body, more, line, group, opts) {
    const slot = h("div", { class: "slot" });
    const fill = (next, nextLine) => {
      if (!next?.cursor) return slot.replaceChildren();
      const label = next.label ?? words.acts.showMore;
      let busy = false;
      const go = button({
        label,
        kind: "quiet",
        size: "sm",
        onClick: async () => {
          // One page per press: a second press while it loads adds nothing.
          if (busy) return;
          busy = true;
          go.setAttribute("aria-disabled", "true");
          let page;
          try {
            page = await ctx.api.view("agenda", params({ group, cursor: next.cursor }));
          } catch (err) {
            busy = false;
            go.removeAttribute("aria-disabled");
            return ctx.refused(label, err);
          }
          // Drawn again meanwhile (a refetch read this page itself): this answer has no place.
          if (left || !root.contains(body)) return;
          const held = pages.get(group) ?? { items: [], more: null, fromStart: false };
          held.items = [...held.items, ...page.items];
          held.more = page.more;
          pages.set(group, held);
          const first = appendRows(body, page.items, opts);
          fill(page.more, null);
          if (first) focusRow(first);
        },
      });
      slot.replaceChildren(h("div", { class: ["hh", "mo"] }, go, nextLine ? h("span", {}, "· ", nextLine) : null));
    };
    fill(more, line);
    return slot;
  }

  /** Draws `list` into `body`, after what is there; returns the first new row. */
  function appendRows(body, list, opts) {
    let first = null;
    for (const item of list) {
      const el = item.kind === "bucket" ? bucketSlot(item, opts) : rowEl(item, opts);
      body.append(el);
      first ??= el.classList.contains("row") ? el : el.querySelector(".row[tabindex]");
    }
    return first;
  }

  function rowEl(item, opts) {
    const off = ctx.offline?.() ? BOOT_WORDS.offline_reason : null;
    const key = JSON.stringify([opts.where, opts.group, opts.layout, off, item]);
    const kept = reuse?.get(key);
    if (kept) {
      reuse.delete(key);
      drawnRows.set(key, kept);
      items.set(kept, item);
      heldLook(kept, item.kind === "task" ? store()?.holds(item.task_id) ?? null : null);
      return kept;
    }
    const el = itemRow(item, {
      ...opts,
      words,
      off,
      selected: item.task_id !== undefined && item.task_id === selected,
      onAct: (act) => (act.key === "bulk" ? groupAct(act) : act.key === "show" ? showBucket(item, opts) : run(item, act.key, act.state)),
      onMenu: (anchor) => openMenuFor(item, anchor),
      onOpen: () => openTask(item, el),
    });
    items.set(el, item);
    if (opts.group) el.setAttribute("data-list", opts.group);
    // A row that takes focus (Tab, a click) is the selected row: the keys act on it.
    el.addEventListener("focus", () => {
      if (selected === el.getAttribute("data-id")) return;
      for (const r of rows()) if (r !== el) markSelected(r, false);
      selected = el.getAttribute("data-id");
      markSelected(el, true);
    });
    heldLook(el, item.kind === "task" ? store()?.holds(item.task_id) ?? null : null);
    drawnRows.set(key, el);
    return el;
  }

  /** A bucket in its slot: the bucket row, or, once opened, its tasks with their own more line. */
  function bucketSlot(bucket, opts) {
    const slot = h("div", { class: "slot", role: "none", "data-bucket": bucket.group });
    const page = pages.get(bucket.group);
    if (!page) slot.append(rowEl(bucket, opts));
    else {
      const body = h("div", { class: "rows", role: "list" });
      const inner = { ...opts, group: bucket.group };
      appendRows(body, page.items, inner);
      slot.append(body, moreSlot(body, page.more, null, bucket.group, inner));
    }
    return slot;
  }

  /** A bucket's Show: its tasks take its place. */
  async function showBucket(bucket, opts) {
    let page;
    try {
      page = await ctx.api.view("agenda", params({ group: bucket.group }));
    } catch (err) {
      return ctx.refused(bucket.acts.find((a) => a.key === "show")?.label ?? "", err);
    }
    const slot = root.querySelector(`[data-bucket="${bucket.group}"]`);
    if (left || !slot) return;
    pages.set(bucket.group, { items: page.items, more: page.more, fromStart: true });
    for (const el of slot.querySelectorAll(".row")) items.delete(el);
    const next = bucketSlot(bucket, opts);
    slot.replaceChildren(...next.childNodes);
    const first = slot.querySelector(".row[tabindex]");
    if (first) focusRow(first);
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
    // The pane follows the selection when it is open.
    const item = items.get(next);
    if (ctx.route.pane && item?.kind === "task") openTask(item, next);
  }

  function selectedItem() {
    const el = selectedRow();
    return el ? { el, item: items.get(el) } : null;
  }

  /** Opens the task in the pane, naming the list it was opened from (`group`) so the pane can say where it sits. */
  function openTask(item, el) {
    if (el) focusRow(el);
    if (item.kind !== "task") return;
    const group = el?.getAttribute("data-list") ?? null;
    ctx.go(routeHash({ view: "agenda", pane: { kind: "task", id: item.task_id, group } }));
  }

  async function openMenuFor(item, anchor) {
    if (item.kind !== "task") return;
    const el = anchor.closest?.(".row") ?? selectedRow();
    if (el) focusRow(el);
    // The menu is read from Tidegap when it opens: without the link it cannot be.
    if (ctx.offline()) return ctx.toasts?.show({ text: BOOT_WORDS.offline_reason });
    if (heldNow(item)) return;
    menu = null;
    const handle = await openRowMenu(anchor, item, { api: ctx.api, refused: ctx.refused, words }, {
      run: (entry) => menuAct(item, entry, el),
      onClose: () => popoverClosed(handle),
    });
    if (handle?.open) menu = handle;
  }

  /** A menu or Move closed: a refetch that waited for it is drawn now. */
  function popoverClosed(handle) {
    if (handle && menu !== handle) return;
    menu = null;
    if (drawWaits) draw();
  }

  /** The page's held acts, when they are this page's (see `undo`). */
  function store() {
    return undo?.toasts === ctx.toasts ? undo : null;
  }

  /** True when an act on `item` is held: no second act until it is sent or undone (the row says which, with its count). */
  function heldNow(item) {
    const held = store()?.holds(item.task_id);
    if (!held) return false;
    announce(held.kind === "cancel" ? words.held.cancelling : words.held.moving);
    return true;
  }

  /** One item of the row menu, by its key. */
  async function menuAct(item, entry, el) {
    if (entry.key === "open") return openTask(item, el);
    if (entry.copy !== undefined) {
      // The server's text exactly, nothing added; "Copied." only when it was.
      try {
        await globalThis.navigator.clipboard.writeText(entry.copy);
      } catch (err) {
        return ctx.refused(entry.label, err);
      }
      return ctx.toasts?.show({ text: BOOT_WORDS.copied });
    }
    if (entry.key === "open_job") return run({ ...item, job_id: entry.job_id }, "open_job", entry.state);
    if (entry.key === "run_job_now") return post(item, entry.label, `/api/jobs/${encodeURIComponent(entry.job_id)}/run-now`, undefined, entry.state);
    return run(item, entry.key, entry.state, { anchor: el?.querySelector(".more") ?? el });
  }

  function openFilter() {
    if (!answer?.filter) return;
    filterOpen = true;
    drawHeader();
    filterInput.focus();
  }

  // ── acts ───────────────────────────────────────────────────────────────
  /** Puts focus back on the row of `id` (redrawn meanwhile), else the list. */
  function refocus(id) {
    const el = rows().find((r) => r.getAttribute("data-id") === id);
    if (el) focusRow(el);
  }

  /**
   * Carries out one act of `item` by its action key, as its server state
   * says: not allowed, its reason (the button is grey; a key or a menu item
   * says it); a question, the server's words first; then the write, and one
   * refetch. Reply and Move open the task's pane, where they live.
   */
  async function run(item, key, state, { anchor } = {}) {
    if (key === "open_task") return openTask({ kind: "task", task_id: item.acts.find((a) => a.key === "open_task")?.task_id ?? item.task_id });
    if (key === "open_job") return ctx.go(routeHash({ view: "jobs", pane: { kind: "job", id: item.job_id } }));
    if (!state) return;
    if (heldNow(item)) return;
    if (!state.allowed) return ctx.toasts?.show({ text: state.reason });
    if (ctx.offline()) return ctx.toasts?.show({ text: BOOT_WORDS.offline_reason });
    if (key === "reply") return openTask(item, selectedRow());
    if (key === "later" || key === "reschedule") return move(item, anchor);
    const req = POSTS[key];
    if (!req) return;
    const path = `/api/tasks/${encodeURIComponent(item.task_id)}/${req.path}`;
    // A Cancel the server undoes is held 5 seconds and sent as "only if it still waits".
    if (key === "cancel" && state.undo && !state.confirm) return holdAct(item, { ...state.undo, send: { method: "POST", path, body: { waiting: true } } }, "cancel");
    if (state.confirm && !(await confirmDialog(state.confirm, { danger: DANGER.has(key) })).go) return refocus(item.task_id);
    await post(item, actLabel(words, key), path, req.body, state);
  }

  /** Sends one act now, then one refetch; focus comes back to the row. */
  async function post(item, label, path, body, state = { allowed: true }) {
    if (!state.allowed) return ctx.toasts?.show({ text: state.reason });
    try {
      await ctx.api.post(path, body);
      own++;
    } catch (err) {
      ctx.refused(label, err);
    }
    await load();
    refocus(item.task_id);
  }

  /** Move at the row: the server's choices; a choice is held 5 seconds, then sent as the server wrote it. */
  async function move(item, anchor) {
    const el = rows().find((r) => r.getAttribute("data-id") === item.task_id);
    const at = anchor ?? [...(el?.querySelectorAll(".ac .btn") ?? [])].find((b) => b.textContent === words.acts.move) ?? el?.querySelector(".more") ?? el;
    if (!at) return;
    menu?.close(false);
    let handle = null;
    handle = await openMove(at, item.task_id, { api: ctx.api, refused: ctx.refused, words, label: words.acts.move }, {
      onChoose: (choice) => holdAct(item, choice, "move"),
      onAct: (act) => act.key === "connect_claude_code" && openLimits({ preventDefault() {} }),
      onClose: () => popoverClosed(handle),
    });
    if (handle?.open) menu = handle;
  }

  /**
   * Holds an act for 5 seconds with the server's undo words; the row shows
   * its after-state meanwhile. Undo (or ⌘Z) puts the row back; when the bar
   * ends the act is sent, and a refusal (the task started meanwhile) is the
   * server's sentence in a refusal toast; then one refetch.
   */
  function holdAct(item, u, kind) {
    // One store per toast host (the page has one; a test makes its own).
    if (undo?.toasts !== ctx.toasts) undo = Object.assign(createUndo({ toasts: ctx.toasts, words, send: (req) => ctx.api.post(req.path, req.body), onRestore: () => shown?.reload() }), { toasts: ctx.toasts });
    const label = kind === "cancel" ? words.acts.cancel : words.acts.move;
    const entry = undo.hold({
      id: item.task_id,
      kind,
      line: u.line,
      kept: u.kept,
      send: u.send,
      // The Agenda shown when it ends, which may be another one than this.
      onUndo: () => shown?.held(item.task_id, true),
      onSent: () => shown?.sent(),
      onRefused: (err) => {
        ctx.refused(label, err);
        shown?.held(item.task_id, false);
        void shown?.reload();
      },
    });
    if (!entry) return;
    heldState(item.task_id);
    tick();
    refocus(item.task_id);
  }

  /** Draws the row of `id` as its held act leaves it, or as it was. */
  function heldState(id) {
    const el = rows().find((r) => r.getAttribute("data-id") === id);
    if (el) heldLook(el, store()?.holds(id) ?? null);
  }

  /**
   * A held row (mockup `toasts`): dim, struck through when cancelled, the
   * tag "Cancelling…" or "Moving…" and "Undo in 4 s" where its acts were;
   * `held` null draws it as it was.
   */
  function heldLook(el, held) {
    const kind = held?.kind ?? null;
    el.classList[kind ? "add" : "remove"]("dim");
    el.classList[kind ? "add" : "remove"]("held");
    el.querySelector(".tt .x")?.classList[kind === "cancel" ? "add" : "remove"]("del");
    el.querySelector(".tt .hld")?.remove();
    el.querySelector(".hc")?.remove();
    if (!kind) return;
    const mark = tag(kind === "cancel" ? words.held.cancelling : words.held.moving);
    mark.classList.add("hld");
    el.querySelector(".tt")?.append(mark);
    el.append(h("span", { class: ["rm", "hc"], "data-deadline": String(held.deadline) }, countWords(held.deadline)));
  }

  /** "Undo in 4 s": the whole seconds left put in the server's words. */
  function countWords(deadline) {
    return fill(words.held.undoIn, { n: Math.max(0, Math.ceil((deadline - Date.now()) / 1000)) });
  }

  /** The held rows' counts, once a second while any is shown (the page's second clock, see `heldTicker`). */
  function tick() {
    clearTimeout(heldTicker);
    heldTicker = null;
    const counts = [...root.querySelectorAll(".row .hc")];
    if (!counts.length || left) return;
    let wait = 1000;
    for (const c of counts) {
      const deadline = Number(c.getAttribute("data-deadline"));
      c.replaceChildren(countWords(deadline));
      // The next whole second of this count, as the toast's own count does.
      const rest = deadline - Date.now();
      if (rest > 0) wait = Math.min(wait, rest % 1000 || 1000);
    }
    heldTicker = setTimeout(tick, wait);
  }

  /** A group act: the ids as the answer gave them, the server's sentence in a toast, one refetch. */
  async function groupAct(act) {
    if (!act.state?.allowed) return ctx.toasts?.show({ text: act.state?.reason ?? "" });
    if (ctx.offline()) return ctx.toasts?.show({ text: BOOT_WORDS.offline_reason });
    try {
      const res = await ctx.api.post("/api/view/bulk", { act: act.bulk.act, group: act.bulk.group, version: answer.version, ids: act.bulk.ids });
      // A group act that wrote nothing sends no event.
      if (res.done > 0) own++;
      ctx.toasts?.show({ text: res.line });
    } catch (err) {
      ctx.refused(act.label, err);
    }
    await load();
  }

  /** A key on the selected row: the first of its action keys the row has a state for. */
  function keyAct(action) {
    const sel = selectedItem();
    if (!sel || sel.item?.kind !== "task") return;
    const states = { ...Object.fromEntries((sel.item.acts ?? []).map((x) => [x.key, x.state])), ...sel.item.action_states };
    // `u` marks a read task unread: the server's states carry the one read state for both ways.
    if (action === "read") {
      const key = sel.item.unread ? "markRead" : "markUnread";
      const state = states[key] ?? states.markRead;
      if (state) void run(sel.item, key, state);
      return;
    }
    const key = KEY_ACTS[action].find((k) => states[k]);
    if (key) void run(sel.item, key, states[key]);
  }

  void load();

  const view = {
    /** Show (the pill) and every reload: the list read again; the selected row keeps the focus, else the first. */
    async reload() {
      own = 0;
      await load();
      // Show was pressed in the pill, which is gone now: the focus goes back to the list, not to the page.
      const active = doc.activeElement;
      if (!left && (!active || active === doc.body || !doc.body.contains(active))) focusRow(selectedRow() ?? rows()[0]);
    },
    /** A held act was undone (`back`) or refused: its row as it is now. */
    held(id, back) {
      heldState(id);
      if (back) refocus(id);
    },
    /** A held act was sent: its write's event is the page's own; the list is read again. */
    sent() {
      own++;
      void load();
    },
    /** The link was lost or came back: the row acts are drawn grey with the reason, or as the server sent them. */
    offline() {
      if (answer) draw();
    },
    pill(n) {
      const e = words.events;
      const fresh = n - own;
      if (!e || fresh <= 0) return null;
      // The number goes into the server's sentence; which sentence is the word list's rule (one, many up to max, more).
      const text = fresh === 1 ? e.one : fresh <= e.max ? fill(e.many, { n: fresh }) : e.more;
      return { text, show: e.show };
    },
  };
  shown = view;

  return {
    reload: () => view.reload(),
    pill: (n) => view.pill(n),
    offline: () => view.offline(),
    actions: {
      next: () => step(1),
      previous: () => step(-1),
      open: () => {
        const sel = selectedItem();
        if (!sel) return step(0);
        if (sel.item?.kind === "bucket") return sel.el.click();
        openTask(sel.item, sel.el);
      },
      menu: () => {
        const sel = selectedItem();
        if (sel?.item?.kind === "task") openMenuFor(sel.item, sel.el.querySelector(".more") ?? sel.el);
      },
      filter: openFilter,
      runNow: () => keyAct("runNow"),
      move: () => keyAct("move"),
      cancel: () => keyAct("cancel"),
      stopSeries: () => keyAct("stopSeries"),
      read: () => keyAct("read"),
      reply: () => keyAct("reply"),
      dismiss: () => keyAct("dismiss"),
      // ⌘Z: the last Cancel or Move still held is not sent.
      undo: () => store()?.undoLast(),
    },
    leave() {
      left = true;
      if (shown === view) shown = null;
      clearTimeout(filterTimer);
      clearTimeout(heldTicker);
      heldTicker = null;
      menu?.close(false);
    },
  };
}

