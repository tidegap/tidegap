// The row menu (design.md "Row menu"; mockup `row-menu`): every act of a
// task, opened by right-click, the row's ⋯ button or the `.` key. The items
// are the server's (`GET /api/view/task/<id>?menu=1`, read when the menu
// opens), in its order: label, key, state (a grey item keeps its reason),
// hint, the text a copy item copies. The menu shows the kit's loading state
// while it loads; a failed load is a refusal toast, never an empty menu.
// The page adds only the lines between the groups of acts and the row's
// note on the acts the task lacks.

import { h, loadingBlock, menu, openPopover } from "./kit.js";
import { taskView } from "./move.js";

/** The icon of each item, by its key. */
const ICONS = {
  open: "ext",
  runNow: "play",
  later: "clock",
  reschedule: "clock",
  retry: "retry",
  reply: "reply",
  run_job_now: "play",
  open_job: "jobs",
  copyTitle: "copy",
  copyCommand: "copy",
  markRead: "check",
  markUnread: "check",
  dismiss: "x",
  cancel: "x",
  stopSeries: "retry",
};
/** Acts drawn in red. */
const DANGER = new Set(["cancel", "stopSeries"]);
/** The first key of each group after the first: a line goes above it. */
const GROUPS = [new Set(["markRead", "markUnread", "dismiss"]), new Set(["cancel", "stopSeries"])];

/** The kit menu items of the server's `menu`; `run(entry)` carries out one. */
export function rowMenuItems(entries, run) {
  const items = [];
  let group = -1;
  for (const e of entries) {
    const at = GROUPS.findIndex((g) => g.has(e.key));
    if (at > group) {
      if (items.length) items.push({ separator: true });
      group = at;
    }
    items.push({ icon: ICONS[e.key], label: e.label, end: e.shortcut ?? undefined, state: e.state, danger: DANGER.has(e.key), hint: e.hint, onSelect: () => run(e) });
  }
  return items;
}

/**
 * Opens the menu of `item` at `anchor`: loading first, then the server's
 * items. ctx: { api, refused, words }; `run(entry)` carries out an item;
 * `onClose()`. Returns the popover handle, or null when the load failed.
 */
export async function openRowMenu(anchor, item, { api, refused, words }, { run, onClose }) {
  const pop = openPopover(anchor, loadingBlock({ label: words.loading.loading, lines: [60, 45, 52] }), { role: "presentation", onClose });
  let answer;
  try {
    answer = await taskView(api, "task", item.task_id, { menu: "1" });
  } catch (err) {
    pop.close(true);
    refused(words.acts.open, err);
    return null;
  }
  // Closed meanwhile (another menu opened, Escape): nothing to draw into.
  if (!pop.element.parentNode) return null;
  const items = rowMenuItems(answer.menu, run);
  const list = menu({ label: item.title, items, done: () => pop.close(true) });
  // A hint under its item (Stop series: "Asks first."); a grey item's reason is the kit's.
  const buttons = [...list.querySelectorAll(".mi")];
  items.filter((x) => !x.separator).forEach((x, i) => {
    if (x.hint && buttons[i]) buttons[i].append(h("span", { class: "r" }, x.hint));
  });
  pop.element.replaceChildren(...[list, item.action_note ? h("p", { class: "mnote" }, item.action_note) : null].filter(Boolean));
  buttons[0]?.focus();
  return pop;
}
