/**
 * The locked tick ends the closure rows of a gone owner: a row with no body
 * whose `created` event names a process that ended fails as interrupted,
 * once, with no retry. A row whose owner may live stays: the decision table
 * of `test/fixtures/closure-owner.json`, its `rules` in order. Owner
 * processes are this test's own children, ended only by their recorded pid.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CLOSURE_OWNER_GONE_ERROR, mockGridFeed, ownProcess, Scheduler, TaskStore } from "../src/index.js";
import type { LockedTick, ProcessOwner, TaskStatus } from "../src/index.js";
import { ownerGone, readOwner, tickGone, type OwnerProbe } from "../src/task-events.js";

interface Decision {
  case: string;
  platform?: string;
  owner: ProcessOwner | null;
  process: { own?: boolean; own_started_at?: string; exists: boolean; ps_started_at: string | null } | null;
  outcome: "keep" | "fail";
}

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/closure-owner.json", import.meta.url), "utf8")) as {
  decisions: Decision[];
};

describe("the reader's rule against the fixture's decision table", () => {
  for (const d of FIXTURE.decisions) {
    for (const platform of d.platform ? [d.platform] : ["darwin", "linux"]) {
      it(`${d.case} on ${platform}: ${d.outcome}`, () => {
        const owner = readOwner(d.owner === null ? {} : { owner: d.owner });
        const p = d.process;
        const probe: OwnerProbe = {
          self: p?.own ? { pid: d.owner!.pid, started_at: p.own_started_at! } : { pid: 999_999_999, started_at: "2026-12-23T12:00:00.000Z" },
          platform,
          exists: () => p?.exists ?? true,
          startedAt: () => p?.ps_started_at ?? undefined,
        };
        expect(owner !== undefined && ownerGone(owner, probe) ? "fail" : "keep").toBe(d.outcome);
        // The tick lock reads a dispatch's tick fact by the same rules; its own-pid rule differs (the lock is ours).
        if (owner !== undefined && !p?.own) expect(tickGone(owner, probe) === true ? "fail" : "keep", "tickGone").toBe(d.outcome);
      });
    }
  }

  it("a tick fact: gone, running or undecided, never a pid below 1 signalled; a tick with no start time is gone only when no process has its pid", () => {
    const probe = (over: Partial<OwnerProbe> = {}): OwnerProbe => ({
      self: { pid: 999_999_999, started_at: "2026-12-23T12:00:00.000Z" },
      platform: "linux",
      exists: () => true,
      startedAt: () => "2026-12-23T10:00:00.000Z",
      ...over,
    });
    const exists = vi.fn(() => false);
    for (const pid of [0, -1, 1.5]) expect(tickGone({ pid, started_at: "2026-12-23T10:00:00.000Z" }, probe({ exists })), String(pid)).toBeUndefined();
    expect(exists).not.toHaveBeenCalled();
    expect(tickGone({ pid: 4242 }, probe({ exists }))).toBe(true);
    expect(tickGone({ pid: 4242 }, probe())).toBeUndefined();
    expect(tickGone({ pid: 4242, started_at: "2026-12-23T10:00:00.000Z" }, probe({ startedAt: () => undefined }))).toBeUndefined();
    expect(tickGone({ pid: 1, started_at: "2026-12-23T10:00:00.000Z" }, probe())).toBe(false);
    expect(tickGone({ pid: 999_999_999, started_at: "2026-12-23T12:00:00.000Z" }, probe())).toBe(true);
  });

  it("reads no malformed fact: a pid of 0, -1, 1.5 or a string, a started_at that does not parse or is not a string", () => {
    for (const owner of [{ pid: 0 }, { pid: -1 }, { pid: 1.5 }, { pid: "4242" }, { pid: 4242, started_at: "soon" }, { pid: 4242, started_at: 17 }, "4242", null]) {
      const details = { owner: typeof owner === "object" && owner ? { started_at: "2026-12-23T10:00:00.000Z", ...owner } : owner };
      expect(readOwner(details), JSON.stringify(owner)).toBeUndefined();
    }
  });
});

let dir: string;
let dbPath: string;
let store: TaskStore;
const children: ChildProcess[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-dead-owner-"));
  dbPath = join(dir, "queue.db");
  store = new TaskStore({ dbPath });
});
afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * The pid of a child this test started and waited for: no process has it
 * now. The wait is bounded: a synchronous wait blocks the test timeout.
 */
function exitedPid(): number {
  const out = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8", timeout: 10_000 });
  const pid = Number(out.stdout);
  if (out.status !== 0 || !Number.isInteger(pid) || pid < 1) {
    throw new Error(`the child that gives an exited pid did not exit cleanly within 10 s: ${out.error?.message ?? out.signal ?? out.status}`);
  }
  return pid;
}

/** A child that waits until this test ends it (by its recorded pid). */
function liveChild(): number {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  children.push(child);
  return child.pid!;
}

const STARTED = "2026-12-23T10:00:00.000Z";

/** A closure row (no body) as a library process writes it, with `owner` in its `created` event, or none. */
function closureRow(taskId: string, status: TaskStatus, owner: ProcessOwner | null): void {
  const deadline = new Date(Date.now() + 6 * 3_600_000).toISOString();
  store.upsert(
    {
      taskId,
      status,
      enqueuedAt: new Date(Date.now() - 60_000).toISOString(),
      region: "US-MIDA-PJM",
      deadline,
      ...(status === "scheduled" ? { scheduledFor: new Date(Date.now() + 3_600_000).toISOString() } : {}),
    },
    { kind: "created", details: { deadline, ...(owner ? { owner } : {}) } },
  );
}

/** A scheduler under a locked tick whose `ps` read is `startedAt` (counted). */
function lockedScheduler(startedAt: (pid: number) => string | undefined = () => undefined): { s: Scheduler; psReads: number[] } {
  const psReads: number[] = [];
  const lockedTick: LockedTick = {
    tick: { id: "this-tick", ...ownProcess() },
    isRunning: () => true,
    startedAt: (pid) => {
      psReads.push(pid);
      return startedAt(pid);
    },
  };
  return { s: new Scheduler({ store: new TaskStore({ dbPath }), feed: mockGridFeed(), signing: false, lockedTick }), psReads };
}

const failedEvents = (taskId: string) => store.listTaskEvents(taskId).filter((e) => e.kind === "failed");
const later = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();

describe("the locked tick and a closure row's owner", () => {
  it("owner exited: a scheduled, a queued and a running row fail as interrupted, each listed once; a second tick changes nothing", async () => {
    const owner = { pid: exitedPid(), started_at: STARTED };
    closureRow("s", "scheduled", owner);
    closureRow("q", "queued", owner);
    closureRow("r", "running", owner);
    const { s, psReads } = lockedScheduler();
    try {
      const result = await s.tick({});
      expect(result.failed).toBe(3);
      expect(result.results.map((e) => e.taskId).sort()).toEqual(["q", "r", "s"]);
      for (const id of ["q", "r", "s"]) {
        const row = store.get(id)!;
        expect(row.status, id).toBe("failed");
        expect(row.error).toBe(CLOSURE_OWNER_GONE_ERROR);
        expect(failedEvents(id)).toHaveLength(1);
        expect(failedEvents(id)[0]!.details).toMatchObject({ reason: "interrupted", failure_class: "interrupted" });
      }
      expect(psReads, "a gone pid needs no ps").toEqual([]);
      const again = await s.tick({});
      expect(again.failed).toBe(0);
      for (const id of ["q", "r", "s"]) expect(failedEvents(id)).toHaveLength(1);
    } finally {
      s.shutdown();
    }
  });

  it("owner alive, as ps reads it: the row stays; one ps read for two rows of one pid", async () => {
    const pid = liveChild();
    closureRow("a", "scheduled", { pid, started_at: STARTED });
    closureRow("b", "queued", { pid, started_at: STARTED });
    const { s, psReads } = lockedScheduler(() => later(STARTED, 1_000));
    try {
      expect((await s.tick({})).failed).toBe(0);
      expect(store.get("a")!.status).toBe("scheduled");
      expect(store.get("b")!.status).toBe("queued");
      expect(psReads).toEqual([pid]);
    } finally {
      s.shutdown();
    }
  });

  it("pid reused (ps reads a start 10 s later): fails where ps stores the start time (macOS), stays elsewhere; 10 s earlier stays", async () => {
    const pid = liveChild();
    closureRow("later", "scheduled", { pid, started_at: STARTED });
    const { s } = lockedScheduler(() => later(STARTED, 10_000));
    try {
      await s.tick({});
      expect(store.get("later")!.status).toBe(process.platform === "darwin" ? "failed" : "scheduled");
    } finally {
      s.shutdown();
    }
    closureRow("earlier", "scheduled", { pid, started_at: STARTED });
    const earlier = lockedScheduler(() => later(STARTED, -10_000)).s;
    try {
      await earlier.tick({});
      expect(store.get("earlier")!.status).toBe("scheduled");
    } finally {
      earlier.shutdown();
    }
  });

  it("another user's live process (signal 0 answers EPERM) with the recorded start: the row stays", async (ctx) => {
    const probe = spawnSync("ps", ["-o", "user=", "-p", "1"], { encoding: "utf8", timeout: 10_000 });
    if (probe.status !== 0 || probe.stdout.trim() === "" || process.getuid?.() === 0) ctx.skip();
    closureRow("other", "scheduled", { pid: 1, started_at: STARTED });
    const { s } = lockedScheduler(() => STARTED);
    try {
      await s.tick({});
      expect(store.get("other")!.status).toBe("scheduled");
    } finally {
      s.shutdown();
    }
  });

  it("a slow ps: once this tick's reads took 10 s, the other owners read as unknown and their rows stay", async () => {
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const pids = [liveChild(), liveChild(), liveChild()];
    pids.forEach((pid, i) => closureRow(`slow-${i}`, "scheduled", { pid, started_at: STARTED }));
    const { s, psReads } = lockedScheduler(() => {
      clock += 6_000;
      return STARTED;
    });
    try {
      await s.tick({});
      expect(psReads).toHaveLength(2);
      for (let i = 0; i < 3; i++) expect(store.get(`slow-${i}`)!.status).toBe("scheduled");
    } finally {
      s.shutdown();
      vi.restoreAllMocks();
    }
  });

  it("the tick lock rule reads through the same probe: its ps reads count against the tick's 10 s budget", async () => {
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const pids = [liveChild(), liveChild(), liveChild()];
    closureRow("slow-0", "scheduled", { pid: pids[0]!, started_at: STARTED });
    closureRow("slow-1", "scheduled", { pid: pids[1]!, started_at: STARTED });
    store.upsert(
      {
        taskId: "live-tick",
        status: "running",
        enqueuedAt: new Date(Date.now() - 60_000).toISOString(),
        region: "US-MIDA-PJM",
        bodyJson: JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "", command: { run: "true", origin: "cli" } }),
        deadline: new Date(Date.now() + 3_600_000).toISOString(),
      },
      { kind: "dispatched", actor: "tick", details: { tick: { id: "other-tick", pid: pids[2]!, started_at: STARTED } } },
    );
    const psReads: number[] = [];
    const lockedTick: LockedTick = {
      tick: { id: "this-tick", ...ownProcess() },
      isRunning: (tick, probe) => {
        const gone = tickGone(tick, probe);
        return gone === undefined ? undefined : !gone;
      },
      startedAt: (pid) => {
        psReads.push(pid);
        clock += 6_000;
        return STARTED;
      },
    };
    const s = new Scheduler({ store: new TaskStore({ dbPath }), feed: mockGridFeed(), signing: false, lockedTick });
    try {
      await s.tick({});
      expect(psReads).toHaveLength(2);
      expect(store.get("live-tick")!.status).toBe("running");
    } finally {
      s.shutdown();
      vi.restoreAllMocks();
    }
  });

  it("ps cannot read a live pid's start time: the row stays", async () => {
    closureRow("unknown", "scheduled", { pid: liveChild(), started_at: STARTED });
    const { s } = lockedScheduler(() => undefined);
    try {
      await s.tick({});
      expect(store.get("unknown")!.status).toBe("scheduled");
    } finally {
      s.shutdown();
    }
  });

  it("no owner fact (an older runtime) or a malformed one: the row stays and no process is read", async () => {
    closureRow("none", "scheduled", null);
    closureRow("bad", "scheduled", { pid: -1, started_at: STARTED });
    const { s, psReads } = lockedScheduler();
    try {
      await s.tick({});
      expect(store.get("none")!.status).toBe("scheduled");
      expect(store.get("bad")!.status).toBe("scheduled");
      expect(psReads).toEqual([]);
    } finally {
      s.shutdown();
    }
  });

  it("this process's own closure row stays (it holds the closure); an earlier process with this pid is gone", async () => {
    const { s } = lockedScheduler();
    try {
      const own = s.enqueue(async () => "x", { deadline: new Date(Date.now() + 6 * 3_600_000) });
      closureRow("earlier-self", "scheduled", { pid: process.pid, started_at: later(ownProcess().started_at, -3_600_000) });
      await s.tick({});
      expect(store.get(own.taskId)!.status).not.toBe("failed");
      expect(store.get("earlier-self")!.status).toBe("failed");
    } finally {
      s.shutdown();
    }
  });

  it("a row with a body is never read as a closure row, whatever its created event says", async () => {
    const deadline = new Date(Date.now() + 6 * 3_600_000).toISOString();
    store.upsert(
      {
        taskId: "body",
        status: "scheduled",
        enqueuedAt: new Date().toISOString(),
        region: "US-MIDA-PJM",
        deadline,
        scheduledFor: new Date(Date.now() + 3_600_000).toISOString(),
        bodyJson: JSON.stringify({ type: "provider_call", provider: "ollama", model: "m", prompt: "p" }),
      },
      { kind: "created", details: { deadline, owner: { pid: exitedPid(), started_at: STARTED } } },
    );
    const { s } = lockedScheduler();
    try {
      await s.tick({});
      expect(store.get("body")!.status).toBe("scheduled");
    } finally {
      s.shutdown();
    }
  });

  it("another writer cancels the row after the read: no failure, no notice", async () => {
    const pid = liveChild();
    closureRow("raced", "scheduled", { pid, started_at: STARTED });
    const other = new TaskStore({ dbPath });
    const { s } = lockedScheduler(() => {
      const row = other.get("raced")!;
      other.transitionIf({ ...row, status: "cancelled" }, ["scheduled"]);
      return later(STARTED, 10_000);
    });
    try {
      const result = await s.tick({});
      expect(result.results).toEqual([]);
      expect(store.get("raced")!.status).toBe("cancelled");
      expect(failedEvents("raced")).toHaveLength(0);
    } finally {
      s.shutdown();
      other.close();
    }
  });

  it("two ticks on one row at once: it fails once, one entry", async (ctx) => {
    if (process.platform !== "darwin") ctx.skip();
    const pid = liveChild();
    closureRow("both", "scheduled", { pid, started_at: STARTED });
    const b = lockedScheduler(() => later(STARTED, 10_000)).s;
    let second: Promise<{ failed: number }> | undefined;
    const { s: a } = lockedScheduler(() => {
      // B reads and fails the row between A's read and A's write.
      second ??= b.tick({});
      return later(STARTED, 10_000);
    });
    try {
      const first = await a.tick({});
      const other = await second!;
      expect(first.failed + other.failed).toBe(1);
      expect(failedEvents("both")).toHaveLength(1);
    } finally {
      a.shutdown();
      b.shutdown();
    }
  });

  it("an idle tick on an empty ledger reads no process", async () => {
    const { s, psReads } = lockedScheduler();
    try {
      expect((await s.tick({})).results).toEqual([]);
      expect(psReads).toEqual([]);
    } finally {
      s.shutdown();
    }
  });
});
