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
 * Every allowed choice carries its undo (the toast, the toast after Undo,
 * and `send`, what the page sends once the undo time has passed: the
 * unchanged write routes, `POST /api/tasks/<id>/postpone` for a preset and
 * `/reschedule` for a picked time); the page keeps nothing else.
 *
 * The hour: the write's window picker chooses at random among the hours
 * within the cleanest band (core `selectWindow`), so the preview names
 * that band: one hour ("at 03:00") or the first and last of them ("between
 * 02:00 and 05:00"). The write lands inside it on the same forecast. A
 * task with a carbon limit counts only the hours under it, as the write
 * does, and a choice with none under it is refused here, not by a write
 * that would fail the task.
 */

import {
  gramsForIntensity,
  localToUtcMs,
  postponeOptions,
  resolveLimitReset,
  resolvePostpone,
  selectWindow,
  type GridForecastEntry,
  type PostponeOption,
  type PostponePreset,
  taskProvider,
  type TaskRecord,
} from "@tidegap/core";

import { taskProviderModel, taskSummary } from "../../commands/queue.js";
import { cachedForecast, type ApiContext, type ApiResponse } from "../api.js";
import { taskActionStates, type ActionState, type Send, type Undo } from "./actions.js";
import { dueAt, readinessOrNone, serviceOff } from "./needs-you.js";
import { clipEnd } from "./rows.js";
import { bandOf, formatterFor, gramsText, WORDS, type Formatter } from "./words.js";

const MIN = 60_000;
/** The runners whose tasks wait for the Claude limit (the usage reader's `CLAUDE_PROVIDERS`). */
const CLAUDE_RUNNERS: ReadonlySet<string> = new Set(["claude-code", "anthropic"]);
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** A start the scheduler gives at least two hours of window (core `startFields`). */
const NOT_BEFORE_SPAN = 2 * HOUR;
/** Pick a time offers its times this far apart (the mockups' 07:30, 09:00), plus the first values when they fall between. */
const PICK_STEP_MIN = 30;
/** Pick a time offers this many days from today, or fewer when a repeating task's next run comes first. */
const PICK_DAYS = 14;

/** Preset words in the design's order. */
const PRESET_LABELS: Readonly<Record<PostponePreset, string>> = {
  "1h": WORDS.move.oneHourLater,
  tonight: WORDS.move.tonight,
  tomorrow_morning: WORDS.move.tomorrowMorning,
  after_limit_reset: WORDS.move.afterLimitReset,
};

/** Reasons of a preset that is off, and of a refused picked time. */
const MOVE_WORDS = {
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

/** A task's carbon limit, as the write reads it: grams per run at an hour's intensity for its model. */
interface Budget {
  g: number;
  model: string | undefined;
}

function budgetOf(r: TaskRecord<unknown>): Budget | undefined {
  return typeof r.carbonBudgetG === "number" ? { g: r.carbonBudgetG, model: taskProviderModel(r).model } : undefined;
}

/** The refusal of a choice whose window has no hour under the task's carbon limit (core `CarbonBudgetExceededError`). */
function overBudget(b: Budget): string {
  return `No hour then keeps this task under its carbon limit of ${gramsText(b.g)} CO₂e.`;
}

/**
 * The hours the picker would choose among, and their cleanest intensity;
 * null when the forecast does not reach the window; `over` when the task's
 * carbon limit leaves no hour and the write would refuse the move.
 */
function bandOfWindow(points: readonly { t: string; g: number }[], w: Window, nowMs: number, budget?: Budget): { hours: number[]; g: number } | null | "over" {
  let entries: GridForecastEntry[] = points.map((p) => ({ datetime: p.t, carbonIntensityGCo2PerKwh: p.g }) as GridForecastEntry);
  const pinned = w.from !== undefined && w.from > nowMs;
  if (pinned) {
    entries = entries.filter((e) => Date.parse(e.datetime) + HOUR > w.from!);
    // The picker leaves the task unplanned until the forecast covers the window's first day.
    const last = entries[entries.length - 1];
    const coveredTo = last ? Date.parse(last.datetime) + HOUR : -Infinity;
    if (entries.length === 0 || coveredTo < Math.min(w.to, w.from! + DAY) - HOUR) return null;
  }
  // As the write: only the hours under the carbon limit; none of them in the forecast refuses the move.
  const grams = (g: number) => gramsForIntensity(g, { model: budget?.model });
  const survivors = budget ? entries.filter((e) => grams(e.carbonIntensityGCo2PerKwh) <= budget.g) : entries;
  const picked = selectWindow(survivors, new Date(w.to), { now: () => new Date(nowMs) });
  if (!picked) {
    // The write reads the forecast up to the deadline only.
    const reach = entries.filter((e) => Date.parse(e.datetime) <= w.to);
    if (budget && reach.length > 0 && Math.min(...reach.map((e) => grams(e.carbonIntensityGCo2PerKwh))) > budget.g) return "over";
    return null;
  }
  const earliest = pinned ? w.from! + MIN : nowMs;
  const hours = [...new Set(picked.band.map((e) => Math.max(Date.parse(e.datetime), earliest)))].sort((a, b) => a - b);
  return { hours, g: Math.min(...picked.band.map((e) => e.carbonIntensityGCo2PerKwh)) };
}

/** The forecast a Move reads: its hours, and whether they come from the sample curve. */
interface Forecast {
  points: { t: string; g: number }[];
  sample: boolean;
}

/** The forecast of `region`, or none when the feed fails (the presets then wait for it). */
async function forecastOf(ctx: ApiContext, region: string): Promise<Forecast> {
  try {
    const f = await cachedForecast(ctx, region, 72);
    return { points: f.points, sample: f.source === "mock" || f.source === "synthetic" };
  } catch {
    return { points: [], sample: false };
  }
}

/**
 * What the preview and the toast say of a window: the hour or the hours it
 * runs at (`runs`), with the band, and the grams only when the forecast has
 * a number for them (`grams`): never from the sample curve, never from a
 * value the feed did not give, so no "0 g/kWh" a grid never had.
 */
interface RunWords {
  /** The whole sentence: `runs`, then ` · ` with the band's word and `grams`. */
  line: string;
  /** The hours alone: "Runs Sun 6 Dec at 03:00". */
  runs: string;
  /** "31 g/kWh", or null without a measured or forecast value. */
  grams: string | null;
  /** The sample curve's sentence when the hours come from it, else null. */
  sample: string | null;
  toast: string;
  band: { band: string; word: string } | null;
  /** The first and the last hour it may start at (ISO), or null before the forecast reaches it. */
  hours: [string, string] | null;
}

function runWords(fmt: Formatter, band: { hours: number[]; g: number } | null, w: Window, nowMs: number, sample: boolean): RunWords {
  if (!band) {
    const from = w.from !== undefined && w.from > nowMs ? w.from : nowMs;
    const runs = `Runs from ${fmt.date(from)} ${fmt.time(from)}; the hour is set once the forecast reaches that day.`;
    return { line: runs, runs, grams: null, sample: null, toast: `Moved to ${fmt.date(from)}.`, band: null, hours: null };
  }
  const first = band.hours[0]!;
  const last = band.hours[band.hours.length - 1]!;
  const hours: [string, string] = [new Date(first).toISOString(), new Date(last).toISOString()];
  const b = bandOf(band.g);
  // The sample curve is no measurement, and a value the feed left out (or clamped to 0) is none: the band's word only.
  const grams = !sample && Number.isFinite(band.g) && band.g > 0 ? `${Math.round(band.g)} g/kWh` : null;
  const words = (runs: string, toast: string): RunWords => ({ line: `${runs} · ${b.word}${grams ? ` ${grams}` : ""}`, runs, grams, sample: sample ? WORDS.move.sample : null, toast, band: b, hours });
  if (last <= nowMs + MIN) return words("Runs within 5 minutes", "Moved · runs within 5 minutes.");
  if (first === last) return words(`Runs ${fmt.date(first)} at ${fmt.time(first)}`, `Moved to ${fmt.date(first)} · runs ${fmt.time(first)}.`);
  if (fmt.date(first) === fmt.date(last)) {
    return words(`Runs ${fmt.date(first)} between ${fmt.time(first)} and ${fmt.time(last)}`, `Moved to ${fmt.date(first)} · runs ${fmt.time(first)} to ${fmt.time(last)}.`);
  }
  return words(`Runs between ${fmt.date(first)} ${fmt.time(first)} and ${fmt.date(last)} ${fmt.time(last)}`, `Moved to ${fmt.date(first)} · runs from ${fmt.time(first)}.`);
}

/** The deadline a start gives: the task's own, raised to two hours past the start. */
function startWindow(r: TaskRecord<unknown>, startMs: number): Window {
  const current = Date.parse(r.deadline ?? "");
  return { from: startMs, to: Math.max(Number.isFinite(current) ? current : 0, startMs + NOT_BEFORE_SPAN) };
}

const REPEAT_PERIOD: Readonly<Record<string, { ms: number; word: string }>> = {
  daily: { ms: DAY, word: "daily" },
  weekly: { ms: 7 * DAY, word: "weekly" },
};

/**
 * A repeating task (not a job's run) stays before its next run: the series
 * rolls from its deadline. The refusal of a start past it, or null.
 */
function pastNextRun(r: TaskRecord<unknown>, startMs: number, fmt: Formatter): string | null {
  const period = r.jobId ? undefined : REPEAT_PERIOD[r.repeat ?? ""];
  const current = Date.parse(r.deadline ?? "");
  if (!period || !Number.isFinite(current) || startMs < current + period.ms) return null;
  return `A ${period.word} task cannot move past its next run, ${fmt.dayTime(current + period.ms)}. Pick an earlier time.`;
}

/** The undo of a Move: its toast, the toast after Undo, and the write it sends. */
function moveUndo(title: string, toast: string, send: Send): Undo {
  return { line: toast, kept: `Kept “${title}”.`, send };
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
  /** The points are the sample curve's. */
  sample: boolean;
}

/** The presets, each with its start, the hour it would run, its band and what it sends. */
async function presetsOf(ctx: ApiContext, m: Ready): Promise<Record<string, unknown>[]> {
  const { r, fmt, nowMs } = m;
  const now = new Date(nowMs);
  const reset = await resolveLimitReset(r, now, ctx.limitReset, ctx.store).catch(() => null);
  const budget = budgetOf(r);
  const off = (o: PostponeOption, reason: string) => ({ preset: o.preset, label: PRESET_LABELS[o.preset], time: null, line: null, runs: null, grams: null, sample: null, band: null, hours: null, state: { allowed: false, reason } satisfies ActionState });
  // After the Claude limit resets: never applicable to a task that does not run on Claude.
  const options = postponeOptions(r, now, reset).filter((o) => o.preset !== "after_limit_reset" || CLAUDE_RUNNERS.has(taskProvider(r) ?? ""));
  return options.map((o) => {
    const label = PRESET_LABELS[o.preset];
    if (!o.available || !o.not_before) {
      const reason = presetReason(o, r, fmt, nowMs);
      return { ...off(o, reason), ...(reason === MOVE_WORDS.resetUnknown ? { act: { key: "connect_claude_code", label: MOVE_WORDS.connect } } : {}) };
    }
    const resolved = resolvePostpone(r, { preset: o.preset }, now, reset);
    let w: Window = startWindow(r, Date.parse(o.not_before));
    if (resolved.ok && "dayStart" in resolved.reschedule) {
      w = { from: new Date(resolved.reschedule.dayStart).getTime(), to: new Date(resolved.reschedule.dayEnd).getTime() };
    }
    const past = pastNextRun(r, w.from ?? nowMs, fmt);
    if (past) return off(o, past);
    const band = bandOfWindow(m.points, w, nowMs, budget);
    if (band === "over") return off(o, overBudget(budget!));
    const words = runWords(fmt, band, w, nowMs, m.sample);
    const send: Send = { method: "POST", path: `/api/tasks/${encodeURIComponent(r.taskId)}/postpone`, body: { preset: o.preset } };
    return {
      preset: o.preset,
      label,
      time: fmt.when(o.not_before),
      line: words.line,
      runs: words.runs,
      grams: words.grams,
      sample: words.sample,
      band: words.band,
      hours: words.hours,
      state: { allowed: true } satisfies ActionState,
      undo: moveUndo(m.title, words.toast, send),
    };
  });
}

/** `YYYY-MM-DD` and `HH:MM` of an instant in the answer's zone. */
function inputsOf(fmt: Formatter, ms: number): { day: string; time: string } {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: fmt.zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
  return { day, time: fmt.time(ms) };
}

/** `HH:MM` of `minutes` after midnight. */
function clock(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/**
 * The days Pick a time offers, each `{value: "YYYY-MM-DD", label}` in the
 * answer's zone: Today, Tomorrow, then `Mon 7 Dec`, for PICK_DAYS days, or
 * up to the day of a repeating task's next run (it cannot move past it); a
 * first value later than that (a far deadline) stays offered.
 */
function dayChoices(m: Ready, keep: string[]): { value: string; label: string }[] {
  const { fmt, nowMs, r } = m;
  const today = inputsOf(fmt, nowMs).day;
  const [y, mo, d] = today.split("-").map(Number) as [number, number, number];
  const period = r.jobId ? undefined : REPEAT_PERIOD[r.repeat ?? ""];
  const current = Date.parse(r.deadline ?? "");
  let last = inputsOf(fmt, localToUtcMs(y, mo - 1, d + PICK_DAYS - 1, 12, 0, fmt.zone)).day;
  if (period && Number.isFinite(current)) {
    const nextRun = inputsOf(fmt, current + period.ms - MIN).day;
    if (nextRun < last) last = nextRun;
  }
  for (const k of keep) if (k > last) last = k;
  const out: { value: string; label: string }[] = [];
  for (let i = 0; i < 400; i++) {
    const noon = localToUtcMs(y, mo - 1, d + i, 12, 0, fmt.zone);
    const value = inputsOf(fmt, noon).day;
    if (value > last) break;
    out.push({ value, label: i === 0 ? WORDS.agenda.today : i === 1 ? WORDS.agenda.tomorrow : fmt.date(noon) });
  }
  return out;
}

/** The times Pick a time offers: every PICK_STEP_MIN minutes from 00:00, with the first values that fall between, in order. */
function timeChoices(keep: string[]): { value: string; label: string }[] {
  const all = new Set<string>();
  for (let t = 0; t < 24 * 60; t += PICK_STEP_MIN) all.add(clock(t));
  for (const k of keep) all.add(k);
  return [...all].sort().map((value) => ({ value, label: value }));
}

/** Pick a time: its three ways, their hints, the fields, the days and times to choose from, and the first values. */
function pickOf(m: Ready): Record<string, unknown> {
  const { fmt, nowMs, r } = m;
  const due = dueAt(r);
  const base = Number.isFinite(due) && due > nowMs ? due + HOUR : nowMs + HOUR;
  const step = PICK_STEP_MIN * MIN;
  const first = inputsOf(fmt, Math.ceil(base / step) * step);
  const deadline = Date.parse(r.deadline ?? "");
  // "Cleanest before" starts at the current deadline when it is ahead.
  const finishBy = Number.isFinite(deadline) && deadline > nowMs ? inputsOf(fmt, deadline) : first;
  return {
    label: WORDS.move.pickTime,
    modes: [
      { mode: "exact", label: WORDS.move.exact, hint: WORDS.move.exactHint, fields: ["day", "time"] },
      { mode: "day", label: WORDS.move.cleanestThatDay, hint: WORDS.move.cleanestThatDayHint, fields: ["day"] },
      { mode: "before", label: WORDS.move.cleanestBefore, hint: WORDS.move.cleanestBeforeHint, fields: ["day", "time"] },
    ],
    fields: { day: WORDS.move.day, time: WORDS.move.time, finish_by: WORDS.move.finishBy },
    values: { day: first.day, time: first.time, finish_by: finishBy },
    choices: { days: dayChoices(m, [first.day, finishBy.day]), times: timeChoices([first.time, finishBy.time]) },
    head: WORDS.move.pickTimeHead,
    hint: WORDS.move.pickTimeHint,
    cancel: WORDS.acts.cancel,
    go: WORDS.move.go,
  };
}

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

type Preview =
  | ({ ok: true; send: Send } & RunWords)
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
  const current = Date.parse(r.deadline ?? "");
  const start = mode === "day" ? Math.max(dayStart, nowMs) : at;
  const past = pastNextRun(r, start, fmt);
  if (past) return { ok: false, field: mode === "day" ? "day" : "time", error: past };
  const path = `/api/tasks/${encodeURIComponent(r.taskId)}/reschedule`;
  if (mode === "exact") {
    const when = `${fmt.date(at)} at ${fmt.time(at)}`;
    const past = Number.isFinite(current) && at > current ? `; its deadline moves to this time` : "";
    const line = `Runs ${when}${past}. No carbon choice.`;
    return {
      ok: true,
      line,
      runs: line,
      grams: null,
      sample: null,
      band: null,
      hours: [new Date(at).toISOString(), new Date(at).toISOString()],
      send: { method: "POST", path, body: { at: new Date(at).toISOString() } },
      toast: `Moved to ${fmt.date(at)} · runs ${fmt.time(at)}.`,
    };
  }
  // The day ends a minute before midnight, so its last hour is 23:00 of that day, never the next day's 00:00.
  const end = dayEnd - MIN;
  const w: Window = mode === "day" ? { from: start, to: end } : { to: at };
  const budget = budgetOf(r);
  const band = bandOfWindow(m.points, w, nowMs, budget);
  if (band === "over") return { ok: false, field: mode === "day" ? "day" : "time", error: overBudget(budget!) };
  const words = runWords(fmt, band, w, nowMs, m.sample);
  const body = mode === "day" ? { day_start: new Date(start).toISOString(), day_end: new Date(end).toISOString() } : { deadline: new Date(at).toISOString() };
  return { ok: true, ...words, send: { method: "POST", path, body } };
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
  // Move is never applicable (the task ended): 409; not now (it runs, it is in a batch): its grey state.
  const state = states.later;
  if (!state) return { status: 409, body: { error: "this task cannot move", reason: note ?? MOVE_WORDS.notMovable } };
  if (!state.allowed) return { status: 200, body: { ...head, state, presets: [], pick: null, note: null } };
  const mode = params.get("mode");
  // An exact time reads no forecast.
  const forecast = mode === "exact" ? { points: [], sample: false } : await forecastOf(ctx, r.region);
  const m: Ready = { r, title, fmt, nowMs: now.getTime(), ...forecast };
  if (mode !== null) {
    if (mode !== "exact" && mode !== "day" && mode !== "before") return { status: 400, body: { error: "mode must be exact, day or before" } };
    const p = previewOf(m, mode, params.get("day") ?? "", params.get("time") ?? "");
    return {
      status: 200,
      body: p.ok
        ? { ...head, mode, line: p.line, runs: p.runs, grams: p.grams, sample: p.sample, band: p.band, hours: p.hours, error: null, go: { allowed: true }, undo: moveUndo(title, p.toast, p.send) }
        : { ...head, mode, line: null, runs: null, grams: null, sample: null, band: null, hours: null, error: { field: p.field, text: p.error }, go: { allowed: false, reason: MOVE_WORDS.needsLater } },
    };
  }
  return { status: 200, body: { ...head, state, presets: await presetsOf(ctx, m), pick: pickOf(m), note: WORDS.move.note } };
}
