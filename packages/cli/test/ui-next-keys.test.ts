/**
 * The new page's keys (ui/next/keys.js): every key design.md lists names an
 * action, keys stay out of fields (but ⌘↵ and Escape), Enter on a button is
 * the button's, the shell's own actions go first and the rest reach the
 * open view by name, and the shortcuts dialog draws from the word list.
 */

import { describe, expect, it, vi } from "vitest";

import { WORDS } from "../src/ui/views/words.js";
import { doc, FakeEl, installNextDom, texts } from "./fixtures/next-dom.js";

installNextDom();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const keys = (await import("../ui/next/keys.js")) as any;

const press = (key: string, init: Record<string, unknown> = {}, target: FakeEl = doc.body) => ({ key, target, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...init });

describe("the key map", () => {
  it("names the design's actions; r stays an alias of Move", () => {
    const map: Record<string, string> = {
      j: "next",
      k: "previous",
      Enter: "open",
      Escape: "close",
      "1": "view-1",
      "4": "view-4",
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
    };
    const shifted = (key: string) => key.length === 1 && key !== key.toLowerCase();
    for (const [key, action] of Object.entries(map)) expect([key, keys.actionOf(press(key, { shiftKey: shifted(key) }))]).toEqual([key, action]);
    expect(keys.actionOf(press("Enter", { metaKey: true }))).toBe("send");
    expect(keys.actionOf(press("z", { metaKey: true }))).toBe("undo");
    expect(keys.actionOf(press("z", { ctrlKey: true }))).toBe("undo");
    expect(keys.actionOf(press("Z", { metaKey: true }))).toBe("undo");
  });

  it("reads a letter by its Shift, runs an act once per press, and leaves redo and composing alone", () => {
    // Caps Lock: the browser sends "C" and "R" without Shift; they are c and r.
    expect(keys.actionOf(press("C"))).toBe("cancel");
    expect(keys.actionOf(press("R"))).toBe("move");
    expect(keys.actionOf(press("c", { shiftKey: true }))).toBe("stopSeries");
    // A held key repeats moving the selection, never an act.
    expect(keys.actionOf(press("j", { repeat: true }))).toBe("next");
    expect(keys.actionOf(press("n", { repeat: true }))).toBeNull();
    expect(keys.actionOf(press("z", { metaKey: true, repeat: true }))).toBeNull();
    // ⇧⌘Z is redo, not undo.
    expect(keys.actionOf(press("z", { metaKey: true, shiftKey: true }))).toBeNull();
    expect(keys.actionOf(press("Escape", { isComposing: true }))).toBeNull();
  });

  it("leaves the browser's own shortcuts and unknown keys alone", () => {
    expect(keys.actionOf(press("r", { metaKey: true }))).toBeNull();
    expect(keys.actionOf(press("j", { altKey: true }))).toBeNull();
    expect(keys.actionOf(press("x"))).toBeNull();
  });

  it("inside a field only ⌘↵ and Escape act", () => {
    for (const tag of ["input", "textarea", "select"]) {
      const field = new FakeEl(tag);
      expect(keys.actionOf(press("j", {}, field))).toBeNull();
      expect(keys.actionOf(press("?", {}, field))).toBeNull();
      expect(keys.actionOf(press("Enter", {}, field))).toBeNull();
      expect(keys.actionOf(press("Escape", {}, field))).toBe("close");
      expect(keys.actionOf(press("Enter", { metaKey: true }, field))).toBe("send");
    }
    const editable = new FakeEl("div");
    editable.isContentEditable = true;
    expect(keys.actionOf(press("n", {}, editable))).toBeNull();
  });

  it("Enter on a button, a link or a summary is that element's", () => {
    for (const tag of ["button", "a", "summary"]) expect(keys.actionOf(press("Enter", {}, new FakeEl(tag)))).toBeNull();
    expect(keys.actionOf(press("Enter", {}, new FakeEl("div")))).toBe("open");
  });
});

describe("dispatch", () => {
  it("the shell's own actions first, then the open view's by the name its buttons use", () => {
    const shell = vi.fn((a: string) => a === "search");
    const view = vi.fn((a: string) => a === "runNow");
    const off = keys.bindKeys(doc, { shell, view });
    expect(doc.key("/").defaultPrevented).toBe(true);
    expect(view).not.toHaveBeenCalled();
    expect(doc.key("n").defaultPrevented).toBe(true);
    expect(view).toHaveBeenLastCalledWith("runNow", expect.anything());
    // A key nobody carries out reaches the browser.
    expect(doc.key("m").defaultPrevented).toBe(false);
    off();
    shell.mockClear();
    doc.key("/");
    expect(shell).not.toHaveBeenCalled();
  });

  it("a key already handled (a dialog's Escape) is not handled twice", () => {
    const shell = vi.fn(() => true);
    keys.bindKeys(doc, { shell, view: vi.fn() });
    doc.addEventListener("keydown", (e) => e.preventDefault());
    const first = new FakeEl("div");
    first.addEventListener("keydown", (e) => e.preventDefault());
    doc.body.append(first);
    first.focus();
    doc.key("Escape");
    expect(shell).not.toHaveBeenCalled();
  });
});

describe("the shortcuts dialog", () => {
  it("draws two columns of keys with the word list's words, the note and Close", () => {
    const onClose = vi.fn();
    const box = new FakeEl("div");
    box.append(...keys.shortcutsContent(WORDS, { onClose, titleId: "t" }));
    const t = texts(box);
    const s = WORDS.shortcuts;
    expect(t[0]).toBe(s.title);
    expect(t).toEqual(expect.arrayContaining([s.moveAround, s.selectedTask, s.footer, WORDS.acts.close]));
    // Each line is the server's parts in order: key caps as caps, words as words.
    const lines = box.querySelectorAll("ul.keys li");
    const want = [...s.lines.moveAround, ...s.lines.selectedTask];
    expect(lines.map((li) => li.childNodes.map((n) => ((n as FakeEl).tagName === "kbd" ? { key: n.textContent } : { text: n.textContent })))).toEqual(want);
    const kbds = box.querySelectorAll("kbd").map((k) => k.textContent);
    expect(kbds).toEqual(["j", "k", "↵", "Esc", "1", "4", "/", "f", ".", "?", "n", "m", "c", "⇧C", "u", "⌫", "R", "⌘↵", "⌘Z"]);
    box.querySelector(".dft button")!.click();
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("the word list's key caps and the key map", () => {
  it("every bound key is a key cap in the shortcut lines and every key cap is bound; only the r alias is unlisted", () => {
    // A cap as the dialog draws it (Mac glyphs, design.md) → the key map's key (`Mod+` is ⌘ or Ctrl).
    const GLYPH: Record<string, string> = { "↵": "Enter", Esc: "Escape", "⇧C": "C", "⌫": "Backspace", "⌘↵": "Mod+Enter", "⌘Z": "Mod+z" };
    const caps = Object.values(WORDS.shortcuts.lines)
      .flat()
      .flatMap((line) => line.flatMap((part) => ("key" in part ? [part.key] : [])));
    const listed = new Set(caps.map((cap) => GLYPH[cap] ?? cap));
    // "1–4" draws the ends of the range.
    for (const between of ["2", "3"]) listed.add(between);
    const bound = new Set(Object.keys(keys.KEYMAP as Record<string, string>));
    bound.delete("r");
    expect([...listed].sort()).toEqual([...bound].sort());
  });
});
