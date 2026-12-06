/**
 * `GET /api/view/timeline` (redesign U33): the 72-hour forecast of the
 * region with the waiting tasks on it, ready to draw. The chart comes as
 * positions between 0 and 1 (x: time from the first forecast hour to the
 * last; y: from the top of the scale to 0 g), with its axis labels, the
 * band runs behind the curve, the "Now" line, the deadline ticks and one
 * marker per hour with its count; a marker is hollow for tasks that start
 * within 5 minutes rather than at a clean hour. The source is a sentence
 * above the chart, and a sample curve says so in words. Under the chart,
 * the waiting tasks by run time, each with why its hour was picked; an
 * hour of 3 or more shows 2 and "Show N more at Sun 03:00".
 *
 * Volume: the markers come from one count per planned time (the rows are
 * not read), the ticks from one count per deadline; the list reads only
 * the rows it shows, as the Agenda does, and pages by cursor.
 */

import { REGION_CATALOG } from "@tidegap/core";

import type { ApiContext, ApiResponse } from "../api.js";
import type { ForecastPoint } from "../summary.js";
import {
  AGENDA,
  HOUR_MS,
  agendaForecast,
  bandLookup,
  dayCleanest,
  dayKey,
  decodeCursor,
  encodeCursor,
  indexDays,
  isSample,
  PAST,
  placeOf,
  waitingMemory,
  waitingRows,
  type Cursor,
  type HourIndex,
  type Keyed,
  type RowSource,
} from "./agenda.js";
import { readNeedsYou, serviceOff, type NeedsYouRead } from "./needs-you.js";
import { presentRow, shortWhen, type Row, type RowContext } from "./rows.js";
import { bandOf, countText, formatterFor, WORDS, type Formatter } from "./words.js";

export const TIMELINE = {
  /** Rows of one list page. */
  page: 50,
  /** Tasks of one hour from which the list shows {@link TIMELINE.hourShown} and "Show N more at …". */
  foldFrom: 3,
  hourShown: 2,
  /** Hours the chart asks of the forecast (the Agenda's ribbon: one cached read). */
  hours: AGENDA.ribbonHours,
} as const;

/** The feeds' names as the source sentence says them. */
const SOURCE_NAMES: Readonly<Record<string, string>> = {
  entsoe: "ENTSO-E",
  electricityMaps: "Electricity Maps",
  ukCarbonIntensity: "NESO Carbon Intensity API",
  eia: "US EIA",
  wattTime: "WattTime",
};

const SAMPLE = {
  title: "Sample curve: synthetic, not a measurement.",
  body: "The hours below are not real grid data. Settings › Grid region says how to get live data.",
} as const;

const LEGEND_NOTE = "● waiting tasks, number = tasks in that hour · ○ starts within 5 min, not at a clean hour · ┃ deadline";

/** The steps of the gram scale: the first that needs at most 4 lines. */
const STEPS = [50, 100, 200, 250, 500, 1000];

const round = (v: number) => Math.round(v * 10_000) / 10_000;

function regionName(code: string): string {
  const entry = REGION_CATALOG[code];
  return entry ? `${entry.name} (${code})` : code;
}

interface Hour {
  at: number;
  g: number;
}

/** The forecast hours, in time order. */
function hoursOf(points: readonly ForecastPoint[]): Hour[] {
  return points
    .map((p) => ({ at: Date.parse(p.t), g: p.g }))
    .filter((h) => Number.isFinite(h.at) && Number.isFinite(h.g))
    .sort((a, b) => a.at - b.at);
}

/** A marker's place in the list: the group id of its hour (`hour:2026-12-06T03`), shared by the list's rows. */
function markerId(hourKeyText: string): string {
  return `hour:${hourKeyText}`;
}

interface Build {
  fmt: Formatter;
  now: Date;
  needs: NeedsYouRead;
  rows: RowContext;
  source: RowSource;
  hours: HourIndex[];
}

/** The chart, or null without a forecast to draw. */
function chartOf(b: Build, points: readonly ForecastPoint[], hours: readonly Hour[], deadlines: readonly { at: string; count: number }[]) {
  const { fmt, now } = b;
  const nowMs = now.getTime();
  const t0 = hours[0]!.at;
  const t1 = hours[hours.length - 1]!.at + HOUR_MS;
  const max = Math.max(...hours.map((h) => h.g), 1);
  const step = STEPS.find((s) => Math.ceil(max / s) <= 4) ?? STEPS[STEPS.length - 1]!;
  const top = Math.ceil((max * 1.1) / step) * step;
  const x = (ms: number) => round(Math.min(1, Math.max(0, (ms - t0) / (t1 - t0))));
  const y = (g: number) => round(1 - Math.min(g, top) / top);
  const inside = (ms: number) => ms >= t0 && ms < t1;

  const bands: { x0: number; x1: number; band: string; word: string }[] = [];
  for (const h of hours) {
    const b2 = bandOf(h.g);
    const last = bands[bands.length - 1];
    if (last && last.band === b2.band && last.x1 === x(h.at)) last.x1 = x(h.at + HOUR_MS);
    else bands.push({ x0: x(h.at), x1: x(h.at + HOUR_MS), band: b2.band, word: b2.word });
  }

  const curve = [{ x: 0, y: y(hours[0]!.g) }, ...hours.map((h) => ({ x: x(h.at + HOUR_MS / 2), y: y(h.g) })), { x: 1, y: y(hours[hours.length - 1]!.g) }];
  const gAt = (ms: number) => hours.find((h) => h.at <= ms && ms < h.at + HOUR_MS)?.g;

  // Days: a line at each midnight with the date, and the day's cleanest hour (the Agenda's words for its day header).
  const days: { x: number; label: string; cleanest: string; band: string | null }[] = [];
  for (let at = hours[0]!.at; at < t1; at += HOUR_MS) {
    if (fmt.time(at) !== "00:00" || at === t0) continue;
    const c = dayCleanest(points, fmt, dayKey(fmt, at), now);
    days.push({ x: x(at), label: fmt.date(at), cleanest: c.text, band: c.band?.word ?? null });
  }
  // Hour labels: the first hour after now, then every 00:00 and 12:00.
  const ticks: { x: number; label: string }[] = [];
  const firstFull = Math.ceil(nowMs / HOUR_MS) * HOUR_MS;
  for (let at = hours[0]!.at; at < t1; at += HOUR_MS) {
    const label = fmt.time(at);
    if ((at === firstFull && inside(at)) || label === "00:00" || label === "12:00") ticks.push({ x: x(at), label });
  }
  const scale = Array.from({ length: Math.floor(top / step) + 1 }, (_, i) => ({ y: y(i * step), label: countText(i * step) }));

  // Markers: one per hour with waiting tasks, hollow for the tasks that start within 5 minutes.
  const markers: { id: string; x: number; y: number; count: number; label: string | null; hollow: boolean; band: string | null; aria: string; selected: string }[] = [];
  for (const h of b.hours) {
    const soon = h.key.endsWith("Tsoon");
    if (h.key.endsWith("Tunplanned")) continue;
    const at = soon ? nowMs : h.startK;
    if (!inside(at)) continue;
    const g = gAt(at);
    const band = g === undefined ? null : bandOf(g);
    const when = soon ? "within 5 minutes" : `at ${shortWhen(fmt, h.startK)}`;
    const tasks = h.count === 1 ? "1 task" : `${countText(h.count)} tasks`;
    markers.push({
      id: markerId(h.key),
      x: x(at),
      y: g === undefined ? 1 : y(g),
      count: h.count,
      label: h.count > 1 ? countText(h.count) : null,
      hollow: soon,
      band: band?.band ?? null,
      aria: `${tasks} ${soon ? "start " : ""}${when}${band && !soon ? `, ${band.word}` : ""}`,
      selected: `selected: ${soon ? "within 5 minutes" : shortWhen(fmt, h.startK)} · ${tasks}`,
    });
  }

  const byMinute = new Map<number, number>();
  for (const d of deadlines) {
    const at = Date.parse(d.at);
    if (!Number.isFinite(at) || !inside(at) || at < nowMs) continue;
    const m = Math.floor(at / 60_000) * 60_000;
    byMinute.set(m, (byMinute.get(m) ?? 0) + d.count);
  }
  const deadlineTicks = [...byMinute]
    .sort((a, b2) => a[0] - b2[0])
    .map(([at, n]) => ({ x: x(at), count: n, aria: `${n === 1 ? "1 task must" : `${countText(n)} tasks must`} finish by ${shortWhen(fmt, at)}` }));

  return {
    aria: "Forecast for the next 72 hours; the list below holds the same tasks",
    scale,
    days,
    ticks,
    bands,
    curve,
    now: inside(nowMs) ? { x: x(nowMs), label: `Now ${fmt.time(nowMs)}` } : null,
    deadlines: deadlineTicks,
    markers,
    empty_line: markers.length === 0 ? "No tasks in the next 72 hours." : null,
  };
}

// ── The list ───────────────────────────────────────────────────────────

/** "Show 4 more at Sun 03:00": the rest of an hour, opened by `?hour=`. */
interface MoreItem {
  kind: "more";
  label: string;
  group: string;
  marker: string;
  count: number;
}

type ListItem = (Row & { marker: string | null }) | MoreItem;

function rowItem(b: Build, e: Keyed, hour: HourIndex): ListItem {
  const late = b.needs.causes.get(e.r.taskId);
  const row = late ? presentRow(e.r, "late", b.rows, late) : presentRow(e.r, "waiting", b.rows);
  // One list over three days: a planned time names its day (`Sun 03:00`), as the markers do.
  const planned = !late && e.key > b.now.getTime();
  return { ...row, ...(planned ? { time: shortWhen(b.fmt, e.key) } : {}), marker: hour.key.endsWith("Tunplanned") ? null : markerId(hour.key) };
}

/** The list after `cursor`, at most `max` items, in key order; an hour of {@link TIMELINE.foldFrom} or more shows its first rows and a "Show N more" (unless one hour is asked for). */
function listItems(b: Build, cursor: Cursor | null, max: number, oneHour?: string): { items: ListItem[]; next: Cursor | null } {
  const items: ListItem[] = [];
  const nowMs = b.now.getTime();
  const hourOf = (e: Keyed) => placeOf(b.fmt, nowMs, e.key).hour;
  let pos = cursor?.k !== undefined ? { k: cursor.k, id: cursor.id ?? "" } : undefined;
  const hours = b.hours.filter((h) => (!oneHour || h.key === oneHour) && (!pos || pos.k < h.endK || (pos.k === h.endK && pos.id !== PAST)));
  for (const h of hours) {
    if (items.length >= max) return { items, next: pos ?? null };
    const inside = pos !== undefined && pos.k >= h.startK;
    const start = inside ? pos : { k: h.startK, id: "" };
    if (!oneHour && !inside && h.count >= TIMELINE.foldFrom) {
      const rows = b.source.after(start, TIMELINE.hourShown).filter((e) => hourOf(e) === h.key);
      items.push(...rows.map((e) => rowItem(b, e, h)));
      const rest = h.count - rows.length;
      const soon = h.key.endsWith("Tsoon");
      const unplanned = h.key.endsWith("Tunplanned");
      items.push({
        kind: "more",
        label: soon ? `Show ${countText(rest)} more that start within 5 minutes` : unplanned ? `Show ${countText(rest)} more not planned yet` : `Show ${countText(rest)} more at ${shortWhen(b.fmt, h.startK)}`,
        group: markerId(h.key),
        marker: markerId(h.key),
        count: rest,
      });
      pos = { k: h.endK, id: PAST };
      continue;
    }
    const want = max - items.length;
    const rows = b.source.after(start, want + 1).filter((e) => hourOf(e) === h.key);
    for (const e of rows.slice(0, want)) {
      items.push(rowItem(b, e, h));
      pos = { k: e.key, id: e.r.taskId };
    }
    if (rows.length > want) return { items, next: pos ?? null };
    pos = { k: h.endK, id: PAST };
  }
  return { items, next: null };
}

/** The tasks an item list leaves for its next page. */
function tasksIn(items: readonly ListItem[]): number {
  return items.reduce((n, i) => n + (i.kind === "more" ? i.count : 1), 0);
}

const HOUR_GROUP = /^hour:(\d{4}-\d{2}-\d{2}T(?:\d{2}|soon|unplanned))$/;

/**
 * `GET /api/view/timeline[?tz=]`: the chart and the first page of the
 * list; `?cursor=<c>`: the next page of the list; `?hour=hour:<key>[&cursor=]`:
 * the tasks of one hour.
 */
export async function timelineView(ctx: ApiContext, params: URLSearchParams): Promise<ApiResponse> {
  const hourParam = params.get("hour");
  const hour = hourParam === null ? undefined : HOUR_GROUP.exec(hourParam)?.[1];
  if (hourParam !== null && !hour) return { status: 400, body: { error: "unknown hour" } };
  const cursor = decodeCursor(params.get("cursor"));
  if (cursor === undefined) return { status: 400, body: { error: "bad cursor" } };

  const now = ctx.now?.() ?? new Date();
  const fmt = formatterFor(params, now);
  const version = ctx.store.ledgerChangeCount();
  const [needs, forecast] = await Promise.all([readNeedsYou(ctx, now), agendaForecast(ctx)]);
  const memory = waitingMemory(ctx.store, needs, now, true);
  const { source, entries } = waitingRows(ctx.store, memory, now);
  const hours = [...indexDays(entries, fmt, now.getTime()).values()].flatMap((d) => [...d.hours.values()]).sort((a, b2) => a.startK - b2.startK);
  const points = forecast.forecast?.points ?? null;
  const jobs = new Map(ctx.store.listJobs({ status: ["active", "paused"] }).map((j) => [j.jobId, j]));
  const rows: RowContext = {
    fmt,
    now,
    canReply: ctx.canReply !== false,
    serviceOff: serviceOff(needs.readiness),
    jobs,
    bandAt: bandLookup(points ?? []),
    holding: needs.holding,
    runningSince: new Map(),
  };
  const waiting = entries.reduce((n, e) => n + e.count, 0);
  const b: Build = { fmt, now, needs, rows, source, hours };

  if (hour !== undefined || cursor !== null) {
    const page = listItems(b, cursor, TIMELINE.page, hour);
    return { status: 200, body: { version, tz: fmt.zone, items: page.items, more: page.next ? { cursor: encodeCursor(page.next) } : null } };
  }

  const first = listItems(b, null, TIMELINE.page);
  const rest = waiting - tasksIn(first.items);
  const sample = isSample(forecast.forecast?.source);
  const f = forecast.forecast;
  const span = points ? hoursOf(points) : [];
  const chart = span.length >= 2 ? chartOf(b, points!, span, ctx.store.countWaitingByDeadline()) : null;
  const forecastHours = span.length >= 2 ? Math.round((span[span.length - 1]!.at + HOUR_MS - span[0]!.at) / HOUR_MS) : 0;

  return {
    status: 200,
    body: {
      version,
      tz: fmt.zone,
      generated_at: now.toISOString(),
      title: WORDS.nav.timeline,
      sub: `${regionName(forecast.region)} · grams of CO₂e per kWh · next ${forecastHours > 0 && forecastHours < TIMELINE.hours ? `${countText(forecastHours)} hours` : "72 hours"}`,
      source: f && !sample ? `Source: ${SOURCE_NAMES[f.source] ?? f.source}, live · updated ${fmt.time(f.generated_at)}` : null,
      sample: f && sample ? SAMPLE : null,
      chart,
      chart_line: chart ? null : "Forecast unavailable. The list below is still current.",
      legend: {
        bands: ["very_clean", "clean", "average", "dirty", "very_dirty"].map((band) => ({ band, word: band.replace("_", " ") })),
        note: LEGEND_NOTE,
      },
      list: {
        title: "Waiting, by run time",
        count: waiting,
        count_text: countText(waiting),
        items: first.items,
        more: first.next && rest > 0 ? { label: `Show ${countText(rest)} more`, cursor: encodeCursor(first.next), count: rest } : null,
        empty: waiting === 0 ? "No waiting tasks." : null,
      },
    },
  };
}

