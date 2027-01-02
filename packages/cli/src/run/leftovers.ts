/**
 * The processes that runs of this ledger left behind: what state the
 * recorded child of a run is in, how a tick ends one whose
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

import { newestDispatch, ownProcess, processExists, tickGone, type ChildState, type RunChild, type RunEntry, type RunRead, type Scheduler, type TaskStore } from "@tidegap/core";
import { setTimeout as delay } from "node:timers/promises";

import { defaultExec, type ProbeExec } from "../platform/probe.js";
import { signalGroup, type GroupSignalResult } from "../process-group.js";
import { membersOf, processStartedAt, processTable, provenGroup, startIdentitySync, type ProcessTable } from "./child-identity.js";

/** Time between SIGTERM and SIGKILL of a leftover group. */
const KILL_GRACE_MS = 5_000;
/** The longest {@link endLeftovers} waits for the groups of one batch, all together. */
const LEFTOVER_LIMIT_MS = 20_000;
/** A batch takes no further run after this; its first one is always served. */
const BATCH_MS = 1_000;
/** No SIGTERM goes out later than this in a batch: a leader that ends on it leaves its group unproved, so the SIGKILL must still fit. A read begun within {@link BATCH_MS} fits up to the limit of one `ps`, 5 s. */
const TERM_LIMIT_MS = 6_000;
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

export interface LeftoverOptions {
  clock?: LeftoverClock;
  /** The stop of the tick: once aborted, no signal is sent. */
  signal?: AbortSignal;
}

const hostClock: LeftoverClock = { now: () => performance.now(), wait: (ms) => delay(ms) };

/** The recorded pid of a run's child; undefined when there is none a process can have: the entry is JSON from the ledger. */
function childPid({ child }: RunEntry): number | undefined {
  return Number.isInteger(child?.pid) && child!.pid > 1 ? child!.pid : undefined;
}

/** A group that got SIGTERM in this batch. */
interface StoppingGroup {
  run: RunEntry;
  pgid: number;
  /** Its processes in the read right before the SIGTERM. */
  members: RunChild[];
  termAt: number;
  /** `killed`: it got SIGKILL. `lost`: it may be another group now, so nothing more is sent and the batch does not wait for it. */
  state: "stopping" | "killed" | "lost";
}

/**
 * End the children of runs whose owner is gone, then remove the entries of
 * the runs that are over; true when one ended, so that a pass can settle its
 * row or start what waited for it. It runs beside the
 * passes of the tick, and each call serves every such run once, in batches,
 * so slow reads and a group that is never proved do not keep the others
 * waiting. Each group has its own reads, its own SIGTERM and its own 5 s until
 * SIGKILL, with a look every 100 ms. What is left then keeps its entry for the
 * next call, and so does a run whose entry cannot be read. Only the process
 * with the right to start work ({@link Scheduler.takeWork}) sends a signal.
 * The `running` rows are settled by the passes, which read the same state.
 */
export async function endLeftovers(scheduler: Scheduler, reads: ChildReads, opts: LeftoverOptions = {}): Promise<boolean> {
  const clock = opts.clock ?? hostClock;
  const runs = scheduler.ownerlessRuns();
  let ended = false;
  while (runs.length > 0 && !opts.signal?.aborted) {
    if (await endBatch(scheduler, reads, runs, clock, opts.signal)) ended = true;
    if (scheduler.endDeadRuns()) ended = true;
    // The passes get their turn between two batches.
    if (runs.length > 0) await clock.wait(0);
  }
  return ended;
}

/** One batch of {@link endLeftovers}: takes its runs off the head of `runs`; true when a group it signalled is gone. */
async function endBatch(scheduler: Scheduler, reads: ChildReads, runs: RunEntry[], clock: LeftoverClock, signal?: AbortSignal): Promise<boolean> {
  const from = clock.now();
  const passed = () => clock.now() - from;
  const inTime = (limit: number) => passed() < limit && !signal?.aborted;
  const groups: StoppingGroup[] = [];
  const stop = (run: RunEntry): void => {
    const pgid = childPid(run);
    if (pgid === undefined || typeof run.child!.start !== "string" || reads.signal(pgid, 0) === "gone" || !inTime(TERM_LIMIT_MS) || !scheduler.takeWork()) return;
    const table = reads.table();
    // The read may have taken long. From it to the signal nothing else happens.
    if (!inTime(TERM_LIMIT_MS) || !provenGroup(pgid, [run.child!], table) || reads.signal(pgid, "SIGTERM") !== "sent") return;
    groups.push({ run, pgid, members: membersOf(table, pgid), termAt: passed(), state: "stopping" });
  };
  const kill = (group: StoppingGroup): void => {
    if (group.state !== "stopping" || passed() - group.termAt < KILL_GRACE_MS || !inTime(LEFTOVER_LIMIT_MS) || !scheduler.takeWork()) return;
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
  do {
    const run = runs.shift()!;
    contained(run, () => stop(run));
  } while (runs.length > 0 && inTime(BATCH_MS));
  const isLeft = (group: StoppingGroup) => group.state !== "lost" && reads.signal(group.pgid, 0) !== "gone";
  while (groups.some(isLeft) && inTime(LEFTOVER_LIMIT_MS)) {
    for (const group of groups) if (isLeft(group)) contained(group.run, () => kill(group));
    await clock.wait(GROUP_CHECK_MS);
  }
  return groups.some((group) => group.state !== "lost" && !isLeft(group));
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
   * `ending`: the process is proven to be the run's child, and ticks try to
   * end it. `unproved`: only the user can say that it has ended. `owner_unproved`: the same for the tick of a run
   * that left `running`. `no_owner`: no tick recorded the run.
   */
  state: "ending" | "unproved" | "owner_unproved" | "no_owner";
}

/** A `running` row without an owner is named only after this time: a run that another program started writes no owner either. */
const NO_OWNER_MS = 60 * 60_000;

/** The runs {@link HeldBackRun} describes, for `tidegap status`. An entry of the wrong shape is always named. */
export function heldBackRuns(store: TaskStore, opts: { tickRuns: boolean; now: Date; exec?: ProbeExec; reads?: ChildReads; runs?: Pick<RunRead, "runRegister"> }): HeldBackRun[] {
  const reads = opts.reads ?? hostChildReads(opts.exec);
  const out: HeldBackRun[] = [];
  const register = (opts.runs ?? store).runRegister();
  for (const run of register.values()) {
    try {
      const ended = ownerEnded(run, opts.exec);
      const owned = !run.unread && !(ended ?? !opts.tickRuns);
      // Its tick works on it; a `tick --daemon` lives on after the run, so only an ended row can wait for a child of it.
      if (owned && store.get(run.taskId)?.status === "running") continue;
      const state = childState(run, reads);
      if (owned && state !== "unproved") continue;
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
    const sent = newestDispatch(store.listTaskEvents(row.taskId));
    if (sent && (sent.details?.tick !== undefined || opts.now.getTime() - Date.parse(sent.at) < NO_OWNER_MS)) continue;
    out.push({ task_id: row.taskId, state: "no_owner" });
  }
  return out;
}

/** The `tidegap status` line of a held-back run; `id` is its task id, safe to print. */
export function heldBackLine(run: HeldBackRun, id: string): string {
  if (run.state === "no_owner") return `${id} is running, but no tick is recorded for it. If nothing runs it any more, run \`tidegap queue cancel ${id}\`.`;
  const left = `${run.pid === undefined ? "the process" : `process ${run.pid}`} of an earlier run of ${id}`;
  if (run.state === "ending") return `${left} still runs, and ${id} waits until it has ended. The next tick tries to end it; if it stays, end it yourself.`;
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
 * `rowRuns`: its row is `running`. A tick that lives keeps such a run, and it
 * keeps one without a child; an ended row with an unproved child is the user's
 * to free, because that tick can never prove the end either. `stopping`: its
 * row is cancelled, and no tick has noted yet that its stop is over
 * (`stopped_run`); while that tick lives, the run may still work.
 */
export function releaseRefusal(run: RunEntry, opts: { tickRuns: boolean; rowRuns: boolean; stopping?: boolean; exec?: ProbeExec; reads?: ChildReads }): string | undefined {
  const state = childState(run, opts.reads ?? hostChildReads(opts.exec));
  const owned = !(ownerEnded(run, opts.exec) ?? !opts.tickRuns);
  if (owned && opts.stopping) return "a tick still stops it, so it cannot be released yet; try again in 30 seconds. When this does not change, the tick could not note the end of the stop, and the run can be released once that tick process has ended";
  if (owned && (opts.rowRuns || state === "gone")) return "a tick still runs it, so it cannot be released; `tidegap queue cancel` without --release stops it";
  if (state !== "live") return undefined;
  return `process ${run.child!.pid} of that run still works, so it cannot be released. The next tick tries to end it; if it stays, end it yourself`;
}
