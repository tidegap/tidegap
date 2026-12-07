/**
 * A small DOM for the new page's module tests (ui/next): elements with
 * attributes, classes, dataset, bubbling events and focus, simple selectors
 * (tag, .class, #id, [attr], [attr=value], descendant), a document with
 * `hidden` and listeners, and a window with a location fragment. Nothing is
 * laid out: a popover measures 300 x 200, anything else 0.
 */

import { afterAll, beforeAll, beforeEach } from "vitest";

type Listener = (e: FakeEvent) => void;

export class FakeEvent {
  defaultPrevented = false;
  stopped = false;
  target: FakeEl | null = null;
  currentTarget: FakeEl | null = null;
  key = "";
  metaKey = false;
  ctrlKey = false;
  altKey = false;
  shiftKey = false;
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

export class FakeText {
  parentNode: FakeEl | null = null;
  constructor(public textContent: string) {}
  remove() {
    this.parentNode?.drop(this);
  }
}

/** One compound selector: tag, #id, .classes, [attr] and [attr=value]. */
function matchOne(el: FakeEl, sel: string): boolean {
  const m = /^([a-z][\w-]*)?((?:[#.][\w-]+|\[[\w-]+(?:=[^\]]+)?\])*)$/i.exec(sel);
  if (!m) throw new Error(`fake dom: selector ${sel}`);
  if (m[1] && el.tagName !== m[1].toLowerCase()) return false;
  for (const part of m[2]!.match(/[#.][\w-]+|\[[\w-]+(?:=[^\]]+)?\]/g) ?? []) {
    if (part[0] === "#" && el.getAttribute("id") !== part.slice(1)) return false;
    if (part[0] === "." && !el.classList.contains(part.slice(1))) return false;
    if (part[0] === "[") {
      const [, name, value] = /^\[([\w-]+)(?:=([^\]]+))?\]$/.exec(part)!;
      if (!el.hasAttribute(name!)) return false;
      if (value !== undefined && el.getAttribute(name!) !== value.replace(/^["']|["']$/g, "")) return false;
    }
  }
  return true;
}

function matches(el: FakeEl, selector: string): boolean {
  return selector.split(",").some((one) => {
    const parts = one.trim().split(/\s+/);
    if (!matchOne(el, parts.at(-1)!)) return false;
    let i = parts.length - 2;
    for (let n = el.parentNode; n && i >= 0; n = n.parentNode) if (matchOne(n, parts[i]!)) i--;
    return i < 0;
  });
}

export class FakeEl {
  readonly attrs = new Map<string, string>();
  childNodes: (FakeEl | FakeText)[] = [];
  parentNode: FakeEl | null = null;
  readonly style: Record<string, string> = {};
  readonly listeners: Record<string, Listener[]> = {};
  readonly dataset: Record<string, string> = {};
  value = "";
  checked = false;
  hidden = false;
  scrollTop = 0;
  isContentEditable = false;
  constructor(readonly tagName: string) {}
  get children(): FakeEl[] {
    return this.childNodes.filter((n): n is FakeEl => n instanceof FakeEl);
  }
  get firstElementChild(): FakeEl | null {
    return this.children[0] ?? null;
  }
  get textContent(): string {
    return this.childNodes.map((n) => n.textContent).join("");
  }
  set textContent(t: string) {
    this.replaceChildren(new FakeText(t));
  }
  get offsetWidth() {
    return this.classList.contains("pop") ? 300 : 0;
  }
  get offsetHeight() {
    return this.classList.contains("pop") ? 200 : 0;
  }
  get offsetParent(): FakeEl | null {
    return this.hidden ? null : this.parentNode;
  }
  get classList() {
    const list = () => (this.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
    return {
      add: (...c: string[]) => this.setAttribute("class", [...new Set([...list(), ...c])].join(" ")),
      remove: (c: string) => this.setAttribute("class", list().filter((x) => x !== c).join(" ")),
      contains: (c: string) => list().includes(c),
      toggle: (c: string, on?: boolean) => {
        const want = on ?? !list().includes(c);
        this.setAttribute("class", (want ? [...new Set([...list(), c])] : list().filter((x) => x !== c)).join(" "));
        return want;
      },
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
  drop(n: FakeEl | FakeText) {
    this.childNodes = this.childNodes.filter((c) => c !== n);
    n.parentNode = null;
  }
  private adopt(nodes: (FakeEl | FakeText | string)[]) {
    return nodes.map((n) => {
      const node = typeof n === "string" ? new FakeText(n) : n;
      node.parentNode?.drop(node);
      node.parentNode = this;
      return node;
    });
  }
  append(...nodes: (FakeEl | FakeText | string)[]) {
    this.childNodes.push(...this.adopt(nodes));
  }
  prepend(...nodes: (FakeEl | FakeText | string)[]) {
    this.childNodes.unshift(...this.adopt(nodes));
  }
  replaceChildren(...nodes: (FakeEl | FakeText | string)[]) {
    for (const c of [...this.childNodes]) this.drop(c);
    this.append(...nodes);
  }
  remove() {
    this.parentNode?.drop(this);
  }
  /** Puts `nodes` right after this one in its parent. */
  after(...nodes: (FakeEl | FakeText | string)[]) {
    this.besides(nodes, 1);
  }
  /** Puts `nodes` right before this one in its parent. */
  before(...nodes: (FakeEl | FakeText | string)[]) {
    this.besides(nodes, 0);
  }
  private besides(nodes: (FakeEl | FakeText | string)[], offset: number) {
    const parent = this.parentNode;
    if (!parent) return;
    const adopted = nodes.map((n) => {
      const node = typeof n === "string" ? new FakeText(n) : n;
      node.parentNode?.drop(node);
      node.parentNode = parent;
      return node;
    });
    parent.childNodes.splice(parent.childNodes.indexOf(this) + offset, 0, ...adopted);
  }
  contains(node: unknown): boolean {
    for (let n = node as FakeEl | null; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  /** Every element under this one, depth first. */
  all(out: FakeEl[] = []): FakeEl[] {
    for (const c of this.children) {
      out.push(c);
      c.all(out);
    }
    return out;
  }
  querySelectorAll(selector: string): FakeEl[] {
    return this.all().filter((e) => matches(e, selector));
  }
  querySelector(selector: string): FakeEl | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  addEventListener(type: string, fn: Listener) {
    (this.listeners[type] ??= []).push(fn);
  }
  removeEventListener(type: string, fn: Listener) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
  }
  /** Fires `type` here and up the tree, then on the document, as the browser does. */
  fire(type: string, init: Record<string, unknown> = {}) {
    const e = new FakeEvent(type, init);
    e.target = this;
    for (let n: FakeEl | null = this; n && !e.stopped; n = n.parentNode) {
      e.currentTarget = n;
      for (const fn of [...(n.listeners[type] ?? [])]) fn(e);
    }
    if (!e.stopped) for (const fn of [...(doc.listeners[type] ?? [])]) fn(e);
    return e;
  }
  click() {
    return this.fire("click");
  }
  focus() {
    doc.activeElement = this;
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
}

export const doc = {
  listeners: {} as Record<string, Listener[]>,
  activeElement: null as FakeEl | null,
  hidden: false,
  body: new FakeEl("body"),
  documentElement: new FakeEl("html"),
  defaultView: { innerWidth: 1280, innerHeight: 900 },
  createElement: (t: string) => new FakeEl(t),
  createElementNS: (_ns: string, t: string) => new FakeEl(t),
  createTextNode: (t: string) => new FakeText(t),
  getElementById: (id: string) => doc.body.querySelector(`#${id}`),
  addEventListener(type: string, fn: Listener) {
    (this.listeners[type] ??= []).push(fn);
  },
  removeEventListener(type: string, fn: Listener) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
  },
  /** A key press on the focused element (or the body): bubbles to the document. */
  key(key: string, init: Record<string, unknown> = {}) {
    return (this.activeElement ?? this.body).fire("keydown", { key, ...init });
  },
  /** The page is hidden or shown again. */
  setHidden(hidden: boolean) {
    this.hidden = hidden;
    for (const fn of [...(this.listeners.visibilitychange ?? [])]) fn(new FakeEvent("visibilitychange"));
  },
};

/** A window with a fragment: setting it fires hashchange, as the browser does. */
export const win = {
  listeners: {} as Record<string, Listener[]>,
  reloads: 0,
  location: {
    _hash: "",
    get hash() {
      return this._hash;
    },
    set hash(v: string) {
      const next = v.startsWith("#") ? v : `#${v}`;
      if (next === this._hash) return;
      this._hash = next;
      for (const fn of [...(win.listeners.hashchange ?? [])]) fn(new FakeEvent("hashchange"));
    },
    reload() {
      win.reloads++;
    },
  },
  addEventListener(type: string, fn: Listener) {
    (this.listeners[type] ??= []).push(fn);
  },
  removeEventListener(type: string, fn: Listener) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
  },
};

/** Installs the fake document for the file's tests; each test starts with an empty body. */
export function installNextDom(): void {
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
    doc.hidden = false;
    doc.documentElement.attrs.clear();
    win.listeners = {};
    win.location._hash = "";
    win.reloads = 0;
  });
}

/** The visible words under `root`, in order. */
export function texts(root: FakeEl): string[] {
  return root.childNodes.flatMap((n) => (n instanceof FakeText ? [n.textContent] : texts(n))).filter((t) => t.trim());
}
