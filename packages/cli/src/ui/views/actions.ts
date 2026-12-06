/**
 * Action states with reasons (redesign KTD3). Each action of a task or a
 * job is allowed, or not allowed now with the reason as a sentence; an
 * action the caller can never have on this task or job is absent. An action
 * that asks first carries the confirmation's words. Built from today's
 * rules (core `taskActions` and `runNowRefusal`, unchanged), the readiness,
 * the caller and the job's running run; `/api/tasks`, `/api/tasks/<id>` and
 * `/api/jobs` add them only with `states=1`, so their bodies stay as before.
 */

import {
  JOB_AUTO_PAUSE_FAILURES,
  runNowRefusal,
  taskActions,
  taskProvider,
  type JobRecord,
  type TaskRecord,
  type TaskStore,
} from "@tidegap/core";

import { taskSummary } from "../../commands/queue.js";
import { countText, type Formatter } from "./words.js";

/** The words of a question asked before the action; `keep` is the way back. */
export interface Confirm {
  title: string;
  body: string;
  keep: string;
  go: string;
  /** The command the action runs again, shown under the body. */
  command?: string;
}

export type ActionState = { allowed: true; confirm?: Confirm } | { allowed: false; reason: string };

export type ActionStates = Record<string, ActionState>;

/** Reasons and notes, as `design.md` words them. */
export const REASONS = {
  cannotRun: "Tasks cannot run now",
  whileRunning: "Run now and Move are off while a task runs.",
  sentToProvider: "Already sent to the provider",
  runRunning: "A run is running now",
  resumeFirst: "Resume it first",
  secretMissing: "A secret is missing",
} as const;

export const NOTES = {
  command: "A command task runs at the time it was given. It cannot be moved, run early or replied to.",
  cancelled:
    "Run now, Move, Retry and Reply are gone: a cancelled task does not run again. To do this work, ask the agent to queue it again; you can copy the prompt below.",
  jobRetry: "No Retry on a job's run: the job retries by itself.",
} as const;

const ALLOWED: ActionState = { allowed: true };
const KEEP = "Keep";

function blocked(reason: string): ActionState {
  return { allowed: false, reason };
}

/** What the task's caller and the server's state add to the task's own rules. */
export interface TaskStateInput {
  /** The caller may reply (the page and the Mac app, never an extension). */
  canReply: boolean;
  /** The background service does not run, so nothing due starts. */
  serviceOff: boolean;
  /** The job of a job's run, for its failure count; absent when it is not one or the job is gone. */
  job?: JobRecord;
  fmt: Formatter;
}

/** The command of a one-off `command` task, or undefined. */
function commandOf(r: TaskRecord<unknown>): string | undefined {
  try {
    const spec = JSON.parse(r.bodyJson ?? "null") as { command?: { run?: unknown } } | null;
    return typeof spec?.command?.run === "string" ? spec.command.run : undefined;
  } catch {
    return undefined;
  }
}

function stopSeriesConfirm(r: TaskRecord<unknown>, fmt: Formatter): Confirm {
  const title = String(taskSummary(r).display_title);
  const run = r.status === "running" || r.status === "submitted" ? "Its run now" : r.scheduledFor ? `Its waiting run at ${fmt.when(r.scheduledFor)}` : "Its waiting run";
  return {
    title: "Stop this series?",
    body: `“${title}” will not repeat. ${run} is cancelled too. Earlier results stay in the Journal.`,
    keep: KEEP,
    go: "Stop series",
  };
}

/** The question before a command task runs its command again, with the command under it. */
function commandRetryConfirm(run: string | undefined): Confirm {
  return {
    title: "Run the command again?",
    body: "Within 5 minutes Tidegap runs this on this Mac, as you:",
    keep: KEEP,
    go: "Run again",
    ...(run !== undefined ? { command: run } : {}),
  };
}

/** The job's own retry line: who retries, and how many failures in a row pause it. */
function jobRetryNote(job: JobRecord | undefined): string {
  if (!job || job.consecutiveFailures < 1) return NOTES.jobRetry;
  const n = Math.min(job.consecutiveFailures, JOB_AUTO_PAUSE_FAILURES);
  return `${NOTES.jobRetry} This is failure ${n} of ${JOB_AUTO_PAUSE_FAILURES}; after ${JOB_AUTO_PAUSE_FAILURES} in a row the job pauses itself.`;
}

/**
 * A task's action states and the one line that explains the actions it
 * lacks (`note`, null when none). Keys follow `actions`: `cancel`,
 * `stopSeries`, `reschedule`, `runNow`, `later`, `reply`, `markRead`, `retry`.
 */
export function taskActionStates(r: TaskRecord<unknown>, input: TaskStateInput): { states: ActionStates; note: string | null } {
  const base = taskActions(r);
  const command = taskProvider(r) === "command";
  const states: ActionStates = {};
  let note: string | null = command ? NOTES.command : null;
  if (base.cancel) states.cancel = ALLOWED;
  if (base.stopSeries) states.stopSeries = { allowed: true, confirm: stopSeriesConfirm(r, input.fmt) };
  // Run now and Move: a provider call that is not a command, while it waits.
  if (!command) {
    const moves = (reason: string | undefined) => {
      const state = reason ? blocked(reason) : ALLOWED;
      states.reschedule = state;
      states.runNow = state;
      states.later = state;
    };
    if (base.runNow) {
      moves(undefined);
      if (input.serviceOff) states.runNow = blocked(REASONS.cannotRun);
    } else if (r.status === "running") moves(REASONS.whileRunning);
    else if (r.status === "submitted") moves(REASONS.sentToProvider);
  }
  if (base.reply && input.canReply && !command) states.reply = ALLOWED;
  if (base.markRead) states.markRead = ALLOWED;
  if (base.retry) {
    states.retry = command ? { allowed: true, confirm: commandRetryConfirm(commandOf(r)) } : ALLOWED;
  } else if (r.status === "failed" && r.jobId) {
    note = jobRetryNote(input.job);
  }
  if (r.status === "cancelled") note = NOTES.cancelled;
  return { states, note };
}

/** What a job's caller and the server's state add to the job's own rules. */
export interface JobStateInput {
  store: TaskStore;
  /** The caller may edit and remove jobs (the page and the Mac app, never an extension). */
  canAuthor: boolean;
  /** Secret names the job needs that the secrets file lacks. */
  missingSecrets: readonly string[];
  /** Until when the next run waits for the Claude limit, or null. */
  deferredUntil: string | null;
  now: Date;
  fmt: Formatter;
}

/** The pending runs of a job that a removal cancels: its planned run and an extra run, while they wait or run. */
function liveRuns(store: TaskStore, job: JobRecord): TaskRecord<unknown>[] {
  const ids = [...new Set([job.pendingTaskId, job.extraTaskId].filter((id): id is string => typeof id === "string"))];
  return ids.map((id) => store.get(id)).filter((t): t is TaskRecord<unknown> => !!t && ["queued", "scheduled", "running", "submitted"].includes(t.status));
}

/** Why Run now is off for an active job, or undefined when it may run. */
function runNowReason(job: JobRecord, live: readonly TaskRecord<unknown>[], input: JobStateInput): string | undefined {
  const refusal = runNowRefusal(input.store, job, input.now.getTime());
  if (refusal !== undefined) {
    if (live.some((t) => t.status === "running" || t.status === "submitted")) return REASONS.runRunning;
    const starts = live
      .map((t) => Math.max(Date.parse(t.notBefore ?? "") || 0, Date.parse(t.scheduledFor ?? "") || 0))
      .filter((t) => t > 0)
      .sort((a, b) => a - b)[0];
    const at = input.fmt.time(Math.max(starts ?? input.now.getTime(), input.now.getTime()));
    return `A run already starts at ${at}, within 5 minutes.`;
  }
  if (input.missingSecrets.length > 0) return REASONS.secretMissing;
  if (input.deferredUntil) return `Claude limit until ${input.fmt.when(input.deferredUntil)}`;
  return undefined;
}

function removeConfirm(job: JobRecord, live: readonly TaskRecord<unknown>[], store: TaskStore): Confirm {
  const byStatus = store.countByStatus({ jobId: job.jobId });
  const finished = (byStatus.completed ?? 0) + (byStatus.failed ?? 0);
  const waiting = live.length === 0 ? "Nothing waits to run." : live.length === 1 ? "Its waiting run is cancelled." : `Its ${countText(live.length)} waiting runs are cancelled.`;
  const kept = finished === 0 ? "" : finished === 1 ? " Its finished run stays in the Journal." : ` Its ${countText(finished)} finished runs stay in the Journal.`;
  return { title: `Remove the job “${job.title}”?`, body: `${waiting}${kept} This cannot be undone.`, keep: KEEP, go: "Remove job" };
}

/** A job's action states. Keys follow the job's `actions`: `edit`, `pause`, `resume`, `run_now`, `remove`. */
export function jobActionStates(job: JobRecord, input: JobStateInput): ActionStates {
  const states: ActionStates = {};
  const open = job.status === "active" || job.status === "paused";
  const live = liveRuns(input.store, job);
  if (input.canAuthor && open) states.edit = ALLOWED;
  if (job.status === "active") {
    states.pause = ALLOWED;
    const reason = runNowReason(job, live, input);
    states.run_now = reason ? blocked(reason) : ALLOWED;
  }
  if (job.status === "paused") {
    states.resume = ALLOWED;
    states.run_now = blocked(REASONS.resumeFirst);
  }
  if (input.canAuthor && job.status !== "removed") states.remove = { allowed: true, confirm: removeConfirm(job, live, input.store) };
  return states;
}
