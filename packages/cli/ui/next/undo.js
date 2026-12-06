// Undo for Cancel and Move (design.md "Toasts"; spec "Action states"): the
// page holds the act for 5 seconds and sends nothing until the bar ends.
// The toast says the server's `line` with Undo; Undo (or ⌘Z, the last act
// held) drops the act and says the server's `kept`. When the bar ends the
// act is sent as the server wrote it (`send`: method, path, body). A page
// that closes or reloads inside the window sends what it holds, with a
// keepalive request, so a closed tab never drops an act the person made;
// the token goes in its header as on every request (a keepalive fetch, not
// a beacon, so no token in a URL). One act per task at a time: a second act
// on a task whose act is held is refused here (`hold` returns null).

import { request } from "./api.js";

/** How long an act is held before it is sent (the design's 5 seconds). */
export const UNDO_MS = 5000;

/**
 * The page's held acts. `toasts` shows the bar; `words` the word list
 * (`acts.undo`, `held.left`); `send(req)` posts one request (the API
 * client's); `win` the window whose `pagehide` sends what is held;
 * `onRestore()` runs when the page comes back from the back-forward cache
 * (what was held went out at `pagehide`: the view reads it again).
 */
export function createUndo({ toasts, words, send, win = globalThis, now = () => Date.now(), onRestore }) {
  /** The acts held now, oldest first: { id, req, toast, timer, done(result) }. */
  const held = [];

  function finish(entry) {
    const at = held.indexOf(entry);
    if (at >= 0) held.splice(at, 1);
  }

  /**
   * Holds one act. `act`: { id (the task), line, kept, send: {method, path,
   * body}, onUndo(), onSent(answer), onRefused(err) }. Returns the entry.
   */
  function hold(act) {
    if (holds(act.id)) return null;
    const entry = { ...act, sent: false, deadline: now() + UNDO_MS };
    entry.toast = toasts.show({
      text: act.line,
      undo: {
        label: words.acts.undo,
        left: words.held?.left,
        total: UNDO_MS,
        deadline: entry.deadline,
        onUndo: () => drop(entry),
        onExpire: () => void fire(entry),
      },
    });
    held.push(entry);
    return entry;
  }

  /** Undo: the act is not sent; the server's `kept` says so. */
  function drop(entry) {
    if (entry.sent || !held.includes(entry)) return;
    finish(entry);
    entry.toast?.dismiss();
    toasts.show({ text: entry.kept });
    entry.onUndo?.();
  }

  /** The bar ended: send the act as the server wrote it. */
  async function fire(entry) {
    // Undone, or already sent (the page went away): nothing to send.
    if (entry.sent || !held.includes(entry)) return;
    entry.sent = true;
    finish(entry);
    try {
      const answer = await send(entry.send);
      entry.onSent?.(answer);
    } catch (err) {
      entry.onRefused?.(err);
    }
  }

  /** ⌘Z: undoes the last act still held; false when none is. */
  function undoLast() {
    const last = held.at(-1);
    if (!last) return false;
    drop(last);
    return true;
  }

  /** The page goes away inside a window: every held act is sent now, with keepalive; its toast goes, since Undo can no longer stop it. */
  function flush() {
    for (const entry of [...held]) {
      entry.sent = true;
      finish(entry);
      entry.toast?.dismiss();
      const { method, path, body } = entry.send;
      void request(path, { method, body: body === undefined ? undefined : JSON.stringify(body), keepalive: true }).catch(() => {});
    }
  }

  /** The held act on task `id`, or null. */
  function holds(id) {
    return held.find((e) => e.id === id) ?? null;
  }

  win.addEventListener?.("pagehide", flush);
  // Back from the back-forward cache: nothing is held any more (pagehide sent it), and nothing is sent again.
  win.addEventListener?.("pageshow", (e) => {
    if (e?.persisted) onRestore?.();
  });

  return { hold, undoLast, flush, holds };
}
