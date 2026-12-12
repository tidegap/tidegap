// The reply box at the end of a conversation (design.md "Task pane"; mockups
// `task-reply`, `narrow`): one text field, the server's note under it ("Same
// model, with this conversation. Starts within 5 minutes."), and Send with
// its key, ⌘↵. Its state is the server's `reply` action state: not allowed,
// the field and Send are grey with the reason. What the person typed is kept
// per task while the page is open, across other tasks and every read of the
// pane, in memory only: never in storage a later session could read, so a
// reload drops it (by design: the page keeps nothing a later session could
// read). A reply the server refuses keeps its text. One send per task at a
// time, across panes: the field is read-only while it is on its way.

import { actionButton, h, kbd, textarea } from "./kit.js";

/** What the person typed, by task id: this page's memory only. */
const DRAFTS = new Map();
/** The tasks whose reply is on its way: a second Send (⌘↵ held, the pane left and opened again) waits for it. */
const SENDING = new Set();

/** True when the person typed a reply to `taskId` that is not sent yet: its box opens with it. */
export function hasDraft(taskId) {
  return DRAFTS.has(taskId);
}

/**
 * The box of `reply` ({placeholder, note, send, key, state}) for task
 * `taskId`. `onSend(text)` sends it and resolves true when the server took
 * it. Returns { element, update(reply), focus(), sendIfFocused() }.
 */
export function replyBox(reply, { taskId, onSend }) {
  let current = reply;
  let busy = false;
  const field = textarea({ value: DRAFTS.get(taskId) ?? "", attrs: { rows: "3" } });
  field.addEventListener("input", () => {
    if (field.value) DRAFTS.set(taskId, field.value);
    else DRAFTS.delete(taskId);
  });
  const foot = h("div", { class: "ft" });
  const element = h("div", { class: "reply" }, field, foot);

  function draw() {
    const state = current.state;
    field.setAttribute("placeholder", current.placeholder);
    field.setAttribute("aria-label", current.placeholder);
    if (state.allowed) field.removeAttribute("disabled");
    else field.setAttribute("disabled", "");
    const send = actionButton(state, { label: [current.send, kbd(current.key)], kind: "primary", size: "sm", icon: "send", reasonAt: "beside", onClick: () => void sendNow() });
    foot.replaceChildren(...[h("span", { class: "rn" }, current.note), state.allowed && state.note ? h("span", { class: "rn" }, state.note) : null, h("span", { class: "sp" }), send].filter(Boolean));
  }

  /** Sends what is typed, once at a time; the server's refusal leaves the text as it was. */
  async function sendNow() {
    if (busy || SENDING.has(taskId) || !current.state.allowed) return;
    const text = field.value;
    // Nothing typed: nothing to send; the focus stays in the field.
    if (!text.trim()) return field.focus();
    busy = true;
    SENDING.add(taskId);
    field.readOnly = true;
    element.setAttribute("aria-busy", "true");
    let took = false;
    try {
      took = await onSend(text);
    } finally {
      busy = false;
      SENDING.delete(taskId);
      field.readOnly = false;
      element.removeAttribute("aria-busy");
    }
    if (!took) return;
    // Taken: this text is the new task's prompt now.
    if (DRAFTS.get(taskId) === text) DRAFTS.delete(taskId);
    field.value = DRAFTS.get(taskId) ?? "";
  }

  draw();
  return {
    element,
    /** A newer answer's reply: its words and state; the text typed stays. */
    update(next) {
      current = next;
      draw();
    },
    focus() {
      if (current.state.allowed) field.focus();
    },
    /** ⌘↵: sends when the focus is in the box. */
    sendIfFocused() {
      if (element.contains(globalThis.document?.activeElement)) void sendNow();
    },
  };
}
