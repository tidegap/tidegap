// Undo for Cancel and Move (design.md "Toasts"; spec "Action states"): the
// page holds the act for 5 seconds and sends nothing until the bar ends.
// The toast says the server's `line` with Undo; Undo (or ⌘Z, the last act
// held) drops the act and says the server's `kept`. When the bar ends the
// act is sent as the server wrote it (`send`: method, path, body). A page
// that closes or reloads inside the window sends what it holds, with a
// keepalive request, so a closed tab never drops an act the person made.

import { request } from "./api.js";

/** How long an act is held before it is sent (the design's 5 seconds). */
export const UNDO_MS = 5000;

/**
 * The page's held acts. `toasts` shows the bar; `words` the word list
 * (`acts.undo`); `send(req)` posts one request (the API client's);
 * `win` the window whose `pagehide` sends what is held.
 */
export function createUndo({ toasts, words, send, win = globalThis, now = () => Date.now() }) {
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
    const entry = { ...act, sent: false };
    entry.toast = toasts.show({
      text: act.line,
      undo: {
        label: words.acts.undo,
        total: UNDO_MS,
        deadline: now() + UNDO_MS,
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

  /** The page goes away inside a window: every held act is sent now, with keepalive. */
  function flush() {
    for (const entry of [...held]) {
      entry.sent = true;
      finish(entry);
      const { method, path, body } = entry.send;
      void request(path, { method, body: body === undefined ? undefined : JSON.stringify(body), keepalive: true }).catch(() => {});
    }
  }

  win.addEventListener?.("pagehide", flush);

  return {
    hold,
    undoLast,
    flush,
    /** True while an act on task `id` is held. */
    holds: (id) => held.find((e) => e.id === id) ?? null,
  };
}
