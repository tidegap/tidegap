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

  it("retries 3 with one already retried: two run, the third is skipped and named", async () => {
    const ids = ["a", "b", "c"];
    ids.forEach((id) => store.upsert(row(id, { status: "failed", error: "Claude Code is not signed in" })));
    const version = store.ledgerChangeCount();
    scheduler.retryLater("c");
    const out = await post({ act: "retry", group: "failed:0123abcd", version, ids });
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ done: 2, skipped: [{ task_id: "c", title: "Task c" }] });
    expect((out.body as any).line).toBe("1 of 3 could not be retried: “Task c”; it changed meanwhile. 2 tasks run within 5 minutes.");
    expect(store.get("a")!.status).toBe("scheduled");
    expect(store.get("b")!.status).toBe("scheduled");
  });

  it("a stale version acts on the rows that still apply and names the rest", async () => {
    ["x", "y"].forEach((id) => store.upsert(row(id, {})));
    const version = store.ledgerChangeCount();
    store.markRead("x");
    store.upsert(row("z", {}));
    const out = await post({ act: "read", group: "results", version, ids: ["x", "y"] });
    expect(out.body).toMatchObject({ done: 1, skipped: [{ task_id: "x" }] });
    // A row added after the read is not touched.
    expect(store.get("z")!.readAt).toBeUndefined();
  });

  it("never retries a command task in a group act", async () => {
    store.upsert(row("cmd", { status: "failed", error: "exit 2", bodyJson: JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "", command: { run: "make" } }) }));
    const out = await post({ act: "retry", group: "failed", version: store.ledgerChangeCount(), ids: ["cmd"] });
    expect(out.body).toMatchObject({ done: 0, line: "1 of 1 could not be retried: “Task cmd”; it changed meanwhile. Nothing changed." });
    expect(store.get("cmd")!.status).toBe("failed");
  });

  it("refuses a bad body, an extension token and a GET", async () => {
    expect((await post({ act: "delete", group: "results", version: 0, ids: ["a"] })).status).toBe(400);
    expect((await post({ act: "read", group: "failed", version: 0, ids: ["a"] })).status).toBe(400);
    expect((await post({ act: "read", group: "results", version: 0, ids: [] })).status).toBe(400);
    expect((await post({ act: "read", group: "results", version: 0, ids: ["a"], extra: 1 })).status).toBe(400);
    expect((await post({ act: "read", group: "results", version: 99, ids: ["a"] })).status).toBe(400);
    expect((await handleApi(ctx, "GET", "/api/view/bulk", new URLSearchParams())).status).toBe(405);
    ctx = { ...ctx, caller: "extension" };
    expect((await post({ act: "read", group: "results", version: 0, ids: ["a"] })).status).toBe(403);
  });

  it(`limits a caller to ${BULK_PER_MINUTE} group acts a minute`, async () => {
    store.upsert(row("a", {}));
    const body = { act: "read", group: "results", version: store.ledgerChangeCount(), ids: ["a"] };
    for (let i = 0; i < BULK_PER_MINUTE; i++) expect((await post(body)).status).toBe(200);
    const limited = await post(body);
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ code: "rate_limited" });
  });

  it("words the outcome", () => {
    expect(outcomeLine("read", 1, [])).toBe("Marked 1 result read.");
    expect(outcomeLine("dismiss", 0, [{ title: "A" }, { title: "B" }])).toBe("2 of 2 could not be dismissed: “A” and “B”; they changed meanwhile. Nothing changed.");
    expect(outcomeLine("retry", 1, [{ title: "A" }, { title: "B" }, { title: "C" }, { title: "D" }])).toBe(
      "4 of 5 could not be retried: “A”, “B”, “C” and 1 more; they changed meanwhile. 1 task runs within 5 minutes.",
    );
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
    const ok = await send(TOKEN, { act: "read", group: "results", version, ids: ["a"] });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ done: 1, line: "Marked 1 result read." });
    expect((await fetch(`${ui.url}api/view/bulk`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(415);
  });
});
