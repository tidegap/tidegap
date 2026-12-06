// The row menu (design.md "Row menu"; mockup `row-menu`): every act of a
// task, opened by right-click, the row's ⋯ button or the `.` key. Each item
// is the task's action state as the server sent it: allowed, an item; not
// allowed now, a grey item with the server's reason under it; absent, no
// item. The keys at the end are the page's own shortcuts. The server's note
// on the acts a task lacks closes the menu.

import { h, openMenu } from "./kit.js";

/**
 * The items of `item`'s menu. `run(key, state)` carries out an act by its
 * action key (as the row's buttons do); `open()` opens the task in the pane;
 * `copyTitle()` copies its title.
 */
export function rowMenuItems(item, words, { run, open, copyTitle }) {
  const a = words.acts;
  const s = item.action_states ?? {};
  const actOf = (key) => item.acts?.find((x) => x.key === key);
  const move = s.later ?? s.reschedule;
  const dismiss = actOf("dismiss");
  const items = [
    { icon: "ext", label: a.open, end: "↵", onSelect: open },
    { icon: "reply", label: a.reply, end: "R", state: s.reply, onSelect: () => run("reply", s.reply) },
    { icon: "play", label: a.runNow, end: "n", state: s.runNow, onSelect: () => run("runNow", s.runNow) },
    { icon: "clock", label: a.move, end: "m", state: move, onSelect: () => run("later", move) },
    { icon: "retry", label: a.retry, state: s.retry, onSelect: () => run("retry", s.retry) },
    item.job_id ? { icon: "jobs", label: a.openJob, onSelect: () => run("open_job", { allowed: true }) } : null,
    { icon: "copy", label: a.copyTitle, onSelect: copyTitle },
    { separator: true },
    { icon: "check", label: a.markRead, end: "u", state: s.markRead, onSelect: () => run("markRead", s.markRead) },
    { icon: "check", label: a.markUnread, end: "u", state: s.markUnread, onSelect: () => run("markUnread", s.markUnread) },
    { icon: "x", label: a.dismiss, state: dismiss?.state, onSelect: () => run("dismiss", dismiss?.state) },
    { icon: "x", label: a.cancel, end: "c", state: s.cancel, danger: true, onSelect: () => run("cancel", s.cancel) },
    { icon: "retry", label: a.stopSeries, end: "⇧" + "C", state: s.stopSeries, danger: true, onSelect: () => run("stopSeries", s.stopSeries) },
  ].filter((x) => x && !("state" in x && !x.state));
  // No separator at the end, nor two in a row.
  return items.filter((x, i) => !x.separator || (i > 0 && i < items.length - 1 && !items[i + 1].separator));
}

/** Opens `item`'s menu at `anchor`; returns the popover handle. */
export function openRowMenu(anchor, item, words, handlers) {
  const pop = openMenu(anchor, { label: item.title, items: rowMenuItems(item, words, handlers), onClose: handlers.onClose });
  if (item.action_note) pop.element.append(h("p", { class: "mnote" }, item.action_note));
  return pop;
}
