/**
 * The Agenda's group acts (redesign U17): `POST /api/view/bulk` changes
 * exactly the rows the person saw; a row that changed since is skipped and
 * named in one sentence.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockGridFeed, Scheduler, TaskStore, type TaskRecord } from "@tidegap/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { handleApi, type ApiContext } from "../src/ui/api.js";
import { ClientRegistry } from "../src/ui/clients.js";
import { startUiServer, type UiServer } from "../src/ui/server.js";
import { BULK_PER_MINUTE, outcomeLine } from "../src/ui/views/bulk.js";

const MIN = 60_000;
const T0 = Date.parse("2026-12-05T11:40:00+01:00");
const iso = (ms: number) => new Date(ms).toISOString();

function row(id: string, extra: Partial<TaskRecord<unknown>>): TaskRecord<unknown> {
  return {
    taskId: id,
    status: "completed",
    enqueuedAt: iso(T0 - 600 * MIN),
    completedAt: iso(T0 - 10 * MIN),
    region: "FR",
    title: `Task ${id}`,
    bodyJson: JSON.stringify({ type: "provider_call", provider: "anthropic", model: "m", prompt: `p ${id}` }),
    ...extra,
  };
}

describe("POST /api/view/bulk", () => {
  let dir: string;
  let store: TaskStore;
  let scheduler: Scheduler;
  let ctx: ApiContext;
  let actor = 0;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-bulk-"));
    const dbPath = join(dir, "queue.db");
    store = new TaskStore({ dbPath });
    scheduler = new Scheduler({ dbPath, feed: mockGridFeed(), defaultRegion: "FR", signing: false, eager: false });
    // Each test its own caller, so the rate limit of one does not reach the next.
    ctx = { store, dbPath, feed: mockGridFeed(), defaultRegion: "FR", quota: () => ({}), daemonStatus: () => "unknown", now: () => new Date(T0), scheduler, caller: "page", actor: `client:test-${++actor}` };
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const post = (body: Record<string, unknown>) => handleApi(ctx, "POST", "/api/view/bulk", new URLSearchParams(), body);

  it("marks 20 results read in one request", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `r${i}`);
    ids.forEach((id) => store.upsert(row(id, {})));
    const out = await post({ act: "read", group: "results", version: store.ledgerChangeCount(), ids });
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ done: 20, skipped: [], line: "Marked 20 results read." });
    expect(out.changedIds).toEqual(ids);
    expect(store.countUnread({ status: "completed" })).toBe(0);
  });

  it("dismisses 5 failures", async () => {
    const ids = Array.from({ length: 5 }, (_, i) => `f${i}`);
    ids.forEach((id) => store.upsert(row(id, { status: "failed", error: "boom" })));
    const out = await post({ act: "dismiss", group: "failed", version: store.ledgerChangeCount(), ids });
    expect(out.body).toMatchObject({ done: 5, line: "Dismissed 5 failures." });
    expect(store.countUnread({ status: "failed" })).toBe(0);
  });

  it("retries 3 with one already retried: two run, the third already waits", async () => {
    const ids = ["a", "b", "c"];
    ids.forEach((id) => store.upsert(row(id, { status: "failed", error: "Claude Code is not signed in" })));
    const version = store.ledgerChangeCount();
    scheduler.retryLater("c");
    const out = await post({ act: "retry", group: "failed:0123abcd", version, ids });
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ done: 2, already: 1, skipped: [] });
    expect((out.body as any).line).toBe("2 tasks run within 5 minutes. 1 task already waits or runs.");
    expect(out.changedIds).toEqual(["a", "b"]);
    expect(store.get("a")!.status).toBe("scheduled");
    expect(store.get("b")!.status).toBe("scheduled");
  });

  it("a row that changed otherwise is skipped and named; a removed one is counted, not quoted", async () => {
    ["x", "y"].forEach((id) => store.upsert(row(id, {})));
    store.upsert(row("f", { status: "failed", error: "boom" }));
    const version = store.ledgerChangeCount();
    const out = await post({ act: "read", group: "results", version, ids: ["x", "f", "gone"] });
    expect(out.body).toMatchObject({ done: 1, already: 0, skipped: [{ task_id: "f", title: "Task f" }] });
    expect((out.body as any).line).toBe("2 of 3 could not be marked read: “Task f” changed meanwhile; 1 task was removed. Marked 1 result read.");
    expect(out.changedIds).toEqual(["x"]);
    // A failure is never marked read by "read", nor a result by "dismiss".
    expect(store.get("f")!.readAt).toBeUndefined();
    const dismiss = await post({ act: "dismiss", group: "failed", version, ids: ["y"] });
    expect(dismiss.body).toMatchObject({ done: 0, line: "1 of 1 could not be dismissed: “Task y” changed meanwhile. Nothing changed." });
    expect(store.get("y")!.readAt).toBeUndefined();
  });

  it("a second identical request is harmless and says the rows already were", async () => {
    const ids = ["r1", "r2"];
    ids.forEach((id) => store.upsert(row(id, {})));
    const body = { act: "read", group: "results", version: store.ledgerChangeCount(), ids };
    expect((await post(body)).body).toMatchObject({ done: 2, line: "Marked 2 results read." });
    const first = store.get("r1")!.readAt;
    const again = await post(body);
    expect(again.body).toMatchObject({ done: 0, already: 2, skipped: [], line: "2 results were already read." });
    expect(again.changedIds).toBeUndefined();
    expect(store.get("r1")!.readAt).toBe(first);
  });

  it("marks read in one write: the change count moves by one statement's rows, and a throw writes nothing", async () => {
    const ids = Array.from({ length: 5 }, (_, i) => `t${i}`);
    ids.forEach((id) => store.upsert(row(id, {})));
    const real = store.markReadMany.bind(store);
    store.markReadMany = () => {
      throw new Error("disk full");
    };
    await expect(post({ act: "read", group: "results", version: store.ledgerChangeCount(), ids })).rejects.toThrow("disk full");
    expect(store.countUnread({ status: "completed" })).toBe(5);
    store.markReadMany = real;
  });

  it("a retry that fails for another reason stops, says how far it got, and names the written rows", async () => {
    const ids = ["a", "b", "c"];
    ids.forEach((id) => store.upsert(row(id, { status: "failed", error: "boom" })));
    const real = scheduler.retryLater.bind(scheduler);
    scheduler.retryLater = (id, opts) => {
      if (id === "b") throw new Error("disk full");
      return real(id, opts);
    };
    const out = await post({ act: "retry", group: "failed", version: store.ledgerChangeCount(), ids });
    expect(out.status).toBe(500);
    expect(out.body).toMatchObject({ error: "action failed", done: 1, line: "Stopped after 1 task of 3: Tidegap could not retry “Task b”. 1 task runs within 5 minutes." });
    expect(out.changedIds).toEqual(["a"]);
    expect(store.get("c")!.status).toBe("failed");
  });

  it("never retries a command task in a group act", async () => {
    store.upsert(row("cmd", { status: "failed", error: "exit 2", bodyJson: JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "", command: { run: "make" } }) }));
    const out = await post({ act: "retry", group: "failed", version: store.ledgerChangeCount(), ids: ["cmd"] });
    expect(out.body).toMatchObject({ done: 0, line: "1 of 1 could not be retried: “Task cmd” changed meanwhile. Nothing changed." });
    expect(store.get("cmd")!.status).toBe("failed");
  });

  it("refuses a bad body, an extension token and a GET; takes 200 ids, not 201; one act per duplicate", async () => {
    const v = store.ledgerChangeCount();
    expect((await post({ act: "delete", group: "results", version: v, ids: ["a"] })).status).toBe(400);
    expect((await post({ act: "read", group: "failed", version: v, ids: ["a"] })).status).toBe(400);
    expect((await post({ act: "read", group: "results", version: v, ids: [] })).status).toBe(400);
    expect((await post({ act: "read", group: "results", version: v, ids: ["a"], extra: 1 })).status).toBe(400);
    expect((await post({ act: "read", group: "results", version: v + 1, ids: ["a"] })).status).toBe(400);
    expect((await post({ act: "read", group: "results", version: 1.5, ids: ["a"] })).status).toBe(400);
    expect((await post({ act: "read", group: "results", version: -1, ids: ["a"] })).status).toBe(400);
    expect((await post({ act: "read", group: "results", version: v, ids: [7] })).status).toBe(400);
    expect((await post({ act: "read", group: "results", version: v, ids: ["x".repeat(201)] })).status).toBe(400);
    expect((await post({ act: "read", group: "results", version: v, ids: Array.from({ length: 201 }, (_, i) => `n${i}`) })).status).toBe(400);
    const many = Array.from({ length: 200 }, (_, i) => `n${i}`);
    many.forEach((id) => store.upsert(row(id, {})));
    expect((await post({ act: "read", group: "results", version: store.ledgerChangeCount(), ids: many })).body).toMatchObject({ done: 200, line: "Marked 200 results read." });
    // A duplicate id is one act: 2 entries, 1 row.
    many.slice(0, 2).forEach((id) => store.markUnread(id));
    expect((await post({ act: "read", group: "results", version: store.ledgerChangeCount(), ids: ["n0", "n0", "n1"] })).body).toMatchObject({ done: 2, line: "Marked 2 results read." });
    expect((await handleApi(ctx, "GET", "/api/view/bulk", new URLSearchParams())).status).toBe(405);
    ctx = { ...ctx, caller: "extension" };
    expect((await post({ act: "read", group: "results", version: v, ids: ["a"] })).status).toBe(403);
  });

  it("retry on a server without a scheduler is 405; read still works there", async () => {
    store.upsert(row("f", { status: "failed", error: "boom" }));
    const { scheduler: _s, ...readOnly } = ctx;
    ctx = readOnly;
    expect((await post({ act: "retry", group: "failed", version: store.ledgerChangeCount(), ids: ["f"] })).status).toBe(405);
    expect((await post({ act: "dismiss", group: "failed", version: store.ledgerChangeCount(), ids: ["f"] })).body).toMatchObject({ done: 1 });
  });

  it(`limits a caller to ${BULK_PER_MINUTE} group acts a minute, per page server`, async () => {
    store.upsert(row("a", {}));
    const body = { act: "read", group: "results", version: store.ledgerChangeCount(), ids: ["a"] };
    for (let i = 0; i < BULK_PER_MINUTE; i++) expect((await post(body)).status).toBe(200);
    const limited = await post(body);
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ code: "rate_limited" });
    // Another page server (another store) has its own budget for the same caller.
    const other = new TaskStore({ dbPath: join(dir, "other.db") });
    try {
      expect((await handleApi({ ...ctx, store: other }, "POST", "/api/view/bulk", new URLSearchParams(), { ...body, version: 0 })).status).toBe(200);
    } finally {
      other.close();
    }
  });

  it("words the outcome", () => {
    const o = (done: number, already: number, changed: string[], removed = 0) => ({ done, already, changed, removed });
    expect(outcomeLine("read", o(1, 0, []))).toBe("Marked 1 result read.");
    expect(outcomeLine("dismiss", o(0, 0, ["A", "B"]))).toBe("2 of 2 could not be dismissed: “A” and “B” changed meanwhile. Nothing changed.");
    expect(outcomeLine("retry", o(1, 0, ["A", "B", "C", "D"]))).toBe("4 of 5 could not be retried: “A”, “B”, “C” and 1 more changed meanwhile. 1 task runs within 5 minutes.");
    expect(outcomeLine("dismiss", o(0, 3, []))).toBe("3 failures were already dismissed.");
    expect(outcomeLine("read", o(2, 1, [], 2))).toBe("2 of 5 could not be marked read: 2 tasks were removed. Marked 2 results read. 1 result was already read.");
    // Untrusted titles stay one short line.
    expect(outcomeLine("read", o(0, 0, [`a\nb\u0007${"x".repeat(200)}`]))).toMatch(/^1 of 1 could not be marked read: “a b x+…” changed meanwhile\. Nothing changed\.$/);
  });
});

describe("POST /api/view/bulk through the server", () => {
  const TOKEN = "view-bulk-page-token-0123456789";
  let dir: string;
  let ui: UiServer;
  let ext: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-bulk-server-"));
    const assetDir = join(dir, "ui");
    mkdirSync(assetDir);
    writeFileSync(join(assetDir, "index.html"), "<!doctype html><title>tidegap</title>");
    ext = new ClientRegistry(dir).add({ name: "Chrome", kind: "extension" }).token;
    const store = new TaskStore({ dbPath: join(dir, "queue.db") });
    store.upsert(row("a", {}));
    store.close();
    ui = await startUiServer({ token: TOKEN, port: 0, dbPath: join(dir, "queue.db"), stateDir: dir, assetDir, feed: mockGridFeed(), defaultRegion: "FR", quota: () => ({}), daemonStatus: () => "unknown" });
  });
  afterAll(async () => {
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const send = (token: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${ui.url}api/view/bulk`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  it("takes a JSON body from the page, refuses an extension, and names the changed rows to the stream", async () => {
    const version = ((await (await fetch(`${ui.url}api/view/agenda`, { headers: { authorization: `Bearer ${TOKEN}` } })).json()) as { version: number }).version;
    expect((await send(ext, { act: "read", group: "results", version, ids: ["a"] }, { origin: "chrome-extension://abcdefghijklmnop" })).status).toBe(403);
    const ac = new AbortController();
    const stream = await fetch(`${ui.url}api/events`, { headers: { authorization: `Bearer ${TOKEN}` }, signal: ac.signal });
    const reader = stream.body!.getReader();
    let text = "";
    const until = async (re: RegExp) => {
      while (!re.test(text)) text += new TextDecoder().decode((await reader.read()).value);
    };
    await until(/event: hello/);
    const ok = await send(TOKEN, { act: "read", group: "results", version, ids: ["a"] });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ done: 1, line: "Marked 1 result read." });
    await until(/event: tasks\ndata: [^\n]*"a"/);
    ac.abort();
    expect((await fetch(`${ui.url}api/view/bulk`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(415);
    // The page token from an extension's origin, and a foreign origin: refused before the act.
    expect((await send(TOKEN, { act: "read", group: "results", version, ids: ["a"] }, { origin: "chrome-extension://abcdefghijklmnop" })).status).toBe(403);
    expect((await send(TOKEN, { act: "read", group: "results", version, ids: ["a"] }, { origin: "https://example.com" })).status).toBe(403);
  });

  it("takes the Mac app's token", async () => {
    const mac = new ClientRegistry(dir).add({ name: "Mac", kind: "macos" }).token;
    const out = await send(mac, { act: "read", group: "results", version: 0, ids: ["a"] });
    expect(out.status).toBe(200);
    expect(await out.json()).toMatchObject({ done: 0, already: 1 });
  });
});
