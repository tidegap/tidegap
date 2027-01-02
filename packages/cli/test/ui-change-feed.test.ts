/**
 * The page server's change feed (perf wave 2, U11): counter-gated, narrow,
 * only while a client listens. The differential cases run the 0.30.0 feed
 * (copied below, unchanged) and the new one on the same server connection
 * over the same scripted writes and require the same event stream. The rest
 * pin what the new feed reads, what it does with no client, and the client
 * lifecycle: first client after idle, reconnect, two clients, a client that
 * read before it subscribed, a busy ledger.
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { mockGridFeed, Scheduler, TaskStore, type TaskRecord } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleApi, type ApiContext } from "../src/ui/api.js";
import { READ_WINDOW_MS, TaskEvents } from "../src/ui/events.js";
import { startUiServer } from "../src/ui/server.js";
import { freeSlot, startRun } from "./live-run.js";

/** The 0.30.0 change feed, verbatim apart from its name: the reference the new feed must match. */
class LegacyTaskEvents {
  private readonly listeners = new Set<(ids: string[], jobs?: boolean) => void>();
  private fingerprints: Map<string, string>;
  private jobPrints: string;
  private version: number;

  constructor(private readonly store: TaskStore) {
    this.version = store.dataVersion();
    this.fingerprints = this.snapshot();
    this.jobPrints = this.jobSnapshot();
  }

  subscribe(fn: (ids: string[], jobs?: boolean) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(ids: string[], jobs = false): void {
    for (const fn of this.listeners) fn(ids, jobs || undefined);
  }

  poll(): void {
    let v: number;
    try {
      v = this.store.dataVersion();
    } catch {
      return;
    }
    if (v === this.version) return;
    let next: Map<string, string>;
    let jobPrints: string;
    try {
      next = this.snapshot();
      jobPrints = this.jobSnapshot();
    } catch {
      return;
    }
    this.version = v;
    const changed: string[] = [];
    for (const [id, fp] of next) if (this.fingerprints.get(id) !== fp) changed.push(id);
    for (const id of this.fingerprints.keys()) if (!next.has(id)) changed.push(id);
    this.fingerprints = next;
    const jobs = jobPrints !== this.jobPrints;
    this.jobPrints = jobPrints;
    if (changed.length > 0 || jobs) for (const fn of this.listeners) fn(changed, jobs || undefined);
  }

  private jobSnapshot(): string {
    return this.store
      .listJobs()
      .map((j) => `${j.jobId}:${j.revision}`)
      .join(",");
  }

  private snapshot(): Map<string, string> {
    const out = new Map<string, string>();
    for (const r of this.store.list()) {
      out.set(r.taskId, `${r.status}|${r.readAt ?? ""}|${r.scheduledFor ?? ""}|${r.deadline ?? ""}|${r.repeat ?? ""}`);
    }
    return out;
  }
}

interface RawDb {
  exec(sql: string): void;
  prepare(sql: string): { run(...a: unknown[]): unknown };
  close(): void;
}
const requireFn = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const CORE_PACKAGE = join(HERE, "../../core-ts/package.json");

/** A raw connection, as a CLI that knows nothing of the counter writes: node:sqlite, else better-sqlite3. */
function openRawDb(path: string): RawDb {
  try {
    const { DatabaseSync } = requireFn("node:sqlite") as { DatabaseSync: new (p: string) => RawDb };
    return new DatabaseSync(path);
  } catch {
    const Database = createRequire(CORE_PACKAGE)("better-sqlite3") as new (p: string) => RawDb;
    return new Database(path);
  }
}

/** Run raw SQL in a child process (another process, an older writer). */
function childWrite(path: string, sql: string): Promise<void> {
  const script = `
    const { createRequire } = require("node:module");
    const req = createRequire(process.argv[1]);
    let db;
    try { db = new (req("node:sqlite").DatabaseSync)(process.argv[2]); } catch { db = new (req("better-sqlite3"))(process.argv[2]); }
    db.exec("PRAGMA busy_timeout = 10000");
    db.exec(process.argv[3]);
    db.close();
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script, CORE_PACKAGE, path, sql], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`writer exited ${code}: ${err}`))));
  });
}

const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 7, 11, 7, 30);
const spec = (prompt: string) => JSON.stringify({ type: "provider_call", provider: "anthropic", model: "claude-sonnet-4-6", prompt });

function task(id: string, extra: Partial<TaskRecord<unknown>> = {}): TaskRecord<unknown> {
  return {
    taskId: id,
    status: "scheduled",
    enqueuedAt: new Date(NOW - 60_000).toISOString(),
    scheduledFor: new Date(NOW + H).toISOString(),
    deadline: new Date(NOW + 6 * H).toISOString(),
    region: "FR",
    bodyJson: spec(`prompt of ${id}`),
    ...extra,
  };
}

type Event = { ids: string[]; jobs?: boolean };

let dir: string;
let dbPath: string;
let stores: TaskStore[];

function open(): TaskStore {
  const s = new TaskStore({ dbPath });
  stores.push(s);
  return s;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-change-feed-"));
  dbPath = join(dir, "queue.db");
  stores = [];
  const seed = open();
  seed.upsert(task("a"));
  seed.upsert(task("b"));
  seed.upsert(task("done", { status: "completed", completedAt: new Date(NOW - H).toISOString() }));
  seed.upsert(task("bad", { status: "failed", completedAt: new Date(NOW - H).toISOString(), error: "x" }));
});
afterEach(() => {
  vi.useRealTimers();
  for (const s of stores) s.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Both feeds on one server connection `server`, each subscribed once; `step` writes, then polls both. */
function pair(server: TaskStore) {
  const legacy = new LegacyTaskEvents(server);
  const feed = new TaskEvents(server, 60_000);
  const old: Event[] = [];
  const now: Event[] = [];
  legacy.subscribe((ids, jobs) => old.push({ ids, ...(jobs ? { jobs } : {}) }));
  feed.subscribe((ids, jobs) => now.push({ ids, ...(jobs ? { jobs } : {}) }));
  return {
    old,
    now,
    feed,
    /** The server's own write: `emit` on both, as `server.ts` does after an API answer. */
    emit(ids: string[], jobs = false) {
      legacy.emit(ids, jobs);
      feed.emit(ids, jobs);
    },
    poll() {
      legacy.poll();
      feed.poll();
    },
    stop: () => feed.stop(),
  };
}

describe("the new change feed sends the 0.30.0 events (differential)", () => {
  it("every kind of write, through the page server's own API and by other writers", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const server = open();
    const writer = open();
    const scheduler = new Scheduler({ dbPath, feed: mockGridFeed(), eager: false, signing: false });
    const ctx: ApiContext = {
      store: server,
      dbPath,
      feed: mockGridFeed(),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "not_installed",
      scheduler,
      actor: "page",
      canReply: true,
      canAuthorJobs: true,
      jobSecretNames: () => [],
    };
    const p = pair(server);
    const steps: string[] = [];
    const step = async (name: string, fn: () => unknown) => {
      await fn();
      p.poll();
      steps.push(name);
      expect(p.now, name).toEqual(p.old);
    };
    /** An API write as the server makes it: the answer, then `emit` with what it changed. */
    const api = async (method: string, path: string, body: Record<string, unknown> = {}) => {
      const out = await handleApi(ctx, method, path, new URLSearchParams(), body);
      expect(out.status, `${method} ${path}`).toBeLessThan(300);
      if (out.changedIds || out.jobsChanged) p.emit(out.changedIds ?? [], out.jobsChanged === true);
      return out.body as Record<string, any>;
    };

    // Page server writes (its own connection for read/unread, the action scheduler's for the rest).
    let added = "";
    await step("task add", async () => (added = (await api("POST", "/api/tasks", { prompt: "write the report" })).task_id));
    await step("cancel", () => api("POST", "/api/tasks/a/cancel", {}));
    await step("reschedule", () => api("POST", "/api/tasks/b/reschedule", { at: new Date(NOW + 9 * H).toISOString() }));
    await step("later", () => api("POST", "/api/tasks/b/postpone", { preset: "1h" }));
    await step("read", () => api("POST", "/api/tasks/done/read"));
    await step("unread", () => api("POST", "/api/tasks/done/unread"));
    await step("reply", () => api("POST", "/api/tasks/done/reply", { text: "and the appendix" }));
    let jobId = "";
    let revision = 0;
    await step("job add", async () => {
      const job = await api("POST", "/api/jobs", { title: "Mail triage", cadence: { kind: "daily" }, window: { start: "00:00", end: "08:00" }, time_zone: "Europe/Berlin", runner: "prompt", prompt: "check mail" });
      jobId = job.job_id;
      revision = job.revision;
    });
    await step("job edit", () => api("POST", `/api/jobs/${jobId}/update`, { revision, title: "Mail triage 2" }));
    await step("job pause", () => api("POST", `/api/jobs/${jobId}/pause`));
    await step("job resume", () => api("POST", `/api/jobs/${jobId}/resume`));
    await step("job run now", () => api("POST", `/api/jobs/${jobId}/run-now`));
    await step("job remove", () => api("POST", `/api/jobs/${jobId}/remove`));

    // Other writers: the tick and the CLI (another connection), an older CLI (raw SQL), another process.
    await step("complete", () => writer.upsert({ ...writer.get(added)!, status: "completed", completedAt: new Date(NOW).toISOString() }));
    await step("fail", () => writer.upsert({ ...writer.get("b")!, status: "failed", completedAt: new Date(NOW).toISOString(), error: "boom" }));
    await step("read by another writer", () => writer.markRead(added, new Date(NOW)));
    await step("event only", () => writer.recordEvent("done", { kind: "progress", actor: "tick" }));
    await step("meta only", () => writer.setMeta("channels_heartbeat", String(NOW)));
    await step("meta after an own write", async () => {
      await api("POST", "/api/tasks/bad/read");
      writer.setMeta("channels_heartbeat", String(NOW + 1));
    });
    const raw = openRawDb(dbPath);
    await step("older CLI update", () => raw.prepare("UPDATE tasks SET read_at = NULL WHERE task_id = ?").run(added));
    await step("older CLI insert", () =>
      raw.prepare("INSERT INTO tasks (task_id, status, enqueued_at, region, body_json) VALUES (?, 'queued', ?, 'FR', ?)").run("old-cli", new Date(NOW).toISOString(), spec("x")),
    );
    await step("older CLI delete", () => raw.prepare("DELETE FROM tasks WHERE task_id = ?").run("old-cli"));
    await step("older CLI job write", () => raw.prepare("UPDATE jobs SET revision = revision + 1 WHERE job_id = ?").run(jobId));
    raw.close();
    await step("another process", () => childWrite(dbPath, "UPDATE tasks SET scheduled_for = '2026-12-09T00:00:00.000Z' WHERE task_id = 'a'"));
    await step("another process, meta only", () => childWrite(dbPath, "INSERT OR REPLACE INTO meta (key, value) VALUES ('last_tick_at', 'x')"));
    await step("a transaction", () =>
      writer["tx"](() => {
        writer.upsert(task("t1"));
        writer.upsert(task("t2", { status: "queued" }));
        writer.markRead("bad", new Date(NOW));
        writer.setMeta("readiness", "{}");
      }),
    );
    await step("two writes in the same millisecond", () => {
      writer.upsert(task("same-1", { enqueuedAt: new Date(NOW).toISOString() }));
      writer.upsert(task("same-2", { enqueuedAt: new Date(NOW).toISOString() }));
    });
    await step("a write, then its undo, between two polls", () => {
      writer.upsert({ ...writer.get("t1")!, status: "queued" });
      writer.upsert({ ...writer.get("t1")!, status: "scheduled" });
    });
    await step("nothing", () => undefined);
    scheduler.shutdown();
    p.stop();
    expect(steps).toHaveLength(29);
    // The feed was exercised: events for tasks, for jobs, and none for meta-only commits.
    expect(p.now.some((e) => e.jobs)).toBe(true);
    expect(p.now.filter((e) => e.ids.includes("same-1") && e.ids.includes("same-2"))).toHaveLength(1);
  }, 60_000);

  it("a seeded random mix of writes and polls", () => {
    const server = open();
    const writer = open();
    const raw = openRawDb(dbPath);
    const p = pair(server);
    let seed = 46;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    const ids = ["a", "b", "done", "bad"];
    const statuses = ["queued", "scheduled", "running", "completed", "failed", "cancelled"] as const;
    for (let i = 0; i < 400; i++) {
      const id = ids[rand(ids.length)]!;
      switch (rand(9)) {
        case 0:
          ids.push(`r${i}`);
          writer.upsert(task(`r${i}`, { enqueuedAt: new Date(NOW + rand(5)).toISOString() }));
          break;
        case 1:
          writer.upsert({ ...writer.get(id)!, status: statuses[rand(statuses.length)]! });
          break;
        case 2:
          if (!writer.markRead(id, new Date(NOW + i))) writer.markUnread(id);
          break;
        case 3:
          writer.setMeta("heartbeat", String(i));
          break;
        case 4:
          writer.recordEvent(id, { kind: "progress", actor: "tick" });
          break;
        case 5:
          // The server's own write, then its emit.
          if (server.markRead(id, new Date(NOW + i)) || server.markUnread(id)) p.emit([id]);
          break;
        case 6:
          raw.prepare("UPDATE tasks SET deadline = ? WHERE task_id = ?").run(new Date(NOW + rand(3) * H).toISOString(), id);
          break;
        case 7:
          raw.prepare("UPDATE tasks SET repeat = ? WHERE task_id = ?").run(["daily", "weekly", null, "bogus"][rand(4)], id);
          break;
        default:
          writer["tx"](() => {
            writer.upsert({ ...writer.get(id)!, scheduledFor: new Date(NOW + rand(4) * H).toISOString() });
            writer.setMeta("tx", String(i));
          });
      }
      if (rand(3) === 0) p.poll();
    }
    p.poll();
    raw.close();
    p.stop();
    expect(p.now.length).toBeGreaterThan(50);
    expect(p.now).toEqual(p.old);
  });
});

describe("what the new feed reads (AE1)", () => {
  it("a meta-only commit costs one counter read; a task commit one fingerprint read and one event", () => {
    const server = open();
    const writer = open();
    const feed = new TaskEvents(server, 60_000);
    const seen: Event[] = [];
    feed.subscribe((ids, jobs) => seen.push({ ids, ...(jobs ? { jobs } : {}) }));
    const count = vi.spyOn(server, "changeCountAndMeta");
    const prints = vi.spyOn(server, "taskFingerprints");
    const list = vi.spyOn(server, "list");
    const jobs = vi.spyOn(server, "listJobs");

    writer.setMeta("channels_heartbeat", "1");
    feed.poll();
    expect([count.mock.calls.length, prints.mock.calls.length, list.mock.calls.length, jobs.mock.calls.length]).toEqual([1, 0, 0, 0]);
    expect(seen).toEqual([]);

    writer.markRead("done", new Date(NOW));
    feed.poll();
    expect([count.mock.calls.length, prints.mock.calls.length, list.mock.calls.length, jobs.mock.calls.length]).toEqual([2, 1, 0, 1]);
    expect(seen).toEqual([{ ids: ["done"] }]);

    // No commit at all: not even the counter.
    feed.poll();
    expect(count.mock.calls.length).toBe(2);
    feed.stop();
  });

  it("with no client: no read on a commit, no timer, no snapshot", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const server = open();
    const writer = open();
    const spies = (["dataVersion", "changeCountAndMeta", "taskFingerprints", "list", "listJobs"] as const).map((m) => vi.spyOn(server, m));
    const feed = new TaskEvents(server, 50);
    feed.start();
    for (let i = 0; i < 5; i++) {
      writer.upsert(task(`n${i}`));
      writer.setMeta("heartbeat", String(i));
      vi.advanceTimersByTime(100);
      feed.poll();
    }
    expect(spies.map((s) => s.mock.calls.length)).toEqual([0, 0, 0, 0, 0]);
    expect(vi.getTimerCount()).toBe(0);

    // A client comes and goes: the timer runs only while it listens.
    const off = feed.subscribe(() => {});
    expect(vi.getTimerCount()).toBe(1);
    off();
    expect(vi.getTimerCount()).toBe(0);
    feed.stop();
  });
});

describe("the client lifecycle", () => {
  it("the first client after an idle period starts from the current state and hears the next change only", () => {
    const server = open();
    const writer = open();
    const feed = new TaskEvents(server, 60_000);
    feed.start();
    writer.upsert(task("while-idle"));
    writer.markRead("done", new Date(NOW));
    const seen: Event[] = [];
    feed.subscribe((ids, jobs) => seen.push({ ids, ...(jobs ? { jobs } : {}) }));
    feed.poll();
    expect(seen).toEqual([]);
    writer.upsert({ ...writer.get("a")!, status: "cancelled" });
    feed.poll();
    expect(seen).toEqual([{ ids: ["a"] }]);
    feed.stop();
  });

  it("a reconnect: no event for the changes while it was away (its reconnect refresh reads them), then events again", () => {
    const server = open();
    const writer = open();
    const feed = new TaskEvents(server, 60_000);
    const seen: Event[] = [];
    const listen = () => feed.subscribe((ids, jobs) => seen.push({ ids, ...(jobs ? { jobs } : {}) }));
    const off = listen();
    writer.upsert({ ...writer.get("a")!, status: "running" });
    feed.poll();
    off();
    writer.upsert({ ...writer.get("b")!, status: "running" });
    listen();
    feed.poll();
    writer.upsert({ ...writer.get("a")!, status: "completed", completedAt: new Date(NOW).toISOString() });
    feed.poll();
    expect(seen).toEqual([{ ids: ["a"] }, { ids: ["a"] }]);
    feed.stop();
  });

  it("two clients hear the same events; one leaving keeps the other's baseline", () => {
    const server = open();
    const writer = open();
    const feed = new TaskEvents(server, 60_000);
    const one: string[][] = [];
    const two: string[][] = [];
    const offOne = feed.subscribe((ids) => one.push(ids));
    writer.upsert({ ...writer.get("a")!, status: "running" });
    feed.subscribe((ids) => two.push(ids));
    feed.poll();
    offOne();
    writer.upsert({ ...writer.get("b")!, status: "running" });
    feed.poll();
    // The second client joined after the first change and before the poll: it hears it, as in 0.30.0.
    expect(one).toEqual([["a"]]);
    expect(two).toEqual([["a"], ["b"]]);
    feed.stop();
  });

  it("a client that read before it subscribed, with a commit in between, is told to reload everything", () => {
    const server = open();
    const writer = open();
    const feed = new TaskEvents(server, 60_000);
    feed.noteRead(); // the client's first list read, before its stream
    writer.upsert({ ...writer.get("a")!, status: "running" });
    const seen: Event[] = [];
    feed.subscribe((ids, jobs) => seen.push({ ids, ...(jobs ? { jobs } : {}) }));
    feed.poll();
    expect(seen).toEqual([{ ids: [], jobs: true }]);
    // Only once; later changes come by id.
    writer.upsert({ ...writer.get("b")!, status: "running" });
    feed.poll();
    expect(seen).toEqual([{ ids: [], jobs: true }, { ids: ["b"] }]);
    feed.stop();
  });

  it("no commit between the read and the subscription: no reload; a read older than the window does not count", () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const server = open();
    const writer = open();
    const feed = new TaskEvents(server, 60_000);
    const seen: string[][] = [];
    feed.noteRead();
    let off = feed.subscribe((ids) => seen.push(ids));
    feed.poll();
    expect(seen).toEqual([]);
    off();
    feed.noteRead();
    writer.upsert({ ...writer.get("a")!, status: "running" });
    vi.setSystemTime(NOW + READ_WINDOW_MS + 1);
    off = feed.subscribe((ids) => seen.push(ids));
    feed.poll();
    expect(seen).toEqual([]);
    feed.stop();
  });

  it("the oldest read in the window wins: a later read cannot hide a commit an earlier one missed", () => {
    const server = open();
    const writer = open();
    const feed = new TaskEvents(server, 60_000);
    feed.noteRead();
    writer.upsert({ ...writer.get("a")!, status: "running" });
    feed.noteRead();
    const seen: string[][] = [];
    feed.subscribe((ids) => seen.push(ids));
    feed.poll();
    expect(seen).toEqual([[]]);
    feed.stop();
  });

  it("a client that read while another listened is told to reload when a change reached only the other one", () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const server = open();
    const writer = open();
    const feed = new TaskEvents(server, 60_000);
    const other: string[][] = [];
    const offOther = feed.subscribe((ids) => other.push(ids));
    feed.noteRead(); // a new tab's list read, while the Mac app listens
    writer.upsert({ ...writer.get("a")!, status: "running" });
    feed.poll(); // told to the Mac app only
    const tab: string[][] = [];
    const offTab = feed.subscribe((ids) => tab.push(ids));
    feed.poll();
    expect(other).toEqual([["a"]]);
    expect(tab).toEqual([[]]);
    offTab();
    // The same read, the change told to a client that then left, before the tab subscribes.
    offOther();
    const late: string[][] = [];
    feed.subscribe((ids) => late.push(ids));
    feed.poll();
    expect(late).toEqual([[]]);
    feed.stop();
  });

  it("a client that read while another listened, which then left before a commit, is told to reload everything; an older read does not count", () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const server = open();
    const writer = open();
    const feed = new TaskEvents(server, 60_000);
    const offOther = feed.subscribe(() => {});
    feed.noteRead();
    offOther();
    writer.upsert({ ...writer.get("a")!, status: "running" });
    const seen: string[][] = [];
    const off = feed.subscribe((ids) => seen.push(ids));
    feed.poll();
    expect(seen).toEqual([[]]);
    off();
    const offAgain = feed.subscribe(() => {});
    feed.noteRead();
    vi.setSystemTime(NOW + READ_WINDOW_MS + 1);
    offAgain();
    writer.upsert({ ...writer.get("b")!, status: "running" });
    feed.subscribe((ids) => seen.push(ids));
    feed.poll();
    expect(seen).toEqual([[]]);
    feed.stop();
  });

  it("a steady poller does not pin an old counter: only the reads of the window count", () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const server = open();
    const writer = open();
    const feed = new TaskEvents(server, 60_000);
    feed.noteRead();
    writer.upsert({ ...writer.get("a")!, status: "running" });
    // An extension polls every 5 s for longer than the window, with no stream.
    for (let t = 5_000; t <= READ_WINDOW_MS + 10_000; t += 5_000) {
      vi.setSystemTime(NOW + t);
      feed.noteRead();
    }
    const seen: string[][] = [];
    feed.subscribe((ids) => seen.push(ids));
    feed.poll();
    expect(seen).toEqual([]);
    feed.stop();
  });

  it("with a client listening, API reads read nothing", () => {
    const server = open();
    const feed = new TaskEvents(server, 60_000);
    feed.subscribe(() => {});
    const count = vi.spyOn(server, "ledgerChangeCount");
    feed.noteRead();
    expect(count).not.toHaveBeenCalled();
    feed.stop();
  });

  it("a busy ledger: a failed counter or fingerprint read keeps the version and retries; a failed baseline is taken later with a reload", () => {
    const server = open();
    const writer = open();
    const feed = new TaskEvents(server, 60_000);
    const seen: string[][] = [];
    const busy = () => {
      throw new Error("SQLITE_BUSY");
    };
    const prints = vi.spyOn(server, "taskFingerprints").mockImplementationOnce(busy);
    feed.subscribe((ids) => seen.push(ids));
    expect(seen).toEqual([]);
    feed.poll(); // the baseline, late: reload everything
    expect(seen).toEqual([[]]);
    expect(prints).toHaveBeenCalledTimes(2);

    writer.upsert({ ...writer.get("a")!, status: "running" });
    vi.spyOn(server, "changeCountAndMeta").mockImplementationOnce(busy);
    feed.poll();
    prints.mockImplementationOnce(busy);
    feed.poll();
    expect(seen).toEqual([[]]);
    feed.poll();
    expect(seen).toEqual([[], ["a"]]);
    feed.stop();
  });
});

describe("a run that starts or ends", () => {
  const due = (id: string) => task(id, { scheduledFor: new Date(Date.now() - 60_000).toISOString() });

  it("names the due tasks too, whose rows do not change; also when only the slot became free", () => {
    const writer = open();
    for (const id of ["run", "wait"]) writer.upsert(due(id));
    writer.upsert(task("planned", { scheduledFor: new Date(Date.now() + H).toISOString() }));
    const feed = new TaskEvents(open(), 60_000);
    const heard: string[][] = [];
    // The seed rows are due or not by the clock of the day.
    feed.subscribe((ids) => heard.push(ids.filter((id) => !["a", "b"].includes(id)).sort()));
    startRun(writer, "run");
    feed.poll();
    // The row ends first, its slot after that: each is a change of the live state.
    writer.upsert({ ...writer.get("run")!, status: "completed", completedAt: new Date().toISOString() });
    feed.poll();
    freeSlot(writer, "run");
    feed.poll();
    feed.poll();
    feed.stop();
    expect(heard).toEqual([["run", "wait"], ["run"], ["run", "wait"]]);
  });

  it("a run ends: the waiting row gets its changed text without a reload", async () => {
    const writer = open();
    for (const id of ["run", "wait"]) writer.upsert(due(id));
    startRun(writer, "run");
    const ui = await startUiServer({
      token: "change-feed-token-0123456789",
      dbPath,
      stateDir: dir,
      assetDir: dir,
      feed: mockGridFeed(),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "not_installed",
      pollMs: 20,
    });
    const headers = { authorization: "Bearer change-feed-token-0123456789" };
    const text = async () => ((await (await fetch(`${ui.url}api/tasks?status=scheduled`, { headers })).json()) as { tasks: Array<{ task_id: string; waits?: string }> }).tasks.find((t) => t.task_id === "wait")!.waits;
    const reader = (await fetch(`${ui.url}api/events`, { headers })).body!.getReader();
    try {
      const dec = new TextDecoder();
      let heard = "";
      const until = async (needle: RegExp) => {
        while (!needle.test(heard)) heard += dec.decode((await reader.read()).value, { stream: true });
      };
      await until(/event: hello/);
      expect(await text()).toBe("waits for a run slot: 1 of 1 in use");
      freeSlot(writer, "run");
      await until(/"ids":\[[^\]]*"wait"/);
      expect(await text()).toBeUndefined();
    } finally {
      await reader.cancel();
      await ui.close();
    }
  });
});

describe("over HTTP", () => {
  it("a slow client that never reads does not hold the others' events; a client connecting mid-commit sees the state after it", async () => {
    const ui = await startUiServer({
      token: "change-feed-token-0123456789",
      dbPath,
      stateDir: dir,
      assetDir: dir,
      feed: mockGridFeed(),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "not_installed",
      pollMs: 20,
    });
    const headers = { authorization: "Bearer change-feed-token-0123456789" };
    const slow = await fetch(`${ui.url}api/events`, { headers });
    const fast = await fetch(`${ui.url}api/events`, { headers });
    const reader = fast.body!.getReader();
    const dec = new TextDecoder();
    let text = "";
    const until = async (needle: string) => {
      while (!text.includes(needle)) text += dec.decode((await reader.read()).value, { stream: true });
    };
    await until("event: hello");
    const writer = open();
    for (let i = 0; i < 50; i++) writer.upsert(task(`bulk-${i}`, { title: "x".repeat(2000) }));
    await until("bulk-49");
    writer.upsert({ ...writer.get("a")!, status: "running" });
    await until('"ids":["a"]');
    expect(slow.status).toBe(200);
    // A client whose list read lands while a commit is in flight reads the committed rows.
    const list = (await (await fetch(`${ui.url}api/tasks?status=running`, { headers })).json()) as { tasks: Array<{ task_id: string }> };
    expect(list.tasks.map((t) => t.task_id)).toEqual(["a"]);
    await reader.cancel();
    await slow.body!.cancel();
    await ui.close();
  });
});
