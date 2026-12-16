/**
 * The one rule for a job's state (redesign U24) and the schedule words every
 * jobs surface shares: the Jobs list and the job pane (`jobs.ts`, `job.ts`),
 * the job form (`job-form.ts`), the sidebar count (`needs-you.ts`), the
 * Agenda's jobs line (`agenda.ts`) and `status_line` on `/api/jobs?states=1`.
 * It imports no other view module but `actions.ts` and `words.ts`, which
 * import none, so no view module imports another in a circle through it.
 */

import { getMany, isCalendarAnchored, jobAutoPauseReason, type JobRecord, type JobSchedule, listJobsThatMayNeedYou, listTaskEventsOf, type TaskRecord, type TaskStore, validateJobSchedule, type Weekday } from "@tidegap/core";

import { guardedJobSecretNames, type ApiContext } from "../api.js";
import { deferredUntil } from "../jobs-api.js";
import { GuardedFolderError } from "../../providers/macos-privacy.js";
import { jobActionStates, type ActionState, type ActionStates } from "./actions.js";
import type { Formatter } from "./words.js";

/** A planned run this late, and not running, waits for the computer (it was off or asleep). */
export const JOB_LATE_AFTER_MS = 10 * 60_000;

/** What a job is doing, in the order a row is classified. */
export type JobState =
  | "corrupt"
  | "removed"
  | "ended"
  | "paused_itself"
  | "paused"
  | "secret_missing"
  | "held_by_limit"
  | "running"
  | "retry_planned"
  | "failing"
  | "late"
  | "planned";

export type JobGroup = "needs_you" | "running" | "planned" | "paused" | "ended";

export const GROUP_OF: Readonly<Record<JobState, JobGroup>> = {
  corrupt: "needs_you",
  removed: "ended",
  ended: "ended",
  paused_itself: "needs_you",
  paused: "paused",
  secret_missing: "needs_you",
  held_by_limit: "needs_you",
  running: "running",
  retry_planned: "planned",
  failing: "needs_you",
  late: "planned",
  planned: "planned",
};

export const GROUP_ORDER: readonly JobGroup[] = ["needs_you", "running", "planned", "paused", "ended"];

/** The jobs the Jobs list lists, and the one count of jobs its header, the Agenda's jobs line and the extension say. */
export const LISTED_JOB_STATUSES: readonly JobRecord["status"][] = ["active", "paused", "ended"];

/** How many of `jobs` the Jobs list lists: the one count of jobs every surface says. */
export function jobsTotal(jobs: readonly JobRecord[]): number {
  return jobs.filter((j) => LISTED_JOB_STATUSES.includes(j.status)).length;
}

/** Core's `pauseReason` of a job whose stored template does not parse. */
export const CORRUPT_TEMPLATE = "corrupt template";
/** A retry's id: `~<seq>r`, `~<seq>r2`, ..., or an extra run's `~<seq>xr`. */
const RETRY_ID = /~\d+x?r\d*$/;
/** An extra run's id (Run now): `~<seq>x`; its retries are retries. */
const EXTRA_ID = /~\d+x$/;
const LIVE: ReadonlySet<string> = new Set(["queued", "scheduled", "running", "submitted"]);
/** The weekdays in calendar order with their short names: the job form's day row and every day list. */
export const DAY_SHORT: Readonly<Record<Weekday, string>> = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };

/** When a pending row becomes due: its planned time, or its earliest start when later; NaN without a planned time. */
export function dueAt(row: Pick<TaskRecord<unknown>, "scheduledFor" | "notBefore">): number {
  const planned = Date.parse(row.scheduledFor ?? "");
  const earliest = Date.parse(row.notBefore ?? "");
  return earliest > planned ? earliest : planned;
}

// Facts and the one rule ───────────────────────────────────────────────

/** What the rule reads of one job. */
export interface JobFacts {
  job: JobRecord;
  /**
   * The live run the job shows: a running one, else the one due first; an
   * extra run (Run now) that waits leaves the planned run here, as Run now's
   * toast says.
   */
  next: TaskRecord<unknown> | undefined;
  /** Every live run of the job (planned and extra). */
  live: TaskRecord<unknown>[];
  /** Until when the next run waits for the Claude limit, or null. */
  deferredUntil: string | null;
  /** The job's secrets the secrets file lacks. */
  missing: string[];
}

/** The secret names, or `guarded` with the refusal when the secrets file sits in a folder macOS guards. */
export interface SecretNames {
  names: ReadonlySet<string>;
  guarded: string | null;
}

/** The secret names the server knows, read once per answer and only when some job has secrets. */
export function secretNamesOf(ctx: Pick<ApiContext, "jobSecretNames" | "guard">, jobs: readonly JobRecord[]): SecretNames {
  if (!jobs.some((j) => j.template.runner === "command" && j.template.secrets.length > 0)) return { names: new Set(), guarded: null };
  try {
    return { names: new Set(ctx.jobSecretNames ? ctx.jobSecretNames() : guardedJobSecretNames(ctx.guard)), guarded: null };
  } catch (err) {
    return { names: new Set(), guarded: err instanceof GuardedFolderError ? err.message : null };
  }
}

function startOf(t: TaskRecord<unknown>): number {
  if (t.status === "running" || t.status === "submitted") return Number.NEGATIVE_INFINITY;
  const due = dueAt(t);
  return Number.isNaN(due) ? Number.POSITIVE_INFINITY : due;
}

/** The sort key of a job by its next run: a running run first, a job with no live run last. */
export function nextRunKey(f: JobFacts): number {
  if (!f.next) return Number.POSITIVE_INFINITY;
  return startOf(f.next) === Number.NEGATIVE_INFINITY ? Number.NEGATIVE_INFINITY : Date.parse(f.next.scheduledFor ?? f.next.deadline ?? "") || Number.POSITIVE_INFINITY;
}

/**
 * The facts of `jobs`: their live runs in one read (none for a row in
 * `known`, which the caller read this request), the events of a live run
 * only when its earliest start is ahead (a Claude limit sets it; a superset
 * of the rows `deferredUntil` can name).
 */
export function jobFacts(store: TaskStore, jobs: readonly JobRecord[], secrets: SecretNames, now: Date, known: readonly TaskRecord<unknown>[] = []): JobFacts[] {
  const rows = new Map(known.map((r) => [r.taskId, r]));
  const ids = jobs.flatMap((j) => [j.pendingTaskId, j.extraTaskId].filter((id): id is string => typeof id === "string" && !rows.has(id)));
  for (const r of getMany(store, ids)) rows.set(r.taskId, r);
  const lives = jobs.map((job) => {
    const live = [job.pendingTaskId, job.extraTaskId]
      .map((id) => (id ? rows.get(id) : undefined))
      .filter((r): r is TaskRecord<unknown> => !!r && LIVE.has(r.status));
    const shown = live.filter((r) => !EXTRA_ID.test(r.taskId) || startOf(r) === Number.NEGATIVE_INFINITY || live.length === 1);
    const next = shown.reduce<TaskRecord<unknown> | undefined>((a, r) => (!a || startOf(r) < startOf(a) ? r : a), undefined);
    return { job, live, next };
  });
  // Only these runs can wait for the limit; their deferral and dispatch events in one read.
  const candidates = lives
    .map((l) => l.next)
    .filter((t): t is TaskRecord<unknown> => !!t && (t.status === "queued" || t.status === "scheduled") && Date.parse(t.notBefore ?? "") > now.getTime());
  const events = listTaskEventsOf(store, 
    candidates.map((t) => t.taskId),
    ["deferred", "dispatched"],
  );
  const source = { listTaskEvents: (taskId: string) => events.get(taskId) ?? [] };
  return lives.map(({ job, live, next }) => {
    const held = next && candidates.includes(next) ? deferredUntil(source, next, now) : null;
    const missing = job.template.runner === "command" && secrets.guarded === null ? job.template.secrets.filter((n) => !secrets.names.has(n)) : [];
    return { job, next, live, deferredUntil: held, missing };
  });
}

/** The state of one job by the rule; `nowMs` decides a late planned run. */
export function jobState(f: JobFacts, nowMs: number): JobState {
  const { job, next } = f;
  if (job.pauseReason === CORRUPT_TEMPLATE) return "corrupt";
  if (job.status === "removed") return "removed";
  if (job.status === "ended") return "ended";
  if (job.status === "paused") return jobAutoPauseReason(job.pauseReason) !== undefined ? "paused_itself" : "paused";
  if (f.missing.length > 0) return "secret_missing";
  if (f.deferredUntil) return "held_by_limit";
  if (next && (next.status === "running" || next.status === "submitted")) return "running";
  if (next && RETRY_ID.test(next.taskId)) return "retry_planned";
  if (job.consecutiveFailures > 0 && job.lastOutcome === "failed") return "failing";
  if (next) {
    const planned = Date.parse(next.scheduledFor ?? "");
    const deadline = Date.parse(next.deadline ?? "");
    if ((Number.isFinite(planned) && planned < nowMs - JOB_LATE_AFTER_MS) || (Number.isFinite(deadline) && deadline < nowMs)) return "late";
  }
  return "planned";
}

export function groupOf(state: JobState): JobGroup {
  return GROUP_OF[state];
}

/**
 * How many jobs need you, the count beside Jobs in the sidebar. One read of
 * the jobs that may need you (`listJobsThatMayNeedYou`, a superset of the
 * rule's Needs you group that reads no healthy job); the rule decides on
 * that set, reading the live runs of those jobs only.
 */
export function jobsNeedYouCount(ctx: Pick<ApiContext, "store" | "jobSecretNames" | "guard">, now: Date): number {
  const maybe = listJobsThatMayNeedYou(ctx.store);
  if (maybe.length === 0) return 0;
  const nowMs = now.getTime();
  return jobFacts(ctx.store, maybe, secretNamesOf(ctx, maybe), now).filter((f) => GROUP_OF[jobState(f, nowMs)] === "needs_you").length;
}

/** The counts the Agenda's jobs line reads. */
export interface JobsHealth {
  /** Every listed job (ended ones too): {@link jobsTotal}. */
  total: number;
  active: number;
  paused: number;
  ended: number;
  needYou: number;
  /** Of `needYou`: jobs that paused themselves. */
  pausedItself: number;
  /** The next waiting run of an active job after now. */
  next: { title: string; at: number } | null;
}

/** The health of the listed jobs (the active and paused ones read once; the total counts the ended too); `known` are run rows the caller already read. */
export function jobsHealth(ctx: Pick<ApiContext, "store" | "jobSecretNames" | "guard">, jobs: readonly JobRecord[], now: Date, known: readonly TaskRecord<unknown>[] = []): JobsHealth {
  const open = jobs.filter((j) => j.status === "active" || j.status === "paused");
  const facts = jobFacts(ctx.store, open, secretNamesOf(ctx, open), now, known);
  const nowMs = now.getTime();
  let needYou = 0;
  let pausedItself = 0;
  let next: { title: string; at: number } | null = null;
  for (const f of facts) {
    const state = jobState(f, nowMs);
    if (GROUP_OF[state] === "needs_you") needYou++;
    if (state === "paused_itself") pausedItself++;
    if (f.job.status !== "active") continue;
    for (const r of f.live) {
      const at = dueAt(r);
      if ((r.status === "scheduled" || r.status === "queued") && at > nowMs && (!next || at < next.at)) next = { title: f.job.title, at };
    }
  }
  const active = open.filter((j) => j.status === "active").length;
  const total = jobsTotal(jobs);
  return { total, active, paused: open.length - active, ended: total - open.length, needYou, pausedItself, next };
}

/**
 * A store that answers `get` for the rows already read: the action states
 * read each job's live runs again, which the facts hold.
 */
function cachedStore(store: TaskStore, rows: readonly TaskRecord<unknown>[]): TaskStore {
  const byId = new Map(rows.map((r) => [r.taskId, r]));
  const out = Object.create(store) as TaskStore;
  out.get = (id: string) => (byId.has(id) ? byId.get(id) : store.get(id));
  return out;
}

/** A job's action states from the rule's facts (its missing secrets, its Claude-limit wait), for a caller that may or may not author jobs. */
export function jobStatesOfFacts(f: JobFacts, store: TaskStore, canAuthor: boolean, now: Date, fmt: Formatter): ActionStates {
  return jobActionStates(f.job, { store: cachedStore(store, f.live), canAuthor, missingSecrets: f.missing, deferredUntil: f.deferredUntil, now, fmt });
}

/**
 * "Run the job now" of a failed job run, in the task pane and the row menu:
 * the Jobs list's and the job pane's own `run_now` state for the job, from
 * the same facts; undefined when the job has no Run now (it ended, or its
 * template does not parse).
 */
export function jobRunNowState(ctx: Pick<ApiContext, "store" | "jobSecretNames" | "guard" | "canAuthorJobs">, job: JobRecord, now: Date, fmt: Formatter): ActionState | undefined {
  const [f] = jobFacts(ctx.store, [job], secretNamesOf(ctx, [job]), now);
  return jobStatesOfFacts(f!, ctx.store, ctx.canAuthorJobs !== false, now, fmt).run_now;
}

// Schedule words ─────────────────────────────────────────────────────────

/** "Mon", "Mon and Thu", "Mon, Wed and Fri". */
export function dayList(days: readonly Weekday[]): string {
  const names = days.map((d) => DAY_SHORT[d]);
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * The job zone's short name after a time (" EST") when its offset differs
 * from the caller's at `atMs`, the instant the words show (a change to or
 * from summer time between now and then counts), else empty.
 */
export function zoneNote(job: Pick<JobRecord, "timeZone">, fmt: Formatter, atMs: number): string {
  if (job.timeZone === fmt.zone) return "";
  const name = (zone: string, style: "short" | "longOffset") => {
    try {
      return new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: style }).formatToParts(atMs).find((p) => p.type === "timeZoneName")?.value;
    } catch {
      return undefined;
    }
  };
  if (name(job.timeZone, "longOffset") === name(fmt.zone, "longOffset")) return "";
  return ` ${name(job.timeZone, "short") ?? job.timeZone}`;
}

/**
 * The Repeats words: "Every weekday, 05:00–07:00", "Every Mon and Thu",
 * "Every 6 hours"; the job's zone after the times when it is not the
 * caller's. `short` is the dense list's column ("Weekdays, 05:00–07:00").
 */
export function scheduleText(job: Pick<JobRecord, "cadence" | "window" | "timeZone">, fmt: Formatter, nowMs: number, short = false): string {
  const c = job.cadence;
  const days =
    c.kind === "daily"
      ? "Every day"
      : c.kind === "weekdays"
        ? short
          ? "Weekdays"
          : "Every weekday"
        : c.kind === "weekly"
          ? `Every ${dayList(c.days)}`
          : `Every ${c.every} hours`;
  return job.window ? `${days}, ${job.window.start}–${job.window.end}${zoneNote(job, fmt, nowMs)}` : days;
}

/**
 * The guarantee in one sentence (design "Guarantee", reworded from core's
 * `guaranteeText`): "Runs every weekday between 00:00 and 08:00, at the
 * cleanest hour." Null for a schedule core refuses.
 */
export function guaranteeSentence(schedule: JobSchedule, fmt: Formatter, nowMs: number): string | null {
  let s: JobSchedule;
  try {
    s = validateJobSchedule(schedule);
  } catch {
    return null;
  }
  const c = s.cadence;
  if (!isCalendarAnchored(s)) {
    const h = c.kind === "hours" ? c.every : 24;
    const every = c.kind === "hours" ? `every ${h} hours` : "once a day";
    return `Runs about ${every}: at most ${h} hours apart, at least ${h / 2}, each time at the cleanest hour in between.`;
  }
  const days = c.kind === "weekly" ? `every ${dayList(c.days)}` : c.kind === "weekdays" ? "every weekday" : "every day";
  if (!s.window) return c.kind === "weekdays" ? "Runs once every weekday, Monday to Friday, at the cleanest hour of the day." : `Runs once ${days}, at the cleanest hour of the day.`;
  const overnight = s.window.end <= s.window.start ? " the next morning" : "";
  return `Runs ${days} between ${s.window.start} and ${s.window.end}${overnight}${zoneNote(s, fmt, nowMs)}, at the cleanest hour.`;
}

/** A template of "No jobs yet": opens the form already filled in (here, so the Jobs view and the form share it without a circle). */
export interface JobTemplateCard {
  id: string;
  title: string;
  line: string;
  fields: Record<string, unknown>;
}

export const JOB_TEMPLATES: readonly JobTemplateCard[] = [
  {
    id: "inbox-summary",
    title: "Morning inbox summary",
    line: "A prompt to Claude Code · weekdays, 00:00–08:00",
    fields: {
      title: "Morning inbox summary",
      runner: "prompt",
      provider: "claude-code",
      prompt: "Summarize the new mail in my inbox: what needs an answer today, and what can wait.",
      tools: "none",
      cadence: { kind: "weekdays" },
      window: { start: "00:00", end: "08:00" },
      notify: "every_run",
    },
  },
  {
    id: "nightly-report",
    title: "Nightly report from a script",
    line: "A command, then a short summary · every day, 00:00–06:00",
    fields: {
      title: "Nightly report",
      runner: "command",
      command: "",
      prompt: "Summarize this output in three short lines.",
      provider: "claude-code",
      cadence: { kind: "daily" },
      window: { start: "00:00", end: "06:00" },
      notify: "every_run",
    },
  },
];

export const JOB_TEMPLATES_ASK = "Or ask your agent: “check my mail every weekday morning”.";
