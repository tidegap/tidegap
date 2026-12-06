/**
 * Move (redesign U20): one popover for Later and Reschedule.
 *
 * `GET /api/view/move/<id>` answers the presets (One hour later, Tonight,
 * Tomorrow morning, After the Claude limit resets) with the time each one
 * starts from, the hour it would run and its band, or the reason it is off;
 * then Pick a time with its three ways and their first values.
 *
 * `GET /api/view/move/<id>?mode=exact|day|before&day=YYYY-MM-DD&time=HH:MM`
 * checks a picked time in the caller's zone and answers the preview line
 * ("Runs Sun 6 Dec at 03:00 · very clean 31 g/kWh") or the error under its
 * field ("That time has passed. Pick a time after 14:32.") with Move's
 * reason. A read: nothing is written here.
 *
 * Every allowed choice carries what the page sends once the undo time has
 * passed (`send`: the unchanged write routes, `POST /api/tasks/<id>/postpone`
 * for a preset and `/reschedule` for a picked time) and the words of its
 * toast; the page keeps nothing else.
 *
 * The hour: the write's window picker chooses at random among the hours
 * within the cleanest band (core `selectWindow`), so the preview names
 * that band: one hour ("at 03:00") or the first and last of them ("between
 * 02:00 and 05:00"). The write lands inside it on the same forecast.
 */

import {
  localToUtcMs,
  postponeOptions,
  resolveLimitReset,
  resolvePostpone,
  selectWindow,
  type GridForecastEntry,
  type PostponeOption,
  type PostponePreset,
  type TaskRecord,
} from "@tidegap/core";

import { taskSummary } from "../../commands/queue.js";
import { cachedForecast, type ApiContext, type ApiResponse } from "../api.js";
import { taskActionStates, type ActionState } from "./actions.js";
import { dueAt, readinessOrNone, serviceOff } from "./needs-you.js";
import { clipEnd } from "./rows.js";
import { UNDO_SECONDS, type Send, type Undo } from "./task.js";
import { bandOf, formatterFor, WORDS, type Formatter } from "./words.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** A start the scheduler gives at least two hours of window (core `startFields`). */
const NOT_BEFORE_SPAN = 2 * HOUR;
/** The forecast hours the write's picker reads at most. */
const HORIZON_HOURS = 72;

/** Preset words in the design's order. */
const PRESET_LABELS: Readonly<Record<PostponePreset, string>> = {
  "1h": WORDS.move.oneHourLater,
  tonight: WORDS.move.tonight,
  tomorrow_morning: WORDS.move.tomorrowMorning,
  after_limit_reset: WORDS.move.afterLimitReset,
};

/** Reasons of a preset that is off, and of a refused picked time. */
export const MOVE_WORDS = {
  resetUnknown: "Tidegap does not know when your limit resets: Claude Code does not share its limits yet.",
  connect: "Connect it",
  tonightOver: "Less than an hour of tonight is left.",
  needsLater: "Move needs a later time",
  dayOver: "That day is over. Pick a later day.",
  badInput: "Pick a valid day and time.",
  notMovable: "This task cannot move now.",
} as const;

/** A window the write's picker chooses an hour in: from an earliest start up to a deadline. */
interface Window {
  /** Earliest start (ms), or undefined for "from now". */
  from?: number;
  to: number;
}

/** The hours the picker would choose among, and their cleanest intensity; null when the forecast does not reach the window. */
function bandOfWindow(points: readonly { t: string; g: number }[], w: Window, nowMs: number): { hours: number[]; g: number } | null {
  let entries: GridForecastEntry[] = points.map((p) => ({ datetime: p.t, carbonIntensityGCo2PerKwh: p.g }) as GridForecastEntry);
  const pinned = w.from !== undefined && w.from > nowMs;
  if (pinned) {
    entries = entries.filter((e) => Date.parse(e.datetime) + HOUR > w.from!);
    // The picker leaves the task unplanned until the forecast covers the window's first day.
    const last = entries[entries.length - 1];
    const coveredTo = last ? Date.parse(last.datetime) + HOUR : -Infinity;
    if (entries.length === 0 || coveredTo < Math.min(w.to, w.from! + DAY) - HOUR) return null;
  }
  const picked = selectWindow(entries, new Date(w.to), { now: () => new Date(nowMs) });
  if (!picked) return null;
  const earliest = pinned ? w.from! + MIN : nowMs;
  const hours = [...new Set(picked.band.map((e) => Math.max(Date.parse(e.datetime), earliest)))].sort((a, b) => a - b);
  return { hours, g: Math.min(...picked.band.map((e) => e.carbonIntensityGCo2PerKwh)) };
}

/** What the preview and the toast say of a window: the hour or the hours it runs at, with the band. */
interface RunWords {
  line: string;
  toast: string;
  band: { band: string; word: string } | null;
  /** The first and the last hour it may start at (ISO), or null before the forecast reaches it. */
  hours: [string, string] | null;
}

function runWords(fmt: Formatter, band: { hours: number[]; g: number } | null, w: Window, nowMs: number): RunWords {
  if (!band) {
    const from = w.from !== undefined && w.from > nowMs ? w.from : nowMs;
    return {
      line: `Runs from ${fmt.date(from)} ${fmt.time(from)}; the hour is set once the forecast reaches that day.`,
      toast: `Moved to ${fmt.date(from)}.`,
      band: null,
      hours: null,
    };
  }
  const first = band.hours[0]!;
  const last = band.hours[band.hours.length - 1]!;
  const hours: [string, string] = [new Date(first).toISOString(), new Date(last).toISOString()];
  const b = bandOf(band.g);
  const grid = ` · ${b.word} ${Math.round(band.g)} g/kWh`;
  if (last <= nowMs + MIN) return { line: `Runs within 5 minutes${grid}`, toast: "Moved · runs within 5 minutes.", band: b, hours };
  if (first === last) return { line: `Runs ${fmt.date(first)} at ${fmt.time(first)}${grid}`, toast: `Moved to ${fmt.date(first)} · runs ${fmt.time(first)}.`, band: b, hours };
  if (fmt.date(first) === fmt.date(last)) {
    return {
      line: `Runs ${fmt.date(first)} between ${fmt.time(first)} and ${fmt.time(last)}${grid}`,
      toast: `Moved to ${fmt.date(first)} · runs ${fmt.time(first)} to ${fmt.time(last)}.`,
      band: b,
      hours,
    };
  }
  return {
    line: `Runs between ${fmt.date(first)} ${fmt.time(first)} and ${fmt.date(last)} ${fmt.time(last)}${grid}`,
    toast: `Moved to ${fmt.date(first)} · runs from ${fmt.time(first)}.`,
    band: b,
    hours,
  };
}

/** The deadline a start gives: the task's own, raised to two hours past the start. */
function startWindow(r: TaskRecord<unknown>, startMs: number): Window {
  const current = Date.parse(r.deadline ?? "");
  return { from: startMs, to: Math.max(Number.isFinite(current) ? current : 0, startMs + NOT_BEFORE_SPAN) };
}

function undoOf(title: string, toast: string, send: Send): Undo {
  return { seconds: UNDO_SECONDS, toast, kept: `Kept “${title}”.`, label: WORDS.acts.undo, send };
}

/** The reason a preset is off, in plain words. */
function presetReason(o: PostponeOption, r: TaskRecord<unknown>, fmt: Formatter, nowMs: number): string {
  if (o.preset === "after_limit_reset" && o.reason === "needs the reset time") return MOVE_WORDS.resetUnknown;
  if (o.reason === "less than one hour of tonight is left") return MOVE_WORDS.tonightOver;
  if (o.reason?.startsWith("already planned for")) {
    const at = dueAt(r);
    return Number.isFinite(at) && at > nowMs ? `It already runs later, at ${fmt.when(at)}.` : "It already runs later.";
  }
  return MOVE_WORDS.notMovable;
}

interface Ready {
  r: TaskRecord<unknown>;
  title: string;
  fmt: Formatter;
  nowMs: number;
  points: { t: string; g: number }[];
  version: number;
}

async function pointsFor(ctx: ApiContext, region: string): Promise<{ t: string; g: number }[]> {
  try {
    return (await cachedForecast(ctx, region, HORIZON_HOURS)).points;
  } catch {
    return [];
  }
}

/** The presets, each with its start, the hour it would run, its band and what it sends. */
async function presetsOf(ctx: ApiContext, m: Ready): Promise<Record<string, unknown>[]> {
  const { r, fmt, nowMs } = m;
  const now = new Date(nowMs);
  const reset = await resolveLimitReset(r, now, ctx.limitReset, ctx.store).catch(() => null);
  return postponeOptions(r, now, reset).map((o) => {
    const label = PRESET_LABELS[o.preset];
    if (!o.available || !o.not_before) {
      const reason = presetReason(o, r, fmt, nowMs);
      return {
        preset: o.preset,
        label,
        time: null,
        line: null,
        band: null,
        hours: null,
        state: { allowed: false, reason } satisfies ActionState,
        ...(reason === MOVE_WORDS.resetUnknown ? { act: { key: "connect_claude_code", label: MOVE_WORDS.connect } } : {}),
      };
    }
    const resolved = resolvePostpone(r, { preset: o.preset }, now, reset);
    let w: Window = startWindow(r, Date.parse(o.not_before));
    if (resolved.ok && "dayStart" in resolved.reschedule) {
      w = { from: new Date(resolved.reschedule.dayStart).getTime(), to: new Date(resolved.reschedule.dayEnd).getTime() };
    }
    const words = runWords(fmt, bandOfWindow(m.points, w, nowMs), w, nowMs);
    const send: Send = { method: "POST", path: `/api/tasks/${encodeURIComponent(r.taskId)}/postpone`, body: { preset: o.preset } };
    return {
      preset: o.preset,
      label,
      time: fmt.when(o.not_before),
      line: words.line,
      band: words.band,
      hours: words.hours,
      state: { allowed: true } satisfies ActionState,
      send,
      undo: undoOf(m.title, words.toast, send),
    };
  });
}

/** `YYYY-MM-DD` and `HH:MM` of an instant in the answer's zone. */
function inputsOf(fmt: Formatter, ms: number): { day: string; time: string } {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: fmt.zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
  return { day, time: fmt.time(ms) };
}

/** Pick a time: its three ways, their hints, the fields and their first values. */
function pickOf(m: Ready): Record<string, unknown> {
  const { fmt, nowMs, r } = m;
  const due = dueAt(m.r);
  const base = Number.isFinite(due) && due > nowMs ? due + HOUR : nowMs + HOUR;
  const first = inputsOf(fmt, Math.ceil(base / (5 * MIN)) * 5 * MIN);
  const deadline = Date.parse(r.deadline ?? "");
  return {
    label: WORDS.move.pickTime,
    modes: [
      { mode: "exact", label: WORDS.move.exact, hint: WORDS.move.exactHint, fields: ["day", "time"] },
      { mode: "day", label: WORDS.move.cleanestThatDay, hint: WORDS.move.cleanestThatDayHint, fields: ["day"] },
      { mode: "before", label: WORDS.move.cleanestBefore, hint: WORDS.move.cleanestBeforeHint, fields: ["day", "time"] },
    ],
    fields: { day: WORDS.move.day, time: WORDS.move.time, finish_by: WORDS.move.finishBy },
    values: {
      day: first.day,
      time: first.time,
      min_day: inputsOf(fmt, nowMs).day,
      // "Cleanest before" starts at the current deadline when it is ahead.
      finish_by: Number.isFinite(deadline) && deadline > nowMs ? inputsOf(fmt, deadline) : first,
    },
    cancel: WORDS.acts.cancel,
    go: WORDS.move.go,
  };
}

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

const REPEAT_PERIOD: Readonly<Record<string, { ms: number; word: string }>> = {
  daily: { ms: DAY, word: "daily" },
  weekly: { ms: 7 * DAY, word: "weekly" },
};

type Preview =
  | { ok: true; line: string; band: { band: string; word: string } | null; hours: [string, string] | null; send: Send; toast: string }
  | { ok: false; field: "day" | "time"; error: string };

/**
 * A picked time: `exact` runs at it; `day` at the cleanest hour of that
 * day (from now when it is today); `before` at the cleanest hour from now
 * up to it, which becomes the deadline. A repeating task stays before its
 * next run.
 */
function previewOf(m: Ready, mode: string, dayRaw: string, timeRaw: string): Preview {
  const { r, fmt, nowMs } = m;
  const d = DAY_RE.exec(dayRaw);
  const t = mode === "day" ? ["00:00", "00", "00"] : TIME_RE.exec(timeRaw);
  if (!d) return { ok: false, field: "day", error: MOVE_WORDS.badInput };
  if (!t) return { ok: false, field: "time", error: MOVE_WORDS.badInput };
  const [y, mo, da] = [Number(d[1]), Number(d[2]) - 1, Number(d[3])];
  const dayStart = localToUtcMs(y, mo, da, 0, 0, fmt.zone);
  const dayEnd = localToUtcMs(y, mo, da + 1, 0, 0, fmt.zone);
  if (!Number.isFinite(dayStart) || new Date(Date.UTC(y, mo, da)).getUTCDate() !== da) return { ok: false, field: "day", error: MOVE_WORDS.badInput };
  // A day mode needs an hour of the day left; a time needs its day not over.
  if (dayEnd - Math.max(dayStart, nowMs) < (mode === "day" ? HOUR : 1)) return { ok: false, field: "day", error: MOVE_WORDS.dayOver };
  const at = localToUtcMs(y, mo, da, Number(t[1]), Number(t[2]), fmt.zone);
  if (mode !== "day" && at <= nowMs) return { ok: false, field: "time", error: `That time has passed. Pick a time after ${fmt.time(nowMs)}.` };
  // A repeating task (not a job's run) stays before its next run: the series rolls from its deadline.
  const period = r.jobId ? undefined : REPEAT_PERIOD[r.repeat ?? ""];
  const current = Date.parse(r.deadline ?? "");
  const start = mode === "day" ? Math.max(dayStart, nowMs) : at;
  if (period && Number.isFinite(current) && start >= current + period.ms) {
    return { ok: false, field: mode === "day" ? "day" : "time", error: `A ${period.word} task cannot move past its next run, ${fmt.dayTime(current + period.ms)}. Pick an earlier time.` };
  }
  const path = `/api/tasks/${encodeURIComponent(r.taskId)}/reschedule`;
  if (mode === "exact") {
    const when = `${fmt.date(at)} at ${fmt.time(at)}`;
    const past = Number.isFinite(current) && at > current ? `; its deadline moves to this time` : "";
    return {
      ok: true,
      line: `Runs ${when}${past}. No carbon choice.`,
      band: null,
      hours: [new Date(at).toISOString(), new Date(at).toISOString()],
      send: { method: "POST", path, body: { at: new Date(at).toISOString() } },
      toast: `Moved to ${fmt.date(at)} · runs ${fmt.time(at)}.`,
    };
  }
  const w: Window = mode === "day" ? { from: start, to: dayEnd } : { to: at };
  const words = runWords(fmt, bandOfWindow(m.points, w, nowMs), w, nowMs);
  const body = mode === "day" ? { day_start: new Date(start).toISOString(), day_end: new Date(dayEnd).toISOString() } : { deadline: new Date(at).toISOString() };
  return { ok: true, line: words.line, band: words.band, hours: words.hours, send: { method: "POST", path, body }, toast: words.toast };
}

/** `GET /api/view/move/<id>[?mode=&day=&time=]`. */
export async function moveView(ctx: ApiContext, params: URLSearchParams, id: string): Promise<ApiResponse> {
  const r = ctx.store.get(id);
  if (!r) return { status: 404, body: { error: "not found" } };
  const now = ctx.now?.() ?? new Date();
  const fmt = formatterFor(params, now);
  const { states, note } = taskActionStates(r, { canReply: ctx.canReply !== false, serviceOff: serviceOff(await readinessOrNone(ctx)), fmt });
  const title = clipEnd(String(taskSummary(r).display_title), 300);
  const head = { version: ctx.store.ledgerChangeCount(), tz: fmt.zone, task_id: id, title: `Move “${clipEnd(title, 80)}”` };
  // Move is never applicable (a command task), or not now (it runs, it is in a batch, it ended).
  const state = states.later;
  if (!state) return { status: 409, body: { error: "this task cannot move", reason: note ?? MOVE_WORDS.notMovable } };
  if (!state.allowed) return { status: 200, body: { ...head, state, presets: [], pick: null, note: null } };
  const m: Ready = { r, title, fmt, nowMs: now.getTime(), points: await pointsFor(ctx, r.region), version: head.version };
  const mode = params.get("mode");
  if (mode !== null) {
    if (mode !== "exact" && mode !== "day" && mode !== "before") return { status: 400, body: { error: "mode must be exact, day or before" } };
    const p = previewOf(m, mode, params.get("day") ?? "", params.get("time") ?? "");
    return {
      status: 200,
      body: p.ok
        ? { ...head, mode, line: p.line, band: p.band, hours: p.hours, error: null, go: { allowed: true }, send: p.send, undo: undoOf(title, p.toast, p.send) }
        : { ...head, mode, line: null, band: null, hours: null, error: { field: p.field, text: p.error }, go: { allowed: false, reason: MOVE_WORDS.needsLater } },
    };
  }
  return { status: 200, body: { ...head, state, presets: await presetsOf(ctx, m), pick: pickOf(m), note: WORDS.move.note } };
}
