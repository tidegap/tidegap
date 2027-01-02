/**
 * Bot commands and button presses (KTD15, R27): parse text and callback
 * data into typed commands, then run them through the same `Scheduler`
 * methods the page uses. Every write re-reads the task and checks it is
 * still in a state that allows the action; a `/queue` number resolves only
 * against the last listing and expires after {@link LISTING_TTL_MS}.
 * `/jobs` lists recurring jobs and pauses, resumes or runs one through the
 * core job actions; its numbers come from the last `/jobs` only.
 */

import { taskActions } from "../history.js";
import { getJob, JobActionError, listJobs, pauseJob, resumeJob, runJobNow } from "../jobs.js";
import {
  localTimeLabel,
  NEEDS_RESET_TIME,
  type PostponeOption,
  type PostponePreset,
  type PostponeTarget,
} from "../postpone.js";
import { runRead, runWaits, type RunRead, type RunWaits } from "../run-waits.js";
import type { Scheduler } from "../scheduler.js";
import type { TaskStore } from "../storage/sqlite.js";
import type { JobRecord, TaskRecord, TaskStatus } from "../types.js";
import {
  CALLBACK_ACTIONS,
  CALLBACK_PRESETS,
  HELP_TEXT,
  JOB_RUNNING_NOW,
  jobNextLabel,
  JOBS_GRAMMAR,
  jobsMessage,
  jobTitle,
  LATER_GRAMMAR,
  laterMenuMessage,
  messageTitle,
  QUEUE_LIST_MAX,
  queueMessage,
  resultMessages,
  type CallbackActionName,
  type OutgoingMessage,
} from "./format.js";

/** `/queue` numbers expire after this long (R27). */
export const LISTING_TTL_MS = 10 * 60_000;

/** A task named by its `/queue` number or by its id; a job by its `/jobs` number or id. */
export type TaskRef = { n: number } | { id: string };

/** The `/later` argument (KTD15 Telegram column). `HH:MM` is local time, the next such time after now. */
export type LaterArg =
  | { preset: Exclude<PostponePreset, "after_limit_reset"> }
  | { preset: "after_limit_reset"; resetClock?: string }
  | { clock: string };

export type ChannelCommand =
  | { kind: "help" }
  | { kind: "queue" }
  /** `/pair <code>` or the deep-link form `/start <code>`. */
  | { kind: "pair"; code?: string }
  | { kind: "later"; ref: TaskRef; arg: LaterArg }
  | { kind: "cancel"; ref: TaskRef }
  | { kind: "run"; ref: TaskRef }
  | { kind: "result"; ref: TaskRef }
  | { kind: "jobs" }
  /** `/jobs <action> <n|id>`. */
  | { kind: "job"; action: JobAction; ref: TaskRef }
  /** A known command with bad arguments; `reply` says how to use it. */
  | { kind: "invalid"; reply: string }
  | { kind: "unknown" };

/** What `/jobs` can do to one job. */
export type JobAction = "pause" | "resume" | "run";

const JOB_ACTIONS: ReadonlySet<string> = new Set<JobAction>(["pause", "resume", "run"]);

const CLOCK = /^([01]?\d|2[0-3]):([0-5]\d)$/;

function parseRef(word: string | undefined): TaskRef | undefined {
  if (!word) return undefined;
  if (/^\d{1,3}$/.test(word)) return { n: Number(word) };
  return /^[A-Za-z0-9_~.-]{1,100}$/.test(word) ? { id: word } : undefined;
}

function refLabel(ref: TaskRef): string {
  return "n" in ref ? String(ref.n) : ref.id;
}

function parseLaterArg(words: string[]): LaterArg | undefined {
  const [w, extra] = words.map((x) => x.toLowerCase());
  if (w === "1h" && extra === undefined) return { preset: "1h" };
  if (w === "tonight" && extra === undefined) return { preset: "tonight" };
  if (w === "tomorrow" && extra === undefined) return { preset: "tomorrow_morning" };
  if (w === "reset") {
    if (extra === undefined) return { preset: "after_limit_reset" };
    return CLOCK.test(extra) && words.length === 2 ? { preset: "after_limit_reset", resetClock: extra } : undefined;
  }
  if (w !== undefined && CLOCK.test(w) && extra === undefined) return { clock: w };
  return undefined;
}

/** Parse a message text. A text that is not a command is `unknown`. */
export function parseCommand(text: string): ChannelCommand {
  const words = text.trim().split(/\s+/);
  const head = words.shift() ?? "";
  if (!head.startsWith("/")) return { kind: "unknown" };
  const name = head.slice(1).split("@")[0]!.toLowerCase();
  switch (name) {
    case "help":
      return { kind: "help" };
    case "queue":
      return { kind: "queue" };
    case "start":
    case "pair":
      return words[0] ? { kind: "pair", code: words[0] } : { kind: "pair" };
    case "later": {
      const ref = parseRef(words[0]);
      const arg = parseLaterArg(words.slice(1));
      return ref && arg ? { kind: "later", ref, arg } : { kind: "invalid", reply: `Usage: ${LATER_GRAMMAR}` };
    }
    case "jobs": {
      if (words.length === 0) return { kind: "jobs" };
      const action = words[0]!.toLowerCase();
      const ref = parseRef(words[1]);
      if (!JOB_ACTIONS.has(action) || !ref || words.length > 2) return { kind: "invalid", reply: `Usage: ${JOBS_GRAMMAR}` };
      return { kind: "job", action: action as JobAction, ref };
    }
    case "cancel":
    case "run":
    case "result": {
      const ref = parseRef(words[0]);
      if (!ref || words.length > 1) return { kind: "invalid", reply: `Usage: /${name} <n|id>` };
      return { kind: name, ref };
    }
    default:
      return { kind: "unknown" };
  }
}

/** A parsed button press. `later` without a preset opens the Later ▾ menu. */
export interface CallbackAction {
  action: CallbackActionName;
  taskId: string;
  preset?: PostponePreset;
}

/** Parse `callback_data` (`<action>:<task_id>[:<preset code>]`); null when malformed. */
export function parseCallback(data: string): CallbackAction | null {
  const m = /^([a-z]):([A-Za-z0-9_~.-]{1,100}?)(?::([a-z]))?$/.exec(data);
  if (!m) return null;
  const action = CALLBACK_ACTIONS[m[1]!];
  if (!action) return null;
  if (m[3] === undefined) return { action, taskId: m[2]! };
  const preset = CALLBACK_PRESETS[m[3]];
  if (action !== "later" || !preset) return null;
  return { action, taskId: m[2]!, preset };
}

/** The next local `HH:MM` after `now` (today, else tomorrow). */
export function nextClockTime(clock: string, now: Date): Date {
  const m = CLOCK.exec(clock);
  if (!m) throw new Error(`not HH:MM: ${clock}`);
  const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(m[1]), Number(m[2]), 0, 0);
  if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return at;
}

/** The core postpone target of a `/later` argument. */
export function laterTarget(arg: LaterArg, now: Date): PostponeTarget {
  if ("clock" in arg) return { until: nextClockTime(arg.clock, now) };
  if (arg.preset === "after_limit_reset") {
    return arg.resetClock ? { preset: "after_limit_reset", resetAt: nextClockTime(arg.resetClock, now) } : { preset: "after_limit_reset" };
  }
  return { preset: arg.preset };
}

/** Which numbered listing of a chat: `/queue` tasks or `/jobs` jobs. */
export type ListingKind = "tasks" | "jobs";

/**
 * The last `/queue` and `/jobs` listings of one chat: item n of a kind is
 * `ids[n-1]` of that kind's last listing. In memory only, so a restart drops it.
 */
export class QueueListing {
  private readonly lists = new Map<ListingKind, { ids: string[]; at: number }>();

  constructor(private readonly ttlMs: number = LISTING_TTL_MS) {}

  set(ids: readonly string[], now: Date, kind: ListingKind = "tasks"): void {
    this.lists.set(kind, { ids: [...ids], at: now.getTime() });
  }

  /** The id of item `n`, or null with no valid listing of that kind (none yet, or expired). */
  resolve(n: number, now: Date, kind: ListingKind = "tasks"): string | null | undefined {
    const list = this.lists.get(kind);
    if (!list || now.getTime() - list.at > this.ttlMs) return null;
    return list.ids[n - 1];
  }
}

/** What a command needs from the host: the ledger, the scheduler's task actions and the job actions. */
export interface CommandContext {
  getTask(id: string): TaskRecord<unknown> | undefined;
  /** Pending tasks, soonest first. */
  pendingTasks(): TaskRecord<unknown>[];
  postpone(id: string, target: PostponeTarget): Promise<unknown>;
  cancel(id: string): unknown;
  runNow(id: string): unknown;
  /** Another run of this task's job that is running or submitted, so a due run of the job waits for it. */
  activeJobRun(id: string, runs: RunRead): string | undefined;
  /** The live runs for one reply; make it after the command's own write. */
  runs(): RunRead;
  /** Why each due task that may not start now waits. */
  runWaits(runs?: RunRead): RunWaits;
  laterOptions(record: TaskRecord<unknown>, now: Date): Promise<PostponeOption[]>;
  /** Active and paused jobs, oldest first. */
  listJobs(): JobRecord[];
  /** A job that is not removed. */
  getJob(id: string): JobRecord | undefined;
  pauseJob(id: string): Promise<unknown>;
  resumeJob(id: string): Promise<unknown>;
  runJobNow(id: string): Promise<unknown>;
  now(): Date;
}

const PENDING: readonly TaskStatus[] = ["running", "submitted", "scheduled", "queued"];

function plannedMs(r: TaskRecord<unknown>): number {
  const t = Date.parse(r.scheduledFor ?? r.notBefore ?? r.enqueuedAt);
  return Number.isFinite(t) ? t : Number.MAX_SAFE_INTEGER;
}

/** A {@link CommandContext} over a core `Scheduler` and its `TaskStore`. */
export function commandContextFor(scheduler: Scheduler, store: TaskStore): CommandContext {
  return {
    getTask: (id) => store.get(id),
    pendingTasks: () =>
      PENDING.flatMap((status) => store.list({ status }))
        .sort((a, b) => plannedMs(a) - plannedMs(b))
        .slice(0, QUEUE_LIST_MAX),
    postpone: (id, target) => scheduler.postponeTask(id, target, { actor: "telegram" }),
    cancel: (id) => scheduler.cancelTask(id, { actor: "telegram" }),
    runNow: (id) => scheduler.runNow(id, { actor: "telegram" }),
    activeJobRun: (id, runs) => store.activeJobRun(id, runs),
    runs: () => runRead(store),
    runWaits: (runs) => runWaits(runs ?? store),
    laterOptions: (record, now) => scheduler.postponeOptionsFor(record, now),
    listJobs: () => listJobs(scheduler),
    getJob: (id) => {
      const job = getJob(scheduler, id);
      return job && job.status !== "removed" ? job : undefined;
    },
    pauseJob: (id) => pauseJob(scheduler, id, { actor: "telegram" }),
    resumeJob: (id) => resumeJob(scheduler, id, { actor: "telegram" }),
    runJobNow: (id) => runJobNow(scheduler, id, { actor: "telegram" }),
    now: () => new Date(),
  };
}

/** The reply to a task's run now: a run of a job waits while another run of the job is active, any run while no slot is free for it. */
function runNowReply(ctx: CommandContext, record: TaskRecord<unknown>, title: string): { answer: string; text: string } {
  const runs = ctx.runs();
  const active = record.jobId ? ctx.activeJobRun(record.taskId, runs) : undefined;
  if (!active) {
    const wait = ctx.runWaits(runs).waiting.get(record.taskId)?.text;
    if (wait) return { answer: `${wait[0]!.toUpperCase()}${wait.slice(1)}`, text: `${title} ${wait}.` };
    return { answer: "Runs at the next tick", text: `Runs at the next tick: ${title}.` };
  }
  return { answer: "Waits for another run", text: `Waits for another run of its job (${active}): ${title}. It runs at a tick after that run ends.` };
}

/** The refusal text of a scheduler error, without its `action: task <id>:` prefix. */
function refusalText(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.replace(/^[a-zA-Z]+: task \S+?:? /, "");
}

type ResolvedId = { ok: true; id: string } | { ok: false; reply: string };

/** The id a ref names: a number resolves against the last listing of `kind`, an id passes through. */
function resolveId(ref: TaskRef, ctx: CommandContext, listing: QueueListing, kind: ListingKind): ResolvedId {
  if (!("n" in ref)) return { ok: true, id: ref.id };
  const [command, noun] = kind === "jobs" ? ["/jobs", "job"] : ["/queue", "task"];
  const hit = listing.resolve(ref.n, ctx.now(), kind);
  if (hit === null) return { ok: false, reply: `Send ${command} first: ${noun} numbers come from the last ${command} and expire after 10 minutes.` };
  if (hit === undefined) return { ok: false, reply: `The last ${command} has no ${noun} ${ref.n}.` };
  return { ok: true, id: hit };
}

type Resolved = { ok: true; record: TaskRecord<unknown> } | { ok: false; reply: string };

function resolveTask(ref: TaskRef, ctx: CommandContext, listing: QueueListing): Resolved {
  const resolved = resolveId(ref, ctx, listing, "tasks");
  if (!resolved.ok) return resolved;
  const record = ctx.getTask(resolved.id);
  return record ? { ok: true, record } : { ok: false, reply: `There is no task ${refLabel(ref)}.` };
}

type ResolvedJob = { ok: true; job: JobRecord } | { ok: false; reply: string };

function resolveJob(ref: TaskRef, ctx: CommandContext, listing: QueueListing): ResolvedJob {
  const resolved = resolveId(ref, ctx, listing, "jobs");
  if (!resolved.ok) return resolved;
  const job = ctx.getJob(resolved.id);
  return job ? { ok: true, job } : { ok: false, reply: `There is no job ${refLabel(ref)}.` };
}

const JOB_REFUSED: Record<JobAction, string> = { pause: "Not paused", resume: "Not resumed", run: "Not started" };

/** Pause, resume or run one job. The state is checked first; a job action refusal is quoted, any other error is not. */
async function runJobAction(action: JobAction, ref: TaskRef, ctx: CommandContext, listing: QueueListing): Promise<string> {
  const res = resolveJob(ref, ctx, listing);
  if (!res.ok) return res.reply;
  const { job } = res;
  const title = jobTitle(job);
  if (action === "pause" && job.status === "paused") return `${title} is already paused.`;
  if (action === "resume" && job.status !== "paused") return `${title} is not paused.`;
  if (action === "run" && job.status === "paused") return `${title} is paused. Resume it first: /jobs resume ${refLabel(ref)}`;
  try {
    if (action === "pause") await ctx.pauseJob(job.jobId);
    else if (action === "resume") await ctx.resumeJob(job.jobId);
    else await ctx.runJobNow(job.jobId);
  } catch (err) {
    // Other exception text can hold paths or SQL: only the fixed job action refusals reach the chat.
    const why = err instanceof JobActionError ? err.message : "unexpected error. Check the job on the page: tidegap ui";
    return `${JOB_REFUSED[action]}: ${title}: ${why}`;
  }
  if (action === "pause") return `Paused: ${title}.`;
  const after = ctx.getJob(job.jobId);
  const next = after?.pendingTaskId ? jobNextLabel(after, ctx.getTask(after.pendingTaskId), ctx.now()) : undefined;
  // An extra run: the planned run keeps its time.
  if (action === "run") {
    const wait = after?.extraTaskId ? ctx.runWaits().waiting.get(after.extraTaskId)?.text : undefined;
    const when = wait ? `${title} ${wait}.` : `Runs at the next tick: ${title}.`;
    return next && next !== JOB_RUNNING_NOW ? `${when} The planned run stays: next ${next}.` : when;
  }
  if (next === JOB_RUNNING_NOW) return `Resumed: ${title}. A run is in progress.`;
  return next ? `Resumed: ${title}. Next ${next}.` : `Resumed: ${title}.`;
}

/** "<title> is already completed." */
function notAllowed(record: TaskRecord<unknown>): string {
  return `${messageTitle(record)} is already ${record.status}.`;
}

/** The confirmation of a move: the title and the new earliest start, read back from the ledger. */
function movedText(id: string, ctx: CommandContext, now: Date): string {
  const after = ctx.getTask(id);
  const nb = after?.notBefore ?? after?.scheduledFor;
  const at = nb ? localTimeLabel(new Date(nb), now) : "later";
  return `Moved: ${after ? messageTitle(after) : id}. Not before ${at}.`;
}

/** Run a parsed command for the paired chat. `pair` and `unknown` answer with help; the caller handles pairing. */
export async function runCommand(cmd: ChannelCommand, ctx: CommandContext, listing: QueueListing): Promise<OutgoingMessage[]> {
  const now = ctx.now();
  switch (cmd.kind) {
    case "help":
    case "unknown":
      return [{ text: HELP_TEXT }];
    case "pair":
      return [{ text: "This chat is already paired." }];
    case "invalid":
      return [{ text: cmd.reply }];
    case "queue": {
      const msg = queueMessage(ctx.pendingTasks(), now, ctx.runWaits());
      listing.set(msg.ids, now);
      return [{ text: msg.text, buttons: msg.buttons }];
    }
    case "jobs": {
      const msg = jobsMessage(ctx.listJobs(), (id) => ctx.getTask(id), now, ctx.runWaits());
      listing.set(msg.ids, now, "jobs");
      return [{ text: msg.text }];
    }
    case "job":
      return [{ text: await runJobAction(cmd.action, cmd.ref, ctx, listing) }];
    case "result": {
      const res = resolveTask(cmd.ref, ctx, listing);
      return res.ok ? resultMessages(res.record) : [{ text: res.reply }];
    }
    case "cancel": {
      const res = resolveTask(cmd.ref, ctx, listing);
      if (!res.ok) return [{ text: res.reply }];
      if (!taskActions(res.record).cancel) return [{ text: notAllowed(res.record) }];
      try {
        ctx.cancel(res.record.taskId);
      } catch (err) {
        return [{ text: `Not cancelled: ${refusalText(err)}` }];
      }
      return [{ text: `Cancelled: ${messageTitle(res.record)}.` }];
    }
    case "run": {
      const res = resolveTask(cmd.ref, ctx, listing);
      if (!res.ok) return [{ text: res.reply }];
      if (!taskActions(res.record).runNow) return [{ text: `${messageTitle(res.record)} is ${res.record.status}; it cannot run now.` }];
      try {
        ctx.runNow(res.record.taskId);
      } catch (err) {
        return [{ text: `Not started: ${refusalText(err)}` }];
      }
      return [{ text: runNowReply(ctx, res.record, messageTitle(res.record)).text }];
    }
    case "later": {
      const res = resolveTask(cmd.ref, ctx, listing);
      if (!res.ok) return [{ text: res.reply }];
      if (!taskActions(res.record).later) return [{ text: `${messageTitle(res.record)} is ${res.record.status}; it cannot move.` }];
      try {
        await ctx.postpone(res.record.taskId, laterTarget(cmd.arg, now));
      } catch (err) {
        const why = refusalText(err);
        if (why.includes(NEEDS_RESET_TIME)) {
          return [{ text: `${NEEDS_RESET_TIME}: /later ${refLabel(cmd.ref)} reset HH:MM (for example /later ${refLabel(cmd.ref)} reset 14:05)` }];
        }
        return [{ text: `Not moved: ${messageTitle(res.record)}: ${why}` }];
      }
      return [{ text: movedText(res.record.taskId, ctx, now) }];
    }
  }
}

/** What a host does for a button press: answer the query, maybe remove the pressed message's buttons, send messages. */
export interface CallbackOutcome {
  answer: { text?: string; showAlert?: boolean };
  removeButtons: boolean;
  messages: OutgoingMessage[];
}

/**
 * Run a button press. A press on a task whose state no longer allows the
 * action answers with an alert naming the state, removes the buttons and
 * writes nothing.
 */
export async function runCallback(data: string, ctx: CommandContext): Promise<CallbackOutcome> {
  const action = parseCallback(data);
  if (!action) return { answer: { text: "This button is not valid any more." }, removeButtons: true, messages: [] };
  const now = ctx.now();
  const record = ctx.getTask(action.taskId);
  if (!record) return { answer: { text: "This task no longer exists.", showAlert: true }, removeButtons: true, messages: [] };
  const allowed = taskActions(record);
  const gone = (): CallbackOutcome => ({ answer: { text: notAllowed(record), showAlert: true }, removeButtons: true, messages: [] });
  const title = messageTitle(record);
  switch (action.action) {
    case "result":
      return { answer: {}, removeButtons: false, messages: resultMessages(record) };
    case "cancel":
      if (!allowed.cancel) return gone();
      try {
        ctx.cancel(record.taskId);
      } catch (err) {
        return { answer: { text: refusalText(err), showAlert: true }, removeButtons: false, messages: [] };
      }
      return { answer: { text: "Cancelled" }, removeButtons: true, messages: [{ text: `Cancelled: ${title}.` }] };
    case "run":
      if (!allowed.runNow) return gone();
      try {
        ctx.runNow(record.taskId);
      } catch (err) {
        return { answer: { text: refusalText(err), showAlert: true }, removeButtons: false, messages: [] };
      }
      const reply = runNowReply(ctx, record, title);
      return { answer: { text: reply.answer }, removeButtons: true, messages: [{ text: reply.text }] };
    case "later": {
      if (!allowed.later) return gone();
      if (!action.preset) {
        return { answer: {}, removeButtons: false, messages: [laterMenuMessage(record, await ctx.laterOptions(record, now), now)] };
      }
      try {
        await ctx.postpone(record.taskId, { preset: action.preset });
      } catch (err) {
        return { answer: { text: refusalText(err), showAlert: true }, removeButtons: false, messages: [] };
      }
      return { answer: { text: "Moved" }, removeButtons: true, messages: [{ text: movedText(record.taskId, ctx, now) }] };
    }
  }
}
