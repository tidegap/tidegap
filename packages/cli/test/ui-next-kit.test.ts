/**
 * The new page's components (ui/next/kit.js): action buttons from action
 * states, fields, segmented controls, the copy chip, popovers and menus,
 * confirmations and toasts. A DOM with focus and bubbling events stands in
 * for the browser; the CSS side (themes, contrast, reduced motion) is in
 * ui-next-contrast.test.ts.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (e: FakeEvent) => void;

class FakeEvent {
  defaultPrevented = false;
  stopped = false;
  target: FakeEl | null = null;
  constructor(
    readonly type: string,
    init: Record<string, unknown> = {},
  ) {
    Object.assign(this, init);
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this.stopped = true;
  }
}

class FakeText {
  parentNode: FakeEl | null = null;
  constructor(public textContent: string) {}
  remove() {
    this.parentNode?.drop(this);
  }
}

class FakeEl {
  readonly attrs = new Map<string, string>();
  childNodes: (FakeEl | FakeText)[] = [];
  parentNode: FakeEl | null = null;
  readonly style: Record<string, string> = {};
  readonly listeners: Record<string, Listener[]> = {};
  value = "";
  checked = false;
  rect = { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  size = { width: 0, height: 0 };
  constructor(readonly tagName: string) {}
  get children(): FakeEl[] {
    return this.childNodes.filter((n): n is FakeEl => n instanceof FakeEl);
  }
  get firstElementChild(): FakeEl | null {
    return this.children[0] ?? null;
  }
  get lastElementChild(): FakeEl | null {
    return this.children.at(-1) ?? null;
  }
  get textContent(): string {
    return this.childNodes.map((n) => n.textContent).join("");
  }
  /** Nothing is laid out: a popover measures 300 x 200, anything else its `size`. */
  get offsetWidth() {
    return this.classList.contains("pop") ? 300 : this.size.width;
  }
  get offsetHeight() {
    return this.classList.contains("pop") ? 200 : this.size.height;
  }
  get classList() {
    const list = () => (this.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
    return {
      add: (...c: string[]) => this.setAttribute("class", [...new Set([...list(), ...c])].join(" ")),
      remove: (c: string) => this.setAttribute("class", list().filter((x) => x !== c).join(" ")),
      contains: (c: string) => list().includes(c),
    };
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }
  hasAttribute(k: string) {
    return this.attrs.has(k);
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
  }
  adopt(nodes: (FakeEl | FakeText)[]) {
    for (const n of nodes) {
      n.parentNode?.drop(n);
      n.parentNode = this;
    }
    return nodes;
  }
  drop(n: FakeEl | FakeText) {
    this.childNodes = this.childNodes.filter((c) => c !== n);
    n.parentNode = null;
  }
  append(...nodes: (FakeEl | FakeText)[]) {
    this.childNodes.push(...this.adopt(nodes));
  }
  prepend(...nodes: (FakeEl | FakeText)[]) {
    this.childNodes.unshift(...this.adopt(nodes));
  }
  replaceChildren(...nodes: (FakeEl | FakeText)[]) {
    for (const c of [...this.childNodes]) this.drop(c);
    this.append(...nodes);
  }
  remove() {
    this.parentNode?.drop(this);
  }
  contains(node: unknown): boolean {
    for (let n = node as FakeEl | null; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  addEventListener(type: string, fn: Listener) {
    (this.listeners[type] ??= []).push(fn);
  }
  removeEventListener(type: string, fn: Listener) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
  }
  /** Fires `type` here and up the tree, as the browser does. */
  fire(type: string, init: Record<string, unknown> = {}) {
    const e = new FakeEvent(type, init);
    e.target = this;
    for (let n: FakeEl | null = this; n && !e.stopped; n = n.parentNode) for (const fn of n.listeners[type] ?? []) fn(e);
    if (!e.stopped) for (const fn of doc.listeners[type] ?? []) fn(e);
    return e;
  }
  click() {
    return this.fire("click");
  }
  focus() {
    doc.activeElement = this;
  }
  getBoundingClientRect() {
    return this.rect;
  }
}

const doc = {
  listeners: {} as Record<string, Listener[]>,
  activeElement: null as FakeEl | null,
  body: new FakeEl("body"),
  documentElement: new FakeEl("html"),
  defaultView: { innerWidth: 1280, innerHeight: 900 },
  createElement: (t: string) => new FakeEl(t),
  createTextNode: (t: string) => new FakeText(t),
  addEventListener(type: string, fn: Listener) {
    (this.listeners[type] ??= []).push(fn);
  },
  removeEventListener(type: string, fn: Listener) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
  },
};

const saved: Record<string, unknown> = {};
beforeAll(() => {
  saved.document = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = doc;
});
afterAll(() => {
  (globalThis as Record<string, unknown>).document = saved.document;
});
beforeEach(() => {
  doc.body.replaceChildren();
  doc.listeners = {};
  doc.activeElement = null;
});

/** The kit is plain JS whose options are all optional; the checker would infer them required. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const kit = (await import("../ui/next/kit.js")) as unknown as { [K in keyof typeof import("../ui/next/kit.js")]: (...args: any[]) => any };

/** Every element under `root`, depth first. */
function all(root: FakeEl, out: FakeEl[] = []): FakeEl[] {
  for (const c of root.children) {
    out.push(c);
    all(c, out);
  }
  return out;
}
const byClass = (root: FakeEl, c: string) => all(root).filter((e) => e.classList.contains(c));
const texts = (root: FakeEl): string[] =>
  root.childNodes.flatMap((n) => (n instanceof FakeText ? [n.textContent] : texts(n))).filter((t) => t.trim());
const el = (x: unknown) => x as FakeEl;

describe("theme", () => {
  it("sets light, dark or system on <html>, and system for anything else", () => {
    expect(kit.applyTheme("dark", doc.documentElement)).toBe("dark");
    expect(doc.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(kit.applyTheme("light", doc.documentElement)).toBe("light");
    expect(kit.applyTheme("sepia", doc.documentElement)).toBe("system");
    expect(kit.applyTheme(undefined, doc.documentElement)).toBe("system");
  });
});

describe("actionButton", () => {
  it("draws an allowed action as a button that acts", () => {
    const onClick = vi.fn();
    const b = el(kit.actionButton({ allowed: true }, { label: "Run now", onClick }));
    expect(b.tagName).toBe("button");
    expect(b.textContent).toBe("Run now");
    expect(b.hasAttribute("aria-label")).toBe(false);
    b.click();
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("draws a not-allowed action grey, with its reason as visible text under it, and does nothing", () => {
    const onClick = vi.fn();
    const w = el(kit.actionButton({ allowed: false, reason: "A run is running now" }, { label: "Run now", onClick }));
    const [b] = w.children;
    const why = byClass(w, "why")[0]!;
    expect(w.classList.contains("dw")).toBe(true);
    expect(w.classList.contains("bs")).toBe(false);
    expect(b!.textContent).toBe("Run now");
    expect(why.textContent).toBe("A run is running now");
    expect(b!.getAttribute("aria-disabled")).toBe("true");
    expect(b!.getAttribute("aria-describedby")).toBe(why.getAttribute("id"));
    // Stays focusable so the reason can be read: no `disabled`, in the tab order.
    expect(b!.hasAttribute("disabled")).toBe(false);
    expect(kit.focusables(w)).toEqual([b]);
    b!.click();
    expect(onClick).not.toHaveBeenCalled();
  });

  it("puts the reason beside the button when asked", () => {
    const w = el(kit.actionButton({ allowed: false, reason: "Tasks cannot run now" }, { label: "Retry", reasonAt: "beside" }));
    expect(w.classList.contains("bs")).toBe(true);
  });

  it("draws nothing for an action the caller can never have", () => {
    expect(kit.actionButton(undefined, { label: "Edit" })).toBeNull();
  });
});

describe("controls draw only the texts they are given", () => {
  it("no control adds a word of its own", () => {
    const given = new Set(["Run now", "A run is running now", "Day", "Use a time from 00:00 to 23:59.", "Runs at this time.", "optional", "Exact", "Cleanest", "Repeats", "Completed", "very clean", "4", "Connected", "Copy", "tidegap install", "Nothing waiting", "Agents add tasks.", "Loading…", "Load failed.", "Nothing changed.", "Retry", "Tasks will not run", "Background service is off", "Also delete", "07:30", "15:00", "Title", "by 08:00", "Tomorrow", "Sun 6 Dec · 7"]);
    const parts = [
      kit.actionButton({ allowed: true }, { label: "Run now" }),
      kit.actionButton({ allowed: false, reason: "A run is running now" }, { label: "Run now" }),
      kit.field({ label: "Day", note: "optional", hint: "Runs at this time.", error: "Use a time from 00:00 to 23:59.", control: kit.input({ value: "x" }) }),
      kit.segmented({ label: "Repeats", options: [{ value: "a", label: "Exact" }, { value: "b", label: "Cleanest" }], value: "a" }),
      kit.tag("Completed"),
      kit.chip(1, "very clean"),
      kit.count("4", "accent"),
      kit.statusDot("Connected", "ok"),
      kit.copyChip({ value: "tidegap install", label: "Copy", copied: "Copied." }),
      kit.emptyBlock({ title: "Nothing waiting", body: "Agents add tasks." }),
      kit.loadingBlock({ label: "Loading…" }),
      kit.errorCard({ title: "Load failed.", body: "Nothing changed.", actions: [kit.button({ label: "Retry" })] }),
      kit.banner({ title: "Tasks will not run", detail: "Background service is off" }),
      kit.checkbox({ label: "Also delete" }),
      kit.select({ options: [{ value: "07:30", label: "07:30" }] }),
      kit.row({ time: "15:00", title: "Title", end: kit.h("span", {}, "by 08:00") }),
      kit.groupHeader({ title: "Tomorrow", count: "Sun 6 Dec · 7" }),
    ];
    const box = new FakeEl("div");
    box.append(...parts.map(el));
    for (const t of texts(box)) expect(given.has(t), t).toBe(true);
  });
});

describe("banner and error card", () => {
  it("a banner's title is bold above its detail; alone it is one quiet line; a lead node replaces the icon", () => {
    const two = el(kit.banner({ title: "Tasks will not run", detail: "Background service is off" }));
    const tx = byClass(two, "tx")[0]!;
    expect(tx.children.map((c) => c.tagName)).toEqual(["b", "small"]);
    expect(texts(tx)).toEqual(["Tasks will not run", "Background service is off"]);
    const one = el(kit.banner({ tone: "plain", icon: "info", title: "Could not refresh." }));
    expect(one.classList.contains("q")).toBe(true);
    expect(byClass(one, "tx")[0]!.children).toHaveLength(0);
    expect(texts(byClass(one, "tx")[0]!)).toEqual(["Could not refresh."]);
    const spun = el(kit.banner({ tone: "plain", lead: kit.spinner(), title: "Disconnected" }));
    expect(spun.children[0]!.classList.contains("spin")).toBe(true);
  });

  it("the error card: a danger callout with the failure in bold, its line, and Retry; announced", () => {
    const card = el(kit.errorCard({ title: "Could not load this view.", body: "Nothing changed.", actions: [kit.button({ label: "Retry", icon: "retry" })] }));
    expect(["call", "f", "ec"].every((c) => card.classList.contains(c))).toBe(true);
    expect(card.getAttribute("role")).toBe("alert");
    expect(card.children[0]!.tagName).toBe("b");
    expect(texts(card)).toEqual(["Could not load this view.", "Nothing changed.", "Retry"]);
    expect(byClass(byClass(card, "acts")[0]!, "btn")[0]!.classList.contains("sm")).toBe(false);
  });
});

describe("field", () => {
  it("puts the label above, links it, and marks an error on the control", () => {
    const control = el(kit.input({ value: "25:00" }));
    const f = el(kit.field({ label: "Time", hint: "24-hour", error: "Use a time from 00:00 to 23:59.", control }));
    const [label, ctl, err, hint] = f.children;
    expect(label!.tagName).toBe("label");
    expect(label!.getAttribute("for")).toBe(control.getAttribute("id"));
    expect(ctl).toBe(control);
    expect(control.getAttribute("aria-invalid")).toBe("true");
    expect(control.getAttribute("aria-describedby")).toBe(`${err!.getAttribute("id")} ${hint!.getAttribute("id")}`);
    expect(err!.textContent).toBe("Use a time from 00:00 to 23:59.");
  });

  it("keeps what the control holds and clears the error mark without an error", () => {
    const control = el(kit.input({ value: "Nightly report" }));
    control.setAttribute("aria-invalid", "true");
    kit.field({ label: "Title", control });
    expect(control.value).toBe("Nightly report");
    expect(control.hasAttribute("aria-invalid")).toBe(false);
  });
});

describe("disabled controls carry their reason as text", () => {
  it("a disabled option of a segmented control: the reason under the group, tied to the option", () => {
    const w = el(kit.segmented({ label: "Runs", options: [{ value: "p", label: "A prompt" }, { value: "c", label: "A command", disabled: true, reason: "Commands need the Mac app" }], value: "p" }));
    expect(w.classList.contains("segw")).toBe(true);
    const [group, why] = w.children;
    const command = group!.children[1]!;
    expect(why!.textContent).toBe("Commands need the Mac app");
    expect(command.getAttribute("aria-describedby")).toBe(why!.getAttribute("id"));
    // Without a reason to show, the group is drawn alone.
    expect(el(kit.segmented({ label: "Runs", options: [{ value: "p", label: "A prompt" }], value: "p" })).getAttribute("role")).toBe("radiogroup");
  });

  it("a disabled checkbox stays reachable, does not change, and names its reason; its name is the label alone", () => {
    const onChange = vi.fn();
    const cb = el(kit.checkbox({ label: "Also delete the bot token", hint: "You will need a new token.", disabled: true, reason: "The bot is still connected", onChange }));
    const box = cb.firstElementChild!;
    expect(box.hasAttribute("disabled")).toBe(false);
    expect(box.getAttribute("aria-disabled")).toBe("true");
    expect(box.fire("click").defaultPrevented).toBe(true);
    const byId = (id: string) => all(cb).find((e) => e.getAttribute("id") === id)?.textContent;
    expect(byId(box.getAttribute("aria-labelledby")!)).toBe("Also delete the bot token");
    expect(box.getAttribute("aria-describedby")!.split(" ").map(byId)).toEqual(["The bot is still connected", "You will need a new token."]);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("a read-only select is its chosen label in a read-only field, as the mockup draws it", () => {
    const ro = el(kit.select({ options: [{ value: "0", label: "No limit" }, { value: "2", label: "2 at a time" }], value: "0", readOnly: true }));
    expect([ro.tagName, ro.value, ro.hasAttribute("readonly")]).toEqual(["input", "No limit", true]);
  });
});

describe("segmented", () => {
  it("moves the choice with the arrow keys, skipping a disabled option", () => {
    const onChange = vi.fn();
    const seg = el(kit.segmented({ label: "Runs", options: [{ value: "a", label: "A" }, { value: "b", label: "B", disabled: true }, { value: "c", label: "C" }], value: "a", onChange }));
    const [a, b, c] = seg.children;
    expect(seg.getAttribute("role")).toBe("radiogroup");
    a!.fire("keydown", { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("c");
    expect(c!.getAttribute("aria-checked")).toBe("true");
    expect(a!.getAttribute("aria-checked")).toBe("false");
    expect(doc.activeElement).toBe(c);
    b!.click();
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});

describe("copyChip", () => {
  it("copies its value and announces the given word", async () => {
    const writeText = vi.fn(async () => {});
    const chip = el(kit.copyChip({ value: "tidegap install", label: "Copy", copied: "Copied.", clipboard: { writeText } }));
    const btn = all(chip).find((e) => e.tagName === "button")!;
    expect(btn.textContent).toBe("Copy");
    btn.click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("tidegap install"));
    const live = all(doc.body).find((e) => e.getAttribute("aria-live") === "polite")!;
    await vi.waitFor(() => expect(live.textContent).toBe("Copied."));
  });
});

describe("placePopover", () => {
  const view = { width: 1280, height: 900 };
  const size = { width: 300, height: 200 };

  it("opens under the anchor, left edges aligned", () => {
    expect(kit.placePopover({ top: 100, bottom: 128, left: 40, right: 140 }, size, view)).toEqual({ top: 132, left: 40, side: "below" });
  });

  it("flips above the anchor near the bottom of the window", () => {
    expect(kit.placePopover({ top: 800, bottom: 828, left: 40, right: 140 }, size, view)).toEqual({ top: 596, left: 40, side: "above" });
  });

  it("aligns right edges near the right edge of the window", () => {
    expect(kit.placePopover({ top: 100, bottom: 128, left: 1200, right: 1260 }, size, view).left).toBe(960);
  });

  it("fits neither under nor above (Move at 900×430): moved up until its foot is inside the window", () => {
    const small = { width: 900, height: 430 };
    const move = { width: 330, height: 330 };
    // The `later` mockup's row: 283 px from the top of a 430 px window.
    expect(kit.placePopover({ top: 270, bottom: 296, left: 560, right: 660 }, move, small)).toEqual({ top: 92, left: 560, side: "over" });
    // Taller than the window: it starts at the top margin (and scrolls inside).
    expect(kit.placePopover({ top: 270, bottom: 296, left: 560, right: 660 }, { width: 330, height: 600 }, small).top).toBe(8);
  });
});

describe("popovers and menus", () => {
  function anchor() {
    const a = el(kit.button({ label: "More" }));
    a.rect = { top: 100, bottom: 128, left: 40, right: 140, width: 100, height: 28 };
    doc.body.append(a);
    a.focus();
    return a;
  }
  const items = (onSelect = vi.fn()) => [
    { icon: "play", label: "Run now", end: "⏎", onSelect },
    { label: "Retry", disabled: true, reason: "Tasks cannot run now", onSelect },
    { separator: true },
    { label: "Cancel task", danger: true, onSelect },
  ];
  const menuItems = (pop: FakeEl) => all(pop).filter((e) => e.getAttribute("role") === "menuitem");

  it("takes focus, keeps Tab inside, and gives focus back to the anchor on Escape", () => {
    const a = anchor();
    const handle = kit.openMenu(a, { label: "Actions", items: items() });
    const pop = el(handle.element);
    const [first, , last] = menuItems(pop);
    expect(a.getAttribute("aria-expanded")).toBe("true");
    expect(a.getAttribute("aria-haspopup")).toBe("menu");
    expect(doc.activeElement).toBe(first);
    // Only the first item is in the tab order; Tab and Shift-Tab stay in the popover.
    expect(pop.fire("keydown", { key: "Tab" }).defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(first);
    first!.fire("keydown", { key: "End" });
    expect(doc.activeElement).toBe(last);
    doc.activeElement!.fire("keydown", { key: "Escape" });
    expect(doc.body.contains(pop)).toBe(false);
    expect(a.getAttribute("aria-expanded")).toBe("false");
    expect(doc.activeElement).toBe(a);
  });

  it("shows a disabled item's reason under it, keeps it reachable, and does nothing on it", () => {
    const onSelect = vi.fn();
    const pop = el(kit.openMenu(anchor(), { label: "Actions", items: items(onSelect) }).element);
    const [, retry] = menuItems(pop);
    const reason = byClass(retry!, "r")[0]!;
    expect(reason.textContent).toBe("Tasks cannot run now");
    expect(retry!.getAttribute("aria-disabled")).toBe("true");
    expect(retry!.getAttribute("aria-describedby")).toBe(reason.getAttribute("id"));
    doc.activeElement!.fire("keydown", { key: "ArrowDown" });
    expect(doc.activeElement).toBe(retry);
    retry!.click();
    expect(onSelect).not.toHaveBeenCalled();
    expect(doc.body.contains(pop)).toBe(true);
  });

  it("closes and gives focus back before it runs the chosen item, so a confirmation it opens returns to the anchor", async () => {
    const a = anchor();
    let seen: unknown[] = [];
    let answer: Promise<unknown> | undefined;
    const onSelect = vi.fn(() => {
      seen = [doc.activeElement, doc.body.contains(pop)];
      answer = kit.confirmDialog({ title: "Cancel?", body: "It will not run.", keep: "Keep", go: "Cancel task" });
    });
    const pop = el(kit.openMenu(a, { label: "Actions", items: items(onSelect) }).element);
    menuItems(pop)[0]!.click();
    expect(onSelect).toHaveBeenCalledOnce();
    expect(seen).toEqual([a, false]);
    // The confirmation has focus now, and gives it back to the anchor.
    expect(doc.activeElement!.textContent).toBe("Keep");
    doc.activeElement!.fire("keydown", { key: "Escape" });
    await expect(answer).resolves.toEqual({ go: false, option: false });
    expect(doc.activeElement).toBe(a);
  });

  it("names an item by its label and its time or key; the reason is its description only", () => {
    const pop = el(kit.openMenu(anchor(), { label: "Actions", items: items() }).element);
    const [run, retry] = menuItems(pop);
    const words = (item: FakeEl, attr: string) => (item.getAttribute(attr) ?? "").split(" ").map((id) => all(item).find((e) => e.getAttribute("id") === id)?.textContent);
    expect(words(run!, "aria-labelledby")).toEqual(["Run now", "⏎"]);
    expect(words(retry!, "aria-labelledby")).toEqual(["Retry"]);
    expect(words(retry!, "aria-describedby")).toEqual(["Tasks cannot run now"]);
    // Opened as a menu: the popover adds no dialog around it; the anchor says it opens a menu.
    expect(pop.getAttribute("role")).toBe("presentation");
    expect(pop.hasAttribute("aria-label")).toBe(false);
  });

  it("draws items from action states: allowed acts, not allowed shows its reason, absent is not drawn", () => {
    const onSelect = vi.fn();
    const pop = el(
      kit.openMenu(anchor(), {
        label: "Actions",
        items: [
          { label: "Run now", state: { allowed: true }, onSelect },
          { label: "Move…", state: { allowed: false, reason: "Already sent to the provider" }, onSelect },
          { label: "Reply", state: undefined, onSelect },
        ],
      }).element,
    );
    const drawn = menuItems(pop);
    expect(drawn.map((e) => all(e).find((c) => c.getAttribute("id") === e.getAttribute("aria-labelledby"))?.textContent)).toEqual(["Run now", "Move…"]);
    expect(drawn[1]!.getAttribute("aria-disabled")).toBe("true");
    expect(byClass(drawn[1]!, "r")[0]!.textContent).toBe("Already sent to the provider");
    drawn[1]!.click();
    expect(onSelect).not.toHaveBeenCalled();
    drawn[0]!.fire("keydown", { key: "ArrowDown" });
    // The tab stop moves with the focus.
    expect(drawn.map((e) => e.getAttribute("tabindex"))).toEqual(["-1", "0"]);
  });

  it("never shows two popovers: opening one closes the one before", () => {
    const first = el(kit.openMenu(anchor(), { label: "A", items: items() }).element);
    const second = el(kit.openMenu(anchor(), { label: "B", items: items() }).element);
    expect(doc.body.contains(first)).toBe(false);
    expect(doc.body.contains(second)).toBe(true);
  });

  it("opens where placePopover says, flips above near the window's foot, and closes on a press outside", () => {
    const a = anchor();
    const below = el(kit.openPopover(a, el(kit.h("p", {}, "x")), { label: "Filter" }).element);
    expect([below.style.top, below.style.left, below.getAttribute("data-side")]).toEqual(["132px", "40px", "below"]);
    a.rect = { top: 820, bottom: 848, left: 40, right: 140, width: 100, height: 28 };
    const above = el(kit.openPopover(a, el(kit.h("p", {}, "x")), { label: "Filter" }).element);
    expect([above.style.top, above.getAttribute("data-side")]).toEqual(["616px", "above"]);
    const outside = new FakeEl("div");
    doc.body.append(outside);
    outside.fire("pointerdown");
    expect(doc.body.contains(above)).toBe(false);
    expect(a.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("confirmDialog", () => {
  const confirm = {
    title: "Disconnect Telegram?",
    body: "Tidegap stops sending to the bot.",
    option: { label: "Also delete the bot token", hint: "You will need a new token to connect again." },
    keep: "Keep",
    go: "Disconnect",
  };

  it("draws the server's words, starts on Keep, keeps focus, and Escape is Keep", async () => {
    const opener = new FakeEl("button");
    doc.body.append(opener);
    opener.focus();
    const answer = kit.confirmDialog(confirm);
    const scrim = doc.body.lastElementChild!;
    const box = scrim.firstElementChild!;
    expect(box.getAttribute("role")).toBe("alertdialog");
    expect(texts(box)).toEqual([confirm.title, confirm.body, confirm.option.label, confirm.option.hint, "Keep", "Disconnect"]);
    const [checkbox, keep, go] = kit.focusables(box);
    expect(doc.activeElement).toBe(keep);
    expect(go!.classList.contains("dngf")).toBe(true);
    // Tab from the last control goes back to the first; Shift-Tab from the first to the last.
    go!.focus();
    expect(scrim.fire("keydown", { key: "Tab" }).defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(checkbox);
    scrim.fire("keydown", { key: "Tab", shiftKey: true });
    expect(doc.activeElement).toBe(go);
    scrim.fire("keydown", { key: "Escape" });
    await expect(answer).resolves.toEqual({ go: false, option: false });
    expect(doc.body.contains(scrim)).toBe(false);
    expect(doc.activeElement).toBe(opener);
  });

  it("a press on the dimmed page is Keep; the page under it is inert until it closes", async () => {
    const page = new FakeEl("main");
    const sidebar = new FakeEl("aside");
    sidebar.setAttribute("inert", "");
    doc.body.append(page, sidebar);
    const answer = kit.confirmDialog(confirm);
    const scrim = doc.body.lastElementChild!;
    expect([page.hasAttribute("inert"), scrim.hasAttribute("inert")]).toEqual([true, false]);
    // A press inside the box is not a press outside.
    scrim.firstElementChild!.click();
    scrim.click();
    await expect(answer).resolves.toEqual({ go: false, option: false });
    expect(page.hasAttribute("inert")).toBe(false);
    // What was inert before stays inert.
    expect(sidebar.hasAttribute("inert")).toBe(true);
  });

  it("resolves go with the option's state; a non-destructive act is the primary button", async () => {
    const answer = kit.confirmDialog({ ...confirm }, { danger: true });
    const box = doc.body.lastElementChild!.firstElementChild!;
    const [checkbox, , go] = kit.focusables(box);
    checkbox!.checked = true;
    go!.click();
    await expect(answer).resolves.toEqual({ go: true, option: true });
    const plain = el(kit.confirmBox({ title: "Run the command again?", body: "Within 5 minutes Tidegap runs this:", command: "./reindex.sh", folder: "in ~/projects/river", keep: "Keep", go: "Run again" }, { danger: false }));
    const run = all(plain).filter((e) => e.tagName === "button").at(-1)!;
    expect(run.classList.contains("pri")).toBe(true);
    const code = byClass(plain, "code")[0]!;
    expect(texts(code)).toEqual(["./reindex.sh", "in ~/projects/river"]);
    // The command is read with the body when the box opens.
    expect(plain.getAttribute("aria-describedby")!.split(" ")).toContain(code.getAttribute("id"));
  });
});

describe("toasts", () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());

  it("reads a toast politely and a refusal at once; the newest is on top", () => {
    const host = new FakeEl("div");
    const toasts = kit.toastHost(host);
    const first = el(toasts.show({ text: "Copied." }).element);
    const second = el(toasts.show({ text: "Pause failed: this job ended 30 Nov. Nothing changed.", tone: "error" }).element);
    expect(host.classList.contains("toasts")).toBe(true);
    // The host is the polite region, there before the toast; a refusal is an alert.
    expect(host.getAttribute("aria-live")).toBe("polite");
    expect(first.getAttribute("role")).toBe(null);
    expect(second.getAttribute("role")).toBe("alert");
    expect(second.classList.contains("er")).toBe(true);
    expect(host.children).toEqual([second, first]);
    vi.advanceTimersByTime(60_000);
    // The plain toast leaves after its time; the refusal stays.
    expect(host.children).toEqual([second]);
  });

  it("a refusal stays until dismissed: it is in the tab order, and Escape or a press on it dismisses it", () => {
    const host = new FakeEl("div");
    const toasts = kit.toastHost(host);
    const a = el(toasts.show({ text: "Run now failed. Nothing changed.", tone: "error" }).element);
    const b = el(toasts.show({ text: "Pause failed. Nothing changed.", tone: "error" }).element);
    expect([a.getAttribute("tabindex"), b.getAttribute("tabindex")]).toEqual(["0", "0"]);
    a.fire("keydown", { key: "Enter" });
    expect(host.children).toEqual([b, a]);
    expect(a.fire("keydown", { key: "Escape" }).defaultPrevented).toBe(true);
    expect(host.children).toEqual([b]);
    b.click();
    expect(host.children).toEqual([]);
    // A toast that leaves by itself is not a tab stop.
    expect(el(toasts.show({ text: "Copied." }).element).getAttribute("tabindex")).toBe(null);
  });

  it("holds a plain toast while the pointer or focus is on it", () => {
    const host = new FakeEl("div");
    const t = el(kit.toastHost(host).show({ text: "Copied.", ms: 6_000 }).element);
    vi.advanceTimersByTime(4_000);
    t.fire("pointerenter");
    vi.advanceTimersByTime(60_000);
    expect(host.children).toEqual([t]);
    t.fire("focusin");
    t.fire("pointerleave");
    vi.advanceTimersByTime(60_000);
    expect(host.children).toEqual([t]);
    t.fire("focusout");
    vi.advanceTimersByTime(1_999);
    expect(host.children).toEqual([t]);
    vi.advanceTimersByTime(1);
    expect(host.children).toEqual([]);
  });

  it("counts an undo down with the given words and acts when it runs out", () => {
    const host = new FakeEl("div");
    const onExpire = vi.fn();
    const onUndo = vi.fn();
    const t = el(kit.toastHost(host).show({ text: 'Cancelled "Nightly report".', undo: { label: "Undo", left: "{n} s", onUndo, onExpire } }).element);
    const left = byClass(t, "left")[0]!;
    const bar = byClass(t, "bar")[0]!;
    // The count is for the eye: a screen reader would hear it five times a second.
    expect([left.getAttribute("aria-hidden"), bar.getAttribute("aria-hidden")]).toEqual(["true", "true"]);
    expect(left.textContent).toBe("5 s");
    // One CSS animation runs the bar down over the time left; no timer redraws it.
    expect([bar.style.width, bar.style.animationDuration]).toEqual(["100%", "5000ms"]);
    vi.advanceTimersByTime(1_200);
    expect(bar.style.width).toBe("100%");
    expect(left.textContent).toBe("4 s");
    vi.advanceTimersByTime(4_000);
    expect(onExpire).toHaveBeenCalledOnce();
    expect(onUndo).not.toHaveBeenCalled();
    expect(host.children).toEqual([]);
  });

  it("Undo stops the countdown and never runs the act", () => {
    const host = new FakeEl("div");
    const onExpire = vi.fn();
    const onUndo = vi.fn();
    const t = el(kit.toastHost(host).show({ text: "Moved.", undo: { label: "Undo", onUndo, onExpire } }).element);
    all(t).find((e) => e.tagName === "button")!.click();
    vi.advanceTimersByTime(10_000);
    expect(onUndo).toHaveBeenCalledOnce();
    expect(onExpire).not.toHaveBeenCalled();
    expect(host.children).toEqual([]);
  });

  it("past three toasts drops the oldest plain one, never an Undo still running", () => {
    const host = new FakeEl("div");
    const toasts = kit.toastHost(host);
    const undo = el(toasts.show({ text: "Cancelled.", undo: { label: "Undo" } }).element);
    const plain = el(toasts.show({ text: "Copied." }).element);
    toasts.show({ text: "Saved." });
    toasts.show({ text: "Sent." });
    expect(host.children).toHaveLength(3);
    expect(host.children).toContain(undo);
    expect(host.children).not.toContain(plain);
  });
});

describe("the shell's parts", () => {
  it("meter: a bar of the percent, in the tone's colour, clamped to 0-100", () => {
    const m = el(kit.meter(72, "amber"));
    expect(m.classList.contains("meter")).toBe(true);
    expect(m.classList.contains("h")).toBe(true);
    expect(m.children[0]!.style.width).toBe("72%");
    expect(el(kit.meter(140, "red")).children[0]!.style.width).toBe("100%");
    expect(el(kit.meter(-3, "old")).classList.contains("o")).toBe(true);
    expect(el(kit.meter(10, "ok")).classList.contains("h")).toBe(false);
  });

  it("statusBlock: lead, state, line, act and bar; a button when it opens something", () => {
    const onClick = vi.fn();
    const act = kit.h("button", {}, "Start it");
    const b = el(kit.statusBlock({ lead: { icon: "alert" }, tone: "warn", title: "Tasks will not run", line: "Background service is off", action: act, onClick }));
    expect(b.classList.contains("d")).toBe(true);
    expect(texts(b)).toEqual(["Tasks will not run", "Background service is off", "Start it"]);
    const main = byClass(b, "stb")[0]!;
    expect(main.tagName).toBe("button");
    // The state names the button; its line describes it; the act flows at the line's end, outside the button.
    expect(texts(main)).toEqual(["Tasks will not run"]);
    const line = byClass(b, "stl")[0]!;
    expect(texts(line)).toEqual(["Background service is off", "Start it"]);
    expect(main.getAttribute("aria-describedby")).toBe(line.children[0]!.getAttribute("id"));
    expect(byClass(line, "sta")[0]!.children[0]).toBe(act);
    main.click();
    expect(onClick).toHaveBeenCalledOnce();
    const plain = el(kit.statusBlock({ lead: { dot: true }, title: "Tasks run", line: "Checked 2 min ago", meter: { pct: 40, tone: "ok" } }));
    expect(byClass(plain, "stb")[0]!.tagName).toBe("b");
    expect(byClass(plain, "okd")).toHaveLength(1);
    expect(byClass(plain, "meter")).toHaveLength(1);
    expect(kit.statusBlock({ tone: "attention", title: "x" }).classList.contains("w")).toBe(true);
  });

  it("navLink: icon, label and a count or a hint; the open view is aria-current", () => {
    const a = el(kit.navLink({ href: "#/agenda", icon: "agenda", label: "Agenda", count: "4", countTone: "accent", current: true }));
    expect(a.getAttribute("href")).toBe("#/agenda");
    expect(a.getAttribute("aria-current")).toBe("page");
    expect(texts(a)).toEqual(["Agenda", "4"]);
    expect(byClass(a, "n")[0]!.classList.contains("a")).toBe(true);
    const b = el(kit.navLink({ href: "#/timeline", icon: "wave", label: "Timeline", hint: "clean now" }));
    expect(b.hasAttribute("aria-current")).toBe(false);
    expect(texts(b)).toEqual(["Timeline", "clean now"]);
  });

  it("searchField: a labelled search input with its key; Enter hands over the text", () => {
    const onSubmit = vi.fn();
    const f = el(kit.searchField({ label: "Search tasks", key: "/", onSubmit }));
    const input = all(f).find((e) => e.tagName === "input")!;
    expect(input.getAttribute("aria-label")).toBe("Search tasks");
    expect(input.getAttribute("placeholder")).toBe("Search tasks");
    input.value = "inbox";
    input.fire("keydown", { key: "Enter" });
    input.fire("keydown", { key: "a" });
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith("inbox");
  });

  it("disclosure, keyValues and dataTable draw only what they are given", () => {
    const d = el(kit.disclosure({ label: "Details", content: kit.keyValues([{ label: "Checks", value: "every 5 minutes" }, { label: "Data file", value: "~/.tidegap/tidegap.db", mono: true }]) }));
    expect(d.tagName).toBe("details");
    expect(d.hasAttribute("open")).toBe(false);
    expect(texts(d)).toEqual(["Details", "Checks", "every 5 minutes", "Data file", "~/.tidegap/tidegap.db"]);
    expect(all(d).filter((e) => e.tagName === "dd")[1]!.classList.contains("mono")).toBe(true);
    expect(el(kit.disclosure({ label: "x", open: true, content: "y" })).hasAttribute("open")).toBe(true);
    const t = el(kit.dataTable({ header: [{ text: "in", title: "Input tokens" }], groups: [{ title: null, rows: [{ label: "Total", cells: [{ text: "1.2M", title: "1,200,000" }] }] }, { title: "By model", rows: [] }] }));
    expect(texts(t)).toEqual(["in", "Total", "1.2M", "By model"]);
  });

  it("openDialog: a named modal box over an inert page; Escape and the dimmed page close it and focus goes back", () => {
    const page = new FakeEl("main");
    const opener = new FakeEl("button");
    page.append(opener);
    doc.body.append(page);
    opener.focus();
    const onClose = vi.fn();
    const heading = kit.h("h3", { id: "t" }, "Keyboard shortcuts");
    const d = kit.openDialog([heading, kit.button({ label: "Close" })], { labelledBy: "t", wide: true, onClose });
    const box = el(d.element);
    expect(box.getAttribute("role")).toBe("dialog");
    expect(box.getAttribute("aria-modal")).toBe("true");
    expect(box.getAttribute("aria-labelledby")).toBe("t");
    expect(box.classList.contains("wd")).toBe(true);
    expect(page.hasAttribute("inert")).toBe(true);
    expect(doc.activeElement).toBe(box);
    opener.fire("keydown", { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    expect(page.hasAttribute("inert")).toBe(false);
    expect(doc.activeElement).toBe(opener);
    expect(byClass(doc.body, "scrim")).toEqual([]);
    const again = kit.openDialog(["x"], { onClose });
    const scrim = byClass(doc.body, "scrim")[0]!;
    scrim.click();
    expect(onClose).toHaveBeenCalledTimes(2);
    again.close();
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
