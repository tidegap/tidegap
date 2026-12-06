/**
 * The new page's rows and row menu (ui/next/row.js, row-menu.js): each row
 * kind draws the server's words and acts; the menu lists every act of a task
 * with its state, key and reason, and the server's note; right-click, the
 * row's ⋯ and `.` open the same menu. The Agenda's style sheets name tokens,
 * never values.
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { WORDS } from "../src/ui/views/words.js";
import { BUCKET, COMMAND, dayAnswer, FAILED, JOB_RUN_FAILED, RESULT, RUNNING, SERIES } from "./fixtures/agenda-answers.js";
import { doc, FakeEl, installNextDom, texts } from "./fixtures/next-dom.js";

installNextDom();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const rowMod = (await import("../ui/next/row.js")) as Any;
const menuMod = (await import("../ui/next/row-menu.js")) as Any;
const agenda = (await import("../ui/next/agenda.js")) as Any;

const flush = async (n = 8) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};
const next = resolve(dirname(fileURLToPath(import.meta.url)), "..", "ui", "next");

function draw(item: Any, opts: Any = {}) {
  const calls: Any[] = [];
  const el = rowMod.itemRow(item, {
    where: "items",
    layout: "list",
    words: WORDS,
    onAct: (a: Any) => calls.push(["act", a.key]),
    onMenu: (anchor: Any) => calls.push(["menu", anchor.classList.contains("more")]),
    onOpen: () => calls.push(["open"]),
    ...opts,
  });
  doc.body.append(el);
  return { el, calls };
}

/** A menu's items: label, key, disabled, reason. */
function menuLines(pop: FakeEl) {
  return pop.querySelectorAll(".mi").map((mi) => {
    const parts = mi.children.slice(1).map((c) => c.textContent);
    return [parts[0], parts[1] || null, mi.getAttribute("aria-disabled") === "true", parts[2] ?? null];
  });
}

const handlers = { run: () => {}, open: () => {}, copyTitle: () => {} };

describe("rows", () => {
  it("a failure in Needs you: its mark, time, title, tags, line in the failure tone, the acts and ⋯", () => {
    const { el } = draw(FAILED, { where: "failed", layout: "acts" });
    expect(el.querySelector(".si")!.classList.contains("f")).toBe(true);
    expect(texts(el)).toEqual(["07:36", "Summarize the unread review comments", "Failed", FAILED.line, "Retry", "Dismiss"]);
    expect(el.querySelector(".pv")!.classList.contains("er")).toBe(true);
    expect(el.querySelector(".more")!.getAttribute("aria-label")).toBe(WORDS.shortcuts.menu);
  });

  it("an unread result leads with the dot and reads bold", () => {
    const { el } = draw(RESULT, { where: "results", layout: "acts" });
    expect(el.querySelector(".ud")).not.toBeNull();
    expect(el.classList.contains("unr")).toBe(true);
  });

  it("a waiting row in a day: meta at rest and the acts beside it; a grey act keeps its reason", () => {
    const { el } = draw(SERIES);
    expect(texts(el.querySelector(".re .rm")!)).toEqual(["by 23:59 · Anthropic"]);
    expect(texts(el.querySelector(".re .ac")!)).toEqual(["Run now", "Tasks cannot run now", "Move…"]);
    expect(el.querySelector(".tag.ln")!.textContent).toBe("Repeats daily");
    expect(el.querySelector(".chip.b1")!.textContent).toBe("very clean");
  });

  it("a running row: spinner, meta, then Cancel as a word", () => {
    const { el } = draw(RUNNING, { layout: "running" });
    expect(el.querySelector(".spin")).not.toBeNull();
    expect(texts(el.querySelector(".rm")!)).toEqual(["Claude Code · site", "Cancel"]);
  });

  it("a bucket: its count words and Show; a press on it shows it", () => {
    const { el, calls } = draw(BUCKET);
    expect(texts(el)).toEqual(["21:00", "10 tasks at 21:00", " · ", BUCKET.line, "very clean", "Show 10"]);
    el.click();
    expect(calls).toEqual([["act", "show"]]);
  });

  it("a press on the row opens it; on a button it is the button's", () => {
    const { el, calls } = draw(FAILED, { where: "failed", layout: "acts" });
    el.click();
    el.querySelectorAll("button").find((b: Any) => b.textContent === "Retry")!.click();
    expect(calls).toEqual([["open"], ["act", "retry"]]);
  });

  it("right-click and ⋯ open the menu at the ⋯ button (the touch path)", () => {
    const { el, calls } = draw(FAILED, { where: "failed", layout: "acts" });
    const e = el.fire("contextmenu");
    el.querySelector(".more")!.click();
    expect(e.defaultPrevented).toBe(true);
    expect(calls).toEqual([
      ["menu", true],
      ["menu", true],
    ]);
  });
});

describe("the row menu", () => {
  it("a waiting task in a series while tasks cannot run: Run now grey with the reason; Cancel and Stop series in red", () => {
    const anchor = new FakeEl("button");
    doc.body.append(anchor);
    const pop = menuMod.openRowMenu(anchor, SERIES, WORDS, handlers);
    expect(menuLines(pop.element)).toEqual([
      ["Open", "↵", false, null],
      ["Run now", "n", true, "Tasks cannot run now"],
      ["Move…", "m", false, null],
      ["Copy title", null, false, null],
      ["Cancel", "c", false, null],
      ["Stop series…", "⇧C", false, null],
    ]);
    expect(pop.element.querySelectorAll(".mi.dg").map((m: Any) => m.textContent)).toEqual(["Cancelc", "Stop series…⇧C"]);
    pop.close(false);
  });

  it("a failed run of a job: Open job, Mark read, Dismiss, and the server's note", () => {
    const anchor = new FakeEl("button");
    doc.body.append(anchor);
    const pop = menuMod.openRowMenu(anchor, JOB_RUN_FAILED, WORDS, handlers);
    expect(menuLines(pop.element).map((l) => l[0])).toEqual(["Open", "Open job", "Copy title", "Mark read", "Dismiss"]);
    expect(pop.element.querySelector(".mnote")!.textContent).toBe(JOB_RUN_FAILED.action_note);
    pop.close(false);
  });

  it("a waiting command task: no Move, Run now or Reply, and the note says why", () => {
    const anchor = new FakeEl("button");
    doc.body.append(anchor);
    const pop = menuMod.openRowMenu(anchor, COMMAND, WORDS, handlers);
    expect(menuLines(pop.element).map((l) => l[0])).toEqual(["Open", "Copy title", "Cancel"]);
    expect(pop.element.querySelector(".mnote")!.textContent).toBe(COMMAND.action_note);
    pop.close(false);
  });

  it("an item runs the act by its key and state; a grey item does nothing", () => {
    const ran: Any[] = [];
    const anchor = new FakeEl("button");
    doc.body.append(anchor);
    const pop = menuMod.openRowMenu(anchor, SERIES, WORDS, { ...handlers, run: (k: string, s: Any) => ran.push([k, s.allowed]) });
    const items = pop.element.querySelectorAll(".mi");
    items[1]!.click();
    items[2]!.click();
    expect(ran).toEqual([["later", true]]);
  });

  it("`.` on the selected row and right-click on it open the same menu", async () => {
    const root = new FakeEl("div");
    doc.body.append(root);
    const ctx = { route: { view: "agenda", pane: null }, go: () => {}, offline: () => false, refused: () => {}, toasts: { show: () => {} }, setHeader: () => {}, api: { view: async () => dayAnswer(), post: async () => ({}) } };
    const handle = agenda.render(root, WORDS, ctx);
    await flush();
    handle.actions.next();
    handle.actions.menu();
    const byKey = menuLines(doc.body.querySelector(".pop")!);
    doc.body.querySelector(".pop")!.fire("keydown", { key: "Escape" });
    root.querySelector(".row[tabindex]")!.fire("contextmenu");
    expect(menuLines(doc.body.querySelector(".pop")!)).toEqual(byKey);
    expect(byKey.map((l) => l[0])).toEqual(["Open", "Retry", "Copy title", "Mark read", "Dismiss"]);
  });
});

describe("style sheets", () => {
  it("agenda.css and rows.css name tokens, never colours or lengths", () => {
    for (const name of ["agenda.css", "rows.css"]) {
      const css = readFileSync(join(next, name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^@media[^{]*\{/gm, "");
      expect([name, css.match(/#[0-9a-f]{3,8}\b|\b(rgba?|hsla?)\(/gi) ?? []]).toEqual([name, []]);
      expect([name, (css.match(/(?<![\w-])-?\d*\.?\d+(px|em|rem)\b/g) ?? []).filter((v) => !/^-?1px$/.test(v))]).toEqual([name, []]);
      expect(css).not.toMatch(/data-theme|prefers-color-scheme/);
    }
  });
});
