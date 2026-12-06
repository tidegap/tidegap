// The page's keys (design.md "Shortcuts dialog"). Every key names an action;
// the shell carries out its own (views, search, the shortcuts dialog, close),
// the open view the rest, by the same name its buttons use, so a key and its
// button take one path. Keys never act inside a field, except ⌘↵ and Escape.
// `r` stays an alias of Move for one version.

import { button, h, kbd } from "./kit.js";

/** A key (with ⌘ or Ctrl as `Mod+`) and the action it names. */
export const KEYMAP = {
  j: "next",
  k: "previous",
  Enter: "open",
  Escape: "close",
  1: "view-1",
  2: "view-2",
  3: "view-3",
  4: "view-4",
  "/": "search",
  f: "filter",
  ".": "menu",
  "?": "shortcuts",
  n: "runNow",
  m: "move",
  r: "move",
  c: "cancel",
  C: "stopSeries",
  u: "read",
  Backspace: "dismiss",
  R: "reply",
  "Mod+Enter": "send",
  "Mod+z": "undo",
};

/** The only keys that act while a field has focus. */
const IN_FIELD = new Set(["send", "close"]);
/** Elements whose own keys win: Enter presses a button or follows a link. */
const OWN_ENTER = new Set(["a", "button", "summary", "select"]);

/** True when `el` takes typing: an input, a text area, a select or an editable element. */
export function isField(el) {
  const tag = el?.tagName?.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || el?.isContentEditable === true;
}

/** Actions a held key may repeat: moving the selection. Any other act runs once per press. */
const REPEATS = new Set(["next", "previous"]);

/**
 * The action a keydown names, or null. A letter is read by its Shift, so
 * Caps Lock does not turn `c` into ⇧C; ⇧⌘Z (redo) is not ⌘Z; a key that
 * composes text (an input method) is not a key of the page.
 */
export function actionOf(e) {
  if (e.altKey || e.isComposing) return null;
  const mod = e.metaKey || e.ctrlKey;
  const letter = e.key.length === 1 && e.key.toLowerCase() !== e.key.toUpperCase();
  const typed = letter ? (e.shiftKey ? e.key.toUpperCase() : e.key.toLowerCase()) : e.key;
  if (mod && e.shiftKey && letter) return null;
  const key = mod ? `Mod+${letter ? typed.toLowerCase() : typed}` : typed;
  const action = Object.hasOwn(KEYMAP, key) ? KEYMAP[key] : null;
  if (!action) return null;
  if (e.repeat && !REPEATS.has(action)) return null;
  const tag = e.target?.tagName?.toLowerCase();
  if (isField(e.target) && !IN_FIELD.has(action)) return null;
  if (action === "open" && OWN_ENTER.has(tag)) return null;
  return action;
}

/**
 * Listens for keys on `doc`. `shell(action)` carries out the shell's own and
 * returns true; otherwise `view(action)` tries the open view's. A key that
 * was carried out does not reach the browser.
 */
export function bindKeys(doc, { shell, view }) {
  const onKey = (e) => {
    if (e.defaultPrevented) return;
    const action = actionOf(e);
    if (!action) return;
    if (shell(action, e) || view(action, e)) e.preventDefault();
  };
  doc.addEventListener("keydown", onKey);
  return () => doc.removeEventListener("keydown", onKey);
}

/** The keys of the shortcuts dialog, in its two columns, each with the word it carries. */
const MOVE_AROUND = [
  [["j", "k"], "rows"],
  [["↵"], "open"],
  [["1", "–", "4"], "views"],
  [["/"], "search"],
  [["."], "menu"],
  [["?"], "list"],
];
const SELECTED = [
  [["n"], "runNow"],
  [["m"], "move"],
  [["c"], "cancel"],
  [["u"], "read"],
  [["R"], "reply"],
  [["⌘Z"], "undo"],
];

function keyLine([keys, word], words) {
  return h(
    "li",
    {},
    keys.map((k) => (k === "–" ? k : kbd(k))),
    " ",
    words[word],
  );
}

/** The shortcuts dialog's content, from the word list. */
export function shortcutsContent(words, { onClose, titleId }) {
  const w = words.shortcuts;
  return [
    h("h3", { id: titleId }, w.title),
    h(
      "div",
      { class: "kcols" },
      h("div", {}, h("h4", {}, w.moveAround), h("ul", { class: "keys" }, MOVE_AROUND.map((l) => keyLine(l, w)))),
      h("div", {}, h("h4", {}, w.selectedTask), h("ul", { class: "keys" }, SELECTED.map((l) => keyLine(l, w)))),
    ),
    h("p", { class: "hint" }, w.footer),
    h("div", { class: "dft" }, button({ label: words.acts.close, size: "lg", onClick: onClose })),
  ];
}
