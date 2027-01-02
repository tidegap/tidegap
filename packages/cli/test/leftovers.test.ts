/**
 * What a dead tick left behind: the recorded group is signalled only when
 * pid and start identity match, and nothing of the run is released before
 * the group is empty. The first part runs on a fake machine and a fake
 * clock; the second ends one real child, whose pid the test recorded.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockGridFeed, Scheduler, TaskStore, type RunChild, type RunEntry, type TickDetails } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProbeExec } from "../src/platform/probe.js";
import { signalGroup, type GroupSignalResult } from "../src/process-group.js";
import { childEnv } from "../src/jobs/run-shell.js";
import { CommandAdapter } from "../src/providers/command.js";
import { startIdentity } from "../src/run/child-identity.js";
import { childState, endLeftovers, heldBackLine, heldBackRuns, hostChildReads, releaseRefusal, type ChildReads } from "../src/run/leftovers.js";

/** No process has this pid: it is above the highest one of macOS and Linux. */
const NO_PID = 99_999_999;
const DEAD: TickDetails = { id: "tick-a", pid: NO_PID, started_at: "2026-11-05T09:00:00.000Z" };
const NEXT: TickDetails = { id: "tick-b", pid: process.pid, started_at: "2026-11-05T10:00:00.000Z" };
const KID: RunChild = { pid: 4344, start: "darwin:2026-11-05T09:30:00.000Z" };

let root: string;
let dbPath: string;
let store: TaskStore;
const open: { shutdown(): void }[] = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tidegap-leftovers-")));
  dbPath = join(root, "queue.db");
  store = new TaskStore({ dbPath });
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of open.splice(0)) s.shutdown();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

/** The scheduler of the next locked tick; the dead tick is gone, the child is what `reads` says. */
function nextTick(reads: ChildReads): Scheduler {
  const s = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false, lockedTick: { tick: NEXT, isRunning: () => false, child: (run) => childState(run, reads) } });
  open.push(s);
  return s;
}

/** A command task that the dead tick claimed and whose child it registered. */
async function leftRun(s: Scheduler, child: RunChild | undefined, run = "true"): Promise<string> {
  const { taskId } = await s.enqueueCommandTask({ run, cwd: root }, { deadline: new Date(Date.now() + 6 * 3_600_000), region: "DE" });
  s.runNow(taskId);
  const res = store.claimRun(taskId, { owner: DEAD, now: Date.now(), describe: () => ({ long: false, event: { kind: "dispatched", details: { tick: DEAD } } }) });
  if (!res.claimed) throw new Error(`not claimed: ${res.why}`);
  if (child) expect(store.recordRunStep(taskId, res.dispatchId, { child })).toBe(true);
  return taskId;
}

const settled = (id: string) => store.get(id)!.status !== "running" && !store.runRegister().has(id);

/** The leader of a second group; its run is registered with the start of {@link KID}. */
const OTHER: RunChild = { pid: 4400, start: KID.start };
/** The parent of this tick's parent on the fake machine; its parent is pid 1. */
const GRANDPARENT = NO_PID - 1;

/** A later child of the leader, and a start after every signal of these tests. */
const HELPER_PID = 4345;
const LATER = "darwin:2026-11-05T11:00:00.000Z";

interface MachineOptions {
  /** The start identity of the leader; null: it has ended, or it cannot be read. */
  leader?: (now: number) => string | null;
  /** The same for a second process of the group; none when omitted. */
  helper?: (now: number) => string | null;
  /** False: the process table cannot be read. */
  tableReads?: (now: number) => boolean;
  /** How long one read of the table takes. */
  tableMs?: number;
  /** The start identity of the leader of a second group; no second group when omitted. */
  other?: () => string | null;
  /** The group of this tick or of one of its ancestors, when it is not their own. */
  moved?: (now: number) => [pid: number, pgid: number];
  /** An ancestor of this tick that the table does not list. */
  unlisted?: number;
  probe?: GroupSignalResult;
  endsOn?: "SIGTERM" | "SIGKILL";
  afterMs?: number;
}

/** A machine with one process group or two and the ancestors of this tick, on a clock that only `wait` and a slow read move. */
function machine(opts: MachineOptions = {}) {
  let now = 0;
  const goneAt = new Map<number, number>();
  const sent: string[] = [];
  const leader = () => (opts.leader ? opts.leader(now) : KID.start);
  const reads: ChildReads = {
    signal(pgid, signal) {
      expect(opts.other ? [KID.pid, OTHER.pid] : [KID.pid]).toContain(pgid);
      if (now >= (goneAt.get(pgid) ?? Infinity)) return "gone";
      if (signal !== 0) {
        sent.push(`${signal}@${now}${pgid === OTHER.pid ? " other" : ""}`);
        if (signal === opts.endsOn) goneAt.set(pgid, now + (opts.afterMs ?? 0));
      }
      return opts.probe ?? "sent";
    },
    identity: (pid) => (pid === OTHER.pid ? opts.other!() : leader()),
    table() {
      const ok = opts.tableReads?.(now) ?? true;
      const rows: [pid: number, ppid: number, pgid: number, start: string | null][] = [
        [KID.pid, 1, KID.pid, leader()],
        [HELPER_PID, KID.pid, KID.pid, opts.helper?.(now) ?? null],
        [OTHER.pid, 1, OTHER.pid, opts.other?.() ?? null],
        [process.pid, process.ppid, process.pid, LATER],
        [process.ppid, GRANDPARENT, process.ppid, LATER],
        [GRANDPARENT, 1, GRANDPARENT, LATER],
        [1, 0, 1, LATER],
      ];
      const [movedPid, group] = opts.moved?.(now) ?? [];
      const table = new Map<number, { ppid: number; pgid: number; start: string }>();
      for (const [pid, ppid, pgid, start] of rows) if (start !== null && pid !== opts.unlisted) table.set(pid, { ppid, pgid: pid === movedPid ? group! : pgid, start });
      now += opts.tableMs ?? 0;
      return ok ? table : null;
    },
  };
  return { reads, sent, clock: { now: () => now, wait: async (ms: number) => void (now += ms) }, at: () => now };
}

describe("the child of a dead tick, fake machine", () => {
  it("gets SIGTERM; its run is settled when the group is empty", async () => {
    const m = machine({ endsOn: "SIGTERM", afterMs: 300 });
    const s = nextTick(m.reads);
    const id = await leftRun(s, KID);
    expect(s.deadTickRun(store.get(id)!)).toBe(false);
    await endLeftovers(s, m.reads, { clock: m.clock });
    expect(m.sent).toEqual(["SIGTERM@0"]);
    expect(m.at()).toBe(300);
    await s.tick({});
    expect(settled(id)).toBe(true);
  });

  it("that ignores SIGTERM gets SIGKILL after 5 s, and is settled only when the group is empty", async () => {
    const m = machine({ endsOn: "SIGKILL", afterMs: 200 });
    const s = nextTick(m.reads);
    const id = await leftRun(s, KID);
    await endLeftovers(s, m.reads, { clock: m.clock });
    expect(m.sent).toEqual(["SIGTERM@0", "SIGKILL@5000"]);
    expect(m.at()).toBe(5200);
    await s.tick({});
    expect(settled(id)).toBe(true);
  });

  it("that even SIGKILL does not end is waited for 20 s, and its row stays", async () => {
    const m = machine();
    const s = nextTick(m.reads);
    const id = await leftRun(s, KID);
    expect(await endLeftovers(s, m.reads, { clock: m.clock })).toBe(false);
    await s.tick({});
    expect(m.at()).toBe(20_000);
    expect(store.get(id)!.status).toBe("running");
    expect(store.runRegister().has(id)).toBe(true);
  });

  it("whose pid has another start identity gets no signal, and its run is settled at once", async () => {
    const m = machine({ leader: () => LATER });
    const s = nextTick(m.reads);
    const id = await leftRun(s, KID);
    await endLeftovers(s, m.reads, { clock: m.clock });
    expect(m.sent).toEqual([]);
    expect(m.at()).toBe(0);
    await s.tick({});
    expect(settled(id)).toBe(true);
  });

  it("whose identity changes before SIGKILL gets no SIGKILL", async () => {
    const m = machine({ leader: (now) => (now < 5_000 ? KID.start : LATER) });
    const s = nextTick(m.reads);
    await leftRun(s, KID);
    await endLeftovers(s, m.reads, { clock: m.clock });
    expect(m.sent).toEqual(["SIGTERM@0"]);
  });

  it("whose leader ends on SIGTERM while a process of its group works on gets SIGKILL after 5 s", async () => {
    const m = machine({ leader: (now) => (now === 0 ? KID.start : null), helper: () => KID.start, endsOn: "SIGKILL", afterMs: 200 });
    const s = nextTick(m.reads);
    const id = await leftRun(s, KID);
    await endLeftovers(s, m.reads, { clock: m.clock });
    expect(m.sent).toEqual(["SIGTERM@0", "SIGKILL@5000"]);
    await s.tick({});
    expect(settled(id)).toBe(true);
  });

  it.each([
    ["a group whose processes all started after the SIGTERM", { leader: (now) => (now === 0 ? KID.start : null), helper: (now) => (now === 0 ? null : LATER) }],
    ["a pid of the group that is another process now", { leader: (now) => (now === 0 ? KID.start : null), helper: (now) => (now === 0 ? KID.start : LATER) }],
    ["a process table that cannot be read any more", { leader: (now) => (now === 0 ? KID.start : null), helper: () => KID.start, tableReads: (now) => now === 0 }],
  ] satisfies [string, MachineOptions][])("%s gets no SIGKILL; the row stays and status names it", async (_name, opts) => {
    const m = machine(opts);
    const s = nextTick(m.reads);
    const id = await leftRun(s, KID);
    await endLeftovers(s, m.reads, { clock: m.clock });
    await s.tick({});
    expect(m.sent).toEqual(["SIGTERM@0"]);
    expect(store.get(id)!.status).toBe("running");
    expect(heldBackRuns(store, { tickRuns: false, now: new Date(), reads: m.reads })).toEqual([{ task_id: id, pid: KID.pid, state: "unproved" }]);
  });

  it.each([
    ["the process table cannot be read", { tableReads: () => false }],
    ["this tick runs inside the group", { moved: () => [process.pid, KID.pid] }],
    ["the parent of this tick runs inside the group", { moved: () => [process.ppid, KID.pid] }],
    ["the parent of its parent runs inside the group", { moved: () => [GRANDPARENT, KID.pid] }],
    ["the table does not list the parent of this tick", { unlisted: process.ppid }],
    ["the table does not list the parent of its parent", { unlisted: GRANDPARENT }],
    ["the table does not list pid 1", { unlisted: 1 }],
    ["the read took so long that no SIGKILL would fit", { tableMs: 6_000 }],
  ] satisfies [string, MachineOptions][])("a proven child gets no signal when %s, and its row stays", async (_name, opts) => {
    const m = machine(opts);
    const s = nextTick(m.reads);
    const id = await leftRun(s, KID);
    await endLeftovers(s, m.reads, { clock: m.clock });
    await s.tick({});
    expect(m.sent).toEqual([]);
    expect(store.get(id)!.status).toBe("running");
  });

  it("gets no SIGKILL when an ancestor of this tick is in its group by then", async () => {
    const m = machine({ helper: () => KID.start, moved: (now) => [GRANDPARENT, now === 0 ? GRANDPARENT : KID.pid] });
    const s = nextTick(m.reads);
    await leftRun(s, KID);
    await endLeftovers(s, m.reads, { clock: m.clock });
    expect(m.sent).toEqual(["SIGTERM@0"]);
  });

  it("two at once: each signal follows a read of its own group, so an id reused after the first signal gets none", async () => {
    const m = machine({ other: () => (m.sent.length === 0 ? OTHER.start : LATER), endsOn: "SIGTERM" });
    const s = nextTick(m.reads);
    const [first, second] = [await leftRun(s, KID), await leftRun(s, OTHER)];
    await endLeftovers(s, m.reads, { clock: m.clock });
    expect(m.sent).toEqual(["SIGTERM@0"]);
    await s.tick({});
    expect([settled(first), settled(second)]).toEqual([true, true]);
  });

  it("two at once: the same before SIGKILL", async () => {
    const m = machine({ other: () => (m.sent.length < 3 ? OTHER.start : LATER) });
    const s = nextTick(m.reads);
    await leftRun(s, KID);
    await leftRun(s, OTHER);
    await endLeftovers(s, m.reads, { clock: m.clock });
    expect(m.sent).toEqual(["SIGTERM@0", "SIGTERM@0 other", "SIGKILL@5000"]);
  });

  it("two at once with 5 s a read, the longest: each gets both signals, one after the other", async () => {
    const m = machine({ tableMs: 5_000, other: () => OTHER.start });
    const s = nextTick(m.reads);
    await leftRun(s, KID);
    await leftRun(s, OTHER);
    await endLeftovers(s, m.reads, { clock: m.clock });
    expect(m.sent).toEqual(["SIGTERM@5000", "SIGKILL@15000", "SIGTERM@25000 other", "SIGKILL@35000 other"]);
  });

  it("with slow reads, a group that is never proved does not keep the next one waiting", async () => {
    const m = machine({ tableMs: 5_000, leader: () => null, helper: () => KID.start, other: () => OTHER.start, endsOn: "SIGTERM" });
    const s = nextTick(m.reads);
    const unproved = await leftRun(s, KID);
    const proved = await leftRun(s, OTHER);
    expect(await endLeftovers(s, m.reads, { clock: m.clock })).toBe(true);
    await s.tick({});
    expect(m.sent).toEqual(["SIGTERM@10000 other"]);
    expect([settled(unproved), settled(proved)]).toEqual([false, true]);
  });

  it.each([
    ["before the SIGTERM", 0, []],
    ["before the SIGKILL", 5_000, ["SIGTERM@0"]],
  ])("gets no signal more when another process took the right to start work %s", async (_when, at, sent) => {
    const m = machine();
    const s = nextTick(m.reads);
    const id = await leftRun(s, KID);
    const take = s.takeWork.bind(s);
    vi.spyOn(s, "takeWork").mockImplementation(() => m.at() < at && take());
    await endLeftovers(s, m.reads, { clock: m.clock });
    expect(m.sent).toEqual(sent);
    expect(store.runRegister().has(id)).toBe(true);
  });

  it.each([null, "4344", 7, {}])("an entry whose child is %j stops nothing: the other run is ended, status names both, --release may free it", async (child) => {
    const m = machine({ endsOn: "SIGTERM" });
    const s = nextTick(m.reads);
    const bad = await leftRun(s, undefined);
    const good = await leftRun(s, KID);
    const entries = Object.fromEntries(store.runRegister());
    store.setMeta("run_register", JSON.stringify({ ...entries, [bad]: { ...entries[bad], child } }));
    const look = { rowRuns: true, tickRuns: false, now: new Date(), reads: m.reads };
    const held = heldBackRuns(store, look);
    expect(held).toEqual([{ task_id: bad, pid: undefined, state: "unproved" }, { task_id: good, pid: KID.pid, state: "ending" }]);
    expect(heldBackLine(held[0]!, bad)).toContain(`tidegap queue cancel ${bad} --release`);
    expect(heldBackLine(held[0]!, bad)).not.toContain("undefined");
    await endLeftovers(s, m.reads, { clock: m.clock });
    expect(m.sent).toEqual(["SIGTERM@0"]);
    await s.tick({});
    expect(settled(good)).toBe(true);
    expect(store.get(bad)!.status).toBe("running");
    expect(releaseRefusal(store.runRegister().get(bad)!, look)).toBeUndefined();
  });

  it.each([
    ["a start that is cut", { child: { ...KID, start: KID.start!.slice(0, -5) } }, KID.pid],
    ["a phase that is cut, without a child", { phase: "summ" }, undefined],
    ["a phase that is cut, with a child", { phase: "summ", child: KID }, undefined],
  ])("%s proves nothing: no signal, the row stays, status names it, --release may free it, another task runs", async (_name, damage, pid) => {
    const m = machine();
    const s = nextTick(m.reads);
    const bad = await leftRun(s, undefined);
    const good = await leftRun(s, undefined);
    store.setMeta("run_register", JSON.stringify({ ...Object.fromEntries(store.runRegister()), [bad]: { ...store.runRegister().get(bad)!, ...damage } }));
    await endLeftovers(s, m.reads, { clock: m.clock });
    await s.tick({});
    expect(m.sent).toEqual([]);
    expect(settled(good)).toBe(true);
    expect(store.get(bad)!.status).toBe("running");
    const look = { rowRuns: true, tickRuns: false, now: new Date(), reads: m.reads };
    const held = heldBackRuns(store, look);
    expect(held).toEqual([{ task_id: bad, pid, state: "unproved" }]);
    expect(heldBackLine(held[0]!, bad)).toContain(`tidegap queue cancel ${bad} --release`);
    expect(releaseRefusal(store.runRegister().get(bad)!, look)).toBeUndefined();
  });

  it("status names an entry of the wrong shape also while a tick runs", async () => {
    const m = machine({});
    const id = await leftRun(nextTick(m.reads), KID);
    const entry = store.runRegister().get(id)!;
    store.setMeta("run_register", JSON.stringify({ [id]: { ...entry, dispatchId: "x" } }));
    expect(heldBackRuns(store, { tickRuns: true, now: new Date(), reads: m.reads })).toEqual([{ task_id: id, pid: undefined, state: "unproved" }]);
    expect(m.sent).toEqual([]);
  });

  it("a read that fails for one group does not stop the tick nor the other group", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const m = machine({ other: () => OTHER.start, endsOn: "SIGTERM" });
    const signal = m.reads.signal;
    let broken = true;
    m.reads.signal = (pgid, sig) => {
      if (pgid === KID.pid && broken) throw new TypeError("no answer");
      return signal(pgid, sig);
    };
    const s = nextTick(m.reads);
    const [bad, good] = [await leftRun(s, KID), await leftRun(s, OTHER)];
    await endLeftovers(s, m.reads, { clock: m.clock });
    expect(heldBackRuns(store, { tickRuns: false, now: new Date(), reads: m.reads })).toContainEqual({ task_id: bad, pid: KID.pid, state: "unproved" });
    await s.tick({});
    expect(m.sent).toEqual(["SIGTERM@0 other"]);
    expect(settled(good)).toBe(true);
    broken = false;
    expect(store.runRegister().has(bad)).toBe(true);
  });

  it.each([
    ["the leader is gone and its group has members", { leader: () => null, helper: () => KID.start }, KID],
    ["the group may not be asked", { probe: "denied", leader: () => null }, KID],
    ["no start was recorded", {}, { ...KID, start: null }],
    ["the entry has no start", {}, { pid: KID.pid } as RunChild],
    ["the start is no text", {}, { ...KID, start: 7 } as unknown as RunChild],
  ] satisfies [string, MachineOptions, RunChild][])("%s: no signal, the row stays, status names it, --release may free it", async (_name, opts, child) => {
    const m = machine(opts);
    const s = nextTick(m.reads);
    const id = await leftRun(s, child);
    await endLeftovers(s, m.reads, { clock: m.clock });
    await s.tick({});
    expect(m.sent).toEqual([]);
    expect(store.get(id)!.status).toBe("running");
    const held = heldBackRuns(store, { tickRuns: false, now: new Date(), reads: m.reads });
    expect(held).toEqual([{ task_id: id, pid: KID.pid, state: "unproved" }]);
    expect(heldBackLine(held[0]!, id)).toContain(`tidegap queue cancel ${id} --release`);
    expect(releaseRefusal(store.runRegister().get(id)!, { rowRuns: true, tickRuns: false, reads: m.reads })).toBeUndefined();
  });

  it("a proven child: status promises no end of it, and --release is refused", async () => {
    const m = machine();
    const id = await leftRun(nextTick(m.reads), KID);
    expect(heldBackRuns(store, { tickRuns: false, now: new Date(), reads: m.reads })).toEqual([{ task_id: id, pid: KID.pid, state: "ending" }]);
    const line = heldBackLine({ task_id: id, pid: KID.pid, state: "ending" }, id);
    const refusal = releaseRefusal(store.runRegister().get(id)!, { rowRuns: true, tickRuns: false, reads: m.reads });
    expect(refusal).toContain("still works");
    for (const text of [line, refusal]) expect(text).toContain("The next tick tries to end it; if it stays, end it yourself");
  });

  it("a cancelled run whose owner cannot be judged keeps its entry; status names it, and --release may free it", async () => {
    const m = machine({ probe: "gone" });
    const s = nextTick(m.reads);
    const id = await leftRun(s, KID);
    s.cancelTask(id);
    // The pid exists, and its start time cannot be read.
    const run: RunEntry = { ...store.runRegister().get(id)!, owner: { ...DEAD, pid: process.ppid } };
    store.setMeta("run_register", JSON.stringify({ [id]: run }));
    const unknown = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false, lockedTick: { tick: NEXT, isRunning: () => undefined, child: (r) => childState(r, m.reads) } });
    open.push(unknown);
    expect(unknown.endDeadRuns()).toBe(false);
    const ask = { exec: () => ({ status: 1, stdout: "" }), reads: m.reads };
    const held = heldBackRuns(store, { tickRuns: false, now: new Date(), ...ask });
    expect(held).toEqual([{ task_id: id, pid: process.ppid, state: "owner_unproved" }]);
    expect(heldBackLine(held[0]!, id)).toContain(`tidegap queue cancel ${id} --release`);
    expect(heldBackRuns(store, { tickRuns: true, now: new Date(), ...ask })).toEqual([]);
    expect(releaseRefusal(run, { rowRuns: true, tickRuns: false, ...ask })).toBeUndefined();
    expect(releaseRefusal(run, { rowRuns: true, tickRuns: true, ...ask })).toContain("a tick still runs it");
  });

  it("an ended row whose tick lives and whose child is not proved: status names it, and --release may free it", async () => {
    const m = machine({ leader: () => null, helper: () => KID.start });
    const id = await leftRun(nextTick(m.reads), KID);
    const run: RunEntry = { ...store.runRegister().get(id)!, owner: { ...DEAD, pid: process.pid } };
    store.setMeta("run_register", JSON.stringify({ [id]: run }));
    const look = { tickRuns: true, now: new Date(), reads: m.reads };
    // While the row runs, the tick works on it.
    expect(heldBackRuns(store, look)).toEqual([]);
    expect(releaseRefusal(run, { rowRuns: true, ...look })).toContain("a tick still runs it");
    store.upsert({ ...store.get(id)!, status: "failed" });
    const held = heldBackRuns(store, look);
    expect(held).toEqual([{ task_id: id, pid: KID.pid, state: "unproved" }]);
    expect(heldBackLine(held[0]!, id)).toContain(`tidegap queue cancel ${id} --release`);
    expect(releaseRefusal(run, { rowRuns: false, ...look })).toBeUndefined();
  });

  it("an ended row whose tick lives and ends a proven child: status is silent, and --release is refused with the truth", async () => {
    const m = machine();
    const id = await leftRun(nextTick(m.reads), KID);
    const run: RunEntry = { ...store.runRegister().get(id)!, owner: { ...DEAD, pid: process.pid } };
    store.setMeta("run_register", JSON.stringify({ [id]: run }));
    store.upsert({ ...store.get(id)!, status: "failed" });
    const look = { tickRuns: true, now: new Date(), reads: m.reads };
    expect(heldBackRuns(store, look)).toEqual([]);
    expect(releaseRefusal(run, { rowRuns: false, ...look })).toContain("still works");
  });

  it("a run whose owner lives is not touched, and --release is refused", async () => {
    const m = machine();
    const s = nextTick(m.reads);
    const id = await leftRun(s, KID);
    const live = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false, lockedTick: { tick: NEXT, isRunning: () => true, child: (run) => childState(run, m.reads) } });
    open.push(live);
    await endLeftovers(live, m.reads, { clock: m.clock });
    await live.tick({});
    expect(m.sent).toEqual([]);
    expect(store.get(id)!.status).toBe("running");
    const run: RunEntry = { ...store.runRegister().get(id)!, owner: { ...DEAD, pid: process.pid } };
    expect(releaseRefusal(run, { rowRuns: true, tickRuns: true, reads: m.reads })).toContain("a tick still runs it");
  });

  it.each([0, 1, -5, 1.5])("a recorded pid %s is never asked nor signalled", (pid) => {
    const reads: ChildReads = { signal: () => expect.unreachable(), identity: () => expect.unreachable(), table: () => expect.unreachable() };
    expect(childState({ taskId: "t", long: false, dispatchId: 1, owner: DEAD, phase: "claimed", child: { pid, start: KID.start } }, reads)).toBe("unproved");
  });
});

describe("the child of a dead tick, real processes", () => {
  /** A real `ps`; the default one answers nothing in tests. */
  const exec: ProbeExec = (cmd, args) => {
    const r = spawnSync(cmd, args, { encoding: "utf8" });
    return { status: r.status, stdout: r.stdout };
  };
  /**
   * Writes how many copies of itself are alive. The first copy ignores
   * SIGTERM and works for a minute at most; a later one ends at once.
   */
  const COUNTED = `trap '' TERM; echo $$ >> pids; n=0; for p in $(cat pids); do kill -0 $p 2>/dev/null && n=$((n+1)); done; echo $n >> copies; [ $(wc -l < pids) -gt 1 ] && exit 0; i=0; while [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done`;
  const copies = () => {
    try {
      return readFileSync(join(root, "copies"), "utf8").trim().split("\n");
    } catch {
      return [];
    }
  };
  let first: ChildProcess | undefined;
  afterEach(() => {
    // Only the child this test started, and only while it has not been seen to end.
    if (first?.pid && first.pid > 1 && first.exitCode === null && first.signalCode === null) signalGroup(first.pid, "SIGKILL");
    first = undefined;
  });

  it("is ended before its task runs again: one live copy at most", async () => {
    first = spawn("/bin/sh", ["-c", COUNTED], { cwd: root, detached: true, stdio: "ignore", env: { PATH: "/usr/bin:/bin" } });
    const pid = first.pid!;
    expect(pid).toBeGreaterThan(1);
    const ended = new Promise((resolve) => first!.on("exit", (_code, signal) => resolve(signal)));
    await expect.poll(copies, { timeout: 20_000 }).toEqual(["1"]);
    const start = await startIdentity(pid);
    expect(start).toMatch(/^(darwin|linux):/);

    const reads = hostChildReads(exec);
    const s = nextTick(reads);
    const id = await leftRun(s, { pid, start }, COUNTED);
    const command = new CommandAdapter({ adapters: {}, jobRunner: () => undefined, readSecrets: () => ({ values: {}, missing: [] }), env: childEnv({ PATH: "/usr/bin:/bin", HOME: root }, {}), home: root });
    await s.tick({ command });
    expect(copies()).toEqual(["1"]);

    let now = 0;
    await endLeftovers(s, reads, { clock: { now: () => now, wait: (ms) => ((now += ms), new Promise((r) => setTimeout(r, 20))) } });
    expect(await ended).toBe("SIGKILL");
    expect(signalGroup(pid, 0)).toBe("gone");

    await s.tick({ command });
    if (store.get(id)!.status === "scheduled") {
      s.runNow(id);
      await s.tick({ command });
    }
    expect(store.get(id)!.status).toBe("completed");
    expect(copies()).toEqual(["1", "1"]);
    expect(store.runRegister().size).toBe(0);
  }, 60_000);

  it("whose leader ends on SIGTERM leaves a helper that ignores it: SIGKILL ends the helper", async () => {
    // The helper ends by itself after 30 s at most.
    first = spawn("/bin/sh", ["-c", "(trap '' TERM; echo 1 > copies; exec sleep 30) & wait"], { cwd: root, detached: true, stdio: "ignore", env: { PATH: "/usr/bin:/bin" } });
    const pid = first.pid!;
    const ended = new Promise((resolve) => first!.on("exit", (_code, signal) => resolve(signal)));
    await expect.poll(copies, { timeout: 20_000 }).toEqual(["1"]);

    const sent: string[] = [];
    const host = hostChildReads(exec);
    const reads: ChildReads = { ...host, signal: (pgid, signal) => (signal !== 0 && sent.push(`${signal} ${pgid}`), host.signal(pgid, signal)) };
    const s = nextTick(reads);
    await leftRun(s, { pid, start: await startIdentity(pid) });
    let now = 0;
    await endLeftovers(s, reads, { clock: { now: () => now, wait: (ms) => ((now += ms), new Promise((r) => setTimeout(r, 20))) } });
    expect(await ended).toBe("SIGTERM");
    expect(sent).toEqual([`SIGTERM ${pid}`, `SIGKILL ${pid}`]);
    expect(signalGroup(pid, 0)).toBe("gone");
  }, 60_000);
});
