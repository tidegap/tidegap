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


describe("rows", () => {
  it("a failure in Needs you: its mark, time, title, tags, line in the failure tone, the acts and ⋯", () => {
    const { el } = draw(FAILED, { where: "failed", layout: "acts" });
    expect(el.querySelector(".si")!.classList.contains("f")).toBe(true);
    // The status word after the title is for a screen reader (the lead mark is a picture), then the tag.
    expect(texts(el)).toEqual(["07:36", "Summarize the unread review comments", FAILED.state, "Failed", FAILED.line, "Retry", "Dismiss"]);
    expect(el.querySelector(".sr")!.textContent).toBe(FAILED.state);
    expect(el.querySelector(".pv")!.classList.contains("er")).toBe(true);
    expect(el.querySelector(".more")!.getAttribute("aria-label")).toBe(WORDS.shortcuts.menu);
  });

  it("a row is a list item named by its time, title and status word; its buttons say whose they are; only the selected row is a Tab stop", () => {
    const { el } = draw(FAILED, { where: "failed", layout: "acts" });
    expect(el.getAttribute("role")).toBe("listitem");
    const named = el.getAttribute("aria-labelledby")!.split(" ").map((id: string) => el.querySelector(`#${id}`)!.textContent);
    expect(named).toEqual(["07:36", "Summarize the unread review comments", FAILED.state]);
    const titleId = el.querySelector(".tt .x")!.getAttribute("id");
    const buttons = el.querySelectorAll("button");
    expect(buttons.length).toBeGreaterThan(0);
    for (const b of buttons as Any[]) {
      expect(b.getAttribute("aria-describedby")!.split(" ")).toContain(titleId);
      expect(b.getAttribute("tabindex")).toBe("-1");
    }
    expect(el.hasAttribute("aria-selected")).toBe(false);
    rowMod.markSelected(el, true);
    expect([el.getAttribute("aria-current"), el.getAttribute("tabindex"), buttons.every((b: Any) => b.getAttribute("tabindex") === "0")]).toEqual(["true", "0", true]);
    rowMod.markSelected(el, false);
    expect([el.hasAttribute("aria-current"), el.getAttribute("tabindex"), buttons.every((b: Any) => b.getAttribute("tabindex") === "-1")]).toEqual([false, "-1", true]);
  });

  it("while the link is lost every act is grey, with the reason once after them", () => {
    const { el } = draw(FAILED, { where: "failed", layout: "acts", off: "Changes are off until the link is back." });
    const acts = el.querySelectorAll(".ac .btn");
    expect(acts.map((b: Any) => [b.textContent, b.getAttribute("aria-disabled")])).toEqual([["Retry", "true"], ["Dismiss", "true"]]);
    const why = el.querySelectorAll(".ac .why");
    expect(why.map((w: Any) => w.textContent)).toEqual(["Changes are off until the link is back."]);
    expect(acts.every((b: Any) => b.getAttribute("aria-describedby")!.split(" ").includes(why[0]!.getAttribute("id")!))).toBe(true);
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

/** Menus as `GET /api/view/task/<id>?menu=1` answers them (the day scenario's three row kinds). */
const MENUS: Any = {
  series: [
    { key: "open", label: "Open", state: { allowed: true }, shortcut: "↵" },
    { key: "runNow", label: "Run now", state: { allowed: false, reason: "Tasks cannot run now: the background service is off." }, shortcut: "n" },
    { key: "later", label: "Move…", state: { allowed: true }, shortcut: "m" },
    { key: "copyTitle", label: "Copy title", state: { allowed: true }, shortcut: null, copy: "Check the weekly limit list" },
    { key: "cancel", label: "Cancel this run", state: { allowed: true, undo: { line: "Cancelled.", kept: "Kept." } }, shortcut: "c" },
    { key: "stopSeries", label: "Stop series…", state: { allowed: true, confirm: { title: "Stop this series?", body: "b", keep: "Keep", go: "Stop series" } }, shortcut: "⇧C", hint: "Asks first. Ends the daily repeat." },
  ],
  jobRun: [
    { key: "open", label: "Open", state: { allowed: true }, shortcut: "↵" },
    { key: "retry", label: "Retry", state: { allowed: false, reason: "The job retries its runs. Next try 05:42." }, shortcut: null },
    { key: "run_job_now", label: "Run the job now", state: { allowed: true }, shortcut: null, job_id: "job-1" },
    { key: "open_job", label: "Open job “Nightly report”", state: { allowed: true }, shortcut: null, job_id: "job-1" },
    { key: "markRead", label: "Mark read", state: { allowed: true }, shortcut: "u" },
    { key: "dismiss", label: "Dismiss", state: { allowed: true }, shortcut: "⌫" },
  ],
  command: [
    { key: "open", label: "Open", state: { allowed: true }, shortcut: "↵" },
    { key: "runNow", label: "Run now", state: { allowed: true }, shortcut: "n" },
    { key: "later", label: "Move…", state: { allowed: true }, shortcut: "m" },
    { key: "copyCommand", label: "Copy command", state: { allowed: true }, shortcut: null, copy: "make index" },
    { key: "cancel", label: "Cancel", state: { allowed: true }, shortcut: "c" },
  ],
};

/** Opens a menu with the server's answer `menu` (or a failure); returns the popover and the calls. */
async function openWith(item: Any, menu: Any) {
  const anchor = new FakeEl("button");
  doc.body.append(anchor);
  const ran: Any[] = [];
  const refused: Any[] = [];
  const gets: string[] = [];
  const api = {
    get: async (path: string) => {
      gets.push(path);
      if (menu instanceof Error) throw menu;
      return { menu };
    },
  };
  const opening = menuMod.openRowMenu(anchor, item, { api, refused: (l: string, e: Error) => refused.push([l, e.message]), words: WORDS }, { run: (e: Any) => ran.push(e.key) });
  // While it loads: the kit's loading state inside the menu.
  const loading = doc.body.querySelector(".pop .skel");
  const pop = await opening;
  return { pop, ran, refused, gets, loading };
}

describe("the row menu", () => {
  it("asks the server when it opens and shows the loading state meanwhile", async () => {
    const { pop, gets, loading } = await openWith(SERIES, MENUS.series);
    expect(loading).not.toBeNull();
    expect(gets[0]).toMatch(/^\/api\/view\/task\/t-series\?menu=1/);
    pop.close(false);
  });

  it("draws the server's items in its order: keys, grey items with their reason, hints, lines between the groups", async () => {
    const { pop } = await openWith(SERIES, MENUS.series);
    expect(menuLines(pop.element)).toEqual([
      ["Open", "↵", false, null],
      ["Run now", "n", true, "Tasks cannot run now: the background service is off."],
      ["Move…", "m", false, null],
      ["Copy title", null, false, null],
      ["Cancel this run", "c", false, null],
      ["Stop series…", "⇧C", false, "Asks first. Ends the daily repeat."],
    ]);
    expect(pop.element.querySelectorAll(".msep")).toHaveLength(1);
    expect(pop.element.querySelectorAll(".mi.dg").map((m: Any) => m.children[1].textContent)).toEqual(["Cancel this run", "Stop series…"]);
    pop.close(false);
  });

  it("a failed run of a job: Retry grey with its reason, Run the job now, Open job with its name, ⌫ for Dismiss", async () => {
    const { pop } = await openWith(JOB_RUN_FAILED, MENUS.jobRun);
    expect(menuLines(pop.element).map((l) => [l[0], l[1]])).toEqual([
      ["Open", "↵"],
      ["Retry", null],
      ["Run the job now", null],
      ["Open job “Nightly report”", null],
      ["Mark read", "u"],
      ["Dismiss", "⌫"],
    ]);
    // The row's note sits under the menu.
    expect(pop.element.querySelector(".mnote")!.textContent).toBe(JOB_RUN_FAILED.action_note);
    pop.close(false);
  });

  it("a waiting command task: Run now and Move as any task, Copy command, Cancel; no note", async () => {
    const { pop } = await openWith(COMMAND, MENUS.command);
    expect(menuLines(pop.element).map((l) => l[0])).toEqual(["Open", "Run now", "Move…", "Copy command", "Cancel"]);
    expect(pop.element.querySelector(".mnote")).toBeNull();
    pop.close(false);
  });

  it("an item runs by its key; a grey item does nothing", async () => {
    const { pop, ran } = await openWith(SERIES, MENUS.series);
    const items = pop.element.querySelectorAll(".mi");
    items[1]!.click();
    items[2]!.click();
    expect(ran).toEqual(["later"]);
  });

  it("a failed load is a refusal, not an empty menu", async () => {
    const { pop, refused } = await openWith(SERIES, new Error("not found"));
    expect(pop).toBeNull();
    expect(doc.body.querySelector(".pop")).toBeNull();
    expect(refused).toEqual([[WORDS.acts.open, "not found"]]);
  });

  it("`.` on the selected row and right-click on it open the same menu", async () => {
    const root = new FakeEl("div");
    doc.body.append(root);
    const ctx = { route: { view: "agenda", pane: null }, go: () => {}, offline: () => false, refused: () => {}, toasts: { show: () => ({ dismiss() {} }) }, setHeader: () => {}, api: { view: async () => dayAnswer(), get: async () => ({ menu: MENUS.jobRun }), post: async () => ({}) } };
    const handle = agenda.render(root, WORDS, ctx);
    await flush();
    handle.actions.next();
    handle.actions.menu();
    await flush();
    const byKey = menuLines(doc.body.querySelector(".pop")!);
    doc.body.querySelector(".pop")!.fire("keydown", { key: "Escape" });
    root.querySelector(".row[tabindex]")!.fire("contextmenu");
    await flush();
    expect(menuLines(doc.body.querySelector(".pop")!)).toEqual(byKey);
    expect(byKey.map((l) => l[0])).toEqual(["Open", "Retry", "Run the job now", "Open job “Nightly report”", "Mark read", "Dismiss"]);
  });
});

describe("style sheets", () => {
  it("agenda.css and rows.css name tokens, never colours or lengths", () => {
    for (const name of ["agenda.css", "rows.css"]) {
      const css = readFileSync(join(next, name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*@(media|container)[^{]*\{/gm, "");
      expect([name, css.match(/#[0-9a-f]{3,8}\b|\b(rgba?|hsla?)\(/gi) ?? []]).toEqual([name, []]);
      expect([name, (css.match(/(?<![\w-])-?\d*\.?\d+(px|em|rem)\b/g) ?? []).filter((v) => !/^-?1px$/.test(v))]).toEqual([name, []]);
      expect(css).not.toMatch(/data-theme|prefers-color-scheme/);
    }
  });

  it("beside a pane the rows stay full: one line only in a list column under 560 px (Jobs: 640 px), the pane 440 to 480 px", () => {
    const read = (name: string) => readFileSync(join(next, name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const rows = read("rows.css");
    const jobs = read("jobs.css");
    const tokens = read("tokens.css");
    // The one-line rule (the row's end and preview hidden) lives in the container query, never under a bare pane selector.
    const oneLine = /@container list \(max-width: 559\.98px\)\s*\{[\s\S]*?\.row > :nth-child\(4\):not\(\.hc\)[\s\S]*?display: none/;
    expect(rows).toMatch(oneLine);
    expect(rows).not.toMatch(/\.app\[data-pane\][^{]*\.row/);
    expect(jobs).toMatch(/@container list \(max-width: 639\.98px\)/);
    expect(jobs).not.toMatch(/\.app\[data-pane\][^{]*\.jr/);
    // A full row's title keeps --title-min beside its tags; its end takes at most 40%.
    expect(rows).toMatch(/flex: 1 1 var\(--title-min\)/);
    expect(rows).toMatch(/fit-content\(40%\)/);
    expect(tokens).toMatch(/--pane-min: 440px;/);
    expect(tokens).toMatch(/--pane-max: 480px;/);
    // A tag or chip beside the title is never cut: it keeps its width and wraps under the title (no 60% cap on the title in the Timeline).
    expect(rows).toMatch(/\.row \.tt > :not\(\.x\) \{\s*flex: none;/);
    expect(read("timeline.css")).not.toMatch(/\.tt > \.x \{[^}]*flex-shrink: 0/);
  });

  it("narrow: a long title wraps to two lines at most, then the ellipsis", () => {
    const rows = readFileSync(join(next, "rows.css"), "utf8");
    const narrow = rows.slice(rows.indexOf("@media (max-width: 719.98px)"));
    expect(narrow).toMatch(/\.row \.tt > \.x \{[^}]*-webkit-line-clamp: 2;[^}]*overflow: hidden;/);
  });
});
