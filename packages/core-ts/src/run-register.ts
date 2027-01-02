/**
 * The run register: one entry per live direct run and per live batch call,
 * in one `meta` value of the ledger. The claim writes the entry with the
 * row's status (and, for a direct run, its `dispatched` event); the write
 * that settles the row removes it. A cancel
 * leaves it, because the cancelled work may still run: until the entry is
 * gone, the task and its job start no other run. No entry ends by its age.
 */

import type { RoutingDecision } from "./routing.js";
import type { SlotRun, SlotWait } from "./run-slots.js";
import type { TickDetails } from "./scheduler.js";
import type { TaskEventInput } from "./task-events.js";
import type { TaskRecord } from "./types.js";

/** The meta key: a JSON object, task id to {@link RunEntry}. Absent while no run is live. */
export const RUN_REGISTER_META_KEY = "run_register";

/** What a batch call does: send the row to a Batch API, or ask for its batch. */
export type BatchPhase = "batch_submit" | "batch_poll";

export interface RunEntry extends SlotRun {
  /** The id of the run's `dispatched` event: the run's identity. A batch call has the row's newest one, 0 when it has none. */
  dispatchId: number;
  /** The process that holds the run, as in the event's `tick`. */
  owner: TickDetails;
  /**
   * `summary`: the command of the run has ended and its summarize step may
   * have started. `batch_submit` and `batch_poll`: a call to a Batch API,
   * which takes no run slot.
   */
  phase: "claimed" | "summary" | BatchPhase;
  /** The process that does the work now; absent before one is registered and once the command has ended. */
  child?: RunChild;
}

/** A child of a run, registered before it acts. It leads its own process group. */
export interface RunChild {
  pid: number;
  /** What tells it from a later process with the same pid; null when it could not be read, so its end cannot be proved. */
  start: string | null;
}

/** What a run tells the register while it runs: the child it started, or that its command has ended and the summary starts. */
export type RunStep = { child: RunChild } | { phase: "summary" };

/**
 * What a look at the recorded child of a run shows. `gone`: its process
 * group has no member, or its pid belongs to another process now (a pid is
 * not given out while a group has its id). `live`: pid and start identity match.
 * `unproved`: neither could be shown (the leader ended and its group has
 * members, the group may not be asked, an identity cannot be read).
 */
export type ChildState = "gone" | "live" | "unproved";

/**
 * The release rule: whether a run is over, so that its slot and its job are
 * free and its task may start again. Every path that settles a `running` row
 * or removes an entry asks it.
 *
 * - `false`: its owner runs it, or its child is not proven gone. Without
 *   `child` (a caller that cannot check processes) a registered child counts
 *   as alive.
 * - `true`: its owner does not run it (`ownerRuns` false) and no child of it
 *   is left.
 * - `undefined`: no child is left, but the host cannot tell whether the
 *   owner runs: only a time rule may end it.
 */
export function runIsOver(entry: RunEntry, ownerRuns: boolean | undefined, child: ((entry: RunEntry) => ChildState) | undefined): boolean | undefined {
  if (ownerRuns === true) return false;
  // Any value but an absent one counts: a child that cannot be read is not proven gone.
  if (entry.child !== undefined && child?.(entry) !== "gone") return false;
  return ownerRuns === false ? true : undefined;
}

/** The steps an interrupted run had reached, for its failure class: after its command has ended it must not run again. */
export function interruptedSteps(entry: RunEntry | undefined): { steps?: string[] } {
  return entry?.phase === "summary" ? { steps: ["command", "prompt"] } : {};
}

/** Whether the entry is a batch call: it holds its row and its job, and no run slot. */
export function isBatchEntry(entry: RunEntry | undefined): boolean {
  return entry?.phase === "batch_submit" || entry?.phase === "batch_poll";
}

/** The live runs by task id. An unreadable value, or an entry without its identity, counts as none. */
export function parseRunRegister(raw: string | undefined): Map<string, RunEntry> {
  const out = new Map<string, RunEntry>();
  if (raw === undefined) return out;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return out;
  }
  if (!value || typeof value !== "object") return out;
  for (const [taskId, entry] of Object.entries(value as Record<string, Partial<RunEntry> | null>)) {
    if (entry?.taskId === taskId && Number.isInteger(entry.dispatchId) && typeof entry.owner?.id === "string") out.set(taskId, entry as RunEntry);
  }
  return out;
}

/** Ledger meta key: the one process that may start work on this ledger ({@link WorkOwner}). */
export const WORK_OWNER_META_KEY = "work_owner";

/** The process that may start work: a tick, or an update or install that keeps ticks from it. */
export interface WorkOwner extends TickDetails {
  kind: "tick" | "update" | "install";
  /** Epoch ms of its last mark. */
  beat: number;
}

/** The process a stored {@link WORK_OWNER_META_KEY} names; undefined without one, and for a value that names none. */
export function parseWorkOwner(raw: string | undefined): WorkOwner | undefined {
  if (raw === undefined) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<WorkOwner> | null;
    return typeof value?.id === "string" && Number.isInteger(value.pid) && Number.isFinite(value.beat) ? (value as WorkOwner) : undefined;
  } catch {
    return undefined;
  }
}

/** How a claimed run starts: its slot facts and the one `dispatched` event of the attempt. */
export interface RunStart {
  project?: string;
  long: boolean;
  event: TaskEventInput;
  /** Stored with the row when the run goes to another candidate than planned. */
  routingDecision?: RoutingDecision;
}

export interface ClaimRunOptions {
  owner: TickDetails;
  /** Claim only while `owner` has the right to start work ({@link WORK_OWNER_META_KEY}). */
  checkRight?: boolean;
  /** Epoch ms the row must be due at. */
  now: number;
  /**
   * The start of the run for the row as it is now, read inside the claim's
   * transaction; or why it gets none: `batch` (the Batch API takes it) or
   * `no_run` (the caller settles the row without a run).
   */
  describe(row: TaskRecord<unknown>): RunStart | "batch" | "no_run";
  /** Run slots in all; omitted: no slot limit. */
  maxRuns?: number;
  /** True for a `quota_reset` row whose stored reset has passed (`quotaResetPassed`). */
  windowPassed?(row: TaskRecord<unknown>): boolean;
}

export interface ClaimBatchOptions {
  phase: BatchPhase;
  owner: TickDetails;
  checkRight?: boolean;
  /** Whether the row, as it is now, still goes to the Batch API (a submit only). */
  accepts?(row: TaskRecord<unknown>): boolean;
  windowPassed?(row: TaskRecord<unknown>): boolean;
}

export type ClaimResult =
  | { claimed: true; record: TaskRecord<unknown>; dispatchId: number }
  /** `moved_on`: the row has another status now, or the Batch API no longer takes it. */
  | { claimed: false; why: "moved_on" | "not_due" | "window_passed" | "batch" | "no_run" }
  /** Another process has the right to start work. */
  | { claimed: false; why: "other_owner" }
  /** Another run of the job is `running` or `submitted`. */
  | { claimed: false; why: "job_active"; activeTaskId: string }
  | { claimed: false; why: "earlier_run" | "slot_full"; wait: SlotWait };
