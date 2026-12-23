/**
 * The ledger is the truth: a schedule_task whose ledger write fails (another
 * process holds the write lock past the busy timeout) leaves nothing in the
 * server's memory, and cancel_all counts only the rows this call cancelled.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LAST_TICK_META_KEY, listJobs, mockGridFeed, Scheduler, TaskStore, writeTickRunners, type GridFeed } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEbbServer, ledgerReadiness } from "../src/server.js";

type TextResult = { content: Array<{ type: string; text: string }>; isError?: boolean };
interface RawDb {
  exec(sql: string): void;
  close(): void;
}

const requireFn = createRequire(import.meta.url);
const H = 3_600_000;
let dir: string;
let dbPath: string;
const closers: Array<() => Promise<void> | void> = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-mcp-busy-"));
  dbPath = join(dir, "queue.db");
});
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * A second connection to the ledger, as another process would hold it, with
 * TaskStore's backend order: node:sqlite, else better-sqlite3 (CI's Node 20),
 * resolved from the core package that depends on it.
 */
function openRawDb(path: string): RawDb {
  try {
    const { DatabaseSync } = requireFn("node:sqlite") as { DatabaseSync: new (p: string) => RawDb };
    return new DatabaseSync(path);
  } catch {
    const Database = createRequire(requireFn.resolve("@tidegap/core/package.json"))("better-sqlite3") as new (p: string) => RawDb;
    return new Database(path);
  }
}

/** The server over a scheduler whose ledger waits 50 ms for a lock (the seam for the 5 s busy timeout). */
async function connect(feed: GridFeed = mockGridFeed()) {
  const store = new TaskStore({ dbPath, busyTimeoutMs: 50 });
  const scheduler = new Scheduler({ actor: "agent:mcp", feed, store });
  const built = createEbbServer({
    feed: mockGridFeed(),
    dbPath,
    scheduler,
    usage: { cachePath: join(dir, "usage.json"), configPath: join(dir, "config"), env: {} },
  });
  const client = new Client({ name: "busy-test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([built.server.connect(a), client.connect(b)]);
  closers.push(async () => {
    await client.close();
    scheduler.shutdown();
  });
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as TextResult;
  return { scheduler, store, call };
}

const text = (r: TextResult) => r.content.map((c) => c.text).join("\n");
const schedule = { prompt: "summarise the week", region: "GB" };

describe("schedule_task on a locked ledger", () => {
  it("answers not queued and leaves nothing in memory; the retry queues it once", async () => {
    // A fresh tick that has no anthropic runner: readiness counts the pending anthropic tasks.
    const meta = new TaskStore({ dbPath });
    const now = new Date();
    meta.setMeta(LAST_TICK_META_KEY, now.toISOString());
    writeTickRunners(meta, { at: now.toISOString(), providers: ["openai"], claude_lookup: "done" });
    closers.push(() => meta.close());
    const { scheduler, call } = await connect();
    const readinessBefore = ledgerReadiness(scheduler, meta, now);

    const raw = openRawDb(dbPath);
    raw.exec("BEGIN IMMEDIATE");
    let rejected: TextResult;
    try {
      rejected = await call("schedule_task", { ...schedule, deadline: new Date(Date.now() + 6 * H).toISOString() });
    } finally {
      raw.exec("ROLLBACK");
      raw.close();
    }
    expect(scheduler.listTasks()).toEqual([]);
    expect(text(await call("check_queue_status", { all: true }))).not.toMatch(/t-[0-9a-f-]{36}/);
    expect(ledgerReadiness(scheduler, meta, now)).toEqual(readinessBefore);
    expect(text(await call("cancel_all", {}))).toBe("Cancelled 0 of 0 queued or scheduled tasks.");
    expect(rejected.isError).toBe(true);
    expect(text(rejected)).toMatch(/^schedule_task rejected: the task was not queued: the ledger is busy/);
    expect(text(rejected)).toContain("Try again");

    const ok = await call("schedule_task", { ...schedule, deadline: new Date(Date.now() + 6 * H).toISOString() });
    expect(ok.isError, text(ok)).toBeFalsy();
    const id = /task_id: (\S+)/.exec(text(ok))![1]!;
    expect(scheduler.listPersistedTasks().map((t) => t.taskId)).toEqual([id]);
    expect(scheduler.listTasks().map((t) => t.taskId)).toEqual([id]);
  });

  it("a dispatch=false placeholder rejected on a locked ledger leaves nothing in memory", async () => {
    const { scheduler, call } = await connect();
    const raw = openRawDb(dbPath);
    raw.exec("BEGIN IMMEDIATE");
    let rejected: TextResult;
    try {
      rejected = await call("schedule_task", {
        ...schedule,
        dispatch: false,
        deadline: new Date(Date.now() + 6 * H).toISOString(),
      });
    } finally {
      raw.exec("ROLLBACK");
      raw.close();
    }
    expect(scheduler.listTasks()).toEqual([]);
    expect(text(await call("cancel_all", {}))).toBe("Cancelled 0 of 0 queued or scheduled tasks.");
    expect(rejected.isError).toBe(true);
    expect(text(rejected)).toMatch(/^schedule_task rejected: the task was not queued: the ledger is busy/);
  });
  it("a busy write after the task was written names the queued task instead of saying not queued", async () => {
    const { scheduler, call } = await connect();
    const enqueue = scheduler.enqueueProviderCall.bind(scheduler);
    vi.spyOn(scheduler, "enqueueProviderCall").mockImplementationOnce(async (spec, opts) => {
      await enqueue(spec, opts);
      throw Object.assign(new Error("database is locked"), { errcode: 5 });
    });
    const r = await call("schedule_task", { ...schedule, deadline: new Date(Date.now() + 6 * H).toISOString() });
    const [row] = scheduler.listPersistedTasks();
    expect(r.isError).toBe(true);
    expect(text(r)).toBe(
      `schedule_task rejected: the ledger is busy (another process held its write lock too long) after the task was written: task_id ${row!.taskId} is ${row!.status} in the ledger. Check it with check_queue_status before you schedule it again.`,
    );
  });
});

/** A feed whose first forecast fetch runs `hook` (another process takes the lock mid-create). */
function hookedFeed(hook: () => void): GridFeed {
  const inner = mockGridFeed();
  let pending: (() => void) | undefined = hook;
  return {
    source: "mock",
    async fetchForecast(region, hours) {
      const run = pending;
      pending = undefined;
      run?.();
      return inner.fetchForecast(region, hours);
    },
  };
}

describe("schedule_task with a job repeat on a locked ledger", () => {
  const daily = { prompt: "summarise the day", repeat: "daily" };
  let raw: RawDb | undefined;
  const lock = () => {
    raw = openRawDb(dbPath);
    raw.exec("BEGIN IMMEDIATE");
  };
  const unlock = () => {
    raw?.exec("ROLLBACK");
    raw?.close();
    raw = undefined;
  };
  afterEach(unlock);

  it("a lock taken during the first forecast fetch names the job it left and invites no retry", async () => {
    const { scheduler, call } = await connect(hookedFeed(lock));
    const r = await call("schedule_task", daily);
    unlock();
    const [job] = listJobs(scheduler);
    expect(job?.status).toBe("active");
    const [run] = scheduler.listPersistedTasks();
    expect(run?.jobId).toBe(job!.jobId);
    expect(r.isError).toBe(true);
    expect(text(r)).toBe(
      `schedule_task rejected: the ledger is busy (another process held its write lock too long) after the job was written: ` +
        `job ${job!.jobId} is in the ledger and its first run is ${run!.taskId}. ` +
        `Check it with check_queue_status (or tidegap jobs) before you schedule it again; end it with cancel_task series=true on ${run!.taskId}.`,
    );
    expect(text(r)).not.toContain("not queued");
    expect(text(r)).not.toContain("Try again");
  });

  it("a lock taken before the job is written answers not queued and leaves no job", async () => {
    const { scheduler, call } = await connect();
    lock();
    const r = await call("schedule_task", daily);
    unlock();
    expect(listJobs(scheduler, { includeRemoved: true })).toEqual([]);
    expect(r.isError).toBe(true);
    expect(text(r)).toBe("schedule_task rejected: the task was not queued: the ledger is busy (another process held its write lock too long). Try again.");
  });

  it("a lock released before the clean-up removes the job and answers not queued", async () => {
    const { scheduler, store, call } = await connect(hookedFeed(lock));
    const write = store.updateJobIf.bind(store);
    vi.spyOn(store, "updateJobIf").mockImplementation((job, revision) => {
      if (job.status === "removed") unlock();
      return write(job, revision);
    });
    const r = await call("schedule_task", daily);
    expect(listJobs(scheduler)).toEqual([]);
    const [job] = listJobs(scheduler, { includeRemoved: true });
    expect(job?.status).toBe("removed");
    expect(scheduler.listPersistedTasks({ jobId: job!.jobId }).map((t) => t.status)).toEqual(["cancelled"]);
    expect(r.isError).toBe(true);
    expect(text(r)).toBe("schedule_task rejected: the task was not queued: the ledger is busy (another process held its write lock too long). Try again.");
  });
});

describe("cancel_all", () => {
  it("does not count a row another process cancelled first", async () => {
    const { scheduler, call } = await connect();
    const r = await call("schedule_task", { ...schedule, deadline: new Date(Date.now() + 6 * H).toISOString() });
    const id = /task_id: (\S+)/.exec(text(r))![1]!;
    // Another process cancels the row right after cancel_all listed it.
    const other = new Scheduler({ actor: "cli", feed: mockGridFeed(), store: new TaskStore({ dbPath }) });
    closers.push(() => other.shutdown());
    const list = scheduler.listPersistedTasks.bind(scheduler);
    vi.spyOn(scheduler, "listPersistedTasks").mockImplementationOnce((filter) => {
      const rows = list(filter);
      other.cancelTask(id);
      return rows;
    });
    expect(text(await call("cancel_all", {}))).toBe(
      `Cancelled 0 of 1 queued or scheduled tasks.\n\nErrors:\n  ${id}: it is cancelled now, not by this call`,
    );
  });
});
