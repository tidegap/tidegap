// A minimal DOM for popup.js in node (no jsdom in the workspace): elements
// with attributes, listeners, children and text; ids from the page's HTML.

import { readFileSync } from "node:fs";

export class El {
  constructor(tag, id = "") {
    Object.assign(this, { tag, id, children: [], attrs: {}, listeners: {}, hidden: false, className: "", text: "", dataset: {} });
  }
  setAttribute(k, v) {
    this.attrs[k] = v;
  }
  removeAttribute(k) {
    delete this.attrs[k];
  }
  addEventListener(type, fn) {
    this.listeners[type] = fn;
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    this.children = nodes;
  }
  set textContent(v) {
    this.text = v;
    this.children = [];
  }
  get textContent() {
    return this.text + this.children.map((c) => c.textContent).join("");
  }
  get disabled() {
    return "disabled" in this.attrs;
  }
  click() {
    return this.listeners.click?.();
  }
  focus() {
    globalThis.document.activeElement = this;
  }
  /** Sends a key to the element's keydown listener. */
  key(key) {
    return this.listeners.keydown?.({ key, preventDefault() {} });
  }
  find(pred, out = []) {
    for (const c of this.children) if (c instanceof El) (pred(c) && out.push(c), c.find(pred, out));
    return out;
  }
}

/** Installs `document` with one El per id of `htmlUrl` (and per tag in `tags`); returns them by id. */
export function installFakeDom(htmlUrl, tags = ["footer"]) {
  const ids = [...readFileSync(htmlUrl, "utf8").matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
  const els = Object.fromEntries(ids.map((id) => [id, new El("x", id)]));
  const byTag = Object.fromEntries(tags.map((t) => [t, new El(t)]));
  globalThis.document = {
    getElementById: (id) => els[id],
    querySelector: (sel) => byTag[sel] ?? null,
    createElement: (tag) => new El(tag),
    createTextNode: (text) => ({ textContent: text }),
  };
  return Object.assign(els, { $tags: byTag });
}
