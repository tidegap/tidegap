/**
 * `GET /api/summary` (native clients KTD5): the one answer a compact client
 * renders. Queue counts, unread count, the next run, the next clean grid
 * window and, with `since`, the tasks finished after that cursor. The clean
 * window rule lives here once, so the extension badge and the Mac menu bar
 * show the same numbers.
 */

import { COMPLETED_SINCE_SLACK_MS, firstErrorLine, getMany, listTaskTimes, taskActions, taskProvider, type TaskRecord, type TaskStatus, type TaskStore, type TaskTimes } from "@tidegap/core";

import { taskSummary } from "../commands/queue.js";

/** One forecast hour, as `/api/forecast` returns it. */
export interface ForecastPoint {
  /** ISO start of the hour. */
  t: string;
  g: number;
  band: string;
}

export interface CleanWindow {
  start: string;
  end: string;
  /** `very_clean` when every hour is very clean, else `clean` (or the fallback hour's band). */
  band: string;
  /** Lowest intensity in the window, gCO2e/kWh. */
  g: number;
  /** True when the window contains now. */
  now: boolean;
  /** True when no hour is clean: the window is the single cleanest hour. */
  fallback: boolean;
}

const HOUR_MS = 3_600_000;
const CLEAN_BANDS = new Set(["very_clean", "clean"]);
/** Most finished tasks one summary lists. */
export const SUMMARY_FINISHED_MAX = 20;
export const ACTIVE_STATUSES = ["queued", "scheduled", "running", "submitted"] as const satisfies readonly TaskStatus[];

/**
 * The first run of consecutive clean or very clean hours that ends after
 * `now`. Without one, the cleanest hour that ends after `now`, flagged
 * `fallback`. `null` when the forecast has no hour after `now`.
 */
export function nextCleanWindow(points: readonly ForecastPoint[], now: Date): CleanWindow | null {
  const t = now.getTime();
  const hours = points
    .map((p) => ({ ...p, start: Date.parse(p.t) }))
    .filter((p) => Number.isFinite(p.start))
    .sort((a, b) => a.start - b.start);
  const window = (run: typeof hours, fallback: boolean): CleanWindow => {
    const start = run[0]!.start;
    const end = run[run.length - 1]!.start + HOUR_MS;
    return {
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
      band: fallback ? run[0]!.band : run.every((h) => h.band === "very_clean") ? "very_clean" : "clean",
      g: Math.min(...run.map((h) => h.g)),
      now: start <= t && t < end,
      fallback,
    };
  };
  // Runs of consecutive clean hours; the first one that ends after now wins,
  // with the hours of it that already passed (so "now" shows the whole run).
  let run: typeof hours = [];
  for (const h of hours) {
    const prev = run[run.length - 1];
    if (CLEAN_BANDS.has(h.band) && (!prev || h.start === prev.start + HOUR_MS)) {
      run.push(h);
    } else {
      if (run.length > 0 && run[run.length - 1]!.start + HOUR_MS > t) return window(run, false);
      run = CLEAN_BANDS.has(h.band) ? [h] : [];
    }
  }
  if (run.length > 0 && run[run.length - 1]!.start + HOUR_MS > t) return window(run, false);
  const ahead = hours.filter((h) => h.start + HOUR_MS > t);
  if (ahead.length === 0) return null;
  const cleanest = ahead.reduce((best, h) => (h.g < best.g ? h : best));
  return window([cleanest], true);
}

export interface SummaryInput {
  store: TaskStore;
  region: string;
  now: Date;
  /** Forecast points, or `null` when the feed failed. */
  points: readonly ForecastPoint[] | null;
  since?: Date;
}

function brief(r: TaskRecord<unknown>): { task_id: string; title: string } {
  return { task_id: r.taskId, title: String(taskSummary(r).display_title) };
}

/**
 * How many of `times` (ascending) one summary lists: at most
 * SUMMARY_FINISHED_MAX, cut so that tasks sharing a `completed_at` are never
 * split across two polls (the next `since` is that instant, and `>` would
 * skip the rest). Only when more than the cap share the first instant does
 * the cut grow past the cap to take all of them.
 */
function capCut(times: readonly number[]): number {
  if (times.length <= SUMMARY_FINISHED_MAX) return times.length;
  let cut = SUMMARY_FINISHED_MAX;
  while (cut > 0 && times[cut] === times[cut - 1]) cut--;
  if (cut > 0) return cut;
  cut = SUMMARY_FINISHED_MAX;
  while (cut < times.length && times[cut] === times[cut - 1]) cut++;
  return cut;
}

/** The `completedSince` filter for a cursor, or none when the bound is not a valid date. */
function finishedBound(since: number): { completedSince?: string } {
  const bound = new Date(since - COMPLETED_SINCE_SLACK_MS);
  return Number.isFinite(bound.getTime()) ? { completedSince: bound.toISOString() } : {};
}

/**
 * The summary body (KTD5); the queued and scheduled rows with a planned time it
 * read for `next_run`, which the late rule reads again (redesign KTD4); and
 * the finished rows it lists.
 * Rows it does not return are read as their times only ({@link listTaskTimes});
 * whole rows only for `next_run` and `finished`, in the same read transaction,
 * so a commit by another process between the two reads is not seen.
 */
export function summaryParts(input: SummaryInput): { body: Record<string, unknown>; pending: TaskTimes[]; finished: TaskRecord<unknown>[] } {
  return input.store.snapshot(() => summaryReads(input));
}

function summaryReads(input: SummaryInput): ReturnType<typeof summaryParts> {
  const { store, now } = input;
  const generatedAt = now.toISOString();
  const byStatus = store.countByStatus({ status: [...ACTIVE_STATUSES] });
  const counts = Object.fromEntries(ACTIVE_STATUSES.map((s) => [s, byStatus[s] ?? 0])) as Record<
    (typeof ACTIVE_STATUSES)[number],
    number
  >;
  const active = ACTIVE_STATUSES.reduce((n, s) => n + counts[s], 0);
  // By planned time, stably (list order on a tie), each time parsed once.
  const upcoming = [...listTaskTimes(store, { status: "scheduled", planned: true }), ...listTaskTimes(store, { status: "queued", planned: true })]
    .flatMap((r) => {
      const at = r.scheduledFor ? Date.parse(r.scheduledFor) : NaN;
      return Number.isFinite(at) ? [{ r, at }] : [];
    })
    .sort((a, b) => a.at - b.at)
    .map((p) => p.r);
  const next = upcoming[0] && store.get(upcoming[0].taskId);
  const body: Record<string, unknown> = {
    generated_at: generatedAt,
    region: input.region,
    counts,
    active,
    unread: store.countUnread(),
    next_run: next ? { ...brief(next), scheduled_for: next.scheduledFor } : null,
    clean_window: input.points ? nextCleanWindow(input.points, now) : null,
    forecast_ok: input.points !== null,
  };
  if (input.since === undefined) return { body: { ...body, cursor: generatedAt }, pending: upcoming, finished: [] };
  const since = input.since.getTime();
  // Over the cap, take the oldest after `since`: the cursor stops at the
  // newest of those, so the next poll lists the rest and none is skipped.
  // One read per status keeps the 0.30.0 order of tied completions.
  const bound = finishedBound(since);
  const after = [...listTaskTimes(store, { status: "completed", ...bound }), ...listTaskTimes(store, { status: "failed", ...bound })]
    .map((r) => ({ id: r.taskId, at: Date.parse(r.completedAt ?? "") }))
    .filter((r) => r.at > since)
    .sort((a, b) => a.at - b.at);
  const finished = getMany(store, after.slice(0, capCut(after.map((r) => r.at))).reverse().map((r) => r.id));
  const full = {
    ...body,
    finished: finished.map((r) => {
      const error = r.status === "failed" ? firstErrorLine(r.error) : undefined;
      const retry = retryWithoutConfirm(r);
      return { ...brief(r), status: r.status, completed_at: r.completedAt, ...(error ? { error } : {}), ...(retry ? { retry: true } : {}) };
    }),
    // The server's own clock: clients never compare their clock with ours.
    // With nothing new, keep the caller's cursor so a task stamped just
    // before `generated_at` but written after it is still reported.
    cursor: finished[0]?.completedAt ?? input.since.toISOString(),
  };
  return { body: full, pending: upcoming, finished };
}

/**
 * The Mac app's failed-task notification offers Retry only for a task that can take one
 * without a confirm: a command task runs its command again, so the page shows it and asks first.
 */
export function retryWithoutConfirm(r: TaskRecord<unknown>): boolean {
  return r.status === "failed" && taskActions(r).retry && taskProvider(r) !== "command";
}
