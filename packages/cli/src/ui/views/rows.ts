/**
 * The row presenter (redesign U15): one task row for every list, ready to
 * draw. Its status word, its time column, its title, one second line (the
 * last lines of a result, the cause of a failure, why it is late, when it
 * starts), its tags, its band, the words on its right, and its two or three
 * acts with their states. The page counts, sorts and words nothing of a row.
 *
 * A row never pairs "now" with a word that contradicts it (issue #343): a
 * due task that is not late reads "starts within 5 minutes", or what it
 * waits for; once two checks
 * pass without a start it is a late row with its cause.
 */

import {
  isRepeating,
  taskProvider,
  taskResultText,
  taskSummaryText,
  type JobRecord,
  type RunWaits,
  type TaskRecord,
  type TaskStatus,
} from "@tidegap/core";

import { taskSummary } from "../../commands/queue.js";
import { commandOf, popupActionLine, taskActionStates, type ActionState, type ActionStates } from "./actions.js";
import { extensionFailureSentence, failureSentence, plainText } from "./failures.js";
import { dueAt, RUNNER_NAMES, waitsForText, type HoldingTask, type LateCause } from "./needs-you.js";
import { bandOf, durationText, gramsText, machine, WORDS, type Formatter } from "./words.js";

/** Where a row sits; it decides the time column, the second line and the acts. */
export type RowPlace = "failed" | "result" | "late" | "running" | "waiting" | "later";

export interface Band {
  band: string;
  word: string;
}

export interface Tag {
  kind: "failed" | "new_result" | "late" | "job_run" | "repeats" | "next_in_series" | "same_cause" | "cancelled";
  text: string;
}

/** One button on a row: an action of the task (its state from `action_states`), or a link. */
export interface RowAct {
  /** An `action_states` key, `dismiss` (marks a failure read), `open_task` with `task_id`, or `open_job` with `job_id`. */
  key: string;
  label: string;
  state: ActionState;
  task_id?: string;
  job_id?: string;
}

export interface Row {
  kind: "task";
  task_id: string;
  status: TaskStatus;
  /** The status word: Waiting, Running, In a provider batch, Completed, Failed, Cancelled. */
  state: string;
  /** The time column: `15:00`, `now`, `95 min`, `Batch`, `Sat 12`. */
  time: string;
  title: string;
  /** The second line, or null. Untrusted task text stays text. */
  line: string | null;
  tags: Tag[];
  band: Band | null;
  /** The words at the right: `by 23:59 · Anthropic`, `Claude Code · site`; null for none. */
  meta: string | null;
  unread: boolean;
  job_id: string | null;
  acts: RowAct[];
  action_states: ActionStates;
  action_note: string | null;
}

/** One line of the row menu: an act, its key, and (`copy`) the text a copy act copies. */
export interface MenuItem {
  /** An `action_states` key, `open`, `dismiss`, `copyTitle`, `copyCommand`, `open_job` or `run_job_now` (with `job_id`). */
  key: string;
  label: string;
  state: ActionState;
  /** The key that does it (`n`, `⇧C`, `⌫`), or null. */
  shortcut: string | null;
  /** One line under the label (`Asks first. Ends the daily repeat.`). */
  hint?: string;
  copy?: string;
  job_id?: string;
}

/** A series' next run, not queued yet (it is queued when the current one ends). */
export interface ProjectedRow {
  kind: "projected";
  /** The run it follows. */
  task_id: string;
  time: string;
  title: string;
  tags: Tag[];
  meta: string;
}

/** What every row of one answer shares. */
export interface RowContext {
  fmt: Formatter;
  now: Date;
  /** The caller may reply (the page and the Mac app). */
  canReply: boolean;
  /** The background service does not run. */
  serviceOff: boolean;
  /** Jobs by id, for a run's job and its failure count. */
  jobs: ReadonlyMap<string, JobRecord>;
  /** The forecast band of the hour that holds `ms`, or null. */
  bandAt: (ms: number) => Band | null;
  /** The running task that holds due tasks (the late cause `waits_for`). */
  holding: HoldingTask | null;
  /** Why due tasks wait for a run slot or an earlier run; absent: none does. */
  waits?: RunWaits;
  /** When each running task's run began, by task id. */
  runningSince: ReadonlyMap<string, string>;
  /** Leave out the Failed and New result tags: the group's sub-head says it. */
  subheads?: boolean;
  /** When each active job runs next (ISO), by job id: a failed run's "Next try". */
  jobNext?: ReadonlyMap<string, string>;
}

const STATE_WORDS: Readonly<Record<TaskStatus, string>> = {
  queued: WORDS.states.waiting,
  scheduled: WORDS.states.waiting,
  running: WORDS.states.running,
  submitted: WORDS.states.batch,
  completed: WORDS.states.completed,
  failed: WORDS.states.failed,
  cancelled: WORDS.states.cancelled,
};

const REPEAT_WORDS: Readonly<Record<string, string>> = {
  daily: "Repeats daily",
  weekly: "Repeats weekly",
  quota_reset: "Repeats after each limit reset",
};

const PERIOD_MS: Readonly<Record<string, number>> = { daily: 86_400_000, weekly: 7 * 86_400_000 };

/** The line of a waiting task without a planned time (the released page's words). */
export const NOT_PLANNED = "not planned yet";

/** The longest second line, in characters. */
export const LINE_MAX = 200;

/** A runner's name as a row says it (`Anthropic`, `Claude Code`, `Command`); null when the body names none. */
export function runnerName(r: TaskRecord<unknown>): string | null {
  const p = taskProvider(r);
  if (!p) return null;
  if (p === "command") return "Command";
  return RUNNER_NAMES[p] ?? p;
}

/** The last part of a folder path: the project name a row may show (the path only under Details). */
function folderName(cwd: string | undefined): string | null {
  const name = cwd?.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
  return name ? name : null;
}

/** `15:00` today, `Sun 08:00` within the week, `Mon 14 Dec 08:00` beyond. */
export function shortWhen(fmt: Formatter, ms: number): string {
  const offset = fmt.dayOffset(ms);
  if (offset === 0) return fmt.time(ms);
  const date = fmt.date(ms);
  return offset > 0 && offset < 7 ? `${date.split(" ")[0]} ${fmt.time(ms)}` : `${date} ${fmt.time(ms)}`;
}

/** `Sat 12`: a day in the time column of the Later group. */
function shortDay(fmt: Formatter, ms: number): string {
  return fmt.date(ms).split(" ").slice(0, 2).join(" ");
}

/** "by 23:59", "before the Claude limit resets", or null without a deadline. */
function deadlineText(r: TaskRecord<unknown>, fmt: Formatter): string | null {
  if (r.deadlineKind === "quota_reset") return /^(claude|anthropic|claude-code)$/i.test(r.quotaProvider ?? "") ? "before the Claude limit resets" : "before the limit resets";
  const at = Date.parse(r.deadline ?? "");
  return Number.isFinite(at) ? `by ${shortWhen(fmt, at)}` : null;
}

/** One line of untrusted text: whitespace folded, cut to `max` characters at the end with `…`. */
export function clipEnd(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1).trimEnd()}…`;
}

/**
 * The last lines of a result, as a new-result row shows them: up to three
 * lines joined by two spaces, the start cut with `…` past {@link LINE_MAX}
 * characters. Reads only the end of a long result.
 */
export function lastLines(text: string | undefined): string | null {
  if (!text) return null;
  const tail = text.length > 4 * LINE_MAX ? text.slice(-4 * LINE_MAX) : text;
  const lines = tail
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const joined = lines.slice(-3).join("  ");
  const cut = tail !== text || lines.length > 3 || joined.length > LINE_MAX;
  if (!cut) return joined;
  const end = joined.slice(-(LINE_MAX - 1));
  const word = end.indexOf(" ");
  return `…${word > 0 && word < 20 ? end.slice(word + 1) : end}`;
}

/** The cause sentence of a failed row: the plain sentence of its error (the error's first line when its kind is unknown). */
function failureLine(r: TaskRecord<unknown>): string {
  return clipEnd(failureSentence(r.error, taskProvider(r)), LINE_MAX);
}

/**
 * {@link clipEnd} at the last space before `max`, so the cut never splits a
 * word or a number; a text already cut with `…` loses its cut word too. A
 * single word longer than the line is cut as before.
 */
export function clipWords(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  const cut = one.endsWith("…");
  if (!cut && one.length <= max) return one;
  const space = one.lastIndexOf(" ", Math.min(max, one.length) - 1);
  return space > 0 ? `${one.slice(0, space).replace(/[\s,;:.]+$/, "")}…` : clipEnd(one, max);
}

/** The short word or time at the right of a popup row: "running", "in a batch", "15:00", "Sun 08:00"; null without a time. */
function popupWhen(r: TaskRecord<unknown>, fmt: Formatter): string | null {
  if (r.status === "running") return WORDS.extension.running;
  if (r.status === "submitted") return WORDS.extension.inBatch;
  const at = Date.parse((r.status === "failed" || r.status === "completed" || r.status === "cancelled" ? r.completedAt : r.scheduledFor) ?? "");
  return Number.isFinite(at) ? shortWhen(fmt, at) : null;
}

/**
 * A task row's words in the extension's popup: `when_short`, `action_line`
 * (why a due task waits, then its refused acts in one sentence, named as its buttons) and, on a failed
 * task, `failure_line` (the cause of a known kind as the Agenda's failed
 * row says it; any other error line as a fixed sentence).
 */
export function popupRowWords(r: TaskRecord<unknown>, states: ActionStates, fmt: Formatter, waits?: RunWaits): Record<string, string | null> {
  return {
    when_short: popupWhen(r, fmt),
    action_line: [waitSentence(waits, r.taskId), popupActionLine(states)].filter(Boolean).join(" ") || null,
    ...(r.status === "failed" ? { failure_line: clipWords(extensionFailureSentence(r.error, taskProvider(r)), LINE_MAX) } : {}),
  };
}

/** `today 23:59`, `Sun 08:00`: a time in a row's line, the day named as the row's time column names it. */
function lineWhen(fmt: Formatter, ms: number): string {
  return fmt.dayOffset(ms) === 0 ? `today ${fmt.time(ms)}` : shortWhen(fmt, ms);
}

/**
 * Why a waiting row runs at its hour, as the scheduler picked it: "you
 * picked this exact time"; a job's run "cleanest hour in its window
 * 00:00–08:00" (the run's earliest start to its deadline, both in the
 * answer's zone); else "cleanest hour [from Mon 09:00] before today 23:59"
 * or "… before the Claude limit resets". Null for a reply (it waits for no
 * clean hour). A command task is planned as any provider call (core
 * `insertProviderCall`), so it has the same line.
 */
function cleanestLine(r: TaskRecord<unknown>, ctx: RowContext): string | null {
  if (r.parentTaskId) return null;
  if (r.notBefore && r.notBefore === r.scheduledFor) return "you picked this exact time";
  const earliest = Date.parse(r.notBefore ?? "");
  const deadline = Date.parse(r.deadline ?? "");
  const quota = r.deadlineKind === "quota_reset";
  if (r.jobId && !quota && Number.isFinite(earliest) && Number.isFinite(deadline) && earliest < deadline) return `cleanest hour in its window ${ctx.fmt.time(earliest)}–${ctx.fmt.time(deadline)}`;
  const from = Number.isFinite(earliest) && earliest > ctx.now.getTime() ? ` from ${lineWhen(ctx.fmt, earliest)}` : "";
  if (quota) return `cleanest hour${from} ${deadlineText(r, ctx.fmt)}`;
  return Number.isFinite(deadline) ? `cleanest hour${from} before ${lineWhen(ctx.fmt, deadline)}` : null;
}

/** The wait of a due task as a sentence of its own: "Waits for a run slot: 1 of 1 in use."; null when it may start. */
export function waitSentence(waits: RunWaits | undefined, taskId: string): string | null {
  const text = waits?.waiting.get(taskId)?.text;
  return text ? `${text[0]!.toUpperCase()}${text.slice(1)}.` : null;
}

/** Why a late task has not started: the row's line, and the task pane's (the same words in both). */
export function lateLine(cause: LateCause | undefined, taskId: string, ctx: Pick<RowContext, "holding" | "now" | "waits">): string {
  switch (cause) {
    case "cannot_run":
      return "Tasks cannot run now: the background service is off.";
    case "waits_for":
      return `${waitsForText(ctx.holding, ctx.now.getTime())} Due tasks start when it ends.`;
    case "no_slot":
      return `Past its deadline. ${waitSentence(ctx.waits, taskId) ?? ""}`.trim();
    case "earlier_run":
      return waitSentence(ctx.waits, taskId) ?? "Not started at its time.";
    case "asleep":
      return `Late because the ${machine()} was off or asleep.`;
    default:
      return "Not started at its time.";
  }
}

function tagsOf(r: TaskRecord<unknown>, place: RowPlace, ctx: RowContext, lateMs: number | null): Tag[] {
  const tags: Tag[] = [];
  if (place === "failed" && !ctx.subheads) tags.push({ kind: "failed", text: WORDS.tags.failed });
  if (place === "result" && !ctx.subheads) tags.push({ kind: "new_result", text: WORDS.tags.newResult });
  if (place === "late" && lateMs !== null) tags.push({ kind: "late", text: `${WORDS.tags.late} ${durationText(lateMs)}` });
  if (r.jobId) tags.push({ kind: "job_run", text: WORDS.tags.jobRun });
  const repeat = r.repeat && r.repeat !== "none" ? REPEAT_WORDS[r.repeat] : undefined;
  if (repeat && !r.jobId) tags.push({ kind: "repeats", text: repeat });
  return tags;
}

/** The band of a row: its planned hour's forecast while it waits, its receipt's intensity once it ran. */
function rowBand(r: TaskRecord<unknown>, place: RowPlace, ctx: RowContext): Band | null {
  if (place === "waiting" || place === "later") {
    const at = dueAt(r);
    return Number.isFinite(at) ? ctx.bandAt(at) : null;
  }
  return receiptBand(r);
}

/** The band of the hour a completed task ran in, from its receipt. */
function receiptBand(r: TaskRecord<unknown>): Band | null {
  const g = r.receipt?.intensityGCo2PerKwh;
  return r.status === "completed" && typeof g === "number" ? bandOf(g) : null;
}

function act(states: ActionStates, key: string, label: string): RowAct[] {
  const state = states[key];
  return state ? [{ key, label, state }] : [];
}

/** The running task a late task waits for: the row's and the group's "Open running task". */
export function blockingTask(cause: LateCause | undefined, ctx: Pick<RowContext, "holding" | "waits">): string | undefined {
  if (cause === "waits_for") return ctx.holding?.task_id;
  return cause === "no_slot" ? ctx.waits?.overdue.runs[0] : undefined;
}

function actsOf(r: TaskRecord<unknown>, place: RowPlace, states: ActionStates, cause: LateCause | undefined, ctx: RowContext): RowAct[] {
  switch (place) {
    case "failed":
      return [
        // A job's run has no Retry (the job retries by itself): its job opens instead; the menu keeps Retry grey.
        ...(r.jobId && states.retry?.allowed === false
          ? [{ key: "open_job", label: WORDS.acts.openJob, state: { allowed: true } as ActionState, job_id: r.jobId }]
          : act(states, "retry", WORDS.acts.retry)),
        ...(states.markRead ? [{ key: "dismiss", label: WORDS.acts.dismiss, state: states.markRead }] : []),
      ];
    case "result":
      return [...act(states, "reply", WORDS.acts.reply), ...act(states, "markRead", WORDS.acts.markRead)];
    case "running":
      return r.status === "running" ? act(states, "cancel", WORDS.acts.cancel) : [];
    case "late": {
      const blocker = blockingTask(cause, ctx);
      if (blocker) return [{ key: "open_task", label: WORDS.acts.openRunningTask, state: ALLOWED, task_id: blocker }];
    }
    // falls through: a late task offers what a waiting one does
    default: {
      const moves = [...act(states, "runNow", WORDS.acts.runNow), ...act(states, "later", WORDS.acts.move)];
      return moves.length > 0 ? moves : act(states, "cancel", WORDS.acts.cancel);
    }
  }
}

function timeOf(r: TaskRecord<unknown>, place: RowPlace, ctx: RowContext): string {
  const { fmt, now } = ctx;
  switch (place) {
    case "failed":
    case "result":
      return r.completedAt ? fmt.when(r.completedAt) : "";
    case "late":
      return fmt.when(dueAt(r));
    case "running": {
      if (r.status === "submitted") return WORDS.tags.batch;
      // Without the start of its run, no time: never "now" beside Running (#343).
      const since = Date.parse(ctx.runningSince.get(r.taskId) ?? "");
      return Number.isFinite(since) ? durationText(Math.max(0, now.getTime() - since)) : "";
    }
    default: {
      if (!r.scheduledFor) return "";
      const at = dueAt(r);
      if (!Number.isFinite(at) || at <= now.getTime()) return "now";
      return place === "later" ? shortDay(fmt, at) : fmt.time(at);
    }
  }
}

function lineOf(r: TaskRecord<unknown>, place: RowPlace, cause: LateCause | undefined, ctx: RowContext): string | null {
  switch (place) {
    case "failed":
      return failureLine(r);
    case "result":
      return lastLines(taskSummaryText(r) ?? taskResultText(r));
    case "late":
      return lateLine(cause, r.taskId, ctx);
    case "waiting":
    case "later": {
      // No planned time: the due check never starts it, so it does not "start within 5 minutes".
      if (!r.scheduledFor) return NOT_PLANNED;
      const at = dueAt(r);
      if (Number.isFinite(at) && at > ctx.now.getTime()) return cleanestLine(r, ctx);
      const wait = ctx.waits?.waiting.get(r.taskId);
      if (wait) return wait.text;
      return r.parentTaskId ? "a reply starts within 5 minutes, not at a clean hour" : "starts within 5 minutes";
    }
    default:
      return null;
  }
}

function metaOf(r: TaskRecord<unknown>, place: RowPlace, ctx: RowContext): string | null {
  if (place === "running") {
    if (r.status === "submitted") {
      const by = Date.parse(r.deadline ?? "");
      return Number.isFinite(by) ? `In a provider batch · answer by ${shortWhen(ctx.fmt, by)}` : WORDS.states.batch;
    }
    return [runnerName(r), folderName(r.originCwd)].filter(Boolean).join(" · ") || null;
  }
  if (place === "waiting" || place === "later") return [deadlineText(r, ctx.fmt), runnerName(r)].filter(Boolean).join(" · ") || null;
  return null;
}

const ALLOWED: ActionState = { allowed: true };

/** Cancel's label: `Cancel this run` for a job's run or a series' run, else `plain` (`Cancel`, the pane's `Cancel task`). */
export function cancelLabel(r: TaskRecord<unknown>, plain: string): string {
  return r.jobId || isRepeating(r) ? WORDS.acts.cancelRun : plain;
}

/** The longest text a copy act carries. */
const COPY_MAX = 2000;

const REPEAT_HINT: Readonly<Record<string, string>> = {
  daily: "Asks first. Ends the daily repeat.",
  weekly: "Asks first. Ends the weekly repeat.",
  quota_reset: "Asks first. Ends the repeat after each limit reset.",
};

/**
 * The row menu (`GET /api/view/task/<id>?menu=1`, read when it opens): every
 * act of this kind of task, in the design's order, with its key, from the
 * same action states the row and the pane carry. `runJobNow` is the job's
 * own Run now state (the Jobs view's rule) on a failed job run.
 */
export function taskMenu(r: TaskRecord<unknown>, states: ActionStates, title: string, job: JobRecord | undefined, runJobNow: ActionState | undefined): MenuItem[] {
  const items: MenuItem[] = [{ key: "open", label: WORDS.acts.open, state: ALLOWED, shortcut: "↵" }];
  const add = (key: string, label: string, shortcut: string | null = null) => {
    const state = states[key];
    if (state) items.push({ key, label, state, shortcut });
  };
  const command = commandOf(r);
  add("runNow", WORDS.acts.runNow, "n");
  add("later", WORDS.acts.move, "m");
  add("retry", command ? WORDS.acts.runAgain : WORDS.acts.retry);
  add("reply", WORDS.acts.reply, "R");
  if (r.jobId && r.status === "failed") {
    if (runJobNow) items.push({ key: "run_job_now", label: WORDS.acts.runJobNow, state: runJobNow, shortcut: null, job_id: r.jobId });
    items.push({ key: "open_job", label: job ? `${WORDS.acts.openJob} “${clipEnd(plainText(job.title), 60)}”` : WORDS.acts.openJob, state: ALLOWED, shortcut: null, job_id: r.jobId });
  }
  items.push(
    command
      ? { key: "copyCommand", label: WORDS.acts.copyCommand, state: ALLOWED, shortcut: null, copy: command.run.slice(0, COPY_MAX) }
      : { key: "copyTitle", label: WORDS.acts.copyTitle, state: ALLOWED, shortcut: null, copy: title.slice(0, COPY_MAX) },
  );
  if (states.markRead) {
    items.push(r.readAt ? { key: "markUnread", label: WORDS.acts.markUnread, state: states.markRead, shortcut: "u" } : { key: "markRead", label: WORDS.acts.markRead, state: states.markRead, shortcut: "u" });
    if (r.status === "failed" && !r.readAt) items.push({ key: "dismiss", label: WORDS.acts.dismiss, state: states.markRead, shortcut: "⌫" });
  }
  add("cancel", cancelLabel(r, WORDS.acts.cancel), "c");
  if (states.stopSeries) items.push({ key: "stopSeries", label: WORDS.acts.stopSeries, state: states.stopSeries, shortcut: "⇧C", hint: REPEAT_HINT[r.repeat ?? ""] ?? "Asks first. Ends the repeat." });
  return items;
}

/**
 * One task row. `place` says where it sits; `cause` is the late cause of a late row.
 */
export function presentRow(r: TaskRecord<unknown>, place: RowPlace, ctx: RowContext, cause?: LateCause): Row {
  const job = r.jobId ? ctx.jobs.get(r.jobId) : undefined;
  const next = r.jobId ? ctx.jobNext?.get(r.jobId) : undefined;
  const { states, note } = taskActionStates(r, { canReply: ctx.canReply, serviceOff: ctx.serviceOff, ...(job ? { job } : {}), ...(next ? { nextRun: { at: next } } : {}), fmt: ctx.fmt });
  const title = clipEnd(String(taskSummary(r).display_title), 300);
  const due = dueAt(r);
  const lateMs = place === "late" && Number.isFinite(due) ? ctx.now.getTime() - due : null;
  return {
    kind: "task",
    task_id: r.taskId,
    status: r.status,
    state: STATE_WORDS[r.status],
    time: timeOf(r, place, ctx),
    title,
    line: lineOf(r, place, cause, ctx),
    tags: tagsOf(r, place, ctx, lateMs),
    band: rowBand(r, place, ctx),
    meta: metaOf(r, place, ctx),
    unread: (r.status === "completed" || r.status === "failed") && !r.readAt,
    job_id: r.jobId ?? null,
    acts: actsOf(r, place, states, cause, ctx),
    action_states: states,
    action_note: note,
  };
}

/** A finished task's row in the Journal (redesign U32): no acts; the pane carries them when it opens. */
export interface FinishedRow {
  kind: "task";
  task_id: string;
  status: TaskStatus;
  state: string;
  /** The finish time in its day group (`10:12`), or empty when the ledger holds no readable one. */
  time: string;
  title: string;
  /** The first line of the result (the summary of a command job's run), the plain failure sentence, or null. */
  line: string | null;
  tags: Tag[];
  /** The receipt's band, or null. */
  band: Band | null;
  /** `0.4 g` from the receipt, `0.4 g · sample data` on a sample curve, the runner of a failure, `nothing ran`. */
  meta: string | null;
  unread: boolean;
  job_id: string | null;
}

/** The first non-empty line of untrusted text, cleaned, cut to {@link LINE_MAX}; reads only the start of a long text. */
function firstLine(text: string | undefined): string | null {
  if (!text) return null;
  const line = plainText(text.slice(0, 4 * LINE_MAX), { multiline: true })
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .find(Boolean);
  return line ? clipEnd(line, LINE_MAX) : null;
}

/** The receipt's grams, said with their source: `sample data` when the grid curve was a sample, not a measurement. */
function gramsOf(r: TaskRecord<unknown>): string | null {
  const rc = r.receipt;
  const g = rc?.actualCarbonGCo2 ?? rc?.estimatedCarbonGCo2;
  if (typeof g !== "number") return null;
  return rc?.gridSource === "mock" ? `${gramsText(g)} · sample data` : gramsText(g);
}

/** One row of the Journal: its outcome word, its finish time, its first line, the receipt's band and grams. `byYou`: the cancel came from this page. */
export function presentFinished(r: TaskRecord<unknown>, fmt: Formatter, byYou = false): FinishedRow {
  const tags: Tag[] = [];
  if (r.status === "failed") tags.push({ kind: "failed", text: WORDS.tags.failed });
  if (r.status === "cancelled") tags.push({ kind: "cancelled", text: byYou ? "Cancelled by you" : WORDS.states.cancelled });
  if (r.jobId) tags.push({ kind: "job_run", text: WORDS.tags.jobRun });
  const done = Date.parse(r.completedAt ?? "");
  const line = r.status === "completed" ? firstLine(taskSummaryText(r) ?? taskResultText(r)) : r.status === "failed" ? failureLine(r) : null;
  const meta = r.status === "completed" ? gramsOf(r) : r.status === "failed" ? runnerName(r) : r.receipt ? gramsOf(r) : "nothing ran";
  return {
    kind: "task",
    task_id: r.taskId,
    status: r.status,
    state: STATE_WORDS[r.status],
    time: Number.isFinite(done) ? fmt.time(done) : "",
    title: clipEnd(plainText(String(taskSummary(r).display_title)), 300),
    line,
    tags,
    band: receiptBand(r),
    meta,
    unread: (r.status === "completed" || r.status === "failed") && !r.readAt,
    job_id: r.jobId ?? null,
  };
}

/**
 * A repeating task's next run, not queued yet: its planned time one period
 * on, or null for a series without a fixed period (each limit reset) or a
 * run of a job (the job plans its own runs).
 */
export function projectedNext(r: TaskRecord<unknown>, ctx: Pick<RowContext, "fmt">): { at: number; row: ProjectedRow } | null {
  const period = PERIOD_MS[r.repeat ?? ""];
  const at = dueAt(r);
  if (!period || r.jobId || !Number.isFinite(at)) return null;
  const next = at + period;
  return {
    at: next,
    row: {
      kind: "projected",
      task_id: r.taskId,
      time: `~${ctx.fmt.time(next)}`,
      title: clipEnd(String(taskSummary(r).display_title), 300),
      tags: [{ kind: "next_in_series", text: WORDS.tags.nextInSeries }],
      meta: (REPEAT_WORDS[r.repeat!] ?? "").toLowerCase(),
    },
  };
}
