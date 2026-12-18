/**
 * The token hand-off (boot.js): `#token=<t>[&view=<route>]` starts the page
 * with the token in memory and leaves the address bar as the route; an old
 * view name of a released client lands on its new view; no token, or a
 * broken one, is the expired page; a new `#token=` link reloads it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { doc, FakeEl, installNextDom, win } from "./fixtures/page-dom.js";

installNextDom();

const start = vi.fn();
vi.mock("../ui/app.js", () => ({ start }));

let replaced: string[];

async function boot(hash: string, inApp = false): Promise<{ root: FakeEl; posted: unknown[] }> {
  const root = new FakeEl("div");
  root.setAttribute("id", "app");
  doc.body.replaceChildren(root);
  const posted: unknown[] = [];
  win.location._hash = hash;
  vi.stubGlobal("location", win.location);
  vi.stubGlobal("addEventListener", win.addEventListener.bind(win));
  vi.stubGlobal("window", inApp ? { webkit: { messageHandlers: { tidegap: { postMessage: (m: unknown) => posted.push(m) } } } } : {});
  // As a browser: the replaced fragment is the address from then on.
  vi.stubGlobal("history", {
    replaceState: (_s: unknown, _t: string, url: string) => {
      replaced.push(url);
      win.location._hash = url;
    },
  });
  vi.resetModules();
  await import("../ui/boot.js");
  return { root, posted };
}

beforeEach(() => {
  replaced = [];
  start.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

describe("the token link", () => {
  it("starts the page with the token and replaces the fragment with the view", async () => {
    const { root } = await boot("#token=abc_DEF-123&view=timeline");
    expect(start).toHaveBeenCalledExactlyOnceWith(root, "abc_DEF-123");
    expect(replaced).toEqual(["#/timeline"]);
    expect(replaced.join()).not.toContain("abc_DEF-123");
  });

  it("with no view it opens the Agenda", async () => {
    await boot("#token=abc");
    expect(replaced).toEqual(["#/agenda"]);
  });

  it("a released client's view names land on their views", async () => {
    for (const [view, to] of [["jobs", "#/jobs"], ["jobs/new", "#/jobs/new"], ["jobs/j1", "#/jobs/job/j1"], ["timeline", "#/timeline"], ["settings", "#/settings/notifications"], ["settings/limits", "#/settings/limits"], ["nowhere", "#/agenda"]]) {
      replaced = [];
      await boot(`#token=abc&view=${view}`);
      expect([view, replaced]).toEqual([view, [to]]);
    }
  });
});

describe("the address after the page read a token", () => {
  const noToken = () => expect(win.location.hash).not.toMatch(/token/);

  it("a token the server takes: the page starts with it, and the address keeps no #token=", async () => {
    const { root } = await boot("#token=abc_DEF-123&view=jobs");
    expect(start).toHaveBeenCalledExactlyOnceWith(root, "abc_DEF-123");
    expect(win.location.hash).toBe("#/jobs");
    noToken();
  });

  it("a token the server will refuse (an old link, another server) leaves the address before any request", async () => {
    await boot("#view=timeline&token=old_link-0123456789");
    expect(win.location.hash).toBe("#/timeline");
    noToken();
  });

  it("an empty or broken #token= leaves the address too", async () => {
    for (const hash of ["#token=", "#token", "#token=&view=jobs", "#token=a%20b<c>"]) {
      replaced = [];
      const { root } = await boot(hash);
      expect([hash, root.dataset.state]).toEqual([hash, "link-expired"]);
      expect([hash, win.location.hash]).toEqual([hash, "#/agenda"]);
    }
    expect(start).not.toHaveBeenCalled();
  });
});

describe("an expired link", () => {
  it("no token: the browser shows the expired page and keeps the address", async () => {
    const { root, posted } = await boot("#/agenda");
    expect(start).not.toHaveBeenCalled();
    expect(root.dataset.state).toBe("link-expired");
    expect(replaced).toEqual([]);
    expect(posted).toEqual([]);
  });

  it("a broken token leaves the address bar too", async () => {
    const { root } = await boot("#token=a%20b<c>&view=settings");
    expect(start).not.toHaveBeenCalled();
    expect(replaced).toEqual(["#/agenda"]);
    expect(root.dataset.state).toBe("link-expired");
  });

  it("in the Mac window the app is told once and the page waits for a new link", async () => {
    const { root, posted } = await boot("", true);
    expect(posted).toEqual(["expired"]);
    expect(root.dataset.state).toBe("reconnecting");
    expect(start).not.toHaveBeenCalled();
  });

  it("a new #token= link pasted into the expired page reloads it; another hash does not", async () => {
    await boot("");
    win.location.hash = "#/jobs";
    expect(win.reloads).toBe(0);
    win.location.hash = "#token=fresh";
    expect(win.reloads).toBe(1);
  });
});
