/**
 * The job pane (redesign U25): `GET /api/view/job/<id>` answers one job:
 * its state and problem line, its schedule in one sentence, its facts, its
 * action states, and its runs, newest first, with the count and the grams of
 * all of them; `?cursor=<c>` answers the next older page.
 *
 * Reads: the job, its live runs, its last run, one page of runs in index
 * order (a run is one occurrence; its retries are its note, read by id in
 * one read), and one count with the grams. A command job's
 * command line is the user's text and may hold a secret: only a caller that
 * may edit jobs gets it, cut to {@link JOB_PANE.textMax} characters.
 */

import { dueRunWaits, getMany, type JobRecord, jobRunTotals, listJobRuns, MAX_RETRIES, runOutcome, runPreview, taskProvider, type TaskRecord } from "@tidegap/core";

import type { ApiContext, ApiResponse } from "../api.js";
import { isLate, runGrams } from "../jobs-api.js";
import { failureSentence, plainText } from "./failures.js";
import { readinessOrNone, serviceOff } from "./needs-you.js";
import { clipEnd, shortWhen } from "./rows.js";
import { groupOf, guaranteeSentence, jobFacts, jobState, scheduleText, secretNamesOf } from "./job-rules.js";
import { actionStatesOf, bandLookup, nextCell, nextRuns, nextRunWait, pastWhen, problemLine, runNowToast, runsText, startFixOf, stderrTail, type WordsInput } from "./jobs.js";
import { countText, formatterFor, gramsText, machine, WORDS, type Formatter } from "./words.js";

export const JOB_PANE = {
  /** Finished runs per page. */
  page: 20,
  /** Longest prompt or command the pane returns, in characters. */
  textMax: 4000,
  /** Longest "what it said" line, in characters. */
  saidMax: 160,
} as const;

/** What a job runs, in the form's words (design "Labels": Runs). */
const KIND_WORDS = { prompt: "A prompt", command: "A command", summary: "A command, then a summary" } as const;

const NOTIFY_WORDS: Readonly<Record<string, string>> = { every_run: WORDS.form.everyRun, failures: WORDS.form.onlyFailures, summary: WORDS.form.onlySummary };

interface Cursor {
  at: string;
  id: string;
}

function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify([c.at, c.id])).toString("base64url");
}

function decodeCursor(raw: string | null): Cursor | null | undefined {
  if (raw === null) return null;
  try {
    const v = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === "string" && typeof v[1] === "string") return { at: v[0], id: v[1] };
  } catch {
    // Not a cursor.
  }
  return undefined;
}

/** The id of a run's retry: `~5` → `~5r`, `~5r` → `~5r2`, `~5r2` → `~5r3`, `~5x` → `~5xr`. */
export function retryIdOf(taskId: string): string | null {
  const m = /^(.*~\d+x?)(r(\d*))?$/.exec(taskId);
  if (!m) return null;
  if (!m[2]) return `${m[1]}r`;
  return `${m[1]}r${m[3] ? Number(m[3]) + 1 : 2}`;
}

/** The time of `at`, with its day when that is not the day of `ref` (the run the line sits under). */
function timeBeside(fmt: Formatter, at: string, ref: string): string {
  const ms = Date.parse(at);
  return fmt.dayOffset(ms) === fmt.dayOffset(Date.parse(ref)) ? fmt.time(ms) : pastWhen(fmt, ms);
}

/** The ids of every retry a run may have: `~5r`, `~5r2`, ... up to core's most retries. */
function retryIdsOf(taskId: string): string[] {
  const ids: string[] = [];
  for (let id = retryIdOf(taskId); id && ids.length < MAX_RETRIES; id = retryIdOf(id)) ids.push(id);
  return ids;
}

/** The line under a run: its retries in one ("retried 02:30 ✓", "retried 2 times, 03:00, failed again"), or a late run's line. */
function runNote(run: TaskRecord<unknown>, attempts: readonly TaskRecord<unknown>[], fmt: Formatter): string | null {
  const ref = run.completedAt ?? run.enqueuedAt;
  const retry = attempts[attempts.length - 1];
  if (run.status === "failed" && retry) {
    const times = attempts.length > 1 ? `${countText(attempts.length)} times, ` : "";
    if (retry.status === "completed") return `retried ${times}${retry.completedAt ? `${timeBeside(fmt, retry.completedAt, ref)} ` : ""}✓`;
    if (retry.status === "failed") return `retried ${times}${retry.completedAt ? `${timeBeside(fmt, retry.completedAt, ref)}, ` : ""}failed again`;
    if (retry.status === "cancelled") return "its retry was cancelled";
    const at = retry.scheduledFor ?? retry.notBefore;
    return retry.status === "running" || retry.status === "submitted" ? "its retry runs now" : `retry planned${at ? ` ${shortWhen(fmt, Date.parse(at))}` : ""}`;
  }
  if (isLate(run) && run.deadline) return `Ran late: it finished after its deadline, ${timeBeside(fmt, run.deadline, ref)}.`;
  return null;
}

/**
 * What a run that failed for good says: the failure's plain sentence, with
 * what a command printed last (mockup `job-history`: `The command stopped
 * with exit code 2: “report.csv: no such file”.`).
 */
function failedSaid(failed: TaskRecord<unknown>): string {
  const sentence = failureSentence(failed.error, taskProvider(failed));
  const last = stderrTail(failed.error);
  return clipEnd(last ? `${sentence.replace(/\.$/, "")}: “${plainText(last)}”.` : sentence, JOB_PANE.saidMax);
}

/**
 * One run as the pane lists it: one occurrence of the job, its retries as
 * its note. Its time is its finish, in the day words of the Last run cell;
 * its grams are those of every attempt; what it said is its last answer,
 * or, when no attempt answered, why the last one failed.
 */
function runItem(run: TaskRecord<unknown>, attempts: readonly TaskRecord<unknown>[], fmt: Formatter): Record<string, unknown> {
  const outcome = runOutcome(run);
  const grams = [run, ...attempts].map(runGrams).filter((g): g is number => g !== null);
  const answered = [...attempts].reverse().find((a) => a.status === "completed") ?? run;
  const lastFailed = answered === run && outcome === "failed" ? ([...attempts].reverse().find((a) => a.status === "failed") ?? run) : null;
  const said = lastFailed ? null : runPreview(answered, 400)?.split("\n").find((l) => l.trim() !== "");
  return {
    task_id: run.taskId,
    outcome: outcome === "ok" ? (isLate(run) ? "ok, late" : "ok") : outcome === "failed" ? "failed" : "cancelled",
    tone: outcome === "failed" ? "danger" : outcome === "ok" ? "ok" : "muted",
    when: pastWhen(fmt, run.completedAt ?? run.enqueuedAt),
    grams: grams.length > 0 ? gramsText(grams.reduce((a, b) => a + b, 0)) : null,
    receipt: run.receipt !== undefined,
    // In quotes, its own full stop kept (mockup `job-history`).
    said: lastFailed ? failedSaid(lastFailed) : said ? `“${clipEnd(plainText(said), JOB_PANE.saidMax)}”` : null,
    note: runNote(run, attempts, fmt),
  };
}

/** One page of runs, older than `before`, with what is left after it: the page's rows, their retries (one read), and one count. */
function runsPage(ctx: ApiContext, job: JobRecord, before: Cursor | null, fmt: Formatter) {
  const runs = listJobRuns(ctx.store, job.jobId, { before: before ?? undefined, limit: JOB_PANE.page });
  const failed = runs.filter((r) => r.status === "failed");
  const retries = new Map(getMany(ctx.store, failed.flatMap((r) => retryIdsOf(r.taskId))).map((r) => [r.taskId, r]));
  const lastRun = runs[runs.length - 1];
  const after = lastRun?.completedAt ? { at: lastRun.completedAt, id: lastRun.taskId } : null;
  const older = after && runs.length === JOB_PANE.page ? jobRunTotals(ctx.store, job.jobId, { before: after }).count : 0;
  return {
    items: runs.map((r) => runItem(r, r.status === "failed" ? retryIdsOf(r.taskId).flatMap((id) => retries.get(id) ?? []) : [], fmt)),
    more:
      older > 0
        ? { label: `Show ${countText(Math.min(older, JOB_PANE.page))} older`, line: `${countText(older)} older ${older === 1 ? "run" : "runs"}`, cursor: encodeCursor(after!) }
        : null,
  };
}

/** `text` cut to `max` characters with `…`, its lines kept. */
function cutText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** `GET /api/view/job/<id>[?tz=&cursor=]`: the job pane, or one older page of its runs. */
export async function jobPaneView(ctx: ApiContext, jobId: string, params: URLSearchParams): Promise<ApiResponse> {
  const cursor = decodeCursor(params.get("cursor"));
  if (cursor === undefined) return { status: 400, body: { error: "bad cursor" } };
  const job = ctx.store.getJob(jobId);
  if (!job) return { status: 404, body: { error: "job not found", text: "This job does not exist any more." } };
  const now = ctx.now?.() ?? new Date();
  const fmt = formatterFor(params, now);
  const version = ctx.store.ledgerChangeCount();
  if (cursor) return { status: 200, body: { version, tz: fmt.zone, job_id: job.jobId, runs: runsPage(ctx, job, cursor, fmt) } };

  const nowMs = now.getTime();
  const secrets = secretNamesOf(ctx, [job]);
  const [f] = jobFacts(ctx.store, [job], secrets, now);
  const state = jobState(f!, nowMs);
  const lastRow = job.lastTaskId ? ctx.store.get(job.lastTaskId) : undefined;
  const totals = jobRunTotals(ctx.store, job.jobId);
  const readiness = await readinessOrNone(ctx);
  const off = serviceOff(readiness);
  const w: WordsInput = {
    fmt,
    nowMs,
    serviceOff: off,
    last: lastRow && runOutcome(lastRow) ? lastRow : undefined,
    runs: totals.count,
    secretsGuarded: secrets.guarded,
    startFix: off ? startFixOf(ctx, readiness) : null,
    ...nextRunWait(dueRunWaits(ctx.runs ?? ctx.store, nextRuns([f!]), now), f!),
  };
  const author = ctx.canAuthorJobs !== false;
  const states = job.status === "removed" ? {} : actionStatesOf(f!, ctx.store, author, w);
  const next = nextCell(f!, state, { ...w, store: ctx.store, band: await bandLookup(ctx) });
  const live = f!.next;
  const t = job.template;
  const prompt = t.runner === "prompt" ? t.prompt : t.summarize?.prompt;
  const facts = [
    { label: WORDS.jobs.repeats, value: scheduleText(job, fmt, nowMs) },
    { label: WORDS.jobs.nextRun, value: next.sub ? `${next.text} · ${next.sub}` : next.text },
    { label: WORDS.pane.runsOn, value: runsText(job) },
    { label: WORDS.form.folder, value: plainText(t.cwd ?? "~") },
    { label: WORDS.form.tellMe, value: NOTIFY_WORDS[job.notify] ?? job.notify },
  ];
  const empty =
    totals.count > 0
      ? null
      : live && (live.status === "scheduled" || live.status === "queued")
        ? `No runs yet. The first run is planned ${next.text}.`
        : "No runs yet.";
  return {
    status: 200,
    body: {
      version,
      tz: fmt.zone,
      job_id: job.jobId,
      title: plainText(job.title),
      state,
      group: groupOf(state),
      line: problemLine(f!, state, w),
      guarantee: guaranteeSentence({ cadence: job.cadence, window: job.window, timeZone: job.timeZone }, fmt, nowMs),
      // The head's line under the title (mockup `job-history`): the schedule, then what runs.
      summary: `${scheduleText(job, fmt, nowMs)}, at the cleanest hour · ${KIND_WORDS[t.runner === "prompt" ? "prompt" : t.summarize ? "summary" : "command"]}`,
      facts,
      prompt: prompt ? clipEnd(plainText(prompt, { multiline: true }), JOB_PANE.textMax) : null,
      // The user's command line may hold a secret: only for a caller that may edit jobs, as text, cut.
      command:
        t.runner === "command" && author
          ? { text: cutText(plainText(t.command, { multiline: true }), JOB_PANE.textMax), note: `It runs on this ${machine()} as you, through the shell.` }
          : null,
      action_states: states,
      run_now_toast: runNowToast(f!, states, w),
      runs: {
        title: totals.count === 0 ? WORDS.pane.runs : `${WORDS.pane.runs} · ${countText(totals.count)}`,
        // The grams of every run, at the title's right (mockup `job-history`).
        total: totals.grams > 0 ? `${gramsText(totals.grams)} CO₂e in all` : null,
        count: totals.count,
        live: live
          ? {
              task_id: live.taskId,
              label: live.status === "running" || live.status === "submitted" ? WORDS.states.running : WORDS.jobs.planned,
              // The runs' time column holds the short words (mockup `job-history`: `Sun 02:00`); what they leave out moves to the line beside.
              text: next.short,
              sub: next.short === next.text ? next.sub : [next.text, next.sub].filter(Boolean).join(" · "),
              band: next.band,
            }
          : null,
        empty,
        ...runsPage(ctx, job, null, fmt),
      },
    },
  };
}
