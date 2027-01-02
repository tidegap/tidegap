/** What keeps `tidegap update` and `tidegap install` from a ledger, and what keeps the ticks from it meanwhile. */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockGridFeed, parseWorkOwner, Scheduler, TaskStore, WORK_BEAT_MS, WORK_OWNER_META_KEY } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TICK_BUSY_MESSAGE, runTickOnce } from "../src/commands/tick.js";
import { liveRunsLine } from "../src/run/live-work.js";
import { takeTickLock } from "../src/run/tick-lock.js";
import { holdWork, liveWork, type WorkHold } from "../src/run/work-hold.js";

let dir: string;
let dbPath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-hold-"));
  dbPath = join(dir, "queue.db");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function ledger<T>(work: (store: TaskStore) => T): T {
  const store = new TaskStore({ dbPath });
  try {
    return work(store);
  } finally {
    store.close();
  }
}
const row = (taskId: string, status: string) =>
  ({
    taskId,
    status,
    enqueuedAt: new Date(Date.now() - 60_000).toISOString(),
    scheduledFor: new Date(Date.now() - 1_000).toISOString(),
    deadline: new Date(Date.now() + 3_600_000).toISOString(),
    region: "DE",
    bodyJson: JSON.stringify({ type: "provider_call", provider: "anthropic", model: "m", prompt: "p" }),
  }) as never;
const held = (got: ReturnType<typeof holdWork>): WorkHold => {
  if ("why" in got) throw new Error(`refused: ${got.why}`);
  return got;
};
const lockFile = () => `${dbPath}.tick.lock`;

describe("a hold", () => {
  it("keeps out a tick that starts, and one that believes it has the lock; release lets both work again", async () => {
    ledger((store) => store.upsert(row("due", "scheduled")));
    const hold = held(holdWork(dbPath, "update"));
    expect((await runTickOnce({ db: dbPath, envFile: join(dir, "no-env"), notify: false, sleepNow: null })).message).toBe(TICK_BUSY_MESSAGE);
    const dispatch = vi.fn(async (model: string) => ({ text: "ok", model, provider: "anthropic" as const, raw: null }));
    const adapters = { anthropic: { provider: "anthropic" as const, ready: true, dispatch } };
    const tick = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false, lockedTick: { tick: { id: "tick-b", pid: 4242, started_at: new Date().toISOString() }, isRunning: () => true } });
    try {
      expect(await tick.pass(adapters)).toMatchObject({ refused: true, started: [] });
      expect(ledger((store) => store.get("due")!.status)).toBe("scheduled");
      hold.release();
      hold.release();
      expect(existsSync(lockFile())).toBe(false);
      const { started } = await tick.pass(adapters);
      await Promise.all(started.map((run) => run.done));
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally {
      tick.shutdown();
    }
  });

  it("marks the right to start work while it lasts", () => {
    ledger(() => undefined);
    vi.useFakeTimers({ now: Date.now() });
    const hold = held(holdWork(dbPath, "install"));
    const owner = () => parseWorkOwner(ledger((store) => store.getMeta(WORK_OWNER_META_KEY)));
    const first = owner()!;
    expect(first).toMatchObject({ pid: process.pid, kind: "install" });
    vi.advanceTimersByTime(3 * WORK_BEAT_MS);
    expect(owner()!.beat - first.beat).toBeGreaterThanOrEqual(2 * WORK_BEAT_MS);
    hold.release();
    expect(owner()).toBeUndefined();
  });

  describe("whose release meets a busy ledger", () => {
    /** The next `times` tries to give the right back throw. */
    const busy = (times: number) => {
      const write = TaskStore.prototype.setMetaIf;
      vi.spyOn(TaskStore.prototype, "setMetaIf").mockImplementation(function (this: TaskStore, ...args) {
        if (args[0] === WORK_OWNER_META_KEY && times-- > 0) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
        return write.apply(this, args);
      });
    };
    const owned = () => ledger((store) => store.getMeta(WORK_OWNER_META_KEY)) !== undefined;

    it("gives the right back a second later, and ticks work again", async () => {
      ledger((store) => store.upsert(row("due", "scheduled")));
      vi.useFakeTimers({ now: Date.now() });
      const hold = held(holdWork(dbPath, "install"));
      const adapters = { anthropic: { provider: "anthropic" as const, ready: true, dispatch: async (model: string) => ({ text: "ok", model, provider: "anthropic" as const, raw: null }) } };
      const tick = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false, lockedTick: { tick: { id: "tick-b", pid: 4242, started_at: new Date().toISOString() }, isRunning: () => true } });
      try {
        busy(1);
        hold.release();
        expect(existsSync(lockFile())).toBe(false);
        expect(await tick.pass(adapters)).toMatchObject({ refused: true, started: [] });
        vi.advanceTimersByTime(1_000);
        expect(owned()).toBe(false);
        const { started } = await tick.pass(adapters);
        expect(started.map((run) => run.taskId)).toEqual(["due"]);
        await started[0]!.done;
      } finally {
        tick.shutdown();
      }
    });

    it("tries on while the ledger stays busy, and says so once", () => {
      ledger(() => undefined);
      vi.useFakeTimers({ now: Date.now() });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const hold = held(holdWork(dbPath, "install"));
      busy(10);
      hold.release();
      vi.advanceTimersByTime(4 * 60_000);
      expect(owned()).toBe(true);
      vi.advanceTimersByTime(2 * 60_000);
      expect(owned()).toBe(false);
      expect(warn.mock.calls.map(([line]) => line)).toEqual([expect.stringContaining(`no task starts, because this process (${process.pid}) cannot give the ledger back: database is locked`)]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("stops when the ledger is gone, and makes no new one", () => {
      ledger(() => undefined);
      vi.useFakeTimers({ now: Date.now() });
      const hold = held(holdWork(dbPath, "install"));
      busy(1);
      hold.release();
      rmSync(dbPath);
      vi.advanceTimersByTime(60_000);
      expect(existsSync(dbPath)).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("creates no ledger", () => {
    held(holdWork(dbPath, "install")).release();
    expect(existsSync(dbPath)).toBe(false);
  });
});

describe("what refuses a hold, which then leaves nothing behind", () => {
  const refused = (want: unknown) => {
    expect(holdWork(dbPath, "update")).toEqual(want);
    expect(ledger((store) => store.getMeta(WORK_OWNER_META_KEY))).toBeUndefined();
    expect(existsSync(lockFile())).toBe(false);
  };

  it("a live run", () => {
    ledger((store) => store.upsert(row("t-live", "running")));
    expect(liveWork(dbPath)).toEqual({ why: "runs", ids: ["t-live"] });
    refused({ why: "runs", ids: ["t-live"] });
  });

  it("a child that is being ended: its row is failed, its entry is there", () => {
    const owner = { id: "tick-a", pid: 99_999_999, started_at: new Date().toISOString() };
    ledger((store) => {
      store.upsert(row("t-ending", "scheduled"));
      expect(store.claimRun("t-ending", { owner, now: Date.now(), describe: () => ({ long: false, event: { kind: "dispatched", details: { tick: owner } } }) }).claimed).toBe(true);
      store.upsert({ ...store.get("t-ending")!, status: "failed" });
    });
    expect(liveWork(dbPath)).toEqual({ why: "runs", ids: ["t-ending"] });
    refused({ why: "runs", ids: ["t-ending"] });
  });

  it("a list of runs that cannot be read", () => {
    ledger((store) => store.setMeta("run_register", "{ cut"));
    expect(liveWork(dbPath)).toMatchObject({ why: "ledger" });
    refused({ why: "ledger", error: expect.stringContaining("cannot be read") });
  });

  it("a file that is no ledger", () => {
    writeFileSync(dbPath, "no database ".repeat(100));
    expect(liveWork(dbPath)).toMatchObject({ why: "ledger" });
    expect(holdWork(dbPath, "update")).toMatchObject({ why: "ledger" });
    expect(existsSync(lockFile())).toBe(false);
  });

  it("another process that has the tick lock, or the right to start work", () => {
    ledger(() => undefined);
    const lock = takeTickLock(dbPath)!;
    expect(liveWork(dbPath)).toEqual({ why: "tick" });
    expect(holdWork(dbPath, "update")).toEqual({ why: "tick" });
    expect(existsSync(lockFile())).toBe(true);
    lock.release();
    const other = JSON.stringify({ id: "tick-b", pid: process.ppid, kind: "tick", beat: Date.now() });
    ledger((store) => store.setMeta(WORK_OWNER_META_KEY, other));
    expect(holdWork(dbPath, "update")).toEqual({ why: "tick" });
    expect(ledger((store) => store.getMeta(WORK_OWNER_META_KEY))).toBe(other);
    expect(existsSync(lockFile())).toBe(false);
  });
});

it("a sentence names at most five runs", () => {
  expect(liveRunsLine(["a"])).toBe("Still running: a.");
  expect(liveRunsLine(["a", "b", "c", "d", "e", "f", "g"])).toBe("Still running: a, b, c, d, e and 2 more.");
});
