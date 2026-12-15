// The Jobs list (design.md "Jobs"; mockups `jobs`, `jobs-many`,
// `jobs-empty`, `job-run-now`): every job in one row, grouped by health.
// Drawn from `GET /api/view/jobs` as it comes: the groups, their order and
// counts, the rows' schedule, next and last run, the problem line with its
// fix, the state buttons, the dense mode and every act's state are the
// server's (docs/spec/ui-client-api.md "Views for the page").
//
// - Rows keep their acts in fixed places: the state act (Pause, Resume, or
//   Remove… on an ended or broken job), then Run now, then ⋯. A place the
//   row has no act for stays empty, so no button moves when a neighbour has
//   fewer. A grey act keeps the server's reason under it.
// - Acts are the Agenda's: a grey act says its reason, Remove… asks in the
//   server's words (the kit's confirmation), a refusal is the server's
//   sentence in a refusal toast. Pause and Resume move the row to its group
//   when the server has answered and the list is read again; Run now shows
//   the server's toast.
// - "Show N more" appends the next page with the server's cursor; a closed
//   group (the dense list) opens on its head with its first page. A refetch
//   reads every opened page again from its group's start.
// - The feed: a `tasks` event that names a job change (`jobs: true`) reads
//   the list again, once; the page's own writes are not news. Scroll,
//   focus, the filter and an open menu or question survive: a refetch waits
//   until they close.
// - Keys (keys.js): j/k move the selection (the pane follows when open),
//   Enter opens the job's pane, `.` the row's menu, `f` the filter.
// - Job names, prompts, commands and folders are untrusted: text nodes only.

import { ApiError, SessionExpired } from "./api.js";
import { BOOT_WORDS } from "./boot-words.js";
import { actionButton, button, confirmDialog, copyChip, emptyBlock, errorCard, h, icon, loadingBlock, openMenu, spinner, tag } from "./kit.js";
import { bandChip, markSelected, moreButton } from "./row.js";
import { routeHash } from "./shell.js";

/** Waiting this long after the last key before the filter asks the server. */
export const FILTER_WAIT_MS = 250;
/** The page's own write sent one event: an event this soon after it is not news. */
const OWN_WRITE_MS = 5000;
/** Closed groups the person opened, by group id: kept while the page is open (the session). */
const OPENED = new Map();

/** Where each job act posts: `/api/jobs/<id>/<path>`. */
export const JOB_POSTS = { pause: "pause", resume: "resume", run_now: "run-now", remove: "remove" };
/** The icon of each job act (the pane's buttons, the row menu). */
/** A template's icon by what it runs. */
const KIND_ICONS = { prompt: "spark", command: "term" };
export const JOB_ICONS = { pause: "pause", resume: "play", run_now: "play", edit: "file", remove: "x" };
/** The state act of a row, the first of these the row has: its first fixed place. */
const STATE_ACTS = ["pause", "resume", "remove"];
/** The mark that leads a row (and the pane's state tag), by the server's job state. */
export const STATE_MARKS = {
  corrupt: { icon: "xc", tone: "f" },
  failing: { icon: "xc", tone: "f" },
  paused_itself: { icon: "pause", tone: "f" },
  secret_missing: { icon: "lock", tone: "w" },
  held_by_limit: { icon: "gauge", tone: "w" },
  running: { spin: true },
  retry_planned: { icon: "retry", tone: "w" },
  late: { icon: "moon", tone: "w" },
  paused: { icon: "pause", tone: "d" },
};

/** The label of a job act's key in the word list. */
export function jobActLabel(words, key) {
  return { pause: words.acts.pause, resume: words.acts.resume, run_now: words.acts.runNow, remove: words.acts.remove, edit: words.acts.edit }[key] ?? "";
}

/** The form route of a new job (from a template, when given) or of job `id`. */
export function formHash({ id = null, template = null } = {}) {
  return routeHash({ view: "jobs", form: { id }, query: template ? new URLSearchParams({ template }).toString() : "" });
}

/** The pane route of job `id`. */
export function jobHash(id) {
  return routeHash({ view: "jobs", pane: { kind: "job", id } });
}

/** The problem or state line of a job, with its fix ({text, tone, hint, copy}): the row's and the pane's. */
export function problemLine(line, words) {
  if (!line) return null;
  return h(
    "div",
    { class: "jln", "data-tone": line.tone },
    line.text,
    line.hint ? [" ", line.hint] : null,
    line.copy ? h("div", { class: "jcp" }, copyChip({ value: line.copy, label: words.acts.copy, copied: BOOT_WORDS.copied })) : null,
  );
}

/**
 * One act of `job` (a row or the pane's answer: `job_id`, `run_now_toast`)
 * by its server state: not allowed, its reason; offline, the offline
 * reason; Edit, the form route; an act that asks (Remove…), the server's
 * question first; then the post. Run now shows the server's toast; a
 * refusal is the server's sentence. `asking(on)` is told while the
 * question is open. Resolves true when the server took the write, "refused"
 * when it refused it (the caller reads its view again), else false.
 */
export async function jobAct(ctx, job, key, state, { asking } = {}) {
  if (!state) return false;
  if (!state.allowed) {
    ctx.toasts?.show({ text: state.reason });
    return false;
  }
  if (key === "edit") {
    ctx.go(formHash({ id: job.job_id }));
    return false;
  }
  const path = JOB_POSTS[key];
  if (!path) return false;
  if (ctx.offline()) {
    ctx.toasts?.show({ text: BOOT_WORDS.offline_reason });
    return false;
  }
  if (state.confirm) {
    asking?.(true);
    const answer = await confirmDialog(state.confirm, { danger: true });
    asking?.(false);
    if (!answer.go) return false;
  }
  try {
    await ctx.api.post(`/api/jobs/${encodeURIComponent(job.job_id)}/${path}`);
  } catch (err) {
    ctx.refused(jobActLabel(ctx.words, key), err);
    return "refused";
  }
  if (key === "run_now" && job.run_now_toast) ctx.toasts?.show(runNowToast(ctx, job.run_now_toast));
  return true;
}

/** Run now's toast: the server's words, and its fix (the status's Start it) as the toast's button; a fix not allowed says its reason. */
function runNowToast(ctx, { text, fix }) {
  if (!fix) return { text };
  const onClick = () => (fix.state?.allowed === false ? ctx.toasts?.show({ text: fix.state.reason }) : ctx.runFix?.(fix));
  return { text, action: { label: fix.label, onClick } };
}

/** The items of a job's menu: Open (when `onOpen`), then each act the server gives a state for, in its order; a grey item keeps its reason. */
export function jobMenuItems(job, words, { onOpen, onAct }) {
  const items = onOpen ? [{ icon: "ext", label: words.acts.open, onSelect: onOpen }] : [];
  for (const [key, state] of Object.entries(job.action_states ?? {})) {
    if (key === "remove" && items.length) items.push({ separator: true });
    items.push({ icon: JOB_ICONS[key], label: jobActLabel(words, key), state, danger: key === "remove", onSelect: () => onAct(key, state) });
  }
  return items;
}

/** Draws the Jobs list in `root`; returns the handle the app drives. */
export function render(root, words, ctx) {
  const doc = root.ownerDocument ?? globalThis.document;
  let answer = null;
  let failure = null;
  let q = "";
  /** The state button pressed (`?state=`), or null for all. */
  let only = null;
  let filterTimer = null;
  let seq = 0;
  let left = false;
  /** The selected row's job: on a route with the job pane open, that job's. */
  let selected = ctx.route?.pane?.kind === "job" ? ctx.route.pane.id : null;
  /** Menus and questions open now: a refetch draws when the last one closes. */
  let open = 0;
  let drawWaits = false;
  /** The page's own writes, each worth one feed event, until when they count. */
  let own = 0;
  let ownUntil = 0;
  /** Pages read past a group's own rows, by group id: { rows, more, fromStart }. */
  const pages = new Map();
  /** Each drawn row's job, by row element. */
  const jobs = new Map();

  const filterInput = h("input", { type: "search", class: "inp" });
  const filterLine = h("span", { class: "jfm" });
  const filterBox = h("label", { class: "jf" }, icon("filter", "s"), filterInput, filterLine);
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
    } else focusRow(selectedRow() ?? rows()[0]);
  });

  const params = (extra = {}) => ({ ...(q ? { q } : {}), ...(only ? { state: only } : {}), ...extra });

  // ── loading ────────────────────────────────────────────────────────────
  /** Reads the list (and, from their start, the pages the person opened); draws it unless a newer read started. */
  async function load() {
    const mine = ++seq;
    try {
      const next = await ctx.api.view("jobs", params());
      const want = [...new Set([...pages.keys(), ...next.groups.filter((g) => !g.open && OPENED.get(g.id)).map((g) => g.id)])].filter((id) => next.groups.some((g) => g.id === id));
      const reread = await Promise.all(want.map((id) => rereadPage(id, pages.get(id))));
      if (mine !== seq || left) return;
      pages.clear();
      want.forEach((id, i) => pages.set(id, reread[i]));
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

  /** A group's page read again from its start, page by page, until it holds as many rows as were drawn. */
  async function rereadPage(id, was) {
    const shown = answer?.groups.find((g) => g.id === id);
    const want = (was?.fromStart || !shown?.open ? 0 : shown.rows.length) + (was?.rows.length ?? 0);
    const page = await ctx.api.view("jobs", params({ group: id }));
    const out = { rows: [...page.rows], more: page.more, fromStart: true };
    while (out.rows.length < want && out.more?.cursor) {
      const next = await ctx.api.view("jobs", params({ group: id, cursor: out.more.cursor }));
      out.rows.push(...next.rows);
      out.more = next.more;
    }
    return out;
  }

  // ── drawing ────────────────────────────────────────────────────────────
  function newJobEl(nj) {
    if (!nj) return null;
    return actionButton(nj.state ?? { allowed: true }, { label: nj.label, kind: "primary", icon: "plus", reasonAt: "beside", onClick: () => ctx.go(formHash()) });
  }

  function drawHeader() {
    const f = answer?.filter;
    if (f) {
      filterInput.setAttribute("placeholder", f.placeholder);
      filterInput.setAttribute("aria-label", f.placeholder);
      if (doc.activeElement !== filterInput) filterInput.value = q;
      filterLine.replaceChildren(...(f.line ? [f.line] : []));
    }
    const end = answer && !answer.empty ? [h("span", { class: "jhe" }, f && !answer.dense ? filterBox : null, newJobEl(answer.new_job))] : [];
    ctx.setHeader({ sub: answer?.sub ?? "", end });
  }

  function draw() {
    if (left) return;
    if (open > 0) {
      drawWaits = true;
      return;
    }
    drawWaits = false;
    jobs.clear();
    const top = root.scrollTop ?? 0;
    // The dense list's filter is drawn again with the list: typing in it goes on where it was.
    const typing = doc.activeElement === filterInput ? [filterInput.selectionStart, filterInput.selectionEnd] : null;
    const hadFocus = root.contains(doc.activeElement) && doc.activeElement !== root && !typing;
    const order = rows().map((r) => r.getAttribute("data-id"));
    const at = order.indexOf(selected);
    const near = at < 0 ? [] : order.slice(at + 1).concat(order.slice(0, at).reverse());
    drawHeader();
    if (!answer) {
      root.replaceChildren(
        failure
          ? errorCard({ title: words.loading.failed.jobs, body: failure === "error" ? words.loading.answeredError : words.loading.noAnswer, actions: [button({ label: words.loading.retry, icon: "retry", onClick: () => void load() })] })
          : loadingBlock({ label: words.loading.loading, lines: [70, 45, 60, 52] }),
      );
      return;
    }
    if (answer.empty) {
      root.replaceChildren(emptyEl(answer.empty));
      return;
    }
    const list = h(
      "div",
      { class: ["jb", answer.dense && "dn"] },
      answer.dense ? denseBar() : null,
      colsEl(answer.columns),
      answer.groups.map(groupEl),
      answer.none_line ? h("p", { class: ["hint", "jno"] }, answer.none_line) : null,
    );
    root.replaceChildren(list);
    root.scrollTop = top;
    if (typing && doc.activeElement !== filterInput) {
      filterInput.focus({ preventScroll: true });
      filterInput.setSelectionRange?.(typing[0], typing[1]);
    }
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

  /** The dense list's bar: the filter across, then the state buttons with their counts and the sort line. */
  function denseBar() {
    const states = answer.states.map((s) =>
      h(
        "button",
        { type: "button", class: ["jst", s.selected && "on"], "aria-pressed": String(Boolean(s.selected)), onclick: () => pick(s) },
        s.label,
        " ",
        String(s.count),
      ),
    );
    return [answer.filter ? h("div", { class: "jfb" }, filterBox) : null, states.length || answer.sort_line ? h("div", { class: "jsb" }, h("div", { class: "jss", role: "group" }, states), answer.sort_line ? h("span", { class: "jso" }, answer.sort_line) : null) : null];
  }

  /** A state button: one group (`?state=`), or all. */
  function pick(s) {
    only = s.key === "all" || s.selected ? null : s.key;
    void load();
  }

  function colsEl(columns) {
    return h("div", { class: ["row", "jr", "jhd"], "aria-hidden": "true" }, h("span", {}), columns.map((c) => h("span", {}, c)), h("span", {}));
  }

  function isShown(g) {
    return g.open || OPENED.get(g.id) === true;
  }

  function groupEl(g) {
    const shown = isShown(g);
    const box = h("div", { class: "jg", role: "group", "data-group": g.id, "aria-label": g.title });
    const head = [h("span", { class: "gt" }, g.title), h("span", { class: "c" }, g.line ?? String(g.count))];
    if (g.open) box.append(h("div", { class: "gh" }, h("span", { class: "jgh", role: "heading", "aria-level": "2" }, head)));
    else {
      const toggle = h("button", { type: "button", class: "jtg", "aria-expanded": String(shown), onclick: () => void fold(g, !shown) }, icon(shown ? "down" : "right", "s"), head);
      box.append(h("div", { class: ["gh", "jfh"] }, h("span", { class: "jgh", role: "heading", "aria-level": "2" }, toggle), !shown && g.expand ? button({ label: g.expand.label, kind: "quiet", size: "sm", onClick: () => void fold(g, true) }) : null));
    }
    if (!shown) return box;
    const page = pages.get(g.id);
    const body = h("div", { class: "rows", role: "list" });
    const list = page?.fromStart ? page.rows : [...(g.open ? g.rows : []), ...(page?.rows ?? [])];
    for (const r of list) body.append(rowEl(r));
    box.append(body, moreSlot(g, body, page ? page.more : g.more));
    return box;
  }

  /** Opens or closes a closed group; opened, its rows come from its first page. */
  async function fold(g, show) {
    OPENED.set(g.id, show);
    if (show && !pages.has(g.id)) {
      try {
        const page = await ctx.api.view("jobs", params({ group: g.id }));
        if (left) return;
        pages.set(g.id, { rows: page.rows, more: page.more, fromStart: true });
      } catch (err) {
        OPENED.set(g.id, false);
        return ctx.refused(g.expand?.label ?? g.title, err);
      }
    }
    draw();
    [...root.querySelectorAll(".jg")].find((el) => el.getAttribute("data-group") === g.id)?.querySelector(".jtg")?.focus({ preventScroll: true });
  }

  /** "Show N more" under a group: the next page with the server's cursor, appended under the rows drawn. */
  function moreSlot(g, body, more) {
    const slot = h("div", { class: "slot" });
    const fill = (next) => {
      if (!next?.cursor) return slot.replaceChildren();
      const label = next.label ?? words.acts.showMore;
      let busy = false;
      const go = button({
        label,
        kind: "quiet",
        size: "sm",
        onClick: async () => {
          if (busy) return;
          busy = true;
          go.setAttribute("aria-disabled", "true");
          let page;
          try {
            page = await ctx.api.view("jobs", params({ group: g.id, cursor: next.cursor }));
          } catch (err) {
            busy = false;
            go.removeAttribute("aria-disabled");
            return ctx.refused(label, err);
          }
          if (left || !root.contains(body)) return;
          const held = pages.get(g.id) ?? { rows: [], more: null, fromStart: false };
          held.rows = [...held.rows, ...page.rows];
          held.more = page.more;
          pages.set(g.id, held);
          let first = null;
          for (const r of page.rows) {
            const el = rowEl(r);
            body.append(el);
            first ??= el;
          }
          fill(page.more);
          if (first) focusRow(first);
        },
      });
      slot.replaceChildren(h("div", { class: "jmo" }, go));
    };
    fill(more);
    return slot;
  }

  function rowEl(r) {
    const dense = answer.dense;
    const mark = STATE_MARKS[r.state];
    const lead = h("span", { class: ["si", mark?.tone] }, mark?.spin ? spinner() : mark?.icon ? icon(mark.icon, "s") : null);
    const title = h("div", { class: "tt" }, h("span", { class: "x" }, r.title), r.badge ? tag(r.badge, "warn") : null, dense && r.runs ? h("span", { class: "jru" }, r.runs) : null);
    const job = h("div", { class: "mid" }, title, dense ? null : [r.about ? h("div", { class: "t2" }, r.about) : null, problemLine(r.line, words)]);
    // A one-line row (beside the pane, a narrow column) draws the server's short words in the 66 px time column instead.
    const short = h("span", { class: "jns" }, r.next.short);
    const next =
      dense && r.short
        ? h("span", { class: "jc", "data-tone": r.line?.tone }, h("span", { class: "jnx" }, h("span", { class: "jnt" }, r.short)), short)
        : h("span", { class: "jc" }, h("span", { class: "jnx" }, h("span", { class: "jnt" }, r.next.text), bandChip(r.next.band)), short, r.next.sub && !dense ? h("small", {}, r.next.sub) : null);
    const el = h(
      "div",
      { class: ["row", "jr"], role: "listitem", tabindex: "-1", "data-id": r.job_id, "data-state": r.state },
      lead,
      job,
      dense ? h("span", { class: "jc" }, r.schedule_short) : null,
      next,
      h("span", { class: "jc", "data-tone": r.last.tone === "muted" ? "muted" : undefined }, r.last.text),
      actsEl(r),
    );
    jobs.set(el, r);
    el.addEventListener("focus", () => {
      if (selected !== r.job_id) select(el);
    });
    el.addEventListener("click", (e) => {
      if (!isControl(e.target, el)) openJob(r, el);
    });
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      openMenuFor(r, el.querySelector(".more") ?? el);
    });
    if (selected === r.job_id) markSelected(el, true);
    return el;
  }

  /** The row's acts in their fixed places: the state act, Run now, ⋯; a place without an act stays empty. */
  function actsEl(r) {
    const states = r.action_states ?? {};
    // Without the link every act is grey, and the reason shows once, under them.
    const off = ctx.offline?.() ? BOOT_WORDS.offline_reason : null;
    const put = (key) => {
      if (!key) return h("span", { class: "jpl" });
      const label = jobActLabel(words, key);
      if (off) return h("span", { class: "jpl" }, button({ label, size: "sm", attrs: { "aria-disabled": "true" } }));
      return h("span", { class: "jpl" }, actionButton(states[key], { label, size: "sm", onClick: () => void act(r, key, states[key]) }));
    };
    // A dense row draws the one act the server names (mockup `jobs-many`); the rest are in its menu.
    const places = r.act ? [put(r.act)] : [put(STATE_ACTS.find((k) => states[k]) ?? null), put(states.run_now ? "run_now" : null)];
    return h("span", { class: "jac" }, places, moreButton(words.shortcuts.menu, (anchor) => openMenuFor(r, anchor)), off ? h("span", { class: ["why", "off"] }, off) : null);
  }

  // ── selection and keys ─────────────────────────────────────────────────
  function rows() {
    return [...root.querySelectorAll(".jr[data-id]")];
  }

  function selectedRow() {
    if (selected === null) return null;
    return rows().find((el) => el.getAttribute("data-id") === selected) ?? null;
  }

  /** Makes `el` the one selected row. */
  function select(el) {
    for (const r of rows()) if (r !== el) markSelected(r, false);
    selected = el.getAttribute("data-id");
    markSelected(el, true);
  }

  function focusRow(el) {
    if (!el) return;
    select(el);
    el.focus({ preventScroll: true });
    el.scrollIntoView?.({ block: "nearest" });
  }

  function step(by) {
    const all = rows();
    if (!all.length) return;
    const at = all.indexOf(selectedRow());
    const next = all[Math.max(0, Math.min(all.length - 1, at < 0 ? 0 : at + by))];
    focusRow(next);
    // The pane follows the selection when a job's pane is open.
    if (ctx.route.pane?.kind === "job") openJob(jobs.get(next), next);
  }

  function openJob(r, el) {
    if (el) focusRow(el);
    if (r) ctx.go(jobHash(r.job_id));
  }

  function openMenuFor(r, anchor) {
    const el = anchor.closest?.(".jr") ?? selectedRow();
    if (el) focusRow(el);
    open++;
    openMenu(anchor, {
      label: r.title,
      items: jobMenuItems(r, words, { onOpen: () => openJob(r, el), onAct: (key, state) => void act(r, key, state) }),
      onClose: closed,
    });
  }

  /** A menu or a question closed: a refetch that waited for it is drawn now. */
  function closed() {
    open = Math.max(0, open - 1);
    if (open === 0 && drawWaits) draw();
  }

  function refocus(id) {
    const el = rows().find((r) => r.getAttribute("data-id") === id);
    if (el) focusRow(el);
  }

  /** One act of a row; the list is read again once the server answered (took it or refused it), so a paused row moves to its group then, not before. */
  async function act(r, key, state) {
    const done = await jobAct(ctx, r, key, state, { asking: (on) => (on ? open++ : closed()) });
    if (!done) return;
    if (done === true) {
      own++;
      ownUntil = Date.now() + OWN_WRITE_MS;
    }
    await load();
    refocus(r.job_id);
  }

  // ── the empty list ─────────────────────────────────────────────────────
  function emptyEl(e) {
    const block = emptyBlock({ title: e.title, body: e.text, actions: [button({ label: e.new_job, kind: "primary", icon: "plus", onClick: () => ctx.go(formHash()) })] });
    block.classList.add("jem");
    block.append(
      h(
        "div",
        { class: "jtp" },
        e.templates.map((t) =>
          h("button", { type: "button", class: "jtl", onclick: () => ctx.go(formHash({ template: t.id })) }, KIND_ICONS[t.kind] ? icon(KIND_ICONS[t.kind], "s") : null, h("b", {}, t.title), h("span", {}, t.line)),
        ),
      ),
      e.ask ? h("p", { class: "hint" }, e.ask) : null,
    );
    return block;
  }

  void load();

  return {
    reload: () => load(),
    /** A feed event: a job change reads the list again once; the page's own write is not news. */
    changed(event) {
      if (!event?.jobs || left) return;
      if (own > 0 && Date.now() < ownUntil) {
        own--;
        return;
      }
      own = 0;
      void load();
    },
    offline() {
      if (answer) draw();
    },
    actions: {
      next: () => step(1),
      previous: () => step(-1),
      open: () => {
        const el = selectedRow();
        if (!el) return step(0);
        openJob(jobs.get(el), el);
      },
      menu: () => {
        const el = selectedRow();
        if (el) openMenuFor(jobs.get(el), el.querySelector(".more") ?? el);
      },
      filter: () => {
        if (!answer?.filter) return;
        filterInput.focus();
      },
    },
    /** The pane shows job `pane.id`: its row becomes the selected one; the focus stays where it is. */
    paneShown(pane) {
      if (pane?.kind !== "job" || pane.id === selected) return;
      const el = rows().find((r) => r.getAttribute("data-id") === pane.id);
      if (!el) return;
      select(el);
      el.scrollIntoView?.({ block: "nearest" });
    },
    focusSelected() {
      const el = selectedRow();
      if (!el) return false;
      focusRow(el);
      return true;
    },
    /** The pane changed a job: its event is the page's own; the list is read again. */
    wrote() {
      own++;
      ownUntil = Date.now() + OWN_WRITE_MS;
      void load();
    },
    leave() {
      left = true;
      clearTimeout(filterTimer);
    },
  };
}

/** True when the press landed on a button, link or field inside the row, not on the row itself. */
function isControl(target, rowEl) {
  for (let n = target; n && n !== rowEl; n = n.parentNode) {
    const name = n.tagName?.toLowerCase();
    if (name === "button" || name === "a" || name === "input") return true;
  }
  return false;
}
