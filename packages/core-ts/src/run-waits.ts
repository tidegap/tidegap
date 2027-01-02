/**
 * What a reader says of the run slots: which runs use them, and why a due
 * task waits. The reasons are those of the claim (`run-slots.ts`), asked
 * against the runs that are live now. Nothing here claims or writes.
 */

import { isBatchEntry, RunRegisterError, type RunEntry } from "./run-register.js";
import { loadRunLimitSettings, resolveTaskRunLimits, type RunLimitSettings } from "./run-limits.js";
import { earlierRunWait, isDue, isLongRun, slotLimits, slotWait, type SlotRun, type SlotWait } from "./run-slots.js";
import type { ProviderCallSpec, TaskRecord } from "./types.js";

/** How many runs may be live at once: the one value of the tick and of every reader. */
export function runSlotTotal(): number {
  return 1;
}

/** The ledger as {@link runWaits} reads it (`TaskStore`). */
export interface RunWaitsStore {
  runRegister(): Map<string, RunEntry>;
  get(taskId: string): TaskRecord<unknown> | undefined;
  getJob(jobId: string): { originCwd?: string } | undefined;
  list(filter: { status: "scheduled"; scheduledBy: string }): TaskRecord<unknown>[];
  activeJobRun(taskId: string): string | undefined;
}

export interface RunWaitsOptions {
  now?: Date;
  /** Default {@link runSlotTotal}. */
  total?: number;
  /** Default: the settings in `~/.tidegap/config`. */
  limits?: () => RunLimitSettings;
  /** Only the waits of these rows; default every due row of the ledger. */
  rows?: readonly TaskRecord<unknown>[];
}

export interface RunWaits {
  /** Run slots in all. */
  total: number;
  /** The ids of the runs that use a slot, the one that started first at the head. */
  live: readonly string[];
  /** Cancelled tasks whose run has not stopped yet. */
  stopping: ReadonlySet<string>;
  /** Why each due task that may not start now waits. */
  waiting: ReadonlyMap<string, SlotWait>;
  /** The due tasks past their deadline that no slot is free for, and the runs that use the slots they need, oldest first. */
  overdue: { tasks: readonly string[]; runs: readonly string[] };
}

/** No run is live and no task waits. */
export function noRunWaits(total = runSlotTotal()): RunWaits {
  return { total, live: [], stopping: new Set(), waiting: new Map(), overdue: { tasks: [], runs: [] } };
}

/** A slot wait, not a wait for an earlier run of the same task or job. */
export function waitsForSlot(wait: SlotWait | undefined): boolean {
  return wait !== undefined && wait.reason !== "earlier_run";
}

/** The slot facts of a due row, as its claim reads them. */
function slotRun(store: RunWaitsStore, row: TaskRecord<unknown>, settings: RunLimitSettings): SlotRun {
  const project = row.originCwd ?? (row.jobId ? store.getJob(row.jobId)?.originCwd : undefined);
  let spec: ProviderCallSpec | undefined;
  try {
    spec = JSON.parse(row.bodyJson ?? "null") as ProviderCallSpec | undefined;
  } catch {
    // no readable body: no limits either
  }
  return {
    taskId: row.taskId,
    ...(row.jobId ? { jobId: row.jobId } : {}),
    ...(project !== undefined ? { project } : {}),
    long: typeof spec?.provider === "string" && isLongRun(spec.provider, resolveTaskRunLimits(spec, settings)),
  };
}

/** Past a deadline that stays: a passed usage window moves to the next reset instead. */
function pastDeadline(row: TaskRecord<unknown>, now: number): boolean {
  return row.deadlineKind !== "quota_reset" && row.deadline !== undefined && Date.parse(row.deadline) <= now;
}

/**
 * The run slots and the waits now. A register that cannot be read gives
 * none: no task starts then, and the readers say that in their own line.
 */
export function runWaits(store: RunWaitsStore, opts: RunWaitsOptions = {}): RunWaits {
  const now = (opts.now ?? new Date()).getTime();
  const total = opts.total ?? runSlotTotal();
  let register: Map<string, RunEntry>;
  try {
    register = store.runRegister();
  } catch (err) {
    if (err instanceof RunRegisterError) return noRunWaits(total);
    throw err;
  }
  const entries = [...register.values()].sort((a, b) => a.dispatchId - b.dispatchId);
  const live = entries.filter((entry) => !isBatchEntry(entry) && !entry.unread);
  const stopping = new Set(live.filter((run) => store.get(run.taskId)?.status === "cancelled").map((run) => run.taskId));
  const waiting = new Map<string, SlotWait>();
  const overdue: string[] = [];
  const blockers = new Set<string>();
  const limits = slotLimits(total);
  let settings: RunLimitSettings | undefined;
  for (const row of opts.rows ?? store.list({ status: "scheduled", scheduledBy: new Date(now).toISOString() })) {
    if (row.status !== "scheduled" || !isDue(row, now)) continue;
    const id = { taskId: row.taskId, ...(row.jobId ? { jobId: row.jobId } : {}) };
    // A run of the job that is not in the register: an older version or a batch has it.
    const ofJob = row.jobId ? store.activeJobRun(row.taskId) : undefined;
    const earlier = earlierRunWait([...entries, ...(ofJob ? [{ taskId: ofJob, jobId: row.jobId!, long: false }] : [])], id);
    if (earlier) {
      waiting.set(row.taskId, earlier);
      continue;
    }
    if (live.length === 0) continue;
    const run = slotRun(store, row, (settings ??= (opts.limits ?? loadRunLimitSettings)()));
    const wait = slotWait(limits, live, run);
    if (!wait) continue;
    waiting.set(row.taskId, wait);
    if (!pastDeadline(row, now)) continue;
    overdue.push(row.taskId);
    const frees = live.filter((l) => !slotWait(limits, live.filter((other) => other !== l), run));
    for (const l of frees.length > 0 ? frees : live) blockers.add(l.taskId);
  }
  const ids = live.map((run) => run.taskId);
  return { total, live: ids, stopping, waiting, overdue: { tasks: overdue, runs: ids.filter((id) => blockers.has(id)) } };
}

/** Only why `rows` wait: nothing is read when none of them is due. */
export function dueRunWaits(store: RunWaitsStore, rows: readonly TaskRecord<unknown>[], now: Date): RunWaits {
  const due = rows.filter((row) => row.status === "scheduled" && isDue(row, now.getTime()));
  return due.length > 0 ? runWaits(store, { now, rows: due }) : noRunWaits();
}

/** What a task says of itself in a JSON answer: why it waits, or that its run has not stopped yet; neither key otherwise. */
export function runWaitFields(waits: RunWaits, taskId: string): { waits?: string; stopping?: true } {
  const wait = waits.waiting.get(taskId);
  return { ...(wait ? { waits: wait.text } : {}), ...(waits.stopping.has(taskId) ? { stopping: true as const } : {}) };
}

/** The waits of the whole queue, one line per reason: `2 due tasks wait for a run slot: 1 of 1 in use`. */
export function runWaitLines(waits: RunWaits): string[] {
  const counts = new Map<string, number>();
  for (const { text } of waits.waiting.values()) counts.set(text, (counts.get(text) ?? 0) + 1);
  return [...counts].map(([text, n]) => {
    const said = text.replace(/\bthis (task|job|project)\b/, `${n === 1 ? "its" : "their"} $1`);
    return n === 1 ? `1 due task ${said}` : `${n} due tasks ${said.replace(/^waits /, "wait ")}`;
  });
}
