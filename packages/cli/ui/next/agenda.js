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
import { announce, button, confirmDialog, copyChip, emptyBlock, errorCard, h, icon, loadingBlock, ribbon } from "./kit.js";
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
  /** The page's own writes since the person last pressed Show: their events are not news. */
  let own = 0;
  let selected = null;
  let menu = null;
  let left = false;
  /** Pages opened with Show more or a fold, by group id: { items, more } as drawn now. */
  const pages = new Map();
  /** Each drawn row's item, by row element. */
  const items = new Map();
  /** The acts held for their 5 seconds (Cancel and Move); made at the first one. They outlive the view: a held act is sent even after the view left. */
  let undo = null;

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
      const reread = await Promise.all(opened.map((id) => ctx.api.view("agenda", params({ group: id }))));
      if (mine !== seq || left) return;
      pages.clear();
      opened.forEach((id, i) => pages.set(id, { items: reread[i].items, more: reread[i].more, fromStart: true }));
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
    items.clear();
    menu?.close(false);
    const scroller = root;
    const top = scroller.scrollTop ?? 0;
    const hadFocus = root.contains(doc.activeElement) && doc.activeElement !== root;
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
    scroller.scrollTop = top;
    const keep = selectedRow();
    if (keep) {
      markSelected(keep, true);
      if (hadFocus) keep.focus({ preventScroll: true });
    } else {
      selected = null;
      const first = rows()[0];
      if (first) first.setAttribute("tabindex", "0");
      if (hadFocus) first?.focus({ preventScroll: true });
    }
  }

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
      jumps.map((j) => h("button", { type: "button", class: ["tag", "ln"], onclick: () => root.querySelector(`[data-group="${j.group}"]`)?.scrollIntoView?.({ block: "start" }) }, j.label, " ", String(j.count))),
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
    const box = h("section", { class: ["grp", `k-${g.kind}`, g.kind === "needs_you" && "need"], "data-group": g.id, "aria-label": g.title });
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
    if (g.acts.length) end.push(actButtons(g.acts, (a) => groupAct(a), { quiet: true }));
    const parts = [h("span", { class: "gt" }, g.title), h("span", { class: "c" }, g.sub), end.length ? h("span", { class: "m" }, end) : null];
    if (g.kind === "needs_you") return h("div", { class: "gh" }, parts);
    // Running, a day and Later fold; the head is the button that folds them.
    const head = h("div", { class: ["gh", "fh", !open && "cl", g.kind === "day" && "stk"] });
    const toggle = h("button", { type: "button", class: "gtg", "aria-expanded": String(open), onclick: () => fold(g, !open) }, open ? null : icon("right", "s"), parts.slice(0, 2));
    head.append(...[toggle, parts[2], !open && g.expand && g.kind === "running" ? button({ label: g.expand.label, kind: "quiet", size: "sm", onClick: () => fold(g, true) }) : null].filter(Boolean));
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
    const body = h("div", { class: "rows" });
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
      const go = button({
        label,
        kind: "quiet",
        size: "sm",
        onClick: async () => {
          let page;
          try {
            page = await ctx.api.view("agenda", params({ group, cursor: next.cursor }));
          } catch (err) {
            return ctx.refused(label, err);
          }
          if (left) return;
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
    const el = itemRow(item, {
      ...opts,
      words,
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
    const held = item.kind === "task" ? undo?.holds(item.task_id) : null;
    if (held) {
      el.classList.add("dim");
      if (held.kind === "cancel") el.querySelector(".tt .x")?.classList.add("del");
    }
    return el;
  }

  /** A bucket in its slot: the bucket row, or, once opened, its tasks with their own more line. */
  function bucketSlot(bucket, opts) {
    const slot = h("div", { class: "slot", "data-bucket": bucket.group });
    const page = pages.get(bucket.group);
    if (!page) slot.append(rowEl(bucket, opts));
    else {
      const body = h("div", { class: "rows" });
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
    let handle = null;
    menu = null;
    handle = await openRowMenu(anchor, item, { api: ctx.api, refused: ctx.refused, words }, {
      run: (entry) => menuAct(item, entry, el),
      onClose: () => {
        if (menu === handle) menu = null;
      },
    });
    menu = handle;
  }

  /** One item of the row menu, by its key. */
  async function menuAct(item, entry, el) {
    if (entry.key === "open") return openTask(item, el);
    if (entry.copy !== undefined) {
      await globalThis.navigator?.clipboard?.writeText(entry.copy);
      return announce(BOOT_WORDS.copied);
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
    menu = await openMove(at, item.task_id, { api: ctx.api, refused: ctx.refused, words, label: words.acts.move }, {
      onChoose: (choice) => holdAct(item, choice, "move"),
      onAct: (act) => act.key === "connect_claude_code" && openLimits({ preventDefault() {} }),
      onClose: () => {
        menu = null;
      },
    });
  }

  /**
   * Holds an act for 5 seconds with the server's undo words; the row shows
   * its after-state meanwhile. Undo (or ⌘Z) puts the row back; when the bar
   * ends the act is sent, and a refusal (the task started meanwhile) is the
   * server's sentence in a refusal toast; then one refetch.
   */
  function holdAct(item, u, kind) {
    undo ??= createUndo({ toasts: ctx.toasts, words, send: (req) => ctx.api.post(req.path, req.body) });
    const label = kind === "cancel" ? words.acts.cancel : words.acts.move;
    undo.hold({
      id: item.task_id,
      kind,
      line: u.line,
      kept: u.kept,
      send: u.send,
      onUndo: () => {
        heldState(item.task_id, null);
        refocus(item.task_id);
      },
      onSent: () => {
        own++;
        if (!left) void load();
      },
      onRefused: (err) => {
        ctx.refused(label, err);
        if (!left) void load();
      },
    });
    heldState(item.task_id, kind);
    refocus(item.task_id);
  }

  /** Draws the row of `id` as its held act leaves it (dim; struck when cancelled), or as it was. */
  function heldState(id, kind) {
    const el = rows().find((r) => r.getAttribute("data-id") === id);
    if (!el) return;
    el.classList[kind ? "add" : "remove"]("dim");
    el.querySelector(".tt .x")?.classList[kind === "cancel" ? "add" : "remove"]("del");
  }

  /** A group act: the ids as the answer gave them, the server's sentence in a toast, one refetch. */
  async function groupAct(act) {
    if (!act.state?.allowed) return ctx.toasts?.show({ text: act.state?.reason ?? "" });
    if (ctx.offline()) return ctx.toasts?.show({ text: BOOT_WORDS.offline_reason });
    try {
      const res = await ctx.api.post("/api/view/bulk", { act: act.bulk.act, group: act.bulk.group, version: answer.version, ids: act.bulk.ids });
      own++;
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
    const key = KEY_ACTS[action].find((k) => states[k]);
    if (key) void run(sel.item, key, states[key]);
  }

  void load();

  return {
    reload() {
      own = 0;
      return load();
    },
    pill(n) {
      const e = words.events;
      const fresh = n - own;
      if (!e || fresh <= 0) return null;
      // The number goes into the server's sentence; which sentence is the word list's rule (one, many up to max, more).
      const text = fresh === 1 ? e.one : fresh <= e.max ? fill(e.many, { n: fresh }) : e.more;
      return { text, show: e.show };
    },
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
      undo: () => undo?.undoLast(),
    },
    leave() {
      left = true;
      clearTimeout(filterTimer);
      menu?.close(false);
    },
  };
}

