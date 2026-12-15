// A task row's acts, shared by the Agenda and the Timeline: the row menu,
// one act as its server state says (its reason, its question, the write and
// one read), Move, Cancel and Move held 5 seconds in the page's one store
// (undo.js), the held row's look and its "Undo in 4 s" clock, and the keys.
// The screen keeps what differs: its rows, its pane, its reads, its menu
// state and what a closed popover lets run.

import { BOOT_WORDS, fill } from "./boot-words.js";
import { announce, confirmDialog, h, tag } from "./kit.js";
import { openMove } from "./move.js";
import { ACT_POSTS, DANGER_ACTS, KEY_ACTS, actLabel } from "./row.js";
import { openRowMenu } from "./row-menu.js";
import { routeHash } from "./shell.js";
import { openReplyOn } from "./task-pane.js";
import { pageUndo } from "./undo.js";

/**
 * The acts of one screen's task rows. `host`: `{root, words, ctx, left(),
 * rows(), selectedRow(), focusRow(el), openTask(item, el), run(item, key,
 * state, opts)` (the screen's run: its own opens, then `acts.run`), `load()`,
 * `wrote()` (an own write: its event is not news), `menu` `{get(), set(h)}`,
 * `popoverClosed(handle)`, `connectClaude()` (Move's "Connect it")`}`.
 */
export function taskActs(host) {
  const { root, words, ctx } = host;
  /** The page's second clock for held rows ("Undo in 4 s"). */
  let ticker = null;

  /** The page's one store of held acts (undo.js), which the task pane holds its acts in too. */
  function store() {
    return pageUndo({ toasts: ctx.toasts, words, send: (req) => ctx.api.post(req.path, req.body) });
  }

  /** True when an act on `item` is held: no second act until it is sent or undone (the row says which, with its count). */
  function heldNow(item) {
    const held = store()?.holds(item.task_id);
    if (!held) return false;
    announce(held.kind === "cancel" ? words.held.cancelling : words.held.moving);
    return true;
  }

  /** Puts focus back on the row of `id` (redrawn meanwhile), else the list. */
  function refocus(id) {
    const el = host.rows().find((r) => r.getAttribute("data-id") === id);
    if (el) host.focusRow(el);
  }

  async function openMenuFor(item, anchor) {
    const el = anchor.closest?.(".row") ?? host.selectedRow();
    if (el) host.focusRow(el);
    // The menu is read from Tidegap when it opens: without the link it cannot be.
    if (ctx.offline()) return ctx.toasts?.show({ text: BOOT_WORDS.offline_reason });
    if (heldNow(item)) return;
    host.menu.set(null);
    const handle = await openRowMenu(anchor, item, { api: ctx.api, refused: ctx.refused, words }, {
      run: (entry) => menuAct(item, entry, el),
      onClose: () => host.popoverClosed(handle),
    });
    if (handle?.open) host.menu.set(handle);
  }

  /** One item of the row menu, by its key. */
  async function menuAct(item, entry, el) {
    if (entry.key === "open") return host.openTask(item, el);
    if (entry.copy !== undefined) {
      // The server's text exactly, nothing added; "Copied." only when it was.
      try {
        await globalThis.navigator.clipboard.writeText(entry.copy);
      } catch (err) {
        return ctx.refused(entry.label, err);
      }
      return ctx.toasts?.show({ text: BOOT_WORDS.copied });
    }
    if (entry.key === "open_job") return ctx.go(routeHash({ view: "jobs", pane: { kind: "job", id: entry.job_id ?? item.job_id } }));
    if (entry.key === "run_job_now") return post(item, entry.label, `/api/jobs/${encodeURIComponent(entry.job_id)}/run-now`, undefined, entry.state);
    return host.run(item, entry.key, entry.state, { anchor: el?.querySelector(".more") ?? el });
  }

  /**
   * Carries out one act of `item` by its action key, as its server state
   * says: not allowed, its reason (the button is grey; a key or a menu item
   * says it); a question, the server's words first; then the write, and one
   * read. Reply opens the task's pane; Move its choices at the row.
   */
  async function run(item, key, state, { anchor } = {}) {
    if (!state) return;
    if (heldNow(item)) return;
    if (!state.allowed) return ctx.toasts?.show({ text: state.reason });
    if (ctx.offline()) return ctx.toasts?.show({ text: BOOT_WORDS.offline_reason });
    // The pane opens with its reply box focused (design scenario 5).
    if (key === "reply") {
      openReplyOn(item.task_id);
      return host.openTask(item, host.selectedRow());
    }
    if (key === "later" || key === "reschedule") return move(item, anchor);
    const req = ACT_POSTS[key];
    if (!req) return;
    const path = `/api/tasks/${encodeURIComponent(item.task_id)}/${req.path}`;
    // A Cancel the server undoes is held 5 seconds and sent as "only if it still waits".
    if (key === "cancel" && state.undo && !state.confirm) return holdAct(item, { ...state.undo, send: { method: "POST", path, body: { waiting: true } } }, "cancel");
    if (state.confirm && !(await confirmDialog(state.confirm, { danger: DANGER_ACTS.has(key) })).go) return refocus(item.task_id);
    await post(item, actLabel(words, key), path, req.body, state);
  }

  /** Sends one act now, then one read; focus comes back to the row. */
  async function post(item, label, path, body, state = { allowed: true }) {
    if (!state.allowed) return ctx.toasts?.show({ text: state.reason });
    try {
      await ctx.api.post(path, body);
      host.wrote();
    } catch (err) {
      ctx.refused(label, err);
    }
    await host.load();
    refocus(item.task_id);
  }

  /** Move at the row: the server's choices; a choice is held 5 seconds, then sent as the server wrote it. */
  async function move(item, anchor) {
    const el = host.rows().find((r) => r.getAttribute("data-id") === item.task_id);
    const at = anchor ?? [...(el?.querySelectorAll(".ac .btn") ?? [])].find((b) => b.textContent === words.acts.move) ?? el?.querySelector(".more") ?? el;
    if (!at) return;
    host.menu.get()?.close(false);
    let handle = null;
    handle = await openMove(at, item.task_id, { api: ctx.api, refused: ctx.refused, words, label: words.acts.move }, {
      onChoose: (choice) => holdAct(item, choice, "move"),
      // "Connect it" under a preset the Claude limit holds: the sidebar's limit control opens its panel.
      onAct: (act) => act.key === "connect_claude_code" && host.connectClaude(),
      onClose: () => host.popoverClosed(handle),
    });
    if (handle?.open) host.menu.set(handle);
  }

  /**
   * Holds an act for 5 seconds with the server's undo words; the row shows
   * its after-state meanwhile. Undo (or ⌘Z) puts the row back; when the bar
   * ends the act is sent, and a refusal (the task started meanwhile) is the
   * server's sentence in a refusal toast.
   */
  function holdAct(item, u, kind) {
    const label = kind === "cancel" ? words.acts.cancel : words.acts.move;
    // What follows is drawn by whoever watches the store then; the refusal's toast is the holder's.
    const entry = store().hold({ id: item.task_id, kind, line: u.line, kept: u.kept, send: u.send, onRefused: (err) => ctx.refused(label, err) });
    if (entry) refocus(item.task_id);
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

  /** The held rows' counts, once a second while any is shown. */
  function tick() {
    clearTimeout(ticker);
    ticker = null;
    const counts = [...root.querySelectorAll(".row .hc")];
    if (!counts.length || host.left()) return;
    let wait = 1000;
    for (const c of counts) {
      const deadline = Number(c.getAttribute("data-deadline"));
      c.replaceChildren(countWords(deadline));
      // The next whole second of this count, as the toast's own count does.
      const rest = deadline - Date.now();
      if (rest > 0) wait = Math.min(wait, rest % 1000 || 1000);
    }
    ticker = setTimeout(tick, wait);
  }

  /** A key on a row: the first of its action keys the row has a state for. */
  function keyAct(item, action) {
    const states = { ...Object.fromEntries((item.acts ?? []).map((x) => [x.key, x.state])), ...item.action_states };
    // `u` marks a read task unread: the server's states carry the one read state for both ways.
    if (action === "read") {
      const key = item.unread ? "markRead" : "markUnread";
      const state = states[key] ?? states.markRead;
      if (state) void host.run(item, key, state);
      return;
    }
    const key = KEY_ACTS[action].find((k) => states[k]);
    if (key) void host.run(item, key, states[key]);
  }

  /** The clock stops when the screen leaves. */
  function stop() {
    clearTimeout(ticker);
    ticker = null;
  }

  return { store, heldNow, refocus, openMenuFor, menuAct, run, post, move, holdAct, heldLook, tick, keyAct, stop };
}
