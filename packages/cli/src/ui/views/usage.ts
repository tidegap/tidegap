/**
 * `GET /api/view/usage[?spend=1][&setup=1]`: the sidebar's Claude limit
 * control and its panel, worded on the server from this machine's
 * `usage/v1` document. The control shows the fullest current window, its
 * percent and a tone (amber from 85 %, red from 95 %, never green: green
 * belongs to the grid); an old reading, no reading and an unknown one each
 * say so in words. The panel lists the windows, Codex and Show spend.
 * `spend=1` adds the spend table (a log scan of a few seconds: on a click,
 * never on a poll). `setup=1` adds what Connect Claude Code would do, read
 * from Claude Code's settings file only when the panel opens without a
 * current reading.
 */

import { shownSettingsPath } from "../../claude-settings.js";
import { inspectStatusline, launcherCommand, type StatuslineState } from "../../commands/statusline-setup.js";
import type { ClaudeLimitState, LimitWindow, UsageDocument } from "../../usage/index.js";
import type { ApiContext, ApiResponse } from "../api.js";
import { formatterFor, type Formatter } from "./words.js";

/** A window's percent from which the control turns amber, and red. */
export const USAGE_AMBER_PCT = 85;
export const USAGE_RED_PCT = 95;

type Tone = "ok" | "amber" | "red" | "old" | "none";

interface WindowRow {
  label: string;
  /** Percent used; null once the window reset since the reading. */
  pct: number | null;
  text: string;
  resets: string;
  tone: Tone;
}

const SHORT: Readonly<Record<string, string>> = { five_hour: "5h", seven_day: "week" };
const LONG: Readonly<Record<string, string>> = { five_hour: "5 hours", seven_day: "Week" };
const SOURCES: Readonly<Record<string, string>> = { statusline: "Claude Code", api: "Anthropic's usage API", cache: "Anthropic's usage API" };

const NOT_SENT = "Claude Code does not send its limits to Tidegap yet.";
const CONNECTED = "Connected. Limits appear after Claude Code's next reply.";

function toneOf(pct: number): Tone {
  return pct >= USAGE_RED_PCT ? "red" : pct >= USAGE_AMBER_PCT ? "amber" : "ok";
}

function windowRow(label: string, w: { pct: number | null; resets_at: string }, fmt: Formatter, nowMs: number): WindowRow {
  const resets = Date.parse(w.resets_at);
  if (w.pct === null || !(resets > nowMs)) return { label, pct: null, text: "reset since seen", resets: "", tone: "none" };
  return { label, pct: w.pct, text: `${Math.round(w.pct)}%`, resets: `resets ${fmt.when(resets)}`, tone: toneOf(w.pct) };
}

/** The current window with the highest percent (5 hours on a tie), as the summary's limit line names it. */
function fullest(c: ClaudeLimitState, nowMs: number): [string, LimitWindow] | undefined {
  const live = (["five_hour", "seven_day"] as const)
    .map((name) => [name, c[name]] as const)
    .filter((x): x is readonly [typeof x[0], LimitWindow] => x[1] !== undefined && Date.parse(x[1].resets_at) > nowMs);
  return live.length ? [...live.reduce((a, b) => (b[1].pct > a[1].pct ? b : a))] : undefined;
}

/** The narrow bar's label without a current percent. */
const SHORT_NONE = "Claude";
const UNKNOWN_CONTROL = { state: "unknown", title: "Claude limits ?", short: "Claude ?", line: "Could not read them", action: null, pct: null, tone: "none" } as const;

/**
 * The sidebar control, or null when limit reads are off (never applicable:
 * not drawn). `title` is the full control's heading; `short` the narrow
 * bar's label (`Claude 72%`).
 */
function control(c: ClaudeLimitState, fmt: Formatter, nowMs: number): Record<string, unknown> | null {
  if (c.status === "disabled") return null;
  if (c.status === "unavailable" && c.error?.cause === "no_data") {
    return { state: "setup", title: "Claude limits", short: SHORT_NONE, line: "No reading yet", action: "Set up", pct: null, tone: "none" };
  }
  if (c.status === "unavailable") return UNKNOWN_CONTROL;
  const top = fullest(c, nowMs);
  if (!top) return { state: "reset", title: "Claude limits", short: SHORT_NONE, line: "Reset since the last reading", action: null, pct: null, tone: "none" };
  const [name, w] = top;
  const pct = `${Math.round(w.pct)}%`;
  const head = `Claude ${SHORT[name]} · ${pct}`;
  if (c.stale && c.fetched_at) {
    return {
      state: "old",
      title: `${head} · old`,
      short: `Claude ${pct} · old`,
      line: `Reading from ${fmt.when(c.fetched_at)}, ${fmt.ago(c.fetched_at)}`,
      action: null,
      pct: w.pct,
      tone: "old",
    };
  }
  return { state: "ok", title: head, short: `Claude ${pct}`, line: `Resets ${fmt.when(w.resets_at)}`, action: null, pct: w.pct, tone: toneOf(w.pct) };
}

/** The panel's Claude part: where the reading comes from, its windows, and what is wrong with it. */
function claudePart(c: ClaudeLimitState, fmt: Formatter, nowMs: number): Record<string, unknown> {
  const windows: WindowRow[] = [];
  let message: string | null = null;
  if (c.status === "disabled") message = "Limit reads are off (TIDEGAP_USAGE=off).";
  else if (c.status === "unavailable") message = c.error?.cause === "no_data" ? null : c.error?.message || "Could not read them.";
  else {
    for (const name of ["five_hour", "seven_day"] as const) {
      const w = c[name];
      if (w) windows.push(windowRow(LONG[name]!, w, fmt, nowMs));
    }
    for (const s of c.scoped) windows.push(windowRow(`Week, ${s.model}`, s, fmt, nowMs));
    if (c.stale) message = c.error ? `Last good value. ${c.error.message}` : "Last good value; it may be old.";
  }
  const from = c.source ? `from ${SOURCES[c.source] ?? c.source}` : "";
  const at = c.fetched_at ? `${fmt.when(c.fetched_at)}, ${fmt.ago(c.fetched_at)}` : "";
  return { sub: [from, at].filter(Boolean).join(" · ") || null, windows, message };
}

function capital(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** The panel's Codex part, or null without Codex logs. */
function codexPart(d: UsageDocument, fmt: Formatter, nowMs: number): Record<string, unknown> | null {
  const x = d.codex;
  if (!x || x.status === "not_found") return null;
  if (x.status === "no_limits") return { title: "Codex", sub: null, windows: [], message: "No limit reading in the Codex logs yet." };
  const windows: WindowRow[] = [];
  for (const name of ["five_hour", "seven_day"] as const) {
    const w = x[name];
    if (w) windows.push(windowRow(LONG[name]!, w, fmt, nowMs));
  }
  const plan = x.plan_type ? capital(x.plan_type) : "";
  if (windows.length > 0 && windows.every((w) => w.pct === null)) {
    // Every window reset since the reading: its rows would say nothing.
    const message = x.as_of ? `No reading for ${fmt.ago(x.as_of).replace(/ ago$/, "")}.` : "No current reading.";
    return { title: "Codex", sub: plan || null, windows: [], message };
  }
  const seen = x.as_of ? `seen ${fmt.ago(x.as_of)}` : "";
  return { title: "Codex", sub: [plan, seen].filter(Boolean).join(" · ") || null, windows, message: null };
}

const UNITS: readonly [string, number][] = [
  ["k", 1e3],
  ["M", 1e6],
  ["B", 1e9],
];

/** A token count in at most four characters plus a unit: 999, 9.9k, 27k, 5.5M, 1.0B. */
export function compactCount(n: number): string {
  const v = Number(n) || 0;
  if (v < 999.5) return String(Math.round(v));
  for (const [unit, size] of UNITS) {
    const tenths = Math.round((v * 10) / size);
    if (tenths < 100) return `${(tenths / 10).toFixed(1)}${unit}`;
    const whole = Math.round(v / size);
    if (whole < 1000 || unit === "B") return `${whole}${unit}`;
  }
  return String(Math.round(v));
}

/** "$711.01"; whole dollars from $1,000 ("$12,346"), so the cost column keeps its width. */
function usd(v: number | null | undefined): string {
  if (v === null || v === undefined) return "no price";
  return v >= 1000 ? `$${Math.round(v).toLocaleString("en-US")}` : `$${v.toFixed(2)}`;
}

const SPEND_COLUMNS: readonly [string, string, string][] = [
  ["input", "in", "Input tokens"],
  ["output", "out", "Output tokens"],
  ["cache_write", "cache w", "Cache write tokens"],
  ["cache_read", "cache r", "Cache read tokens"],
];

type SpendRowIn = Record<string, unknown> & { cost_usd?: number | null };

/** The spend table: a header, then Total, By model and Recent sessions (an empty group left out). */
function spendTable(d: UsageDocument, fmt: Formatter): Record<string, unknown> | null {
  const spend = d.claude_spend;
  if (!spend) return null;
  const row = (label: string, r: SpendRowIn) => ({
    label,
    counts: SPEND_COLUMNS.map(([key]) => ({ text: compactCount(Number(r[key]) || 0), title: (Number(r[key]) || 0).toLocaleString("en-US") })),
    cost: usd(r.cost_usd),
  });
  const groups: { title: string | null; rows: ReturnType<typeof row>[] }[] = [{ title: null, rows: [row("Total", spend.total as unknown as SpendRowIn)] }];
  const models = spend.by_model.map((m) => row(m.model, m as unknown as SpendRowIn));
  if (models.length) groups.push({ title: "By model", rows: models });
  // The time leads, so an ellipsis on a long project name never hides it.
  const sessions = spend.sessions.map((s) => row(`${fmt.time(s.last_activity)} · ${s.project}`, s as unknown as SpendRowIn));
  if (sessions.length) groups.push({ title: "Recent sessions", rows: sessions });
  const note = [
    `${spend.note}.`,
    spend.unpriced_models.length ? ` No price for ${spend.unpriced_models.join(", ")}.` : "",
    spend.truncated ? " Partial: the scan stopped at its cap; the oldest logs are not counted." : "",
  ].join("");
  return {
    title: "Claude spend",
    sub: `since ${fmt.time(spend.window.start)} (${spend.window.label})`,
    header: [...SPEND_COLUMNS.map(([, text, title]) => ({ text, title })), { text: "cost", title: "API list-price estimate" }],
    groups,
    note,
  };
}

/** What Connect Claude Code would do for this statusLine state. */
function setupFor(
  state: StatuslineState,
  reason: string | undefined,
  command: string,
  noReading: boolean,
  shown: string,
): Record<string, unknown> | null {
  const connect = {
    text: NOT_SENT,
    hint: "Connect Claude Code adds one line to Claude Code's settings so it shares its limits after each answer. Nothing else changes, and you can remove it.",
    action: "Connect Claude Code",
    after: "Connected before and the reading stopped? The same place shows Reconnect.",
  };
  const base = { command, connected: CONNECTED, failed: "Could not connect Claude Code. Run this command instead:" };
  switch (state) {
    case "absent":
      return { ...base, state, ...connect };
    case "other":
      return { ...base, state, ...connect, text: `${NOT_SENT} Your status line keeps working: Tidegap wraps it.` };
    case "connected":
      // A working hook under an old reading needs nothing.
      return noReading ? { ...base, state, text: CONNECTED, hint: null, action: null, after: null } : null;
    case "legacy":
      return { ...base, state, text: "The Tidegap hook is from an older version.", hint: null, action: "Reconnect", after: null };
    case "stale":
      return { ...base, state, text: "The Tidegap hook points at an old install.", hint: null, action: "Reconnect", after: null };
    default:
      return {
        ...base,
        state,
        text: `Tidegap cannot read ${shown}, so it cannot connect: ${reason ?? "it cannot be read"}.`,
        hint: "Fix the file, then run this command:",
        action: null,
        after: null,
      };
  }
}

/** `GET /api/view/usage`. */
export async function usageView(ctx: ApiContext, params: URLSearchParams): Promise<ApiResponse> {
  const now = ctx.now?.() ?? new Date();
  const nowMs = now.getTime();
  const fmt = formatterFor(params, now);
  // A server without a usage source draws no control and no panel.
  if (!ctx.usage) return { status: 200, body: { tz: fmt.zone, control: null, panel: null } };
  const spend = params.get("spend") === "1";
  let d: UsageDocument;
  try {
    d = await ctx.usage({ spend, summary: false });
  } catch {
    // A scan or read error can name a path; the page needs only the fact.
    return {
      status: 200,
      body: { tz: fmt.zone, control: UNKNOWN_CONTROL, panel: null },
    };
  }
  const c = d.claude;
  const noReading = c.status === "unavailable" && c.error?.cause === "no_data";
  // Claude Code's settings file is read only when the panel asks and the reading is missing or old.
  const statusline = params.get("setup") === "1" ? ctx.statusline : undefined;
  let setup: Record<string, unknown> | null = null;
  if (statusline && (noReading || (c.source === "statusline" && c.stale))) {
    const insp = inspectStatusline(statusline.settingsPath);
    setup = setupFor(insp.state, insp.reason, launcherCommand(statusline.launcher, "usage install-hook"), noReading, shownSettingsPath(insp.path));
  }
  return {
    status: 200,
    body: {
      tz: fmt.zone,
      control: control(c, fmt, nowMs),
      panel: {
        title: "Claude limits",
        note: "Tidegap only reads these. “After the Claude limit resets” in Move uses the reset time.",
        claude: claudePart(c, fmt, nowMs),
        codex: codexPart(d, fmt, nowMs),
        show_spend: { label: "Show spend", hint: "Reads your local Claude Code logs; takes a few seconds.", scanning: "Scanning…" },
        spend: spendTable(d, fmt),
        setup,
        other_way:
          "Other way: set TIDEGAP_USAGE_OAUTH=1 in ~/.tidegap/config; Tidegap then reads Anthropic's usage API with your Claude Code login (off by default).",
      },
    },
  };
}
