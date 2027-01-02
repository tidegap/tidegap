/**
 * Run slots: how many runs may be live at once, in all, per project and for
 * long runs, and which due rows get the free ones. Pure: the claim
 * (`TaskStore.claimRun`) applies {@link slotWait} again inside its
 * transaction, where the live runs are read.
 */

import type { ResolvedRunLimits } from "./run-limits.js";
import type { ProviderName, TaskRecord } from "./types.js";

/** The setting in `~/.tidegap/config`: how many runs may be live at once. */
export const MAX_RUNS_KEY = "TIDEGAP_MAX_RUNS";
export const DEFAULT_MAX_RUNS = 6;
const MAX_MAX_RUNS = 16;

/** A whole number from 1 to 16; throws an Error that names the range. */
export function parseMaxRuns(text: string): number {
  const value = /^\d+$/.test(text.trim()) ? Number(text) : Number.NaN;
  if (!(value >= 1 && value <= MAX_MAX_RUNS)) throw new Error(`must be a whole number from 1 to ${MAX_MAX_RUNS}`);
  return value;
}

const reportedValues = new Set<string>();

/** The setting's value in parsed config pairs. Unset or empty: the default. Unreadable: the default, reported once per process. */
export function maxRunsSetting(pairs: Readonly<Record<string, string>>): number {
  const raw = (pairs[MAX_RUNS_KEY] ?? "").trim();
  if (raw === "") return DEFAULT_MAX_RUNS;
  try {
    return parseMaxRuns(raw);
  } catch (err) {
    if (!reportedValues.has(raw)) {
      reportedValues.add(raw);
      console.warn(`tidegap: ~/.tidegap/config: ${MAX_RUNS_KEY} ignored: ${(err as Error).message}; using ${DEFAULT_MAX_RUNS}`);
    }
    return DEFAULT_MAX_RUNS;
  }
}

export interface SlotLimits {
  total: number;
  perProject: number;
  long: number;
  longPerProject: number;
}

export function slotLimits(total: number): SlotLimits {
  const third = Math.floor(total / 3);
  const perProject = Math.max(1, Math.min(total - 1, Math.max(2, third)));
  return {
    total,
    perProject,
    long: Math.max(1, total - Math.max(1, third)),
    longPerProject: Math.max(1, perProject - 1),
  };
}

/** What the slot rules need to know of a run, live or due. */
export interface SlotRun {
  taskId: string;
  jobId?: string;
  /** The folder the work belongs to; runs without one share one pool. */
  project?: string;
  long: boolean;
}

/** Why a due run waits. `earlier_run`: work of the same task or job has not stopped yet. */
export type SlotReason = "total" | "project" | "long" | "earlier_run";

export interface SlotWait {
  reason: SlotReason;
  /** The sentence a person reads. */
  text: string;
}

const LONG_RUN_MS = 60 * 60_000;
/** `retryWithBackoff` sends a model call up to 4 times, each with the full limit. */
const API_SENDS = 4;

/**
 * A long run: the limits of its steps and sends add up to more than 1 hour,
 * or one of them is `none`. A claude-code run is sent once (its errors are
 * never sent again), and so is the summary call of a command here.
 */
export function isLongRun(provider: ProviderName, limits: ResolvedRunLimits): boolean {
  const command = limits.command_timeout?.value ?? 0;
  const llm = limits.llm_timeout?.value ?? 0;
  if (command === "none" || llm === "none") return true;
  const sends = provider === "command" || provider === "claude-code" ? 1 : API_SENDS;
  return command + llm * sends > LONG_RUN_MS;
}

/** A scheduled row whose time has come (and whose pin, if any, has passed). */
export function isDue(row: Pick<TaskRecord<unknown>, "scheduledFor" | "notBefore">, now: number): boolean {
  if (!row.scheduledFor) return false;
  if (Date.parse(row.scheduledFor) > now) return false;
  return !(row.notBefore && Date.parse(row.notBefore) > now);
}

/** The live run of the same task or job that `run` waits for, as its wait. */
export function earlierRunWait(live: Iterable<SlotRun>, run: Pick<SlotRun, "taskId" | "jobId">): SlotWait | undefined {
  let ofJob = false;
  for (const l of live) {
    if (l.taskId === run.taskId) return { reason: "earlier_run", text: "waits for the earlier run of this task to stop" };
    if (run.jobId !== undefined && l.jobId === run.jobId) ofJob = true;
  }
  return ofJob ? { reason: "earlier_run", text: "waits for the earlier run of this job to stop" } : undefined;
}

/** Why `run` may not start beside the `live` runs; undefined when a slot is free for it. */
export function slotWait(limits: SlotLimits, live: readonly SlotRun[], run: SlotRun): SlotWait | undefined {
  const earlier = earlierRunWait(live, run);
  if (earlier) return earlier;
  const full = (reason: SlotReason, what: string): SlotWait => ({ reason, text: `waits for a run slot: ${what}` });
  if (live.length >= limits.total) return full("total", `${live.length} of ${limits.total} in use`);
  const mine = live.filter((l) => l.project === run.project);
  const user = run.project === undefined ? "runs without a project use" : "this project uses";
  if (mine.length >= limits.perProject) return full("project", `${user} ${mine.length} of ${limits.perProject}`);
  if (!run.long) return undefined;
  const long = live.filter((l) => l.long).length;
  if (long >= limits.long) return full("long", `${long} of ${limits.long} long runs in use`);
  const mineLong = mine.filter((l) => l.long).length;
  if (mineLong >= limits.longPerProject) return full("long", `${user} ${mineLong} of ${limits.longPerProject} for long runs`);
  return undefined;
}

/** A due row in the planner: its slot facts and the times that order it. */
export interface DueRun extends SlotRun {
  scheduledFor: string;
  deadline?: string;
}

type Planned = Pick<DueRun, "taskId" | "scheduledFor" | "deadline">;

/** Oldest planned start, then earliest deadline (none last), then id. */
export function byStart(a: Planned, b: Planned): number {
  const deadline = (r: Planned) => (r.deadline ? Date.parse(r.deadline) : Number.MAX_VALUE);
  return (
    Date.parse(a.scheduledFor) - Date.parse(b.scheduledFor) ||
    deadline(a) - deadline(b) ||
    (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0)
  );
}

/**
 * Give the free slots to the due rows: the ids to start, in order, and for
 * every other row why it waits. A row whose project or class is full is
 * passed over; it does not block the rows behind it.
 */
export function planSlots(total: number, live: readonly SlotRun[], due: readonly DueRun[]): { start: string[]; waiting: Map<string, SlotWait> } {
  const limits = slotLimits(total);
  const taken = [...live];
  const start: string[] = [];
  const waiting = new Map<string, SlotWait>();
  for (const run of [...due].sort(byStart)) {
    const wait = slotWait(limits, taken, run);
    if (wait) {
      waiting.set(run.taskId, wait);
      continue;
    }
    start.push(run.taskId);
    taken.push(run);
  }
  return { start, waiting };
}
