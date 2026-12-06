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
  JOB_MAX_COUNT,
  jobRunLimits,
  loadRunLimitSettings,
  resolveTaskRunLimits,
  untilBoundMs,
  validateJobSchedule,
  type JobCadence,
  type JobRecord,
  type JobSchedule,
  type JobWindow,
  type ProviderName,
  type ResolvedRunLimits,
  type Weekday,
} from "@tidegap/core";

import type { ApiContext, ApiResponse } from "../api.js";
import { capsFromJson, firstRun, jobInputRefusal, jobView } from "../jobs-api.js";
import { plainText } from "./failures.js";
import { guaranteeSentence } from "./job-rules.js";
import { bandOf, countText, durationText, formatterFor, machine, serverZone, WORDS, type Formatter } from "./words.js";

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
  ["cadence.days", "Days"],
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

/** The labels of `keys` in the form's order; a key the form has no field for is named as it is. */
function labelsOf(keys: readonly string[]): string[] {
  const known = FIELD_LABELS.filter(([k]) => keys.includes(k)).map(([, label]) => label);
  return [...known, ...keys.filter((k) => !FIELD_LABELS.some(([f]) => f === k))];
}

/** The folder hint for a folder macOS guards, or null (other systems have no such guard). */
function folderHint(cwd: unknown): string | null {
  if (process.platform !== "darwin" || !filled(cwd)) return null;
  const m = GUARDED_DIR.exec(cwd.trim());
  return m ? `This folder is in ${m[1]}: macOS must let Tidegap's background service read it. System Settings › Privacy & Security › Files and Folders.` : null;
}

/** The first-run footer (design "Footer"): planned from the forecast, else the slot, else why it could not be checked. */
async function firstRunLine(ctx: ApiContext, schedule: JobSchedule, fmt: Formatter, now: Date): Promise<{ text: string; tone: "ok" | "warn" } | null> {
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
    const band = typeof g === "number" && Number.isFinite(g) ? ` · ${bandOf(g).word} · ${countText(Math.round(g))} g/kWh` : "";
    return { text: `First run ${fmt.date(at)} ${fmt.time(at)}${band} · picked from the forecast; later runs pick their own hour`, tone: "ok" };
  }
  const picked = "the hour is picked when the forecast covers it";
  if (first.forecast_failed) return { text: `Could not check the first run: the forecast is not available yet. Save works; ${picked}.`, tone: "warn" };
  const earliest = Date.parse(first.earliest);
  if (schedule.window) return { text: `First run ${fmt.date(earliest)}, between ${schedule.window.start} and ${schedule.window.end}; ${picked}`, tone: "ok" };
  return { text: `First run by ${fmt.date(first.deadline)} ${fmt.time(first.deadline)}; ${picked}`, tone: "ok" };
}

/** `POST /api/view/job-form/check {fields, touched}`: the form's errors and lines for what is typed now. */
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
  const { errors, schedule } = fieldErrors(input, zone, now);
  const touched = new Set(touchedRaw as string[]);
  const shown = Object.fromEntries(Object.entries(errors).filter(([k]) => isTouched(k, touched)));
  const shownLabels = labelsOf(Object.keys(shown));
  const allLabels = labelsOf(Object.keys(errors));
  const save =
    allLabels.length === 0
      ? { allowed: true }
      : {
          allowed: false,
          reason:
            shownLabels.length > 0
              ? `Fix ${countText(shownLabels.length)} ${shownLabels.length === 1 ? "field" : "fields"} to save: ${shownLabels.join(", ")}`
              : `Fill in ${allLabels.join(", ")} to save.`,
        };
  return {
    status: 200,
    body: {
      tz: fmt.zone,
      errors: shown,
      save,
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
        limits_line: limitsLine(limits, values.runner === "command" ? "command" : "prompt"),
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
  return {
    status: 200,
    body: {
      ...base,
      title: `Edit “${plainText(job.title)}”`,
      job_id: job.jobId,
      revision: job.revision,
      // A command line is the user's text and may hold a secret: only for a caller that may edit jobs.
      values: author ? valuesOf(view, job) : { ...valuesOf(view, job), command: null },
      read_only: line ? { line, remove: author && job.status === "ended" ? WORDS.acts.remove : null } : null,
      // Which limits the job sets itself (the others come from Settings): beside `values`, never saved.
      caps_set: view.caps_set,
      zone: { value: job.timeZone, label: zoneLabel(job.timeZone, nowMs) },
      guarantee: guaranteeSentence({ cadence: job.cadence, window: job.window, timeZone: job.timeZone }, fmt, nowMs),
      limits_line: limitsLine(jobRunLimits(job, ctx.scheduler), job.template.runner),
      templates: [],
      save: WORDS.form.saveChanges,
      conflict: { title: "This job changed while you edited it.", body: "Reload shows the new version; the fields you typed stay.", action: WORDS.form.reload, save_off: "Save is off until you reload." },
    },
  };
}
