/** A hidden page skips its timed polls and polls once at once when shown again. */

import { afterEach, describe, expect, it, vi } from "vitest";

import { pollWhileShown } from "../ui/dom.js";

/** A document with only what the poll reads: `hidden` and the visibility event. */
function fakeDoc() {
  const target = new EventTarget();
  return Object.assign(target, {
    hidden: false,
    show(hidden: boolean) {
      this.hidden = hidden;
      target.dispatchEvent(new Event("visibilitychange"));
    },
  });
}

describe("pollWhileShown", () => {
  afterEach(() => vi.useRealTimers());

  it("polls on its timer while shown, not while hidden, and once at once when shown again", () => {
    vi.useFakeTimers();
    const doc = fakeDoc();
    const fn = vi.fn();
    const stop = pollWhileShown(fn, 30_000, doc as unknown as Parameters<typeof pollWhileShown>[2]);
    vi.advanceTimersByTime(30_000);
    expect(fn).toHaveBeenCalledTimes(1);
    doc.show(true);
    vi.advanceTimersByTime(120_000);
    expect(fn).toHaveBeenCalledTimes(1);
    doc.show(false);
    expect(fn).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(30_000);
    expect(fn).toHaveBeenCalledTimes(3);
    stop();
    doc.show(true);
    doc.show(false);
    vi.advanceTimersByTime(60_000);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("the page's timed reads go through it, and the Settings poll catches up when shown", async () => {
    const { readFileSync } = await import("node:fs");
    const src = (f: string) => readFileSync(new URL(`../ui/${f}`, import.meta.url), "utf8");
    for (const f of ["app.js", "usage.js"]) expect(src(f)).not.toMatch(/setInterval\(/);
    expect(src("integrations.js")).toMatch(/addEventListener\("visibilitychange"/);
  });
});
