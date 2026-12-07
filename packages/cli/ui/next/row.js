// The rows of a task list (design.md "Rows"): a task, a bucket (an hour, or
// failures with one cause, as one row with a count) and a series' next run.
// Each row is drawn from the server's row presenter as it comes: its time,
// title, line, tags, grid band, meta and acts are the server's words, its
// action states the server's states. The row decides nothing: which acts
// show and in what order is the answer's `acts`; a disabled act keeps its
// reason under it. Every row is reachable by the keyboard (roving focus, the
// list moves it), and every act it shows is also in its menu (row-menu.js).

import { actionButton, button, chip, h, icon, row, spinner, tag, uid, unreadDot } from "./kit.js";

/** The grid bands of the row presenter, as the kit's chip numbers (1 very clean … 5 very dirty). */
export const BANDS = { very_clean: 1, clean: 2, average: 3, dirty: 4, very_dirty: 5 };
/** The tones and icons of the presenter's tag kinds. */
const TAGS = {
  failed: { tone: "failed" },
  same_cause: { tone: "failed" },
  new_result: { tone: "accent" },
  late: { tone: "warn" },
  job_run: { tone: "line", icon: "jobs" },
  repeats: { tone: "line", icon: "retry" },
  next_in_series: { tone: "line" },
  batch: { tone: "line", icon: "batch" },
};
/** The icon of each act, by its action key. */
export const ACT_ICONS = { retry: "retry", reply: "reply", runNow: "play", later: "clock", reschedule: "clock" };
/** Acts drawn as quiet words beside the main act. */
const QUIET = new Set(["dismiss", "markRead", "markUnread", "cancel", "show"]);
/** The posts of a task's acts (the row's and the pane's), by action key: `/api/tasks/<id>/<path>`. */
export const ACT_POSTS = {
  runNow: { path: "run-now" },
  retry: { path: "retry" },
  dismiss: { path: "read" },
  markRead: { path: "read" },
  markUnread: { path: "unread" },
  cancel: { path: "cancel", body: {} },
  stopSeries: { path: "cancel", body: { series: true } },
};
/** Acts that ask with the danger button (the others ask with the primary one: Run again). */
export const DANGER_ACTS = new Set(["cancel", "stopSeries"]);
/** The key actions of keys.js and the action keys they run on a task (the selected row's, the pane's). */
export const KEY_ACTS = { runNow: ["runNow"], move: ["later", "reschedule"], cancel: ["cancel"], stopSeries: ["stopSeries"], read: ["markRead", "markUnread"], reply: ["reply"], dismiss: ["dismiss"] };

/** The label of an act's action key in the word list (for a refusal's toast). */
export function actLabel(words, key) {
  return { later: words.acts.move, reschedule: words.acts.move, stopSeries: words.acts.stopSeries, markRead: words.acts.markRead, markUnread: words.acts.markUnread }[key] ?? words.acts[key] ?? "";
}

/** A grid band chip from the presenter's `{band, word}`, or nothing. */
export function bandChip(band) {
  return band && BANDS[band.band] ? chip(BANDS[band.band], band.word) : null;
}

/** The presenter's tags, as kit tags. */
export function tags(list = []) {
  return list.map((t) => {
    const look = TAGS[t.kind] ?? {};
    const el = tag(t.text, look.tone);
    if (look.icon) el.prepend(icon(look.icon, "s"));
    return el;
  });
}

/**
 * What leads a row: the failure mark, the unread dot, the late mark, the
 * running spinner, the batch mark. `where` is the list section the row sits
 * in (`failed`, `results`, `late`, `items`).
 */
export function lead(item, where) {
  if (item.status === "failed") return { icon: "xc", tone: "failed" };
  if (where === "late") return { icon: "alert", tone: "warn" };
  if (item.unread) return { node: unreadDot() };
  if (item.status === "running") return { node: spinner(), tone: "plain" };
  if (item.status === "submitted") return { icon: "batch", tone: "plain" };
  return null;
}

/**
 * The buttons of `acts` ({key, label, state}, a show act or a group act).
 * `onAct(act, event)` runs one; a disabled act draws grey with its reason.
 * `quiet`: every act as quiet words (a group head's acts). `off`: the
 * reason no act can work now (the page lost its link): every act is grey,
 * and the reason shows once after them. `look(act)`: the pane's buttons,
 * `{ kind, icon }` in place of the row's (its size is the kit's default).
 */
export function actButtons(acts = [], onAct, { quiet = false, off = null, look } = {}) {
  const size = look ? undefined : "sm";
  const style = (a) => look?.(a) ?? { kind: quiet || QUIET.has(a.key) ? "quiet" : "secondary", icon: ACT_ICONS[a.key] ?? ACT_ICONS[a.bulk?.act] };
  if (off && acts.some((a) => a.key !== "show")) {
    const id = uid("why");
    const grey = acts.map((a) =>
      a.key === "show"
        ? button({ label: a.label, kind: "quiet", size: "sm", onClick: (e) => onAct(a, e) })
        : button({ label: a.label, ...style(a), size, attrs: { "aria-disabled": "true", "aria-describedby": id } }),
    );
    return [...grey, h("span", { class: ["why", "off"], id }, off)];
  }
  return acts.map((a) => {
    if (a.key === "show") return button({ label: a.label, kind: "quiet", size: "sm", onClick: (e) => onAct(a, e) });
    return actionButton(a.state ?? { allowed: true }, { label: a.label, ...style(a), size, onClick: (_s, e) => onAct(a, e) });
  });
}

/** The ⋯ button that opens a row's menu (the touch path to every act). */
export function moreButton(label, onMenu) {
  return h("button", { type: "button", class: "more", "aria-label": label, "aria-haspopup": "menu", "aria-expanded": "false", onclick: (e) => onMenu(e.currentTarget) }, icon("more"));
}

/**
 * A task row. `where`: its section; `layout`: `acts` (the needs-you block:
 * acts always shown), `running` (meta, then the acts as words) or `list`
 * (meta at rest, the acts when the row is hovered, selected or focused).
 * `off`: the reason every act is grey now (see actButtons).
 * Handlers: onAct(act, e), onMenu(anchor), onOpen().
 */
export function taskRow(item, { where, layout, words, selected, off, onAct, onMenu, onOpen }) {
  const acts = actButtons(item.acts, onAct, { off });
  const more = moreButton(words.shortcuts.menu, onMenu);
  const meta = item.meta ? h("span", { class: "mt" }, item.meta) : null;
  let end;
  if (layout === "acts") end = h("span", { class: "ac" }, acts, more);
  else if (layout === "running") end = h("span", { class: "rm" }, meta, h("span", { class: "ac" }, acts), more);
  else end = h("span", { class: "re" }, h("span", { class: "rm" }, item.line ? h("span", {}, item.line) : null, meta), h("span", { class: "ac" }, acts, more));
  const twoLines = layout === "acts" && item.line;
  const el = row({
    lead: lead(item, where),
    time: item.time,
    title: item.title,
    after: [...tags(item.tags), bandChip(item.band)],
    preview: twoLines ? item.line : undefined,
    previewTone: item.status === "failed" ? "failed" : undefined,
    end,
    unread: item.unread,
    selected,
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

/** A bucket: several tasks as one row with a count; its acts open it (`show`) or act on all (`bulk`). */
export function bucketRow(item, { where, onAct }) {
  const inNeeds = where === "failed" || where === "late";
  const lead = where === "failed" ? { icon: "xc", tone: "failed" } : where === "late" ? { icon: "alert", tone: "warn" } : { icon: "right", tone: "off" };
  const title = item.line && !inNeeds ? [h("b", {}, item.title), " · ", item.line] : item.title;
  const el = row({
    lead,
    time: item.time,
    title,
    after: [...tags(item.tags), bandChip(item.band)],
    preview: inNeeds ? item.line : undefined,
    end: h("span", { class: "ac" }, actButtons(item.acts, onAct)),
    attrs: rowAttrs(item.group, "bucket", false),
  });
  named(el);
  el.addEventListener("click", (e) => {
    const show = item.acts?.find((a) => a.key === "show");
    if (show && !isControl(e.target, el)) onAct(show, e);
  });
  return el;
}

/** A series' next run that is not queued yet: drawn apart, it has no acts. */
export function projectedRow(item) {
  return row({
    time: item.time,
    title: item.title,
    after: tags(item.tags),
    end: h("span", { class: "rm" }, item.meta ?? ""),
    projected: true,
    attrs: { "data-kind": "projected", role: "listitem" },
  });
}

/** One row of any kind. */
export function itemRow(item, opts) {
  if (item.kind === "bucket") return bucketRow(item, opts);
  if (item.kind === "projected") return projectedRow(item);
  return taskRow(item, opts);
}

/**
 * Marks `el` as the list's selected row (roving focus: only it, and the
 * buttons in it, are in the tab order; a list of 200 rows is one Tab stop).
 */
export function markSelected(el, on) {
  if (!el) return;
  el.classList[on ? "add" : "remove"]("sel");
  if (on) el.setAttribute("aria-current", "true");
  else el.removeAttribute("aria-current");
  el.setAttribute("tabindex", on ? "0" : "-1");
  for (const b of el.querySelectorAll("button")) b.setAttribute("tabindex", on ? "0" : "-1");
}

/**
 * A list item named by its time, its title and its status word (the
 * server's `state`, read only by a screen reader: the lead mark is a
 * picture); each button in it is described by the title, so 200 "Cancel"
 * buttons each say whose they are.
 */
export function named(el, stateWord) {
  const time = el.children ? [...el.children].find((c) => c.classList.contains("tm")) : null;
  const title = el.querySelector(".tt .x");
  const ids = [];
  for (const part of [time, title]) {
    if (!part || !part.textContent) continue;
    part.setAttribute("id", uid("rw"));
    ids.push(part.getAttribute("id"));
  }
  if (stateWord) {
    const word = h("span", { class: "sr", id: uid("rw") }, stateWord);
    title?.after(word);
    ids.push(word.getAttribute("id"));
  }
  if (ids.length) el.setAttribute("aria-labelledby", ids.join(" "));
  const titleId = title?.getAttribute("id");
  for (const b of el.querySelectorAll("button")) {
    if (b.getAttribute("tabindex") === null) b.setAttribute("tabindex", el.getAttribute("tabindex") ?? "-1");
    if (titleId) b.setAttribute("aria-describedby", [b.getAttribute("aria-describedby"), titleId].filter(Boolean).join(" "));
  }
}

export function rowAttrs(id, kind, selected) {
  return { "data-id": id, "data-kind": kind, role: "listitem", tabindex: selected ? "0" : "-1", "aria-current": selected ? "true" : undefined };
}

/** True when the press landed on a button, link or field inside the row, not on the row itself. */
export function isControl(target, rowEl) {
  for (let n = target; n && n !== rowEl; n = n.parentNode) {
    const tag = n.tagName?.toLowerCase();
    if (tag === "button" || tag === "a" || tag === "input") return true;
  }
  return false;
}
