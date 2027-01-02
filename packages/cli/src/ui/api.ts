/**
 * JSON API handlers for `tidegap ui`. Reads go through the `TaskStore`. Writes
 * (ui v2) go through `ctx.scheduler`, a `Scheduler` built with NO adapters:
 * cancel, reschedule, postpone, run now and reply only write the ledger, with a
 * compare-and-set, and the dispatcher (`tidegap tick` or the OpenClaw loop)
 * runs the task. Nothing here dispatches a provider call. A refused action
 * returns 409 with the core's one-line rule, never a stack or a path.
 *
 * Task strings are untrusted (prompts and model output). They leave here as
 * JSON values; the page renders them with `textContent` only.
 */

import {
  attemptNumber,
  CarbonBudgetExceededError,
  claudeCodeToolsError,
  DEFAULT_MODEL_BY_PROVIDER,
  deadlineKindLabel,
  InvalidDeadlineError,
  LAST_TICK_META_KEY,
  loadRunLimitSettings,
  nextQuotaReset,
  POSTPONE_PRESETS,
  postponeOptions,
  resolveLimitReset,
  resolveQuotaDeadline,
  resumeCommand,
  runLimitValueError,
  runWaitFields,
  runRead,
  runWaits,
  TaskActionError,
  taskActions,
  taskEventJson,
  taskHistory,
  taskPrompt,
  taskResultText,
  taskSummaryError,
  taskSummaryText,
  taskAttachments,
  taskAttachmentsSkipped,
  taskRunLimitsView,
  type DeadlineKind,
  type GridFeed,
  type LimitReset,
  type LimitResetSource,
  type PostponeOption,
  type PostponePreset,
  type PostponeTarget,
  type ProviderName,
  type QuotaResetConfig,
  type RegionResolution,
  type TaskActions,
  type Readiness,
  type RescheduleTarget,
  type RunRead,
  type RunWaits,
  type Scheduler,
  type TaskRecord,
  type TaskStatus,
  type TaskStore,
  type TaskTimes,
} from "@tidegap/core";

import { taskSessionFields } from "./origin.js";
import {
  rawPayload,
  sortSeries,
  taskSummary,
  VALID_KINDS,
  VALID_STATUSES,
  withoutRaw,
} from "../commands/queue.js";
import type { DaemonStatus } from "../platform/index.js";
import { summaryLimits, type UsageDocument } from "../usage/index.js";
import { shownSettingsPath } from "../claude-settings.js";
import { inspectStatusline, launcherCommand, registerHook } from "../commands/statusline-setup.js";
import { CLIENT_KINDS, ClientRegistryError, cleanClientName, isClientKind, type ClientRegistry } from "./clients.js";
import { summaryParts, type CleanWindow, type ForecastPoint } from "./summary.js";
import type { DispatcherControl } from "./dispatcher.js";
import type { Appearance } from "./appearance.js";
import type { ServiceInstaller } from "./service-install.js";
import type { PageUpdater } from "./update-route.js";
import { channelPostBodyKind, TELEGRAM_POST_ROUTES, type Integrations } from "./integrations.js";
import { currentRegion, REGION_RE, type RegionViewInputs } from "../region.js";
import { envGuardedReason, handleSettings } from "./settings.js";
import { EXTENSION_FIELDS, handleJobs, jobsPostBodyKind, jobsSummary, picked, type JobsContext } from "./jobs-api.js";
import { ASKED, askedTaskStates, commandOf, taskActionStates } from "./views/actions.js";
import { askedJobRouteStates, jobRouteStates } from "./views/jobs.js";
import { checkingLine } from "../readiness.js";
import { badgeOf, holdingTask, menuBarOf, needsYouCounts, notReadyLine, readinessOrNone, serviceOff, summaryLines, tooltipLines, updateOf } from "./views/needs-you.js";
import { cleanNotice, taskNotices } from "./views/notices.js";
import { handleView } from "./views/router.js";
import { popupRowWords } from "./views/rows.js";
import { createdTitle, NAME_REFUSED } from "./views/tokens.js";
import { formatterFor, type UpdateFacts } from "./views/words.js";
import { asExtension, shownJobTitle, shownReadiness, shownTaskRefusal } from "./titles.js";
import { attachmentExists, attachmentsRoot } from "../jobs/attachments.js";
import { jobSecretsPath, listJobSecretNames } from "../jobs/secrets.js";
import { guardedLinkError, type GuardOptions } from "../providers/macos-privacy.js";
import type { UpdateView } from "../update/cache.js";
import { pageWords } from "../update/page-words.js";
import type { UpdateTarget } from "../update/run-file.js";

/** How the page server's shared readiness read asks for one answer (see `cachedReadiness`). */
export interface ReadinessRead {
  /** Probe again: the server's own install or start just changed the answer. */
  fresh?: boolean;
  /** The run register as the request that asks has read it. */
  runs?: RunRead;
  /** The ledger could not be read: the answer is not kept. */
  onLedgerError?: () => void;
  /** A background check this read started has ended: the kept answer is read again. */
  onCheckDone?: () => void;
}

export interface ApiContext {
  store: TaskStore;
  /** The request's one read of the live runs, set by {@link handleApi}: no reader of it runs before the request's own write. Absent = each reader reads the store. */
  runs?: RunRead;
  dbPath: string;
  feed: GridFeed;
  /** The region when `region` is absent (tests, a fixed server). */
  defaultRegion: string;
  /**
   * The inputs the region resolves from on each request (flag, env, config
   * file), so a stored change shows without a restart; also enables
   * `/api/settings/region`. Absent = `defaultRegion`, no settings routes.
   */
  region?: RegionViewInputs;
  /** Read per request so a config edit shows without a restart. */
  quota: () => QuotaResetConfig;
  daemonStatus: () => DaemonStatus;
  now?: () => Date;
  /** Write path (ui v2): a Scheduler with no adapters. Absent = read-only. */
  scheduler?: Scheduler;
  /** Start dispatcher and dispatcher state (ui v2). */
  dispatcher?: DispatcherControl;
  /** Anthropic model for quick add without one (`TIDEGAP_DEFAULT_MODEL`). */
  defaultModel?: string;
  /** Client token registry (native clients); absent = no `/api/clients` routes. */
  clients?: ClientRegistry;
  /** "Will queued tasks run?" (coherence U8); absent = no `readiness` field. */
  readiness?: (read?: ReadinessRead) => Promise<Readiness>;
  /**
   * The limit-reset source `later_options` resolves "after limit reset"
   * with; the same one the action scheduler was built with.
   */
  limitReset?: LimitResetSource;
  /**
   * This machine's `usage/v1` document (Claude limits, Codex, spend on
   * request). `summary` asks for the quick form `/api/summary` needs: the
   * short usage API timeout and no Codex read. Absent = no `/api/usage`
   * route and no `limits` field.
   */
  usage?: (opts: { spend: boolean; summary: boolean }) => Promise<UsageDocument>;
  /**
   * Claude Code's settings file and the launcher the usage hook stores, for
   * `/api/usage/statusline` (the page's Connect; page and Mac app only).
   * Absent = no such route.
   */
  statusline?: { settingsPath: string; launcher: string[] };
  /** Who this request's writes are recorded as (`page` or `client:<name>`); set per request. */
  actor?: string;
  /**
   * Whether this request's caller may reply to a task (the page and the Mac
   * app; never an extension); set per request. `false` turns `actions.reply`
   * off so a client hides the form. Absent = true.
   */
  canReply?: boolean;
  /**
   * Who asks, set per request: the page, a `macos` token, or an extension
   * (an extension token, or any token from an extension origin). Absent =
   * the page. The view routes answer by it (redesign KTD2).
   */
  caller?: "page" | "macos" | "extension";
  /** The page this server serves: always `next` (the redesign; a 0.32.0 server sends no field and serves the old page). Absent = no `page` field in the summary. */
  page?: "next";
  /** The request's user agent, set per request: the task view reads the Mac window's downloads mark from it. */
  userAgent?: string;
  /** Settings → Integrations (page and Mac app only); absent = no `/api/integrations` routes. */
  integrations?: Integrations;
  /**
   * Whether this request's caller may create, edit and remove jobs (the page
   * and the Mac app, never an extension; jobs KTD13); set per request.
   * `false` turns `actions.edit` and `actions.remove` off. Absent = true.
   */
  canAuthorJobs?: boolean;
  /** Names in the job secrets file (never values); default {@link listJobSecretNames}. */
  jobSecretNames?: () => string[];
  /**
   * The page server's check of its settings and secrets files: one in or
   * linked into a folder macOS guards is refused, never opened. Absent = no check.
   */
  guard?: GuardOptions;
  /** "Start it with the Mac" (`POST /api/service/install`); absent = no such route and no such fix. */
  serviceInstall?: ServiceInstaller;
  /** Set only by the QA flows' fake service manager: the line `test_mode` says on every status answer. */
  testMode?: string;
  /** The stored theme (`/api/settings/appearance`); absent = no such route. */
  appearance?: Appearance;
  /** The `update` field of the summary and the status, read from the update check's cache; absent = no field. */
  update?: () => UpdateView;
  /** The Update button (`POST /api/update`); absent = no such route. */
  updater?: PageUpdater;
}

/** The job secret names; throws the `guarded_folder` refusal instead of opening a guarded file. */
/** The jobs routes' context of a request: the secrets file's names behind the folder guard. */
export function jobsContext(ctx: ApiContext): JobsContext {
  return { ...ctx, jobSecretNames: ctx.jobSecretNames ?? (() => guardedJobSecretNames(ctx.guard)) };
}

export function guardedJobSecretNames(guard: GuardOptions | undefined): string[] {
  const refused = guard && guardedLinkError([jobSecretsPath()], guard);
  if (refused) throw refused;
  return listJobSecretNames();
}

/** Events in `GET /api/tasks/<id>`: the newest this many, oldest first. */
export const TASK_EVENTS_MAX = 50;

/** Longest reply text, in characters. */
export const REPLY_MAX_CHARS = 32_000;

/**
 * How each POST route treats its body (KTD9). `json`: the route reads a
 * JSON object (Content-Type application/json required). `none`: no body.
 */
export function postBodyKind(pathname: string): "json" | "none" | undefined {
  const route = pathname.split("/").filter(Boolean).slice(1);
  if (route.length === 2 && route[0] === "dispatcher" && route[1] === "start") return "none";
  if (route.length === 2 && route[0] === "usage" && route[1] === "statusline") return "none";
  if (route.length === 1 && route[0] === "tasks") return "json";
  if (route.length === 1 && route[0] === "clients") return "json";
  if (route.length === 3 && route[0] === "clients" && route[2] === "revoke") return "none";
  if (route[0] === "integrations" && route[1] === "telegram") {
    const action = route.slice(2).join("/");
    return Object.hasOwn(TELEGRAM_POST_ROUTES, action) ? TELEGRAM_POST_ROUTES[action] : undefined;
  }
  if (route[0] === "integrations" && route[1] === "channels") return channelPostBodyKind(route.slice(2));
  if (route.length === 2 && route[0] === "integrations" && route[1] === "digest") return "json";
  if (route.length === 2 && route[0] === "settings" && (route[1] === "region" || route[1] === "limits" || route[1] === "appearance")) return "json";
  if (route.length === 2 && route[0] === "service" && route[1] === "install") return "none";
  if (route.length === 1 && route[0] === "update") return "json";
  if (route.length === 2 && route[0] === "view" && (route[1] === "bulk" || route[1] === "limits" || route[1] === "telegram-events")) return "json";
  if (route.length === 3 && route[0] === "view" && route[1] === "job-form" && route[2] === "check") return "json";
  if (route[0] === "jobs") return jobsPostBodyKind(route);
  if (route.length !== 3 || route[0] !== "tasks") return undefined;
  if (route[2] === "cancel" || route[2] === "reschedule" || route[2] === "reply" || route[2] === "postpone") return "json";
  if (route[2] === "read" || route[2] === "unread" || route[2] === "run-now" || route[2] === "retry") return "none";
  return undefined;
}

export interface ApiResponse {
  status: number;
  body?: unknown;
  /** Task ids this request changed; the server pushes them to the stream. */
  changedIds?: string[];
  /** A job row changed; the stream event carries `jobs: true`. */
  jobsChanged?: boolean;
}

/** Most hours of forecast one request returns. */
export const MAX_FORECAST_HOURS = 72;

/**
 * How long one forecast answer is reused. The page asks on every change
 * event; without a cache each one would spend the grid provider's quota,
 * which the tick needs for scheduling.
 */
export const FORECAST_CACHE_MS = 10 * 60_000;

/**
 * The forecast cache, one per page server (keyed by its ledger store, which
 * lives as long as the server; each request gets its own context object, so
 * the context is no key), by region, hour count, the forecast hour it was
 * read in and the feed's source.
 */
const forecastCache = new WeakMap<object, Map<string, { at: number; body: unknown }>>();
/** The feed reads under way, by the same key: views asked at once (the page's first status, Agenda and Timeline) share one. */
const forecastReads = new WeakMap<object, Map<string, Promise<ForecastBody>>>();

/** The region this request uses, and where it came from (a fixed `defaultRegion` reports `flag`). */
export function regionNow(ctx: ApiContext): Pick<RegionResolution, "region" | "source"> {
  return ctx.region ? currentRegion(ctx.region) : { region: ctx.defaultRegion, source: "flag" };
}

function error(status: number, message: string): ApiResponse {
  return { status, body: { error: message } };
}

/** {@link taskActions} narrowed to what this request's caller may do. */
function callerActions(ctx: ApiContext, r: TaskRecord<unknown>): TaskActions {
  const actions = taskActions(r);
  return ctx.canReply === false ? { ...actions, reply: false } : actions;
}

/** A job's title, looked up once per job within one synchronous pass over rows (`titles`). */
function jobTitle(ctx: ApiContext, jobId: string, titles?: Map<string, string | null>): string | null {
  if (titles?.has(jobId)) return titles.get(jobId)!;
  const job = ctx.store.getJob(jobId);
  const title = job ? shownJobTitle(job) : null;
  titles?.set(jobId, title);
  return title;
}

function listSummary(ctx: ApiContext, r: TaskRecord<unknown>, titles?: Map<string, string | null>): Record<string, unknown> {
  return {
    ...taskSummary(r),
    not_before: r.notBefore ?? null,
    parent_task_id: r.parentTaskId ?? null,
    estimated_carbon_g: r.estimatedCarbonGCo2 ?? null,
    // What the task cost (receipt) or is expected to cost (schedule time).
    carbon_g: r.receipt?.actualCarbonGCo2 ?? r.estimatedCarbonGCo2 ?? null,
    intensity_g_per_kwh: r.receipt?.intensityGCo2PerKwh ?? null,
    job_id: r.jobId ?? null,
    job_title: r.jobId ? jobTitle(ctx, r.jobId, titles) : null,
    actions: callerActions(ctx, r),
  };
}

/**
 * `later_options` for each record (KTD6). The limit reset is resolved once
 * per provider and model in one request, because the usage source reads
 * the limits file on each call.
 */
async function laterOptions(
  ctx: ApiContext,
  rows: readonly TaskRecord<unknown>[],
): Promise<Map<string, PostponeOption[]>> {
  const now = ctx.now?.() ?? new Date();
  const resets = new Map<string, Promise<LimitReset | null>>();
  const out = new Map<string, PostponeOption[]>();
  for (const r of rows) {
    let reset: LimitReset | null = null;
    if (taskActions(r).later) {
      const { provider, model } = (() => {
        try {
          return JSON.parse(r.bodyJson ?? "") as { provider?: string; model?: string };
        } catch {
          return {};
        }
      })();
      const key = `${provider ?? ""}\u0000${model ?? ""}`;
      if (!resets.has(key)) {
        resets.set(key, resolveLimitReset(r, now, ctx.limitReset, ctx.store).catch(() => null));
      }
      reset = await resets.get(key)!;
    }
    out.set(r.taskId, postponeOptions(r, now, reset));
  }
  return out;
}

/** The extra fields of one task item, or none. */
type ItemExtra = (r: TaskRecord<unknown>, waits?: RunWaits) => Record<string, unknown>;


/** List items with `later_options` (the client contract's task item), plus `extra`'s fields after them. */
async function listItems(ctx: ApiContext, rows: readonly TaskRecord<unknown>[], extra?: ItemExtra): Promise<Record<string, unknown>[]> {
  const options = await laterOptions(ctx, rows);
  const titles = new Map<string, string | null>();
  const waits = runWaits(ctx.runs ?? ctx.store, { now: ctx.now?.() ?? new Date(), rows });
  return rows.map((r) => ({ ...listSummary(ctx, r, titles), later_options: options.get(r.taskId) ?? [], ...runWaitFields(waits, r.taskId), ...extra?.(r, waits) }));
}

/**
 * With `states=1` (redesign KTD3): each item's `action_states` and
 * `action_note`, for this caller, at the readiness of this request.
 * Undefined without it, so the item stays as before. An extension caller
 * asks before each act (no undo) and gets its row's words after them:
 * `when_short`, `action_line` and, on a failed task, `failure_line`.
 */
async function itemStates(ctx: ApiContext, params: URLSearchParams): Promise<ItemExtra | undefined> {
  if (params.get("states") !== "1") return undefined;
  const now = ctx.now?.() ?? new Date();
  const fmt = formatterFor(params, now);
  const off = serviceOff(await readinessOrNone(ctx));
  // One read per job within the request: only a failed run of a job needs its job.
  const jobs = new Map<string, ReturnType<TaskStore["getJob"]>>();
  const jobOf = (id: string) => {
    if (!jobs.has(id)) jobs.set(id, ctx.store.getJob(id));
    return jobs.get(id);
  };
  return (r, waits) => {
    const job = r.status === "failed" && r.jobId ? jobOf(r.jobId) : undefined;
    const { states, note } = taskActionStates(r, { canReply: ctx.canReply !== false, serviceOff: off, fmt, ...(job ? { job } : {}) });
    if (ctx.caller !== "extension") return { action_states: states, action_note: note };
    const asked = askedTaskStates(r, states);
    // Only the popup's buttons: a command task's Retry question quotes its command and folder.
    return { action_states: picked(asked, EXTENSION_FIELDS.task_action_states), action_note: note, ...popupRowWords(r, asked, fmt, waits) };
  };
}

const MAX_LIST_LIMIT = 1000;

/** `YYYY-MM-DDTHH:MM:SS`, how every writer of every version starts `enqueued_at` (`toISOString`, Python `isoformat`). */
const ISO_SECOND = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

/**
 * The lower `enqueued_at` bound of a limited list: the cutoff cut to its
 * second. The slice below sorts with `localeCompare`, SQLite compares bytes;
 * the two orders can differ only after the seconds (`.123Z`, `+00:00`,
 * microseconds), where every ISO form keeps the same digits and separators,
 * so each row the slice keeps is at or after this bound. Undefined (read
 * every row, as before) for a cutoff of another shape.
 */
function limitBound(cutoff: string | undefined): string | undefined {
  return cutoff !== undefined && ISO_SECOND.test(cutoff) ? cutoff.slice(0, 19) : undefined;
}

/** Rows by their start time, soonest first; rows with no start keep their order after them. */
function byStart(rows: TaskRecord<unknown>[]): TaskRecord<unknown>[] {
  const at = (r: TaskRecord<unknown>) => {
    const ms = r.scheduledFor ? Date.parse(r.scheduledFor) : NaN;
    return Number.isFinite(ms) ? ms : Infinity;
  };
  return [...rows].sort((a, b) => at(a) - at(b));
}

async function listTasks(ctx: ApiContext, params: URLSearchParams): Promise<ApiResponse> {
  const statuses = (params.get("status") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const s of statuses) {
    if (!VALID_STATUSES.has(s as TaskStatus)) return error(400, `unknown status ${s}`);
  }
  const kind = params.get("kind") ?? undefined;
  if (kind !== undefined && !VALID_KINDS.has(kind as DeadlineKind)) {
    return error(400, `unknown kind ${kind}`);
  }
  const unread = params.get("unread") === "1" || params.get("unread") === "true";
  const series = params.get("series") ?? undefined;
  const rawLimit = params.get("limit");
  const limit = rawLimit === null ? undefined : Number(rawLimit);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT)) {
    return error(400, `limit must be an integer from 1 to ${MAX_LIST_LIMIT}`);
  }
  const base = {
    ...(kind ? { deadlineKind: kind as DeadlineKind } : {}),
    ...(unread ? { unread: true } : {}),
    ...(series ? { seriesId: series } : {}),
  };
  const from = limit !== undefined && statuses.length > 0 ? limitBound(ctx.store.newestCutoff(statuses as TaskStatus[], limit, base)) : undefined;
  const narrowed = from === undefined ? base : { ...base, enqueuedSince: from };
  let rows =
    statuses.length === 0
      ? ctx.store.list(base)
      : statuses.flatMap((status) => ctx.store.list({ ...narrowed, status: status as TaskStatus }));
  if (series) rows = sortSeries(rows);
  // `limit` keeps the newest rows by enqueue time; the order stays as listed.
  if (limit !== undefined && rows.length > limit) {
    const keep = new Set(
      [...rows]
        .sort((a, b) => b.enqueuedAt.localeCompare(a.enqueuedAt))
        .slice(0, limit)
        .map((r) => r.taskId),
    );
    rows = rows.filter((r) => keep.has(r.taskId));
  }
  const states = await itemStates(ctx, params);
  // The popup draws the list as it comes: soonest start first, no start last.
  if (states && ctx.caller === "extension") rows = byStart(rows);
  return {
    status: 200,
    body: {
      last_tick_at: ctx.store.getMeta(LAST_TICK_META_KEY) ?? null,
      tasks: await listItems(ctx, rows, states),
    },
  };
}

/**
 * The attempt fields of a detail (limits plan U11): the task's run limits
 * with their sources (recorded at its newest dispatch, or what a run now
 * gets), the number of the current or next attempt, the retries its policy
 * allows, and, while a retry waits, when the next attempt starts.
 */
function attemptFields(ctx: ApiContext, r: TaskRecord<unknown>, events: ReturnType<TaskStore["listTaskEvents"]>): Record<string, unknown> {
  const view = ctx.scheduler ? ctx.scheduler.taskRunLimits(r, events) : taskRunLimitsView(r.bodyJson, events, loadRunLimitSettings());
  let retryAt: string | undefined;
  for (const e of events) {
    if (e.kind === "created" || (e.kind === "rescheduled" && e.details?.reason === "retry")) retryAt = undefined;
    if (e.kind === "attempt_failed") retryAt = typeof e.details?.retry_at === "string" ? e.details.retry_at : undefined;
    // Run now (and a dispatch) ends the wait the retry policy set.
    else if (e.kind === "dispatched" || e.kind === "expedited") retryAt = undefined;
  }
  // The earliest start the row holds now: a later move (Later, Reschedule) replaces the policy's.
  const floor = r.notBefore;
  const waiting = retryAt !== undefined && floor !== undefined && (r.status === "scheduled" || r.status === "queued");
  // The planned start, never before the earliest one.
  const next = waiting ? (r.scheduledFor && r.scheduledFor > floor! ? r.scheduledFor : floor!) : null;
  return {
    limits: view.limits,
    limits_from: view.from,
    attempt: attemptNumber(events),
    retries: view.limits.retries?.value ?? null,
    next_attempt_at: next,
  };
}

async function taskDetail(ctx: ApiContext, taskId: string, params: URLSearchParams): Promise<ApiResponse> {
  const r = ctx.store.get(taskId);
  if (!r) return error(404, "task not found");
  const states = await itemStates(ctx, params);
  const [item] = await listItems(ctx, [r], ctx.caller === "extension" ? states : undefined);
  // An extension gets the task's list item and nothing of its detail: no prompt, command, folder, session, output or error text.
  if (ctx.caller === "extension") return { status: 200, body: item };
  const titles = new Map<string, string | null>();
  const events = ctx.store.listTaskEvents(r.taskId);
  const quota = ctx.quota();
  const schedule = r.deadlineKind === "quota_reset" ? quota[r.quotaProvider ?? ""] : undefined;
  return {
    status: 200,
    body: {
      ...item,
      enqueued_at: r.enqueuedAt,
      origin_cwd: r.originCwd ?? null,
      origin_session_id: r.originSessionId ?? null,
      resume_command: resumeCommand(r) ?? null,
      ...taskSessionFields(r),
      parent: parentSummary(ctx, r),
      children: ctx.store.list({ parentTaskId: r.taskId }).map((c) => listSummary(ctx, c, titles)),
      series: r.seriesId ? seriesInfo(ctx, r.seriesId) : null,
      deadline_label: deadlineKindLabel(r, quota),
      quota_margin_h: schedule?.marginH ?? null,
      prompt: taskPrompt(r) ?? null,
      history: taskHistory(r),
      events: events.slice(-TASK_EVENTS_MAX).map(taskEventJson),
      ...attemptFields(ctx, r, events),
      command: commandOf(r)?.run ?? null,
      result_text: taskResultText(r) ?? null,
      summary_text: taskSummaryText(r) ?? null,
      summary_error: taskSummaryError(r) ?? null,
      attachments: taskAttachments(r, attachmentExists(attachmentsRoot(ctx.dbPath), r.taskId)).map((a) => ({
        index: a.index,
        name: a.name,
        type: a.type,
        bytes: a.bytes,
        expired: a.expired === true,
      })),
      attachments_skipped: taskAttachmentsSkipped(r),
      result: withoutRaw(r.result) ?? null,
      error: r.error ?? null,
      receipt: r.receipt ?? null,
      routing: r.receipt?.routing ?? r.routingDecision ?? null,
      raw: rawPayload(r) ?? null,
      ...states?.(r),
    },
  };
}

function parentSummary(ctx: ApiContext, r: TaskRecord<unknown>): Record<string, unknown> | null {
  if (!r.parentTaskId) return null;
  const p = ctx.store.get(r.parentTaskId);
  return p ? listSummary(ctx, p) : { task_id: r.parentTaskId, missing: true };
}

const DAY_MS = 86_400_000;

/**
 * Up to `count` deadlines after `fromMs` for a series rule: whole periods
 * for daily/weekly; the label's next resets minus margin for quota_reset
 * (+7 days without a config). Empty for an ended series.
 */
function projectDeadlines(
  rule: string,
  fromMs: number,
  label: string | undefined,
  quota: QuotaResetConfig,
  count: number,
): string[] {
  const out: string[] = [];
  const schedule = rule === "quota_reset" && label ? quota[label] : undefined;
  let t = fromMs;
  for (let i = 0; i < count; i++) {
    if (rule === "daily") t += DAY_MS;
    else if (rule === "weekly") t += 7 * DAY_MS;
    else if (rule === "quota_reset") {
      t = schedule ? resolveQuotaDeadline(schedule, new Date(t + 60_000)).deadline.getTime() : t + 7 * DAY_MS;
    } else break;
    out.push(new Date(t).toISOString());
  }
  return out;
}

function seriesInfo(ctx: ApiContext, seriesId: string): Record<string, unknown> | null {
  const rows = sortSeries(ctx.store.list({ seriesId }));
  if (rows.length === 0) return null;
  const last = rows[rows.length - 1]!;
  const rule = last.repeat ?? "none";
  const label = [...rows].reverse().find((r) => r.quotaProvider)?.quotaProvider;
  const lastDeadline = last.deadline ? Date.parse(last.deadline) : Number.NaN;
  return {
    series_id: seriesId,
    repeat: rule,
    ended: rule === "none",
    occurrences: rows.length,
    next_deadlines: Number.isFinite(lastDeadline)
      ? projectDeadlines(rule, lastDeadline, label, ctx.quota(), 8)
      : [],
  };
}

function seriesDetail(ctx: ApiContext, seriesId: string): ApiResponse {
  const info = seriesInfo(ctx, seriesId);
  if (!info) return error(404, "series not found");
  const titles = new Map<string, string | null>();
  return {
    status: 200,
    body: {
      ...info,
      occurrences: sortSeries(ctx.store.list({ seriesId })).map((r) => listSummary(ctx, r, titles)),
    },
  };
}

// ── Write actions (ui v2) ─────────────────────────────────────────────────

type Body = Record<string, unknown>;

function onlyKeys(body: Body, allowed: readonly string[]): string | undefined {
  const extra = Object.keys(body).filter((k) => !allowed.includes(k));
  return extra.length > 0 ? `unknown field ${extra[0]}` : undefined;
}

/** An ISO instant from the body, or the 400 message when it is not one. */
function instant(value: unknown, name: string): Date | string {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) {
    return `${name} must be an ISO-8601 string`;
  }
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? `${name} is not an ISO-8601 instant` : d;
}

/**
 * Run one write through the action scheduler: 404 for an unknown task,
 * 409 with the core's rule when the task's state or input refuses it, 500
 * with a generic body for any other error.
 */
async function act(
  ctx: ApiContext,
  taskId: string,
  run: (s: Scheduler) => Promise<TaskRecord<unknown>> | TaskRecord<unknown>,
  status = 200,
): Promise<ApiResponse> {
  if (!ctx.scheduler) return error(405, "this server is read-only");
  if (!ctx.store.get(taskId)) return error(404, "task not found");
  let out: TaskRecord<unknown>;
  try {
    out = await run(ctx.scheduler);
  } catch (err) {
    // Only a refusal carries a rule safe to show; anything else is internal
    // and gets a generic body (no exception text, no path).
    if (err instanceof TaskActionError || err instanceof InvalidDeadlineError) {
      return error(409, shownTaskRefusal(oneLine(err)));
    }
    return error(500, "action failed");
  }
  const fresh = ctx.store.get(out.taskId) ?? out;
  const changed = out.taskId === taskId ? [taskId] : [taskId, out.taskId];
  const [item] = await listItems(ctx, [fresh]);
  return { status, body: item, changedIds: changed };
}

/**
 * Run now. A run of a job waits while another run of the job is running or
 * submitted: the answer names that run in `waits_for`, as the CLI and
 * Telegram do.
 */
async function runNowAction(ctx: ApiContext, taskId: string): Promise<ApiResponse> {
  const res = await act(ctx, taskId, (s) => s.runNow(taskId, { actor: ctx.actor }));
  const waitsFor = res.status === 200 ? ctx.store.activeJobRun(taskId, ctx.runs) : undefined;
  return waitsFor ? { ...res, body: { ...(res.body as object), waits_for: waitsFor } } : res;
}

/** The core's message on one line, without anything after a newline. */
function oneLine(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.split("\n")[0]!.slice(0, 300);
}

/** The refusal of a Cancel sent after its undo window (`waiting: true`) when the task started meanwhile. */
export const CANCEL_STARTED = "It started before the undo time ended, so it was not cancelled. Cancel it again to stop its run.";

function cancelAction(ctx: ApiContext, taskId: string, body: Body): Promise<ApiResponse> | ApiResponse {
  const bad = onlyKeys(body, ["series", "waiting"]);
  if (bad) return error(400, bad);
  if (body.series !== undefined && typeof body.series !== "boolean") {
    return error(400, "series must be a boolean");
  }
  if (body.waiting !== undefined && typeof body.waiting !== "boolean") {
    return error(400, "waiting must be a boolean");
  }
  return act(ctx, taskId, (s) => {
    // The core cancel is idempotent; the API reports a finished task as a
    // refused action (409), so a second click says what happened.
    const current = ctx.store.get(taskId)!;
    if (!taskActions(current).cancel) {
      throw new TaskActionError(`cancel: task ${taskId} is ${current.status}; only pending tasks can be cancelled`);
    }
    // A Cancel the page undid for 5 seconds: a run that started meanwhile is
    // stopped only after its own question, never by the delayed send.
    if (body.waiting === true && current.status !== "queued" && current.status !== "scheduled") throw new TaskActionError(ctx.caller === "extension" ? ASKED.cancelStarted : CANCEL_STARTED);
    return s.cancelTask(taskId, { series: body.series === true, actor: ctx.actor });
  });
}

function rescheduleAction(ctx: ApiContext, taskId: string, body: Body): Promise<ApiResponse> | ApiResponse {
  const bad = onlyKeys(body, ["deadline", "at", "day_start", "day_end"]);
  if (bad) return error(400, bad);
  const has = (k: string) => body[k] !== undefined;
  const shapes = [has("deadline"), has("at"), has("day_start") || has("day_end")].filter(Boolean);
  if (shapes.length !== 1) {
    return error(400, "pass exactly one of {deadline}, {at} or {day_start, day_end}");
  }
  const now = (ctx.now?.() ?? new Date()).getTime();
  let target: RescheduleTarget;
  if (has("deadline") || has("at")) {
    const key = has("deadline") ? "deadline" : "at";
    const d = instant(body[key], key);
    if (typeof d === "string") return error(400, d);
    if (d.getTime() < now - 5_000) return error(400, `${key} is in the past`);
    target = key === "deadline" ? { deadline: d } : { at: d };
  } else {
    const start = instant(body.day_start, "day_start");
    if (typeof start === "string") return error(400, start);
    const end = instant(body.day_end, "day_end");
    if (typeof end === "string") return error(400, end);
    const span = end.getTime() - start.getTime();
    if (span < 3_600_000 || span > 25 * 3_600_000) return error(400, "a day must span 1 to 25 hours");
    if (end.getTime() < now) return error(400, "day_end is in the past");
    target = { dayStart: start, dayEnd: end };
  }
  return act(ctx, taskId, (s) => s.rescheduleTask(taskId, target, { actor: ctx.actor }));
}

/** Longest `delay_minutes`: one week. */
export const POSTPONE_MAX_DELAY_MINUTES = 10_080;

/**
 * `POST /api/tasks/<id>/postpone` ("Later", coherence U8): exactly one of
 * `preset`, `until`, `delay_minutes`; `reset_at` only with
 * `preset: "after_limit_reset"`. The core refuses a move earlier (409).
 */
function postponeAction(ctx: ApiContext, taskId: string, body: Body): Promise<ApiResponse> | ApiResponse {
  const bad = onlyKeys(body, ["preset", "until", "delay_minutes", "reset_at"]);
  if (bad) return error(400, bad);
  const given = ["preset", "until", "delay_minutes"].filter((k) => body[k] !== undefined);
  if (given.length !== 1) return error(400, "pass exactly one of preset, until or delay_minutes");
  if (body.reset_at !== undefined && body.preset !== "after_limit_reset") {
    return error(400, "reset_at is only valid with preset after_limit_reset");
  }
  const now = (ctx.now?.() ?? new Date()).getTime();
  let target: PostponeTarget;
  if (body.preset !== undefined) {
    if (!POSTPONE_PRESETS.includes(body.preset as PostponePreset)) {
      return error(400, `preset must be one of ${POSTPONE_PRESETS.join(", ")}`);
    }
    let resetAt: Date | undefined;
    if (body.reset_at !== undefined) {
      const d = instant(body.reset_at, "reset_at");
      if (typeof d === "string") return error(400, d);
      if (d.getTime() <= now) return error(400, "reset_at is in the past");
      resetAt = d;
    }
    target = { preset: body.preset as PostponePreset, ...(resetAt ? { resetAt } : {}) };
  } else if (body.until !== undefined) {
    const d = instant(body.until, "until");
    if (typeof d === "string") return error(400, d);
    target = { until: d };
  } else {
    const m = body.delay_minutes;
    if (typeof m !== "number" || !Number.isInteger(m) || m < 1 || m > POSTPONE_MAX_DELAY_MINUTES) {
      return error(400, `delay_minutes must be an integer from 1 to ${POSTPONE_MAX_DELAY_MINUTES}`);
    }
    target = { delayMs: m * 60_000 };
  }
  return act(ctx, taskId, (s) => s.postponeTask(taskId, target, { actor: ctx.actor }));
}

function replyAction(ctx: ApiContext, taskId: string, body: Body): Promise<ApiResponse> | ApiResponse {
  const bad = onlyKeys(body, ["text", "deadline"]);
  if (bad) return error(400, bad);
  if (typeof body.text !== "string" || body.text.trim().length === 0 || body.text.length > REPLY_MAX_CHARS) {
    return error(400, `text must be 1 to ${REPLY_MAX_CHARS} characters`);
  }
  let deadline: Date | undefined;
  if (body.deadline !== undefined) {
    const d = instant(body.deadline, "deadline");
    if (typeof d === "string") return error(400, d);
    deadline = d;
  }
  const text = body.text;
  return act(
    ctx,
    taskId,
    (s) => s.replyToTask(taskId, text, { actor: ctx.actor, keepOrigin: true, ...(deadline ? { deadline } : {}) }),
    201,
  );
}

/** Longest quick-add title and model id, in characters. */
export const QUICK_ADD_TITLE_MAX = 200;
const QUICK_ADD_PROVIDERS: readonly ProviderName[] = ["anthropic", "openai", "gemini", "ollama", "claude-code"];
const DAY_DEFAULT_MS = 24 * 3_600_000;

/**
 * `POST /api/tasks` (native clients KTD7): queue a provider call from a
 * prompt. It goes through the adapter-less scheduler, so it is scheduled,
 * never dispatched; the tick runs it. Agent-facing: the page token only
 * (tests, scripts); a client token gets 403 in the server (coherence R21).
 */
/**
 * The per-task run limits `POST /api/tasks` takes (KTD12) and their caps
 * field: seconds (or `"none"` for the LLM time limit) and a count; `null`
 * or an absent key follows the settings.
 */
const TASK_LIMIT_KEYS: Readonly<Record<string, { field: "llmTimeoutMs" | "retries" | "retryDelayMs"; scale: number; none?: true }>> = {
  llm_timeout_s: { field: "llmTimeoutMs", scale: 1000, none: true },
  retries: { field: "retries", scale: 1 },
  retry_delay_s: { field: "retryDelayMs", scale: 1000 },
};

/** The caps of a quick-add body, or the 400 sentence. */
function taskLimits(body: Body): Record<string, number | "none"> | string {
  const caps: Record<string, number | "none"> = {};
  for (const [key, spec] of Object.entries(TASK_LIMIT_KEYS)) {
    const value = body[key];
    if (value === undefined || value === null) continue;
    // Whole milliseconds, as the CLI's duration parser rounds them.
    const stored = value === "none" && spec.none ? "none" : typeof value === "number" ? Math.round(value * spec.scale) : Number.NaN;
    const refused = runLimitValueError(spec.field, stored);
    if (refused) return `${key}: ${refused}`;
    caps[spec.field] = stored;
  }
  return caps;
}

async function quickAdd(ctx: ApiContext, body: Body): Promise<ApiResponse> {
  if (!ctx.scheduler) return error(404, "not found");
  const bad = onlyKeys(body, ["prompt", "deadline", "title", "provider", "model", "tools", ...Object.keys(TASK_LIMIT_KEYS)]);
  if (bad) return error(400, bad);
  const caps = taskLimits(body);
  if (typeof caps === "string") return error(400, caps);
  if (typeof body.prompt !== "string" || body.prompt.trim().length === 0 || body.prompt.length > REPLY_MAX_CHARS) {
    return error(400, `prompt must be 1 to ${REPLY_MAX_CHARS} characters`);
  }
  const now = (ctx.now?.() ?? new Date()).getTime();
  let deadline = new Date(now + DAY_DEFAULT_MS);
  if (body.deadline !== undefined) {
    const d = instant(body.deadline, "deadline");
    if (typeof d === "string") return error(400, d);
    if (d.getTime() <= now) return error(400, "deadline is in the past");
    deadline = d;
  }
  if (body.title !== undefined && (typeof body.title !== "string" || body.title.length > QUICK_ADD_TITLE_MAX)) {
    return error(400, `title must be a string of at most ${QUICK_ADD_TITLE_MAX} characters`);
  }
  const provider = body.provider ?? "anthropic";
  if (!QUICK_ADD_PROVIDERS.includes(provider as ProviderName)) {
    return error(400, `provider must be one of ${QUICK_ADD_PROVIDERS.join(", ")}`);
  }
  if (body.model !== undefined && (typeof body.model !== "string" || body.model.length === 0 || body.model.length > QUICK_ADD_TITLE_MAX)) {
    return error(400, `model must be 1 to ${QUICK_ADD_TITLE_MAX} characters`);
  }
  const toolsError = body.tools !== undefined ? claudeCodeToolsError(body.tools) : undefined;
  if (toolsError) return error(400, toolsError);
  // Same default as the MCP server: TIDEGAP_DEFAULT_MODEL is an Anthropic
  // override only, so a task never carries another vendor's model id.
  const model =
    (body.model as string | undefined) ??
    (provider === "anthropic" ? ctx.defaultModel ?? DEFAULT_MODEL_BY_PROVIDER.anthropic : DEFAULT_MODEL_BY_PROVIDER[provider as ProviderName]);
  let rec: TaskRecord<unknown>;
  try {
    rec = await ctx.scheduler.enqueueProviderCall(
      {
        type: "provider_call",
        provider: provider as ProviderName,
        model,
        prompt: body.prompt,
        ...(body.tools !== undefined ? { tools: body.tools as string[] } : {}),
        ...(Object.keys(caps).length > 0 ? { caps } : {}),
      },
      {
        deadline,
        actor: ctx.actor,
        ...(typeof body.title === "string" && body.title.trim() ? { title: body.title.trim() } : {}),
      },
    );
  } catch (err) {
    if (err instanceof InvalidDeadlineError || err instanceof CarbonBudgetExceededError) return error(409, oneLine(err));
    return error(500, "could not queue the task");
  }
  const [item] = await listItems(ctx, [ctx.store.get(rec.taskId) ?? rec]);
  return { status: 201, body: item, changedIds: [rec.taskId] };
}

async function startDispatcher(ctx: ApiContext): Promise<ApiResponse> {
  if (!ctx.dispatcher) return error(404, "not found");
  // Readiness counts a tick the machine slept through as on time.
  let ticker: Readiness["ticker"] | undefined;
  try {
    ticker = (await ctx.readiness?.())?.ticker;
  } catch {
    // A failed readiness read leaves the wall rule.
  }
  try {
    const res = ctx.dispatcher.start(ticker);
    if (!res.ok && res.reason === "ui_child") {
      return { status: 409, body: { error: "a dispatcher started from this page is running", ...res.meta } };
    }
    if (!res.ok) {
      return {
        status: 409,
        body: { error: "a dispatcher is already ticking this ledger", last_tick_at: res.last_tick_at },
      };
    }
    return { status: 201, body: res.meta };
  } catch {
    // The spawn error can name paths; the page needs only the fact.
    return error(500, "could not start the dispatcher");
  }
}

function setRead(ctx: ApiContext, taskId: string, read: boolean): ApiResponse {
  const r = ctx.store.get(taskId);
  if (!r) return error(404, "task not found");
  if (r.status !== "completed" && r.status !== "failed") {
    return error(409, "only a completed or failed task has a read marker");
  }
  if (read) ctx.store.markRead(taskId, ctx.now?.() ?? new Date());
  else ctx.store.markUnread(taskId);
  return { status: 204, changedIds: [taskId] };
}

export interface ForecastBody {
  region: string;
  source: string;
  generated_at: string;
  points: ForecastPoint[];
}

/**
 * One forecast per region, hour count and forecast hour, reused for
 * FORECAST_CACHE_MS within that hour by `/api/forecast`, `/api/summary` and
 * the Agenda alike. Throws when the feed fails.
 */
export async function cachedForecast(ctx: ApiContext, region: string, hours: number): Promise<ForecastBody> {
  const now = (ctx.now?.() ?? new Date()).getTime();
  let cache = forecastCache.get(ctx.store);
  if (!cache) forecastCache.set(ctx.store, (cache = new Map()));
  // The feed's source too: a grid key written after the start rebuilds the feed, and its next answer is not the old one.
  const key = `${region}|${hours}|${Math.floor(now / 3_600_000)}|${ctx.feed.source}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < FORECAST_CACHE_MS) return hit.body as ForecastBody;
  let reads = forecastReads.get(ctx.store);
  if (!reads) forecastReads.set(ctx.store, (reads = new Map()));
  const pending = reads.get(key);
  if (pending) return pending;
  const read = (async () => {
    const f = await ctx.feed.fetchForecast(region, hours);
    for (const [k, v] of cache) if (now - v.at >= FORECAST_CACHE_MS) cache.delete(k);
    const body: ForecastBody = {
      region: f.region,
      source: f.source,
      generated_at: f.generatedAt,
      points: f.entries.slice(0, hours).map((e) => ({
        t: e.datetime,
        g: e.carbonIntensityGCo2PerKwh,
        band: e.band,
      })),
    };
    cache.set(key, { at: now, body });
    return body;
  })();
  reads.set(key, read);
  try {
    return await read;
  } finally {
    reads.delete(key);
  }
}

async function forecast(ctx: ApiContext, params: URLSearchParams): Promise<ApiResponse> {
  const region = params.get("region") || regionNow(ctx).region;
  if (!REGION_RE.test(region)) return error(400, "invalid region");
  const rawHours = Number(params.get("hours") ?? 24);
  const hours = Math.min(MAX_FORECAST_HOURS, Math.max(1, Number.isFinite(rawHours) ? Math.ceil(rawHours) : 24));
  try {
    return { status: 200, body: await cachedForecast(ctx, region, hours) };
  } catch {
    // The provider error can name a URL or key; the page needs only the fact.
    return error(502, "forecast unavailable");
  }
}

/** `GET /api/summary[?since=<iso>]` (native clients KTD5). */
async function summary(ctx: ApiContext, params: URLSearchParams): Promise<ApiResponse> {
  let since: Date | undefined;
  const rawSince = params.get("since");
  if (rawSince !== null) {
    const d = instant(rawSince, "since");
    if (typeof d === "string") return error(400, d);
    since = d;
  }
  const region = regionNow(ctx);
  let points: ForecastPoint[] | null;
  try {
    points = (await cachedForecast(ctx, region.region, 24)).points;
  } catch {
    // A feed failure is a field in the answer, never a 5xx.
    points = null;
  }
  const now = ctx.now?.() ?? new Date();
  let limits: unknown;
  if (ctx.usage) {
    try {
      limits = summaryLimits((await ctx.usage({ spend: false, summary: true })).claude, now);
    } catch {
      // Like the forecast: a usage failure is a field, never a 5xx.
      limits = null;
    }
  }
  const { body, pending, finished } = summaryParts({ store: ctx.store, region: region.region, now, points, ...(since ? { since } : {}) });
  const readiness = ctx.readiness ? await ctx.readiness() : undefined;
  // The release check, read once: `lines.update` and the `update` field say the same.
  const updateRead = updateOf(ctx);
  const common: Record<string, unknown> = {
    ...body,
    ...jobsSummary(ctx.store),
    region_source: region.source,
    ...(readiness ? { readiness: shownReadiness(readiness) } : {}),
    ...(limits !== undefined ? { limits } : {}),
    // Redesign KTD4, after every older field: what needs the person, the badge and the tooltip.
    ...appendedFields(() => needsYouFields(ctx, params, { body, pending, readiness, limits, now, region: region.region, update: updateRead })),
  };
  // After every other field: the release check's answer, read from its cache.
  const update = updateField(ctx, updateRead);
  // The extension's summary is built from the fields it reads: a failed task's error line can quote a command or a folder.
  if (ctx.caller === "extension") return { status: 200, body: extensionSummary({ ...common, ...update }) };
  return {
    status: 200,
    body: {
      ...common,
      // Redesign U38, last: the Mac app's notifications, worded.
      ...appendedFields(() => {
        const fmt = formatterFor(params, now);
        return { notices: { tasks: taskNotices(ctx.store, finished, fmt), clean_window: cleanNotice(body.clean_window as CleanWindow | null, region.region, fmt) } };
      }),
      // Redesign U44, last: which page the server serves, so the Mac app maps its links to that page's routes.
      ...(ctx.page ? { page: ctx.page } : {}),
      ...update,
    },
  };
}

/**
 * `{update}` when the server has the update field, else nothing; a failed
 * read leaves it out. A key whose value is null is left out: every client
 * polls the summary, and a client reads an absent key as null.
 */
function updateField(ctx: ApiContext, view: UpdateFacts | undefined = updateOf(ctx)): Record<string, unknown> {
  return view ? { update: Object.fromEntries(Object.entries(view).filter(([, v]) => v !== null)) } : {};
}

/** {@link EXTENSION_FIELDS} of a summary, each finished task cut to its listed fields. */
function extensionSummary(all: Record<string, unknown>): Record<string, unknown> {
  const out = picked(all, EXTENSION_FIELDS.summary);
  if (Array.isArray(out.finished)) out.finished = (out.finished as Record<string, unknown>[]).map((f) => picked(f, EXTENSION_FIELDS.finished));
  return out;
}

/**
 * Fields appended to an answer every released client reads: a failure in
 * them leaves them out, so the old fields still answer 200; a client that
 * finds no `needs_you` keeps its own rule, as against an older server.
 */
function appendedFields(read: () => Record<string, unknown>): Record<string, unknown> {
  try {
    return read();
  } catch {
    return {};
  }
}

/** `needs_you`, `badge`, `tooltip`, `lines` and `menu_bar` of the summary, from what it already read plus one count of unread failures. */
function needsYouFields(
  ctx: ApiContext,
  params: URLSearchParams,
  read: { body: Record<string, unknown>; pending: TaskTimes[]; readiness: Readiness | undefined; limits: unknown; now: Date; region: string; update: UpdateFacts | undefined },
): Record<string, unknown> {
  const { body, readiness, now } = read;
  const counts = body.counts as Record<string, number>;
  const window = body.clean_window as CleanWindow | null;
  const needs = needsYouCounts({ unread: body.unread as number, failed: ctx.store.countUnread({ status: "failed" }), pending: read.pending, now, readiness, waits: runWaits(ctx.runs ?? ctx.store, { now }) });
  const fmt = formatterFor(params, now);
  const input = {
    needs,
    readinessLine: notReadyLine(readiness, holdingTask(ctx.store, readiness), fmt, now),
    checking: checkingLine(readiness) !== undefined,
    window,
    forecastOk: body.forecast_ok === true,
    region: read.region,
    running: counts.running ?? 0,
    waiting: (counts.queued ?? 0) + (counts.scheduled ?? 0) + (counts.submitted ?? 0),
    limits: read.limits,
    fmt,
  };
  return {
    needs_you: needs,
    badge: badgeOf(needs.count, readiness?.ready, window, now),
    tooltip: tooltipLines(input),
    lines: summaryLines({ ...input, update: read.update }),
    menu_bar: menuBarOf(needs.count, readiness?.ready, input.running),
  };
}

/** `GET /api/usage[?spend=1]`: the `usage/v1` document; spend only on request, never for the extension. */
async function usage(ctx: ApiContext, params: URLSearchParams): Promise<ApiResponse> {
  if (!ctx.usage) return error(404, "not found");
  const spend = params.get("spend") === "1" || params.get("spend") === "true";
  // Spend names the project folders and session ids of the Claude Code and Codex logs; the extension reads only the line.
  if (spend && ctx.caller === "extension") return error(403, "forbidden");
  try {
    return { status: 200, body: await ctx.usage({ spend, summary: false }) };
  } catch {
    // A scan or read error can name a path; the page needs only the fact.
    return error(502, "usage unavailable");
  }
}

/**
 * `GET /api/usage/statusline`: the Claude Code statusLine state and the CLI
 * command that connects it. `POST`: Connect, the user's click (body-less).
 * Neither answer carries any other value of the settings file.
 */
function usageStatusline(ctx: ApiContext, method: string): ApiResponse {
  const sl = ctx.statusline;
  if (!sl) return error(404, "not found");
  if (method === "GET") {
    const insp = inspectStatusline(sl.settingsPath);
    return {
      status: 200,
      body: {
        state: insp.state,
        ...(insp.reason ? { reason: insp.reason } : {}),
        settings: shownSettingsPath(sl.settingsPath),
        command: launcherCommand(sl.launcher, "usage install-hook"),
      },
    };
  }
  if (method !== "POST") return error(405, "method not allowed");
  try {
    const r = registerHook({ launcher: sl.launcher, settingsPath: sl.settingsPath });
    if (!r.ok) return error(409, r.rule);
    return { status: 200, body: { result: r.result, state: "connected" } };
  } catch {
    // A write error names paths; the page needs only the fact.
    return error(500, "could not update the Claude Code settings");
  }
}

async function status(ctx: ApiContext): Promise<ApiResponse> {
  const now = ctx.now?.() ?? new Date();
  const quota = ctx.quota();
  const region = regionNow(ctx);
  // Readiness first: the dispatcher state follows its awake-time rule for the last tick.
  const readiness = ctx.readiness ? await ctx.readiness() : undefined;
  const envGuarded = envGuardedReason(ctx.guard);
  return {
    status: 200,
    body: {
      daemon: ctx.daemonStatus(),
      db_path: ctx.dbPath,
      default_region: region.region,
      region_source: region.source,
      last_tick_at: ctx.store.getMeta(LAST_TICK_META_KEY) ?? null,
      dispatcher: ctx.dispatcher?.state(readiness?.ticker) ?? null,
      ...(readiness ? { readiness } : {}),
      ...(envGuarded ? { env_guarded: envGuarded } : {}),
      ...(ctx.testMode ? { test_mode: ctx.testMode } : {}),
      quota: Object.entries(quota).map(([label, s]) => ({
        label,
        next_reset: nextQuotaReset(s, now).toISOString(),
        margin_h: s.marginH,
      })),
      ...updateField(ctx),
    },
  };
}

// ── Updates (page and Mac app only) ───────────────────────────────────────

const UPDATE_TARGETS: readonly string[] = ["cli", "app", "extension"];

/** The sentence of a route refused because this server runs older code than the copy on disk. */
export const RESTART_NEEDED = pageWords.pageRestartNeeded;

function restartNeeded(ctx: ApiContext): boolean {
  return updateOf(ctx)?.restart_needed === true;
}

/**
 * `POST /api/update`: an empty body or `{target}`, nothing else: the CLI
 * (the copy the services run), the Mac app or the extension files, each by
 * the same detached worker. The update code loads from disk: a server older
 * than that code refuses.
 */
async function updateAction(ctx: ApiContext, body: Body): Promise<ApiResponse> {
  const extra = onlyKeys(body, ["target"]);
  if (extra) return error(400, extra);
  const target = body.target ?? "cli";
  if (typeof target !== "string" || !UPDATE_TARGETS.includes(target)) return error(400, "target must be cli, app or extension");
  if (!ctx.updater) return error(404, "not found");
  if (restartNeeded(ctx)) return { status: 409, body: { error: RESTART_NEEDED, code: "restart_needed" } };
  return ctx.updater.start(target as UpdateTarget);
}

// ── Connected apps (native clients, page token only) ─────────────────────

function clientsList(ctx: ApiContext): ApiResponse {
  if (!ctx.clients) return error(404, "not found");
  try {
    return { status: 200, body: { clients: ctx.clients.list() } };
  } catch {
    // Fixed body: a registry error names the file path. The CLI shows it.
    return error(500, "client registry unavailable");
  }
}

function clientsAdd(ctx: ApiContext, body: Body): ApiResponse {
  if (!ctx.clients) return error(404, "not found");
  const bad = onlyKeys(body, ["name", "kind"]);
  if (bad) return error(400, bad);
  // Input errors are 400 with their rule; a registry failure is a fixed 500.
  const name = cleanClientName(body.name);
  // `field` and `line` are additions for the new page; `error` keeps the released text the old page shows.
  if (name instanceof ClientRegistryError) return { status: 400, body: { error: name.message, code: "invalid", field: "name", line: NAME_REFUSED } };
  const kind = body.kind ?? "extension";
  if (!isClientKind(kind)) return error(400, `kind must be one of ${CLIENT_KINDS.join(", ")}`);
  try {
    const { client, token } = ctx.clients.add({ name, kind }, ctx.now?.());
    return { status: 201, body: { client, token, title: createdTitle(client.name) } };
  } catch {
    return error(500, "could not add the client");
  }
}

function clientsRevoke(ctx: ApiContext, id: string): ApiResponse {
  if (!ctx.clients) return error(404, "not found");
  try {
    return ctx.clients.revoke(id) ? { status: 200, body: { revoked: id } } : error(404, "client not found");
  } catch {
    return error(500, "could not revoke the client");
  }
}

/**
 * Route one authenticated `/api/*` request (SSE is handled by the server).
 * Returns 404 for an unknown path and 405 for a wrong method. An extension
 * caller's request runs in its own scope, so every title it gets is the
 * one `./titles.ts` shows an extension (title-source KTD4). A request has
 * one readiness answer and one read of the live runs.
 */
export function handleApi(
  ctx: ApiContext,
  method: string,
  pathname: string,
  params: URLSearchParams,
  /** Parsed JSON object of a body route (the server checked type and size). */
  body: Body = {},
): Promise<ApiResponse> {
  const runs = runRead(ctx.store);
  const { readiness } = ctx;
  let asked: Promise<Readiness> | undefined;
  const request: ApiContext = { ...ctx, runs, ...(readiness ? { readiness: () => (asked ??= readiness({ runs })) } : {}) };
  const answer = () => routeApi(request, method, pathname, params, body);
  return ctx.caller === "extension" ? asExtension(answer) : answer();
}

async function routeApi(ctx: ApiContext, method: string, pathname: string, params: URLSearchParams, body: Body): Promise<ApiResponse> {
  const parts = pathname.split("/").filter(Boolean); // ["api", ...]
  const route = parts.slice(1);
  const get = method === "GET";
  if (route.length === 1 && route[0] === "tasks") {
    return get ? listTasks(ctx, params) : method === "POST" ? quickAdd(ctx, body) : error(405, "method not allowed");
  }
  if (route.length === 1 && route[0] === "forecast") return get ? forecast(ctx, params) : error(405, "method not allowed");
  // The page's status names the ledger's and the tick log's paths; the extension reads readiness from the summary.
  if (route.length === 1 && route[0] === "status") return ctx.caller === "extension" ? error(403, "forbidden") : get ? status(ctx) : error(405, "method not allowed");
  if (route.length === 1 && route[0] === "summary") return get ? summary(ctx, params) : error(405, "method not allowed");
  if (route.length === 1 && route[0] === "usage") return get ? usage(ctx, params) : error(405, "method not allowed");
  if (route.length === 2 && route[0] === "usage" && route[1] === "statusline") return usageStatusline(ctx, method);
  if (route.length === 2 && route[0] === "dispatcher" && route[1] === "start") {
    // Its answer names the dispatcher's pid and log path; the extension never starts it.
    if (ctx.caller === "extension") return error(403, "forbidden");
    return method === "POST" ? startDispatcher(ctx) : error(405, "method not allowed");
  }
  if (route.length === 1 && route[0] === "clients") {
    return get ? clientsList(ctx) : method === "POST" ? clientsAdd(ctx, body) : error(405, "method not allowed");
  }
  if (route.length === 3 && route[0] === "clients" && route[2] === "revoke") {
    if (method !== "POST") return error(405, "method not allowed");
    let id: string;
    try {
      id = decodeURIComponent(route[1]!);
    } catch {
      return error(400, "bad client id");
    }
    return clientsRevoke(ctx, id);
  }
  if (route[0] === "view") return handleView(ctx, method, route.slice(1), params, body);
  if (route.length === 2 && route[0] === "service" && route[1] === "install") {
    if (method !== "POST") return error(405, "method not allowed");
    if (!ctx.serviceInstall) return error(404, "not found");
    // The install loads the CLI's program code from disk: a server older than that code refuses.
    return restartNeeded(ctx) ? { status: 409, body: { error: RESTART_NEEDED, code: "restart_needed" } } : ctx.serviceInstall.install();
  }
  if (route.length === 1 && route[0] === "update") return method === "POST" ? updateAction(ctx, body) : error(405, "method not allowed");
  if (route.length === 2 && route[0] === "settings" && route[1] === "appearance") {
    return ctx.appearance ? ctx.appearance.handle(method, body, ctx.now?.().getTime()) : error(404, "not found");
  }
  if (route[0] === "settings") return handleSettings(ctx.region, method, route.slice(1), body, ctx.now?.().getTime());
  if (route[0] === "integrations") {
    return ctx.integrations ? ctx.integrations.handle(method, route.slice(1), body) : error(404, "not found");
  }
  if (route[0] === "jobs") {
    return handleJobs(
      { ...jobsContext(ctx), states: ctx.caller === "extension" ? askedJobRouteStates : jobRouteStates },
      method,
      route,
      params,
      body,
    );
  }
  if (route.length === 2 && route[0] === "series") {
    if (!get) return error(405, "method not allowed");
    let seriesId: string;
    try {
      seriesId = decodeURIComponent(route[1]!);
    } catch {
      return error(400, "bad series id");
    }
    return seriesDetail(ctx, seriesId);
  }
  if (route[0] === "tasks" && route.length >= 2) {
    let taskId: string;
    try {
      taskId = decodeURIComponent(route[1]!);
    } catch {
      return error(400, "bad task id");
    }
    if (route.length === 2) return get ? taskDetail(ctx, taskId, params) : error(405, "method not allowed");
    if (route.length === 3 && (route[2] === "read" || route[2] === "unread")) {
      return method === "POST" ? setRead(ctx, taskId, route[2] === "read") : error(405, "method not allowed");
    }
    if (route.length === 3) {
      const post = method === "POST";
      switch (route[2]) {
        case "cancel":
          return post ? cancelAction(ctx, taskId, body) : error(405, "method not allowed");
        case "reschedule":
          return post ? rescheduleAction(ctx, taskId, body) : error(405, "method not allowed");
        case "postpone":
          return post ? postponeAction(ctx, taskId, body) : error(405, "method not allowed");
        case "reply":
          return post ? replyAction(ctx, taskId, body) : error(405, "method not allowed");
        case "run-now":
          return post ? runNowAction(ctx, taskId) : error(405, "method not allowed");
        // The server never dispatches: the retry is due on the next tick (KTD9).
        case "retry":
          return post ? act(ctx, taskId, (s) => s.retryLater(taskId, { actor: ctx.actor })) : error(405, "method not allowed");
      }
    }
  }
  return error(404, "not found");
}
