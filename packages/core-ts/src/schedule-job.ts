/**
 * `schedule_task` sugar for floating recurring jobs (KTD16), shared by the
 * MCP server and the OpenClaw plugin so both hosts read the same `repeat`
 * vocabulary the same way.
 *
 * A job `repeat` (`daily`, `weekdays`, `weekly`, `every_n_hours`) creates a
 * prompt job; `none` queues a one-off task and `quota_reset` keeps the older
 * series path. Agents never create command jobs (KD10): a shell-like
 * argument is refused with the CLI command the user runs instead.
 */

import { includesFileTool, includesWebTool } from "./claude-tools.js";
import { guaranteeText, parseWindow, validateJobSchedule } from "./job-cadence.js";
import { wakePatternError, type JobWakeRule } from "./job-wake.js";
import { getJob, jobLastRun, jobNextRun, removeJob, runOutcome, type JobInput, type JobWakeInput } from "./jobs.js";
import {
  DURATION_FORM_ERROR,
  parseDuration,
  parseRetryDelay,
  RETRY_DELAY_ERROR,
  runLimitValueError,
  type DurationValue,
} from "./run-limits.js";
import type { RunWaits } from "./run-waits.js";
import type { Scheduler } from "./scheduler.js";
import type { JobCadence, JobRecord, JobTools, ProviderName, Weekday } from "./types.js";
import { systemTimeZone } from "./zone-time.js";

/** The `repeat` values that create a job. */
export const JOB_REPEATS = ["daily", "weekdays", "weekly", "every_n_hours"] as const;
export type JobRepeat = (typeof JOB_REPEATS)[number];

/** True when `repeat` creates a job rather than a one-off task or a series. */
export function isJobRepeat(repeat: unknown): repeat is JobRepeat {
  return typeof repeat === "string" && (JOB_REPEATS as readonly string[]).includes(repeat);
}

/** Parameters that only mean something with a job repeat. */
export const JOB_ONLY_PARAMS = ["every_hours", "days", "window", "time_zone", "until", "count", "wake_match"] as const;

/** Argument names that would make the run execute a shell command. */
const SHELL_KEYS = ["command", "cmd", "shell", "script"] as const;

/** The CLI line that queues a one-off shell command task, which only the user runs. */
export const QUEUE_ADD_COMMAND_LINE = "tidegap queue add --runner command --cwd <dir> --by <when> '<cmd>'";

/**
 * The refusal for a call that tries to create a command job (AE12) or a
 * one-off shell command task (`runner` or `provider` "command"), or
 * undefined. Checked on the raw arguments: the schemas drop unknown keys.
 */
export function commandJobRefusal(args: Record<string, unknown>): string | undefined {
  const field = (["runner", "provider"] as const).find((k) => args[k] === "command");
  if (field) {
    return (
      `schedule_task cannot queue a shell command (${field} "command"): a shell command task is the user's call. ` +
      `Ask the user to run: ${QUEUE_ADD_COMMAND_LINE}`
    );
  }
  const key = SHELL_KEYS.find((k) => args[k] !== undefined);
  if (!key) return undefined;
  return (
    `schedule_task cannot create command jobs (got "${key}"). ` +
    `Ask the user to run: tidegap jobs add --command '<cmd>' --daily (see tidegap jobs add --help)`
  );
}

/**
 * The refusal for job-only parameters passed without a job repeat, or
 * undefined. `repeat` is the call's repeat when it creates a job (else
 * undefined); `present` lists the parameter names the call set.
 */
export function jobParamsRefusal(repeat: JobRepeat | undefined, present: readonly string[]): string | undefined {
  if (repeat !== undefined) {
    if (repeat !== "every_n_hours" && present.includes("every_hours")) return `every_hours needs repeat "every_n_hours"`;
    if (repeat !== "weekly" && present.includes("days")) return `days needs repeat "weekly"`;
    return undefined;
  }
  const stray = JOB_ONLY_PARAMS.filter((p) => present.includes(p));
  if (stray.length === 0) return undefined;
  return `${stray.join(", ")} need a job repeat (${JOB_REPEATS.join(", ")})`;
}

/**
 * Per-task options a job cannot keep, across both hosts: a job's runs plan
 * against the default region and carry no routing, budget, timing or
 * delivery options of their own.
 */
const JOB_UNSUPPORTED_PARAMS = [
  "region",
  "carbon_budget_g",
  "candidates",
  "route_weights",
  "not_before",
  "after_limit_reset",
  "dry_run",
  "output_path",
  "cwd",
  "permission_profile",
  "result_path",
  "redact_in_receipt",
  "quota_provider",
  "deliver",
  "webhook_url",
  "file_path",
  "file_format",
] as const;

/**
 * The refusal for per-task options a job cannot keep, or undefined. `args`
 * are the call's arguments; an option counts when set to anything but
 * `false`, and `dispatch` counts only when `false` (its default is `true`).
 */
export function jobUnsupportedRefusal(args: Record<string, unknown>): string | undefined {
  const present: string[] = JOB_UNSUPPORTED_PARAMS.filter((k) => args[k] !== undefined && args[k] !== false);
  if (args.dispatch === false) present.push("dispatch");
  if (present.length === 0) return undefined;
  return `${present.join(", ")} cannot be used with a job repeat; omit ${present.length === 1 ? "it" : "them"}`;
}

/**
 * The job tool group for a `claude-code` tool list: any file tool keeps the
 * read-only file group, any web tool the web group, `[]` none. The caller
 * has already refused a list that mixes the two (claudeCodeToolsError).
 */
export function jobToolsFor(tools: readonly string[]): JobTools {
  if (includesFileTool(tools)) return "files";
  if (includesWebTool(tools)) return "web";
  return "none";
}

/**
 * The wake rule of a `schedule_task` job call (KTD8), or undefined for
 * none: `wake_session: true` wakes on a failed run, `wake_match` on a run
 * whose output matches (with `wake_session` omitted or true). Throws an
 * Error with a plain message.
 */
export function jobWakeArgs(args: { wake_session?: unknown; wake_match?: unknown }): JobWakeRule | undefined {
  if (args.wake_match === undefined) return args.wake_session === true ? { on: "failures" } : undefined;
  if (args.wake_session === false) {
    throw new Error("wake_match wakes the session on a matching run: omit wake_session or set it to true, or drop wake_match");
  }
  const error = wakePatternError(args.wake_match);
  if (error) throw new Error(`wake_match: ${error}`);
  return { on: "match", pattern: args.wake_match as string };
}

/** What both hosts pass to build a prompt job from a `schedule_task` call. */
export interface ScheduleJobArgs {
  prompt: string;
  title?: string;
  repeat: JobRepeat;
  everyHours?: number;
  days?: readonly string[];
  window?: string;
  timeZone?: string;
  /** Deadline of the first run only (AS9). */
  deadline?: string;
  provider: ProviderName;
  model?: string;
  tools: JobTools;
  /** The project directory a run starts in; never a session to fork (KD8). */
  cwd?: string;
  /** The job's own LLM time limit (`llm_timeout`), in ms or `"none"`; unset follows the settings. */
  llmTimeoutMs?: DurationValue;
  /** The job's own retries per slot and retry delay in ms (`retries`, `retry_delay`); unset follows the settings. */
  retries?: number;
  retryDelayMs?: number;
  /** The job's end date (`YYYY-MM-DD` or an ISO instant) and its run count. */
  until?: string;
  count?: number;
  /** Bind the job to the session the call came from (MCP only). */
  wake?: JobWakeInput;
  host: "mcp" | "openclaw";
}

/**
 * The `llm_timeout` tool argument in ms or `"none"`, or undefined when it
 * is absent. Throws an Error whose message names the grammar and `none`.
 */
export function llmTimeoutArg(value: unknown): DurationValue | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`llm_timeout: ${DURATION_FORM_ERROR}`);
  try {
    return parseDuration(value);
  } catch (err) {
    throw new Error(`llm_timeout: ${(err as Error).message}`);
  }
}

/**
 * The `retries` and `retry_delay` tool arguments as caps (`retries`,
 * `retryDelayMs`), each only when given. Throws an Error whose message names
 * the parameter and its rule.
 */
export function retryCapsArgs(args: { retries?: unknown; retry_delay?: unknown }): { retries?: number; retryDelayMs?: number } {
  const out: { retries?: number; retryDelayMs?: number } = {};
  if (args.retries !== undefined) {
    const error = runLimitValueError("retries", args.retries);
    if (error) throw new Error(`retries: ${error}`);
    out.retries = args.retries as number;
  }
  if (args.retry_delay !== undefined) {
    if (typeof args.retry_delay !== "string") throw new Error(`retry_delay: ${RETRY_DELAY_ERROR}`);
    try {
      out.retryDelayMs = parseRetryDelay(args.retry_delay);
    } catch (err) {
      throw new Error(`retry_delay: ${(err as Error).message}`);
    }
  }
  return out;
}

/** Today's weekday in `timeZone` (a `weekly` job with no days, KTD16). */
function weekdayIn(timeZone: string, now: Date): Weekday {
  return new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone }).format(now).toLowerCase().slice(0, 3) as Weekday;
}

function cadenceOf(args: ScheduleJobArgs, timeZone: string, now: Date): JobCadence {
  switch (args.repeat) {
    case "daily":
      return { kind: "daily" };
    case "weekdays":
      return { kind: "weekdays" };
    case "weekly":
      // validateJobSchedule checks the day names.
      return {
        kind: "weekly",
        days: (args.days && args.days.length > 0 ? args.days : [weekdayIn(timeZone, now)]) as Weekday[],
      };
    case "every_n_hours":
      if (args.everyHours === undefined) throw new Error(`repeat "every_n_hours" needs every_hours (2 to 168)`);
      return { kind: "hours", every: args.everyHours };
  }
}

/**
 * The {@link JobInput} for a `schedule_task` job call. Throws an Error with
 * a plain message on a bad cadence, window or zone.
 */
export function scheduleJobInput(args: ScheduleJobArgs, now: Date = new Date()): JobInput {
  const timeZone = args.timeZone ?? systemTimeZone();
  // The zone is checked before the weekday lookup uses it.
  validateJobSchedule({ cadence: { kind: "daily" }, timeZone });
  const cadence = cadenceOf(args, timeZone, now);
  const window = args.window !== undefined ? parseWindow(args.window) : undefined;
  const schedule = validateJobSchedule({ cadence, window, timeZone });
  const caps = {
    ...(args.llmTimeoutMs !== undefined ? { llmTimeoutMs: args.llmTimeoutMs } : {}),
    ...(args.retries !== undefined ? { retries: args.retries } : {}),
    ...(args.retryDelayMs !== undefined ? { retryDelayMs: args.retryDelayMs } : {}),
  };
  return {
    // A missing or blank title is left to the core, which derives it from the prompt.
    title: args.title?.trim() ? args.title : undefined,
    cadence: schedule.cadence,
    window: schedule.window,
    timeZone: schedule.timeZone,
    template: {
      runner: "prompt",
      prompt: args.prompt,
      provider: args.provider,
      model: args.model,
      cwd: args.cwd,
      tools: args.tools,
    },
    originHost: args.host,
    originCwd: args.cwd,
    ...(caps && Object.keys(caps).length > 0 ? { caps } : {}),
    ...(args.deadline !== undefined ? { deadline: args.deadline } : {}),
    ...(args.until !== undefined ? { until: args.until } : {}),
    ...(args.count !== undefined ? { count: args.count } : {}),
    ...(args.wake !== undefined ? { wake: args.wake } : {}),
  };
}

/** A job as the tool hosts list it. */
export interface JobToolView {
  jobId: string;
  title: string;
  status: JobRecord["status"];
  /** The guarantee in words, e.g. "runs every day between 00:00 and 08:00". */
  guarantee: string;
  /** Planned hour of the job's next live run (the planned one or an extra run, whichever runs first). */
  nextRun?: string;
  /** Id of that run. */
  nextTaskId?: string;
  /** What that run waits for, when it is due and may not start. */
  waits?: string;
  /** Outcome of the last occurrence that ran; a cancelled one never counts. */
  lastOutcome?: "ok" | "failed";
  pauseReason?: string;
}

/** One job's list view: guarantee, next run and what it waits for, last result. */
export function jobToolView(scheduler: Scheduler, job: JobRecord, waits?: RunWaits): JobToolView {
  const store = scheduler.ledger();
  const live = store ? jobNextRun(store, job) : undefined;
  const last = store ? jobLastRun(store, job) : undefined;
  const lastOutcome = last ? runOutcome(last) : undefined;
  const wait = live && waits?.waiting.get(live.taskId)?.text;
  return {
    jobId: job.jobId,
    title: job.title,
    status: job.status,
    guarantee: guaranteeText({ cadence: job.cadence, window: job.window, timeZone: job.timeZone }),
    ...(live ? { nextTaskId: live.taskId, nextRun: live.scheduledFor ?? live.notBefore } : {}),
    ...(wait ? { waits: wait } : {}),
    ...(lastOutcome ? { lastOutcome } : {}),
    ...(job.pauseReason ? { pauseReason: job.pauseReason } : {}),
  };
}

/**
 * `cancel_task series=true` on a job's run (series coexistence map): remove
 * the job, so no further run is materialized. Returns the job when the task
 * belongs to one (already removed included), else undefined. The caller
 * cancels the task itself afterwards (stop flag first, KTD4).
 */
export async function endJobOfTask(
  scheduler: Scheduler,
  taskId: string,
  opts: { actor?: string } = {},
): Promise<JobRecord | undefined> {
  const jobId = scheduler.ledger()?.get(taskId)?.jobId;
  if (!jobId) return undefined;
  const job = getJob(scheduler, jobId);
  if (!job) return undefined;
  if (job.status === "removed") return job;
  return removeJob(scheduler, jobId, opts);
}
