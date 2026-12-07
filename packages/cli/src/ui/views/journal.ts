/**
 * `GET /api/view/journal` (redesign U32): every finished task (completed,
 * failed, cancelled), newest first, grouped by day, ready to draw: the
 * header's counts, the search and its sentence, the Status / Job / Date /
 * Runner filters with their labels and options, "New only", "Mark all
 * read", the day groups with their exact counts, the marked words of a
 * search, the end line with "Load 1,000 older" and "Jump to a date…", and
 * the empty and no-match states. The page counts, sorts and words nothing.
 *
 * Volume (KTD5): one page holds at most `limit` rows (1,000). SQL narrows,
 * JavaScript orders: the ledger pages only rows whose finish time is in
 * both cores' form, by the stored text, which sorts as the time; every
 * other row (no finish time, another form: no current writer makes them)
 * is read whole and placed in memory by `Date.parse`, and the two merge by
 * one key. The counts are one statement. A search (`q`) is a `LIKE` over
 * the title, the prompt and the job's title, and over the result text and
 * the error; the two reads (a row matches one of them, never both) merge
 * into one stream by the same key before a page is cut, so each day shows
 * once and a cursor is one place in one order. No full-text index
 * (deferred).
 */

import { countFinished, type FinishedFilter, type FinishedStatus, listFinishedOdd, listFinishedPage, listTaskEventsOf, localToUtcMs, type TaskRecord, unreadCompletedIds } from "@tidegap/core";

import type { ApiContext, ApiResponse } from "../api.js";
import type { ActionState } from "./actions.js";
import { dayKey, type ListPlace, POSITION_MAX } from "./agenda.js";
import { plural, RUNNER_NAMES } from "./needs-you.js";
import { clipEnd, LINE_MAX, presentFinished, type FinishedRow } from "./rows.js";
import { countText, formatterFor, plainText, WORDS, type Formatter } from "./words.js";

export const JOURNAL = {
  /** Rows of one page ("Load 1,000 older"). */
  page: 1_000,
  /** Rows the page keeps drawn at most: past them the newest pages leave it ("Back to newest" brings them back). */
  rowsMax: 3_000,
  /** Longest search text. */
  queryMax: 200,
  /** Ids "Mark all read" carries (the bulk act's limit). */
  bulkMax: 200,
  /** Characters a result-only match shows before the matched words. */
  before: 60,
  /** Longest job name in a filter option or label. */
  nameMax: 60,
} as const;

const STATUSES: readonly FinishedStatus[] = ["completed", "failed", "cancelled"];
const DATE_PRESETS: Readonly<Record<string, string>> = { today: "Today", yesterday: "Yesterday", "7d": "Last 7 days", "30d": "Last 30 days" };
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** The key of a row the ledger holds no readable finish time for: after every dated row. */
const UNKNOWN = -8_640_000_000_000_000;

// ── Request ────────────────────────────────────────────────────────────

interface Query {
  q: string;
  status: FinishedStatus | "";
  job: string;
  runner: string;
  date: string;
  from: string;
  to: string;
  newOnly: boolean;
  limit: number;
  cursor: Cursor | null;
  jump: string;
}

/** A position in the list (a keyset, never an offset): the last row shown (its key and task id), rows loaded so far, and the jump date the list started at. */
interface Cursor {
  k: number;
  id: string;
  n: number;
  j?: string;
}

function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString("base64url");
}

function decodeCursor(raw: string): Cursor | undefined {
  if (raw.length > 500) return undefined;
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Record<string, unknown>;
    if (!c || typeof c !== "object" || Array.isArray(c)) return undefined;
    const { k, id, n, j } = c;
    if (!Number.isSafeInteger(n) || (n as number) < 0) return undefined;
    if (!(Number.isSafeInteger(k) && (k as number) >= UNKNOWN)) return undefined;
    if (typeof id !== "string" || id.length > 200) return undefined;
    if (j !== undefined && !(typeof j === "string" && validDay(j))) return undefined;
    return { k: k as number, id, n: n as number, ...(j !== undefined ? { j: j as string } : {}) };
  } catch {
    return undefined;
  }
}

function validDay(key: string): boolean {
  if (!DAY_RE.test(key)) return false;
  const [y, m, d] = key.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

function parseQuery(params: URLSearchParams): Query | string {
  const status = params.get("status") ?? "";
  if (status !== "" && !STATUSES.includes(status as FinishedStatus)) return "status must be completed, failed or cancelled";
  const runner = params.get("runner") ?? "";
  if (runner !== "" && !Object.hasOwn(RUNNER_NAMES, runner)) return "unknown runner";
  const job = params.get("job") ?? "";
  if (job.length > 200) return "bad job";
  const date = params.get("date") ?? "";
  if (date !== "" && !Object.hasOwn(DATE_PRESETS, date)) return "date must be today, yesterday, 7d or 30d";
  const from = params.get("from") ?? "";
  const to = params.get("to") ?? "";
  if ((from !== "" && !validDay(from)) || (to !== "" && !validDay(to))) return "from and to must be days (YYYY-MM-DD)";
  if (from !== "" && to !== "" && from > to) return "from must not be after to";
  if (date !== "" && (from !== "" || to !== "")) return "give date or from and to, not both";
  const jump = params.get("jump") ?? "";
  if (jump !== "" && !validDay(jump)) return "jump must be a day (YYYY-MM-DD)";
  const rawLimit = params.get("limit");
  const limit = rawLimit === null ? JOURNAL.page : Number(rawLimit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > JOURNAL.page) return `limit must be 1 to ${countText(JOURNAL.page)}`;
  const rawCursor = params.get("cursor");
  let cursor: Cursor | null = null;
  if (rawCursor) {
    const c = decodeCursor(rawCursor);
    if (!c) return "bad cursor";
    cursor = c;
  }
  if (cursor && jump !== "") return "give cursor or jump, not both";
  const newFlag = params.get("new");
  return {
    q: (params.get("q") ?? "").trim().slice(0, JOURNAL.queryMax),
    status: status as FinishedStatus | "",
    job,
    runner,
    date,
    from,
    to,
    newOnly: newFlag === "1" || newFlag === "true",
    limit,
    cursor,
    jump,
  };
}

// ── Days in the caller's zone ──────────────────────────────────────────

/** The instant the day `key` (`2026-12-05`) starts in the zone. */
function dayStart(zone: string, key: string): number {
  const [y, m, d] = key.split("-").map(Number) as [number, number, number];
  return localToUtcMs(y, m - 1, d, 0, 0, zone);
}

/** `key` moved by `days` calendar days. */
function addDays(key: string, days: number): string {
  const [y, m, d] = key.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** The finish-time range the date filter keeps, `[from, to)`, or null without one. */
function dateRange(q: Query, fmt: Formatter, nowMs: number): { from: number; to: number } | null {
  const today = dayKey(fmt, nowMs);
  const span = (first: string, last: string) => ({ from: dayStart(fmt.zone, first), to: dayStart(fmt.zone, addDays(last, 1)) });
  switch (q.date) {
    case "today":
      return span(today, today);
    case "yesterday":
      return span(addDays(today, -1), addDays(today, -1));
    case "7d":
      return span(addDays(today, -6), today);
    case "30d":
      return span(addDays(today, -29), today);
  }
  if (q.from === "" && q.to === "") return null;
  return { from: q.from ? dayStart(fmt.zone, q.from) : UNKNOWN + 1, to: q.to ? dayStart(fmt.zone, addDays(q.to, 1)) : Number.MAX_SAFE_INTEGER };
}

// ── Reading ────────────────────────────────────────────────────────────

interface Keyed {
  r: TaskRecord<unknown>;
  key: number;
  pass: 1 | 2;
}

/** The time a row sits at: its finish time as `Date.parse` reads it, or after every dated row. */
function keyOf(r: TaskRecord<unknown>): number {
  const t = Date.parse(r.completedAt ?? "");
  return Number.isFinite(t) ? t : UNKNOWN;
}

/** Newest first, then the task id descending: the ledger's page order. */
function newestFirst(a: { key: number; r: TaskRecord<unknown> }, b: { key: number; r: TaskRecord<unknown> }): number {
  return b.key - a.key || (a.r.taskId < b.r.taskId ? 1 : a.r.taskId > b.r.taskId ? -1 : 0);
}

/** Whether `e` comes after the cursor position in {@link newestFirst} order. */
function isAfter(e: { key: number; r: TaskRecord<unknown> }, c: { k: number; id: string } | null): boolean {
  return !c || e.key < c.k || (e.key === c.k && e.r.taskId < c.id);
}

/** A range's ends in the stored form, an open end left out. */
function isoRange(r: { from: number; to: number } | null): { from?: string; to?: string } {
  const from = r ? isoBound(r.from) : undefined;
  const to = r ? isoBound(r.to) : undefined;
  return { ...(from ? { from } : {}), ...(to ? { to } : {}) };
}

/** Bounds as the stored form: the ledger compares the text. */
function isoBound(ms: number): string | undefined {
  return ms > UNKNOWN + 1 && ms < Number.MAX_SAFE_INTEGER ? new Date(ms).toISOString() : undefined;
}

/**
 * Reads that are a function of the ledger change count alone (the key the
 * readiness cache uses): a filter's counts and its rows in another time
 * form, so paging, a filter toggled back and a second open read them once.
 * Every row write to the ledger moves the count, so an entry is never read
 * after the ledger changed; each page server keeps only its newest count's.
 */
const memo = new WeakMap<object, { version: number; values: Map<string, unknown> }>();
const MEMO_MAX = 64;

function remembered<T>(ctx: ApiContext, version: number, key: string, read: () => T): T {
  let m = memo.get(ctx.store);
  if (m && version < m.version) return read();
  if (!m || m.version !== version) memo.set(ctx.store, (m = { version, values: new Map() }));
  if (m.values.has(key)) return m.values.get(key) as T;
  const value = read();
  if (m.values.size >= MEMO_MAX) m.values.clear();
  m.values.set(key, value);
  return value;
}

interface Pass {
  pass: 1 | 2;
  filter: FinishedFilter;
  /** The odd rows of this pass in the range, read once per answer, in order. */
  odd: Keyed[] | null;
}

/** The matches of every pass as one stream in {@link newestFirst} order: a page is cut from it by a keyset. */
class Reader {
  private readonly passes: Pass[];
  private readonly range: { from?: string; to?: string };

  constructor(
    private readonly ctx: ApiContext,
    private readonly version: number,
    private readonly base: FinishedFilter,
    private readonly text: { query: string; jobIds: string[] } | null,
    private readonly rangeMs: { from: number; to: number } | null,
  ) {
    this.passes = text
      ? [
          { pass: 1, filter: { ...base, text: { ...text, pass: "first" } }, odd: null },
          { pass: 2, filter: { ...base, text: { ...text, pass: "result" } }, odd: null },
        ]
      : [{ pass: 1, filter: base, odd: null }];
    this.range = isoRange(rangeMs);
  }

  /** The filter that counts every match (both passes). */
  get countFilter(): FinishedFilter {
    return this.text ? { ...this.base, text: { ...this.text, pass: "any" } } : this.base;
  }

  get rangeIso(): { from?: string; to?: string } {
    return this.range;
  }

  private inRange(key: number): boolean {
    return !this.rangeMs || (key >= this.rangeMs.from && key < this.rangeMs.to);
  }

  /** Every odd row of a pass in the range, newest first. */
  private odd(pass: Pass): Keyed[] {
    if (!pass.odd) {
      pass.odd = remembered(this.ctx, this.version, `odd ${JSON.stringify(pass.filter)}`, () => listFinishedOdd(this.ctx.store, pass.filter))
        .map((r) => ({ r, key: keyOf(r), pass: pass.pass }))
        .filter((e) => this.inRange(e.key))
        .sort(newestFirst);
    }
    return pass.odd;
  }

  /** At most `limit` matches after `c`, in order, every pass merged. */
  after(c: { k: number; id: string } | null, limit: number): Keyed[] {
    if (limit <= 0) return [];
    const before = c ? { at: new Date(c.k).toISOString(), id: c.id } : undefined;
    const merged: Keyed[] = [];
    for (const pass of this.passes) {
      // A cursor before every dated row: the ledger holds nothing after it.
      if (!c || c.k > UNKNOWN) {
        for (const r of listFinishedPage(this.ctx.store, pass.filter, { ...this.range, ...(before ? { before } : {}), limit })) merged.push({ r, key: keyOf(r), pass: pass.pass });
      }
      merged.push(...this.odd(pass).filter((e) => isAfter(e, c)).slice(0, limit));
    }
    return merged.sort(newestFirst).slice(0, limit);
  }

  /** The odd rows of every pass that a count adds to the ledger's (they are in no count statement). */
  oddMatches(): Keyed[] {
    return this.passes.flatMap((pass) => this.odd(pass));
  }
}

/** One page: the rows in order, and the cursor after them (null at the end). */
function readPage(reader: Reader, start: Cursor | null, limit: number): { rows: Keyed[]; next: Cursor | null } {
  const got = reader.after(start ? { k: start.k, id: start.id } : null, limit + 1);
  const rows = got.slice(0, limit);
  const last = rows[rows.length - 1];
  if (got.length <= limit || !last) return { rows, next: null };
  const next: Cursor = { k: last.key, id: last.r.taskId, n: (start?.n ?? 0) + rows.length };
  return { rows, next: start?.j ? { ...next, j: start.j } : next };
}

// ── Words ──────────────────────────────────────────────────────────────

/** SQLite's `LIKE` folds A to Z only: marks fold the same way, so a mark is where the ledger matched. */
function fold(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** Where `query` occurs in `text`, as `[start, end)` ranges. */
function ranges(text: string | null, query: string): [number, number][] {
  if (!text || !query) return [];
  const hay = fold(text);
  const needle = fold(query);
  const out: [number, number][] = [];
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) out.push([i, i + needle.length]);
  return out;
}

/** The words around the first match in a result or an error: `…and the inbox summary job missed Friday`. */
function excerpt(r: TaskRecord<unknown>, query: string): string | null {
  const res = (r.result ?? {}) as Record<string, unknown>;
  for (const raw of [res.text, res.summary, r.error]) {
    if (typeof raw !== "string") continue;
    const one = plainText(raw).replace(/\s+/g, " ").trim();
    const at = fold(one).indexOf(fold(query));
    if (at < 0) continue;
    let start = Math.max(0, at - JOURNAL.before);
    if (start > 0) {
      const space = one.indexOf(" ", start);
      start = space >= 0 && space < at ? space + 1 : start;
    }
    return clipEnd(`${start > 0 ? "…" : ""}${one.slice(start)}`, LINE_MAX);
  }
  return null;
}

type JournalRow = FinishedRow & { marks?: { title: [number, number][]; line: [number, number][] } };

function rowOf(e: Keyed, fmt: Formatter, query: string, byYou: ReadonlySet<string>): JournalRow {
  const row: JournalRow = presentFinished(e.r, fmt, byYou.has(e.r.taskId));
  if (!query) return row;
  if (e.pass === 2) row.line = excerpt(e.r, query) ?? row.line;
  row.marks = { title: ranges(row.title, query), line: ranges(row.line, query) };
  return row;
}

interface DayGroup {
  id: string;
  title: string;
  sub: string;
  count: number;
  items: JournalRow[];
}

/** `Today`, `Yesterday`, else the date; the sub-line has the date beside a relative title. */
function dayHead(fmt: Formatter, key: number): { title: string; date: string | null } {
  if (key === UNKNOWN) return { title: "Date unknown", date: null };
  const offset = fmt.dayOffset(key);
  if (offset === 0) return { title: WORDS.agenda.today, date: fmt.date(key) };
  if (offset === -1) return { title: "Yesterday", date: fmt.date(key) };
  return { title: fmt.date(key), date: null };
}

/** The status word a no-match sentence leads with. */
const NOTHING: Readonly<Record<string, string>> = {
  "": "No finished task",
  completed: "Nothing completed",
  failed: "Nothing failed",
  cancelled: "Nothing was cancelled",
};

/** A runner as a filter names it: `Anthropic`, `Claude Code`, `Command`. */
function runnerLabel(provider: string): string {
  return provider === "command" ? "Command" : (RUNNER_NAMES[provider] ?? provider);
}

const STATUS_LABELS: Readonly<Record<string, string>> = { "": "All", completed: WORDS.states.completed, failed: WORDS.states.failed, cancelled: WORDS.states.cancelled };

/** The "Or between" pickers: the days the filter covers (the last 7 days without one), each with its words. */
function betweenOf(fmt: Formatter, q: Query, range: { from: number; to: number } | null, nowMs: number) {
  const today = dayKey(fmt, nowMs);
  const from = q.from || (q.date && range ? dayKey(fmt, range.from) : addDays(today, -6));
  const to = q.to || (q.date && range ? dayKey(fmt, range.to - 1) : today);
  const words = (day: string) => fmt.date(dayStart(fmt.zone, day) + 43_200_000);
  return { label: "Or between", from, to, from_label: words(from), to_label: words(to), from_name: "From", to_name: "To" };
}

/** `28 Nov to 5 Dec`, `5 Dec`. */
function daysLabel(fmt: Formatter, first: string, last: string): string {
  const a = fmt.shortDate(Date.parse(`${first}T12:00:00Z`));
  const b = fmt.shortDate(Date.parse(`${last}T12:00:00Z`));
  return a === b ? a : `${a} to ${b}`;
}

// ── The view ───────────────────────────────────────────────────────────

/** What a Journal answer reads from: the filters as one stream of matches, and whether a filter or a search narrows it. */
function journalReader(ctx: ApiContext, q: Query, fmt: Formatter, nowMs: number) {
  const version = ctx.store.ledgerChangeCount();
  const jobs = ctx.store.listJobs().sort((a, b) => (a.title < b.title ? -1 : a.title > b.title ? 1 : 0));
  const base: FinishedFilter = {
    ...(q.status ? { statuses: [q.status] } : {}),
    ...(q.newOnly ? { newResults: true } : {}),
    ...(q.job ? { jobId: q.job } : {}),
    ...(q.runner ? { provider: q.runner } : {}),
  };
  const text = q.q ? { query: q.q, jobIds: jobs.filter((j) => fold(j.title).includes(fold(q.q))).map((j) => j.jobId) } : null;
  const range = dateRange(q, fmt, nowMs);
  const reader = new Reader(ctx, version, base, text, range);
  // Filters beside the search narrow what it covers: the sentences say so.
  const narrowed = !!(q.status || q.job || q.runner || q.date || q.from || q.to || q.newOnly);
  return { version, jobs, range, reader, narrowed, filtered: !!q.q || narrowed };
}

/**
 * The task pane's place for a task opened from the Journal (`group=journal`
 * plus the Journal's own filters): `2 of 14 today`, with the rows before and
 * after it in the Journal's order. The place is within the task's day, as the
 * Journal groups it. One bounded read: at most {@link POSITION_MAX} rows of
 * that day, and one count of the day; null when the task is not in the list.
 */
export async function journalPlace(ctx: ApiContext, params: URLSearchParams, taskId: string): Promise<ListPlace | null> {
  const rest = new URLSearchParams(params);
  for (const k of ["cursor", "jump", "limit"]) rest.delete(k);
  const q = parseQuery(rest);
  if (typeof q === "string") return null;
  const task = ctx.store.get(taskId);
  if (!task || !STATUSES.includes(task.status as FinishedStatus)) return null;
  const key = keyOf(task);
  if (key === UNKNOWN) return null;
  const now = ctx.now?.() ?? new Date();
  const fmt = formatterFor(params, now);
  const { version, range, reader, filtered } = journalReader(ctx, q, fmt, now.getTime());
  const day = dayKey(fmt, key);
  const span = { from: Math.max(dayStart(fmt.zone, day), range?.from ?? UNKNOWN + 1), to: Math.min(dayStart(fmt.zone, addDays(day, 1)), range?.to ?? Number.MAX_SAFE_INTEGER) };
  if (span.from >= span.to) return null;
  const ids = reader
    .after({ k: span.to, id: "" }, POSITION_MAX + 1)
    .filter((e) => e.key >= span.from)
    .map((e) => e.r.taskId);
  const i = ids.indexOf(taskId);
  if (i < 0 || i >= POSITION_MAX) return null;
  // Only the day's count is used: no count over the whole range.
  const countOpts = { ...reader.rangeIso, matches: false, spans: [isoRange(span)] };
  const counts = remembered(ctx, version, `count ${JSON.stringify([reader.countFilter, countOpts])}`, () => countFinished(ctx.store, reader.countFilter, countOpts));
  const count = counts.spans[0]! + reader.oddMatches().filter((e) => e.key >= span.from && e.key < span.to).length;
  const offset = fmt.dayOffset(key);
  const where = offset === 0 ? " today" : offset === -1 ? " yesterday" : ` on ${fmt.date(key)}`;
  return { text: `${countText(i + 1)} of ${countText(Math.max(count, ids.length))}${where}`, previous: ids[i - 1] ?? null, next: ids[i + 1] ?? null };
}

/**
 * `GET /api/view/journal[?q=&status=&job=&date=|from=&to=&runner=&new=1&limit=&cursor=|jump=]`.
 * Without a cursor, the newest page; with `cursor` (from `end.more`), the
 * next older page; with `jump` (a day), the page that starts at the end of
 * that day.
 */
export async function journalView(ctx: ApiContext, params: URLSearchParams): Promise<ApiResponse> {
  const q = parseQuery(params);
  if (typeof q === "string") return { status: 400, body: { error: q } };
  const now = ctx.now?.() ?? new Date();
  const nowMs = now.getTime();
  const fmt = formatterFor(params, now);
  const { version, jobs, range, reader, narrowed, filtered } = journalReader(ctx, q, fmt, nowMs);

  // The page: from the top, after a cursor, or from the end of a jump day.
  const start: Cursor | null = q.jump ? { k: dayStart(fmt.zone, addDays(q.jump, 1)), id: "", n: 0, j: q.jump } : q.cursor;
  const { rows: shown, next } = readPage(reader, start, q.limit);

  // Days a page may hold only part of: the first one after a cursor (a jump starts at the end of a day: its first day is whole), the last one before the next.
  const dayOf = (e: Keyed) => (e.key === UNKNOWN ? "unknown" : dayKey(fmt, e.key));
  const days = [...new Set(shown.map(dayOf))];
  const partial = new Set<string>([...(q.cursor && days[0] ? [days[0]] : []), ...(next && days.length > 0 ? [days[days.length - 1]!] : [])]);
  const spanDays = [...partial].filter((d) => d !== "unknown");
  const clip = (from: number, to: number) => ({ from: Math.max(from, range?.from ?? from), to: Math.min(to, range?.to ?? to) });
  const spanMs = spanDays.map((d) => clip(dayStart(fmt.zone, d), dayStart(fmt.zone, addDays(d, 1))));
  // Without a filter every finished task matches: no count over every row for it.
  const countOpts = { ...reader.rangeIso, matches: filtered, spans: spanMs.map(isoRange) };
  const counts = remembered(ctx, version, `count ${JSON.stringify([reader.countFilter, countOpts])}`, () => countFinished(ctx.store, reader.countFilter, countOpts));
  const odd = reader.oddMatches();
  const matches = filtered ? counts.matches + odd.length : counts.total;
  const dayCount = new Map<string, number>();
  for (const e of shown) dayCount.set(dayOf(e), (dayCount.get(dayOf(e)) ?? 0) + 1);
  spanDays.forEach((d, i) => dayCount.set(d, counts.spans[i]! + odd.filter((e) => e.key >= spanMs[i]!.from && e.key < spanMs[i]!.to).length));
  if (partial.has("unknown")) dayCount.set("unknown", odd.filter((e) => e.key === UNKNOWN).length);

  // "Cancelled by you" only when the cancel came from this page (its last `cancelled` event): one read for the page's cancelled rows.
  const cancelled = shown.filter((e) => e.r.status === "cancelled").map((e) => e.r.taskId);
  const byYou = new Set<string>();
  for (const [id, events] of cancelled.length > 0 ? listTaskEventsOf(ctx.store, cancelled, ["cancelled"]) : []) {
    if (events[events.length - 1]?.actor === "page") byYou.add(id);
  }

  const groups: DayGroup[] = [];
  for (const e of shown) {
    const id = `day:${dayOf(e)}`;
    let g = groups[groups.length - 1];
    if (!g || g.id !== id) {
      const head = dayHead(fmt, e.key);
      const count = dayCount.get(dayOf(e)) ?? 0;
      g = { id, title: head.title, sub: head.date ? `${head.date} · ${countText(count)}` : countText(count), count, items: [] };
      groups.push(g);
    }
    g.items.push(rowOf(e, fmt, q.q, byYou));
  }

  const total = counts.total;
  const covered = narrowed ? " Search covered every finished task within these filters." : ` Search covered all ${countText(total)} finished tasks.`;
  const loaded = (start?.n ?? 0) + shown.length;

  const sub =
    total === 0
      ? "Nothing finished yet"
      : filtered
        ? matches === 0
          ? `0 matches in ${countText(total)}`
          : `${plural(matches, "match", "matches")} in ${countText(total)} finished tasks`
        : `${countText(total)} finished${counts.newResults > 0 ? ` · ${countText(counts.newResults)} new` : ""}`;
  // Mark all read marks the newest new results of the whole Journal: it is offered only on the whole list (`journal-find` has none), never under a filter whose rows it would not match.
  const markIds = counts.newResults > 0 && !filtered ? unreadCompletedIds(ctx.store, JOURNAL.bulkMax) : [];
  const markAll: { key: "bulk"; label: string; state: ActionState; bulk: { act: "read"; group: "results"; ids: string[] } } = {
    key: "bulk",
    label: counts.newResults > markIds.length ? `Mark the newest ${countText(markIds.length)} read` : "Mark all read",
    state: counts.newResults > 0 ? { allowed: true } : { allowed: false, reason: "No new results." },
    bulk: { act: "read", group: "results", ids: markIds },
  };

  const job = q.job ? jobs.find((j) => j.jobId === q.job) : undefined;
  const jobName = (title: string) => clipEnd(plainText(title), JOURNAL.nameMax);
  const dateLabel = q.date ? DATE_PRESETS[q.date]! : q.from || q.to ? (q.from && q.to ? daysLabel(fmt, q.from, q.to) : q.from ? `from ${daysLabel(fmt, q.from, q.from)}` : `to ${daysLabel(fmt, q.to, q.to)}`) : "Any";
  const filters = [
    { key: "status", label: `Status: ${STATUS_LABELS[q.status]}`, value: q.status, on: q.status !== "", options: STATUSES.map((s) => ({ value: s, label: STATUS_LABELS[s]!, selected: q.status === s })) },
    { key: "job", label: `Job: ${q.job ? (job ? jobName(job.title) : "A removed job") : "Any"}`, value: q.job, on: q.job !== "", options: jobs.map((j) => ({ value: j.jobId, label: jobName(j.title), selected: j.jobId === q.job })) },
    {
      key: "date",
      label: `Date: ${dateLabel}`,
      heading: "Date",
      value: q.date,
      on: dateLabel !== "Any",
      options: Object.entries(DATE_PRESETS).map(([value, label]) => ({ value, label, selected: q.date === value })),
      between: betweenOf(fmt, q, range, nowMs),
    },
    { key: "runner", label: `Runner: ${q.runner ? runnerLabel(q.runner) : "Any"}`, value: q.runner, on: q.runner !== "", options: Object.keys(RUNNER_NAMES).map((value) => ({ value, label: runnerLabel(value), selected: q.runner === value })) },
    { key: "new", label: "New only", value: q.newOnly ? "1" : "", on: q.newOnly, options: [] },
  ];

  let end: { line: string; more: { label: string; cursor: string } | null; jump: { label: string } | null } | null = null;
  if (matches > 0 && shown.length > 0) {
    const of = filtered ? `of ${plural(matches, "match", "matches")}` : `of ${countText(total)} finished tasks`;
    const line = next
      ? start?.j
        ? `Showing ${countText(loaded)} from ${fmt.date(dayStart(fmt.zone, start.j) + 43_200_000)} back, ${of}.`
        : `Showing the newest ${countText(loaded)} ${of}.`
      : filtered
        ? matches === 1
          ? `That is the only match.${q.q ? covered : ""}`
          : `That is all ${countText(matches)} matches.${q.q ? covered : ""}`
        : total === 1
          ? "That is the only finished task."
          : `That is all ${countText(total)} finished tasks.`;
    end = {
      line,
      more: next ? { label: `Load ${countText(Math.min(q.limit, Math.max(1, matches - loaded)))} older`, cursor: encodeCursor(next) } : null,
      jump: next && !q.q ? { label: "Jump to a date…" } : null,
    };
  }

  // A jump says when the day it asked for has no task.
  let jump: { day: string; date: string; line: string | null } | null = null;
  if (q.jump) {
    const date = fmt.date(dayStart(fmt.zone, q.jump) + 43_200_000);
    const first = shown[0];
    jump = {
      day: q.jump,
      date,
      line: !first ? `No task finished on or before ${date}.` : dayOf(first) === q.jump ? null : `No task finished on ${date}. The list starts with the tasks before it.`,
    };
  }

  let empty: { title: string; body: string; action: { key: "agenda"; label: string } } | null = null;
  if (total === 0) {
    const pending = ctx.store.countByStatus({ status: ["queued", "scheduled", "submitted"] });
    const waiting = (pending.queued ?? 0) + (pending.scheduled ?? 0) + (pending.submitted ?? 0);
    empty = {
      title: "Nothing finished yet.",
      body: "Each task lands here when it ends, with its result, its errors and its carbon receipt. New results also show at the top of the Agenda.",
      action: { key: "agenda", label: waiting > 0 ? `${plural(waiting, "task waits", "tasks wait")} in the Agenda` : `Open the ${WORDS.nav.agenda}` },
    };
  }
  const noMatch =
    total > 0 && matches === 0 && !q.jump && !q.cursor
      ? {
          title: "No task matches these filters.",
          body: q.q
            ? `${NOTHING[q.status]} with “${q.q}” in its title, prompt, job or result. ${q.job || q.runner || q.date || q.from || q.to || q.newOnly ? "Search covers the finished tasks within these filters." : "Search covers all finished tasks."}`
            : "Clear a filter to see more.",
          action: { key: "clear", label: WORDS.acts.clearFilters },
        }
      : null;

  return {
    status: 200,
    body: {
      version,
      tz: fmt.zone,
      generated_at: now.toISOString(),
      title: WORDS.nav.journal,
      sub,
      total,
      new_results: counts.newResults,
      matches,
      acts: total > 0 && !filtered ? [markAll] : [],
      search: {
        query: q.q,
        placeholder: "Search titles, prompts, jobs and results",
        clear: "Clear the search",
        line: q.q ? `“${q.q}” as written, in titles, prompts and job names, then in results and errors. Upper and lower case match for A to Z.` : null,
      },
      filters: total > 0 ? filters : [],
      clear: filtered ? { label: WORDS.acts.clearFilters } : null,
      groups,
      end,
      bound: end ? { rows: JOURNAL.rowsMax, line: `Newer tasks left the list: it keeps ${countText(JOURNAL.rowsMax)} rows at most.`, newest: { label: "Back to newest" } } : null,
      jump,
      empty,
      no_match: noMatch,
    },
  };
}
