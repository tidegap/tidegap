/**
 * Action states with reasons (redesign KTD3). Each action of a task or a
 * job is allowed, or not allowed now with the reason as a sentence; an
 * action the caller can never have on this task or job is absent. An action
 * that asks first carries the confirmation's words. Built from today's
 * rules (core `taskActions` and `runNowRefusal`, unchanged), the readiness,
 * the caller and the job's running run; `/api/tasks`, `/api/tasks/<id>` and
 * `/api/jobs` add them only with `states=1`, so their bodies stay as before.
 */

import { BATCH_SUBMIT_INTERRUPTED_ERROR, isBatchLostError, isRepeating, JOB_AUTO_PAUSE_FAILURES, type JobRecord, jobRunTotals, runNowRefusal, taskActions, taskProvider, type TaskRecord, type TaskStore } from "@tidegap/core";

import { taskSummary } from "../../commands/queue.js";
import { shownJobTitle } from "../titles.js";
import { countText, machine, plainText, WORDS, type Formatter } from "./words.js";

/** The words of a question asked before the action; `keep` is the way back. */
export interface Confirm {
  title: string;
  body: string;
  keep: string;
  go: string;
  /** The command the action runs again, shown under the body. */
  command?: string;
  /** The folder it runs in (`~` when the task names none), shown with the command. */
  folder?: string;
}

/** A request the page sends as it is, once an undo window has passed. */
export interface Send {
  method: "POST";
  path: string;
  body: Record<string, unknown>;
}

/**
 * An action the page undoes for 5 seconds instead of asking: nothing is sent
 * until the window ends. `line` is the toast with Undo, `kept` the toast after
 * Undo. `send`, when present, is the request to send after the window (a
 * Move's preset or picked time); without it the page sends the action's
 * route (Cancel: `POST /api/tasks/<id>/cancel` with `{"waiting": true}`).
 */
export interface Undo {
  line: string;
  kept: string;
  send?: Send;
}

/**
 * An action is allowed (with the question it asks first or its undo toast,
 * a grey line that says what it does now when that differs from its label,
 * and the request to send after the question when it is not the action's
 * plain route), or not allowed now with the reason.
 */
export type ActionState = { allowed: true; confirm?: Confirm; undo?: Undo; note?: string; send?: Send } | { allowed: false; reason: string };

export type ActionStates = Record<string, ActionState>;

/** Reasons and notes, as `design.md` words them. */
export const REASONS = {
  cannotRun: "Tasks cannot run now: the background service is off.",
  whileRunning: "Run now and Move are off while a task runs.",
  sentToProvider: "Already sent to the provider",
  runRunning: "A run is running now",
  resumeFirst: "Resume it first",
  secretMissing: "A secret is missing",
  savesInBrowser: "Saving works in the browser",
  opensInBrowser: "Open works in a browser. Here, use Save.",
  commandReply: "A command has no conversation to answer.",
} as const;

/** What an allowed act does while tasks cannot run: it only queues (design toasts "set to run now, but tasks cannot run"). */
export const QUEUES_ONLY = {
  retry: "Tasks cannot run now: Retry queues it, and it starts once the background service runs.",
  reply: "Tasks cannot run now: the reply waits until the background service runs.",
} as const;

export const NOTES = {
  cancelled:
    "Run now, Move, Retry and Reply are gone: a cancelled task does not run again. To do this work, ask the agent to queue it again; you can copy the prompt below.",
  cancelledCommand:
    "Run now, Move, Retry and Reply are gone: a cancelled task does not run again. To do this work, ask the agent to queue it again; you can copy the command below.",
  cancelledJobRun: "Run now, Move, Retry and Reply are gone: a cancelled run does not run again. The job makes its next run by itself.",
  jobRetry: "The job retries its runs.",
  jobPaused: "The job paused itself after 3 failed runs in a row; resume it to run again.",
  jobPausedByYou: "The job is paused; resume it to run again.",
  jobStopped: "The job does not run any more.",
  mayHaveBilled: "No Retry: the provider may have run this task and billed it. Check the provider's batch list before you ask for it again.",
} as const;

const ALLOWED: ActionState = { allowed: true };
/** Core's `pauseReason` of a job whose stored template does not parse (`jobs.ts`). */
const CORRUPT_TEMPLATE = "corrupt template";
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
  /** The job's next run, for "Next try 05:42, before 08:00." on a failed run; absent when unknown. */
  nextRun?: { at: string; by?: string };
  fmt: Formatter;
}

/** The command and folder of a `command` task, or undefined for every other task. */
export function commandOf(r: TaskRecord<unknown>): { run: string; cwd?: string } | undefined {
  try {
    const spec = JSON.parse(r.bodyJson ?? "null") as { provider?: unknown; command?: { run?: unknown; cwd?: unknown } } | null;
    if (spec?.provider !== "command" || typeof spec.command?.run !== "string") return undefined;
    return { run: spec.command.run, ...(typeof spec.command.cwd === "string" ? { cwd: spec.command.cwd } : {}) };
  } catch {
    return undefined;
  }
}

function stopSeriesConfirm(r: TaskRecord<unknown>, fmt: Formatter): Confirm {
  const title = String(taskSummary(r).display_title);
  const run = r.status === "running" || r.status === "submitted" ? "Its current run" : r.scheduledFor ? `Its waiting run at ${fmt.when(r.scheduledFor)}` : "Its waiting run";
  return {
    title: "Stop this series?",
    body: `“${title}” will not repeat. ${run} is cancelled too. Earlier results stay in the Journal.`,
    keep: KEEP,
    go: "Stop series",
  };
}

type CancelFacts = Pick<TaskRecord<unknown>, "status" | "jobId" | "repeat">;

/** What happens after a Cancel, as core `cancelTask` acts: a repeating task skips this run; a job's run leaves the job to plan its next. */
function cancelAfter(r: CancelFacts): string {
  return r.jobId ? " The job makes its next run by itself." : isRepeating(r) ? " Its series goes on: the next run is planned as usual." : "";
}

/**
 * The question before Cancel of a task that has started, which no undo can
 * bring back: a running one has its run stopped (core's cancel watch); one in
 * a provider batch is only dropped here, and the provider may still run and
 * bill it. `title` null when the task is not known.
 */
export function cancelConfirm(title: string | null, r: CancelFacts): Confirm {
  const it = title === null ? "The task" : `“${title}”`;
  const what =
    r.status === "submitted"
      ? `${it} is in a provider batch. Tidegap stops waiting for its answer, but the provider may still run it and bill it.`
      : `${it} is running now. Its run is stopped and does not start again.`;
  return { title: r.jobId ? "Cancel this run?" : "Cancel this task?", body: `${what}${cancelAfter(r)}`, keep: KEEP, go: "Yes, cancel" };
}

/** Cancel: a waiting task undoes for 5 seconds (R25); a started one asks first. */
function cancelState(r: TaskRecord<unknown>): ActionState {
  const title = String(taskSummary(r).display_title);
  if (r.status === "running" || r.status === "submitted") return { allowed: true, confirm: cancelConfirm(title, r) };
  return { allowed: true, undo: { line: `Cancelled “${title}”.${cancelAfter(r)}`, kept: `Kept “${title}”.` } };
}

/** The question before a command task runs its command again, with the command and its folder under it. */
function commandRetryConfirm(command: { run: string; cwd?: string } | undefined): Confirm {
  return {
    title: "Run the command again?",
    body: `Within 5 minutes Tidegap runs this on this ${machine()}, as you:`,
    keep: KEEP,
    go: "Run again",
    ...(command ? { command: command.run, folder: command.cwd ?? "~" } : {}),
  };
}

/** Why a failed run of a job has no Retry: the disabled Retry's reason, with the job's next try when it is known. */
function jobRetryReason(input: TaskStateInput): string {
  const job = input.job;
  if (job?.status === "ended" || job?.status === "removed") return NOTES.jobStopped;
  if (job?.status === "paused") return job.consecutiveFailures >= JOB_AUTO_PAUSE_FAILURES ? NOTES.jobPaused : NOTES.jobPausedByYou;
  return input.nextRun ? `${NOTES.jobRetry} Next try ${input.fmt.when(input.nextRun.at)}.` : NOTES.jobRetry;
}

/**
 * The failure count of a job's latest run while the job is active, or null:
 * an older run, or a job that paused itself or ended, would read a count
 * that is not this run's.
 */
function jobFailureNote(r: TaskRecord<unknown>, job: JobRecord | undefined): string | null {
  if (job?.status !== "active" || job.lastTaskId !== r.taskId || job.consecutiveFailures < 1) return null;
  const n = Math.min(job.consecutiveFailures, JOB_AUTO_PAUSE_FAILURES);
  return `This is failure ${n} of ${JOB_AUTO_PAUSE_FAILURES}; after ${JOB_AUTO_PAUSE_FAILURES} in a row the job pauses itself.`;
}

/** A failure the provider may have run and billed (a Batch submit cut off, a lost batch): no Retry, from anyone. */
function mayHaveBilled(r: TaskRecord<unknown>): boolean {
  return r.error === BATCH_SUBMIT_INTERRUPTED_ERROR || isBatchLostError(r.error);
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
  let note: string | null = null;
  if (base.cancel) states.cancel = cancelState(r);
  if (base.stopSeries) states.stopSeries = { allowed: true, confirm: stopSeriesConfirm(r, input.fmt) };
  // Run now and Move: a provider call (a command task too), while it waits.
  const moves = (reason: string | undefined) => {
    const state = reason ? blocked(reason) : ALLOWED;
    states.reschedule = state;
    states.runNow = state;
    states.later = state;
  };
  if (base.runNow) {
    moves(undefined);
    // Only Run now: it promises a start now. Retry, Reply and Move only set a time (design toasts:
    // "set to run now, but tasks cannot run" with Start it), so they stay allowed.
    if (input.serviceOff) states.runNow = blocked(REASONS.cannotRun);
  } else if (r.status === "running") moves(REASONS.whileRunning);
  else if (r.status === "submitted") moves(REASONS.sentToProvider);
  if (base.reply && input.canReply) states.reply = input.serviceOff ? { allowed: true, note: QUEUES_ONLY.reply } : ALLOWED;
  // A finished command has no conversation: Reply is grey with the reason (core offers it no reply).
  else if (command && r.status === "completed" && input.canReply) states.reply = blocked(REASONS.commandReply);
  if (base.markRead) states.markRead = ALLOWED;
  if (base.retry) {
    const queues = input.serviceOff ? { note: QUEUES_ONLY.retry } : {};
    const confirm = command ? { confirm: commandRetryConfirm(commandOf(r)) } : {};
    states.retry = command || input.serviceOff ? { allowed: true, ...confirm, ...queues } : ALLOWED;
  } else if (r.status === "failed" && mayHaveBilled(r)) {
    note = NOTES.mayHaveBilled;
  } else if (r.status === "failed" && r.jobId) {
    // A job's run has Retry grey with the reason: the job retries by itself.
    states.retry = blocked(jobRetryReason(input));
    note = jobFailureNote(r, input.job);
  }
  if (r.status === "cancelled") note = r.jobId ? NOTES.cancelledJobRun : command ? NOTES.cancelledCommand : NOTES.cancelled;
  return { states, note };
}

/**
 * The questions of a caller that asks before every act and offers no undo:
 * the extension's popup (design.md "Extension", the questions kept from 0.32).
 */
export const ASKED = {
  runNow: { title: "Run this task within 5 minutes?", body: "", keep: "Not now", go: "Yes, run now" },
  /** The refusal of an asked Cancel (`waiting: true`) when the task started between the question and the answer. */
  cancelStarted: "It started before you confirmed, so it was not cancelled. Cancel it again to stop its run.",
} as const;

/** The question before Cancel of a task that waits, for a caller that asks instead of offering Undo. */
function askedCancel(r: TaskRecord<unknown>): Confirm {
  const title = String(taskSummary(r).display_title);
  return { title: r.jobId ? "Cancel this run?" : "Cancel this task?", body: `“${title}” does not run.${cancelAfter(r)}`, keep: KEEP, go: "Yes, cancel" };
}

/** A task's states for a caller that asks first: Cancel of a waiting task and Run now ask, nothing offers Undo. */
export function askedTaskStates(r: TaskRecord<unknown>, states: ActionStates): ActionStates {
  const out = { ...states };
  const cancel = out.cancel;
  // The answer sends `waiting: true`, so a task that started meanwhile is refused, never stopped unasked.
  if (cancel?.allowed && cancel.undo) out.cancel = { allowed: true, confirm: askedCancel(r), send: { method: "POST", path: `/api/tasks/${encodeURIComponent(r.taskId)}/cancel`, body: { waiting: true } } };
  if (out.runNow?.allowed && !out.runNow.confirm) out.runNow = { ...out.runNow, confirm: { ...ASKED.runNow } };
  return out;
}

/** A job's states for a caller that asks first: Run now asks "Run “Nightly report” once more now?". */
export function askedJobStates(job: Pick<JobRecord, "title" | "titleSource" | "template">, states: ActionStates): ActionStates {
  const run = states.run_now;
  if (!run?.allowed || run.confirm) return states;
  return { ...states, run_now: { ...run, confirm: { title: `Run “${plainText(shownJobTitle(job))}” once more now?`, body: "", keep: "Not now", go: "Yes, run now" } } };
}

/** A task's buttons in the extension's popup, in its order, with their labels (the page's words). */
const POPUP_ACTS = [
  ["later", WORDS.agenda.later],
  ["cancel", WORDS.acts.cancel],
  ["runNow", WORDS.acts.runNow],
] as const;

/** A shared reason that reads after the names of the acts it turns off. */
const OFF_BECAUSE: Readonly<Record<string, string>> = {
  [REASONS.whileRunning]: "are off while a task runs.",
  [REASONS.sentToProvider]: "are off: already sent to the provider.",
};

/**
 * The one line under a task's buttons in the popup, naming each act as its
 * button does: "Later and Run now are off: already sent to the provider.";
 * the reasons each once otherwise; null when every act is allowed.
 */
export function popupActionLine(states: ActionStates): string | null {
  const off = POPUP_ACTS.flatMap(([key, label]) => {
    const s = states[key];
    return s && !s.allowed ? [{ label, reason: s.reason }] : [];
  });
  if (off.length === 0) return null;
  const reasons = [...new Set(off.map((o) => o.reason))];
  const shared = reasons.length === 1 ? OFF_BECAUSE[reasons[0]!] : undefined;
  if (shared && off.length > 1) return `${off.map((o) => o.label).join(" and ")} ${shared}`;
  if (shared) return `${off[0]!.label} is ${shared.slice("are ".length)}`;
  return reasons.map((r) => (/[.!?]$/.test(r) ? r : `${r}.`)).join(" ");
}

/** The user agent mark of a Mac app whose window saves downloads with a save panel. */
export const MAC_DOWNLOADS_MARK = /\bTidegapMac\/[\w.+-]+ \(downloads\)/;

/**
 * Save of an attachment, by host: a browser saves; the Mac window saves only
 * when its app says it can (`TidegapMac/<version> (downloads)` in its user
 * agent), else Save is grey with "Saving works in the browser" and the pane
 * offers Open in browser.
 */
export function attachmentSaveState(caller: "page" | "macos" | "extension" | undefined, userAgent: string | undefined): ActionState {
  const ua = userAgent ?? "";
  const macWindow = caller === "macos" || /\bTidegapMac\//.test(ua);
  return macWindow && !MAC_DOWNLOADS_MARK.test(ua) ? blocked(REASONS.savesInBrowser) : ALLOWED;
}

/**
 * Open of an attachment, by host: the Mac window that saves downloads opens
 * no new tab, so there Open is grey with its reason and Save does the work;
 * a browser and an older Mac app (no mark) keep Open.
 */
export function attachmentOpenState(userAgent: string | undefined): ActionState {
  return MAC_DOWNLOADS_MARK.test(userAgent ?? "") ? blocked(REASONS.opensInBrowser) : ALLOWED;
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

/**
 * The question before a removal, counted as core `removeJob` acts: it
 * cancels every queued and scheduled run of the job; a run that is running
 * or in a provider batch is not stopped and finishes.
 */
function removeConfirm(job: JobRecord, store: TaskStore): Confirm {
  const byStatus = store.countByStatus({ jobId: job.jobId });
  const waitingN = (byStatus.queued ?? 0) + (byStatus.scheduled ?? 0);
  const runningN = (byStatus.running ?? 0) + (byStatus.submitted ?? 0);
  // The job pane's count: one per occurrence, its retries in it.
  const finished = jobRunTotals(store, job.jobId).count;
  const waiting =
    waitingN === 0 ? (runningN === 0 ? "Nothing waits to run." : "") : waitingN === 1 ? "Its waiting run is cancelled." : `Its ${countText(waitingN)} waiting runs are cancelled.`;
  const running = runningN === 0 ? "" : runningN === 1 ? "Its run that is running now is not stopped; it finishes." : `Its ${countText(runningN)} runs that are running now are not stopped; they finish.`;
  const kept = finished === 0 ? "" : finished === 1 ? "Its finished run stays in the Journal." : `Its ${countText(finished)} finished runs stay in the Journal.`;
  const body = [waiting, running, kept, "This cannot be undone."].filter(Boolean).join(" ");
  return { title: `Remove the job “${plainText(shownJobTitle(job))}”?`, body, keep: KEEP, go: "Remove job" };
}

/**
 * A job's action states. Keys follow the job's `actions`: `edit`, `pause`,
 * `resume`, `run_now`, `remove`. Run now is grey with a missing secret or
 * the Claude limit (design "Jobs" reasons) although the server would queue
 * the run: it would fail or wait.
 */
export function jobActionStates(job: JobRecord, input: JobStateInput): ActionStates {
  const states: ActionStates = {};
  // A stored template that does not parse: core refuses every action but remove.
  if (job.pauseReason === CORRUPT_TEMPLATE) {
    if (input.canAuthor) states.remove = { allowed: true, confirm: removeConfirm(job, input.store) };
    return states;
  }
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
  if (input.canAuthor && job.status !== "removed") states.remove = { allowed: true, confirm: removeConfirm(job, input.store) };
  return states;
}
