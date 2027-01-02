/**
 * `tidegap queue list | show | unread` — inspect the ledger.
 * `tidegap queue cancel | reschedule | later | run-now | retry | reply` — change it (ui v2).
 *   Writes go through a `Scheduler` without adapters: they never dispatch;
 *   the dispatcher (`tidegap tick` or the OpenClaw loop) runs the task.
 *
 * We deliberately avoid a table-printing dependency. Columns are
 * padded with String.prototype.padEnd to a fixed width.
 *
 * Every task string printed here (title, prompt, result, error, ids) is
 * untrusted: it comes from prompts and model output. It goes through
 * `stripControlChars` so it cannot carry terminal escape sequences.
 */

import {
  buildDefaultGridFeed,
  carbonBudgetConfigPath,
  deadlineKindLabel,
  endJobOfTask,
  formatTaskEvent,
  LAST_TICK_META_KEY,
  loadQuotaResetConfig,
  loadRunLimitSettings,
  localTimeLabel,
  NEEDS_RESET_TIME,
  POSTPONE_PRESETS,
  forkCommand,
  isValidSessionId,
  isWakeTask,
  jobWakeSession,
  releaseWakeMarker,
  resumeCommand,
  attemptLines,
  retryPolicyText,
  runLimitsText,
  runSessionSummary,
  Scheduler,
  shortSessionId,
  stripControlChars,
  taskHistory,
  taskPrompt,
  taskEventJson,
  taskOrigin,
  taskResultText,
  taskSummaryError,
  taskSummaryText,
  taskRunLimitsView,
  taskWorkShape,
  wakeShapeText,
  TaskStore,
  boundedTaskList,
  latestResultFile,
  resultFileText,
  formatBytes,
  taskAttachments,
  taskAttachmentsSkipped,
  runKey,
  runWaitFields,
  runWaits,
  runRead,
  RunRegisterError,
} from "@tidegap/core";
import type {
  TaskAttachment,
  TaskEvent,
  DeadlineKind,
  GridFeed,
  LimitResetSource,
  PostponePreset,
  PostponeTarget,
  QuotaResetConfig,
  RescheduleTarget,
  RunEntry,
  RunRead,
  RunWaits,
  TaskListFilter,
  BoundedTaskList,
  TaskRecord,
  TaskRunLimitsView,
  TaskStatus,
  TaskWorkShape,
} from "@tidegap/core";
import { existsSync, readFileSync } from "node:fs";

import { readEnvCredentials, readUsageEnv } from "../env.js";
import { resolveSessionArg, UsageError, type SessionSources } from "../handoff/session.js";
import { clockLabel, hostResetTarget, windowLabel, type HostLimitsOptions } from "../usage/index.js";
import { usageLimitResetSource } from "../usage/reset-source.js";
import { openable, type GuardOptions } from "../providers/macos-privacy.js";
import { envFilePath, loadEnvFileIntoProcess } from "./env-file.js";
import { attachmentExists, attachmentPath, attachmentsRoot } from "../jobs/attachments.js";
import { releaseRefusal } from "../run/leftovers.js";
import type { ProbeExec } from "../platform/probe.js";
import { defaultDbPath, tickRunning } from "./tick.js";
import { updateFieldOnce, type UpdateSourceOptions } from "../update/cache.js";
import { updateLine } from "../update/sentence.js";
import { tokenCountsText } from "./verify.js";
import { regionGetter } from "../region.js";
import { shownTaskTitle } from "../ui/titles.js";

export const VALID_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "queued",
  "scheduled",
  "running",
  // v0.12: task routed through a provider Batch API, awaiting results.
  "submitted",
  "completed",
  "failed",
  "cancelled",
]);

export const VALID_KINDS: ReadonlySet<DeadlineKind> = new Set(["absolute", "quota_reset"]);

export interface QueueListOptions {
  db?: string;
  status?: string;
  /** Only finished (completed / failed) tasks nobody has viewed yet. */
  unread?: boolean;
  /** `absolute` or `quota_reset`. */
  kind?: string;
  json?: boolean;
  /**
   * SessionStart-hook mode: one line naming the unread count, or nothing.
   * Never throws; a missing or unreadable ledger prints nothing.
   */
  hook?: boolean;
  /**
   * The SessionStart hook's stdin JSON (KTD14). When it names a session,
   * that session's finished unread tasks get their own block.
   */
  hookInput?: string;
  /** Tests: the release check's inputs for the hook's update line; default the cache under this user's home. */
  update?: UpdateSourceOptions;
  /** Only the occurrences of this series, oldest first (ui v2). */
  series?: string;
  /** Only the tasks queued from this Claude Code session: an id or `current`. */
  session?: string;
  /** Tests: where `--session current` looks for the session. */
  sessionSources?: SessionSources;
  /** Text output: every task, not only the open ones and the newest finished ones. */
  all?: boolean;
}

export interface QueueListResult {
  /** The rows listed; with `hook`, only the session's tasks the block names. */
  rows: TaskRecord<unknown>[];
  rendered: string;
}

/** One line of terminal-safe text. */
function safe(value: string): string {
  return stripControlChars(value);
}

/** Multi-line terminal-safe text (keeps newlines and tabs). */
function safeBlock(value: string): string {
  return stripControlChars(value, { multiline: true });
}

function fmtCol(value: string | number | undefined, width: number): string {
  const s = value === undefined || value === null ? "-" : safe(String(value));
  const chars = Array.from(s);
  return (chars.length > width ? chars.slice(0, width - 1).join("") + "…" : s).padEnd(width);
}

function kindCell(r: TaskRecord<unknown>): string {
  return r.deadlineKind === "quota_reset" ? `quota:${r.quotaProvider ?? "?"}` : "abs";
}

/** The short words of a cancelled task whose run has not stopped yet. */
const STOPPING = "stopping";

/** What a listed task says beside its status: why it waits, or that its run is still stopping. */
function waitNote(waits: RunWaits, taskId: string): string {
  const { waits: text, stopping } = runWaitFields(waits, taskId);
  return text ?? (stopping ? STOPPING : "");
}

export function renderQueue(
  rows: TaskRecord<unknown>[],
  opts: { lastTickAt?: string; footer?: readonly string[]; waits?: RunWaits } = {},
): string {
  // The last column only when a row has something to say in it.
  const notes = new Map(rows.map((r) => [r.taskId, opts.waits ? waitNote(opts.waits, r.taskId) : ""]));
  const noted = [...notes.values()].some(Boolean);
  const header =
    fmtCol("task_id", 38) +
    fmtCol("status", 12) +
    fmtCol("title", 34) +
    fmtCol("deadline", 26) +
    fmtCol("kind", 14) +
    fmtCol("scheduled_for", 26) +
    fmtCol("region", 16) +
    (noted ? "note" : "");
  const sep = "-".repeat(header.length);
  const lines = rows.map(
    (r) =>
      fmtCol(r.taskId, 38) +
      fmtCol(r.status, 12) +
      fmtCol(r.title, 34) +
      fmtCol(r.deadline, 26) +
      fmtCol(kindCell(r), 14) +
      fmtCol(r.scheduledFor, 26) +
      fmtCol(r.region, 16) +
      notes.get(r.taskId),
  );
  // When a ticker (`tidegap tick` or the OpenClaw loop) last ran: tells the user
  // whether scheduled tasks are actually being dispatched.
  const tick = `last tick: ${opts.lastTickAt ?? "never recorded"}`;
  return [header, sep, ...lines, "", tick, ...(opts.footer ?? [])].join("\n");
}

/**
 * The two lines under a list that left finished tasks out: the counts of
 * every matching task, then how many were left out and the command that
 * lists them all (the same ledger and filters plus `--all`).
 */
function boundedFooter(opts: QueueListOptions, list: BoundedTaskList): string[] {
  // Known statuses in their lifecycle order, then any other the ledger holds.
  const counts = list.counts as Record<string, number | undefined>;
  const statuses = new Set([...VALID_STATUSES, ...Object.keys(counts)]);
  const parts = [...statuses].filter((s) => counts[s]).map((s) => `${counts[s]} ${s}`);
  const total = Object.values(counts).reduce((n: number, c) => n + (c ?? 0), 0);
  const filters: Array<[string, string | undefined]> = [
    ["--status", opts.status],
    ["--kind", opts.kind],
    ["--unread", opts.unread ? "" : undefined],
    ["--series", opts.series],
    ["--session", opts.session],
  ];
  const given = filters.filter(([, v]) => v !== undefined).map(([flag, v]) => (v ? `${flag} ${shellWord(v)}` : flag));
  const ledger = opts.db !== undefined ? [`--db ${shellWord(opts.db)}`] : [];
  const command = ["tidegap queue list", ...ledger, ...given, "--all"].join(" ");
  const noun = list.omitted === 1 ? "task" : "tasks";
  return [
    `${total} ${total === 1 ? "task" : "tasks"}: ${parts.join(", ")}`,
    `${list.omitted} older finished ${noun} not shown; ${command} lists every ${given.length > 0 ? "matching " : ""}task.`,
  ];
}

/** A filter value as one shell word (quoted unless it is plainly safe). */
function shellWord(value: string): string {
  const v = safe(value);
  return /^[\w.:@%+=,/-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`;
}

/**
 * The fields `queue list --json` and the `tidegap ui` list API print per task
 * (no prompt, no result).
 */
export function taskSummary(r: TaskRecord<unknown>): Record<string, unknown> {
  const { provider, model } = taskProviderModel(r);
  return {
    task_id: r.taskId,
    ...shownTaskTitle(r, provider),
    status: r.status,
    origin_host: r.originHost ?? null,
    deadline: r.deadline ?? null,
    deadline_kind: r.deadlineKind ?? "absolute",
    quota_provider: r.quotaProvider ?? null,
    scheduled_for: r.scheduledFor ?? null,
    completed_at: r.completedAt ?? null,
    read_at: r.readAt ?? null,
    region: r.region,
    series_id: r.seriesId ?? null,
    repeat: r.repeat ?? "none",
    provider: provider ?? null,
    model: model ?? null,
  };
}

/**
 * Provider and model of a task: what ran (receipt) when it finished, else
 * what the stored body asks for. Closure tasks have neither.
 */
export function taskProviderModel(r: TaskRecord<unknown>): { provider?: string; model?: string } {
  if (r.receipt?.provider || r.receipt?.model) {
    return { provider: r.receipt.provider, model: r.receipt.model };
  }
  if (!r.bodyJson) return {};
  try {
    const spec = JSON.parse(r.bodyJson) as { provider?: unknown; model?: unknown };
    return {
      provider: typeof spec.provider === "string" ? spec.provider : undefined,
      model: typeof spec.model === "string" ? spec.model : undefined,
    };
  } catch {
    return {};
  }
}

function buildFilter(opts: QueueListOptions): TaskListFilter {
  const filter: TaskListFilter = {};
  if (opts.status) {
    if (!VALID_STATUSES.has(opts.status as TaskStatus)) {
      throw new Error(
        `queue list: unknown status ${JSON.stringify(opts.status)}. Valid: ${[...VALID_STATUSES].join(", ")}`,
      );
    }
    filter.status = opts.status as TaskStatus;
  }
  if (opts.kind) {
    if (!VALID_KINDS.has(opts.kind as DeadlineKind)) {
      throw new Error(
        `queue list: unknown kind ${JSON.stringify(opts.kind)}. Valid: ${[...VALID_KINDS].join(", ")}`,
      );
    }
    filter.deadlineKind = opts.kind as DeadlineKind;
  }
  if (opts.unread) filter.unread = true;
  if (opts.series) filter.seriesId = opts.series;
  if (opts.session !== undefined) filter.originSessionId = resolveSessionArg("queue list", opts.session, opts.sessionSources);
  return filter;
}

/**
 * The Claude Code SessionStart line: `N unread Tidegap task(s), run `tidegap ui``,
 * or "" when nothing is unread. It names no task text, so nothing from a
 * prompt or a model reply reaches the session context.
 */
export function renderHookLine(unreadCount: number): string {
  if (unreadCount <= 0) return "";
  const noun = unreadCount === 1 ? "task" : "tasks";
  return stripControlChars(`${unreadCount} unread Tidegap ${noun}, run \`tidegap ui\` to read them.`);
}

/** Tasks the SessionStart block names one by one; the rest are counted. */
const HOOK_BLOCK_MAX_TASKS = 10;
/** Longest line of the SessionStart block (a hand-edited ledger row cannot flood the context). */
const HOOK_LINE_MAX_CHARS = 400;

/** The `session_id` of a Claude Code hook's stdin JSON, or undefined. */
export function hookSessionId(input: string | undefined): string | undefined {
  if (!input) return undefined;
  try {
    const value = JSON.parse(input) as { session_id?: unknown };
    return isValidSessionId(value?.session_id) ? value.session_id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * KTD14: the block for the finished unread tasks this session queued. Ids,
 * status, how each ran and the command that opens a fork; never a title, a
 * prompt or a reply. The tasks stay unread until someone reads them.
 */
export function renderSessionHookBlock(rows: readonly TaskRecord<unknown>[]): string {
  if (rows.length === 0) return "";
  const noun = rows.length === 1 ? "task" : "tasks";
  const lines = [`${rows.length} Tidegap ${noun} queued from this session finished:`];
  for (const r of rows.slice(0, HOOK_BLOCK_MAX_TASKS)) {
    const session = r.receipt?.session;
    const ran = session ? `, ran in ${runSessionSummary(session)}` : "";
    const open = forkCommand(r);
    lines.push(`- ${r.taskId} ${r.status}${ran}${open ? `; open it: ${open}` : ""}`);
  }
  if (rows.length > HOOK_BLOCK_MAX_TASKS) lines.push(`- and ${rows.length - HOOK_BLOCK_MAX_TASKS} more: run \`tidegap ui\`.`);
  lines.push("Read a result with: /tidegap:check <id> (or tidegap queue show <id>).");
  return lines.map((l) => stripControlChars(l).slice(0, HOOK_LINE_MAX_CHARS)).join("\n");
}

/** True when the hook input is a new session's: `source` is `startup` or absent. No input, or input that is not JSON: false. */
function hookNewSession(input: string | undefined): boolean {
  if (!input) return false;
  try {
    const source = (JSON.parse(input) as { source?: unknown } | null)?.source;
    return source === undefined || source === "startup";
  } catch {
    return false;
  }
}

/**
 * The SessionStart hook's output: this session's finished tasks, the unread
 * line, then the release check's line (updates plan KTD14) on a new session
 * only, so it shows once per session. The line comes from the cache, never
 * the network, and starts nothing.
 */
function runQueueHook(opts: QueueListOptions): QueueListResult {
  const tasks = queueHookTasks(opts);
  const update = hookNewSession(opts.hookInput) ? updateLine(updateFieldOnce(undefined, opts.update)) : null;
  return { rows: tasks.rows, rendered: [tasks.rendered, update].filter(Boolean).join("\n") };
}

function queueHookTasks(opts: QueueListOptions): QueueListResult {
  const dbPath = opts.db ?? defaultDbPath();
  // Do not create a ledger just to report that it is empty.
  if (dbPath !== ":memory:" && !existsSync(dbPath)) return { rows: [], rendered: "" };
  let store: TaskStore | undefined;
  try {
    const s = new TaskStore({ dbPath });
    store = s;
    const session = hookSessionId(opts.hookInput);
    // A run of a bound job is named to its session only when the job sweep made it a notice (KTD10).
    const [unread, mine] = s.snapshot(() => [s.countUnread(), session ? s.listUnreadForSession(session) : []] as const);
    const rendered = [renderSessionHookBlock(mine), renderHookLine(unread - mine.length)].filter(Boolean).join("\n");
    return { rows: mine, rendered };
  } catch {
    return { rows: [], rendered: "" };
  } finally {
    try {
      store?.close();
    } catch {
      // ignore
    }
  }
}

export async function runQueueList(
  opts: QueueListOptions = {},
): Promise<QueueListResult> {
  if (opts.hook) return runQueueHook(opts);
  const filter = buildFilter(opts);
  const dbPath = opts.db ?? defaultDbPath();
  const store = new TaskStore({ dbPath });
  try {
    // The text shows every open task and the newest finished ones unless `--all`; `--json` is complete.
    const bounded = opts.json || opts.all ? undefined : boundedTaskList(store, filter);
    const listed = bounded?.rows ?? store.list(filter);
    // A series lists its occurrences oldest first (by occurrence number).
    const rows = opts.series ? sortSeries(listed) : listed;
    const lastTickAt = store.getMeta(LAST_TICK_META_KEY);
    const session = filter.originSessionId !== undefined ? { session_id: filter.originSessionId } : {};
    // The text table lists the newest task first; `--json` and `rows` keep the store's order.
    const waits = runWaits(store, { rows });
    const footer = bounded && bounded.omitted > 0 ? boundedFooter(opts, bounded) : [];
    const rendered = opts.json
      ? JSON.stringify({ ...session, last_tick_at: lastTickAt ?? null, tasks: rows.map((r) => ({ ...taskSummary(r), ...runWaitFields(waits, r.taskId) })) }, null, 2)
      : renderQueue(opts.series ? rows : [...rows].reverse(), { lastTickAt, footer, waits });
    return { rows, rendered };
  } finally {
    store.close();
  }
}

export interface QueueShowOptions {
  db?: string;
  /** Include the raw vendor payload (`result.raw`). */
  raw?: boolean;
  json?: boolean;
  /** Default true: viewing a finished task marks it read. */
  markRead?: boolean;
  /** Override the ~/.tidegap/config path (tests). */
  config?: string;
}

export interface QueueShowResult {
  record: TaskRecord<unknown>;
  rendered: string;
}

export function rawPayload(record: TaskRecord<unknown>): unknown {
  const r = record.result as { raw?: unknown } | undefined;
  return r && typeof r === "object" ? r.raw : undefined;
}

/** Render one task in text, the CLI twin of the `tidegap ui` detail view. */
export function renderTask(
  record: TaskRecord<unknown>,
  opts: {
    raw?: boolean;
    quota?: QuotaResetConfig;
    children?: readonly string[];
    events?: readonly TaskEvent[];
    /** The task's time limits: recorded at its newest dispatch, or what a run now gets. */
    limits?: TaskRunLimitsView;
    /** The attachment store (`attachmentsRoot`), for each attachment's local path. */
    attachmentsRoot?: string;
    /** The task's work shape; default {@link taskWorkShape} of the record. */
    shape?: TaskWorkShape;
    /** Why the task waits, or that its run is still stopping. */
    wait?: ReturnType<typeof runWaitFields>;
  } = {},
): string {
  const lines: string[] = [];
  const kv = (key: string, value: string | number | undefined) => {
    if (value !== undefined && value !== "") lines.push(`${key}: ${safe(String(value))}`);
  };
  kv("task_id", record.taskId);
  kv("title", record.title);
  kv("status", opts.wait?.stopping ? `${record.status} (${STOPPING}: its run has not ended yet)` : record.status);
  if (opts.wait?.waits) lines.push(opts.wait.waits.replace(/^waits /, "waits: "));
  const origin = taskOrigin(record);
  if (origin && record.originSessionId) {
    kv(
      "origin",
      `${origin.agent} session ${shortSessionId(record.originSessionId)}${record.originCwd ? ` in ${record.originCwd}` : ""}`,
    );
  } else if (record.originHost) {
    kv("origin", `${record.originHost}${record.originCwd ? ` (${record.originCwd})` : ""}`);
  }
  kv("origin_session", record.originSessionId);
  kv("resume", resumeCommand(record));
  const ran = record.receipt?.session;
  if (ran) {
    kv("ran", runSessionSummary(ran));
    kv("open", forkCommand(record));
  }
  kv("parent", record.parentTaskId);
  if (opts.children && opts.children.length > 0) kv("children", opts.children.join(", "));
  if (record.seriesId) {
    kv("series", record.seriesId);
    kv("repeat", record.repeat && record.repeat !== "none" ? record.repeat : "none (series ended)");
  }
  kv("read_at", record.readAt);
  lines.push("");
  kv("enqueued_at", record.enqueuedAt);
  kv("scheduled_for", record.scheduledFor);
  if (record.deadline) {
    kv("deadline", `${record.deadline} (${deadlineKindLabel(record, opts.quota)})`);
  }
  kv("completed_at", record.completedAt);
  kv("region", record.region);
  const shape = opts.shape ?? taskWorkShape(record);
  kv("runner", shape.runner);
  kv("cwd", shape.cwd);
  kv("profile", shape.profile);
  if (shape.tools) kv("tools", shape.tools.length > 0 ? shape.tools.join(", ") : "none");
  if (shape.resultPath) {
    kv("result_path", shape.resultPath);
    kv("result_file", resultFileText(latestResultFile(opts.events)));
  }
  kv("wake", wakeShapeText(shape));
  if (opts.limits) {
    const now = opts.limits.from === "dispatch" ? "" : ", if it ran now";
    const text = runLimitsText(opts.limits.limits);
    if (text) kv("time_limits", `${text}${now}`);
    const retries = retryPolicyText(opts.limits.limits);
    if (retries) kv("retries", `${retries}${now}`);
  }
  for (const line of attemptLines(opts.events ?? [])) kv(line.key, line.text);

  if (shape.command !== undefined) {
    lines.push("", "Command:", safeBlock(shape.command));
  } else {
    const prompt = taskPrompt(record);
    if (prompt !== undefined) lines.push("", "Prompt:", safeBlock(prompt));
  }
  // Prior turns only: the current user turn is the prompt and the reply is
  // the result, both printed in their own blocks.
  const history = taskHistory(record);
  const hasReply = record.status === "completed" && taskResultText(record) !== undefined;
  const prior = history.slice(0, Math.max(0, history.length - 1 - (hasReply ? 1 : 0)));
  if (prior.length > 0) {
    lines.push("", "History:");
    for (const turn of prior) lines.push(`[${turn.role}] ${safeBlock(turn.content)}`);
  }
  if (record.status === "completed") {
    const summary = taskSummaryText(record);
    const summaryError = taskSummaryError(record);
    if (summary !== undefined) lines.push("", "Summary:", safeBlock(summary));
    else if (summaryError) lines.push("", `summary failed: ${safe(summaryError.split("\n")[0]!)}`);
  }
  const text = taskResultText(record);
  if (text !== undefined) {
    lines.push("", "Result:", safeBlock(text));
  } else if (record.result !== undefined && record.status === "completed") {
    lines.push("", "Result:", safeBlock(JSON.stringify(record.result, null, 2)));
  }
  const files = attachmentViews(record, opts.attachmentsRoot);
  const skipped = taskAttachmentsSkipped(record);
  if (files.length > 0 || skipped.length > 0) {
    lines.push("", "Attachments:");
    for (const f of files) lines.push(`  ${f.index}. ${safe(f.name)} (${formatBytes(f.bytes)}): ${f.path ? safe(f.path) : "expired"}`);
    for (const s of skipped) lines.push(`  not attached: ${safe(s.name)} (${safe(s.reason)})`);
  }
  if (record.error) lines.push("", `error: ${safeBlock(record.error)}`);

  const receipt = record.receipt;
  if (receipt) {
    lines.push("", "Receipt:");
    const rk = (key: string, value: string | number | undefined) => {
      if (value !== undefined) lines.push(`  ${key}: ${safe(String(value))}`);
    };
    rk("ran_at", receipt.ranAt);
    if (receipt.provider || receipt.model) {
      rk("model", `${receipt.provider ?? "?"}:${receipt.model ?? "?"}`);
    }
    rk("estimated_carbon_g", receipt.estimatedCarbonGCo2);
    rk("actual_carbon_g", receipt.actualCarbonGCo2);
    rk("intensity_g_co2_per_kwh", receipt.intensityGCo2PerKwh);
    rk(
      "grid_source",
      receipt.gridSource === "mock"
        ? "mock (SYNTHETIC grid data, not a measurement)"
        : receipt.gridSource,
    );
    rk("energy_source", receipt.energySource);
    rk("token_counts", tokenCountsText(receipt.tokenCounts));
    if (receipt.tools) rk("tools", receipt.tools.length > 0 ? receipt.tools.join(", ") : "none");
    rk("signed", receipt.signature ? "yes" : "no");
  }
  const routing = receipt?.routing ?? record.routingDecision;
  if (routing) {
    lines.push("", "Routing:", `  chosen: ${safe(routing.chosen)}`, `  reasoning: ${safe(routing.reasoning)}`);
  }
  if (opts.events && opts.events.length > 0) {
    lines.push("", "Events:");
    for (const e of opts.events) lines.push(`  ${safe(formatTaskEvent(e))}`);
  }
  if (opts.raw) {
    const raw = rawPayload(record);
    lines.push("", "Raw payload:", raw === undefined ? "(none)" : safeBlock(JSON.stringify(raw, null, 2)));
  }
  return lines.join("\n");
}

/**
 * The work shape `queue show` prints: a run of a job wakes only while its
 * job is still bound to the run's session, whatever the run's body says (an
 * edit to `--wake never` or a rebind keeps the old runs as they were).
 */
function shownWorkShape(store: TaskStore, record: TaskRecord<unknown>): TaskWorkShape {
  const shape = taskWorkShape(record);
  if (!shape.wake || !record.jobId) return shape;
  const job = store.getJob(record.jobId);
  if (job && jobWakeSession(job) === record.originSessionId) return shape;
  const { wake: _wake, wakeRule: _rule, ...rest } = shape;
  return rest;
}

/**
 * `tidegap queue show <id>`: print one task. A completed or failed task is
 * marked read unless `markRead` is false. Throws on an unknown id.
 */
export async function runQueueShow(
  taskId: string,
  opts: QueueShowOptions = {},
): Promise<QueueShowResult> {
  const dbPath = opts.db ?? defaultDbPath();
  const store = new TaskStore({ dbPath });
  try {
    let record = store.get(taskId);
    if (!record) throw new Error(`queue show: no task with id ${JSON.stringify(taskId)}`);
    if (opts.markRead !== false && store.markRead(taskId)) {
      record = store.get(taskId) ?? record;
    }
    const quota = loadQuotaResetConfig(opts.config !== undefined ? { path: opts.config } : {});
    const events = store.listTaskEvents(record.taskId);
    const limits = taskRunLimitsView(
      record.bodyJson,
      events,
      loadRunLimitSettings(opts.config !== undefined ? { path: opts.config } : {}),
    );
    const shape = shownWorkShape(store, record);
    const wait = runWaitFields(runWaits(store, { rows: [record] }), record.taskId);
    if (opts.json) {
      // titleSource stays inside the ledger: the --json shape is the one main printed.
      const { result, titleSource: _titleSource, ...rest } = record;
      const payload = {
        ...rest,
        ...wait,
        result: opts.raw ? result : withoutRaw(result),
        deadline_label: deadlineKindLabel(record, quota),
        history: taskHistory(record),
        runner: shape.runner ?? null,
        cwd: shape.cwd ?? null,
        profile: shape.profile ?? null,
        tools: shape.tools ?? null,
        result_path: shape.resultPath ?? null,
        result_file: latestResultFile(events) ?? null,
        wake: shape.wake === true,
        limits: limits.limits,
        limits_from: limits.from,
        attachments: attachmentViews(record, attachmentsRoot(dbPath)),
        attachments_skipped: taskAttachmentsSkipped(record),
        events: events.map(taskEventJson),
      };
      return { record, rendered: JSON.stringify(payload, null, 2) };
    }
    const children = store.list({ parentTaskId: record.taskId }).map((t) => t.taskId);
    return { record, rendered: renderTask(record, { raw: opts.raw, quota, children, events, limits, attachmentsRoot: attachmentsRoot(dbPath), shape, wait }) };
  } finally {
    store.close();
  }
}

/** A run's attachments with each one's local path, or `null` once it expired (or with no store). */
function attachmentViews(record: TaskRecord<unknown>, root: string | undefined): Array<TaskAttachment & { path: string | null }> {
  return taskAttachments(record, attachmentExists(root, record.taskId)).map((a) => ({
    ...a,
    path: root && !a.expired ? attachmentPath(root, record.taskId, a.file) : null,
  }));
}

export function withoutRaw(result: unknown): unknown {
  if (!result || typeof result !== "object" || !("raw" in result)) return result;
  const { raw: _raw, ...rest } = result as Record<string, unknown>;
  return rest;
}

/**
 * `tidegap queue unread <id>`: clear a task's read marker so it shows in the
 * inbox again. Throws on an unknown id.
 */
export async function runQueueUnread(
  taskId: string,
  opts: { db?: string } = {},
): Promise<string> {
  const store = new TaskStore({ dbPath: opts.db ?? defaultDbPath() });
  try {
    if (!store.get(taskId)) {
      throw new Error(`queue unread: no task with id ${JSON.stringify(taskId)}`);
    }
    return store.markUnread(taskId)
      ? `${safe(taskId)}: marked unread`
      : `${safe(taskId)}: already unread`;
  } finally {
    store.close();
  }
}

// ── Write commands (ui v2) ──────────────────────────────────────────────────

/** Occurrences of one series in order: the series id first, then `~2`, `~3`… */
export function sortSeries(rows: TaskRecord<unknown>[]): TaskRecord<unknown>[] {
  const n = (r: TaskRecord<unknown>) => {
    const m = /~(\d+)$/.exec(r.taskId);
    return m && r.seriesId && r.taskId.startsWith(`${r.seriesId}~`) ? Number(m[1]) : 1;
  };
  return [...rows].sort((a, b) => n(a) - n(b) || a.enqueuedAt.localeCompare(b.enqueuedAt));
}

export interface QueueWriteOptions {
  db?: string;
  /** `--region`, or a getter that resolves the region on each use. */
  region?: string | (() => string);
  /** Inject a grid feed (tests); default: the same feed `tidegap tick` builds. */
  feed?: GridFeed;
  now?: () => Date;
  /** The "after limit reset" source for `later` (coherence KTD5); default none. */
  limitReset?: LimitResetSource;
  /** Who the writes are recorded as in the task events; default `cli`. */
  actor?: string;
  /**
   * Set by the page server: an env or config file in or linked into a folder
   * macOS guards is not read; the quota and run limits take their defaults.
   */
  guard?: GuardOptions;
}

/** The quota reset config, or none when `guard` refuses `~/.tidegap/config`. */
export function quotaConfigUnlessGuarded(guard: GuardOptions | undefined): QuotaResetConfig {
  return openable(carbonBudgetConfigPath(), guard) ? loadQuotaResetConfig() : {};
}

/**
 * The scheduler every write path uses (`tidegap queue` writes and `tidegap ui`): the
 * ledger, the default grid feed and the quota config, and NO adapters, so a
 * write can never dispatch a provider call. Signing is off for the same
 * reason: no receipt is produced here.
 */
export function actionScheduler(opts: QueueWriteOptions & { dbPath: string }): Scheduler {
  const { guard } = opts;
  if (openable(envFilePath(), guard)) loadEnvFileIntoProcess();
  const env = readEnvCredentials(undefined, guard);
  return new Scheduler({
    dbPath: opts.dbPath,
    // A one-off command stays quiet about a missing EIA key unless TIDEGAP_VERBOSE=1; the tick logs it.
    feed: opts.feed ?? buildDefaultGridFeed(env.grid, { quiet: !env.verbose }),
    defaultRegion:
      typeof opts.region === "function" ? opts.region : regionGetter({ flag: opts.region, env: env.defaultRegion }),
    signing: false,
    eager: false,
    quotaConfig: () => quotaConfigUnlessGuarded(guard),
    runLimits: () => (openable(carbonBudgetConfigPath(), guard) ? loadRunLimitSettings() : { values: {}, ignored: [] }),
    ...(opts.limitReset ? { limitReset: opts.limitReset } : {}),
    actor: opts.actor ?? "cli",
  });
}

/**
 * The text of a `-` argument, read from stdin: at most `maxBytes`, never a
 * terminal. `what` names the argument in the refusal, a {@link UsageError}
 * prefixed with `command`.
 */
export function readStdinText(command: string, what: string, maxBytes: number): string {
  if (process.stdin.isTTY) throw new UsageError(`${command}: ${what} reads stdin, and stdin is a terminal`);
  const buf = readFileSync(0);
  if (buf.length > maxBytes) throw new UsageError(`${command}: stdin holds more than ${maxBytes} bytes`);
  return buf.toString("utf8");
}

/** `30m`, `2h`, `3d`, `1w` from now, or an ISO-8601 instant. */
export function parseWhen(value: string, now: Date = new Date()): Date {
  const m = /^(\d+)\s*(m|min|h|d|w)$/i.exec(value.trim());
  if (m) {
    const unit = { m: 60_000, min: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[
      m[2]!.toLowerCase() as "m" | "min" | "h" | "d" | "w"
    ];
    return new Date(now.getTime() + Number(m[1]) * unit);
  }
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`not a duration (30m, 2h, 3d, 1w) or an ISO-8601 time: ${JSON.stringify(value)}`);
  }
  return d;
}

/** Bounds of a local calendar day `yyyy-mm-dd`, as instants (23 to 25 h with DST). */
export function localDayBounds(day: string): { dayStart: Date; dayEnd: Date } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day.trim());
  if (!m) throw new Error(`--day must be yyyy-mm-dd, got ${JSON.stringify(day)}`);
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  const dayStart = new Date(y, mo, d, 0, 0, 0, 0);
  const dayEnd = new Date(y, mo, d + 1, 0, 0, 0, 0);
  if (dayStart.getMonth() !== mo || dayStart.getDate() !== d) {
    throw new Error(`--day is not a calendar date: ${JSON.stringify(day)}`);
  }
  return { dayStart, dayEnd };
}

/** When a due run starts that no other run of its job holds back: on the next tick, unless every slot it may use is taken. */
function dueText(store: TaskStore, record: TaskRecord<unknown>, runs: RunRead): string {
  try {
    if (!store.earlierRun(record.taskId, runs)) return runWaits(runs, { rows: [record] }).waiting.get(record.taskId)?.text ?? "runs on the next tick";
    return "waits for the earlier run of this task to stop, and runs at a tick after that (`tidegap status` names a run that needs you)";
  } catch (err) {
    if (err instanceof RunRegisterError) return `waits: ${err.message}`;
    throw err;
  }
}

/**
 * The one line after every write: when it runs and whether a ticker is alive.
 * A due run waits while an earlier run of its task has not stopped, or
 * another run of its job is active.
 */
function nextTickLine(store: TaskStore, record: TaskRecord<unknown>): string {
  const last = store.getMeta(LAST_TICK_META_KEY);
  const now = Date.now();
  const due = record.status === "scheduled" && Date.parse(record.scheduledFor ?? "") <= now && !(Date.parse(record.notBefore ?? "") > now);
  const runs = runRead(store);
  const active = due && record.jobId ? store.activeJobRun(record.taskId, runs) : undefined;
  const when = active
    ? `waits for ${active}, another run of job ${record.jobId} that is active, and runs at a tick after it ends`
    : due
      ? dueText(store, record, runs)
      : "runs on the next tick";
  return `${when} (last tick: ${last ?? "never recorded"})`;
}

/**
 * The lines after a write: the head, the task's status and timing, `extra`
 * (already terminal-safe), then when it runs. Shuts the scheduler down.
 */
export function writeResult(
  scheduler: Scheduler,
  dbPath: string,
  record: TaskRecord<unknown>,
  head: string,
  extra: readonly string[] = [],
): string {
  const store = new TaskStore({ dbPath });
  try {
    const fresh = store.get(record.taskId) ?? record;
    const lines = [
      safe(head),
      `status: ${safe(fresh.status)}`,
      ...(fresh.scheduledFor ? [`scheduled_for: ${safe(fresh.scheduledFor)}`] : []),
      ...(fresh.deadline ? [`deadline: ${safe(fresh.deadline)}`] : []),
      ...extra,
    ];
    if (fresh.status === "scheduled" || fresh.status === "queued") lines.push(nextTickLine(store, fresh));
    return lines.join("\n");
  } finally {
    store.close();
    scheduler.shutdown();
  }
}

/** The events that start a run or take its row off `running`, but for `completed`, after which no cancel comes. */
const RUN_MOVES: readonly TaskEvent["kind"][] = ["dispatched", "attempt_failed", "failed", "deferred", "cancelled"];

/**
 * Whether the cancel of a task stopped its run, and no tick has noted yet
 * that the stop is over (`stopped_run`). A run that ended before the cancel
 * gets no such note. `events`: all of the task, in the order of their ids.
 */
function stopNotNoted(events: readonly TaskEvent[]): boolean {
  const [before, cancel] = events.filter((e) => RUN_MOVES.includes(e.kind)).slice(-2);
  return before?.kind === "dispatched" && cancel?.details.stopped_run !== true;
}

/**
 * `tidegap queue cancel <id> [--series] [--release]`. `--series` on a run of
 * a job ends the job first, so no further run is planned, then cancels the
 * run. `--release` also frees the slot, the task and the job of a run whose
 * end cannot be proved ({@link releaseRefusal}): the user says that it has
 * ended, and nothing is signalled. Throws (exit 1) on an unknown id, and
 * when there is nothing it may release; then nothing is written.
 */
export async function runQueueCancel(
  taskId: string,
  opts: QueueWriteOptions & { series?: boolean; release?: boolean; exec?: ProbeExec } = {},
): Promise<string> {
  const dbPath = opts.db ?? defaultDbPath();
  const scheduler = actionScheduler({ ...opts, dbPath });
  let rec: TaskRecord<unknown>;
  let job: Awaited<ReturnType<typeof endJobOfTask>>;
  let run: RunEntry | undefined;
  let released = false;
  const entryNow = () => scheduler.ledger()?.runRegister().get(taskId);
  /** The checks judged `run` alone: a run that took its place meanwhile is not the one the user releases. */
  const sameRun = () => {
    // Without --release the register is not read: a cancel also works while it cannot be.
    if (!run) return;
    const now = entryNow();
    if (!now || runKey(now) !== runKey(run)) throw new Error(`queue cancel: ${taskId}: ${job ? "its job is ended, but its" : "its"} run changed during the check, so nothing is released; read \`tidegap status\` again`);
  };
  try {
    if (opts.release) {
      run = entryNow();
      const status = scheduler.ledger()?.get(taskId)?.status;
      const stopping = status === "cancelled" && stopNotNoted(scheduler.ledger()!.listTaskEventsAfter(taskId, 0));
      const refusal = run ? releaseRefusal(run, { tickRuns: tickRunning(dbPath), rowRuns: status === "running", stopping, exec: opts.exec }) : "no run of it waits for a release";
      if (refusal) throw new Error(`queue cancel: ${taskId}: ${refusal}`);
      sameRun();
    }
    job = opts.series ? await endJobOfTask(scheduler, taskId, { actor: opts.actor ?? "cli" }) : undefined;
    sameRun();
    rec = scheduler.cancelTask(taskId, { series: opts.series === true && !job });
    if (run) released = scheduler.ledger()!.endRun(taskId, runKey(run));
  } catch (err) {
    scheduler.shutdown();
    throw err;
  }
  for (const session of new Set([isWakeTask(rec) ? rec.originSessionId : undefined, job ? jobWakeSession(job) : undefined])) {
    releaseWakeMarker(scheduler.ledger(), dbPath, session);
  }
  const ended = opts.series && rec.seriesId && !job ? ` (series ${rec.seriesId} ended)` : "";
  const extra = [...(job ? [`job ${safe(job.jobId)}: ended`] : []), ...(run ? [released ? "released: its earlier run no longer holds back another run" : "not released: the run has already ended"] : [])];
  return writeResult(scheduler, dbPath, rec, `${taskId}: ${rec.status}${ended}`, extra);
}

/**
 * `tidegap queue cancel --release` without a task id: clears the list of
 * running tasks when it cannot be read ({@link RunRegisterError}), so that
 * tasks start again. The user says that no earlier task runs any more.
 * Throws, with nothing written, while a tick runs or when the list can be read.
 */
export function runQueueClearRuns(opts: { db?: string } = {}): string {
  const dbPath = opts.db ?? defaultDbPath();
  const readable = "queue cancel: the list of running tasks can be read, so --release needs the id of one task; `tidegap status` names it";
  if (!existsSync(dbPath)) throw new Error(readable);
  if (tickRunning(dbPath)) throw new Error("queue cancel: a tick runs now, so the list of running tasks is not cleared; try again when it has ended");
  const store = new TaskStore({ dbPath });
  try {
    if (!store.clearUnreadableRuns()) throw new Error(readable);
  } finally {
    store.close();
  }
  return "released: the list of running tasks is cleared, and due tasks start at the next tick";
}

/** The statuses `queue cancel --all --status` takes. */
const CANCEL_ALL_STATUSES = ["queued", "scheduled"] as const;

export interface QueueCancelAllResult {
  /** `Cancelled N of M ... tasks.` */
  rendered: string;
  /** One `<id>: <reason>` line per task the core refused to cancel. */
  refusals: string[];
  /** One `<id>: ...` line per task another process cancelled first: not counted, and not a refusal. */
  alreadyCancelled: string[];
}

/**
 * `tidegap queue cancel --all [--status queued|scheduled]`: cancel every
 * pending task of the ledger (a repeating task skips this occurrence, as a
 * plain cancel does), then release the wake markers of the sessions whose
 * wake tasks it cancelled.
 */
export async function runQueueCancelAll(
  opts: QueueWriteOptions & { status?: string } = {},
): Promise<QueueCancelAllResult> {
  const status = opts.status?.trim();
  if (status !== undefined && !(CANCEL_ALL_STATUSES as readonly string[]).includes(status)) {
    throw new UsageError(`queue cancel: --status must be ${CANCEL_ALL_STATUSES.join(" or ")}, got ${JSON.stringify(opts.status)}`);
  }
  const dbPath = opts.db ?? defaultDbPath();
  const scheduler = actionScheduler({ ...opts, dbPath });
  try {
    const targets = scheduler.listPersistedTasks({ status: status === undefined ? CANCEL_ALL_STATUSES : (status as TaskStatus) });
    const refusals: string[] = [];
    const alreadyCancelled: string[] = [];
    const sessions = new Set<string | undefined>();
    let cancelled = 0;
    for (const t of targets) {
      try {
        // Only a row still pending: one a tick claimed meanwhile runs to its end.
        const { record: rec, cancelled: changed } = scheduler.cancelIfPending(t.taskId);
        if (!changed) {
          // A row another process cancelled first is not counted by this call,
          // and is no refusal: it is cancelled, as a plain cancel of it says.
          if (rec.status === "cancelled") alreadyCancelled.push(`${safe(t.taskId)}: it is cancelled now, not by this call`);
          else refusals.push(`${safe(t.taskId)}: it is ${rec.status} now, not cancelled`);
          continue;
        }
        cancelled++;
        if (isWakeTask(rec)) sessions.add(rec.originSessionId);
      } catch (err) {
        refusals.push(`${safe(t.taskId)}: ${safe(err instanceof Error ? err.message : String(err))}`);
      }
    }
    for (const session of sessions) releaseWakeMarker(scheduler.ledger(), dbPath, session);
    return { rendered: `Cancelled ${cancelled} of ${targets.length} ${status ?? "queued or scheduled"} tasks.`, refusals, alreadyCancelled };
  } finally {
    scheduler.shutdown();
  }
}

/** `tidegap queue run-now <id>`. Throws (exit 1) when the task cannot run now. */
export async function runQueueRunNow(taskId: string, opts: QueueWriteOptions = {}): Promise<string> {
  const dbPath = opts.db ?? defaultDbPath();
  const scheduler = actionScheduler({ ...opts, dbPath });
  let rec: TaskRecord<unknown>;
  try {
    rec = scheduler.runNow(taskId);
  } catch (err) {
    scheduler.shutdown();
    throw err;
  }
  return writeResult(scheduler, dbPath, rec, `${taskId}: marked to run now`);
}

/**
 * `tidegap queue retry <id>`: a failed task, a command task included, is due
 * now and the next tick runs it, as attempt 1 of a new count. The deadline
 * does not hold it back. Throws (exit 1) when the task cannot be retried.
 */
export async function runQueueRetry(taskId: string, opts: QueueWriteOptions = {}): Promise<string> {
  const dbPath = opts.db ?? defaultDbPath();
  const scheduler = actionScheduler({ ...opts, dbPath });
  let rec: TaskRecord<unknown>;
  try {
    rec = scheduler.retryLater(taskId);
  } catch (err) {
    scheduler.shutdown();
    throw err;
  }
  return writeResult(scheduler, dbPath, rec, `${taskId}: queued for a retry`);
}

/**
 * `tidegap queue reschedule <id> (--by <when> | --at <iso> | --day <yyyy-mm-dd> | --deadline <when> | --after-limit-reset)`.
 * Exactly one target. `--day` uses this machine's time zone for the bounds.
 * `--deadline` sets a new deadline, earlier or later, and plans the task
 * again inside it; it replaces a quota-reset deadline and a pinned start.
 * `--by` is an alias of `later --until` (a duration becomes `+<dur>`) and
 * prints a one-line notice: it never moves a task earlier.
 * `--after-limit-reset` sets the earliest start to the Claude limit reset
 * (KTD5); with no limit state it refuses with the cause.
 */
export async function runQueueReschedule(
  taskId: string,
  opts: QueueWriteOptions & {
    by?: string;
    at?: string;
    day?: string;
    deadline?: string;
    afterLimitReset?: boolean;
    /** Usage read overrides (tests). */
    usage?: HostLimitsOptions;
    /** Receives the `--by` alias notice; default stderr. */
    notice?: (line: string) => void;
  } = {},
): Promise<string> {
  const given = [opts.by, opts.at, opts.day, opts.deadline, opts.afterLimitReset || undefined].filter((v) => v !== undefined);
  if (given.length !== 1) {
    throw new Error("queue reschedule: pass exactly one of --by, --at, --day, --deadline or --after-limit-reset");
  }
  if (opts.by !== undefined) {
    // `--by` used to set a deadline, which could pull a task earlier. It is
    // now `later --until`, which never moves a task before its planned start.
    const until = DURATION.test(opts.by.trim()) ? `+${opts.by.trim().replace(/^\+/, "")}` : opts.by;
    (opts.notice ?? defaultNotice)(`note: \`queue reschedule --by\` is now \`queue later ${taskId} --until ${until}\`; it never moves a task earlier.`);
    return runQueueLater(taskId, { ...opts, until });
  }
  const now = opts.now?.() ?? new Date();
  if (opts.deadline !== undefined) return runDeadline(taskId, opts.deadline, now, opts);
  let target: RescheduleTarget;
  let done = `${taskId}: rescheduled`;
  if (opts.afterLimitReset) {
    const res = await hostResetTarget({ env: readUsageEnv(), ...opts.usage, now });
    if (!res.ok) throw new Error(`queue reschedule: ${res.reason}`);
    target = { notBefore: res.target.at };
    done = `${taskId}: rescheduled after the ${windowLabel(res.target.window)} limit reset (${clockLabel(res.target.at, now)})`;
  } else if (opts.at !== undefined) target = { at: parseWhen(opts.at, now) };
  else target = localDayBounds(opts.day!);
  const dbPath = opts.db ?? defaultDbPath();
  const scheduler = actionScheduler({ ...opts, dbPath });
  let rec: TaskRecord<unknown>;
  try {
    rec = await scheduler.rescheduleTask(taskId, target);
  } catch (err) {
    scheduler.shutdown();
    throw err;
  }
  return writeResult(scheduler, dbPath, rec, done);
}

/** `queue reschedule --deadline`: the core's deadline update, earlier or later. */
async function runDeadline(taskId: string, value: string, now: Date, opts: QueueWriteOptions): Promise<string> {
  let at: Date;
  try {
    at = parseWhen(value, now);
  } catch (err) {
    throw new Error(`queue reschedule: --deadline: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!(at.getTime() > now.getTime())) throw new Error(`queue reschedule: --deadline ${JSON.stringify(value)} is not in the future`);
  const dbPath = opts.db ?? defaultDbPath();
  const scheduler = actionScheduler({ ...opts, dbPath });
  let rec: TaskRecord<unknown>;
  try {
    rec = await scheduler.updateDeadline(taskId, at, { deadlineKind: "absolute", actor: opts.actor ?? "cli" });
  } catch (err) {
    scheduler.shutdown();
    throw err;
  }
  return writeResult(scheduler, dbPath, rec, `${taskId}: deadline moved to ${at.toISOString()}`);
}

/** Most characters of a reply's text. */
const REPLY_MAX_CHARS = 32_000;
/** Most bytes `queue reply -` reads: four per character, so the character check gives the error. */
const REPLY_MAX_STDIN_BYTES = REPLY_MAX_CHARS * 4;

/** `tidegap queue reply <id> <text|-> [--by <when>]`: a child task with the history; `-` reads the text from stdin. */
export async function runQueueReply(
  taskId: string,
  textArg: string,
  opts: QueueWriteOptions & { by?: string; readStdin?: () => string } = {},
): Promise<string> {
  const text = textArg === "-" ? (opts.readStdin ?? (() => readStdinText("queue reply", "text -", REPLY_MAX_STDIN_BYTES)))() : textArg;
  if (text.trim().length === 0 || text.length > REPLY_MAX_CHARS) {
    throw new Error(`queue reply: text must be 1 to ${REPLY_MAX_CHARS} characters`);
  }
  const now = opts.now?.() ?? new Date();
  const dbPath = opts.db ?? defaultDbPath();
  const scheduler = actionScheduler({ ...opts, dbPath });
  let child: TaskRecord<unknown>;
  try {
    child = await scheduler.replyToTask(taskId, text, {
      keepOrigin: true,
      ...(opts.by !== undefined ? { deadline: parseWhen(opts.by, now) } : {}),
    });
  } catch (err) {
    scheduler.shutdown();
    throw err;
  }
  return writeResult(scheduler, dbPath, child, `reply queued as ${child.taskId} (parent ${taskId})`);
}

// eslint-disable-next-line no-console
const defaultNotice = (line: string): void => console.error(line);

const DURATION = /^\+?(\d+)\s*(m|min|h|d|w)$/i;
const UNIT_MS = { m: 60_000, min: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 } as const;
const CLOCK = /^(\d{1,2}):(\d{2})$/;

/** The `--until` forms, quoted in every parse error. */
export const LATER_UNTIL_FORMS =
  "+<dur> (+30m, +2h, +1d), tonight, tomorrow, tomorrow HH:MM, HH:MM, an ISO-8601 time, after-limit-reset";

/** `HH:MM` at local day `now + dayOffset`; null when not a valid clock time. */
function localClock(value: string, now: Date, dayOffset: number): Date | null {
  const m = CLOCK.exec(value.trim());
  if (!m) return null;
  const [h, min] = [Number(m[1]), Number(m[2])];
  if (h > 23 || min > 59) return null;
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, h, min, 0, 0);
}

/** The next local occurrence of `HH:MM` after `now` (today, else tomorrow). */
function nextClock(value: string, now: Date): Date | null {
  const today = localClock(value, now, 0);
  if (!today) return null;
  return today.getTime() > now.getTime() ? today : localClock(value, now, 1);
}

/**
 * Parse `later --until` (KTD15): `+2h` / `2h` → a delay after the planned
 * start; `tonight`, `tomorrow`, `after-limit-reset` → presets;
 * `tomorrow 9:00` and `HH:MM` (its next occurrence) → a local pin; ISO → a
 * pin. `resetAt` (`--reset-at`, `HH:MM` or ISO) goes with `after-limit-reset`.
 */
export function parseLaterUntil(value: string, now: Date, resetAt?: string): PostponeTarget {
  const v = value.trim().toLowerCase();
  const fail = (): never => {
    throw new Error(`queue later: cannot read --until ${JSON.stringify(value)}; use one of: ${LATER_UNTIL_FORMS}`);
  };
  if (resetAt !== undefined && v !== "after-limit-reset") {
    throw new Error("queue later: --reset-at goes with --until after-limit-reset or --preset after_limit_reset");
  }
  const dur = DURATION.exec(v);
  if (dur) return { delayMs: Number(dur[1]) * UNIT_MS[dur[2]!.toLowerCase() as keyof typeof UNIT_MS] };
  if (v === "tonight") return { preset: "tonight" };
  if (v === "tomorrow") return { preset: "tomorrow_morning" };
  if (v === "after-limit-reset") return withReset({ preset: "after_limit_reset" }, now, resetAt);
  const tomorrowAt = /^tomorrow\s+(\S+)$/.exec(v);
  if (tomorrowAt) return { until: localClock(tomorrowAt[1]!, now, 1) ?? fail() };
  if (CLOCK.test(v)) return { until: nextClock(v, now) ?? fail() };
  // An ISO time needs a date part; `new Date("9")` and friends are not one.
  if (!/^\d{4}-\d{2}-\d{2}/.test(v)) fail();
  const at = new Date(value.trim());
  if (Number.isNaN(at.getTime())) fail();
  return { until: at };
}

/** Attach `--reset-at` (`HH:MM`, its next occurrence, or ISO) to an after-limit-reset target. */
function withReset(target: { preset: "after_limit_reset" }, now: Date, resetAt: string | undefined): PostponeTarget {
  if (resetAt === undefined) return target;
  const at = nextClock(resetAt, now) ?? new Date(resetAt.trim());
  if (Number.isNaN(at.getTime())) {
    throw new Error(`queue later: --reset-at must be HH:MM or an ISO-8601 time, got ${JSON.stringify(resetAt)}`);
  }
  return { ...target, resetAt: at };
}

export interface QueueLaterOptions extends QueueWriteOptions {
  /** `--until`: the KTD15 CLI tokens (see {@link parseLaterUntil}). */
  until?: string;
  /** `--preset`: a core preset id. */
  preset?: string;
  /** `--delay`: minutes after the planned start. */
  delay?: string;
  /** `--reset-at`: the limit reset for `after_limit_reset`, `HH:MM` or ISO. */
  resetAt?: string;
  /** Usage read overrides for the default reset source (tests). */
  usage?: HostLimitsOptions;
}

/**
 * `tidegap queue later <id> (--until <when> | --preset <id> | --delay <min>) [--reset-at <when>]`
 * (coherence U6, R12 to R15): move a pending task so it never runs earlier
 * than its planned start, through `Scheduler.postponeTask`. "After limit
 * reset" uses `--reset-at`, else the usage module's Claude reset, else a
 * still-future reset given before.
 */
export async function runQueueLater(taskId: string, opts: QueueLaterOptions = {}): Promise<string> {
  const given = [opts.until, opts.preset, opts.delay].filter((v) => v !== undefined);
  if (given.length !== 1) throw new Error("queue later: pass exactly one of --until, --preset or --delay");
  const now = opts.now?.() ?? new Date();
  let target: PostponeTarget;
  if (opts.until !== undefined) {
    target = parseLaterUntil(opts.until, now, opts.resetAt);
  } else if (opts.preset !== undefined) {
    if (!(POSTPONE_PRESETS as readonly string[]).includes(opts.preset)) {
      throw new Error(`queue later: --preset must be one of ${POSTPONE_PRESETS.join(", ")}, got ${JSON.stringify(opts.preset)}`);
    }
    const preset = opts.preset as PostponePreset;
    if (opts.resetAt !== undefined && preset !== "after_limit_reset") {
      throw new Error("queue later: --reset-at goes with --until after-limit-reset or --preset after_limit_reset");
    }
    target = preset === "after_limit_reset" ? withReset({ preset }, now, opts.resetAt) : { preset };
  } else {
    const minutes = Number(opts.delay);
    if (!/^\d+$/.test(opts.delay!.trim()) || minutes <= 0) {
      throw new Error(`queue later: --delay must be a positive number of minutes, got ${JSON.stringify(opts.delay)}`);
    }
    if (opts.resetAt !== undefined) throw new Error("queue later: --reset-at goes with after-limit-reset");
    target = { delayMs: minutes * 60_000 };
  }
  const dbPath = opts.db ?? defaultDbPath();
  const limitReset = opts.limitReset ?? usageLimitResetSource({ env: readUsageEnv(), ...opts.usage });
  const scheduler = actionScheduler({ ...opts, dbPath, limitReset });
  let rec: TaskRecord<unknown>;
  try {
    rec = await scheduler.postponeTask(taskId, target);
  } catch (err) {
    scheduler.shutdown();
    const msg = (err as Error).message;
    if (msg.endsWith(NEEDS_RESET_TIME)) throw new Error(`${msg}; pass --reset-at <HH:MM|ISO-8601>`);
    throw err;
  }
  const notBefore = rec.notBefore ? ` (not before ${localTimeLabel(new Date(rec.notBefore), now)})` : "";
  return writeResult(scheduler, dbPath, rec, `${taskId}: moved later${notBefore}`);
}
