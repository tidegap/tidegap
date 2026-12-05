/** A hidden page skips its timed polls and polls once at once when shown again. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

type Row = { task_id: string; status: string };

/**
 * A fake page server: the three refresh reads answer from `rows`, and
 * `/api/events` is a change stream the test writes to. Every request is
 * counted with the bytes of its answer.
 */
function fakeServer() {
  const enc = new TextEncoder();
  const rows: Row[] = [
    { task_id: "a", status: "queued" },
    { task_id: "b", status: "completed" },
  ];
  const requests: { path: string; bytes: number }[] = [];
  let events: ReadableStreamDefaultController<Uint8Array> | null = null;
  let expired = false;
  let failing = false;
  const json = (path: string, body: unknown) => {
    const text = JSON.stringify(body);
    requests.push({ path, bytes: enc.encode(text).length });
    return new Response(text, { status: 200, headers: { "content-type": "application/json" } });
  };
  const fetch = async (input: string) => {
    const path = String(input);
    if (path === "/api/events") {
      if (expired) return new Response("", { status: 401 });
      requests.push({ path, bytes: 0 });
      const body = new ReadableStream<Uint8Array>({ start: (c) => void (events = c) });
      return new Response(body, { status: 200 });
    }
    if (failing) {
      requests.push({ path, bytes: 0 });
      return new Response(JSON.stringify({ error: "down" }), { status: 500 });
    }
    if (path === "/api/status") return json(path, { dispatcher: "running" });
    const status = new URLSearchParams(path.split("?")[1]).get("status")!.split(",");
    return json(path, { tasks: rows.filter((r) => status.includes(r.status)) });
  };
  return {
    rows,
    requests,
    fetch,
    send(event: string, data: unknown = {}) {
      events!.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
    },
    /** Answer every read with a 500 until called with false. */
    fail(on: boolean) {
      failing = on;
    },
    /** Drop the stream; the page reconnects after its 1 s back-off. */
    drop() {
      events!.close();
    },
    /** End the test's page: the next connect answers 401 and the stream loop returns. */
    end() {
      expired = true;
      events!.close();
    },
    /** Requests other than the change stream since `from`. */
    reads(from = 0) {
      return requests.slice(from).filter((r) => r.path !== "/api/events");
    },
  };
}

/** Let the stream reader, the refresh and its listeners settle. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

/** A fresh copy of the page's state module: its own token, its own lists. */
async function loadPage() {
  vi.resetModules();
  const api = await import("../ui/api.js");
  api.setToken("fixture-token");
  return import("../ui/state.js");
}

const snapshot = (page: Awaited<ReturnType<typeof loadPage>>) => ({
  pending: page.pendingTasks(),
  finished: page.finishedTasks(),
  status: page.state.status,
  loaded: page.state.loaded,
  error: page.state.error,
});

describe("the change stream while the page is hidden", () => {
  let server: ReturnType<typeof fakeServer>;
  let doc: ReturnType<typeof fakeDoc>;
  const saved: Record<string, unknown> = {};
  let pages: Awaited<ReturnType<typeof loadPage>>[] = [];

  async function open() {
    const page = await loadPage();
    pages.push(page);
    const heard: [string[], boolean][] = [];
    page.onTaskEvent((ids: string[], jobs: boolean) => heard.push([ids, jobs]));
    await page.refresh();
    void page.stream();
    await settle();
    return { page, heard };
  }

  beforeEach(() => {
    server = fakeServer();
    doc = fakeDoc();
    saved.document = (globalThis as Record<string, unknown>).document;
    saved.fetch = globalThis.fetch;
    Object.assign(globalThis, { document: doc, fetch: server.fetch });
  });
  afterEach(async () => {
    // A stream loop left running would reconnect to the next test's server.
    for (const p of pages) p.state.expired = true;
    pages = [];
    server.end();
    await settle();
    Object.assign(globalThis, saved);
    vi.useRealTimers();
  });

  it("refreshes on each event while shown, as before", async () => {
    const { heard } = await open();
    const from = server.requests.length;
    server.send("tasks", { ids: ["a"] });
    await settle();
    server.send("tasks", { ids: ["b"], jobs: true });
    await settle();
    expect(server.reads(from)).toHaveLength(6);
    expect(heard).toEqual([[["a"], false], [["b"], true]]);
  });

  it("makes no request for events while hidden, one refresh when shown, and then equals a freshly loaded page", async () => {
    const { page, heard } = await open();
    doc.show(true);
    const from = server.requests.length;
    server.rows[0]!.status = "running";
    server.send("tasks", { ids: ["a"] });
    server.rows.push({ task_id: "c", status: "queued" });
    server.send("tasks", { ids: ["c"] });
    server.rows[1]!.status = "failed";
    server.send("tasks", { ids: ["b"], jobs: true });
    await settle();
    expect(server.reads(from)).toEqual([]);
    expect(heard).toEqual([]);

    doc.show(false);
    await settle();
    const caughtUp = server.reads(from);
    expect(caughtUp.map((r) => r.path).sort()).toEqual([
      "/api/status",
      "/api/tasks?status=completed,failed,cancelled&limit=1000",
      "/api/tasks?status=queued,scheduled,submitted,running",
    ].sort());
    expect(heard).toEqual([[["a", "c", "b"], true]]);

    // Shown again with nothing missed: no request.
    doc.show(true);
    doc.show(false);
    await settle();
    expect(server.reads(from)).toHaveLength(3);

    const shown = snapshot(page);
    const fresh = await loadPage();
    await fresh.refresh();
    expect(shown).toEqual(snapshot(fresh));
  });

  it("a reconnect while hidden refreshes once when shown and reloads every open view", async () => {
    const { heard } = await open();
    doc.show(true);
    const from = server.requests.length;
    server.send("tasks", { ids: ["a"], jobs: true });
    await settle();
    server.drop();
    await new Promise((r) => setTimeout(r, 1100));
    await settle();
    server.send("hello");
    await settle();
    expect(server.reads(from)).toEqual([]);
    expect(server.requests.slice(from).map((r) => r.path)).toEqual(["/api/events"]);

    doc.show(false);
    await settle();
    expect(server.reads(from)).toHaveLength(3);
    // The named ids first (the journal drops their cached details), then the
    // reconnect's empty list, which alone reloads the jobs views.
    expect(heard).toEqual([[["a"], false], [[], true]]);
  });
  it("an event without ids while hidden reloads every open view when shown", async () => {
    const { heard } = await open();
    doc.show(true);
    const from = server.requests.length;
    server.send("tasks", {});
    await settle();
    expect(server.reads(from)).toEqual([]);
    doc.show(false);
    await settle();
    expect(server.reads(from)).toHaveLength(3);
    expect(heard).toEqual([[[], true]]);
  });

  it("confirms this page's own write while hidden and has nothing to catch up when shown", async () => {
    const { page, heard } = await open();
    await page.perform({
      id: "a",
      patch: { status: "running" },
      label: "Running…",
      send: async () => ({}),
      confirm: undefined,
      action: "run now",
    });
    doc.show(true);
    const from = server.requests.length;
    server.send("tasks", { ids: ["a"] });
    await settle();
    expect(server.reads(from)).toHaveLength(3);
    expect(page.state.ops.size).toBe(0);
    expect(heard).toEqual([[["a"], false]]);
    doc.show(false);
    await settle();
    expect(server.reads(from)).toHaveLength(3);
  });

  it("a failed catch-up keeps what was missed and the next event while shown catches up", async () => {
    const { page, heard } = await open();
    doc.show(true);
    server.send("tasks", { ids: ["a"] });
    await settle();
    server.fail(true);
    doc.show(false);
    await settle();
    expect(page.state.error).not.toBeNull();
    server.fail(false);
    heard.length = 0;
    const from = server.requests.length;
    server.rows.push({ task_id: "c", status: "queued" });
    server.send("tasks", { ids: ["c"] });
    await settle();
    expect(server.reads(from)).toHaveLength(3);
    expect(heard).toEqual([[["a", "c"], false]]);
    const fresh = await loadPage();
    await fresh.refresh();
    expect(snapshot(page)).toEqual(snapshot(fresh));
  });
});
