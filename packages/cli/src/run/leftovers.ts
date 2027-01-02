/**
 * The processes that runs of this ledger left behind: what state the
 * recorded child of a run is in, how the head of a tick ends one whose
 * owner died, and the facts `tidegap status` and `queue cancel --release`
 * read.
 *
 * A wrong signal ends a user's process, so the rule is strict. Each signal
 * has its own read of the process table, right before it and for its group
 * alone ({@link provenGroup}). SIGTERM goes to a group only when a run of
 * this ledger recorded its leader, no process owns that run any more, and the
 * read shows the leader with the recorded start identity. SIGKILL goes only
 * to a group that got SIGTERM in the same pass and still has a process it had
 * then: its leader may have ended. No signal goes to the group of this tick
 * or of any of its ancestors. In any other case, a failed or incomplete read
 * too, nothing is signalled. One gap is left: between the read and its signal
 * the group can end and its id can go to a new one; no system call closes it.
 */

import { ownProcess, processExists, tickGone, type ChildState, type RunChild, type RunEntry, type Scheduler, type TaskStore } from "@tidegap/core";
import { setTimeout as delay } from "node:timers/promises";

import { defaultExec, type ProbeExec } from "../platform/probe.js";
import { signalGroup, type GroupSignalResult } from "../process-group.js";
import { membersOf, processStartedAt, processTable, provenGroup, startIdentitySync, type ProcessTable } from "./child-identity.js";

/** Time between SIGTERM and SIGKILL of a leftover group. */
const KILL_GRACE_MS = 5_000;
/** The longest the head of a tick waits for leftover groups, all together. */
const LEFTOVER_LIMIT_MS = 10_000;
/** No SIGTERM goes out later than this: a leader that ends on it leaves its group unproved, so the SIGKILL must still fit. */
const TERM_LIMIT_MS = 3_000;
/** How often a signalled group is asked for a member. */
const GROUP_CHECK_MS = 100;

/** What the host says about processes; tests replace it. */
export interface ChildReads {
  signal(pgid: number, signal: NodeJS.Signals | 0): GroupSignalResult;
  /** The start identity of a pid ({@link startIdentitySync}); null when it cannot be read. */
  identity(pid: number): string | null;
  /** All processes with their groups ({@link processTable}); null when they cannot be read. */
  table(): ProcessTable | null;
}

export function hostChildReads(exec: ProbeExec = defaultExec): ChildReads {
  return {
    signal: (pgid, signal) => signalGroup(pgid, signal),
    identity: (pid) => startIdentitySync(pid, exec),
    table: () => processTable(exec),
  };
}

/** The platform part of a start identity, `darwin` or `linux`. */
const kindOf = (identity: string) => identity.slice(0, identity.indexOf(":"));

/** The state of the child a run recorded; `gone` for a run without one. Only signal 0 is sent. */
export function childState(run: RunEntry, reads: ChildReads): ChildState {
  if (run.child === undefined) return "gone";
  const pid = childPid(run);
  if (pid === undefined) return "unproved";
  if (reads.signal(pid, 0) === "gone") return "gone";
  const start = typeof run.child.start === "string" ? run.child.start : null;
  const now = start === null ? null : reads.identity(pid);
  if (now === null || start === null || kindOf(now) !== kindOf(start)) return "unproved";
  return now === start ? "live" : "gone";
}

/** The clock of {@link endLeftovers}; tests replace it. */
export interface LeftoverClock {
  now(): number;
  wait(ms: number): Promise<unknown>;
}

const hostClock: LeftoverClock = { now: () => performance.now(), wait: (ms) => delay(ms) };

/** The recorded pid of a run's child; undefined when there is none a process can have: the entry is JSON from the ledger. */
function childPid({ child }: RunEntry): number | undefined {
  return Number.isInteger(child?.pid) && child!.pid > 1 ? child!.pid : undefined;
}

/** A group that got SIGTERM in this pass. */
interface StoppingGroup {
  run: RunEntry;
  pgid: number;
  /** Its processes in the read right before the SIGTERM. */
  members: RunChild[];
  termAt: number;
  /** `killed`: it got SIGKILL. `lost`: it may be another group now, so nothing more is sent and the pass does not wait for it. */
  state: "stopping" | "killed" | "lost";
}

/**
 * The head of a locked tick: end the children of runs whose owner is gone,
 * then remove the entries of the runs that are over. Each group has its own
 * reads, its own SIGTERM and its own 5 s until SIGKILL, with a look every
 * 100 ms; the whole pass starts no signal and no wait after 10 s. What is
 * left then keeps its entry for the next tick, and so does a run whose entry
 * cannot be read: it holds no other run back. When the reads are slow, one
 * group is served in a tick, so each tick starts at a random one: a group
 * that is never proved does not keep the others waiting for ever. The
 * `running` rows are settled by the tick's own checks, which read the same
 * state.
 */
export async function endLeftovers(scheduler: Scheduler, reads: ChildReads, opts: { clock?: LeftoverClock; draw?: () => number; signal?: AbortSignal } = {}): Promise<void> {
  const clock = opts.clock ?? hostClock;
  const from = clock.now();
  const runs = scheduler.ownerlessRuns();
  if (runs.length === 0) return;
  const passed = () => clock.now() - from;
  const inTime = (limit: number) => passed() < limit && !opts.signal?.aborted;
  const groups: StoppingGroup[] = [];
  const stop = (run: RunEntry): void => {
    const pgid = childPid(run);
    if (pgid === undefined || typeof run.child!.start !== "string" || reads.signal(pgid, 0) === "gone" || !inTime(TERM_LIMIT_MS)) return;
    const table = reads.table();
    // The read may have taken long. From it to the signal nothing else happens.
    if (!inTime(TERM_LIMIT_MS) || !provenGroup(pgid, [run.child!], table) || reads.signal(pgid, "SIGTERM") !== "sent") return;
    groups.push({ run, pgid, members: membersOf(table, pgid), termAt: passed(), state: "stopping" });
  };
  const kill = (group: StoppingGroup): void => {
    if (group.state !== "stopping" || passed() - group.termAt < KILL_GRACE_MS || !inTime(LEFTOVER_LIMIT_MS)) return;
    const table = reads.table();
    // A failed read is read again at the next look.
    if (!table || !inTime(LEFTOVER_LIMIT_MS)) return;
    group.state = provenGroup(group.pgid, group.members, table) ? "killed" : "lost";
    if (group.state === "killed") reads.signal(group.pgid, "SIGKILL");
  };
  /** One run that fails does not stop the tick, nor the work on the others. */
  const contained = (run: RunEntry, step: () => void): void => {
    try {
      step();
    } catch (err) {
      console.warn(`[tidegap] could not end the earlier run of ${run.taskId}: ${err instanceof Error ? err.message : String(err)}; the run keeps its entry`);
    }
  };
  const first = Math.floor((opts.draw ?? Math.random)() * runs.length);
  for (const run of [...runs.slice(first), ...runs.slice(0, first)]) contained(run, () => stop(run));
  const isLeft = (group: StoppingGroup) => group.state !== "lost" && reads.signal(group.pgid, 0) !== "gone";
  while (groups.some(isLeft) && inTime(LEFTOVER_LIMIT_MS)) {
    for (const group of groups) if (isLeft(group)) contained(group.run, () => kill(group));
    await clock.wait(GROUP_CHECK_MS);
  }
  scheduler.endDeadRuns();
}

/** Whether the owner of a run has ended, asked from outside the tick; undefined when the host cannot tell. */
function ownerEnded({ owner }: RunEntry, exec?: ProbeExec): boolean | undefined {
  if (owner.pid === process.pid) return undefined;
  return tickGone(owner, { self: ownProcess(), platform: process.platform, exists: processExists, startedAt: (pid) => processStartedAt(pid, exec) });
}

/** A run that no process owns and that holds its slot, its task and its job. */
export interface HeldBackRun {
  task_id: string;
  /** The child, or the tick process for `owner_unproved`; absent when the entry holds no pid that can be read. */
  pid?: number;
  /**
   * `ending`: the next tick ends the process. `unproved`: only the user can
   * say that it has ended. `owner_unproved`: the same for the tick of a run
   * that left `running`. `no_owner`: no tick recorded the run.
   */
  state: "ending" | "unproved" | "owner_unproved" | "no_owner";
}

/** A `running` row without an owner is named only after this time: a run that another program started writes no owner either. */
const NO_OWNER_MS = 60 * 60_000;

/** The runs {@link HeldBackRun} describes, for `tidegap status`. */
export function heldBackRuns(store: TaskStore, opts: { tickRuns: boolean; now: Date; exec?: ProbeExec; reads?: ChildReads }): HeldBackRun[] {
  const reads = opts.reads ?? hostChildReads(opts.exec);
  const out: HeldBackRun[] = [];
  const register = store.runRegister();
  for (const run of register.values()) {
    try {
      const ended = ownerEnded(run, opts.exec);
      if (!(ended ?? !opts.tickRuns)) continue;
      const state = childState(run, reads);
      if (state !== "gone") out.push({ task_id: run.taskId, pid: childPid(run), state: state === "live" ? "ending" : "unproved" });
      // A `running` row has a time rule; any other entry without a proven end of its owner stays until the user frees it.
      else if (ended === undefined && store.get(run.taskId)?.status !== "running") out.push({ task_id: run.taskId, pid: run.owner.pid, state: "owner_unproved" });
    } catch {
      out.push({ task_id: run.taskId, pid: childPid(run), state: "unproved" }); // the other runs are still named
    }
  }
  for (const row of store.list({ status: "running" })) {
    // The job sweep and the Batch poll end theirs by time; a closure row's owner is in its `created` event.
    if (register.has(row.taskId) || row.jobId || row.batchId || !row.bodyJson) continue;
    const sent = store.listTaskEvents(row.taskId).filter((e) => e.kind === "dispatched").at(-1);
    if (sent && (sent.details?.tick !== undefined || opts.now.getTime() - Date.parse(sent.at) < NO_OWNER_MS)) continue;
    out.push({ task_id: row.taskId, state: "no_owner" });
  }
  return out;
}

/** The `tidegap status` line of a held-back run; `id` is its task id, safe to print. */
export function heldBackLine(run: HeldBackRun, id: string): string {
  if (run.state === "no_owner") return `${id} is running, but no tick is recorded for it. If nothing runs it any more, run \`tidegap queue cancel ${id}\`.`;
  const left = `${run.pid === undefined ? "the process" : `process ${run.pid}`} of an earlier run of ${id}`;
  if (run.state === "ending") return `${left} still runs; the next tick ends it, and ${id} waits until then.`;
  const release = `\`tidegap queue cancel ${id} --release\``;
  if (run.state === "owner_unproved") return `it is not proved that process ${run.pid}, the tick of an earlier run of ${id}, has ended, so its task or job waits. When no tick runs, ${release} frees it, and cancels ${id} if it is still open.`;
  if (run.pid === undefined) return `it is not proved that ${left} has ended, and its pid cannot be read, so its task or job waits. If it has ended, ${release} frees the task or job, and cancels ${id} if it is still open.`;
  return (
    `it is not proved that ${left} has ended, so its task or job waits. \`pgrep -g ${run.pid}\` lists what is left of it; when that has ended, the next tick goes on. ` +
    `If it is no work of ${id}, ${release} frees the task or job, and cancels ${id} if it is still open.`
  );
}

/**
 * Why `queue cancel --release` may not free a run; undefined when it may:
 * its owner does not run it, and no process is proven to be its child.
 */
export function releaseRefusal(run: RunEntry, opts: { tickRuns: boolean; exec?: ProbeExec; reads?: ChildReads }): string | undefined {
  if (!(ownerEnded(run, opts.exec) ?? !opts.tickRuns)) return "a tick still runs it, so it cannot be released; `tidegap queue cancel` without --release stops it";
  if (childState(run, opts.reads ?? hostChildReads(opts.exec)) !== "live") return undefined;
  return `process ${run.child!.pid} of that run still works; the next tick ends it, so it cannot be released`;
}
