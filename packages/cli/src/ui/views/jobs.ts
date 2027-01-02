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

import { dueRunWaits, firstErrorLine, getMany, JOB_AUTO_PAUSE_FAILURES, jobAutoPauseReason, type JobRecord, jobRunTotals, jobWakeSession, listTaskEventsOf, newestDispatch, type Readiness, runOutcome, runPreview, type RunWaits, type TaskRecord, type TaskStore } from "@tidegap/core";

import type { ApiContext, ApiResponse } from "../api.js";
import { isLate, runGrams, type JobsContext, type JobView } from "../jobs-api.js";
import { askedJobStates, type ActionStates } from "./actions.js";
import { agendaForecast } from "./agenda.js";
import {
  CORRUPT_TEMPLATE,
  dueAt,
  GROUP_OF,
  GROUP_ORDER,
  JOB_TEMPLATES,
  JOB_TEMPLATES_ASK,
  jobFacts,
  jobState,
  jobStatesOfFacts,
  jobsTotal,
  LISTED_JOB_STATUSES,
  nextRunKey,
  scheduleText,
  secretNamesOf,
  zoneNote,
  type JobFacts,
  type JobGroup,
  type JobState,
  type SecretNames,
} from "./job-rules.js";
import { plainText } from "./failures.js";
import { readinessOrNone, RUNNER_NAMES, serviceOff } from "./needs-you.js";
import { clipEnd, shortWhen, type Band } from "./rows.js";
import { bandOf, countText, durationText, Formatter, formatterFor, gramsText, machine, WORDS, zoneOf } from "./words.js";

export const JOBS = {
  /** From this many jobs the list is dense: one-line rows, state buttons, only Needs you open. */
  denseFrom: 30,
  /** Rows per group page. */
  page: 50,
  /** Longest filter text, in characters. */
  queryMax: 200,
  /** Longest "last said" quote, in characters. */
  saidMax: 80,
} as const;

/** The last part of a folder path, or null for `~` and none. */
function folderName(cwd: string | undefined): string | null {
  if (!cwd || cwd === "~") return null;
  return cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || null;
}

/** A program that runs the script after it: the script, not it, says what the job runs. */
const INTERPRETER = /^(?:(?:ba|z|da|k|c|tc|fi)?sh|python[0-9.]*|node|deno|bun|ruby|perl|php|osascript|env)$/;

/** The file name of the program a command line runs (`triage.sh` of `bash ~/bin/triage.sh --all`), or undefined. */
function programOf(command: string): string | undefined {
  for (const word of command.trim().split(/\s+/)) {
    if (!/^[A-Za-z0-9_./~-]+$/.test(word) || word.startsWith("-")) return undefined;
    const name = word.split("/").pop();
    if (!name || !INTERPRETER.test(name)) return name || undefined;
  }
  return undefined;
}

/**
 * What the job runs and where: "Claude Code · work-inbox", "Anthropic ·
 * haiku-4-5", "Command · triage.sh". A command shows only its program's
 * file name when its words are plain paths, the script's after an
 * interpreter (`bash`, `python3`), else its folder; never the line, which
 * may hold a secret.
 */
export function runsText(job: JobRecord): string {
  const t = job.template;
  if (t.runner === "command") {
    const where = programOf(t.command) || folderName(t.cwd);
    return where ? `Command · ${plainText(where)}` : "Command";
  }
  const runner = RUNNER_NAMES[t.provider] ?? t.provider;
  const model = t.model && t.model !== "default" ? t.model.replace(/^claude-/, "") : undefined;
  const where = t.provider === "claude-code" ? (folderName(t.cwd) ?? model) : (model ?? folderName(t.cwd));
  return where ? `${runner} · ${plainText(where)}` : runner;
}

/** `today 05:02`, `yesterday 04:00`, `Fri 07:10` within the week, else `2 Dec 01:00`: a finished run's time, in the list and the pane. */
export function pastWhen(fmt: Formatter, at: string | number): string {
  const ms = typeof at === "number" ? at : Date.parse(at);
  const offset = fmt.dayOffset(ms);
  if (offset >= -1 && offset <= 1) return fmt.dayTime(ms);
  if (offset < 0 && offset > -7) return `${fmt.date(ms).split(" ")[0]} ${fmt.time(ms)}`;
  return `${fmt.shortDate(ms)} ${fmt.time(ms)}`;
}

/** A job's end date as a row shows it: "after 14 Dec" for a day (its last day runs), "before <time>" for an instant. */
function untilWords(until: string, fmt: Formatter, nowMs: number): string {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(until);
  // A calendar day is that day in every zone: read in UTC, it never moves to the day before or after.
  if (day) return `after ${new Formatter("UTC", new Date(nowMs)).shortDate(Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3])))}`;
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

/** What a command printed last, else the first line of a run's error, cut for a row. */
function causeOf(run: TaskRecord<unknown> | undefined): string | null {
  const line = run ? (stderrTail(run.error) ?? firstErrorLine(run.error)) : undefined;
  return line ? clipEnd(plainText(line), 120) : null;
}

const STDERR = "; stderr: ";

/** What a command printed last before it exited (`command exited with code 1; stderr: …`), or undefined: the mockup quotes that, not the exit. */
export function stderrTail(error: string | undefined): string | undefined {
  const at = error?.indexOf(STDERR) ?? -1;
  if (at < 0 || !error!.startsWith("command exited with code ")) return undefined;
  return error!
    .slice(at + STDERR.length)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1);
}

/** `“x”` without a trailing full stop inside, so the sentence's own stop ends it. */
function quote(text: string): string {
  return `“${text.replace(/[.\s]+$/, "")}”`;
}

/**
 * A job's problem or state line, in the shape of a readiness problem
 * (`status.dialog.problems[]`): `text` what is so, `hint` what happens next
 * or what to do (the page draws it after `text`), `copy` a command to copy
 * under them (a secret to set). Every key is always there.
 */
export interface Line {
  text: string;
  tone: "danger" | "warn" | "info" | "muted";
  hint: string | null;
  copy: string | null;
}

function line(text: string, tone: Line["tone"], hint: string | null = null, copy: string | null = null): Line {
  return { text, tone, hint, copy };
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
  /** The status's Start it, when this server can start the background service. */
  startFix?: StartFix | null;
  /** What its due next run waits for: a run slot, or an earlier run. */
  wait?: string;
}

/** The next run of each job that has one. */
export function nextRuns(facts: Iterable<JobFacts>): TaskRecord<unknown>[] {
  return [...facts].flatMap((f) => (f.next ? [f.next] : []));
}

/** What the job's next run waits for, when it is due and may not start. */
export function nextRunWait(waits: RunWaits, f: JobFacts): { wait?: string } {
  const wait = f.next && waits.waiting.get(f.next.taskId);
  return wait ? { wait: wait.text } : {};
}

/** The row's problem or state line with its fix (design "Jobs" lines), or null when the job is fine. */
export function problemLine(f: JobFacts, state: JobState, w: WordsInput): Line | null {
  const { job, next } = f;
  const { fmt } = w;
  const deadline = next?.deadline ? fmt.when(next.deadline) : null;
  switch (state) {
    case "corrupt":
      return line("Its saved settings cannot be read, so it does not run.", "danger", "Remove it and make it again.");
    case "removed":
      return line("This job does not exist any more.", "muted");
    case "ended": {
      const at = job.endedAt ? ` ${fmt.shortDate(job.endedAt)}` : "";
      const why = job.endReason === "until" ? "its end date passed" : "its runs are done";
      const n = w.runs ?? 0;
      const kept = n === 0 ? "" : n === 1 ? "; its 1 run stays in the Journal" : `; its ${countText(n)} runs stay in the Journal`;
      return line(`Ended${at}: ${why}.`, "muted", `An ended job can only be removed${kept}.`);
    }
    case "paused_itself":
      return line(`Paused itself after ${JOB_AUTO_PAUSE_FAILURES} failed runs in a row: ${plainText(jobAutoPauseReason(job.pauseReason)!).replace(/[.\s]+$/, "")}.`, "danger");
    case "paused": {
      const on = job.pausedAt ? ` on ${fmt.shortDate(job.pausedAt)}` : "";
      return line(`Paused by you${on} · ${scheduleText(job, fmt, w.nowMs)}`, "muted");
    }
    case "secret_missing": {
      const names = f.missing;
      const list = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
      return line(
        `${list} ${names.length === 1 ? "is" : "are"} not set, so its runs fail.`,
        "danger",
        `Set ${names.length === 1 ? "it" : "each"} in a terminal:`,
        `tidegap jobs secrets set ${names[0]}`,
      );
    }
    case "held_by_limit":
      return line(`Held by your Claude limit until ${fmt.when(f.deferredUntil!)}${deadline ? `, then runs before ${deadline}` : ""}.`, "warn");
    case "retry_planned": {
      const at = next!.scheduledFor ?? next!.notBefore;
      const cause = causeOf(w.last);
      const when = at ? ` ${fmt.when(at)}` : "";
      return line(`Retry planned${when}${deadline ? `, before ${deadline}` : ""}.${cause ? ` The last run failed: ${quote(cause)}.` : ""}`, "info");
    }
    case "failing": {
      const n = job.consecutiveFailures;
      const left = JOB_AUTO_PAUSE_FAILURES - n;
      const cause = causeOf(w.last);
      const head = n === 1 ? "The last run failed" : `${countText(n)} runs in a row failed`;
      const tail = left === 1 ? "One more failure pauses the job." : left > 1 ? `${left} more failures in a row pause the job.` : null;
      return line(`${head}${cause ? `: ${quote(cause)}` : ""}.`, "danger", tail);
    }
    case "late": {
      // Past its deadline the run is late, in the Agenda's words ("Late 3 h", from when it was due); before it, it still runs in time.
      const deadlineMs = Date.parse(next?.deadline ?? "");
      const due = next ? dueAt(next) : NaN;
      const lateFor = w.nowMs - (Number.isFinite(due) ? due : deadlineMs);
      const late = deadlineMs < w.nowMs && Number.isFinite(lateFor) ? `${WORDS.tags.late} ${durationText(lateFor)}. ` : "";
      const by = !late && deadline ? `, before ${deadline}` : "";
      if (w.serviceOff) return line("Waiting to run: tasks cannot run now.", "warn", `${late}It runs once they can${by}.`);
      if (w.wait) return line(`${w.wait[0]!.toUpperCase()}${w.wait.slice(1)}.`, "warn", late.trim() || undefined);
      const at = next?.scheduledFor ? ` at ${fmt.when(next.scheduledFor)}` : "";
      return line(`Waiting to run: the ${machine()} was off or asleep${at}.`, "warn", `${late}It runs at the next chance${by}.`);
    }
    default:
      if (w.secretsGuarded && job.template.runner === "command" && job.template.secrets.length > 0) {
        return line(`Its secrets were not checked: ${w.secretsGuarded}`, "warn");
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
  if (job.until) parts.push(`ends ${untilWords(job.until, w.fmt, w.nowMs)}`);
  const wake = wakeText(job);
  if (wake) parts.push(wake);
  else if (state === "planned" && w.last?.status === "completed") {
    const said = runPreview(w.last, 300)?.split("\n").find((l) => l.trim() !== "");
    if (said) parts.push(`last said: ${quote(clipEnd(plainText(said), JOBS.saidMax))}`);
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
  return newestDispatch(store.listTaskEvents(run.taskId, { limit: 20 }))?.at ?? null;
}

export interface NextCell {
  text: string;
  /** A second line ("30 min", "hour picked when the forecast covers it"). */
  sub: string | null;
  band: Band | null;
  /** The words of a one-line row's 66 px time column: "02:00", "Mon", "running", "paused". */
  short: string;
}

/** The Next run cell (design "Next/last"). `band` gives the forecast band of a planned hour. */
export function nextCell(f: JobFacts, state: JobState, w: WordsInput & { store: TaskStore; band: (ms: number) => Band | null }): NextCell {
  const { job, next } = f;
  const { fmt } = w;
  const cell = (short: string, text: string, sub: string | null = null, band: Band | null = null): NextCell => ({ text, sub, band, short });
  switch (state) {
    case "corrupt":
    case "removed":
      return cell("none", "none");
    case "ended":
      return cell("ended", "ended");
    case "paused":
    case "paused_itself":
      return cell("paused", "none while paused");
    case "held_by_limit":
      return cell("held", `after ${fmt.when(f.deferredUntil!)}`);
    case "late":
      return cell("waiting", w.wait ?? "next chance");
    case "running": {
      if (next!.status === "submitted") return cell("in a batch", "in a provider batch", next!.deadline ? `by ${shortWhen(fmt, Date.parse(next!.deadline))}` : null);
      const since = startedAt(w.store, next!);
      return since ? cell("running", `running since ${fmt.time(since)}`, durationText(w.nowMs - Date.parse(since))) : cell("running", "running now");
    }
    case "retry_planned": {
      const at = next!.scheduledFor ?? next!.notBefore;
      return cell("retry", at ? `retry ${shortWhen(fmt, Date.parse(at))}` : "retry");
    }
    default: {
      if (!next) return cell("none", "not planned yet");
      if (w.wait) return cell("waiting", w.wait);
      const up = upcoming(f, fmt, w.nowMs);
      if (!up) return cell("none", "not planned yet", PICKED);
      return cell(up.short, up.text, up.planned === null ? PICKED : null, up.planned === null ? null : w.band(up.planned));
    }
  }
}

const PICKED = "hour picked when the forecast covers it";

/**
 * When the next waiting run runs: `text` in the Next run cell's words,
 * `line` in the menu line's. Its planned hour; else "~Mon 07:00" (every few
 * hours, by its deadline); else its window, one zone for the whole text, the
 * job's, with the zone's note when it is not the caller's: the cell says
 * "Mon, 05:00–07:00" and the line the window's start, "Mon 05:00" (design
 * "Jobs ▸"); once the window has begun (one that crosses midnight too) both
 * say "now until 06:00", the end's day when it is not today; else
 * "by Mon 23:59". Null without a waiting run or a time.
 */
function upcoming(f: JobFacts, fmt: Formatter, nowMs: number): { text: string; line: string; short: string; planned: number | null; inside: boolean } | null {
  const { job, next } = f;
  if (!next) return null;
  const say = (text: string, short: string, line = text, inside = false) => ({ text, line, short, planned: null, inside });
  const planned = pickedHour(next);
  if (Number.isFinite(planned)) return { text: shortWhen(fmt, planned), line: shortWhen(fmt, planned), short: oneLineWhen(fmt, planned), planned, inside: false };
  const deadline = Date.parse(next.deadline ?? "");
  if (job.cadence.kind === "hours" && Number.isFinite(deadline)) return say(`~${shortWhen(fmt, deadline)}`, oneLineWhen(fmt, deadline));
  const earliest = Date.parse(next.notBefore ?? next.enqueuedAt);
  if (job.window && Number.isFinite(earliest)) {
    const local = new Formatter(zoneOf(job.timeZone), new Date(nowMs));
    if (earliest <= nowMs && Number.isFinite(deadline) && nowMs < deadline) {
      const until = `now until ${local.when(deadline)}${zoneNote(job, fmt, deadline)}`;
      return say(until, "now", until, true);
    }
    const note = zoneNote(job, fmt, earliest);
    return say(`${local.day(earliest)}, ${job.window.start}–${job.window.end}${note}`, oneLineWhen(local, earliest, true), `${local.when(earliest)}${note}`);
  }
  return Number.isFinite(deadline) ? say(`by ${shortWhen(fmt, deadline)}`, oneLineWhen(fmt, deadline, true)) : null;
}

/**
 * A waiting run's planned hour, or NaN while it waits for the forecast:
 * core plans a new occurrence at its earliest start plus a minute with no
 * estimate ("unplanned") until the forecast covers its window.
 */
function pickedHour(r: TaskRecord<unknown>): number {
  if (r.notBefore !== undefined && r.estimatedCarbonGCo2 === undefined && r.scheduledFor !== r.notBefore) return Number.NaN;
  return Date.parse(r.scheduledFor ?? "");
}

/**
 * A time in a one-line row's 66 px column (design.md "Sizes": it holds "Sun
 * 03:00"): `15:00` today, `Sun 08:00` within the week, `Mon 14` beyond;
 * `dayOnly` gives the day alone (`today`, `Mon`) for a run whose hour is not
 * picked yet.
 */
function oneLineWhen(fmt: Formatter, ms: number, dayOnly = false): string {
  const offset = fmt.dayOffset(ms);
  const [weekday, day] = fmt.date(ms).split(" ");
  if (offset === 0) return dayOnly ? "today" : fmt.time(ms);
  if (offset > 0 && offset < 7) return dayOnly ? weekday! : `${weekday} ${fmt.time(ms)}`;
  return `${weekday} ${day}`;
}

/**
 * A job's planned next run in its one line (design "Jobs ▸": "next 02:00",
 * "next Mon 05:00"): the time alone within the next 24 hours, else as
 * `shortWhen` ("Mon 05:00", "Mon 14 Dec 05:00").
 */
export function nextWhen(fmt: Formatter, ms: number, nowMs: number): string {
  return ms >= nowMs && ms - nowMs < 24 * 3_600_000 ? fmt.time(ms) : shortWhen(fmt, ms);
}

/**
 * A job's last run in its one line (design "Jobs ▸": "next 02:00 · last ok
 * 03:00", "next Mon 03:00 · last ok Thu"): the time today, the weekday within
 * the past six days, else the short date (`3 Dec`).
 */
export function lastWhen(fmt: Formatter, ms: number): string {
  const offset = fmt.dayOffset(ms);
  if (offset === 0) return fmt.time(ms);
  if (offset < 0 && offset > -7) return fmt.date(ms).split(" ")[0]!;
  return fmt.shortDate(ms);
}

/** The Last run cell: "ok today 05:02 · 2.1 g", "failed today 05:12", or "no runs yet". */
function lastCell(last: TaskRecord<unknown> | undefined, fmt: Formatter): { text: string; tone: "danger" | "muted" | null } {
  const outcome = last ? runOutcome(last) : undefined;
  if (!last || !outcome) return { text: "no runs yet", tone: "muted" };
  const at = last.completedAt ? ` ${pastWhen(fmt, last.completedAt)}` : "";
  const g = runGrams(last);
  return { text: `${outcome}${isLate(last) ? ", late" : ""}${at}${outcome === "ok" && g !== null ? ` · ${gramsText(g)}` : ""}`, tone: outcome === "failed" ? "danger" : null };
}

/** The Mac menu's and the extension's one line for a job (design "Jobs ▸"): "2 runs failed · next Mon 05:00", "paused after 3 failures". */
export function statusLine(f: JobFacts, state: JobState, w: WordsInput & { started?: string | null }): string {
  const { job, next } = f;
  const { fmt } = w;
  // A run not planned yet names its window's start, never its deadline as its hour.
  const up = next && (next.status === "queued" || next.status === "scheduled") ? upcoming(f, fmt, w.nowMs) : null;
  const nextPart = up ? (up.inside ? up.line : `next ${up.planned !== null ? nextWhen(fmt, up.planned, w.nowMs) : up.line}`) : null;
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
      return w.wait ?? "waits for the next chance";
    default: {
      const last = w.last && runOutcome(w.last) && w.last.completedAt ? `last ${runOutcome(w.last)} ${lastWhen(fmt, Date.parse(w.last.completedAt))}` : null;
      return [w.wait ?? nextPart ?? "not planned yet", last].filter(Boolean).join(" · ");
    }
  }
}

/** The status's Start it (`kind: "start"`), with the status's state. */
export interface StartFix {
  kind: "start";
  label: string;
  state: { allowed: boolean; reason?: string };
}

/** The status's Start it, the same fix and state the status answers, or null when this server cannot start the background service. */
export function startFixOf(ctx: Pick<ApiContext, "dispatcher">, readiness: Readiness | undefined): StartFix | null {
  if (!ctx.dispatcher) return null;
  const child = ctx.dispatcher.state(readiness?.ticker)?.ui_child;
  return { kind: "start", label: "Start it", state: child?.alive ? { allowed: false, reason: "Started from this page; it runs now." } : { allowed: true } };
}

/**
 * The toast after Run now (design toasts) `{text, fix}`, or null when Run
 * now is not allowed. With the background service off it says the run will
 * wait and `fix` is the status's Start it (null when this server cannot
 * start it); the planned run it names is the one the Next run cell shows.
 */
export function runNowToast(f: JobFacts, states: ActionStates, w: WordsInput): { text: string; fix: StartFix | null } | null {
  if (states.run_now?.allowed !== true) return null;
  const title = plainText(f.job.title);
  if (w.serviceOff) return { text: `“${title}” will run once more, but tasks cannot run: the background service is off.`, fix: w.startFix ?? null };
  const planned = f.next && f.next.taskId === f.job.pendingTaskId && (f.next.status === "scheduled" || f.next.status === "queued") ? upcoming(f, w.fmt, w.nowMs) : null;
  return { text: `“${title}” runs once more within 5 minutes.${planned && !planned.inside ? ` Its planned run ${planned.line} stays.` : ""}`, fix: null };
}

/**
 * The one act a dense row shows (mockup `jobs-many`): Resume on a paused
 * job, Remove on an ended or broken one, Pause on a job that needs you or
 * runs, else Run now; every act is still in the row's menu.
 */
function denseAct(state: JobState, states: ActionStates): string | null {
  const key =
    state === "paused" || state === "paused_itself"
      ? "resume"
      : state === "ended" || state === "corrupt"
        ? "remove"
        : GROUP_OF[state] === "needs_you" || state === "running"
          ? "pause"
          : "run_now";
  return key in states ? key : null;
}

/** The job action states for this caller by the rule's facts; `withRemove` false leaves Remove (and its count) out. */
export function actionStatesOf(f: JobFacts, store: TaskStore, canAuthor: boolean, w: WordsInput, withRemove = true): ActionStates {
  const states = jobStatesOfFacts(f, store, canAuthor && withRemove, new Date(w.nowMs), w.fmt);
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
  key: SortKey;
}

/**
 * Where a job sits in its group: under Needs you first by what needs you, in
 * the order of the design's lines (a failing job, one that paused itself, a
 * missing secret, the Claude limit, then a template that does not parse);
 * then by next run, title and id.
 */
interface SortKey {
  rank: number;
  at: number;
  title: string;
  id: string;
}

const NEED_RANK: Partial<Record<JobState, number>> = { failing: 0, paused_itself: 1, secret_missing: 2, held_by_limit: 3, corrupt: 4 };

/** -1, 0 or 1 by Unicode code point, the same in every locale. */
function byCodePoint(a: string, b: string): number {
  if (a === b) return 0;
  const x = [...a];
  const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return x.length < y.length ? -1 : x.length > y.length ? 1 : 0;
}

function compareKeys(a: SortKey, b: SortKey): number {
  return a.rank - b.rank || (a.at === b.at ? 0 : a.at < b.at ? -1 : 1) || byCodePoint(a.title, b.title) || byCodePoint(a.id, b.id);
}

function byKey(a: Classified, b: Classified): number {
  return compareKeys(a.key, b.key);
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
  startFix: StartFix | null;
  secrets: SecretNames;
  band: (ms: number) => Band | null;
  waits: RunWaits;
  canAuthor: boolean;
}

const GROUP_RE = /^(needs_you|running|planned|paused|ended|paused_and_ended)$/;

async function build(ctx: ApiContext, params: URLSearchParams): Promise<Build> {
  const now = ctx.now?.() ?? new Date();
  const fmt = formatterFor(params, now);
  const version = ctx.store.ledgerChangeCount();
  const jobs = ctx.store.listJobs({ status: [...LISTED_JOB_STATUSES] });
  const secrets = secretNamesOf(ctx, jobs);
  const facts = jobFacts(ctx.store, jobs, secrets, now);
  const nowMs = now.getTime();
  const all = facts.map((f) => {
    const state = jobState(f, nowMs);
    return { f, state, group: GROUP_OF[state], key: { rank: NEED_RANK[state] ?? 0, at: nextRunKey(f), title: f.job.title, id: f.job.jobId } };
  });
  all.sort(byKey);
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
    startFix: serviceOff(readiness) ? startFixOf(ctx, readiness) : null,
    secrets,
    band: await bandLookup(ctx),
    waits: dueRunWaits(ctx.runs ?? ctx.store, nextRuns(facts), now),
    canAuthor: ctx.canAuthorJobs !== false,
  };
}

/** The rows of `items`, with the reads only shown rows need: last runs (one read), an ended job's run count, a running run's start. */
function rowsOf(b: Build, items: readonly Classified[]): Record<string, unknown>[] {
  const store = b.ctx.store;
  const lastIds = items.map((c) => c.f.job.lastTaskId).filter((id): id is string => typeof id === "string");
  const lasts = new Map(getMany(store, lastIds).map((r) => [r.taskId, r]));
  const nowMs = b.now.getTime();
  return items.map(({ f, state, group }) => {
    const job = f.job;
    const last = job.lastTaskId ? lasts.get(job.lastTaskId) : undefined;
    // The pane's count of the job's runs (one occurrence each, retries in it).
    const runs = state === "ended" ? jobRunTotals(store, job.jobId).count : undefined;
    const w: WordsInput = {
      fmt: b.fmt,
      nowMs,
      serviceOff: b.serviceOff,
      last: last && runOutcome(last) ? last : undefined,
      runs,
      secretsGuarded: b.secrets.guarded,
      startFix: b.startFix,
      ...nextRunWait(b.waits, f),
    };
    const states = actionStatesOf(f, store, b.canAuthor, w, state === "ended" || state === "corrupt");
    return {
      job_id: job.jobId,
      title: plainText(job.title),
      state,
      group,
      runs: runsText(job),
      schedule: scheduleText(job, b.fmt, nowMs),
      schedule_short: scheduleText(job, b.fmt, nowMs, true),
      // An ended job's "0 runs left" says what its line says.
      badge: state === "ended" ? null : runsLeftText(job),
      about: aboutLine(f, state, w),
      line: problemLine(f, state, w),
      short: shortState(state, job),
      next: nextCell(f, state, { ...w, store, band: b.band }),
      last: lastCell(w.last, b.fmt),
      action_states: states,
      act: b.dense ? denseAct(state, states) : null,
      run_now_toast: runNowToast(f, states, w),
    };
  });
}

/** A cursor: the sort key of the last row shown, so a page starts after it even when the order changed since. */
function encodeCursor(k: SortKey): string {
  const at = Number.isFinite(k.at) ? k.at : k.at > 0 ? "max" : "min";
  return Buffer.from(JSON.stringify([k.rank, at, k.title, k.id])).toString("base64url");
}

/** The key in a cursor, null for none, undefined for a cursor that is not one. */
function decodeCursor(raw: string | null): SortKey | null | undefined {
  if (raw === null || raw === "") return null;
  if (raw.length > 2000) return undefined;
  try {
    const v = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (!Array.isArray(v) || v.length !== 4) return undefined;
    const [rank, at, title, id] = v as unknown[];
    const ms = at === "max" ? Number.POSITIVE_INFINITY : at === "min" ? Number.NEGATIVE_INFINITY : at;
    if (!Number.isSafeInteger(rank) || typeof ms !== "number" || Number.isNaN(ms) || typeof title !== "string" || typeof id !== "string") return undefined;
    return { rank: rank as number, at: ms, title, id };
  } catch {
    return undefined;
  }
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

/** One page of a group's rows after `after` (the key of the last row shown), and the cursor of the next page. */
function page(b: Build, id: string, after: SortKey | null): { rows: Record<string, unknown>[]; more: { label: string; cursor: string } | null } {
  const members = b.shown.filter(inGroup(id)).filter((c) => !after || compareKeys(c.key, after) > 0);
  const slice = members.slice(0, JOBS.page);
  const rest = members.length - slice.length;
  const last = slice[slice.length - 1];
  return { rows: rowsOf(b, slice), more: rest > 0 && last ? { label: `Show ${countText(Math.min(rest, JOBS.page))} more`, cursor: encodeCursor(last.key) } : null };
}

/**
 * `GET /api/view/jobs[?tz=&q=&state=]`: the Jobs list; `?group=<id>[&cursor=<c>]`
 * one page of a group, after the row the cursor names (the Agenda's paging, #364). `state` keeps one group (the dense list's state buttons).
 */
export async function jobsView(ctx: ApiContext, params: URLSearchParams): Promise<ApiResponse> {
  const groupParam = params.get("group");
  if (groupParam !== null && !GROUP_RE.test(groupParam)) return { status: 400, body: { error: "unknown group" } };
  const stateParam = params.get("state");
  if (stateParam !== null && stateParam !== "all" && !GROUP_ORDER.includes(stateParam as JobGroup)) return { status: 400, body: { error: "unknown state" } };
  const cursor = decodeCursor(params.get("cursor"));
  if (cursor === undefined) return { status: 400, body: { error: "bad cursor" } };
  const b = await build(ctx, params);
  if (groupParam !== null) return { status: 200, body: { version: b.version, tz: b.fmt.zone, group: groupParam, ...page(b, groupParam, cursor) } };

  const total = jobsTotal(b.all.map((c) => c.f.job));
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
      const body = open ? page(b, id, null) : { rows: [], more: null };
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
      // A state button whose list is empty says so; without it the list would be blank.
      none_line: total > 0 && selected !== null && groups.length === 0 ? WORDS.jobs.noneIn[selected as JobGroup] : null,
      empty:
        total === 0
          ? {
              title: "No jobs yet.",
              text: "A job runs a prompt or a command again and again, every day or week, each time at the cleanest hour of its window.",
              new_job: b.canAuthor ? WORDS.acts.newJob : null,
              templates: b.canAuthor ? JOB_TEMPLATES.map(({ id, title, line, fields }) => ({ id, title, line, kind: fields.runner })) : [],
              ask: JOB_TEMPLATES_ASK,
            }
          : null,
    },
  };
}

// `/api/jobs?states=1` ─────────────────────────────────────────────────

/**
 * What `states=1` adds to a `/api/jobs` answer: `action_states`, then
 * `group` and `status_line`, the Mac menu's and the extension's line for the
 * job by the same rule as the Jobs list. The page server hands this to the
 * jobs routes; without `states=1` the answer stays as it was. What the
 * jobs of the answer need is read at once: their live runs and Claude-limit
 * events, their last runs and the starts of the running ones, one grouped
 * read each, not one per job. Remove's counts stay one read per job.
 */
export function jobRouteStates(ctx: JobsContext, params: URLSearchParams, jobs: readonly JobRecord[], asks = false): ((job: JobRecord, view: JobView) => JobView) | undefined {
  if (params.get("states") !== "1") return undefined;
  const now = ctx.now?.() ?? new Date();
  const fmt = formatterFor(params, now);
  const store = ctx.store;
  const noSecrets: SecretNames = { names: new Set(), guarded: null };
  const facts = new Map(jobFacts(store, jobs, noSecrets, now).map((f) => [f.job.jobId, f]));
  const lasts = new Map(getMany(store, jobs.flatMap((j) => (j.lastTaskId ? [j.lastTaskId] : []))).map((r) => [r.taskId, r]));
  const running = [...facts.values()].flatMap((f) => (f.next?.status === "running" ? [f.next.taskId] : []));
  const dispatched = listTaskEventsOf(store, running, ["dispatched"]);
  const waits = dueRunWaits(ctx.runs ?? store, nextRuns(facts.values()), now);
  return (job, view) => {
    const next = view.next_run as { deferred_until?: string | null } | null;
    const known = facts.get(job.jobId) ?? jobFacts(store, [job], noSecrets, now)[0]!;
    // The answer's own words for the Claude limit and the missing secrets: one source with its other fields.
    const f: JobFacts = { ...known, deferredUntil: next?.deferred_until ?? null, missing: view.missing_secrets as string[] };
    const state = jobState(f, now.getTime());
    const lastRun = job.lastTaskId ? lasts.get(job.lastTaskId) : undefined;
    const started = f.next ? (dispatched.get(f.next.taskId)?.at(-1)?.at ?? null) : null;
    const line = statusLine(f, state, { fmt, nowMs: now.getTime(), serviceOff: false, last: lastRun && runOutcome(lastRun) ? lastRun : undefined, started, ...nextRunWait(waits, f) });
    const states = jobStatesOfFacts(f, store, ctx.canAuthorJobs !== false, now, fmt);
    // The extension's line names no secret.
    const shown = asks && state === "secret_missing" ? "a secret is not set" : line;
    return { ...view, action_states: asks ? askedJobStates(job, states) : states, group: GROUP_OF[state], status_line: shown };
  };
}

/** {@link jobRouteStates} for the extension's popup: it asks before a job's Run now (design.md "Extension"). */
export const askedJobRouteStates = (ctx: JobsContext, params: URLSearchParams, jobs: readonly JobRecord[]) => jobRouteStates(ctx, params, jobs, true);

// The Mac menu's Jobs submenu ──────────────────────────────────────────────

/** The groups the Mac menu lists, in its order; an ended job is only on the page. */
const MENU_GROUPS: readonly JobGroup[] = ["needs_you", "running", "planned", "paused"];

/** One job of the Mac menu's Jobs submenu: the Jobs list's line, its states for a caller that asks first, and its last run. */
export interface MenuJob {
  job_id: string;
  title: string;
  group: JobGroup;
  line: string;
  states: ActionStates;
  last: string;
}

/**
 * The jobs of the Mac menu (`GET /api/view/menu`): Needs you first, then the
 * running and planned jobs, then the paused ones, each in the Jobs list's
 * order, at most `max`; `total` counts every job, as the list's head does.
 */
export async function menuJobs(ctx: ApiContext, params: URLSearchParams, max: number): Promise<{ total: number; canAuthor: boolean; jobs: MenuJob[] }> {
  const b = await build(ctx, params);
  const items = MENU_GROUPS.flatMap((g) => b.all.filter((c) => c.group === g)).slice(0, max);
  const store = b.ctx.store;
  const lasts = new Map(getMany(store, items.flatMap((c) => (c.f.job.lastTaskId ? [c.f.job.lastTaskId] : []))).map((r) => [r.taskId, r]));
  const running = items.flatMap((c) => (c.f.next?.status === "running" ? [c.f.next.taskId] : []));
  const dispatched = listTaskEventsOf(store, running, ["dispatched"]);
  const nowMs = b.now.getTime();
  const jobs = items.map(({ f, state, group }) => {
    const job = f.job;
    const lastRun = job.lastTaskId ? lasts.get(job.lastTaskId) : undefined;
    const last = lastRun && runOutcome(lastRun) ? lastRun : undefined;
    const started = f.next ? (dispatched.get(f.next.taskId)?.at(-1)?.at ?? null) : null;
    const w: WordsInput = { fmt: b.fmt, nowMs, serviceOff: b.serviceOff, last, secretsGuarded: b.secrets.guarded, startFix: b.startFix, ...nextRunWait(b.waits, f) };
    const states = askedJobStates(job, actionStatesOf(f, store, b.canAuthor, w, false));
    return { job_id: job.jobId, title: plainText(job.title), group, line: statusLine(f, state, { ...w, started }), states, last: lastCell(last, b.fmt).text };
  });
  return { total: jobsTotal(b.all.map((c) => c.f.job)), canAuthor: b.canAuthor, jobs };
}
