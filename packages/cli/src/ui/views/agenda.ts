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
 * waiting rows, and only the rows it shows; a group pages by cursor
 * (`?group=<id>&cursor=<c>`). At 20,000 tasks it holds 200 visible rows.
 */

import { REGION_CATALOG, taskActions, taskProvider, type JobRecord, type TaskRecord, type TaskStore } from "@tidegap/core";

import { taskSummary } from "../../commands/queue.js";
import { cachedForecast, regionNow, type ApiContext, type ApiResponse, type ForecastBody } from "../api.js";
import { nextCleanWindow, type ForecastPoint } from "../summary.js";
import type { ActionState } from "./actions.js";
import {
  dueAt,
  failedGroups,
  failedMoreLine,
  lateGroups,
  notReadyLine,
  plural,
  readNeedsYou,
  serviceOff,
  type FailedGroup,
  type LateCause,
  type NeedsYouRead,
} from "./needs-you.js";
import { presentRow, projectedNext, runnerName, shortWhen, type Band, type ProjectedRow, type Row, type RowAct, type RowContext, type RowPlace, type Tag } from "./rows.js";
import { bandOf, countText, formatterFor, WORDS, type Formatter } from "./words.js";

/** The sizes the Agenda folds at. */
export const AGENDA = {
  /** Items an open day shows before "Show N more". */
  dayItems: 4,
  /** New results shown in "Needs you" (fewer at volume). */
  results: 3,
  resultsDense: 2,
  /** Failure and late items shown in "Needs you" before "Show N more". */
  needsItems: 5,
  /** Tasks planned in one hour that fold into one bucket row. */
  bucketFrom: 3,
  /** From this many tasks in all (needs you, running, waiting), the Agenda is dense: jump chips, sub-heads, fewer open groups. */
  denseFrom: 30,
  /** Open days: Today and Tomorrow; at volume Today only. */
  openDays: 2,
  openDaysDense: 1,
  /** Days from today that get their own group; beyond, "Later". */
  weekDays: 7,
  /** Items in one page of a group. */
  page: 50,
  /** Ids one group act carries. */
  bulkMax: 200,
  /** Waiting rows a filter reads. */
  filterMax: 1000,
  /** Longest filter text. */
  queryMax: 200,
  /** Forecast hours of the ribbon. */
  ribbonHours: 72,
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
  /** How many items are not shown. */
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
  /** The sentence of the problem that stops tasks (Needs you only), or null. */
  line: string | null;
  folded: boolean;
  /** What opens a folded group. */
  expand: ShowAct | null;
  acts: BulkAct[];
  sections: Section[];
}

// ── Cursors and group ids ──────────────────────────────────────────────

/** A position in a group: an offset into an in-memory list, or a row of the ledger's order. */
interface Cursor {
  /** Offset into the in-memory list (due rows, failures, late rows, running rows). */
  m?: number;
  /** The last row shown: its order key (planned or finish time, `''` for none) and id. */
  at?: string;
  id?: string;
}

function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString("base64url");
}

function decodeCursor(raw: string | null): Cursor | null | undefined {
  if (raw === null || raw === "") return null;
  if (raw.length > 400) return undefined;
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (!c || typeof c !== "object" || Array.isArray(c)) return undefined;
    const { m, at, id } = c as Record<string, unknown>;
    if (m !== undefined && !(Number.isInteger(m) && (m as number) >= 0)) return undefined;
    if (at !== undefined && typeof at !== "string") return undefined;
    if (id !== undefined && typeof id !== "string") return undefined;
    return { ...(m !== undefined ? { m: m as number } : {}), ...(typeof at === "string" ? { at } : {}), ...(typeof id === "string" ? { id } : {}) };
  } catch {
    return undefined;
  }
}

const GROUP_RE = /^(?:needs_you|failed|results|late|running|later|day:\d{4}-\d{2}-\d{2}|hour:\d{4}-\d{2}-\d{2}T\d{2}|failed:[0-9a-f]{8}|late:(?:cannot_run|waits_for|asleep|not_started))$/;

// ── Time ───────────────────────────────────────────────────────────────

const DAY_KEY_BY_ZONE = new Map<string, Intl.DateTimeFormat>();

/** `2026-12-05`: the calendar day of `ms` in the answer's zone. */
function dayKey(fmt: Formatter, ms: number): string {
  let f = DAY_KEY_BY_ZONE.get(fmt.zone);
  if (!f) DAY_KEY_BY_ZONE.set(fmt.zone, (f = new Intl.DateTimeFormat("en-CA", { timeZone: fmt.zone, year: "numeric", month: "2-digit", day: "2-digit" })));
  return f.format(ms);
}

/** `2026-12-05T21`: the wall-clock hour of `ms`. */
function hourKey(fmt: Formatter, ms: number): string {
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

// ── The forecast ───────────────────────────────────────────────────────

export interface AgendaForecast {
  region: string;
  regionSource: string;
  /** Null when the feed failed. */
  forecast: ForecastBody | null;
}

/**
 * The region and its 72-hour forecast, from the server's forecast cache
 * (one feed call per region per 10 minutes, shared with `/api/forecast`);
 * the Timeline view reads it too. A feed failure is a null forecast.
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

const HOUR_MS = 3_600_000;

/** The band of the forecast hour that holds `ms`, or null outside the forecast. */
function bandLookup(points: readonly ForecastPoint[]): (ms: number) => Band | null {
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
function isSample(source: string | undefined): boolean {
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

/** The cleanest forecast hour of one day still ahead, or the sentence for none. */
function cleanestOf(points: readonly ForecastPoint[] | null, fmt: Formatter, key: string, now: Date): { text: string; band: Band | null } {
  let best: { at: number; g: number } | null = null;
  for (const p of points ?? []) {
    const at = Date.parse(p.t);
    if (!Number.isFinite(at) || at + HOUR_MS <= now.getTime() || dayKey(fmt, at) !== key) continue;
    if (!best || p.g < best.g) best = { at, g: p.g };
  }
  if (!best) return { text: WORDS.agenda.forecastMissing, band: null };
  // The hour under way: "cleanest now", not an hour that began before now.
  return { text: best.at <= now.getTime() ? "cleanest now" : `cleanest ${fmt.time(best.at)}`, band: bandOf(best.g) };
}

// ── The waiting index: counts per day and hour without the rows ────────

/** Waiting tasks planned at one stored time (`iso` null: none, which runs now). */
interface Slot {
  iso: string | null;
  at: number;
  count: number;
}

interface HourIndex {
  count: number;
  startIso: string;
  endIso: string;
  at: number;
}

interface DayIndex {
  key: string;
  first: number;
  last: number;
  count: number;
  /** Hour key to its count, its first and last stored time (`''` for none) and when it starts. */
  hours: Map<string, HourIndex>;
}

/** Where the rows the days show come from: the ledger, or the rows a filter matched. */
interface RowSource {
  /** Rows after `cursor` in the ledger's order (planned time, `''` for none, then id). */
  after(cursor: { at: string; id: string } | undefined, limit: number): TaskRecord<unknown>[];
}

function ledgerSource(store: TaskStore, nowIso: string): RowSource {
  return { after: (cursor, limit) => store.listWaitingAfter(nowIso, { ...(cursor ? { cursor } : {}), limit }) };
}

function orderKey(r: TaskRecord<unknown>): string {
  return r.scheduledFor ?? "";
}

function memorySource(rows: readonly TaskRecord<unknown>[]): RowSource {
  const sorted = [...rows].sort((a, b) => (orderKey(a) < orderKey(b) ? -1 : orderKey(a) > orderKey(b) ? 1 : a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0));
  return {
    after: (cursor, limit) =>
      sorted.filter((r) => !cursor || orderKey(r) > cursor.at || (orderKey(r) === cursor.at && r.taskId > cursor.id)).slice(0, limit),
  };
}

function slotsOfRows(rows: readonly TaskRecord<unknown>[], now: number): Slot[] {
  const by = new Map<string | null, Slot>();
  for (const r of rows) {
    const iso = r.scheduledFor ?? null;
    const slot = by.get(iso) ?? { iso, at: iso ? Date.parse(iso) : now, count: 0 };
    slot.count++;
    by.set(iso, slot);
  }
  return [...by.values()];
}

/**
 * The days of the waiting rows: their counts and hours from `slots` (the
 * rows after now, counted per planned time), plus `soon`, the due rows that
 * start within 5 minutes (counted in their day, drawn before its hours).
 */
function indexDays(slots: readonly Slot[], soon: readonly TaskRecord<unknown>[], fmt: Formatter, now: number): Map<string, DayIndex> {
  const days = new Map<string, DayIndex>();
  for (const r of soon) {
    const at = Math.max(dueAt(r) || 0, now);
    const key = dayKey(fmt, at);
    const day = days.get(key) ?? { key, first: at, last: at, count: 0, hours: new Map() };
    day.first = Math.min(day.first, at);
    day.last = Math.max(day.last, at);
    day.count++;
    days.set(key, day);
  }
  for (const s of [...slots].sort((a, b) => (a.iso ?? "") < (b.iso ?? "") ? -1 : 1)) {
    const at = Number.isFinite(s.at) ? Math.max(s.at, now) : now;
    const key = dayKey(fmt, at);
    const day = days.get(key) ?? { key, first: at, last: at, count: 0, hours: new Map() };
    day.first = Math.min(day.first, at);
    day.last = Math.max(day.last, at);
    day.count += s.count;
    const hour = s.iso === null ? `${key}Tnow` : hourKey(fmt, at);
    const iso = s.iso ?? "";
    const h = day.hours.get(hour) ?? { count: 0, startIso: iso, endIso: iso, at };
    h.count += s.count;
    if (iso < h.startIso) h.startIso = iso;
    if (iso > h.endIso) h.endIso = iso;
    h.at = Math.min(h.at, at);
    day.hours.set(hour, h);
    days.set(key, day);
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
  /** Due rows that are not late: they start within 5 minutes, in Today. */
  dueSoon: TaskRecord<unknown>[];
  days: Map<string, DayIndex>;
  source: RowSource;
  forecast: AgendaForecast;
  points: ForecastPoint[] | null;
  match: ((r: TaskRecord<unknown>) => boolean) | null;
  /** A filter read stopped at its limit. */
  filterCut: boolean;
  running: TaskRecord<unknown>[];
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
    const events = store.listTaskEvents(r.taskId);
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]!.kind === "dispatched") {
        out.set(r.taskId, events[i]!.at);
        break;
      }
    }
  }
  return out;
}

/** A short stable key of a failure cause, for its group id. */
function causeKey(cause: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < cause.length; i++) h = Math.imul(h ^ cause.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
}

// Needs you ──────────────────────────────────────────────────────────────

function failureItem(g: FailedGroup, full: ReadonlyMap<string, TaskRecord<unknown>>, b: Build): Item | null {
  const group = `failed:${causeKey(g.cause)}`;
  const first = full.get(g.task_ids[0]!);
  if (g.count === 1) return first ? presentRow(first, "failed", b.rows) : null;
  const members = g.task_ids.map((id) => full.get(id)).filter((r): r is TaskRecord<unknown> => !!r);
  const retryable = members.filter((r) => !r.readAt && taskActions(r).retry && taskProvider(r) !== "command").map((r) => r.taskId);
  const names = members.slice(0, 3).map((r) => `${String(taskSummary(r).display_title)}${r.completedAt ? ` (${b.fmt.time(r.completedAt)})` : ""}`);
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
  const holding = b.needs.holding;
  if (cause === "waits_for" && holding) acts.push({ key: "open_task", label: WORDS.acts.openRunningTask, state: allowed, task_id: holding.task_id });
  acts.push(show(`Show ${countText(rows.length)}`, group));
  return { kind: "bucket", group, time: plural(rows.length, "task", "tasks"), title: line, line: null, tags: [], band: null, count: rows.length, acts };
}

function needsYouGroup(b: Build, dense: boolean): Group {
  const { needs, fmt, now, ctx } = b;
  const counts = needs.counts;
  const failures = b.match ? needs.failures.filter(b.match) : needs.failures;
  const groups = failedGroups(failures);
  const lateRows = needs.due.filter((r) => needs.causes.has(r.taskId) && (!b.match || b.match(r)));
  const late = lateGroups(lateRows, needs.causes, needs.holding, fmt, now);
  const failedN = b.match ? failures.length : counts.failed;
  const lateN = lateRows.length;

  // Failures: the first items, each a row or a bucket of one cause.
  const shownFailed = groups.slice(0, AGENDA.needsItems);
  const full = new Map(ctx.store.getMany(shownFailed.flatMap((g) => g.task_ids)).map((r) => [r.taskId, r]));
  const failedItems = shownFailed.map((g) => failureItem(g, full, b)).filter((i): i is Item => i !== null);
  const failedRest = groups.length - shownFailed.length;
  const failedMore = failedMoreLine(Math.max(0, counts.failed - needs.failures.length));

  // New results: the newest few, the rest by cursor.
  const resultsShown = dense ? AGENDA.resultsDense : AGENDA.results;
  const resultRows = b.match
    ? ctx.store.listUnreadCompleted({ limit: AGENDA.filterMax }).filter(b.match)
    : ctx.store.listUnreadCompleted({ limit: resultsShown });
  const resultsN = b.match ? resultRows.length : counts.new_results;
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
      more: failedRest > 0 ? { label: `Show ${countText(failedRest)} more ${failedRest === 1 ? "failure" : "failures"}`, group: "failed", cursor: encodeCursor({ m: shownFailed.length }), count: failedRest, line: failedMore } : failedMore ? { label: "", group: "failed", cursor: null, count: 0, line: failedMore } : null,
    });
  }
  if (resultsN > 0) {
    sections.push({
      id: "results",
      title: sub(WORDS.agenda.newResults, resultsN),
      items: results.map((r) => presentRow(r, "result", b.rows)),
      more: resultsRest > 0 && lastResult ? { label: `Show ${countText(resultsRest)} more ${resultsRest === 1 ? "result" : "results"}`, group: "results", cursor: encodeCursor({ at: lastResult.completedAt ?? "", id: lastResult.taskId }), count: resultsRest, line: null } : null,
    });
  }
  if (lateN > 0) sections.push({ id: "late", title: sub(WORDS.agenda.late, lateN), items: lateItems, more: null });

  const acts: BulkAct[] = [];
  if (failedN > 1 && !b.match) {
    const ids = needs.failures.slice(-AGENDA.bulkMax).map((r) => r.taskId).reverse();
    const label = ids.length < counts.failed ? `Dismiss the newest ${countText(ids.length)} failures` : `Dismiss ${plural(ids.length, "failure", "failures")}`;
    acts.push({ key: "bulk", label, state: allowed, bulk: { act: "dismiss", group: "failed", ids } });
  }
  if (resultsN > 1 && !b.match) {
    const ids = ctx.store.unreadCompletedIds(AGENDA.bulkMax);
    const label = ids.length < counts.new_results ? `Mark the newest ${countText(ids.length)} results read` : `Mark ${plural(ids.length, "result", "results")} read`;
    acts.push({ key: "bulk", label, state: allowed, bulk: { act: "read", group: "results", ids } });
  }
  const count = failedN + resultsN + lateN;
  return {
    id: "needs_you",
    kind: "needs_you",
    title: WORDS.agenda.needsYou,
    sub: countText(count),
    count,
    cleanest: null,
    line: notReadyLine(needs.readiness, needs.holding, fmt, now),
    folded: false,
    expand: null,
    acts,
    sections,
  };
}

// Running ────────────────────────────────────────────────────────────────

function runningGroup(b: Build, dense: boolean): Group | null {
  const rows = b.match ? b.running.filter(b.match) : b.running;
  if (rows.length === 0) return null;
  const folded = dense;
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
    sections: folded ? [] : [{ id: "items", title: null, items: rows.slice(0, AGENDA.page).map((r) => presentRow(r, "running", b.rows)), more: rows.length > AGENDA.page ? { label: `Show ${countText(rows.length - AGENDA.page)} more running`, group: "running", cursor: encodeCursor({ m: AGENDA.page }), count: rows.length - AGENDA.page, line: null } : null }],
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

/**
 * Items of one day (or Later, or one hour) after `cursor`, at most `max`:
 * the due rows that start within 5 minutes first (Today only), then the
 * waiting rows in planned order, an hour with {@link AGENDA.bucketFrom} or
 * more tasks as one bucket (unless one hour is asked for). Reads only the
 * rows it shows, plus one to see where an hour ends, and three titles per
 * bucket. Returns the items, their times, and the cursor after them (null
 * at the end).
 */
function dayItems(b: Build, days: readonly DayIndex[], place: RowPlace, cursor: Cursor | null, max: number, oneHour?: string): { items: Item[]; times: number[]; next: Cursor | null } {
  const items: Item[] = [];
  const times: number[] = [];
  const nowMs = b.now.getTime();
  const keys = new Set(days.map((d) => d.key));
  const soon = oneHour ? [] : b.dueSoon.filter((r) => keys.has(dayKey(b.fmt, Math.max(dueAt(r) || 0, nowMs))));
  let m = cursor?.m ?? 0;
  for (; m < soon.length && items.length < max; m++) {
    items.push(presentRow(soon[m]!, "waiting", b.rows));
    times.push(nowMs);
  }
  let pos = cursor?.at !== undefined ? { at: cursor.at, id: cursor.id ?? "" } : undefined;
  const hours = days
    .flatMap((d) => [...d.hours])
    .filter(([k]) => !oneHour || k === oneHour)
    .sort(([, x], [, y]) => (x.startIso < y.startIso ? -1 : x.startIso > y.startIso ? 1 : 0))
    // An hour the cursor is past: every row of it was shown.
    .filter(([, h]) => !pos || pos.at < h.endIso || (pos.at === h.endIso && pos.id !== PAST));
  const here = () => ({ m, ...(pos ? { at: pos.at, id: pos.id } : {}) });
  if (items.length >= max) return { items, times, next: m < soon.length || hours.length > 0 ? here() : null };
  for (let i = 0; i < hours.length; i++) {
    const [hour, h] = hours[i]!;
    if (items.length >= max) return { items, times, next: here() };
    const inside = pos !== undefined && pos.at >= h.startIso;
    const start = inside ? pos : h.startIso === "" ? undefined : { at: h.startIso, id: "" };
    const past = { at: h.endIso, id: PAST };
    if (!oneHour && !inside && h.count >= AGENDA.bucketFrom) {
      const rows = b.source.after(start, AGENDA.bucketFrom).filter((r) => hourOf(b, r) === hour);
      items.push(bucketItem(b, hour, h.count, rows));
      times.push(h.at);
      pos = past;
      continue;
    }
    const want = max - items.length;
    const rows = b.source.after(start, want + 1).filter((r) => hourOf(b, r) === hour);
    for (const r of rows.slice(0, want)) {
      items.push(presentRow(r, place, b.rows));
      times.push(Math.max(Date.parse(r.scheduledFor ?? "") || nowMs, nowMs));
      pos = { at: orderKey(r), id: r.taskId };
    }
    if (rows.length > want) return { items, times, next: here() };
    pos = past;
  }
  return { items, times, next: null };
}

/** A cursor id after every task id: the cursor is past each row of its time. */
const PAST = "\uffff";

/** The hour key of a waiting row, as the index keys it. */
function hourOf(b: Build, r: TaskRecord<unknown>): string {
  if (!r.scheduledFor) return `${dayKey(b.fmt, b.now.getTime())}Tnow`;
  return hourKey(b.fmt, Math.max(Date.parse(r.scheduledFor), b.now.getTime()));
}

function bucketItem(b: Build, hour: string, count: number, rows: readonly TaskRecord<unknown>[]): Bucket {
  const at = rows[0] ? Math.max(Date.parse(rows[0].scheduledFor ?? "") || b.now.getTime(), b.now.getTime()) : b.now.getTime();
  const time = hour.endsWith("Tnow") ? "now" : `${hour.slice(-2)}:00`;
  const names = rows.slice(0, 3).map((r) => String(taskSummary(r).display_title));
  const rest = count - names.length;
  return {
    kind: "bucket",
    group: `hour:${hour}`,
    time: hour.endsWith("Tnow") ? "now" : b.fmt.time(at),
    title: hour.endsWith("Tnow") ? `${countText(count)} tasks start within 5 minutes` : `${countText(count)} tasks at ${time}`,
    line: `${names.join(", ")}${rest > 0 ? `, and ${countText(rest)} more` : ""}`,
    tags: [],
    band: hour.endsWith("Tnow") ? null : b.rows.bandAt(at),
    count,
    acts: [show(`Show ${countText(count)}`, `hour:${hour}`)],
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
  const cleanest = g.later ? { text: WORDS.agenda.forecastMissing, band: null } : cleanestOf(b.points, b.fmt, g.days[0]!.key, b.now);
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

/** "Jobs: 4 active · next Nightly report at 02:00", "Jobs: 200 · 3 need you (1 paused after 3 failures)", or null without jobs. */
function jobsLine(jobs: readonly JobRecord[], next: { title: string; at: number } | null, fmt: Formatter): { text: string; link: string } | null {
  const active = jobs.filter((j) => j.status === "active");
  const paused = jobs.filter((j) => j.status === "paused");
  const total = active.length + paused.length;
  if (total === 0) return null;
  const autoPaused = paused.filter((j) => j.consecutiveFailures >= 3).length;
  const failing = active.filter((j) => j.lastOutcome === "failed").length;
  const need = failing + autoPaused;
  let text: string;
  if (need > 0) text = `Jobs: ${countText(total)} · ${countText(need)} ${need === 1 ? "needs" : "need"} you${autoPaused > 0 ? ` (${countText(autoPaused)} paused after 3 failures)` : ""}`;
  else text = `Jobs: ${countText(active.length)} active${paused.length > 0 ? `, ${countText(paused.length)} paused` : ""}${next ? ` · next ${next.title} at ${shortWhen(fmt, next.at)}` : ""}`;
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
  const jobsList = ctx.store.listJobs({ status: ["active", "paused"] });
  const jobs = new Map(jobsList.map((j) => [j.jobId, j]));
  const match = matcher(query, jobs);
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const running = ctx.store.list({ status: ["running", "submitted"] }).sort((a, z) => (a.status === z.status ? 0 : a.status === "running" ? -1 : 1));
  const dueSoon = needs.due.filter((r) => !needs.causes.has(r.taskId) && (!match || match(r))).sort(byDue);
  let source: RowSource;
  let slots: Slot[];
  let filterCut = false;
  if (match) {
    const read = ctx.store.listWaitingAfter(nowIso, { limit: AGENDA.filterMax });
    filterCut = read.length >= AGENDA.filterMax;
    const rows = read.filter(match);
    source = memorySource(rows);
    slots = slotsOfRows(rows, nowMs);
  } else {
    source = ledgerSource(ctx.store, nowIso);
    slots = ctx.store.countWaitingAfter(nowIso).map((c) => ({ iso: c.at, at: c.at === null ? nowMs : Date.parse(c.at), count: c.count }));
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
    runningSince: runningSince(ctx.store, running),
  };
  return { ctx, fmt, now, version, rows, needs, dueSoon, days: indexDays(slots, dueSoon, fmt, nowMs), source, forecast, points, match, filterCut, running };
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
    const rows = b.match
      ? b.ctx.store.listUnreadCompleted({ ...(before ? { before } : {}), limit: AGENDA.filterMax }).filter(b.match)
      : b.ctx.store.listUnreadCompleted({ ...(before ? { before } : {}), limit: page + 1 });
    const shown = rows.slice(0, page);
    items = shown.map((r) => presentRow(r, "result", b.rows));
    const last = shown[shown.length - 1];
    next = rows.length > page && last ? { at: last.completedAt ?? "", id: last.taskId } : null;
  } else if (group === "failed") {
    const groups = failedGroups(failures);
    const slice = groups.slice(offset, offset + page);
    const full = new Map(b.ctx.store.getMany(slice.flatMap((g) => g.task_ids)).map((r) => [r.taskId, r]));
    items = slice.map((g) => failureItem(g, full, b)).filter((i): i is Item => i !== null);
    next = offset + page < groups.length ? { m: offset + page } : null;
  } else if (group.startsWith("failed:")) {
    const g = failedGroups(failures).find((x) => `failed:${causeKey(x.cause)}` === group);
    inMemory(g ? b.ctx.store.getMany(g.task_ids) : [], "failed");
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
    const target = hour ? keys.find((k) => k.days.some((d) => hour.startsWith(d.key))) : keys.find((k) => k.key === group);
    if (target) {
      const out = dayItems(b, target.days, target.later ? "later" : "waiting", cursor, page, hour);
      items = out.items;
      next = out.next;
    }
  }
  return { status: 200, body: { version: b.version, tz: b.fmt.zone, group, items, more: next ? { cursor: encodeCursor(next) } : null } };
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

  const { fmt, now } = b;
  const counts = b.needs.counts;
  const statusCounts = ctx.store.countByStatus({ status: ["queued", "scheduled", "submitted", "running"] });
  const waiting = (statusCounts.queued ?? 0) + (statusCounts.scheduled ?? 0) + (statusCounts.submitted ?? 0);
  // Late tasks are waiting tasks: counted once.
  const total = counts.failed + counts.new_results + (statusCounts.running ?? 0) + waiting;
  const dense = total >= AGENDA.denseFrom;
  b.rows = { ...b.rows, subheads: dense };

  const needsYou = needsYouGroup(b, dense);
  const running = runningGroup(b, dense);
  // The first waiting rows: a series' next run and the next job run come from them.
  const head = [...b.dueSoon, ...b.source.after(undefined, AGENDA.dayItems * 2)];
  const keys = dayGroupKeys(b);
  const openN = dense ? AGENDA.openDaysDense : AGENDA.openDays;
  const repeating = head.filter((r) => r.repeat && r.repeat !== "none");
  const projections = repeating.map((r) => projectedNext(r, b.rows)).filter((p): p is { at: number; row: ProjectedRow } => p !== null);
  const days = keys.map((k, i) => dayGroup(b, k, !k.later && i < openN, projections));

  const groups: Group[] = [...(needsYou.count > 0 || needsYou.line ? [needsYou] : []), ...(running ? [running] : []), ...days.map(({ jump: _jump, ...g }) => g)];
  const jumps = dense
    ? [
        ...(needsYou.count > 0 ? [{ group: "needs_you", label: WORDS.agenda.needsYou, count: needsYou.count }] : []),
        ...(running ? [{ group: "running", label: WORDS.agenda.running, count: running.count }] : []),
        ...days.map((d) => ({ group: d.id, label: d.jump, count: d.count })),
      ]
    : [];

  // The next run: the first waiting time after now.
  const nextAt = [...b.days.values()].map((d) => d.first).filter((t) => t > now.getTime()).sort((x, y) => x - y)[0];
  const nextJob = head.find((r) => r.jobId && dueAt(r) > now.getTime());
  const sub = waiting === 0 ? WORDS.agenda.nothingWaiting : `${countText(waiting)} waiting${nextAt !== undefined ? ` · next run ${shortWhen(fmt, nextAt)}` : ""}`;
  const query = (params.get("q") ?? "").slice(0, AGENDA.queryMax);
  const shownTasks = groups.reduce((n, g) => n + g.count, 0);
  const empty = !b.match && waiting === 0 && (statusCounts.running ?? 0) === 0 && needsYou.count === 0;
  return {
    status: 200,
    body: {
      version: b.version,
      tz: fmt.zone,
      generated_at: now.toISOString(),
      title: WORDS.nav.agenda,
      sub,
      dense,
      strip: stripOf(b.forecast, fmt, now),
      filter: {
        query,
        open: dense || query !== "",
        placeholder: WORDS.agenda.filterHint,
        line: b.match ? `${plural(shownTasks, "task matches", "tasks match")} “${query.trim()}”${b.filterCut ? `. Searched the next ${countText(AGENDA.filterMax)} waiting tasks.` : "."}` : null,
      },
      jumps,
      groups: empty ? [] : groups,
      jobs_line: jobsLine(
        [...b.rows.jobs.values()],
        nextJob ? { title: b.rows.jobs.get(nextJob.jobId!)?.title ?? String(taskSummary(nextJob).display_title), at: dueAt(nextJob) } : null,
        fmt,
      ),
      empty: empty ? emptyOf(b.forecast) : null,
    },
  };
}
