/**
 * `GET /api/view/agenda` (redesign U16): the whole Agenda, ready to draw.
 * "Needs you" first (failures merged by cause, new results with their last
 * lines, late tasks by cause), then Running, then the days with their count
 * and cleanest hour, same-hour buckets ("10 tasks at 21:00"), folded days,
 * "Show N more", the jump chips, the 72-hour ribbon, the jobs line and the
 * empty state. Every count, order, group, label and sentence is decided
 * here; the page draws.
 *
 * Volume: the answer reads the due rows (the late rule's bounded read,
 * shared with the needs-you view), one count per planned time of the other
 * waiting rows, the waiting rows no current writer makes (no planned time,
 * another time form), and only the rows it shows; a group pages by cursor
 * (`?group=<id>&cursor=<c>`).
 *
 * Order: SQL narrows, JavaScript orders. A waiting row's place is its key,
 * the time `Date.parse` reads (the planned time, or the earliest start when
 * later); the ledger pages only rows whose stored text sorts as that time
 * (both cores' form), and every other row is placed in memory by its key.
 */

import { countWaitingAfter, getMany, JOB_AUTO_PAUSE_FAILURES, type JobRecord, listUnreadCompleted, listWaitingAfter, listWaitingOddAfter, newestDispatch, REGION_CATALOG, taskActions, taskProvider, type TaskRecord, type TaskStore, unreadCompletedIds } from "@tidegap/core";

import { taskSummary } from "../../commands/queue.js";
import { cachedForecast, regionNow, type ApiContext, type ApiResponse, type ForecastBody } from "../api.js";
import { nextCleanWindow, type ForecastPoint } from "../summary.js";
import type { ActionState } from "./actions.js";
import {
  dueAt,
  dueTasksWait,
  failedGroups,
  failedMoreLine,
  lateGroups,
  plural,
  readNeedsYou,
  serviceOff,
  type FailedGroup,
  type LateCause,
  type NeedsYouRead,
} from "./needs-you.js";
import { plainText } from "./failures.js";
import { jobsHealth, LISTED_JOB_STATUSES, type JobsHealth } from "./job-rules.js";
import { blockingTask, clipEnd, presentRow, projectedNext, runnerName, shortWhen, type Band, type ProjectedRow, type Row, type RowAct, type RowContext, type RowPlace, type Tag } from "./rows.js";
import { bandOf, countText, formatterFor, WORDS, type Formatter } from "./words.js";

/** The sizes the Agenda folds at. The layout rules the mockups imply cite their mockup ids. */
export const AGENDA = {
  /** Items an open day shows before "Show N more". */
  dayItems: 4,
  /**
   * New results shown in "Needs you": 3 (`agenda`, a day's few results), 2
   * at volume with "Show 18 more results" under them (`agenda-many`: 20
   * unread results, 2 drawn).
   */
  results: 3,
  resultsDense: 2,
  /** Failure and late items shown in "Needs you" before "Show N more". */
  needsItems: 5,
  /** Tasks planned in one hour that fold into one bucket row. */
  bucketFrom: 3,
  /**
   * From this many tasks in all (needs you, running, waiting), the Agenda is
   * dense: jump chips, sub-heads, Running and every day but Today folded.
   * `agenda` (23 waiting, a few needing you and running: under 30) is drawn
   * open; `agenda-many` (50 waiting, 25 needing you) dense.
   */
  denseFrom: 30,
  /** Open days by day offset: Today and Tomorrow (`agenda`); Today only when dense (`agenda-many`). */
  openDays: 2,
  openDaysDense: 1,
  /** Days from today that get their own group; beyond, "Later". */
  weekDays: 7,
  /** Items in one page of a group. */
  page: 50,
  /** Ids one group act carries. */
  bulkMax: 200,
  /** Planned waiting rows a filter reads; new results it reads. */
  filterMax: 1000,
  /** Longest filter text. */
  queryMax: 200,
  /** Forecast hours of the ribbon. */
  ribbonHours: 72,
  /** Longest task title a bucket line names. */
  nameMax: 60,
} as const;

// ── Items ──────────────────────────────────────────────────────────────

/** A group act: one request acts on these ids (`POST /api/view/bulk`). */
export interface BulkAct {
  key: "bulk";
  label: string;
  state: ActionState;
  bulk: { act: "read" | "dismiss" | "retry"; group: string; ids: string[] };
}

/** A link that opens a page of a group (`?group=&cursor=`). */
export interface ShowAct {
  key: "show";
  label: string;
  group: string;
  cursor: string | null;
  state: ActionState;
}

/** Several tasks drawn as one row: one hour, one failure cause, one late cause. */
export interface Bucket {
  kind: "bucket";
  group: string;
  time: string;
  title: string;
  line: string | null;
  tags: Tag[];
  band: Band | null;
  count: number;
  acts: (RowAct | BulkAct | ShowAct)[];
}

export type Item = Row | ProjectedRow | Bucket;

/** The "Show N more" under a list. */
export interface More {
  label: string;
  group: string;
  cursor: string | null;
  /** How many tasks are not shown. */
  count: number;
  /** `showing 4 of 31`, or null. */
  line: string | null;
}

export interface Section {
  id: "failed" | "results" | "late" | "items";
  /** A sub-head at volume (`Failed · 5`), else null. */
  title: string | null;
  items: Item[];
  more: More | null;
  /** A sentence under the list that opens nothing (`30 older failures are not listed here.`), or null. */
  note: string | null;
}

export interface Group {
  id: string;
  kind: "needs_you" | "running" | "day" | "later";
  title: string;
  /** `Sat 5 Dec · 5`, `6 · 12 to 20 Dec`, or the count alone. */
  sub: string;
  count: number;
  /** `cleanest 15:00` with its band, or `forecast not available yet` without one; null where it does not apply. */
  cleanest: { text: string; band: Band | null } | null;
  /** Null in every group: the banner above the Agenda says what stops tasks. Kept so the shape does not change. */
  line: string | null;
  folded: boolean;
  /** What opens a folded group. */
  expand: ShowAct | null;
  acts: BulkAct[];
  sections: Section[];
  /**
   * Needs you only: `cut_lines[i]` is the line under the list when a narrow
   * layout draws only its first `i` items in order (`2 more need you`), or
   * null when nothing is left out.
   */
  cut_lines?: (string | null)[];
}

// ── Cursors and group ids ──────────────────────────────────────────────

/** A position in a group: an offset into an in-memory list, or the last row shown in key order. */
export interface Cursor {
  /** Offset into an in-memory list (failures, late rows, running rows). */
  m?: number;
  /** The last row shown: its key (ms) and id. */
  k?: number;
  /** The last result shown: its stored finish time (`''` for none). */
  at?: string;
  id?: string;
}

export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString("base64url");
}

export function decodeCursor(raw: string | null): Cursor | null | undefined {
  if (raw === null || raw === "") return null;
  if (raw.length > 400) return undefined;
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (!c || typeof c !== "object" || Array.isArray(c)) return undefined;
    const { m, k, at, id } = c as Record<string, unknown>;
    if (m !== undefined && !(Number.isSafeInteger(m) && (m as number) >= 0)) return undefined;
    if (k !== undefined && !Number.isSafeInteger(k)) return undefined;
    if (at !== undefined && typeof at !== "string") return undefined;
    if (id !== undefined && typeof id !== "string") return undefined;
    return {
      ...(m !== undefined ? { m: m as number } : {}),
      ...(k !== undefined ? { k: k as number } : {}),
      ...(typeof at === "string" ? { at } : {}),
      ...(typeof id === "string" ? { id } : {}),
    };
  } catch {
    return undefined;
  }
}

const GROUP_RE =
  /^(?:needs_you|failed|results|late|running|later|day:\d{4}-\d{2}-\d{2}|hour:\d{4}-\d{2}-\d{2}T(?:\d{2}|soon|unplanned)|failed:[0-9a-f]{8}|late:(?:cannot_run|waits_for|no_slot|earlier_run|asleep|not_started))$/;

// ── Time ───────────────────────────────────────────────────────────────

const DAY_KEY_BY_ZONE = new Map<string, Intl.DateTimeFormat>();

/** `2026-12-05`: the calendar day of `ms` in the answer's zone. */
export function dayKey(fmt: Formatter, ms: number): string {
  let f = DAY_KEY_BY_ZONE.get(fmt.zone);
  if (!f) DAY_KEY_BY_ZONE.set(fmt.zone, (f = new Intl.DateTimeFormat("en-CA", { timeZone: fmt.zone, year: "numeric", month: "2-digit", day: "2-digit" })));
  return f.format(ms);
}

/** `2026-12-05T21`: the wall-clock hour of `ms`. */
export function hourKey(fmt: Formatter, ms: number): string {
  return `${dayKey(fmt, ms)}T${fmt.time(ms).slice(0, 2)}`;
}

/** `12 to 20 Dec`, `28 Dec to 3 Jan`. */
function dayRange(fmt: Formatter, first: number, last: number): string {
  const a = fmt.shortDate(first);
  const b = fmt.shortDate(last);
  if (a === b) return a;
  const [da, ...ra] = a.split(" ");
  const [, ...rb] = b.split(" ");
  return ra.join(" ") === rb.join(" ") ? `${da} to ${b}` : `${a} to ${b}`;
}

/** `a`, `a and b`, `a, b and c`. */
function listText(parts: readonly string[]): string {
  return parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

// ── The forecast ───────────────────────────────────────────────────────

export interface AgendaForecast {
  region: string;
  regionSource: string;
  /** Null when the feed failed. */
  forecast: ForecastBody | null;
}

/**
 * The region and its 72-hour forecast, from the server's forecast cache
 * (one feed call per region, hour count and forecast hour within 10
 * minutes, shared with `/api/forecast`); the Timeline view reads it too. A
 * feed failure is a null forecast.
 */
export async function agendaForecast(ctx: ApiContext): Promise<AgendaForecast> {
  const region = regionNow(ctx);
  let forecast: ForecastBody | null;
  try {
    forecast = await cachedForecast(ctx, region.region, AGENDA.ribbonHours);
  } catch {
    forecast = null;
  }
  return { region: region.region, regionSource: region.source, forecast };
}

export const HOUR_MS = 3_600_000;

/** The band of the forecast hour that holds `ms`, or null outside the forecast. */
export function bandLookup(points: readonly ForecastPoint[]): (ms: number) => Band | null {
  const byHour = new Map<number, ForecastPoint>();
  for (const p of points) {
    const t = Date.parse(p.t);
    if (Number.isFinite(t)) byHour.set(Math.floor(t / HOUR_MS), p);
  }
  return (ms) => {
    const p = byHour.get(Math.floor(ms / HOUR_MS));
    return p ? bandOf(p.g) : null;
  };
}

/** A sample curve, not a measurement. */
export function isSample(source: string | undefined): boolean {
  return source === "mock" || source === "synthetic";
}

function stripOf(f: AgendaForecast, fmt: Formatter, now: Date) {
  const points = f.forecast?.points ?? null;
  const window = points ? nextCleanWindow(points, now) : null;
  let text: string;
  if (!points) text = "forecast unavailable";
  else if (!window) text = "no forecast hour ahead";
  else if (window.fallback) text = `cleanest ${shortWhen(fmt, Date.parse(window.start))}`;
  else if (window.now) text = `clean now until ${fmt.time(window.end)}`;
  else text = `clean ${shortWhen(fmt, Date.parse(window.start))}–${fmt.time(window.end)}`;
  const t = now.getTime();
  return {
    region: f.region,
    lead: `Grid ${f.region}`,
    text,
    ribbon: (points ?? [])
      .filter((p) => Date.parse(p.t) + HOUR_MS > t)
      .slice(0, AGENDA.ribbonHours)
      .map((p) => {
        const at = Date.parse(p.t);
        const b = bandOf(p.g);
        return { at: p.t, band: b.band, now: at <= t && t < at + HOUR_MS, label: `${shortWhen(fmt, at)} · ${countText(Math.round(p.g))} g/kWh · ${b.word}` };
      }),
    ribbon_label: "next 72 h",
    link: WORDS.nav.timeline,
    sample: isSample(f.forecast?.source) ? "Sample curve: synthetic, not a measurement." : null,
  };
}

/**
 * The cleanest forecast hour of one day still ahead, or the sentence for
 * none: the Agenda's day header and the Timeline's day line. A day the
 * forecast covers only in part says where its forecast ends (`cleanest
 * 03:00 · forecast until 14:00`): its cleanest hour is the cleanest of the
 * hours forecast, not of the day.
 */
export function dayCleanest(points: readonly ForecastPoint[] | null, fmt: Formatter, key: string, now: Date): { text: string; band: Band | null } {
  let best: { at: number; g: number } | null = null;
  let last = -Infinity;
  for (const p of points ?? []) {
    const at = Date.parse(p.t);
    if (!Number.isFinite(at) || at + HOUR_MS <= now.getTime() || dayKey(fmt, at) !== key) continue;
    last = Math.max(last, at);
    if (!best || p.g < best.g) best = { at, g: p.g };
  }
  if (!best) return { text: WORDS.agenda.forecastMissing, band: null };
  // The hour under way: "cleanest now", not an hour that began before now.
  const text = best.at <= now.getTime() ? "cleanest now" : `cleanest ${fmt.time(best.at)}`;
  // The day goes on after the last hour forecast: the next hour is still this day.
  const cut = dayKey(fmt, last + HOUR_MS) === key;
  return { text: cut ? `${text} · forecast until ${fmt.time(last + HOUR_MS)}` : text, band: bandOf(best.g) };
}

/**
 * The Timeline's short word in the sidebar: `clean now` while the hour
 * under way is in a clean run, else the cleanest hour ahead (`cleanest
 * 03:00` within a day, `cleanest Mon 03:00` beyond); null without a
 * forecast or on a sample curve (a sample is never shown as a measurement).
 */
export function timelineHint(f: AgendaForecast, fmt: Formatter, now: Date): string | null {
  const points = f.forecast?.points;
  if (!points || isSample(f.forecast?.source)) return null;
  const window = nextCleanWindow(points, now);
  if (window?.now && !window.fallback) return "clean now";
  const t = now.getTime();
  let best: { at: number; g: number } | null = null;
  for (const p of points) {
    const at = Date.parse(p.t);
    if (!Number.isFinite(at) || at + HOUR_MS <= t) continue;
    if (!best || p.g < best.g) best = { at, g: p.g };
  }
  if (!best) return null;
  if (best.at <= t) return "cleanest now";
  return `cleanest ${best.at - t < 86_400_000 ? fmt.time(best.at) : shortWhen(fmt, best.at)}`;
}

// ── The waiting index: counts per day and hour without the rows ────────

/**
 * A waiting row and its key, the time it sits at: its due time (planned,
 * or the earliest start when later) when that is after now; just before now
 * for a due row ("starts within 5 minutes"); now itself for a row without a
 * planned time ("not planned yet"). Rows sort by key, then task id.
 */
export interface Keyed {
  r: TaskRecord<unknown>;
  key: number;
}

/** One hour of the index: its tasks, its first and last key. `soon` and `unplanned` are Today's two hours before the planned ones. */
export interface HourIndex {
  key: string;
  count: number;
  startK: number;
  endK: number;
}

export interface DayIndex {
  key: string;
  /** When its first and last task run (now for the due and unplanned ones). */
  first: number;
  last: number;
  count: number;
  hours: Map<string, HourIndex>;
}

/** Where the rows the days show come from: in key order, after `cursor`. */
export interface RowSource {
  after(cursor: { k: number; id: string } | undefined, limit: number): Keyed[];
}

function byKey(a: Keyed, b: Keyed): number {
  return a.key - b.key || (a.r.taskId < b.r.taskId ? -1 : a.r.taskId > b.r.taskId ? 1 : 0);
}

function memorySource(rows: readonly Keyed[]): RowSource {
  const sorted = [...rows].sort(byKey);
  return { after: (c, limit) => sorted.filter((e) => !c || e.key > c.k || (e.key === c.k && e.r.taskId > c.id)).slice(0, limit) };
}

/**
 * The planned rows in both cores' time form, paged by the stored text: for
 * them the text order is the key order, and `Date.parse` reads the key.
 * Every one is planned more than a minute after now.
 */
function ledgerSource(store: TaskStore, nowIso: string, nowMs: number): RowSource {
  return {
    after: (c, limit) =>
      listWaitingAfter(store, nowIso, { ...(c && c.k > nowMs ? { cursor: { at: new Date(c.k).toISOString(), id: c.id } } : {}), limit })
        .map((r) => ({ r, key: Date.parse(r.scheduledFor!) })),
  };
}

function mergedSource(a: RowSource, b: RowSource): RowSource {
  return { after: (c, limit) => [...a.after(c, limit), ...b.after(c, limit)].sort(byKey).slice(0, limit) };
}

/**
 * The waiting rows placed in memory by their key: the due rows (just
 * before now, unless planned ahead after all: `Date.parse` decides; the
 * late ones only with `late`, as the Agenda shows them under Needs you),
 * and the rows in another form or without a planned time.
 */
export function waitingMemory(store: TaskStore, needs: NeedsYouRead, now: Date, late: boolean): Keyed[] {
  const nowMs = now.getTime();
  const memory: Keyed[] = [];
  for (const r of needs.due) {
    if (!late && needs.causes.has(r.taskId)) continue;
    const d = dueAt(r);
    memory.push({ r, key: Number.isFinite(d) && d > nowMs ? d : Math.min(Number.isFinite(d) ? d : nowMs - 1, nowMs - 1) });
  }
  for (const r of listWaitingOddAfter(store, now.toISOString())) {
    const d = dueAt(r);
    memory.push({ r, key: r.scheduledFor && Number.isFinite(d) ? Math.max(d, nowMs + 1) : nowMs });
  }
  return memory;
}

/** Every waiting row in key order (the ledger's planned rows merged with `memory`), and the count per key without reading the planned rows. */
export function waitingRows(store: TaskStore, memory: readonly Keyed[], now: Date): { source: RowSource; entries: { key: number; count: number }[] } {
  const nowIso = now.toISOString();
  return {
    source: mergedSource(ledgerSource(store, nowIso, now.getTime()), memorySource(memory)),
    entries: [...countWaitingAfter(store, nowIso).map((c) => ({ key: Date.parse(c.at), count: c.count })), ...memory.map((e) => ({ key: e.key, count: 1 }))],
  };
}

/** The day and hour of a key, and the time it is drawn at. */
export function placeOf(fmt: Formatter, nowMs: number, key: number): { day: string; hour: string; at: number } {
  const today = dayKey(fmt, nowMs);
  if (key < nowMs) return { day: today, hour: `${today}Tsoon`, at: nowMs };
  if (key === nowMs) return { day: today, hour: `${today}Tunplanned`, at: nowMs };
  return { day: dayKey(fmt, key), hour: hourKey(fmt, key), at: key };
}

/** The days of the waiting rows from their keys and counts. */
export function indexDays(entries: readonly { key: number; count: number }[], fmt: Formatter, nowMs: number): Map<string, DayIndex> {
  const days = new Map<string, DayIndex>();
  for (const e of entries) {
    const p = placeOf(fmt, nowMs, e.key);
    const day = days.get(p.day) ?? { key: p.day, first: p.at, last: p.at, count: 0, hours: new Map() };
    day.first = Math.min(day.first, p.at);
    day.last = Math.max(day.last, p.at);
    day.count += e.count;
    const h = day.hours.get(p.hour) ?? { key: p.hour, count: 0, startK: e.key, endK: e.key };
    h.count += e.count;
    h.startK = Math.min(h.startK, e.key);
    h.endK = Math.max(h.endK, e.key);
    day.hours.set(p.hour, h);
    days.set(p.day, day);
  }
  return days;
}

// ── Filter ─────────────────────────────────────────────────────────────

function matcher(query: string, jobs: ReadonlyMap<string, JobRecord>): ((r: TaskRecord<unknown>) => boolean) | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  return (r) =>
    String(taskSummary(r).display_title).toLowerCase().includes(q) ||
    (r.jobId ? (jobs.get(r.jobId)?.title ?? "").toLowerCase().includes(q) : false) ||
    (runnerName(r) ?? "").toLowerCase().includes(q);
}

// ── The answer ─────────────────────────────────────────────────────────

interface Build {
  ctx: ApiContext;
  fmt: Formatter;
  now: Date;
  version: number;
  rows: RowContext;
  needs: NeedsYouRead;
  days: Map<string, DayIndex>;
  source: RowSource;
  forecast: AgendaForecast;
  points: ForecastPoint[] | null;
  match: ((r: TaskRecord<unknown>) => boolean) | null;
  /** What a filter did not search, as sentence parts; empty without a filter or a cut. */
  filterCuts: string[];
  /** The new results a filter read (null without a filter). */
  filteredResults: TaskRecord<unknown>[] | null;
  running: TaskRecord<unknown>[];
  /** Waiting tasks (queued, scheduled, in a provider batch) and running ones, counted exactly. */
  waiting: number;
  runningN: number;
  dense: boolean;
  /** The waiting run of each active job, by job id. */
  jobRuns: Map<string, { at: number; r: TaskRecord<unknown> }>;
  /** The jobs the Jobs list lists (ended ones too): the jobs line counts them as its header does. */
  listedJobs: JobRecord[];
}

const allowed: ActionState = { allowed: true };

function show(label: string, group: string, cursor: string | null = null): ShowAct {
  return { key: "show", label, group, cursor, state: allowed };
}

function byDue(a: TaskRecord<unknown>, b: TaskRecord<unknown>): number {
  return (dueAt(a) || 0) - (dueAt(b) || 0) || (a.taskId < b.taskId ? -1 : 1);
}

/** When each running task's run began: its newest `dispatched` event. */
function runningSince(store: TaskStore, running: readonly TaskRecord<unknown>[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of running) {
    if (r.status !== "running") continue;
    const began = newestDispatch(store.listTaskEvents(r.taskId));
    if (began) out.set(r.taskId, began.at);
  }
  return out;
}

/** A short stable key of a failure cause, for its group id. */
function causeKey(cause: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < cause.length; i++) h = Math.imul(h ^ cause.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
}

/** A title as a bucket line names it. */
function nameOf(r: TaskRecord<unknown>): string {
  return clipEnd(String(taskSummary(r).display_title), AGENDA.nameMax);
}

// Needs you ──────────────────────────────────────────────────────────────

function failureItem(g: FailedGroup, full: ReadonlyMap<string, TaskRecord<unknown>>, b: Build): Item | null {
  const group = `failed:${causeKey(g.cause)}`;
  const first = full.get(g.task_ids[0]!);
  if (g.count === 1) return first ? presentRow(first, "failed", b.rows) : null;
  const members = g.task_ids.map((id) => full.get(id)).filter((r): r is TaskRecord<unknown> => !!r);
  const retryable = members.filter((r) => !r.readAt && taskActions(r).retry && taskProvider(r) !== "command").map((r) => r.taskId);
  const names = members.slice(0, 3).map((r) => `${nameOf(r)}${r.completedAt ? ` (${b.fmt.time(r.completedAt)})` : ""}`);
  const rest = g.count - names.length;
  const acts: (BulkAct | ShowAct)[] = [];
  if (retryable.length > 0) acts.push({ key: "bulk", label: `${WORDS.acts.retry} ${countText(retryable.length)}`, state: allowed, bulk: { act: "retry", group, ids: retryable } });
  acts.push(show(`Show ${countText(g.count)}`, group));
  return {
    kind: "bucket",
    group,
    time: plural(g.count, "task", "tasks"),
    title: g.cause || "It stopped without an error message.",
    line: `${names.join(" · ")}${rest > 0 ? `, and ${countText(rest)} more` : ""}`,
    tags: g.line ? [{ kind: "same_cause", text: g.line }] : [],
    band: null,
    count: g.count,
    acts,
  };
}

function lateItem(cause: LateCause, rows: readonly TaskRecord<unknown>[], line: string, b: Build): Item {
  if (rows.length === 1) return presentRow(rows[0]!, "late", b.rows, cause);
  const group = `late:${cause}`;
  const acts: (RowAct | ShowAct)[] = [];
  const blocker = blockingTask(cause, b.needs);
  if (blocker) acts.push({ key: "open_task", label: WORDS.acts.openRunningTask, state: allowed, task_id: blocker });
  acts.push(show(`Show ${countText(rows.length)}`, group));
  return { kind: "bucket", group, time: plural(rows.length, "task", "tasks"), title: line, line: null, tags: [], band: null, count: rows.length, acts };
}

function needsYouGroup(b: Build): Group {
  const { needs, fmt, now, ctx, dense } = b;
  const counts = needs.counts;
  const failures = b.match ? needs.failures.filter(b.match) : needs.failures;
  const groups = failedGroups(failures);
  const lateRows = needs.due.filter((r) => needs.causes.has(r.taskId) && (!b.match || b.match(r)));
  const late = lateGroups(lateRows, needs.causes, needs.holding, fmt, now);
  const failedN = b.match ? failures.length : counts.failed;
  const lateN = lateRows.length;

  // Failures: the first items, each a row or a bucket of one cause.
  const shownFailed = groups.slice(0, AGENDA.needsItems);
  const full = new Map(getMany(ctx.store, shownFailed.flatMap((g) => g.task_ids)).map((r) => [r.taskId, r]));
  const failedItems = shownFailed.map((g) => failureItem(g, full, b)).filter((i): i is Item => i !== null);
  const failedRest = groups.slice(shownFailed.length).reduce((n, g) => n + g.count, 0);
  const failedNote = b.match ? null : failedMoreLine(Math.max(0, counts.failed - needs.failures.length));

  // New results: the newest few, the rest by cursor.
  const resultsShown = dense ? AGENDA.resultsDense : AGENDA.results;
  const resultRows = b.filteredResults ?? listUnreadCompleted(ctx.store, { limit: resultsShown });
  const resultsN = b.filteredResults ? b.filteredResults.length : counts.new_results;
  const results = resultRows.slice(0, resultsShown);
  const lastResult = results[results.length - 1];
  const resultsRest = resultsN - results.length;

  // Late: one item per cause.
  const lateItems = late.slice(0, AGENDA.needsItems).map((g) => lateItem(g.cause, lateRows.filter((r) => needs.causes.get(r.taskId) === g.cause).sort(byDue), g.line, b));

  const sub = (name: string, n: number) => (dense ? `${name} · ${countText(n)}` : null);
  const sections: Section[] = [];
  if (failedN > 0) {
    sections.push({
      id: "failed",
      title: sub(WORDS.agenda.failed, failedN),
      items: failedItems,
      more: failedRest > 0 ? { label: `Show ${countText(failedRest)} more ${failedRest === 1 ? "failure" : "failures"}`, group: "failed", cursor: encodeCursor({ m: shownFailed.length }), count: failedRest, line: null } : null,
      note: failedNote,
    });
  }
  if (resultsN > 0) {
    sections.push({
      id: "results",
      title: sub(WORDS.agenda.newResults, resultsN),
      items: results.map((r) => presentRow(r, "result", b.rows)),
      more: resultsRest > 0 && lastResult ? { label: `Show ${countText(resultsRest)} more ${resultsRest === 1 ? "result" : "results"}`, group: "results", cursor: encodeCursor({ at: lastResult.completedAt ?? "", id: lastResult.taskId }), count: resultsRest, line: null } : null,
      note: null,
    });
  }
  if (lateN > 0) sections.push({ id: "late", title: sub(WORDS.agenda.late, lateN), items: lateItems, more: null, note: null });

  const acts: BulkAct[] = [];
  if (failedN > 1 && !b.match) {
    const ids = needs.failures.slice(0, AGENDA.bulkMax).map((r) => r.taskId);
    const label = ids.length < counts.failed ? `Dismiss the newest ${countText(ids.length)} failures` : `Dismiss ${plural(ids.length, "failure", "failures")}`;
    acts.push({ key: "bulk", label, state: allowed, bulk: { act: "dismiss", group: "failed", ids } });
  }
  if (resultsN > 1 && !b.match) {
    const ids = unreadCompletedIds(ctx.store, AGENDA.bulkMax);
    const label = ids.length < counts.new_results ? `Mark the newest ${countText(ids.length)} results read` : `Mark ${plural(ids.length, "result", "results")} read`;
    acts.push({ key: "bulk", label, state: allowed, bulk: { act: "read", group: "results", ids } });
  }
  const count = failedN + resultsN + lateN;
  const drawn = sections.flatMap((x) => x.items).map((i) => (i.kind === "bucket" ? i.count : 1));
  const cut_lines = drawn.concat(0).map((_, i) => {
    const rest = count - drawn.slice(0, i).reduce((n, c) => n + c, 0);
    return rest > 0 ? `${countText(rest)} more ${rest === 1 ? "needs" : "need"} you` : null;
  });
  return {
    id: "needs_you",
    kind: "needs_you",
    title: WORDS.agenda.needsYou,
    sub: countText(count),
    count,
    cleanest: null,
    // The banner above the Agenda already says what stops tasks: no second line here.
    line: null,
    folded: false,
    expand: null,
    acts,
    sections,
    cut_lines,
  };
}

// Running ────────────────────────────────────────────────────────────────

function runningGroup(b: Build): Group | null {
  const rows = b.match ? b.running.filter(b.match) : b.running;
  if (rows.length === 0) return null;
  const folded = b.dense;
  return {
    id: "running",
    kind: "running",
    title: WORDS.agenda.running,
    sub: countText(rows.length),
    count: rows.length,
    cleanest: null,
    line: null,
    folded,
    expand: folded ? show("Show", "running") : null,
    acts: [],
    sections: folded
      ? []
      : [
          {
            id: "items",
            title: null,
            items: rows.slice(0, AGENDA.page).map((r) => presentRow(r, "running", b.rows)),
            more: rows.length > AGENDA.page ? { label: `Show ${countText(rows.length - AGENDA.page)} more running`, group: "running", cursor: encodeCursor({ m: AGENDA.page }), count: rows.length - AGENDA.page, line: null } : null,
            note: null,
          },
        ],
  };
}

// Days ───────────────────────────────────────────────────────────────────

/** The day groups' keys in order: each of the next `weekDays` days with tasks, then "later". */
function dayGroupKeys(b: Build): { key: string; later: boolean; days: DayIndex[] }[] {
  const out: { key: string; later: boolean; days: DayIndex[] }[] = [];
  const later: DayIndex[] = [];
  for (const day of [...b.days.values()].sort((x, y) => x.first - y.first)) {
    if (b.fmt.dayOffset(day.first) >= AGENDA.weekDays) later.push(day);
    else out.push({ key: `day:${day.key}`, later: false, days: [day] });
  }
  if (later.length > 0) out.push({ key: "later", later: true, days: later });
  return out;
}

/** A cursor id after every task id: the cursor is past each row of its key. */
export const PAST = "￿";

/**
 * Items of one day (or Later, or one hour) after `cursor`, at most `max`,
 * in key order: an hour with {@link AGENDA.bucketFrom} or more tasks as one
 * bucket (unless one hour is asked for). Reads only the rows it shows, plus
 * one to see where an hour ends, and three titles per bucket. Returns the
 * items, their times, and the cursor after them (null at the end).
 */
function dayItems(b: Build, days: readonly DayIndex[], place: RowPlace, cursor: Cursor | null, max: number, oneHour?: string): { items: Item[]; times: number[]; next: Cursor | null } {
  const items: Item[] = [];
  const times: number[] = [];
  const nowMs = b.now.getTime();
  const hourOf = (e: Keyed) => placeOf(b.fmt, nowMs, e.key).hour;
  let pos = cursor?.k !== undefined ? { k: cursor.k, id: cursor.id ?? "" } : undefined;
  const hours = days
    .flatMap((d) => [...d.hours.values()])
    .filter((h) => !oneHour || h.key === oneHour)
    .sort((x, y) => x.startK - y.startK)
    // An hour the cursor is past: every row of it was shown.
    .filter((h) => !pos || pos.k < h.endK || (pos.k === h.endK && pos.id !== PAST));
  for (const h of hours) {
    if (items.length >= max) return { items, times, next: pos ?? null };
    const inside = pos !== undefined && pos.k >= h.startK;
    // `id: ""` sorts before every id: the hour's first row is included.
    const start = inside ? pos : { k: h.startK, id: "" };
    if (!oneHour && !inside && h.count >= AGENDA.bucketFrom) {
      const rows = b.source.after(start, AGENDA.bucketFrom).filter((e) => hourOf(e) === h.key);
      items.push(bucketItem(b, h, rows));
      times.push(placeOf(b.fmt, nowMs, h.startK).at);
      pos = { k: h.endK, id: PAST };
      continue;
    }
    const want = max - items.length;
    const rows = b.source.after(start, want + 1).filter((e) => hourOf(e) === h.key);
    for (const e of rows.slice(0, want)) {
      items.push(presentRow(e.r, place, b.rows));
      times.push(placeOf(b.fmt, nowMs, e.key).at);
      pos = { k: e.key, id: e.r.taskId };
    }
    if (rows.length > want) return { items, times, next: pos ?? null };
    pos = { k: h.endK, id: PAST };
  }
  return { items, times, next: null };
}

function bucketItem(b: Build, h: HourIndex, rows: readonly Keyed[]): Bucket {
  const soon = h.key.endsWith("Tsoon");
  const unplanned = h.key.endsWith("Tunplanned");
  const names = rows.slice(0, 3).map((e) => nameOf(e.r));
  const rest = h.count - names.length;
  const n = countText(h.count);
  const title = soon
    ? `${n} tasks ${dueTasksWait(b.needs) ? "due now" : "start within 5 minutes"}`
    : unplanned
      ? `${n} tasks not planned yet`
      : h.startK === h.endK
        ? `${n} tasks at ${b.fmt.time(h.startK)}`
        : `${n} tasks from ${b.fmt.time(h.startK)} to ${b.fmt.time(h.endK)}`;
  return {
    kind: "bucket",
    group: `hour:${h.key}`,
    time: soon ? "now" : unplanned ? "" : b.fmt.time(h.startK),
    title,
    line: `${names.join(", ")}${rest > 0 ? `, and ${countText(rest)} more` : ""}`,
    tags: [],
    band: soon || unplanned ? null : b.rows.bandAt(h.startK),
    count: h.count,
    acts: [show(`Show ${n}`, `hour:${h.key}`)],
  };
}

function dayTitle(b: Build, first: number): { title: string; date: string | null; jump: string } {
  const offset = b.fmt.dayOffset(first);
  const date = b.fmt.date(first);
  if (offset <= 0) return { title: WORDS.agenda.today, date, jump: WORDS.agenda.today };
  if (offset === 1) return { title: WORDS.agenda.tomorrow, date, jump: WORDS.agenda.tomorrow };
  return { title: date, date: null, jump: date.split(" ")[0]! };
}

/** One day group, or Later. `open`: draw its first items. */
function dayGroup(b: Build, g: { key: string; later: boolean; days: DayIndex[] }, open: boolean, projections: readonly { at: number; row: ProjectedRow }[]): Group & { jump: string } {
  const count = g.days.reduce((n, d) => n + d.count, 0);
  const first = g.days[0]!.first;
  const last = g.days[g.days.length - 1]!.last;
  const head = g.later ? { title: WORDS.agenda.later, date: null, jump: WORDS.agenda.later } : dayTitle(b, first);
  const sub = g.later ? `${countText(count)} · ${dayRange(b.fmt, first, last)}` : head.date ? `${head.date} · ${countText(count)}` : countText(count);
  const cleanest = g.later ? { text: WORDS.agenda.forecastMissing, band: null } : dayCleanest(b.points, b.fmt, g.days[0]!.key, b.now);
  let sections: Section[] = [];
  if (open) {
    const { items, times, next } = dayItems(b, g.days, g.later ? "later" : "waiting", null, AGENDA.dayItems);
    const tasksShown = items.reduce((n, i) => n + (i.kind === "bucket" ? i.count : 1), 0);
    const rest = count - tasksShown;
    // A series' next run shows in its day among the shown items: up to the last of them while more follow.
    const dayKeys = new Set(g.days.map((d) => d.key));
    const until = next ? (times[times.length - 1] ?? -Infinity) : Infinity;
    const extra = g.later ? [] : projections.filter((p) => dayKeys.has(dayKey(b.fmt, p.at)) && p.at <= until);
    const merged = [...items.map((item, i) => ({ item, at: times[i]! })), ...extra.map((p) => ({ item: p.row as Item, at: p.at }))]
      .sort((x, y) => x.at - y.at)
      .map((x) => x.item);
    const word = g.later ? "later" : head.title === WORDS.agenda.today ? "today" : head.title === WORDS.agenda.tomorrow ? "tomorrow" : `on ${head.title}`;
    sections = [
      {
        id: "items",
        title: null,
        items: merged,
        more: next && rest > 0 ? { label: `Show ${countText(rest)} more ${word}`, group: g.key, cursor: encodeCursor(next), count: rest, line: count > AGENDA.dayItems * 2 ? `showing ${countText(tasksShown)} of ${countText(count)}` : null } : null,
        note: null,
      },
    ];
  }
  return {
    id: g.key,
    kind: g.later ? "later" : "day",
    title: head.title,
    sub,
    count,
    cleanest,
    line: null,
    folded: !open,
    expand: open ? null : show(`Show ${countText(count)}`, g.key),
    acts: [],
    sections,
    jump: head.jump,
  };
}

// Jobs ───────────────────────────────────────────────────────────────────

/** The waiting run of each active job, after now, by job id (one read, one row per job). */
function jobPendingRuns(store: TaskStore, jobs: readonly JobRecord[], nowMs: number): Map<string, { at: number; r: TaskRecord<unknown> }> {
  const active = jobs.filter((j) => j.status === "active" && j.pendingTaskId);
  const out = new Map<string, { at: number; r: TaskRecord<unknown> }>();
  for (const r of getMany(store, active.map((j) => j.pendingTaskId!))) {
    const at = dueAt(r);
    if ((r.status !== "scheduled" && r.status !== "queued") || !(at > nowMs) || !r.jobId) continue;
    out.set(r.jobId, { at, r });
  }
  return out;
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
    const ended = h.ended > 0 ? `, ${countText(h.ended)} ended` : "";
    text = `Jobs: ${countText(h.active)} active${paused}${ended}${h.next ? ` · next ${plainText(h.next.title)} at ${shortWhen(fmt, h.next.at)}` : ""}`;
  }
  return { text, link: WORDS.jobs.title };
}

// Empty ──────────────────────────────────────────────────────────────────

const SOURCE_WORDS: Readonly<Record<string, string>> = {
  timezone: "chosen from your time zone",
  fallback: "the default: pick yours",
  setting: "chosen in Settings",
  config: "chosen in Settings",
  env: "set when Tidegap started",
  flag: "set when Tidegap started",
};

function emptyOf(f: AgendaForecast) {
  const entry = REGION_CATALOG[f.region];
  const name = entry ? `${entry.name} (${f.region})` : f.region;
  const data = isSample(f.forecast?.source) ? "Sample data, not a measurement." : f.forecast ? "Live data." : "No forecast yet.";
  return {
    title: "Nothing waiting.",
    body: "Your agents hand Tidegap work that can wait. Tidegap runs it at the cleanest hour of your grid before its deadline and keeps a carbon receipt.",
    steps: [
      { n: 1, title: "Queue a task from Claude Code", text: "Type this in any Claude Code session. Other agents use the schedule_task tool.", copy: "/tidegap:defer summarize my notes --by tomorrow 9am", action: null },
      { n: 2, title: "Or make a job that repeats", text: "A prompt or a command every day or week, each time at the cleanest hour.", copy: null, action: { key: "new_job", label: WORDS.acts.newJob } },
      { n: 3, title: "Check your grid", text: `${name}, ${SOURCE_WORDS[f.regionSource] ?? "chosen in Settings"}. ${data}`, copy: null, action: { key: "change_region", label: "Change region" } },
    ],
    footer: {
      lead: "Later, when you want it:",
      links: [
        { key: "notifications", label: "notifications on your phone" },
        { key: "limits", label: "Claude limits in the sidebar" },
        { key: "extension", label: "the browser extension" },
      ],
    },
  };
}

// The view ───────────────────────────────────────────────────────────────

async function build(ctx: ApiContext, params: URLSearchParams): Promise<Build> {
  const now = ctx.now?.() ?? new Date();
  const fmt = formatterFor(params, now);
  const query = (params.get("q") ?? "").slice(0, AGENDA.queryMax);
  const version = ctx.store.ledgerChangeCount();
  const [needs, forecast] = await Promise.all([readNeedsYou(ctx, now), agendaForecast(ctx)]);
  const listedJobs = ctx.store.listJobs({ status: [...LISTED_JOB_STATUSES] });
  const jobsList = listedJobs.filter((j) => j.status === "active" || j.status === "paused");
  const jobs = new Map(jobsList.map((j) => [j.jobId, j]));
  const jobRuns = jobPendingRuns(ctx.store, jobsList, now.getTime());
  const match = matcher(query, jobs);
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const running = ctx.store.list({ status: ["running", "submitted"] }).sort((a, z) => (a.status === z.status ? 0 : a.status === "running" ? -1 : 1));
  const statusCounts = ctx.store.countByStatus({ status: ["queued", "scheduled", "submitted", "running"] });
  const waiting = (statusCounts.queued ?? 0) + (statusCounts.scheduled ?? 0) + (statusCounts.submitted ?? 0);
  const runningN = statusCounts.running ?? 0;
  // Late tasks are waiting tasks: counted once.
  const dense = needs.counts.failed + needs.counts.new_results + runningN + waiting >= AGENDA.denseFrom;

  const memory = waitingMemory(ctx.store, needs, now, false);

  let source: RowSource;
  let entries: { key: number; count: number }[];
  const filterCuts: string[] = [];
  let filteredResults: TaskRecord<unknown>[] | null = null;
  if (match) {
    // A filter reads at most AGENDA.filterMax planned rows and new results; a cut is said, never silent.
    const planned = listWaitingAfter(ctx.store, nowIso, { limit: AGENDA.filterMax + 1 }).map((r) => ({ r, key: Date.parse(r.scheduledFor!) }));
    let rows = [...memory, ...planned];
    if (planned.length > AGENDA.filterMax) {
      // Searched every waiting task planned before the first one not read.
      const bound = planned[AGENDA.filterMax]!.key;
      rows = rows.filter((e) => e.key < bound);
      filterCuts.push(`the waiting tasks planned before ${shortWhen(fmt, bound)}`);
    }
    const kept = rows.filter((e) => match(e.r));
    source = memorySource(kept);
    entries = kept.map((e) => ({ key: e.key, count: 1 }));
    const results = listUnreadCompleted(ctx.store, { limit: AGENDA.filterMax + 1 });
    if (results.length > AGENDA.filterMax) filterCuts.push(`the newest ${countText(AGENDA.filterMax)} new results`);
    filteredResults = results.slice(0, AGENDA.filterMax).filter(match);
    if (needs.counts.failed > needs.failures.length) filterCuts.unshift(`the newest ${countText(needs.failures.length)} failures`);
  } else {
    ({ source, entries } = waitingRows(ctx.store, memory, now));
  }
  const points = forecast.forecast?.points ?? null;
  const rows: RowContext = {
    fmt,
    now,
    canReply: ctx.canReply !== false,
    serviceOff: serviceOff(needs.readiness),
    jobs,
    bandAt: bandLookup(points ?? []),
    holding: needs.holding,
    waits: needs.waits,
    runningSince: runningSince(ctx.store, running),
    jobNext: new Map([...jobRuns].map(([id, p]) => [id, new Date(p.at).toISOString()])),
    subheads: dense,
  };
  return { ctx, fmt, now, version, rows, needs, days: indexDays(entries, fmt, nowMs), source, forecast, points, match, filterCuts, filteredResults, running, waiting, runningN, dense, jobRuns, listedJobs };
}

/** One page of a group: `?group=<id>&cursor=<c>`. */
function groupPage(b: Build, group: string, cursor: Cursor | null): ApiResponse {
  const page = AGENDA.page;
  let items: Item[] = [];
  let next: Cursor | null = null;
  const offset = cursor?.m ?? 0;
  const inMemory = (rows: readonly TaskRecord<unknown>[], place: RowPlace, cause?: LateCause) => {
    items = rows.slice(offset, offset + page).map((r) => presentRow(r, place, b.rows, cause));
    next = offset + page < rows.length ? { m: offset + page } : null;
  };
  const failures = b.match ? b.needs.failures.filter(b.match) : b.needs.failures;
  if (group === "results") {
    const before = cursor?.at !== undefined ? { at: cursor.at, id: cursor.id ?? "" } : undefined;
    let rows: TaskRecord<unknown>[];
    if (b.filteredResults) {
      const all = b.filteredResults;
      const from = before ? all.findIndex((r) => (r.completedAt ?? "") < before.at || ((r.completedAt ?? "") === before.at && r.taskId < before.id)) : 0;
      rows = from < 0 ? [] : all.slice(from, from + page + 1);
    } else {
      rows = listUnreadCompleted(b.ctx.store, { ...(before ? { before } : {}), limit: page + 1 });
    }
    const shown = rows.slice(0, page);
    items = shown.map((r) => presentRow(r, "result", b.rows));
    const last = shown[shown.length - 1];
    next = rows.length > page && last ? { at: last.completedAt ?? "", id: last.taskId } : null;
  } else if (group === "failed") {
    const groups = failedGroups(failures);
    const slice = groups.slice(offset, offset + page);
    const full = new Map(getMany(b.ctx.store, slice.flatMap((g) => g.task_ids)).map((r) => [r.taskId, r]));
    items = slice.map((g) => failureItem(g, full, b)).filter((i): i is Item => i !== null);
    next = offset + page < groups.length ? { m: offset + page } : null;
  } else if (group.startsWith("failed:")) {
    const g = failedGroups(failures).find((x) => `failed:${causeKey(x.cause)}` === group);
    inMemory(g ? getMany(b.ctx.store, g.task_ids) : [], "failed");
  } else if (group === "late" || group.startsWith("late:")) {
    const cause = group === "late" ? undefined : (group.slice(5) as LateCause);
    const rows = b.needs.due.filter((r) => b.needs.causes.has(r.taskId) && (!cause || b.needs.causes.get(r.taskId) === cause) && (!b.match || b.match(r))).sort(byDue);
    items = rows.slice(offset, offset + page).map((r) => presentRow(r, "late", b.rows, b.needs.causes.get(r.taskId)));
    next = offset + page < rows.length ? { m: offset + page } : null;
  } else if (group === "running") {
    inMemory(b.match ? b.running.filter(b.match) : b.running, "running");
  } else if (group === "needs_you") {
    return { status: 400, body: { error: "needs_you has no pages; ask for failed, results or late" } };
  } else {
    const hour = group.startsWith("hour:") ? group.slice(5) : undefined;
    const keys = dayGroupKeys(b);
    const target = hour ? keys.find((k) => k.days.some((d) => hour.startsWith(`${d.key}T`))) : keys.find((k) => k.key === group);
    if (target) {
      const out = dayItems(b, target.days, target.later ? "later" : "waiting", cursor, page, hour);
      items = out.items;
      next = out.next;
    }
  }
  return { status: 200, body: { version: b.version, tz: b.fmt.zone, group, items, more: next ? { cursor: encodeCursor(next) } : null } };
}

// ── A task's place in its group (the task pane's "2 of 14 today") ─────────

/** Most rows of one group read to find a task's place in it. */
export const POSITION_MAX = 1_000;

/** Where a task sits in the list it was opened from: the words and its neighbours' ids. */
export interface ListPlace {
  text: string;
  previous: string | null;
  next: string | null;
}

const PLACE_WORDS: Readonly<Record<string, string>> = {
  failed: " failed",
  results: " new results",
  late: " late",
  running: " running",
  later: " later",
};

/**
 * The task's place in the Agenda group or section it was opened from (an
 * id the Agenda answer gave: `failed`, `results`, `late`, `running`,
 * `day:<date>`, `later`, `hour:…`, `failed:<key>`, `late:<cause>`), in the
 * Agenda's order: `2 of 14 today`, with the previous and next task ids.
 * Reads what the Agenda reads, plus at most {@link POSITION_MAX} rows of the
 * group; null for an unknown group, or a task not among those rows.
 */
export async function listPlace(ctx: ApiContext, params: URLSearchParams, group: string, taskId: string): Promise<ListPlace | null> {
  if (!GROUP_RE.test(group) || group === "needs_you") return null;
  const tz = params.get("tz");
  const b = await build(ctx, new URLSearchParams(tz ? { tz } : {}));
  const nowMs = b.now.getTime();
  let ids: string[] = [];
  let count = 0;
  let where = PLACE_WORDS[group] ?? "";
  if (group === "results") {
    ids = listUnreadCompleted(ctx.store, { limit: POSITION_MAX + 1 }).map((r) => r.taskId);
    count = b.needs.counts.new_results;
  } else if (group === "failed" || group.startsWith("failed:")) {
    const groups = failedGroups(b.needs.failures).filter((g) => group === "failed" || `failed:${causeKey(g.cause)}` === group);
    ids = groups.flatMap((g) => g.task_ids);
    count = group === "failed" ? b.needs.counts.failed : ids.length;
    if (group !== "failed") where = " with this cause";
  } else if (group === "late" || group.startsWith("late:")) {
    const cause = group === "late" ? undefined : group.slice(5);
    ids = b.needs.due.filter((r) => b.needs.causes.has(r.taskId) && (!cause || b.needs.causes.get(r.taskId) === cause)).sort(byDue).map((r) => r.taskId);
    count = ids.length;
    where = " late";
  } else if (group === "running") {
    ids = b.running.map((r) => r.taskId);
    count = ids.length;
  } else {
    const hour = group.startsWith("hour:") ? group.slice(5) : undefined;
    const target = hour ? dayGroupKeys(b).find((k) => k.days.some((d) => hour.startsWith(`${d.key}T`))) : dayGroupKeys(b).find((k) => k.key === group);
    if (!target) return null;
    const hours = target.days.flatMap((d) => [...d.hours.values()]).filter((h) => !hour || h.key === hour);
    if (hours.length === 0) return null;
    const startK = Math.min(...hours.map((h) => h.startK));
    const inGroup = (e: Keyed) => {
      const p = placeOf(b.fmt, nowMs, e.key);
      return hour ? p.hour === hour : target.days.some((d) => d.key === p.day);
    };
    ids = b.source
      .after({ k: startK, id: "" }, POSITION_MAX + 1)
      .filter(inGroup)
      .map((e) => e.r.taskId);
    count = hours.reduce((n, h) => n + h.count, 0);
    // An hour's bucket counts its own tasks: no day word.
    if (!hour && target.key.startsWith("day:")) {
      const first = target.days[0]!.first;
      const word = b.fmt.day(first);
      where = word === "today" || word === "tomorrow" ? ` ${word}` : ` on ${b.fmt.date(first)}`;
    }
  }
  const i = ids.indexOf(taskId);
  if (i < 0 || i >= POSITION_MAX) return null;
  return { text: `${countText(i + 1)} of ${countText(Math.max(count, ids.length))}${where}`, previous: ids[i - 1] ?? null, next: ids[i + 1] ?? null };
}

/**
 * `GET /api/view/agenda[?tz=&q=]`: the Agenda; `?group=<id>[&cursor=<c>]`:
 * one page of a group (its items and the cursor of the next page).
 */
export async function agendaView(ctx: ApiContext, params: URLSearchParams): Promise<ApiResponse> {
  const group = params.get("group");
  if (group !== null && !GROUP_RE.test(group)) return { status: 400, body: { error: "unknown group" } };
  const cursor = decodeCursor(params.get("cursor"));
  if (cursor === undefined) return { status: 400, body: { error: "bad cursor" } };
  const b = await build(ctx, params);
  if (group !== null) return groupPage(b, group, cursor);

  const { fmt, now, dense } = b;
  const nowMs = now.getTime();
  const needsYou = needsYouGroup(b);
  const running = runningGroup(b);
  // The first waiting rows: a series' next run comes from them.
  const head = b.source.after(undefined, AGENDA.dayItems * 2).map((e) => e.r);
  const keys = dayGroupKeys(b);
  const openN = dense ? AGENDA.openDaysDense : AGENDA.openDays;
  const projections = head
    .filter((r) => r.repeat && r.repeat !== "none")
    .map((r) => projectedNext(r, b.rows))
    .filter((p): p is { at: number; row: ProjectedRow } => p !== null);
  // Open by day offset: Today and Tomorrow (Today only when dense), never a later day in their place.
  const days = keys.map((k) => dayGroup(b, k, !k.later && fmt.dayOffset(k.days[0]!.first) < openN, projections));

  const groups: Group[] = [...(needsYou.count > 0 ? [needsYou] : []), ...(running ? [running] : []), ...days.map(({ jump: _jump, ...g }) => g)];
  const jumps = dense
    ? [
        ...(needsYou.count > 0 ? [{ group: "needs_you", label: WORDS.agenda.needsYou, count: needsYou.count }] : []),
        ...(running ? [{ group: "running", label: WORDS.agenda.running, count: running.count }] : []),
        ...days.map((d) => ({ group: d.id, label: d.jump, count: d.count })),
      ]
    : [];

  // The next run: the first planned waiting time after now, over every hour (not a day's first, which a due row sets to now).
  let nextAt: number | undefined;
  for (const d of b.days.values()) for (const h of d.hours.values()) if (h.startK > nowMs && (nextAt === undefined || h.startK < nextAt)) nextAt = h.startK;
  const sub =
    b.waiting === 0
      ? WORDS.agenda.nothingWaiting
      : `${countText(b.waiting)} waiting${b.rows.serviceOff ? " · none can start" : nextAt !== undefined ? ` · next run ${shortWhen(fmt, nextAt)}` : ""}`;
  const query = (params.get("q") ?? "").slice(0, AGENDA.queryMax);
  const shownTasks = groups.reduce((n, g) => n + g.count, 0);
  const empty = !b.match && b.waiting === 0 && b.runningN === 0 && needsYou.count === 0;
  return {
    status: 200,
    body: {
      version: b.version,
      tz: fmt.zone,
      generated_at: now.toISOString(),
      title: WORDS.nav.agenda,
      sub,
      dense,
      // The counts of `/api/summary`'s `needs_you` and the needs-you view, read by the same reader at the same instant.
      needs_you: b.needs.counts,
      strip: empty ? null : stripOf(b.forecast, fmt, now),
      filter: empty
        ? null
        : {
            query,
            open: dense || query !== "",
            placeholder: WORDS.agenda.filterHint,
            line: b.match
              ? `${plural(shownTasks, "task matches", "tasks match")} “${query.trim()}”.${b.filterCuts.length > 0 ? ` Searched only ${listText(b.filterCuts)}.` : ""}`
              : null,
          },
      jumps,
      groups: empty ? [] : groups,
      // The pending runs the Agenda read for its rows; the rule reads only the others.
      jobs_line: jobsLine(jobsHealth(ctx, b.listedJobs, now, [...b.jobRuns.values()].map((p) => p.r)), fmt),
      empty: empty ? emptyOf(b.forecast) : null,
    },
  };
}
