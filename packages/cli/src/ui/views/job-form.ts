/**
 * The job form's words (redesign U26): `GET /api/view/job-form[?job=<id>]`
 * answers what the form shows before anything is typed (its title, the
 * job's values, the read-only line, the limits line, the hints, the
 * templates of "No jobs yet"); `POST /api/view/job-form/check {fields,
 * touched}` answers the errors of the touched fields, why Save is off, the
 * guarantee sentence, the first run, the folder hint and the zone's name.
 * The save routes (`/api/jobs`) stay as they are; the check counts in the
 * job preview limit, since it plans the first run from the forecast.
 */

import {
  DEFAULT_MODEL_BY_PROVIDER,
  JOB_MAX_COUNT,
  jobRunLimits,
  jobRunTotals,
  loadRunLimitSettings,
  resolveTaskRunLimits,
  untilBoundMs,
  validateJobSchedule,
  type JobCadence,
  type JobRecord,
  type JobSchedule,
  type JobWindow,
  type ProviderName,
  type Readiness,
  type ResolvedRunLimits,
  type RunLimitName,
  type Weekday,
} from "@tidegap/core";

import { assertJobSecretName } from "../../jobs/secrets.js";
import { guardedJobSecretNames, type ApiContext, type ApiResponse } from "../api.js";
import { GuardedFolderError } from "../../providers/macos-privacy.js";
import { capsFromJson, firstRun, jobInputRefusal, jobView } from "../jobs-api.js";
import { plainText } from "./failures.js";
import { DAY_SHORT, groupOf, guaranteeSentence, jobFacts, jobState, jobStatesOfFacts, scheduleText, secretNamesOf, type JobGroup } from "./job-rules.js";
import { bandLookup, nextCell } from "./jobs.js";
import { readinessOrNone, RUNNER_MISSING, RUNNER_NAMES, serviceOff } from "./needs-you.js";
import { COLUMN_LABEL } from "./settings.js";
import { bandOf, countText, durationText, formatterFor, gramsText, machine, serverZone, WORDS, type Formatter } from "./words.js";

/** A template of "No jobs yet": opens the form already filled in. */
export interface JobTemplateCard {
  id: string;
  title: string;
  line: string;
  fields: Record<string, unknown>;
}

export const JOB_TEMPLATES: readonly JobTemplateCard[] = [
  {
    id: "inbox-summary",
    title: "Morning inbox summary",
    line: "A prompt to Claude Code · weekdays, 00:00–08:00",
    fields: {
      title: "Morning inbox summary",
      runner: "prompt",
      provider: "claude-code",
      prompt: "Summarize the new mail in my inbox: what needs an answer today, and what can wait.",
      tools: "none",
      cadence: { kind: "weekdays" },
      window: { start: "00:00", end: "08:00" },
      notify: "every_run",
    },
  },
  {
    id: "nightly-report",
    title: "Nightly report from a script",
    line: "A command, then a short summary · every day, 00:00–06:00",
    fields: {
      title: "Nightly report",
      runner: "command",
      command: "",
      prompt: "Summarize this output in three short lines.",
      provider: "claude-code",
      cadence: { kind: "daily" },
      window: { start: "00:00", end: "06:00" },
      notify: "every_run",
    },
  },
];

export const JOB_TEMPLATES_ASK = "Or ask your agent: “check my mail every weekday morning”.";

/** Fixed hints of the form (design "Job form", "Hints"). */
const HINTS = {
  prompt: "A prompt goes to a model or to Claude Code; its answer is the result.",
  command: "It runs on this Mac as you, through the shell, while nobody watches. Add only a command you trust.",
  secrets: "Secrets · passed to the command as environment variables",
  secretValue: "Set its value in a terminal; values never show on this page.",
  summary: "The summary step has no tools: it only reads the output.",
  notify: "Through the channels set in Settings › Notifications.",
  window: "A window works with every day, weekdays or some days.",
} as const;

/** The words when the job changed elsewhere while the form was open (design "job-invalid"): one source for the form view and the check. */
const CONFLICT = {
  title: "This job changed while you edited it.",
  body: "Reload shows the new version; the fields you typed stay.",
  action: WORDS.form.reload,
  save_off: "Save is off until you reload.",
} as const;

const NOT_AUTHOR = "You can look at this job but not change it: this access can only read jobs. Change it on the page that tidegap ui opens, or in the Mac app.";
const REMOVED = "This job was removed. Changes can no longer be saved.";
const MISSING = "This job does not exist any more.";

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Folders the macOS privacy prompt guards: the background service needs Files and Folders access for them. */
const GUARDED_DIR = /^(?:~|\/Users\/[^/]+)\/(Documents|Desktop|Downloads)(?:\/|$)/;
const PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "openai", "gemini", "ollama", "claude-code"]);
const DEFAULT_PROVIDER: ProviderName = "claude-code";

/** The label of each field an error names, in the form's order: "Fix 3 fields to save: Title, Days, Window end". */
const FIELD_LABELS: readonly (readonly [string, string])[] = [
  ["title", WORDS.form.title],
  ["runner", WORDS.form.runs],
  ["provider", WORDS.form.runsOn],
  ["model", "Model"],
  ["tools", WORDS.form.tools],
  ["prompt", WORDS.form.prompt],
  ["command", WORDS.form.command],
  ["secrets", WORDS.form.secrets],
  ["cwd", WORDS.form.folder],
  ["cadence", WORDS.jobs.repeats],
  ["cadence.days", WORDS.form.days],
  ["cadence.every", "Every N hours"],
  ["window.start", "Window start"],
  ["window.end", "Window end"],
  ["time_zone", WORDS.form.timeZone],
  ["until", "End date"],
  ["count", "Number of runs"],
  ["notify", WORDS.form.tellMe],
  ["caps", "Limits"],
];

const TIME = "Use a time from 00:00 to 23:59.";
const COUNT = `Use a whole number of runs from 1 to ${countText(JOB_MAX_COUNT)}.`;

/**
 * The field and the sentence for a refusal of the save's own rule
 * (`jobInputRefusal`), for what the checks before it do not name: the
 * field is the key the refusal starts with.
 */
function saveRefusalField(message: string): [string, string] {
  const m = message;
  if (m.startsWith("secrets are for command jobs")) return ["secrets", "Only a command job has secrets."];
  if (m.startsWith("secret name") || m.startsWith("secrets ")) return ["secrets", "Use names of capital letters, digits and _, such as MAIL_PASSWORD."];
  if (m.startsWith("a prompt job has no command")) return ["command", "A prompt job has no command."];
  if (m.startsWith("a command job has no tools")) return ["tools", "A command job has no tools."];
  if (m.startsWith("summarize ")) return ["prompt", "Enter the prompt."];
  if (/^until .* comes before the first run/.test(m)) return ["until", "The job would end before its first run: pick a later day."];
  if (/^until .* has passed/.test(m)) return ["until", "Pick a day from today on."];
  if (m.startsWith("unknown cap") || m.startsWith("caps")) {
    const text = m.replace(/^caps\.[a-z_]+:\s*/, "");
    return ["caps", `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? "" : "."}`];
  }
  const key = /^(?:unknown field )?([a-z_]+(?:\.[a-z_]+)?)/.exec(m)?.[1] ?? "form";
  const top = key.split(".")[0]!;
  const sentence: Readonly<Record<string, string>> = {
    title: "Give the job a title.",
    runner: "Pick a prompt or a command.",
    prompt: "Enter the prompt.",
    command: "Enter the command to run.",
    provider: "Pick where it runs.",
    model: "Pick a model, or none.",
    tools: "Pick None, Read files only or Web.",
    cwd: "Use ~ or a full path.",
    cadence: "Pick how often it repeats.",
    window: TIME,
    time_zone: "Unknown time zone.",
    notify: "Pick when to tell you.",
    until: "Use a date such as 2026-12-14.",
    count: COUNT,
  };
  if (m.startsWith("unknown field")) return [key, "This field is not part of a job."];
  if (top === "window") return [key === "window" ? "window.start" : key, TIME];
  return [key, sentence[top] ?? "This value cannot be saved."];
}

/** "Paris (CET) · this Mac": a zone the way the form names it. */
export function zoneLabel(zone: string, nowMs: number): string {
  let abbr: string | undefined;
  try {
    abbr = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" }).formatToParts(nowMs).find((p) => p.type === "timeZoneName")?.value;
  } catch {
    abbr = undefined;
  }
  const city = zone.split("/").pop()!.replace(/_/g, " ");
  const name = abbr && abbr !== city ? `${city} (${abbr})` : city;
  return zone === serverZone() ? `${name} · this ${machine()}` : name;
}

function validZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || zone === "" || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

const filled = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** The schedule of the fields and its errors; `schedule` only when it has none. */
function scheduleOf(fields: Record<string, unknown>, zone: string): { schedule?: JobSchedule; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const raw = (fields.cadence ?? {}) as Record<string, unknown>;
  let cadence: JobCadence | undefined;
  switch (raw.kind) {
    case "daily":
    case "weekdays":
      cadence = { kind: raw.kind };
      break;
    case "weekly":
      if (!Array.isArray(raw.days) || raw.days.length === 0) errors["cadence.days"] = "Pick at least one day.";
      else cadence = { kind: "weekly", days: raw.days as Weekday[] };
      break;
    case "hours": {
      const n = raw.every;
      if (typeof n !== "number" || !Number.isInteger(n) || n < 2 || n > 168) errors["cadence.every"] = "Every N hours needs a whole N from 2 to 168.";
      else cadence = { kind: "hours", every: n };
      break;
    }
    default:
      errors.cadence = "Pick how often it repeats.";
  }
  let window: JobWindow | undefined;
  const w = fields.window as Record<string, unknown> | null | undefined;
  if (w && typeof w === "object") {
    if (raw.kind === "hours") errors["window.start"] = HINTS.window;
    else {
      if (typeof w.start !== "string" || !HHMM.test(w.start)) errors["window.start"] = TIME;
      if (typeof w.end !== "string" || !HHMM.test(w.end)) errors["window.end"] = TIME;
      else if (w.start === w.end) errors["window.end"] = "The window needs two different times.";
      if (!errors["window.start"] && !errors["window.end"]) window = { start: w.start as string, end: w.end as string };
    }
  }
  if (fields.time_zone !== undefined && !validZone(fields.time_zone)) errors.time_zone = "Unknown time zone.";
  if (Object.keys(errors).length > 0 || !cadence) return { errors };
  try {
    return { schedule: validateJobSchedule({ cadence, ...(window ? { window } : {}), timeZone: zone }), errors };
  } catch {
    // Unknown weekday names: the only rule left that the checks above do not name.
    return { errors: { "cadence.days": "Pick at least one day." } };
  }
}

/**
 * Every error of the fields, keyed by field (`cadence.days`, `window.end`,
 * ...): first the form's own checks, in plain words per field; when they
 * find none, the save's rule (`jobInputRefusal`), so a form with no error
 * here is one `POST /api/jobs` takes.
 */
function fieldErrors(fields: Record<string, unknown>, zone: string, now: Date): { errors: Record<string, string>; schedule?: JobSchedule } {
  const errors: Record<string, string> = {};
  if (!filled(fields.title)) errors.title = "Give the job a title.";
  const runner = fields.runner ?? "prompt";
  if (runner !== "prompt" && runner !== "command") errors.runner = "Pick a prompt or a command.";
  if (fields.provider !== undefined && fields.provider !== null && !PROVIDERS.has(String(fields.provider))) errors.provider = "Pick where it runs.";
  if (runner === "command") {
    if (!filled(fields.command)) errors.command = "Enter the command to run.";
  } else if (!filled(fields.prompt)) errors.prompt = "Enter the prompt.";
  if (typeof fields.cwd === "string") {
    const cwd = fields.cwd.trim();
    if (!(cwd === "~" || cwd.startsWith("~/") || cwd.startsWith("/"))) errors.cwd = "Use ~ or a full path.";
  }
  const sched = scheduleOf(fields, zone);
  Object.assign(errors, sched.errors);
  if (typeof fields.until === "string") {
    try {
      if (untilBoundMs(fields.until.trim(), zone) <= now.getTime()) errors.until = "Pick a day from today on.";
    } catch {
      errors.until = "Use a date such as 2026-12-14.";
    }
  }
  if (fields.count !== undefined && fields.count !== null) {
    const n = fields.count;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > JOB_MAX_COUNT) errors.count = COUNT;
  }
  if (fields.caps !== undefined && fields.caps !== null) {
    try {
      capsFromJson(fields.caps);
    } catch (err) {
      const message = (err as Error).message.replace(/^caps\.[a-z_]+:\s*/, "");
      errors.caps = `${message.charAt(0).toUpperCase()}${message.slice(1)}${/[.!?]$/.test(message) ? "" : "."}`;
    }
  }
  if (Object.keys(errors).length === 0) {
    const refused = jobInputRefusal(fields, now);
    if (refused !== null) {
      const [field, sentence] = saveRefusalField(refused);
      errors[field] = sentence;
    }
  }
  return { errors, schedule: sched.schedule };
}

function isTouched(key: string, touched: ReadonlySet<string>): boolean {
  if (touched.has("*") || touched.has(key)) return true;
  const dot = key.indexOf(".");
  return dot > 0 && touched.has(key.slice(0, dot));
}

/** The fields of `keys` with their labels, in the form's order; a key the form has no field for is named as it is. */
function fieldsOf(keys: readonly string[]): { key: string; label: string }[] {
  const known = FIELD_LABELS.filter(([k]) => keys.includes(k)).map(([key, label]) => ({ key, label }));
  return [...known, ...keys.filter((k) => !FIELD_LABELS.some(([f]) => f === k)).map((key) => ({ key, label: key }))];
}

/** The folder hint for a folder macOS guards, or null (other systems have no such guard). */
function folderHint(cwd: unknown): string | null {
  if (process.platform !== "darwin" || !filled(cwd)) return null;
  const m = GUARDED_DIR.exec(cwd.trim());
  return m ? `This folder is in ${m[1]}: macOS must let Tidegap's background service read it. System Settings › Privacy & Security › Files and Folders.` : null;
}

/** One choice of a select or a choice row: the value saved and its words. */
export interface FormChoice {
  value: string;
  label: string;
}

/** One "Runs on" choice: where a prompt (or a command's summary) runs; unavailable ones stay, off, with the reason. */
export interface RunsOnChoice {
  provider: ProviderName;
  /** The model saved; null = the provider's default model. */
  model: string | null;
  label: string;
  default: boolean;
  disabled: boolean;
  reason: string | null;
  /** The option's text: the label, and for a choice that is off the short reason ("OpenAI · gpt-5 — no OpenAI key"). */
  option: string;
  /** The job's own choice whose provider this Mac cannot run now: it stays chosen and saveable; the line under the field. */
  warning: string | null;
}

/** The providers in the order "Runs on" lists them: the default first. */
const PROVIDER_ORDER: readonly ProviderName[] = ["claude-code", "anthropic", "openai", "gemini", "ollama"];

const modelWord = (model: string): string => model.replace(/^claude-/, "");

/**
 * The "Runs on" choices: each provider with its default model, and the job's
 * own model beside its provider. A provider this Mac cannot run now is off,
 * with the reason; when the runners are not known, none is off.
 */
function runsOnChoices(readiness: Readiness | undefined, current: { provider?: unknown; model?: unknown }, saved: boolean): RunsOnChoice[] {
  const runners = readiness?.runners;
  const known = runners !== undefined && runners.source !== "unknown";
  const out: RunsOnChoice[] = [];
  const currentModel = typeof current.model === "string" && current.model !== "" && current.model !== "default" ? current.model : null;
  for (const provider of PROVIDER_ORDER) {
    const unavailable = known && !runners.providers.includes(provider) && !runners.unknown.includes(provider);
    const missing = RUNNER_MISSING[provider] ?? "";
    const reason = unavailable ? `${missing.charAt(0).toUpperCase()}${missing.slice(1)}.` : null;
    const name = RUNNER_NAMES[provider] ?? provider;
    const defaultModel = DEFAULT_MODEL_BY_PROVIDER[provider];
    const own = current.provider === provider && currentModel !== null && currentModel !== defaultModel ? currentModel : null;
    const choice = (model: string | null, label: string, isDefault: boolean): RunsOnChoice => {
      // A saved job keeps its own choice: switching TO an unavailable provider is off, staying on it is not.
      const mine = saved && current.provider === provider && (model ?? null) === (own ?? null);
      const disabled = unavailable && !mine;
      return { provider, model, label, default: isDefault, disabled, reason, option: disabled ? `${label} — ${missing.replace(/^there is /, "")}` : label, warning: unavailable && mine ? reason : null };
    };
    out.push(choice(null, provider === "claude-code" || defaultModel === undefined ? `${name} · default model` : `${name} · ${modelWord(defaultModel)}`, provider === DEFAULT_PROVIDER));
    if (own) out.push(choice(own, `${name} · ${modelWord(plainText(own))}`, false));
  }
  return out;
}

/** The window's times, every half hour (design "job-cadences": selects), with a saved time off the half hour kept. */
function windowTimes(window: unknown): FormChoice[] {
  const times = Array.from({ length: 48 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`);
  const w = window && typeof window === "object" ? (window as Record<string, unknown>) : {};
  for (const t of [w.start, w.end]) if (typeof t === "string" && HHMM.test(t) && !times.includes(t)) times.push(t);
  return times.sort().map((t) => ({ value: t, label: t }));
}

/** The times a window gets when it is turned on (design "job-cadences": 00:00 and 08:00). */
const WINDOW_DEFAULT = { start: "00:00", end: "08:00" };

let zoneCache: { key: string; list: FormChoice[] } | null = null;

/** Every time zone this system knows, named like the zone line; the zone in use is listed even when the system does not know it. */
function zoneChoices(current: string, nowMs: number): FormChoice[] {
  // Abbreviations change with daylight saving: one list per server zone and day.
  const key = `${serverZone()}|${Math.floor(nowMs / 86_400_000)}`;
  if (zoneCache?.key !== key) {
    const zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
    zoneCache = { key, list: zones.map((value) => ({ value, label: zoneLabel(value, nowMs) })) };
  }
  const list = zoneCache.list;
  return list.some((z) => z.value === current) ? list : [{ value: current, label: zoneLabel(current, nowMs) }, ...list];
}

/** The choices the form draws, in its order (design "Job form"); the page maps no value to a word itself. */
function choicesOf(readiness: Readiness | undefined, values: Record<string, unknown>, zone: string, nowMs: number, saved = false) {
  const w = WORDS.form;
  return {
    runner: [
      { value: "prompt", label: w.aPrompt },
      { value: "command", label: w.aCommand },
    ],
    tools: [
      { value: "none", label: w.toolsNone },
      { value: "files", label: w.toolsFiles },
      { value: "web", label: w.toolsWeb },
    ],
    cadence: [
      { value: "daily", label: w.everyDay },
      { value: "weekdays", label: w.weekdays },
      { value: "weekly", label: w.someDays },
      { value: "hours", label: w.everyFewHours },
    ],
    days: (Object.entries(DAY_SHORT) as [Weekday, string][]).map(([value, label]) => ({ value, label })),
    until: [
      { value: "none", label: w.noEnd },
      { value: "date", label: w.aDate },
      { value: "count", label: w.aNumberOfRuns },
    ],
    notify: NOTIFY_CHOICES,
    runs_on: runsOnChoices(readiness, values, saved),
    window_times: windowTimes(values.window),
    time_zone: zoneChoices(zone, nowMs),
  };
}

const NOTIFY_CHOICES: readonly FormChoice[] = [
  { value: "every_run", label: WORDS.form.everyRun },
  { value: "failures", label: WORDS.form.onlyFailures },
  { value: "summary", label: WORDS.form.onlySummary },
];

/** Each limit's caps key, in the order Limits lists them. */
const LIMIT_KEYS: readonly (readonly [RunLimitName, string])[] = [
  ["command_timeout", "command_timeout_s"],
  ["llm_timeout", "llm_timeout_s"],
  ["retries", "retries"],
  ["retry_delay", "retry_delay_s"],
];

/** The limits a run of the job gets now, one row each: its caps key, its name, its value in words and where the value comes from. */
function limitRows(limits: ResolvedRunLimits): { key: string; label: string; value: string; from: "job" | "settings" }[] {
  const rows = [];
  for (const [name, key] of LIMIT_KEYS) {
    const l = limits[name];
    if (!l) continue;
    const v = l.value;
    const value =
      name === "retries" ? (v === 0 ? "no retry" : `${countText(v as number)} ${v === 1 ? "retry" : "retries"}`) : v === "none" ? (name === "retry_delay" ? "no wait" : "no time limit") : durationText(v as number);
    rows.push({ key, label: COLUMN_LABEL[name], value, from: l.source === "task" ? ("job" as const) : ("settings" as const) });
  }
  return rows;
}

/** A secret name's state beside it: set, not set (with the terminal line that sets it), or not checked. */
export interface SecretState {
  name: string;
  state: "set" | "not_set" | "unknown";
  label: string;
  copy: string | null;
}

/**
 * The states of the secret names of the fields: names only, never a value or
 * any part of it. The secrets file is read only when there is a name; a file
 * in a guarded folder is not opened, and `note` says why.
 */
function secretStates(ctx: Pick<ApiContext, "jobSecretNames" | "guard">, raw: unknown): { secrets: SecretState[]; secrets_note: string | null } {
  const names = Array.isArray(raw)
    ? raw.filter((n): n is string => {
        try {
          assertJobSecretName(n as string);
          return true;
        } catch {
          return false;
        }
      })
    : [];
  if (names.length === 0) return { secrets: [], secrets_note: null };
  let known: Set<string> | null = null;
  let note: string | null = null;
  try {
    known = new Set(ctx.jobSecretNames ? ctx.jobSecretNames() : guardedJobSecretNames(ctx.guard));
  } catch (err) {
    note = err instanceof GuardedFolderError ? err.message : "Could not read the secret names.";
  }
  const secrets = names.map((name): SecretState => {
    if (known === null) return { name, state: "unknown", label: WORDS.form.secretUnknown, copy: null };
    return known.has(name)
      ? { name, state: "set", label: WORDS.form.secretSet, copy: null }
      : { name, state: "not_set", label: WORDS.form.secretNotSet, copy: `tidegap jobs secrets set ${name}` };
  });
  return { secrets, secrets_note: note };
}

/** "A prompt · Anthropic · sonnet-4-5", "A command, then a summary · Claude Code": what a read-only job runs. */
function runsRow(t: JobRecord["template"]): string {
  const on = (provider: string, model: string | undefined): string =>
    `${RUNNER_NAMES[provider] ?? plainText(provider)}${model && model !== "default" ? ` · ${modelWord(plainText(model))}` : ""}`;
  if (t.runner === "prompt") return `${WORDS.form.aPrompt} · ${on(t.provider, t.model)}`;
  return t.summarize ? `${WORDS.form.aCommand} · ${on(t.summarize.provider, t.summarize.model)}` : WORDS.form.command;
}

/** The words Discard names a changed field by (design "Confirmations"), in the form's order. */
const DISCARD_LABELS: readonly (readonly [string, string])[] = [
  ["title", WORDS.form.title],
  ["runner", WORDS.form.runs],
  ["provider", WORDS.form.runsOn],
  ["model", WORDS.form.runsOn],
  ["tools", WORDS.form.tools],
  ["prompt", WORDS.form.prompt],
  ["command", WORDS.form.command],
  ["secrets", WORDS.form.secrets],
  ["cwd", WORDS.form.folder],
  ["cadence", WORDS.jobs.repeats],
  ["window", "Window"],
  ["time_zone", WORDS.form.timeZone],
  ["until", WORDS.form.until],
  ["count", WORDS.form.until],
  ["notify", WORDS.form.tellMe],
  ["caps", WORDS.form.limits],
];

/** Empty text, an empty list and null are the same "nothing" for a change. */
function same(a: unknown, b: unknown): boolean {
  const norm = (v: unknown): string => (v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0) ? "null" : JSON.stringify(v));
  return norm(a) === norm(b);
}

function listWords(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** The Discard question for the fields changed since `given`, or null when nothing changed (the form closes without asking). */
function discardOf(fields: Record<string, unknown>, given: Record<string, unknown>): { title: string; body: string; keep: string; discard: string } | null {
  const labels: string[] = [];
  for (const [key, label] of DISCARD_LABELS) if (!same(fields[key], given[key]) && !labels.includes(label)) labels.push(label);
  if (labels.length === 0) return null;
  const name = filled(fields.title) ? ` in “${plainText(fields.title.trim())}”` : filled(given.title) ? ` in “${plainText(given.title.trim())}”` : "";
  return {
    title: WORDS.form.discardTitle,
    body: `You changed ${listWords(labels)}${name}. Closing now loses ${labels.length === 1 ? "it" : "them"}.`,
    keep: WORDS.form.keepEditing,
    discard: WORDS.form.discard,
  };
}

/** The first-run footer's parts: `at` in bold, the band chip, the small `note`, and the toast after a save. */
interface FirstRunLine {
  text: string;
  tone: "ok" | "warn";
  at?: string;
  band?: { band: string; word: string } | null;
  note?: string;
  toast?: string;
}

/** The first-run footer (design "Footer"): planned from the forecast, else the slot, else why it could not be checked. */
async function firstRunLine(ctx: ApiContext, schedule: JobSchedule, fmt: Formatter, now: Date): Promise<FirstRunLine | null> {
  if (!ctx.scheduler) return null;
  let first: Awaited<ReturnType<typeof firstRun>>;
  try {
    first = await firstRun(ctx.scheduler, schedule, now);
  } catch {
    return { text: "Could not check the first run: Tidegap found no slot for this schedule in the next two weeks.", tone: "warn" };
  }
  if (first.planned_at) {
    const at = Date.parse(first.planned_at);
    const g = first.intensity_g_per_kwh;
    // Only a number the forecast gave is printed: a missing intensity is no band and no grams, never 0.
    const has = typeof g === "number" && Number.isFinite(g);
    const band = has ? bandOf(g) : null;
    const grams = has ? `${countText(Math.round(g))} g/kWh · ` : "";
    const when = `${fmt.date(at)} ${fmt.time(at)}`;
    const note = `${grams}picked from the forecast; later runs pick their own hour`;
    return {
      text: `First run ${when}${band ? ` · ${band.word}` : ""} · ${note}`,
      tone: "ok",
      at: `First run ${when}`,
      band: band ? { band: band.band, word: band.word } : null,
      note,
      toast: `${WORDS.form.saved} First run ${when}.`,
    };
  }
  const picked = "the hour is picked when the forecast covers it";
  if (first.forecast_failed) return { text: `Could not check the first run: the forecast is not available yet. Save works; ${picked}.`, tone: "warn" };
  const earliest = Date.parse(first.earliest);
  if (schedule.window) {
    const note = `between ${schedule.window.start} and ${schedule.window.end}; ${picked}`;
    return { text: `First run ${fmt.date(earliest)}, ${note}`, tone: "ok", at: `First run ${fmt.date(earliest)}`, band: null, note, toast: `${WORDS.form.saved} First run ${fmt.date(earliest)}.` };
  }
  const by = `${fmt.date(first.deadline)} ${fmt.time(first.deadline)}`;
  return { text: `First run by ${by}; ${picked}`, tone: "ok", at: `First run by ${by}`, band: null, note: picked, toast: `${WORDS.form.saved} First run by ${by}.` };
}

/** One piece of why Save is off: text, or a field's name the page links to that field. */
export type ReasonPart = { text: string } | { field: string; label: string };

/** Save's state: when it is off, the reason as one sentence and as parts (the page builds the links from the parts). */
export interface SaveState {
  allowed: boolean;
  reason?: string;
  reason_parts?: ReasonPart[];
}

/** "Fix 3 fields to save: Title, Days, Window end" (fields left wrong) or "Fill in Title to save." (nothing left yet). */
function saveRefusal(shown: boolean, fields: readonly { key: string; label: string }[]): SaveState {
  const names: ReasonPart[] = fields.flatMap((f, i) => [...(i ? [{ text: ", " }] : []), { field: f.key, label: f.label }]);
  const lead = shown ? `Fix ${countText(fields.length)} ${fields.length === 1 ? "field" : "fields"} to save: ` : "Fill in ";
  const parts: ReasonPart[] = [{ text: lead }, ...names, ...(shown ? [] : [{ text: " to save." }])];
  return { allowed: false, reason: parts.map((p) => ("text" in p ? p.text : p.label)).join(""), reason_parts: parts };
}

/**
 * `POST /api/view/job-form/check {fields, touched, job_id?, given?}`: the
 * form's errors and lines for what is typed now. With `job_id` (an edit) it
 * also says when the job changed elsewhere or is gone; with `given` (the
 * values the form opened with) it gives the Discard question.
 */
export async function jobFormCheck(ctx: ApiContext, params: URLSearchParams, body: Record<string, unknown>): Promise<ApiResponse> {
  const fields = body.fields;
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) return { status: 400, body: { error: "fields must be an object" } };
  const touchedRaw = body.touched ?? [];
  if (!Array.isArray(touchedRaw) || touchedRaw.some((t) => typeof t !== "string")) return { status: 400, body: { error: "touched must be a list of field names" } };
  const now = ctx.now?.() ?? new Date();
  const fmt = formatterFor(params, now);
  const f = fields as Record<string, unknown>;
  const zone = validZone(f.time_zone) ? f.time_zone : fmt.zone;
  // An edit form may carry the job's revision; the save route takes it beside the fields.
  const { revision: _revision, ...input } = f;
  const jobId = body.job_id;
  if (jobId !== undefined && jobId !== null && typeof jobId !== "string") return { status: 400, body: { error: "job_id must be a job id" } };
  const given = body.given;
  if (given !== undefined && given !== null && (typeof given !== "object" || Array.isArray(given))) return { status: 400, body: { error: "given must be an object" } };
  const { errors, schedule } = fieldErrors(input, zone, now);
  const touched = new Set(touchedRaw as string[]);
  const shown = Object.fromEntries(Object.entries(errors).filter(([k]) => isTouched(k, touched)));
  const shownFields = fieldsOf(Object.keys(shown));
  const allFields = fieldsOf(Object.keys(errors));
  const saveFields = shownFields.length > 0 ? shownFields : allFields;
  let save: SaveState = allFields.length === 0 ? { allowed: true } : saveRefusal(shownFields.length > 0, saveFields);
  // An edit: the job as stored now decides whether the typed fields can still be saved at all.
  let changedElsewhere: typeof CONFLICT | null = null;
  let readOnly: { line: string } | null = null;
  if (typeof jobId === "string") {
    const job = ctx.store.getJob(jobId);
    if (!job || job.status === "removed") readOnly = { line: job ? REMOVED : MISSING };
    else if (typeof f.revision === "number" && f.revision !== job.revision) changedElsewhere = CONFLICT;
    if (readOnly) save = { allowed: false, reason: readOnly.line, reason_parts: [{ text: readOnly.line }] };
    else if (changedElsewhere) save = { allowed: false, reason: CONFLICT.save_off, reason_parts: [{ text: CONFLICT.save_off }] };
  }
  return {
    status: 200,
    body: {
      tz: fmt.zone,
      errors: shown,
      save,
      // The fields `save.reason` names, so the page can link each name to its field.
      save_fields: save.allowed || readOnly || changedElsewhere ? [] : saveFields,
      changed_elsewhere: changedElsewhere,
      read_only: readOnly,
      discard: given ? discardOf(input, given as Record<string, unknown>) : null,
      // Secret states only for a caller that may edit jobs, as in the form's answer.
      ...(input.runner === "command" && ctx.canAuthorJobs !== false ? secretStates(ctx, input.secrets) : { secrets: [], secrets_note: null }),
      guarantee: schedule ? guaranteeSentence(schedule, fmt, now.getTime()) : null,
      first_run: schedule ? await firstRunLine(ctx, schedule, fmt, now) : null,
      folder_hint: folderHint(f.cwd),
      zone: validZone(f.time_zone) || f.time_zone === undefined ? { value: zone, label: zoneLabel(zone, now.getTime()) } : null,
    },
  };
}

/** "Limits: from Settings · 30 min, 1 retry after 30 min": what a run of the job gets now. */
function limitsLine(limits: ResolvedRunLimits, runner: "prompt" | "command"): string {
  const time = runner === "command" ? limits.command_timeout : limits.llm_timeout;
  const parts: string[] = [];
  if (time) parts.push(time.value === "none" ? "no time limit" : durationText(time.value as number));
  const retries = limits.retries?.value as number | undefined;
  if (retries !== undefined) {
    const delay = limits.retry_delay && limits.retry_delay.value !== "none" ? ` after ${durationText(limits.retry_delay.value as number)}` : "";
    parts.push(retries === 0 ? "no retry" : `${retries} ${retries === 1 ? "retry" : "retries"}${delay}`);
  }
  const own = Object.values(limits).some((l) => l?.source === "task");
  return `Limits: ${own ? "set for this job" : "from Settings"} · ${parts.join(", ")}`;
}

/** The values of a job the form edits: only keys `POST /api/jobs` takes, so the form saves what it was given. */
function valuesOf(view: Record<string, unknown>, job: JobRecord): Record<string, unknown> {
  const keys = ["title", "runner", "prompt", "command", "provider", "model", "tools", "cwd", "secrets", "cadence", "window", "time_zone", "notify", "caps"];
  return { ...Object.fromEntries(keys.map((k) => [k, view[k] ?? null])), until: job.until ?? null, count: job.runsLeft ?? null };
}

/** The tag beside a read-only job's title: its group's word (design "job-read-only": "Ended", "Planned"). */
const GROUP_TAG: Readonly<Record<JobGroup, { text: string; tone: string | null }>> = {
  needs_you: { text: WORDS.jobs.needsYou, tone: "failed" },
  running: { text: WORDS.jobs.running, tone: "accent" },
  planned: { text: WORDS.jobs.planned, tone: null },
  paused: { text: WORDS.jobs.paused, tone: null },
  ended: { text: WORDS.jobs.ended, tone: null },
};

/**
 * What a read-only form shows in place of its fields (design
 * "job-read-only"): the job's title and its group's tag for the heading,
 * the reason, and rows. An ended job lists what it did (Repeated, until its
 * end; Ran, its runs and grams); another lists what comes (Next run, Tell
 * me). Remove job… carries the job pane's own question.
 */
async function readOnlyOf(ctx: ApiContext, job: JobRecord, line: string, author: boolean, fmt: Formatter, now: Date) {
  const nowMs = now.getTime();
  const [f] = jobFacts(ctx.store, [job], secretNamesOf(ctx, [job]), now);
  const state = jobState(f!, nowMs);
  const t = job.template;
  const ended = job.status === "ended";
  const until = job.until ? `, until ${fmt.shortDate(job.until)}` : "";
  const rows: { label: string; value: string }[] = [{ label: WORDS.form.runs, value: runsRow(t) }];
  if (ended) {
    const totals = jobRunTotals(ctx.store, job.jobId);
    const ran = [`${countText(totals.count)} ${totals.count === 1 ? "time" : "times"}`, ...(totals.grams > 0 ? [`${gramsText(totals.grams)} CO₂e`] : [])].join(" · ");
    rows.push({ label: WORDS.form.repeated, value: `${scheduleText(job, fmt, nowMs)}${until}` }, { label: WORDS.form.ran, value: ran });
    if (t.runner === "prompt") rows.push({ label: WORDS.form.prompt, value: plainText(t.prompt) });
  } else {
    rows.push({ label: WORDS.jobs.repeats, value: `${scheduleText(job, fmt, nowMs)}${until}` });
    if (job.status !== "removed") {
      const next = nextCell(f!, state, { fmt, nowMs, serviceOff: serviceOff(await readinessOrNone(ctx)), store: ctx.store, band: await bandLookup(ctx) });
      rows.push({ label: WORDS.jobs.nextRun, value: next.sub ? `${next.text} · ${next.sub}` : next.text });
    }
    rows.push({ label: WORDS.form.tellMe, value: NOTIFY_CHOICES.find((c) => c.value === job.notify)?.label ?? String(job.notify) });
  }
  const removable = author && ended;
  return {
    line,
    title: plainText(job.title),
    tag: job.status === "removed" ? null : GROUP_TAG[groupOf(state)],
    // The lock of "this access can only read jobs"; an ended or removed job gets the info mark.
    icon: !author && !ended && job.status !== "removed" ? "lock" : "info",
    remove: removable ? WORDS.acts.remove : null,
    // The job pane's Remove…: its state and question, so the form asks in place.
    remove_state: removable ? (jobStatesOfFacts(f!, ctx.store, author, now, fmt).remove ?? null) : null,
    rows,
  };
}

/**
 * `GET /api/view/job-form[?job=<id>|?template=<id>]`: what the form shows
 * before anything is typed. For a job the caller may not change, or one
 * that ended or was removed, `read_only` says why.
 */
export async function jobFormView(ctx: ApiContext, params: URLSearchParams): Promise<ApiResponse> {
  const now = ctx.now?.() ?? new Date();
  const fmt = formatterFor(params, now);
  const nowMs = now.getTime();
  const author = ctx.canAuthorJobs !== false;
  const base = { version: ctx.store.ledgerChangeCount(), tz: fmt.zone, hints: HINTS };
  const readiness = await readinessOrNone(ctx);
  const jobId = params.get("job");
  if (jobId === null) {
    const tpl = JOB_TEMPLATES.find((t) => t.id === params.get("template"));
    const values = { runner: "prompt", provider: DEFAULT_PROVIDER, tools: "none", cadence: { kind: "daily" }, notify: "every_run", ...(tpl?.fields ?? {}), time_zone: fmt.zone };
    const limits = ctx.scheduler ? ctx.scheduler.runLimitsFor({ provider: DEFAULT_PROVIDER }) : resolveTaskRunLimits({ provider: DEFAULT_PROVIDER }, loadRunLimitSettings());
    return {
      status: 200,
      body: {
        ...base,
        title: WORDS.form.newJob,
        job_id: null,
        revision: null,
        values,
        read_only: author ? null : { line: NOT_AUTHOR },
        zone: { value: fmt.zone, label: zoneLabel(fmt.zone, nowMs) },
        choices: choicesOf(readiness, values, fmt.zone, nowMs),
        window_default: WINDOW_DEFAULT,
        limits_line: limitsLine(limits, values.runner === "command" ? "command" : "prompt"),
        limits: limitRows(limits),
        secrets: [],
        secrets_note: null,
        templates: JOB_TEMPLATES.map(({ id, title, line }) => ({ id, title, line })),
        save: WORDS.form.saveJob,
      },
    };
  }
  const job = ctx.store.getJob(jobId);
  if (!job) return { status: 404, body: { error: "job not found", text: MISSING } };
  let line: string | null = null;
  if (job.status === "removed") line = REMOVED;
  else if (job.status === "ended") {
    const at = job.endedAt ? ` ${fmt.shortDate(job.endedAt)}` : "";
    line = `This job ended${at}: ${job.endReason === "until" ? "its end date passed" : "its runs are done"}. An ended job cannot be edited.`;
  } else if (!author) line = NOT_AUTHOR;
  const view = jobView(job, { store: ctx.store, scheduler: ctx.scheduler, canAuthorJobs: author, now });
  const values = author ? valuesOf(view, job) : { ...valuesOf(view, job), command: null, secrets: [] };
  const limits = jobRunLimits(job, ctx.scheduler);
  const t = job.template;
  const readOnly = line ? await readOnlyOf(ctx, job, line, author, fmt, now) : null;
  return {
    status: 200,
    body: {
      ...base,
      title: `Edit “${plainText(job.title)}”`,
      job_id: job.jobId,
      revision: job.revision,
      // A command line is the user's text and may hold a secret: it and the secret names only for a caller that may edit jobs.
      values,
      read_only: readOnly,
      // Which limits the job sets itself (the others come from Settings): beside `values`, never saved.
      caps_set: view.caps_set,
      zone: { value: job.timeZone, label: zoneLabel(job.timeZone, nowMs) },
      choices: choicesOf(readiness, values, job.timeZone, nowMs, true),
      window_default: WINDOW_DEFAULT,
      guarantee: guaranteeSentence({ cadence: job.cadence, window: job.window, timeZone: job.timeZone }, fmt, nowMs),
      limits_line: limitsLine(limits, t.runner),
      limits: limitRows(limits),
      ...(author && t.runner === "command" ? secretStates(ctx, t.secrets) : { secrets: [], secrets_note: null }),
      templates: [],
      save: WORDS.form.saveChanges,
      conflict: CONFLICT,
    },
  };
}
