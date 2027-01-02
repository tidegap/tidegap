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
  /** The identity of one batch claim, which writes no event of its own: two calls for one row share their `dispatchId`. */
  token?: string;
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
  /**
   * Set when the stored entry has a wrong shape, with what is stored: a later
   * write of the register puts that back. Such an entry holds its own task and
   * job until the user frees it, takes no run slot, and nobody signals for it.
   */
  unread?: { stored: unknown };
}

/** What names one run or one batch call in the register ({@link runKey}). */
export type RunKey = number | string;

/** The identity of an entry: the token of a batch claim, else the run's `dispatchId`. */
export function runKey(entry: RunEntry): RunKey {
  return entry.token ?? entry.dispatchId;
}

/** The register as a whole cannot be read, so nobody knows what runs: no run may start. */
export class RunRegisterError extends Error {
  constructor() {
    super("the list of running tasks in the ledger cannot be read, so no task starts; when no earlier task runs any more, `tidegap queue cancel --release` clears the list");
    this.name = "RunRegisterError";
  }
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

/** The child of a run that nobody can find: it is never proven gone, and there is no pid to signal. */
const UNKNOWN_CHILD: RunChild = { pid: 0, start: null };

const PHASES: readonly unknown[] = ["claimed", "summary", "batch_submit", "batch_poll"] satisfies RunEntry["phase"][];

/** The full form of a start identity on each platform. A cut one differs from the real one, which would prove the child gone. */
const START_FORM = /^(darwin:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z|linux:[^:\s]+:\d+)$/;

/** The entry as stored, or its readable parts with {@link RunEntry.unread}. */
function readEntry(taskId: string, stored: unknown): RunEntry {
  const entry = (stored ?? {}) as RunEntry;
  const named =
    entry.taskId === taskId && Number.isInteger(entry.dispatchId) && typeof entry.owner?.id === "string" && (entry.token === undefined || typeof entry.token === "string");
  if (named && PHASES.includes(entry.phase)) {
    const { child } = entry;
    if (child === undefined) return entry;
    const pidRead = child !== null && Number.isInteger(child.pid) && child.pid > 1;
    if (pidRead && (child.start === null || (typeof child.start === "string" && START_FORM.test(child.start)))) return entry;
    return { ...entry, child: pidRead ? { pid: child.pid, start: null } : UNKNOWN_CHILD, unread: { stored } };
  }
  // Without its phase nobody knows which steps the run has done, so it must not read as over.
  const identity = named ? entry : { dispatchId: -1, owner: { id: "", pid: 0 } };
  return {
    ...identity,
    taskId,
    ...(typeof entry.jobId === "string" ? { jobId: entry.jobId } : {}),
    long: false,
    phase: "claimed",
    child: UNKNOWN_CHILD,
    unread: { stored },
  };
}

/** The live runs by task id. Throws {@link RunRegisterError} when the value is no register: that is not "no run". */
export function parseRunRegister(raw: string | undefined): Map<string, RunEntry> {
  if (raw === undefined) return new Map();
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new RunRegisterError();
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RunRegisterError();
  return new Map(Object.entries(value).map(([taskId, stored]) => [taskId, readEntry(taskId, stored)]));
}

/** The stored form of the register. */
export function writtenRunRegister(register: ReadonlyMap<string, RunEntry>): string {
  return JSON.stringify(Object.fromEntries([...register].map(([taskId, entry]) => [taskId, entry.unread ? entry.unread.stored : entry])));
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

/** How often the holder of the right to start work marks it. */
export const WORK_BEAT_MS = 60_000;
/** A holder that nobody can judge loses the right this long after its last mark. */
const WORK_BEAT_LIMIT_MS = 10 * 60_000;

/** The ledger as the right to start work needs it. */
type WorkRightStore = { getMeta(key: string): string | undefined; setMetaIf(key: string, expected: string | undefined, next: string | undefined): boolean };

/**
 * Take the right to start work on a ledger for `owner`, or keep it and mark
 * it. False while another holder lives; `ended` says whether it does not, and
 * undefined (or a throw) leaves that to the age of its last mark. Throws when
 * the ledger does.
 */
export function takeWorkRight(store: WorkRightStore, owner: Omit<WorkOwner, "beat">, ended: (holder: WorkOwner) => boolean | undefined): boolean {
  const now = Date.now();
  const raw = store.getMeta(WORK_OWNER_META_KEY);
  const holder = parseWorkOwner(raw);
  if (holder?.id === owner.id) {
    if (Math.abs(now - holder.beat) < WORK_BEAT_MS) return true;
  } else if (holder) {
    let gone: boolean | undefined;
    try {
      gone = ended(holder);
    } catch {
      // nobody can tell: the age decides
    }
    if (!(gone ?? Math.abs(now - holder.beat) >= WORK_BEAT_LIMIT_MS)) return false;
  }
  return store.setMetaIf(WORK_OWNER_META_KEY, raw, JSON.stringify({ ...owner, beat: now } satisfies WorkOwner));
}

/** Give the right of {@link takeWorkRight} back, while the process with `id` has it. */
export function releaseWorkRight(store: WorkRightStore, id: string): void {
  const raw = store.getMeta(WORK_OWNER_META_KEY);
  if (parseWorkOwner(raw)?.id === id) store.setMetaIf(WORK_OWNER_META_KEY, raw, undefined);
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
  /** `token`: of a batch claim ({@link RunEntry.token}). */
  | { claimed: true; record: TaskRecord<unknown>; dispatchId: number; token?: string }
  /** `moved_on`: the row has another status now, or the Batch API no longer takes it. */
  | { claimed: false; why: "moved_on" | "not_due" | "window_passed" | "batch" | "no_run" }
  /** Another process has the right to start work. */
  | { claimed: false; why: "other_owner" }
  /** Another run of the job is `running` or `submitted`. */
  | { claimed: false; why: "job_active"; activeTaskId: string }
  | { claimed: false; why: "earlier_run" | "slot_full"; wait: SlotWait };
