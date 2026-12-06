/**
 * The Jobs list (redesign U24): `GET /api/view/jobs` answers the jobs in
 * groups by health (Needs you, Running, Planned, Paused and ended), each row
 * with its schedule in words, its next and last run, its problem in one line
 * with the fix, and its action states. Also the one rule for "a job needs
 * you", which the sidebar count (needs-you view), the Agenda's jobs line and
 * `status_line` on `/api/jobs?states=1` read.
 *
 * Reads: the jobs (one statement), the live runs of every job (one), the
 * deferral events of the live runs that may wait for the Claude limit (a later
 * earliest start; one), and for the rows shown only: a running run's start, their
 * last runs (one) and, for an ended row, its run count. A command job's
 * command line is the user's text and may hold a secret: no answer here
 * carries it.
 */

import {
  firstErrorLine,
  isCalendarAnchored,
  JOB_AUTO_PAUSE_FAILURES,
  jobAutoPauseReason,
  jobWakeSession,
  runOutcome,
  runPreview,
  validateJobSchedule,
  type JobRecord,
  type JobSchedule,
  type TaskRecord,
  type TaskStore,
  type Weekday,
} from "@tidegap/core";

import { guardedJobSecretNames, type ApiContext, type ApiResponse } from "../api.js";
import { deferredUntil, type JobsContext, type JobView } from "../jobs-api.js";
import { GuardedFolderError } from "../../providers/macos-privacy.js";
import { jobActionStates, jobStatesFor, type ActionStates } from "./actions.js";
import { agendaForecast } from "./agenda.js";
import { JOB_TEMPLATES, JOB_TEMPLATES_ASK } from "./job-form.js";
import { dueAt, readinessOrNone, RUNNER_NAMES, serviceOff } from "./needs-you.js";
import { clipEnd, shortWhen, type Band } from "./rows.js";
import { bandOf, countText, durationText, formatterFor, gramsText, machine, WORDS, type Formatter } from "./words.js";

export const JOBS = {
  /** From this many jobs the list is dense: one-line rows, state buttons, only Needs you open. */
  denseFrom: 30,
  /** Rows per group page. */
  page: 50,
  /** Longest filter text, in characters. */
  queryMax: 200,
  /** A planned run this late, and not running, waits for the computer (it was off or asleep). */
  overdueMs: 10 * 60_000,
  /** Longest "last said" quote, in characters. */
  saidMax: 80,
} as const;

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

const GROUP_OF: Readonly<Record<JobState, JobGroup>> = {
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

const GROUP_ORDER: readonly JobGroup[] = ["needs_you", "running", "planned", "paused", "ended"];

/** Core's `pauseReason` of a job whose stored template does not parse. */
const CORRUPT_TEMPLATE = "corrupt template";
/** A retry's id: `~<seq>r`, `~<seq>r2`, ..., or an extra run's `~<seq>xr`. */
const RETRY_ID = /~\d+x?r\d*$/;
const LIVE: ReadonlySet<string> = new Set(["queued", "scheduled", "running", "submitted"]);
const DAY_SHORT: Readonly<Record<Weekday, string>> = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };

// Facts and the one rule ───────────────────────────────────────────────

/** What the rule reads of one job. */
export interface JobFacts {
  job: JobRecord;
  /** The live run that runs first: a running one, else the one due first. */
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

/**
 * The facts of `jobs`: their live runs in one read, the events of a live run
 * only when its earliest start is ahead (a Claude limit sets it; a superset
 * of the rows `deferredUntil` can name).
 */
export function jobFacts(store: TaskStore, jobs: readonly JobRecord[], secrets: SecretNames, now: Date): JobFacts[] {
  const ids = jobs.flatMap((j) => [j.pendingTaskId, j.extraTaskId].filter((id): id is string => typeof id === "string"));
  const rows = new Map(store.getMany(ids).map((r) => [r.taskId, r]));
  const lives = jobs.map((job) => {
    const live = [job.pendingTaskId, job.extraTaskId]
      .map((id) => (id ? rows.get(id) : undefined))
      .filter((r): r is TaskRecord<unknown> => !!r && LIVE.has(r.status));
    const next = live.reduce<TaskRecord<unknown> | undefined>((a, r) => (!a || startOf(r) < startOf(a) ? r : a), undefined);
    return { job, live, next };
  });
  // Only these runs can wait for the limit; their deferral and dispatch events in one read.
  const candidates = lives
    .map((l) => l.next)
    .filter((t): t is TaskRecord<unknown> => !!t && (t.status === "queued" || t.status === "scheduled") && Date.parse(t.notBefore ?? "") > now.getTime());
  const events = store.listTaskEventsOf(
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
    if ((Number.isFinite(planned) && planned < nowMs - JOBS.overdueMs) || (Number.isFinite(deadline) && deadline < nowMs)) return "late";
  }
  return "planned";
}

export function groupOf(state: JobState): JobGroup {
  return GROUP_OF[state];
}

/** The counts the sidebar, the Jobs header and the Agenda's jobs line share. */
export interface JobsHealth {
  total: number;
  active: number;
  paused: number;
  needYou: number;
  /** Of `needYou`: jobs that paused themselves after {@link JOB_AUTO_PAUSE_FAILURES} failures. */
  pausedItself: number;
  /** The next waiting run of an active job after now. */
  next: { title: string; at: number } | null;
}

/** The health of the active and paused jobs, read once. */
export function jobsHealth(ctx: Pick<ApiContext, "store" | "jobSecretNames" | "guard">, jobs: readonly JobRecord[], now: Date): JobsHealth {
  const open = jobs.filter((j) => j.status === "active" || j.status === "paused");
  const facts = jobFacts(ctx.store, open, secretNamesOf(ctx, open), now);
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
  return { total: open.length, active, paused: open.length - active, needYou, pausedItself, next };
}

/**
 * The Agenda's jobs line: "Jobs: 4 active · next Nightly report at Sun
 * 02:00", "Jobs: 200 · 3 need you (1 paused after 3 failures)", or null
 * without jobs. Its need-you count is the sidebar's.
 */
export function jobsLine(h: JobsHealth, fmt: Formatter): { text: string; link: string } | null {
  if (h.total === 0) return null;
  let text: string;
  if (h.needYou > 0) {
    const self = h.pausedItself > 0 ? ` (${countText(h.pausedItself)} paused after ${JOB_AUTO_PAUSE_FAILURES} failures)` : "";
    text = `Jobs: ${countText(h.total)} · ${countText(h.needYou)} ${h.needYou === 1 ? "needs" : "need"} you${self}`;
  } else {
    const paused = h.paused > 0 ? `, ${countText(h.paused)} paused` : "";
    text = `Jobs: ${countText(h.active)} active${paused}${h.next ? ` · next ${h.next.title} at ${shortWhen(fmt, h.next.at)}` : ""}`;
  }
  return { text, link: WORDS.jobs.title };
}

// Words ────────────────────────────────────────────────────────────────

function dayList(days: readonly Weekday[]): string {
  const names = days.map((d) => DAY_SHORT[d]);
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The job zone's short name ("EST") when its offset differs from the caller's now, else empty. */
function zoneNote(job: Pick<JobRecord, "timeZone">, fmt: Formatter, nowMs: number): string {
  if (job.timeZone === fmt.zone) return "";
  const name = (zone: string, style: "short" | "longOffset") => {
    try {
      return new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: style }).formatToParts(nowMs).find((p) => p.type === "timeZoneName")?.value;
    } catch {
      return undefined;
    }
  };
  if (name(job.timeZone, "longOffset") === name(fmt.zone, "longOffset")) return "";
  return ` ${name(job.timeZone, "short") ?? job.timeZone}`;
}

/** "Every weekday, 05:00–07:00", "Every Mon and Thu", "Every 6 hours"; the job's zone after the times when it is not the caller's. */
export function scheduleText(job: Pick<JobRecord, "cadence" | "window" | "timeZone">, fmt: Formatter, nowMs: number): string {
  const c = job.cadence;
  const days = c.kind === "daily" ? "Every day" : c.kind === "weekdays" ? "Every weekday" : c.kind === "weekly" ? `Every ${dayList(c.days)}` : `Every ${c.every} hours`;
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

/** The last part of a folder path, or null for `~` and none. */
function folderName(cwd: string | undefined): string | null {
  if (!cwd || cwd === "~") return null;
  return cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || null;
}

/**
 * What the job runs and where: "Claude Code · work-inbox", "Anthropic ·
 * haiku-4-5", "Command · triage.sh". A command shows only its program's
 * file name when the first word is a plain path; never the line, which may
 * hold a secret.
 */
export function runsText(job: JobRecord): string {
  const t = job.template;
  if (t.runner === "command") {
    const first = t.command.trim().split(/\s+/)[0] ?? "";
    const program = /^[A-Za-z0-9_./~-]+$/.test(first) ? first.split("/").pop() : undefined;
    const where = program || folderName(t.cwd);
    return where ? `Command · ${where}` : "Command";
  }
  const runner = RUNNER_NAMES[t.provider] ?? t.provider;
  const model = t.model && t.model !== "default" ? t.model.replace(/^claude-/, "") : undefined;
  const where = t.provider === "claude-code" ? (folderName(t.cwd) ?? model) : (model ?? folderName(t.cwd));
  return where ? `${runner} · ${where}` : runner;
}

/** `today 05:02`, `yesterday 04:00`, `Fri 07:10` within the week, else `2 Dec 01:00`. */
function pastWhen(fmt: Formatter, at: string | number): string {
  const ms = typeof at === "number" ? at : Date.parse(at);
  const offset = fmt.dayOffset(ms);
  if (offset >= -1 && offset <= 1) return fmt.dayTime(ms);
  if (offset < 0 && offset > -7) return `${fmt.date(ms).split(" ")[0]} ${fmt.time(ms)}`;
  return `${fmt.shortDate(ms)} ${fmt.time(ms)}`;
}

/** A job's end date as a row shows it: "after 14 Dec" for a day (its last day runs), "before <time>" for an instant. */
function untilWords(until: string, fmt: Formatter): string {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(until);
  // A calendar day: its noon in UTC is that day in every zone within 12 hours of UTC; the formatter adds another year.
  if (day) return `after ${fmt.shortDate(Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]), 12))}`;
  const ms = Date.parse(until);
  return Number.isFinite(ms) ? `before ${shortWhen(fmt, ms)}` : `before ${until}`;
}

/** "3 runs left", or null. */
function runsLeftText(job: JobRecord): string | null {
  return job.runsLeft === undefined ? null : `${countText(job.runsLeft)} ${job.runsLeft === 1 ? "run" : "runs"} left`;
}

/** "on a failure it wakes Claude Code session 5e55a0b1 (set from Claude Code)", or null for a job bound to no session. */
function wakeText(job: JobRecord): string | null {
  const session = jobWakeSession(job);
  if (!session) return null;
  const on = job.wake!.on === "match" ? "when a result matches, it wakes" : "on a failure it wakes";
  return `${on} Claude Code session ${session.slice(0, 8)} (set from Claude Code)`;
}

/** The first line of a run's error, cut for a row. */
function causeOf(run: TaskRecord<unknown> | undefined): string | null {
  const line = run ? firstErrorLine(run.error) : undefined;
  return line ? clipEnd(line, 120) : null;
}

/** `“x”` without a trailing full stop inside, so the sentence's own stop ends it. */
function quote(text: string): string {
  return `“${text.replace(/[.\s]+$/, "")}”`;
}

export interface Line {
  text: string;
  tone: "danger" | "warn" | "info" | "muted";
  /** A command to copy under the line (a secret to set). */
  copy?: string;
}

export interface WordsInput {
  fmt: Formatter;
  nowMs: number;
  serviceOff: boolean;
  /** The job's last run (completed or failed), when read. */
  last?: TaskRecord<unknown>;
  /** Finished runs of an ended job, when counted. */
  runs?: number;
  /** The refusal of a guarded secrets file. */
  secretsGuarded?: string | null;
}

/** The row's problem or state line with its fix (design "Jobs" lines), or null when the job is fine. */
export function problemLine(f: JobFacts, state: JobState, w: WordsInput): Line | null {
  const { job, next } = f;
  const { fmt } = w;
  const deadline = next?.deadline ? fmt.when(next.deadline) : null;
  switch (state) {
    case "corrupt":
      return { text: "Its saved settings cannot be read, so it does not run. Remove it and make it again.", tone: "danger" };
    case "removed":
      return { text: "This job does not exist any more.", tone: "muted" };
    case "ended": {
      const at = job.endedAt ? ` ${fmt.shortDate(job.endedAt)}` : "";
      const why = job.endReason === "until" ? "its end date passed" : "its runs are done";
      const n = w.runs ?? 0;
      const kept = n === 0 ? "" : n === 1 ? "; its 1 run stays in the Journal" : `; its ${countText(n)} runs stay in the Journal`;
      return { text: `Ended${at}: ${why}. An ended job can only be removed${kept}.`, tone: "muted" };
    }
    case "paused_itself":
      return { text: `Paused itself after ${JOB_AUTO_PAUSE_FAILURES} failed runs in a row: ${jobAutoPauseReason(job.pauseReason)!.replace(/[.\s]+$/, "")}.`, tone: "danger" };
    case "paused": {
      const on = job.pausedAt ? ` on ${fmt.shortDate(job.pausedAt)}` : "";
      return { text: `Paused by you${on} · ${scheduleText(job, fmt, w.nowMs)}`, tone: "muted" };
    }
    case "secret_missing": {
      const names = f.missing;
      const list = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
      return {
        text: `${list} ${names.length === 1 ? "is" : "are"} not set, so its runs fail. Set ${names.length === 1 ? "it" : "each"} in a terminal:`,
        tone: "danger",
        copy: `tidegap jobs secrets set ${names[0]}`,
      };
    }
    case "held_by_limit":
      return { text: `Held by your Claude limit until ${fmt.when(f.deferredUntil!)}${deadline ? `, then runs before ${deadline}` : ""}.`, tone: "warn" };
    case "retry_planned": {
      const at = next!.scheduledFor ?? next!.notBefore;
      const cause = causeOf(w.last);
      const when = at ? ` ${fmt.when(at)}` : "";
      return { text: `Retry planned${when}${deadline ? `, before ${deadline}` : ""}.${cause ? ` The last run failed: ${quote(cause)}.` : ""}`, tone: "info" };
    }
    case "failing": {
      const n = job.consecutiveFailures;
      const left = JOB_AUTO_PAUSE_FAILURES - n;
      const cause = causeOf(w.last);
      const head = n === 1 ? "The last run failed" : `${countText(n)} runs in a row failed`;
      const tail = left === 1 ? " One more failure pauses the job." : left > 1 ? ` ${left} more failures in a row pause the job.` : "";
      return { text: `${head}${cause ? `: ${quote(cause)}` : ""}.${tail}`, tone: "warn" };
    }
    case "late": {
      const by = deadline ? `, before ${deadline}` : "";
      if (w.serviceOff) return { text: `Waiting to run: tasks cannot run now. It runs once they can${by}.`, tone: "warn" };
      const at = next?.scheduledFor ? ` at ${fmt.time(next.scheduledFor)}` : "";
      return { text: `Waiting to run: the ${machine()} was off or asleep${at}. It runs at the next chance${by}.`, tone: "warn" };
    }
    default:
      if (w.secretsGuarded && job.template.runner === "command" && job.template.secrets.length > 0) {
        return { text: `Its secrets were not checked: ${w.secretsGuarded}`, tone: "warn" };
      }
      return null;
  }
}

/** The second line of a row without a problem: schedule, what it is, ends, wake rule, what it last said. */
function aboutLine(f: JobFacts, state: JobState, w: WordsInput): string | null {
  if (state !== "planned" && state !== "running" && state !== "failing") return null;
  const { job } = f;
  const parts = [scheduleText(job, w.fmt, w.nowMs)];
  if (job.template.runner === "command") parts.push("Command");
  if (job.until) parts.push(`ends ${untilWords(job.until, w.fmt)}`);
  const wake = wakeText(job);
  if (wake) parts.push(wake);
  else if (state === "planned" && w.last?.status === "completed") {
    const said = runPreview(w.last, 300)?.split("\n").find((l) => l.trim() !== "");
    if (said) parts.push(`last said: ${quote(clipEnd(said, JOBS.saidMax))}`);
  }
  return parts.join(" · ");
}

/** The words the dense list shows in its state column for a job that needs you, else null. */
function shortState(state: JobState, job: JobRecord): string | null {
  switch (state) {
    case "corrupt":
      return "cannot run";
    case "paused_itself":
      return "paused itself";
    case "secret_missing":
      return "secret not set";
    case "held_by_limit":
      return "Claude limit";
    case "failing":
      return `${countText(job.consecutiveFailures)} failed`;
    default:
      return null;
  }
}

/** When the run that runs began: its newest `dispatched` event, or null. */
function startedAt(store: TaskStore, run: TaskRecord<unknown>): string | null {
  const events = store.listTaskEvents(run.taskId, { limit: 20 });
  for (let i = events.length - 1; i >= 0; i--) if (events[i]!.kind === "dispatched") return events[i]!.at;
  return null;
}

export interface NextCell {
  text: string;
  /** A second line ("30 min", "hour picked when the forecast covers it"). */
  sub: string | null;
  band: Band | null;
}

/** The Next run cell (design "Next/last"). `band` gives the forecast band of a planned hour. */
export function nextCell(f: JobFacts, state: JobState, w: WordsInput & { store: TaskStore; band: (ms: number) => Band | null }): NextCell {
  const { job, next } = f;
  const { fmt } = w;
  const cell = (text: string, sub: string | null = null, band: Band | null = null): NextCell => ({ text, sub, band });
  switch (state) {
    case "corrupt":
    case "removed":
      return cell("none");
    case "ended":
      return cell("ended");
    case "paused":
    case "paused_itself":
      return cell("none while paused");
    case "held_by_limit":
      return cell(`after ${fmt.when(f.deferredUntil!)}`);
    case "late":
      return cell("next chance");
    case "running": {
      if (next!.status === "submitted") return cell("in a provider batch", next!.deadline ? `by ${shortWhen(fmt, Date.parse(next!.deadline))}` : null);
      const since = startedAt(w.store, next!);
      return since ? cell(`running since ${fmt.time(since)}`, durationText(w.nowMs - Date.parse(since))) : cell("running now");
    }
    case "retry_planned": {
      const at = next!.scheduledFor ?? next!.notBefore;
      return cell(at ? `retry ${shortWhen(fmt, Date.parse(at))}` : "retry");
    }
    default: {
      if (!next) return cell("not planned yet");
      const planned = Date.parse(next.scheduledFor ?? "");
      if (Number.isFinite(planned)) return cell(shortWhen(fmt, planned), null, w.band(planned));
      const deadline = Date.parse(next.deadline ?? "");
      if (job.cadence.kind === "hours" && Number.isFinite(deadline)) return cell(`~${shortWhen(fmt, deadline)}`);
      const picked = "hour picked when the forecast covers it";
      const earliest = Date.parse(next.notBefore ?? next.enqueuedAt);
      if (job.window && Number.isFinite(earliest)) {
        const day = fmt.dayOffset(earliest) === 0 ? "today" : fmt.date(earliest).split(" ")[0];
        return cell(`${day}, ${job.window.start}–${job.window.end}`, picked);
      }
      return cell(Number.isFinite(deadline) ? `by ${shortWhen(fmt, deadline)}` : "not planned yet", picked);
    }
  }
}

/** A run's grams, as `runView` reads them, or null. */
export function runGrams(task: TaskRecord<unknown>): number | null {
  const g = task.receipt?.actualCarbonGCo2 ?? task.receipt?.estimatedCarbonGCo2;
  return typeof g === "number" && Number.isFinite(g) ? g : null;
}

/** A finished run ended after its deadline. */
export function ranLate(task: TaskRecord<unknown>): boolean {
  if (task.status !== "completed" && task.status !== "failed") return false;
  if (!task.deadline || !task.completedAt) return false;
  return Date.parse(task.deadline) < Date.parse(task.completedAt);
}

/** The Last run cell: "ok today 05:02 · 2.1 g", "failed today 05:12", or "no runs yet". */
function lastCell(last: TaskRecord<unknown> | undefined, fmt: Formatter): { text: string; tone: "danger" | "muted" | null } {
  const outcome = last ? runOutcome(last) : undefined;
  if (!last || !outcome) return { text: "no runs yet", tone: "muted" };
  const at = last.completedAt ? ` ${pastWhen(fmt, last.completedAt)}` : "";
  const g = runGrams(last);
  return { text: `${outcome}${ranLate(last) ? ", late" : ""}${at}${outcome === "ok" && g !== null ? ` · ${gramsText(g)}` : ""}`, tone: outcome === "failed" ? "danger" : null };
}

/** The Mac menu's and the extension's one line for a job (design "Jobs ▸"): "2 runs failed · next Mon 05:00", "paused after 3 failures". */
export function statusLine(f: JobFacts, state: JobState, w: WordsInput & { started?: string | null }): string {
  const { job, next } = f;
  const { fmt } = w;
  const nextAt = next && (next.status === "queued" || next.status === "scheduled") ? Date.parse(next.scheduledFor ?? next.deadline ?? "") : NaN;
  const nextPart = Number.isFinite(nextAt) ? `next ${shortWhen(fmt, nextAt)}` : null;
  switch (state) {
    case "corrupt":
      return "cannot run: remove it and make it again";
    case "removed":
      return "removed";
    case "ended":
      return job.endedAt ? `ended ${fmt.shortDate(job.endedAt)}` : "ended";
    case "paused_itself":
      return `paused after ${JOB_AUTO_PAUSE_FAILURES} failures`;
    case "paused":
      return "paused";
    case "secret_missing":
      return `${f.missing[0]} is not set`;
    case "held_by_limit":
      return `Claude limit until ${fmt.when(f.deferredUntil!)}`;
    case "running":
      if (next!.status === "submitted") return "in a provider batch";
      return w.started ? `running since ${fmt.time(w.started)}` : "running now";
    case "retry_planned": {
      const at = next!.scheduledFor ?? next!.notBefore;
      return at ? `retry ${shortWhen(fmt, Date.parse(at))}` : "retry planned";
    }
    case "failing": {
      const n = job.consecutiveFailures;
      return [`${countText(n)} ${n === 1 ? "run" : "runs"} failed`, nextPart].filter(Boolean).join(" · ");
    }
    case "late":
      return "waits for the next chance";
    default: {
      const last = w.last && runOutcome(w.last) && w.last.completedAt ? `last ${runOutcome(w.last)} ${shortWhen(fmt, Date.parse(w.last.completedAt))}` : null;
      return [nextPart ?? "not planned yet", last].filter(Boolean).join(" · ");
    }
  }
}

/** The toast after Run now (design toasts), or null when Run now is not allowed. */
export function runNowToast(f: JobFacts, states: ActionStates, w: WordsInput): string | null {
  if (states.run_now?.allowed !== true) return null;
  if (w.serviceOff) return `“${f.job.title}” will run once more, but tasks cannot run: the background service is off.`;
  const planned = f.live.find((r) => r.taskId === f.job.pendingTaskId && (r.status === "scheduled" || r.status === "queued"));
  const at = planned ? Date.parse(planned.scheduledFor ?? "") : NaN;
  return `“${f.job.title}” runs once more within 5 minutes.${Number.isFinite(at) ? ` Its planned run ${shortWhen(w.fmt, at)} stays.` : ""}`;
}

/**
 * A store that answers `get` for the rows already read: the action states
 * read each job's live runs again, which the facts hold.
 */
export function cachedStore(store: TaskStore, rows: readonly TaskRecord<unknown>[]): TaskStore {
  const byId = new Map(rows.map((r) => [r.taskId, r]));
  const out = Object.create(store) as TaskStore;
  out.get = (id: string) => (byId.has(id) ? byId.get(id) : store.get(id));
  return out;
}

/** The job action states for this caller; `withRemove` false leaves Remove (and its count) out. */
export function actionStatesOf(f: JobFacts, store: TaskStore, canAuthor: boolean, w: WordsInput, withRemove = true): ActionStates {
  const states = jobActionStates(f.job, {
    store: cachedStore(store, f.live),
    canAuthor: canAuthor && withRemove,
    missingSecrets: f.missing,
    deferredUntil: f.deferredUntil,
    now: new Date(w.nowMs),
    fmt: w.fmt,
  });
  if (canAuthor && !withRemove && (f.job.status === "active" || f.job.status === "paused") && f.job.pauseReason !== CORRUPT_TEMPLATE) {
    return { edit: { allowed: true }, ...states };
  }
  return states;
}

// The list ───────────────────────────────────────────────────────────────

/** A forecast band lookup for planned hours, from the server's shared forecast cache; none when the feed failed. */
export async function bandLookup(ctx: ApiContext): Promise<(ms: number) => Band | null> {
  const byHour = new Map<number, number>();
  try {
    for (const p of (await agendaForecast(ctx)).forecast?.points ?? []) {
      const t = Date.parse(p.t);
      if (Number.isFinite(t)) byHour.set(Math.floor(t / 3_600_000), p.g);
    }
  } catch {
    // No forecast: no band.
  }
  return (ms) => {
    const g = byHour.get(Math.floor(ms / 3_600_000));
    return g === undefined ? null : bandOf(g);
  };
}

interface Classified {
  f: JobFacts;
  state: JobState;
  group: JobGroup;
  sortAt: number;
}

function sortAt(f: JobFacts): number {
  if (!f.next) return Number.POSITIVE_INFINITY;
  return startOf(f.next) === Number.NEGATIVE_INFINITY ? Number.NEGATIVE_INFINITY : Date.parse(f.next.scheduledFor ?? f.next.deadline ?? "") || Number.POSITIVE_INFINITY;
}

function byNextRun(a: Classified, b: Classified): number {
  return a.sortAt - b.sortAt || a.f.job.title.localeCompare(b.f.job.title) || a.f.job.jobId.localeCompare(b.f.job.jobId);
}

function matcher(query: string): ((f: JobFacts) => boolean) | null {
  const q = query.trim().toLowerCase();
  if (q === "") return null;
  return (f) => {
    const j = f.job;
    const model = j.template.runner === "prompt" ? j.template.model : j.template.summarize?.model;
    return [j.title, runsText(j), j.template.cwd, model].some((s) => typeof s === "string" && s.toLowerCase().includes(q));
  };
}

interface Build {
  ctx: ApiContext;
  fmt: Formatter;
  now: Date;
  version: number;
  all: Classified[];
  shown: Classified[];
  match: boolean;
  dense: boolean;
  serviceOff: boolean;
  secrets: SecretNames;
  band: (ms: number) => Band | null;
  canAuthor: boolean;
}

const GROUP_RE = /^(needs_you|running|planned|paused|ended|paused_and_ended)$/;

async function build(ctx: ApiContext, params: URLSearchParams): Promise<Build> {
  const now = ctx.now?.() ?? new Date();
  const fmt = formatterFor(params, now);
  const version = ctx.store.ledgerChangeCount();
  const jobs = ctx.store.listJobs({ status: ["active", "paused", "ended"] });
  const secrets = secretNamesOf(ctx, jobs);
  const facts = jobFacts(ctx.store, jobs, secrets, now);
  const nowMs = now.getTime();
  const all = facts.map((f) => {
    const state = jobState(f, nowMs);
    return { f, state, group: GROUP_OF[state], sortAt: sortAt(f) };
  });
  all.sort(byNextRun);
  const match = matcher((params.get("q") ?? "").slice(0, JOBS.queryMax));
  const shown = match ? all.filter((c) => match(c.f)) : all;
  const readiness = await readinessOrNone(ctx);
  return {
    ctx,
    fmt,
    now,
    version,
    all,
    shown,
    match: match !== null,
    dense: all.length >= JOBS.denseFrom,
    serviceOff: serviceOff(readiness),
    secrets,
    band: await bandLookup(ctx),
    canAuthor: ctx.canAuthorJobs !== false,
  };
}

/** The rows of `items`, with the reads only shown rows need: last runs (one read), an ended job's run count, a running run's start. */
function rowsOf(b: Build, items: readonly Classified[]): Record<string, unknown>[] {
  const store = b.ctx.store;
  const lastIds = items.map((c) => c.f.job.lastTaskId).filter((id): id is string => typeof id === "string");
  const lasts = new Map(store.getMany(lastIds).map((r) => [r.taskId, r]));
  const nowMs = b.now.getTime();
  return items.map(({ f, state, group }) => {
    const job = f.job;
    const last = job.lastTaskId ? lasts.get(job.lastTaskId) : undefined;
    const counts = state === "ended" ? store.countByStatus({ jobId: job.jobId }) : undefined;
    const w: WordsInput = {
      fmt: b.fmt,
      nowMs,
      serviceOff: b.serviceOff,
      last: last && runOutcome(last) ? last : undefined,
      runs: counts ? (counts.completed ?? 0) + (counts.failed ?? 0) : undefined,
      secretsGuarded: b.secrets.guarded,
    };
    const states = actionStatesOf(f, store, b.canAuthor, w, state === "ended" || state === "corrupt");
    return {
      job_id: job.jobId,
      title: job.title,
      state,
      group,
      runs: runsText(job),
      schedule: scheduleText(job, b.fmt, nowMs),
      badge: runsLeftText(job),
      about: aboutLine(f, state, w),
      line: problemLine(f, state, w),
      short: shortState(state, job),
      next: nextCell(f, state, { ...w, store, band: b.band }),
      last: lastCell(w.last, b.fmt),
      action_states: states,
      run_now_toast: runNowToast(f, states, w),
    };
  });
}

function decodeOffset(raw: string | null): number | undefined {
  if (raw === null) return 0;
  return /^\d{1,6}$/.test(raw) ? Number(raw) : undefined;
}

/** The groups the list draws: paused and ended share one group unless the list is dense. */
function groupIds(dense: boolean): readonly string[] {
  return dense ? GROUP_ORDER : ["needs_you", "running", "planned", "paused_and_ended"];
}

function inGroup(id: string): (c: Classified) => boolean {
  return id === "paused_and_ended" ? (c) => c.group === "paused" || c.group === "ended" : (c) => c.group === id;
}

const GROUP_TITLE: Readonly<Record<string, string>> = {
  needs_you: WORDS.jobs.needsYou,
  running: WORDS.jobs.running,
  planned: WORDS.jobs.planned,
  paused: WORDS.jobs.paused,
  ended: WORDS.jobs.ended,
  paused_and_ended: WORDS.jobs.pausedAndEnded,
};

/** One page of a group's rows from `offset`, and the cursor of the next page. */
function page(b: Build, id: string, offset: number): { rows: Record<string, unknown>[]; more: { label: string; cursor: string } | null } {
  const members = b.shown.filter(inGroup(id));
  const slice = members.slice(offset, offset + JOBS.page);
  const rest = members.length - offset - slice.length;
  return { rows: rowsOf(b, slice), more: rest > 0 ? { label: `Show ${countText(Math.min(rest, JOBS.page))} more`, cursor: String(offset + slice.length) } : null };
}

/**
 * `GET /api/view/jobs[?tz=&q=&state=]`: the Jobs list; `?group=<id>[&cursor=<n>]`
 * one page of a group. `state` keeps one group (the dense list's state buttons).
 */
export async function jobsView(ctx: ApiContext, params: URLSearchParams): Promise<ApiResponse> {
  const groupParam = params.get("group");
  if (groupParam !== null && !GROUP_RE.test(groupParam)) return { status: 400, body: { error: "unknown group" } };
  const stateParam = params.get("state");
  if (stateParam !== null && stateParam !== "all" && !GROUP_ORDER.includes(stateParam as JobGroup)) return { status: 400, body: { error: "unknown state" } };
  const offset = decodeOffset(params.get("cursor"));
  if (offset === undefined) return { status: 400, body: { error: "bad cursor" } };
  const b = await build(ctx, params);
  if (groupParam !== null) return { status: 200, body: { version: b.version, tz: b.fmt.zone, group: groupParam, ...page(b, groupParam, offset) } };

  const total = b.all.length;
  const needYou = b.all.filter((c) => c.group === "needs_you").length;
  const query = (params.get("q") ?? "").slice(0, JOBS.queryMax);
  const selected = stateParam === null || stateParam === "all" ? null : stateParam;
  const groups = groupIds(b.dense)
    .filter((id) => selected === null || id === selected || (id === "paused_and_ended" && (selected === "paused" || selected === "ended")))
    .map((id) => {
      const members = b.all.filter(inGroup(id));
      const count = b.shown.filter(inGroup(id)).length;
      // Dense: only Needs you opens by itself (or the group a state button picked); else every group with rows.
      const open = count > 0 && (!b.dense || id === "needs_you" || selected !== null || b.match);
      const body = open ? page(b, id, 0) : { rows: [], more: null };
      return {
        id,
        title: GROUP_TITLE[id],
        count,
        line: b.match ? `${countText(count)} of ${countText(members.length)} match` : null,
        open,
        expand: !open && count > 0 ? { label: `Show ${countText(count)}`, group: id } : null,
        ...body,
      };
    })
    // Without a filter a group with no job is not drawn; with one, its "0 of N match" line stays (`jobs-many`).
    .filter((g) => g.count > 0 || (b.match && b.dense));
  const matched = b.shown.length;
  return {
    status: 200,
    body: {
      version: b.version,
      tz: b.fmt.zone,
      generated_at: b.now.toISOString(),
      title: WORDS.jobs.title,
      sub: total === 0 ? "No jobs yet" : `${countText(total)} ${total === 1 ? "job" : "jobs"}${needYou > 0 ? ` · ${countText(needYou)} ${needYou === 1 ? "needs" : "need"} you` : ""}`,
      need_you: needYou,
      dense: b.dense,
      columns: b.dense ? [WORDS.jobs.job, WORDS.jobs.repeats, WORDS.jobs.nextRun, WORDS.jobs.lastRun] : [WORDS.jobs.job, WORDS.jobs.nextRun, WORDS.jobs.lastRun],
      new_job: b.canAuthor ? { label: WORDS.acts.newJob, state: { allowed: true } } : null,
      filter:
        total === 0
          ? null
          : {
              query,
              open: b.dense || query !== "",
              placeholder: WORDS.jobs.filter,
              line: b.match ? (matched === 0 ? `No job matches ${quote(query.trim())}.` : `${countText(matched)} ${matched === 1 ? "matches" : "match"}`) : null,
            },
      states: b.dense
        ? [
            { key: "all", label: WORDS.jobs.all, count: total, selected: selected === null },
            ...GROUP_ORDER.map((g) => ({ key: g, label: GROUP_TITLE[g], count: b.all.filter((c) => c.group === g).length, selected: selected === g })),
          ]
        : [],
      sort_line: b.dense ? WORDS.jobs.sortedByNextRun : null,
      groups: total === 0 ? [] : groups,
      empty:
        total === 0
          ? {
              title: "No jobs yet.",
              text: "A job runs a prompt or a command again and again, every day or week, each time at the cleanest hour of its window.",
              new_job: b.canAuthor ? WORDS.acts.newJob : null,
              templates: b.canAuthor ? JOB_TEMPLATES.map(({ id, title, line }) => ({ id, title, line })) : [],
              ask: JOB_TEMPLATES_ASK,
            }
          : null,
    },
  };
}

// `/api/jobs?states=1` ─────────────────────────────────────────────────

/**
 * What `states=1` adds to a `/api/jobs` answer: `action_states` (as before),
 * then `group` and `status_line`, the Mac menu's and the extension's line
 * for the job by the same rule as the Jobs list. The page server hands this
 * to the jobs routes; without `states=1` the answer stays as it was.
 */
export function jobRouteStates(ctx: JobsContext, params: URLSearchParams): ((job: JobRecord, view: JobView) => JobView) | undefined {
  const base = jobStatesFor(ctx, params);
  if (!base) return undefined;
  const now = ctx.now?.() ?? new Date();
  const fmt = formatterFor(params, now);
  return (job, view) => {
    const out = base(job, view);
    const next = view.next_run as { deferred_until?: string | null } | null;
    const [f] = jobFacts(ctx.store, [job], { names: new Set(), guarded: null }, now);
    const facts: JobFacts = { ...f!, deferredUntil: next?.deferred_until ?? null, missing: view.missing_secrets as string[] };
    const state = jobState(facts, now.getTime());
    const lastRun = job.lastTaskId ? ctx.store.get(job.lastTaskId) : undefined;
    const running = facts.next && facts.next.status === "running" ? startedAt(ctx.store, facts.next) : null;
    const line = statusLine(facts, state, { fmt, nowMs: now.getTime(), serviceOff: false, last: lastRun && runOutcome(lastRun) ? lastRun : undefined, started: running });
    return { ...out, group: GROUP_OF[state], status_line: line };
  };
}
