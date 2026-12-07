/**
 * `GET /api/view/settings` (redesign U39): the Settings view, worded on the
 * server. Its navigation with each section's state, General, Grid region
 * (one answer, the search list ranked here, the locked and sample states)
 * and Run limits (value and source per cell, the editor's words). The page
 * draws; it ranks, counts and words nothing.
 *
 * `POST /api/view/limits` is the Run limits editor's one write: the typed
 * text in the CLI's grammar (`45m`, `none`, `2`) or `null` for the default,
 * for one row of runners. The server parses it, refuses it with a sentence
 * for the editor, or stores it with the same atomic writer as
 * `tidegap limits` and answers the new section with its outcome sentence.
 *
 * Who may read and write: the router's rule, the same as `/api/settings*`
 * (the page token or a `macos` client token, never an extension).
 */

import {
  carbonBudgetConfigPath,
  DURATION_FORM_ERROR,
  DurationError,
  formatRunLimitValue,
  parseRunLimitValue,
  RETRIES_ERROR,
  RETRY_DELAY_ERROR,
  RUN_LIMITS,
  type RunLimitDefinition,
  type RunLimitName,
} from "@tidegap/core";

import { limitRunners, limitsJson, setLimitForRunners, type LimitJsonValue, type LimitRunnerJson, type LimitSettingJson } from "../../limits.js";
import { guardedFolderResponse, guardedLinkError } from "../../providers/macos-privacy.js";
import { regionCatalog, regionView, type RegionCatalogItem, type RegionView, type RegionViewInputs } from "../../region.js";
import type { ApiContext, ApiResponse } from "../api.js";
import { rateLimited } from "../rate-limit.js";
import { envGuardedReason, limited } from "../settings.js";
import type { ActionState } from "./actions.js";
import { channelsNav } from "./channels.js";
import { generalSection, tokensNav } from "./tokens.js";
import { countText } from "./words.js";

const DOCS = "https://www.tidegap.com/docs#";

/** The 403 sentence an extension token gets for Settings: it never sees them. */
export const SETTINGS_FORBIDDEN = "Settings open on the page that tidegap ui opens and in the Mac app.";

/** One item of Settings' own navigation: the section, its name and its state in a word or a number. */
export interface NavItem {
  id: "general" | "region" | "limits" | "notifications" | "extension";
  label: string;
  /** The short state beside the name (`System theme`, `FR`, `defaults`, `1`), or null. */
  hint: string | null;
  /** `danger` when the section holds a failure (a failing channel). */
  tone: "danger" | null;
  /** The state in a sentence, for a screen reader. */
  aria: string;
}

// ── Grid region ─────────────────────────────────────────────────────────

/** How the region in use was chosen, as the section names it. */
export type RegionState = "automatic" | "approximate" | "fallback" | "set_here" | "set_at_start" | "set_by_key_file";

export interface RegionItem {
  /** The value to POST to `/api/settings/region` as `zone`. */
  value: string;
  label: string;
  detail: string;
  /** The zone in use now. */
  current: boolean;
  /** The button that stores it, and the sentence to show once it is stored. */
  use: string;
  done: string;
}

/** A pill beside the answer: `accent` for a region set here, `warn` for a locked one or sample data, `info` otherwise. */
export interface RegionPill {
  text: string;
  tone: "info" | "warn" | "accent";
}

export interface RegionNote {
  text: string;
  tone: "info" | "warn";
  link: { label: string; href: string } | null;
}

const KEY_FILE_VAR = "TIDEGAP_DEFAULT_REGION";
const LOCKED_AT_START = "Locked by the start option";
const LOCKED_BY_KEY_FILE = "Locked by the key file";
const CHANGE_NOTE = "Waiting tasks keep their hour; new hours use the new region.";

/** "France (FR)", or the code alone for a zone outside the catalog. */
function zoneLabel(zone: string, name: string | undefined): string {
  return name ? `${name} (${zone})` : zone;
}

/** "PSE · ENTSO-E, live" / "PSE · ENTSO-E, sample curve". */
function itemDetail(z: RegionCatalogItem): string {
  return `${z.operator} · ${z.dataSource.label}, ${z.dataSource.live ? "live" : "sample curve"}`;
}

/**
 * Catalog zones whose code, name, country, operator or data source contain
 * `query` (any case). An exact zone or country code comes first, then a code
 * or name that starts with the query, then the rest, each in catalog order:
 * "ES" finds Spain first, not the first zone whose operator contains "es".
 */
export function rankCatalog(catalog: readonly RegionCatalogItem[], query: string): RegionCatalogItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...catalog];
  const low = (f: string | undefined) => (f ?? "").toLowerCase();
  const rank = (z: RegionCatalogItem) =>
    low(z.zone) === q || low(z.country) === q ? 0 : [z.zone, z.name, z.countryName].some((f) => low(f).startsWith(q)) ? 1 : 2;
  return catalog
    .map((z, i) => ({ z, i }))
    .filter(({ z }) => [z.zone, z.name, z.country, z.countryName, z.operator, z.dataSource.label, z.dataSource.id].some((f) => low(f).includes(q)))
    .map(({ z, i }) => ({ z, i, r: rank(z) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.z);
}

function regionState(v: RegionView): RegionState {
  switch (v.source) {
    case "setting":
      return "set_here";
    case "flag":
    case "config":
      return "set_at_start";
    case "env":
      return "set_by_key_file";
    case "fallback":
      return "fallback";
    default:
      return v.approximate ? "approximate" : "automatic";
  }
}

const PILL_TONE: Readonly<Record<RegionState, RegionPill["tone"]>> = {
  automatic: "info",
  approximate: "info",
  fallback: "info",
  set_here: "accent",
  set_at_start: "warn",
  set_by_key_file: "warn",
};

const PILL: Readonly<Record<RegionState, string>> = {
  automatic: "Automatic",
  approximate: "Approximate",
  fallback: "Automatic",
  set_here: "Set here",
  set_at_start: "Set at start",
  set_by_key_file: "Set in the key file",
};

/** The line under the answer: where the region came from and whether its data is live. */
function sourceLine(v: RegionView, state: RegionState, operator: string | undefined): string {
  const data = v.dataSource.live ? `live data from ${v.dataSource.label}` : "sample curve";
  const tz = v.timeZone ?? "";
  switch (state) {
    case "automatic":
      return `From your time zone, ${tz} · ${data}`;
    case "approximate":
      return `${operator ? `The ${operator} grid · ` : ""}from your time zone, ${tz}`;
    case "fallback":
      return tz ? `Your time zone, ${tz}, has no grid here yet, so Tidegap uses this one · ${data}` : `No time zone found, so Tidegap uses this one · ${data}`;
    case "set_here":
      return v.dataSource.live ? `Live data from ${v.dataSource.label}` : "Sample curve";
    case "set_at_start":
      return `Set when Tidegap's page started · ${data}`;
    case "set_by_key_file":
      return `Set by ${KEY_FILE_VAR} in Tidegap's key file · ${data}`;
  }
}

/** The region section of one request. `q` is the search typed in the list. */
export function regionSection(inputs: RegionViewInputs, query: string): Record<string, unknown> {
  const v = regionView(inputs);
  const catalog = regionCatalog(inputs.credentials);
  const zone = catalog.find((z) => z.zone === v.effective);
  const state = regionState(v);
  const locked = state === "set_at_start" || state === "set_by_key_file";
  const lockReason = state === "set_by_key_file" ? LOCKED_BY_KEY_FILE : LOCKED_AT_START;
  // Approximate: the grid's name, and its zone code as the tag ("Mid-Atlantic US" · US-MIDA-PJM).
  const answer = state === "approximate" ? (v.name ?? v.effective) : zoneLabel(v.effective, v.name);
  const pills: RegionPill[] = [state === "approximate" ? { text: v.effective, tone: "info" } : { text: PILL[state], tone: PILL_TONE[state] }];
  if (!v.dataSource.live) pills.push({ text: "Sample curve", tone: "warn" });

  const notes: RegionNote[] = [];
  const envGuarded = envGuardedReason(inputs.guard);
  if (envGuarded) notes.push({ text: envGuarded, tone: "warn", link: null });
  if (state === "set_at_start") notes.push({ text: "Tidegap's page was started with a region, so this choice is locked until it restarts without one.", tone: "info", link: null });
  if (state === "set_by_key_file") {
    notes.push({ text: `${KEY_FILE_VAR} in Tidegap's key file sets the region, so this choice is locked until that line is removed.`, tone: "info", link: null });
  }
  if (locked && v.stored && v.stored !== v.effective && !v.ignored) {
    const stored = catalog.find((z) => z.zone === v.stored);
    notes.push({ text: `${zoneLabel(v.stored, stored?.name)}, chosen here, applies once the start option is gone.`, tone: "info", link: null });
  }
  if (v.ignored) notes.push({ text: `The stored region ${shownValue(v.ignored)} is not a grid zone Tidegap knows, so it is ignored.`, tone: "warn", link: null });
  if (v.approximate) {
    notes.push({ text: `Approximate: ${v.approximate.note} Pick yours if it differs.`, tone: "warn", link: v.requestUrl ? { label: "Not listed? Request your region", href: v.requestUrl } : null });
  } else if (state === "fallback") {
    notes.push({ text: "Pick your grid in the list below.", tone: "warn", link: v.requestUrl ? { label: "Not listed? Request your region", href: v.requestUrl } : null });
  }
  if (!v.dataSource.live) {
    const key = v.dataSource.keyVar;
    notes.push({
      text: `The hours come from a sample curve: synthetic, not a measurement.${key ? ` Live data needs a free ${v.dataSource.label} key.` : ""}`,
      tone: "warn",
      link: null,
    });
  }

  const details =
    state === "set_at_start" && v.source === "flag"
      ? { label: "Details", value: `tidegap ui --region ${v.effective}` }
      : state === "set_by_key_file"
        ? { label: "Details", value: `${KEY_FILE_VAR}=${v.effective}` }
        : !v.dataSource.live && v.dataSource.keyVar
          ? {
              // The one way to the instructions: a folded part under the sample note.
              label: "How to add the key",
              folded: true,
              text: `Add ${v.dataSource.keyVar}=<your key> to Tidegap's key file. The next read of the grid uses it; nothing restarts.`,
              value: v.dataSource.keyVar,
              link: { label: "Where to get a key", href: `${DOCS}region` },
            }
          : null;

  const lockedState: ActionState = { allowed: false, reason: lockReason };
  const detected = catalog.find((z) => z.zone === v.detected.region);
  const autoLabel = `Automatic: ${zoneLabel(v.detected.region, detected?.name)}, from your time zone`;
  const autoDone = `Grid region is now automatic: ${zoneLabel(v.detected.region, detected?.name)}, from your time zone. ${CHANGE_NOTE}`;
  const q = query.trim().slice(0, 64);
  const matches = rankCatalog(catalog, q);
  const items: RegionItem[] = matches.map((z) => ({
    value: z.zone,
    label: zoneLabel(z.zone, z.name),
    detail: itemDetail(z),
    current: z.zone === v.effective,
    use: `Use ${zoneLabel(z.zone, z.name)}`,
    done: `Grid region is now ${zoneLabel(z.zone, z.name)}. ${CHANGE_NOTE}`,
  }));
  const setHere = state === "set_here" || !!v.ignored;
  return {
    title: "Grid region",
    state,
    zone: v.effective,
    answer,
    pills,
    line: sourceLine(v, state, zone?.operator),
    notes,
    details,
    change: { label: state === "automatic" || state === "fallback" ? "Change region" : "Change…", state: locked ? lockedState : { allowed: true } },
    use_auto: setHere && !locked ? { label: "Use automatic", value: "auto", state: { allowed: true }, done: autoDone } : null,
    search: {
      label: "Change region",
      placeholder: "Search a country, a zone code or a grid operator",
      query: q,
      // The automatic choice stays first in the list, whatever is typed.
      auto: { value: "auto", label: autoLabel, detail: "", current: !setHere && !locked, use: "Use automatic", done: autoDone },
      items,
      count: q && items.length > 0 ? `${countText(items.length)} grid ${items.length === 1 ? "zone matches" : "zones match"} “${q}”.` : null,
      no_match: q && items.length === 0 ? `No grid zone matches “${q}”. Try a country, a zone code such as PL, or a grid operator such as PJM.` : null,
      note: CHANGE_NOTE,
    },
  };
}

// ── Run limits ──────────────────────────────────────────────────────────

/** Each run limit's name, in Settings and in the job form's Limits. */
export const COLUMN_LABEL: Readonly<Record<RunLimitName, string>> = {
  command_timeout: "Command time limit",
  llm_timeout: "Model time limit",
  retries: "Retries",
  retry_delay: "Wait before a retry",
};

const ROW_LABEL: Readonly<Record<string, string>> = {
  command: "Commands",
  "claude-code": "Claude Code",
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Gemini",
  ollama: "Ollama",
};

/** Runners whose rows merge into one when every cell reads the same ("OpenAI, Gemini, Ollama"). */
const MODEL_APIS: ReadonlySet<string> = new Set(["anthropic", "openai", "gemini", "ollama"]);

const DURATION_HINT = "A duration such as 90s, 30m, 1.5h or 2d.";
const RETRIES_HINT = "A whole number from 0 to 10; 0 turns retries off.";
const NO_LIMIT_WARNING = "A run with no time limit holds every other due task while it runs, for hours if it hangs.";

/** A limit in seconds as a cell reads it: `90 s`, `45 min`, `1 h 30 min`, `2 days`, `No limit`. */
export function limitText(value: LimitJsonValue): string {
  if ("value" in value) return countText(value.value);
  const s = value.value_s;
  if (s === "none") return "No limit";
  if (s % 86_400 === 0 && s >= 2 * 86_400) return `${s / 86_400} days`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const parts = [h ? `${h} h` : "", m ? `${m} min` : "", sec ? `${sec} s` : ""].filter(Boolean);
  return parts.join(" ") || "0 s";
}

/** A value in the CLI grammar, as the editor's field starts: `30m`, `none`, `2`. */
function draftText(def: Readonly<RunLimitDefinition>, value: LimitJsonValue): string {
  if ("value" in value) return String(value.value);
  return formatRunLimitValue(def, value.value_s === "none" ? "none" : value.value_s * 1000);
}

function sourceWord(source: string): string {
  if (source === "default") return "default";
  if (source === "setting") return "all runners";
  return "set here";
}

function jsonDef(s: LimitSettingJson): Readonly<RunLimitDefinition> {
  return RUN_LIMITS.find((d) => d.name === s.setting)!;
}

function sameValue(a: LimitJsonValue | null | undefined, b: LimitJsonValue | null | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

interface CellFacts {
  setting: LimitSettingJson;
  runners: readonly string[];
  /** The value shown, its source word, the stored value at this layer, and the default it falls back to. */
  value: LimitJsonValue;
  source: string;
  stored: LimitJsonValue | null;
  fallback: LimitJsonValue | null;
  /** A sentence the editor's hint adds (the runners whose own default differs from the row's). */
  note?: string;
}

/** One cell: its value and source, and its editor's words. */
function cellOf(f: CellFacts, rowLabel: string): Record<string, unknown> {
  const def = jsonDef(f.setting);
  const column = COLUMN_LABEL[f.setting.setting];
  const label = `${rowLabel} · ${column.charAt(0).toLowerCase()}${column.slice(1)}`;
  const timeLimit = f.setting.kind === "time_limit";
  const subject = f.runners.length === 0 ? "every runner" : f.runners.map((r) => ROW_LABEL[r] ?? r).join(", ");
  const source = sourceWord(f.source);
  const hint = f.setting.kind === "count" ? RETRIES_HINT : DURATION_HINT;
  return {
    applies: true,
    setting: f.setting.setting,
    value: limitText(f.value),
    source,
    // A value set here reads in the accent tone.
    tone: source === "set here" ? "accent" : null,
    label,
    editor: {
      title: label,
      hint: f.note ? `${hint} ${f.note}` : hint,
      draft: draftText(def, f.stored ?? f.value),
      // `value` is what Save no limit sends: the word of the limits grammar.
      no_limit: timeLimit ? { label: "No limit", warning: NO_LIMIT_WARNING, save: "Save no limit", value: "none" } : null,
      use_default: {
        label: f.fallback ? `Use default (${limitText(f.fallback)})` : "Use default",
        state: f.stored ? { allowed: true } : { allowed: false, reason: "It uses the default now." },
      },
      cancel: "Cancel",
      save: "Save",
      write: { setting: f.setting.setting, runners: [...f.runners] },
      done: `${column} for ${subject} saved. Runs that start from now get it; running tasks keep theirs.`,
    },
  };
}

const NOT_APPLY = { applies: false, value: "—", source: "does not apply" } as const;

/** The default most runners of a setting share (the first such in runner order), and the runners whose own default differs. */
function commonDefault(s: LimitSettingJson): { value: LimitJsonValue; others: LimitRunnerJson[] } {
  const counts = new Map<string, number>();
  const count = (r: LimitRunnerJson): number => counts.get(JSON.stringify(r.default)) ?? 0;
  for (const r of s.runners) counts.set(JSON.stringify(r.default), count(r) + 1);
  let best = s.runners[0]!;
  for (const r of s.runners) if (count(r) > count(best)) best = r;
  return { value: best.default, others: s.runners.filter((r) => !sameValue(r.default, best.default)) };
}

/** "Without a value here, Claude Code uses its own default, 30 min.", or undefined when every runner shares the default. */
function ownDefaultsNote(others: readonly LimitRunnerJson[]): string | undefined {
  if (others.length === 0) return undefined;
  return `Without a value here, ${others.map((r) => `${ROW_LABEL[r.runner] ?? r.runner} uses its own default, ${limitText(r.default)}`).join("; ")}.`;
}

/** The Run limits section: the all-runners row, then one row per runner, model APIs that read alike merged. */
export function limitsSection(configPath: string = carbonBudgetConfigPath()): Record<string, unknown> {
  const json = limitsJson(configPath);
  const settings = json.settings;
  // The All runners row shows one value per limit: what is set there, else the default most runners share.
  // A runner with its own default (Claude Code's model time limit) is named in the editor's hint and in its own row.
  const allCells = settings.map((s) => {
    const common = commonDefault(s);
    const note = ownDefaultsNote(common.others);
    if (s.all) return cellOf({ setting: s, runners: [], value: s.all, source: "setting:all", stored: s.all, fallback: common.value, note }, "All runners");
    return cellOf({ setting: s, runners: [], value: common.value, source: "default", stored: null, fallback: common.value, note }, "All runners");
  });
  /** Each limit's value in the All runners row, to tell which runner cells read it. */
  const allShown = settings.map((s) => s.all ?? commonDefault(s).value);
  const runners: string[] = [];
  for (const s of settings) for (const r of s.runners) if (!runners.includes(r.runner)) runners.push(r.runner);
  const runnerOf = (s: LimitSettingJson, runner: string): LimitRunnerJson | undefined => s.runners.find((r) => r.runner === runner);
  /** A runner's cells as comparable facts: merged rows need every cell to read alike. */
  const key = (runner: string) => JSON.stringify(settings.map((s) => {
    const r = runnerOf(s, runner);
    return r ? [r.effective, r.source.startsWith("setting:") ? "own" : r.source, r.stored, r.default, s.per_runner] : null;
  }));
  const groups: string[][] = [];
  for (const runner of runners) {
    const last = groups.at(-1);
    if (last && MODEL_APIS.has(runner) && MODEL_APIS.has(last[0]!) && key(last[0]!) === key(runner)) last.push(runner);
    else groups.push([runner]);
  }
  const rows = groups.map((group) => {
    const label = group.map((r) => ROW_LABEL[r] ?? r).join(", ");
    return {
      key: group.join(","),
      label,
      cells: settings.map((s, si) => {
        const r = runnerOf(s, group[0]!);
        if (!r) return NOT_APPLY;
        // A setting without per-runner keys (the command time limit) has one runner: its key is the all-runners key.
        // The All runners cell owns a stored value ("set here"); this row reads it from there ("all runners").
        if (!s.per_runner) return { ...cellOf({ setting: s, runners: [], value: r.effective, source: s.all ? "setting" : r.source, stored: s.all, fallback: r.default }, label), editable: true };
        const next = s.all ?? r.default;
        // A value not set for this runner that reads as the All runners row's comes from there; its own different default is "default".
        const source = r.source === "default" && sameValue(r.default, allShown[si]) ? "setting" : r.source;
        return { ...cellOf({ setting: s, runners: group, value: r.effective, source, stored: r.stored, fallback: next }, label), editable: true };
      }),
    };
  });
  const allRow = { key: "all", label: "All runners", cells: allCells.map((c) => ({ ...c, editable: true })) };
  const setHere = settings.reduce((n, s) => n + (s.all ? 1 : 0) + s.runners.filter((r) => r.stored).length, 0);
  return {
    title: "Run limits",
    intro: "What a run gets now. A task's or a job's own value wins over these. Click a value to change it.",
    runner_column: "Runner",
    columns: settings.map((s) => ({ setting: s.setting, label: COLUMN_LABEL[s.setting] })),
    rows: [allRow, ...rows],
    ignored: json.ignored.map((l) => `Ignored line in the settings file: “${l.key}=${shownValue(l.value)}”: ${l.reason}`),
    set_here: setHere,
  };
}

/** The longest value of a settings-file line the page shows as written: a limit or a zone is short. */
const SHOWN_VALUE_MAX = 12;

/**
 * A value of an ignored settings-file line, as the page shows it. A longer one
 * may be a key or token pasted into the wrong line, so none of it is shown.
 */
function shownValue(value: string): string {
  return value.length <= SHOWN_VALUE_MAX ? value : `… (${countText(value.length)} characters, not shown)`;
}

/** The editor's refusal for a typed value, in the page's words (the CLI's own sentences name `none`). */
function refusal(def: Readonly<RunLimitDefinition>, text: string, message: string): string {
  if (def.kind === "count") return message === RETRIES_ERROR ? RETRIES_HINT.replace(/^A/, "Use a") : message;
  if (def.kind === "delay") return message === RETRY_DELAY_ERROR ? "Use a duration from 1s to 7d, such as 90s, 30m or 2h." : message;
  if (/^0+(?:\.0+)?\s*(?:s|m|min|h|d)?$/i.test(text.trim())) return "0 is not a time limit; use No limit instead.";
  if (message === DURATION_FORM_ERROR) return "Use a duration from 1s to 7d, such as 90s, 30m, 1.5h or 2d.";
  return "A time limit must be from 1s to 7d. For none, use No limit.";
}

function invalid(error: string, field = "value"): ApiResponse {
  return { status: 400, body: { error, code: "invalid", field } };
}

/** `POST /api/view/limits`: `{"setting", "runners": [] | ["<runner>", …], "value": "<text>" | null}`. */
export function saveLimit(ctx: ApiContext, body: Record<string, unknown>): ApiResponse {
  const inputs = ctx.region;
  if (!inputs) return { status: 404, body: { error: "not found" } };
  const configPath = inputs.configPath ?? carbonBudgetConfigPath();
  const refused = inputs.guard && guardedLinkError([configPath], inputs.guard);
  if (refused) return guardedFolderResponse(refused);
  if (Object.keys(body).some((k) => k !== "setting" && k !== "runners" && k !== "value")) {
    return invalid('The body must be {"setting", "runners", "value"}.', "body");
  }
  const def = RUN_LIMITS.find((d) => d.name === body.setting);
  if (!def) return invalid("Unknown setting.", "setting");
  const all = limitRunners(def) as string[];
  const runners = body.runners;
  if (!Array.isArray(runners) || runners.some((r) => typeof r !== "string" || !all.includes(r)) || new Set(runners).size !== runners.length) {
    return invalid("Unknown runner.", "runners");
  }
  if (runners.length > 0 && !def.perRunner) return invalid("This limit is set for all runners only.", "runners");
  const value = body.value;
  if (value !== null && (typeof value !== "string" || value.length > 32)) return invalid(def.kind === "count" ? RETRIES_HINT : DURATION_HINT);
  if (typeof value === "string") {
    try {
      parseRunLimitValue(def, value);
    } catch (err) {
      if (err instanceof DurationError) return invalid(refusal(def, value, err.message));
      throw err;
    }
  }
  // One count per server with `POST /api/settings/limits`: 30 saves a minute in all.
  const wait = limited(inputs, "limits", (ctx.now?.() ?? new Date()).getTime());
  if (wait !== undefined) return rateLimited(wait);
  try {
    // One write for the whole row: every runner's key lands, or none does.
    setLimitForRunners(def.cliName, value, runners as string[], configPath);
  } catch {
    // A file error can name a path; the page needs only the fact.
    return { status: 500, body: { error: "Tidegap could not save the change. Nothing changed.", code: "internal" } };
  }
  const column = COLUMN_LABEL[def.name];
  const subject = runners.length === 0 ? "every runner" : (runners as string[]).map((r) => ROW_LABEL[r] ?? r).join(", ");
  const done =
    value === null
      ? `${column} for ${subject} uses the default again. Runs that start from now get it; running tasks keep theirs.`
      : `${column} for ${subject} is now ${limitText(def.kind === "count" ? { value: Number(value.trim()) } : { value_s: jsonSeconds(def, value) })}. Runs that start from now get it; running tasks keep theirs.`;
  return { status: 200, body: { limits: limitsSection(configPath), done } };
}

function jsonSeconds(def: Readonly<RunLimitDefinition>, text: string): number | "none" {
  const v = parseRunLimitValue(def, text);
  return v === "none" ? "none" : Math.round(v / 1000);
}

// ── the view ────────────────────────────────────────────────────────────

/** Settings' navigation: each section with its state. */
async function navOf(ctx: ApiContext, general: Record<string, unknown>, region: Record<string, unknown> | null, limits: Record<string, unknown> | null): Promise<NavItem[]> {
  const theme = (general.appearance as { theme?: string } | null)?.theme;
  const themeWord = theme === "light" ? "Light" : theme === "dark" ? "Dark" : "System";
  const setHere = (limits?.set_here as number | undefined) ?? 0;
  const channels = await channelsNav(ctx);
  const tokens = tokensNav(ctx);
  return [
    { id: "general", label: "General", hint: `${themeWord} theme`, tone: null, aria: `${themeWord} theme` },
    { id: "region", label: "Grid region", hint: region ? (region.zone as string) : null, tone: null, aria: region ? `Region ${region.answer as string}` : "Not available" },
    {
      id: "limits",
      label: "Run limits",
      hint: limits ? (setHere === 0 ? "defaults" : `${countText(setHere)} set here`) : null,
      tone: null,
      aria: setHere === 0 ? "Every limit uses its default" : `${countText(setHere)} set here`,
    },
    { id: "notifications", label: "Notifications", ...channels },
    { id: "extension", label: "Browser extension", ...tokens },
  ];
}

/** `GET /api/view/settings[?q=<region search>]`. */
export async function settingsView(ctx: ApiContext, params: URLSearchParams): Promise<ApiResponse> {
  const inputs = ctx.region;
  const configPath = inputs?.configPath ?? carbonBudgetConfigPath();
  const refused = inputs?.guard && guardedLinkError([configPath], inputs.guard);
  const general = generalSection(ctx);
  // A guarded settings file is never opened: both sections say why instead.
  const blocked = refused ? { blocked: refused.message } : null;
  const region = inputs ? (blocked ?? regionSection(inputs, params.get("q") ?? "")) : null;
  const limits = inputs ? (blocked ?? limitsSection(configPath)) : null;
  return {
    status: 200,
    body: {
      title: "Settings",
      nav: await navOf(ctx, general, blocked ? null : region, blocked ? null : limits),
      general,
      region,
      limits,
    },
  };
}
