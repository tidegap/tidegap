/**
 * "Needs you", the late rule and the badge (redesign KTD4), computed once on
 * the server for the page, the Mac menu bar and its tooltip, and the
 * extension badge.
 *
 * - Failed: unread failed tasks (opening or dismissing one marks it read).
 * - Late: a due queued or scheduled task the background service has not
 *   started. While the service is off, every due task is late at once
 *   ("tasks cannot run"). Otherwise a task is late once two checks passed
 *   after its due time without a start, so a task due "now" (Run now, Retry,
 *   a reply) is never late at once. The cause: a running task holds it, an
 *   earlier run of it has not stopped, the computer was asleep, or it did
 *   not start. A task that waits for a run slot is late only past its
 *   deadline. While the background service's
 *   line waits for a check (`checking`), time passed makes no task late.
 * - New results: unread completed tasks.
 *
 * The number on the badge counts failed and late tasks only; new results go
 * in the tooltip.
 */

import { firstErrorLine, listUnreadFailures, newestDispatch, runWaits, waitsForSlot, type Readiness, type ReadinessCode, type ReadinessProblem, type RunWaits, type TaskRecord, type TaskStore, type TaskTimes, TICKER_CODES } from "@tidegap/core";

import { taskSummary } from "../../commands/queue.js";
import { checkingLine } from "../../readiness.js";
import type { ApiContext, ApiResponse } from "../api.js";
import type { CleanWindow } from "../summary.js";
import { RUNNER_NAMES } from "../titles.js";
import { dueAt, jobsNeedYouCount } from "./job-rules.js";

/** The due rule lives with the jobs rule, which reads no other view module; its readers import it from here. */
export { dueAt };
import { countText, durationText, formatterFor, machine, updateLine, type Formatter, type UpdateFacts } from "./words.js";

/** Seconds between two checks when the readiness does not say: the background service's interval. */
const DEFAULT_CHECK_S = 300;
/** A late task waits this many checks after its due time. */
const LATE_AFTER_CHECKS = 2;
/** Problems that mean the background service does not run at all. */
const SERVICE_OFF: ReadonlySet<string> = new Set(TICKER_CODES.filter((c) => c !== "daemon_stale"));

export type LateCause = "cannot_run" | "waits_for" | "no_slot" | "earlier_run" | "asleep" | "not_started";

export interface NeedsYouCounts {
  /** Failed plus late: the badge number. */
  count: number;
  failed: number;
  late: number;
  new_results: number;
}

/** The running task a readiness problem names: it holds every due task (`long_run`), or has the oldest run slot in the way (`slots_full`). */
export interface HoldingTask {
  task_id: string;
  title: string;
  /** When its run began; null when no dispatch is recorded. */
  since: string | null;
  /** Its row, for its Cancel question. */
  row: TaskRecord<unknown>;
}

/** True when the readiness says the background service does not run. */
export function serviceOff(readiness: Readiness | undefined): boolean {
  return readiness?.problems.some((p) => SERVICE_OFF.has(p.code)) === true;
}

/**
 * The late cause of each late row among `pending` (queued and scheduled
 * rows), keyed by task id. `readiness` absent: the background service's
 * interval and no cause beyond "did not start". `waits`: why due tasks wait
 * for a run slot or an earlier run.
 */
export function lateCauses(pending: readonly TaskTimes[], now: Date, readiness: Readiness | undefined, waits?: RunWaits): Map<string, LateCause> {
  const out = new Map<string, LateCause>();
  const off = serviceOff(readiness);
  const graceMs = LATE_AFTER_CHECKS * (readiness?.ticker.interval_s ?? DEFAULT_CHECK_S) * 1000;
  const held = readiness?.problems.some((p) => p.code === "long_run") === true;
  const slept = (readiness?.ticker.slept_s ?? 0) > 0;
  const checking = checkingLine(readiness) !== undefined;
  const overdue = new Set(waits?.overdue.tasks);
  for (const row of pending) {
    if (row.status !== "queued" && row.status !== "scheduled") continue;
    const due = dueAt(row);
    if (!Number.isFinite(due) || due > now.getTime()) continue;
    const wait = waits?.waiting.get(row.taskId);
    if (off) out.set(row.taskId, "cannot_run");
    else if (waitsForSlot(wait)) {
      if (overdue.has(row.taskId)) out.set(row.taskId, "no_slot");
    } else if (!checking && now.getTime() - due >= graceMs) out.set(row.taskId, held ? "waits_for" : wait ? "earlier_run" : slept ? "asleep" : "not_started");
  }
  return out;
}

/**
 * The counts. `unread` is the store's unread count (completed and failed),
 * `failed` its unread failures; `pending` the queued and scheduled rows.
 */
export function needsYouCounts(input: { unread: number; failed: number; pending: readonly TaskTimes[]; now: Date; readiness?: Readiness; waits?: RunWaits }): NeedsYouCounts {
  const late = lateCauses(input.pending, input.now, input.readiness, input.waits).size;
  return { count: input.failed + late, failed: input.failed, late, new_results: Math.max(0, input.unread - input.failed) };
}

/** The task a `code` problem names, with its title and the start of its run; null without one. */
export function holdingTask(store: TaskStore, readiness: Readiness | undefined, code: Extract<ReadinessCode, "long_run" | "slots_full"> = "long_run"): HoldingTask | null {
  const id = readiness?.problems.find((p) => p.code === code)?.task_id;
  const row = id ? store.get(id) : undefined;
  if (!id || !row) return null;
  return { task_id: id, title: String(taskSummary(row).display_title), since: newestDispatch(store.listTaskEvents(id))?.at ?? null, row };
}

/** The server's `update` field, or undefined without one or when its read fails (a failure never fails the answer). */
export function updateOf(ctx: ApiContext): UpdateFacts | undefined {
  try {
    return ctx.update?.();
  } catch {
    return undefined;
  }
}

export function plural(n: number, one: string, many: string): string {
  return `${countText(n)} ${n === 1 ? one : many}`;
}

export { RUNNER_NAMES };

/** Why tasks of a runner Tidegap does not know cannot start. */
export const NO_RUNNER = "nothing on this computer can run them";

/** Why tasks of one runner cannot start, in plain words. */
export const RUNNER_MISSING: Readonly<Record<string, string>> = {
  anthropic: "there is no Anthropic key and Claude Code is not installed",
  openai: "there is no OpenAI key",
  gemini: "there is no Gemini key",
  ollama: "Ollama is not set up",
  "claude-code": "Claude Code is not installed",
  command: "commands run only from the background service",
};

/** How long the holding task has run (`95 min`; `long`: `95 minutes`), or null when no dispatch is recorded. */
export function heldFor(holding: HoldingTask, nowMs: number, long = false): string | null {
  return holding.since ? durationText(nowMs - Date.parse(holding.since), long) : null;
}

/** "Waits for “…”, which has run for 95 min." */
export function waitsForText(holding: HoldingTask | null, nowMs: number): string {
  if (!holding) return "Waits for a running task.";
  const ran = heldFor(holding, nowMs);
  return `Waits for “${holding.title}”${ran ? `, which has run for ${ran}` : ""}.`;
}

/**
 * One sentence for a problem that stops tasks; never an internal word.
 * `long` spells durations out (`42 minutes ago`), as the readiness dialog does.
 */
export function problemText(p: ReadinessProblem, readiness: Readiness, holding: HoldingTask | null, fmt: Formatter, nowMs: number, long = false): string {
  switch (p.code) {
    case "no_daemon":
    case "daemon_not_loaded":
      return "Tasks will not run: the background service is off.";
    case "daemon_stale": {
      const last = readiness.ticker.last_tick_at;
      return last ? `Tasks may not run: the last check was ${fmt.ago(last, long)}.` : "Tasks may not run: no check has run yet.";
    }
    case "long_run": {
      if (!holding) return "A running task holds the due tasks until it ends.";
      const ran = heldFor(holding, nowMs, long);
      return `“${holding.title}” ${ran ? `has run for ${ran}` : "is running"}; due tasks wait until it ends.`;
    }
    case "slots_full":
      return `${plural(p.tasks ?? 0, "task is past its deadline and waits", "tasks are past their deadline and wait")} for a run slot.`;
    case "no_runner": {
      const name = RUNNER_NAMES[p.provider ?? ""] ?? p.provider ?? "Some";
      const why = RUNNER_MISSING[p.provider ?? ""] ?? NO_RUNNER;
      return `${plural(p.tasks ?? 0, `${name} task cannot`, `${name} tasks cannot`)} start: ${why}.`;
    }
  }
}

/** The sentence for the first problem that stops tasks, or null when tasks run. */
export function notReadyLine(readiness: Readiness | undefined, holding: HoldingTask | null, fmt: Formatter, now: Date): string | null {
  const first = readiness?.problems[0];
  return readiness && first ? problemText(first, readiness, holding, fmt, now.getTime()) : null;
}

/** "99+" above 99. */
function capped(n: number): string {
  return n > 99 ? "99+" : String(n);
}

export interface Badge {
  text: string;
  /** `warn`: tasks will not run; `attention`: failed or late tasks; `clean`: a clean window now; `none` otherwise. */
  tone: "warn" | "attention" | "clean" | "none";
}

/**
 * The badge (the client badge rule's steps 3 to 6 and the `!`): the
 * needs-you number, else `now` in a clean window, else the time to the next
 * one (`45m`, `5h`), else empty. When tasks will not run: `!`, or `! 2` with
 * the number. Steps 1 and 2 (`?` no token, `off` no server) stay with the
 * clients, the only ones that can see them.
 */
export function badgeOf(count: number, ready: boolean | undefined, window: CleanWindow | null, now: Date): Badge {
  if (ready === false) return { text: count > 0 ? `! ${capped(count)}` : "!", tone: "warn" };
  if (count > 0) return { text: capped(count), tone: "attention" };
  if (window?.now) return { text: "now", tone: "clean" };
  if (window) {
    const min = Math.max(1, Math.ceil((Date.parse(window.start) - now.getTime()) / 60_000));
    return { text: min < 60 ? `${min}m` : `${Math.floor(min / 60)}h`, tone: "none" };
  }
  return { text: "", tone: "none" };
}

export interface MenuBar {
  /** The title next to the Mac menu bar icon: `! 2`, `!`, `2`, `•` or empty. */
  text: string;
  state: "cannot_run" | "needs_you" | "runs" | "quiet";
  /** The item's accessible name: the title in words. */
  label: string;
}

/**
 * The Mac menu bar title (design "Mac app"): like the badge, but a dot while
 * a task runs in place of the clean-window time, so the item never reads
 * like a clock. `?` and `off` stay with the app, the only one that sees them.
 */
export function menuBarOf(count: number, ready: boolean | undefined, running: number): MenuBar {
  const needYou = count > 0 ? `${countText(count)} ${count === 1 ? "needs" : "need"} you` : "";
  if (ready === false) {
    return { text: count > 0 ? `! ${capped(count)}` : "!", state: "cannot_run", label: `Tidegap: tasks will not run${needYou ? `, ${needYou}` : ""}` };
  }
  if (count > 0) return { text: capped(count), state: "needs_you", label: `Tidegap: ${needYou}` };
  if (running > 0) return { text: "•", state: "runs", label: `Tidegap: ${running === 1 ? "a task runs" : `${countText(running)} tasks run`}` };
  return { text: "", state: "quiet", label: "Tidegap: nothing needs you" };
}

/** The tooltip's clean-window line. */
function windowLine(window: CleanWindow | null, forecastOk: boolean, region: string, fmt: Formatter): string {
  if (!window) return forecastOk ? `No forecast hour ahead · ${region}` : "Forecast unavailable";
  const end = fmt.time(window.end);
  if (window.fallback) return `Cleanest ${fmt.time(window.start)} · ${region}`;
  if (window.now) return `Clean now until ${end} · ${region}`;
  const day = fmt.dayOffset(Date.parse(window.start)) === 0 ? "" : `${fmt.day(window.start)} `;
  return `Clean ${day}${fmt.time(window.start)}–${end} · ${region}`;
}

/** "2 need you · 12 new results · 1 running · 23 waiting", zeros left out. */
function countsLine(needs: NeedsYouCounts, running: number, waiting: number): string {
  const parts = [
    needs.count > 0 ? `${countText(needs.count)} ${needs.count === 1 ? "needs" : "need"} you` : "",
    needs.new_results > 0 ? plural(needs.new_results, "new result", "new results") : "",
    running > 0 ? `${countText(running)} running` : "",
    waiting > 0 ? `${countText(waiting)} waiting` : "",
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : "Nothing waiting";
}

const LIMIT_WINDOWS: Readonly<Record<string, string>> = { five_hour: "5h", seven_day: "week" };

/** "Claude 5h 72% · resets 16:30", or null without a reading. */
function limitsLine(limits: unknown, fmt: Formatter): string | null {
  const l = limits as { window?: string | null; pct?: number | null; resets_at?: string | null } | null | undefined;
  if (!l || !l.window || typeof l.pct !== "number") return null;
  const name = LIMIT_WINDOWS[l.window] ?? l.window;
  const reset = l.resets_at ? ` · resets ${fmt.when(l.resets_at)}` : "";
  return `Claude ${name} ${Math.round(l.pct)}%${reset}`;
}

/** The menu bar tooltip, one line per entry (design "Mac app"). */
export function tooltipLines(input: {
  needs: NeedsYouCounts;
  readinessLine: string | null;
  /** The background service's line waits for a check: no "tasks run". */
  checking?: boolean;
  window: CleanWindow | null;
  forecastOk: boolean;
  region: string;
  running: number;
  waiting: number;
  limits: unknown;
  fmt: Formatter;
}): string[] {
  const limits = limitsLine(input.limits, input.fmt);
  return [
    "Tidegap",
    ...(input.readinessLine ? [input.readinessLine] : []),
    windowLine(input.window, input.forecastOk, input.region, input.fmt),
    countsLine(input.needs, input.running, input.waiting),
    ...(limits ? [limits] : []),
  ];
}

/** "23 waiting tasks, 2 need you.": the options page's line after "Connected." (design "Extension"). */
export function queueLine(needs: NeedsYouCounts, waiting: number): string {
  const tasks = waiting > 0 ? plural(waiting, "waiting task", "waiting tasks") : "No waiting tasks";
  return needs.count > 0 ? `${tasks}, ${countText(needs.count)} ${needs.count === 1 ? "needs" : "need"} you.` : `${tasks}.`;
}

/** The summary's lines by name, for a client that draws them apart (the extension's popup and options). */
export interface SummaryLines {
  /** The page banner's sentence when tasks cannot start, else null. */
  readiness: string | null;
  window: string;
  counts: string;
  /** "Claude 5h 72% · resets 16:30 · tasks run", or null without a reading. */
  limits: string | null;
  queue: string;
  /** The release check's line (a newer release, or a restart is needed); absent otherwise, as an absent key reads as null. */
  update?: string;
}

export function summaryLines(input: Parameters<typeof tooltipLines>[0] & { update?: UpdateFacts }): SummaryLines {
  const limits = limitsLine(input.limits, input.fmt);
  const update = updateLine(input.update);
  return {
    readiness: input.readinessLine,
    window: windowLine(input.window, input.forecastOk, input.region, input.fmt),
    counts: countsLine(input.needs, input.running, input.waiting),
    // The readiness sentence says why tasks do not run; without one they run.
    limits: limits && !input.readinessLine && !input.checking ? `${limits} · tasks run` : limits,
    queue: queueLine(input.needs, input.waiting),
    ...(update ? { update } : {}),
  };
}

/** One group of unread failures that share a cause. */
export interface FailedGroup {
  /** The first line of the error, as the notices show it; empty when the task left none. */
  cause: string;
  count: number;
  /** Newest first. */
  task_ids: string[];
  /** The newest failure's title. */
  title: string;
  /** "Same cause · 3 failed", or null for a single failure. */
  line: string | null;
}

/** One group of late tasks that share a cause. */
export interface LateGroup {
  cause: LateCause;
  count: number;
  /** Oldest due first. */
  task_ids: string[];
  line: string;
}

/** Unread failures merged by cause, the newest group first. */
export function failedGroups(failures: readonly TaskRecord<unknown>[]): FailedGroup[] {
  const finish = (r: TaskRecord<unknown>) => Date.parse(r.completedAt ?? r.enqueuedAt) || 0;
  const sorted = [...failures].sort((a, b) => finish(b) - finish(a));
  const groups = new Map<string, TaskRecord<unknown>[]>();
  for (const r of sorted) {
    const cause = firstErrorLine(r.error) ?? "";
    groups.set(cause, [...(groups.get(cause) ?? []), r]);
  }
  return [...groups].map(([cause, rows]) => ({
    cause,
    count: rows.length,
    task_ids: rows.map((r) => r.taskId),
    title: String(taskSummary(rows[0]!).display_title),
    line: rows.length > 1 ? `Same cause · ${countText(rows.length)} failed` : null,
  }));
}

/** Late tasks grouped by cause, in the order cannot run, waits for, no run slot, earlier run, asleep, did not start. */
export function lateGroups(
  pending: readonly TaskRecord<unknown>[],
  causes: ReadonlyMap<string, LateCause>,
  holding: HoldingTask | null,
  fmt: Formatter,
  now: Date,
): LateGroup[] {
  const order: LateCause[] = ["cannot_run", "waits_for", "no_slot", "earlier_run", "asleep", "not_started"];
  const late = pending.filter((r) => causes.has(r.taskId)).sort((a, b) => dueAt(a) - dueAt(b));
  return order.flatMap((cause) => {
    const rows = late.filter((r) => causes.get(r.taskId) === cause);
    if (rows.length === 0) return [];
    const oldest = fmt.when(dueAt(rows[0]!));
    const line = {
      cannot_run: `Late because tasks cannot run · oldest due ${oldest}`,
      waits_for: `${waitsForText(holding, now.getTime())} Due tasks start when it ends.`,
      no_slot: `Late: past the deadline, and no run slot is free · oldest due ${oldest}`,
      earlier_run: `Late: an earlier run has not stopped · oldest due ${oldest}`,
      asleep: `Late because the ${machine()} was off or asleep · oldest due ${oldest}`,
      not_started: `Late: not started at its time · oldest due ${oldest}`,
    }[cause];
    return [{ cause, count: rows.length, task_ids: rows.map((r) => r.taskId), line }];
  });
}

/** The readiness, or undefined when the server has none or its read fails. */
export async function readinessOrNone(ctx: Pick<ApiContext, "readiness">): Promise<Readiness | undefined> {
  try {
    return await ctx.readiness?.();
  } catch {
    return undefined;
  }
}

/** Most unread failures the view groups: the newest; the count of all stays exact. */
export const NEEDS_YOU_FAILED_MAX = 100;

/** What "Needs you" reads, once per answer: the needs-you view and the Agenda share it. */
export interface NeedsYouRead {
  readiness: Readiness | undefined;
  /** The queued and scheduled rows planned for now or earlier (the late rule's rows). */
  due: TaskRecord<unknown>[];
  /** The newest {@link NEEDS_YOU_FAILED_MAX} unread failures. */
  failures: TaskRecord<unknown>[];
  causes: Map<string, LateCause>;
  holding: HoldingTask | null;
  /** The run slots, and why each due task that may not start now waits. */
  waits: RunWaits;
  counts: NeedsYouCounts;
}

/**
 * The reads of "Needs you": the readiness (the server's shared answer), the
 * due rows only (the due sweep's bounded read: a row without a planned
 * time, or planned later, is never late), the newest unread failures, and
 * the unread counts.
 */
export async function readNeedsYou(ctx: ApiContext, now: Date): Promise<NeedsYouRead> {
  const readiness = await readinessOrNone(ctx);
  const dueBy = now.toISOString();
  const due = [...ctx.store.list({ status: "scheduled", scheduledBy: dueBy }), ...ctx.store.list({ status: "queued", scheduledBy: dueBy })];
  const failures = listUnreadFailures(ctx.store, NEEDS_YOU_FAILED_MAX);
  const failed = ctx.store.countUnread({ status: "failed" });
  const waits = runWaits(ctx.runs ?? ctx.store, { now, rows: due });
  const causes = lateCauses(due, now, readiness, waits);
  const holding = holdingTask(ctx.store, readiness);
  const counts = needsYouCounts({ unread: ctx.store.countUnread(), failed, pending: due, now, readiness, waits });
  return { readiness, due, failures, causes, holding, waits, counts };
}

/** True when a due task that is not late waits for a run slot or an earlier run: "start within 5 minutes" would be false of them all. */
export function dueTasksWait(needs: Pick<NeedsYouRead, "waits" | "causes">): boolean {
  return [...needs.waits.waiting.keys()].some((id) => !needs.causes.has(id));
}

/** "30 older failures are not listed here.", or null. */
export function failedMoreLine(more: number): string | null {
  return more > 0 ? `${plural(more, "older failure is", "older failures are")} not listed here.` : null;
}

/**
 * `GET /api/view/needs-you`: the counts and their groups, failures merged by
 * cause and late tasks by cause, at the ledger change count `version`. The
 * groups hold the newest {@link NEEDS_YOU_FAILED_MAX} unread failures;
 * `failed_more` counts the rest. `jobs_need_you` is the count beside Jobs
 * in the sidebar: the jobs the Jobs list puts under Needs you.
 */
export async function needsYouView(ctx: ApiContext, params: URLSearchParams): Promise<ApiResponse> {
  const now = ctx.now?.() ?? new Date();
  const fmt = formatterFor(params, now);
  const version = ctx.store.ledgerChangeCount();
  const read = await readNeedsYou(ctx, now);
  const more = Math.max(0, read.counts.failed - read.failures.length);
  const update = updateLine(updateOf(ctx));
  return {
    status: 200,
    body: {
      version,
      tz: fmt.zone,
      ...read.counts,
      readiness_line: notReadyLine(read.readiness, read.holding, fmt, now),
      failed_groups: failedGroups(read.failures),
      failed_more: more,
      failed_more_line: failedMoreLine(more),
      late_groups: lateGroups(read.due, read.causes, read.holding, fmt, now),
      jobs_need_you: jobsNeedYouCount(ctx, now),
      // The page's callout when a newer release is out or a restart is needed; absent otherwise.
      ...(update ? { update_line: update } : {}),
    },
  };
}
