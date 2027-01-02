#!/usr/bin/env node
/**
 * tidegap-mcp — Model Context Protocol server for carbon-aware AI task scheduling.
 *
 * Exposes twelve tools to any MCP-compatible agent (Claude Desktop,
 * Claude Code, OpenClaw, Cursor, custom MCP clients):
 *
 *   - get_grid_forecast(region, hours?) → forecasted carbon intensity
 *   - recommend_window(deadline, region, ...) → planning-only window pick
 *   - schedule_task(prompt, deadline, ...) → enqueue (or dry-run preview)
 *   - check_queue_status(task_id?) → status / receipts
 *   - cancel_task / cancel_all / expedite_task / update_deadline / retry_task
 *   - reply_task(task_id, text, deadline?) → continue a completed task
 *
 * The initialize answer carries `SERVER_INSTRUCTIONS`: what one task is,
 * when it runs and how its result comes back, for hosts that put server
 * instructions in the model's context before it reads any tool text.
 *
 * The server reads `TIDEGAP_ELECTRICITY_MAPS_API_KEY` from the environment; if
 * absent, it transparently falls back to a deterministic mock grid feed so
 * the whole stack still runs end-to-end.
 *
 * This module is import-safe: nothing connects to stdio (and no scheduler
 * or SQLite store is constructed) unless the file is executed directly.
 * Tests import `createEbbServer` / `TOOL_DEFINITIONS` and exercise the
 * real handlers over an in-memory transport.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  AnthropicAdapter,
  assessReadiness,
  buildDefaultGridFeed,
  checkRequestedRegion,
  claudeCodeToolsError,
  commandJobRefusal,
  createJob,
  endJobOfTask,
  isJobRepeat,
  jobWakeArgs,
  jobWakeSession,
  isWakeTask,
  releaseWakeMarker,
  jobEndsText,
  JOB_ONLY_PARAMS,
  jobParamsRefusal,
  jobToolsFor,
  jobToolView,
  jobUnsupportedRefusal,
  llmTimeoutArg,
  retryCapsArgs,
  BATCH_LLM_TIMEOUT_NOTE,
  mayRunAsBatch,
  formatDuration,
  runLimitDefinition,
  listJobs,
  scheduleJobInput,
  noRunWaits,
  LAST_TICK_META_KEY,
  RUN_REGISTER_META_KEY,
  runRead,
  runWaitFields,
  runWaits,
  type RunWaits,
  NEEDS_RESET_TIME,
  deadlineKindLabel,
  DEFAULT_CLAUDE_CODE_TOOLS,
  DEFAULT_MODEL_BY_PROVIDER,
  GeminiAdapter,
  loadQuotaResetConfig,
  OllamaAdapter,
  OpenAIAdapter,
  localTimeLabel,
  paramOptionalForHost,
  pendingProvidersFromStore,
  readTickRunners,
  TICK_RUNNERS_META_KEY,
  runnersFromSnapshot,
  snapshotIsFresh,
  TaskStore,
  paramsForHost,
  loadCarbonBudgetConfig,
  recommendWindow,
  regionSettingReader,
  resolveQuotaDeadline,
  resolveQuotaProvider,
  resolveRegion,
  resolveTidegapHome,
  resumeCommand,
  Scheduler,
  stripControlChars,
  formatTaskEvent,
  forkCommand,
  freshReasonText,
  latestResultFile,
  profileTools,
  resultFileText,
  attemptLines,
  retryPolicyText,
  runLimitsText,
  runSessionSummary,
  taskWorkShape,
  wakeShapeText,
  taskProvider,
  taskPrompt,
  TOKEN_COUNTS_PARTIAL_TEXT,
  TOKEN_COUNTS_TYPICAL_TEXT,
  toolsForHost,
  writeWakeMarker,
  isDefaultLedger,
  isLedgerBusy,
  JobLeftInLedgerError,
  defaultLedgerShown,
  type CanonicalToolDef,
  type ToolAnnotations,
  type CarbonBudgetConfig,
  type CarbonBudgetStatus,
  type HandoffProfile,
  type HandoffSpec,
  type JobRepeat,
  type JobToolView,
  type RegionResolution,
  type PostponePreset,
  type PostponeTarget,
  type ProviderCallSpec,
  type DurationValue,
  type ProviderName,
  type QuotaResetConfig,
  type Readiness,
  type RepeatRule,
  type TaskEvent,
  type TaskRecord,
  type TaskRunLimitsView,
  type TaskStatus,
  type TickAdapters,
  type ToolParam,
  boundedTaskList,
} from "@tidegap/core";
import { z } from "zod";

import {
  clockLabel,
  hostResetTarget,
  readUsageDocument,
  usageLimitResetSource,
  windowLabel,
  type UsageDocumentOptions,
} from "@tidegap/cli/usage";
import {
  describeRunsIn,
  effectiveTools,
  findAncestorPid,
  isClaudeOrigin,
  planRun,
  jobWakeNotArmedLine,
  psStartTime,
  readCapture,
  resumeSettings,
  wakeNotArmedLine,
  type NoHooks,
  type SessionFs,
} from "@tidegap/cli/session";
import { fetchGridSource, formatForecast, formatGridSourceLine, formatRecommendation, routingBlockPayload } from "@tidegap/cli/forecast";
// Re-exported: these were part of this module's exports before they moved to the CLI package.
export { formatForecast, formatRecommendation, routingBlockPayload } from "@tidegap/cli/forecast";
import { readEnvCredentials, readOriginEnv, readUsageEnv, type ProviderCredentials } from "./env.js";
import { resolveOrigin, type OriginSources, type ResolvedOrigin } from "./origin.js";

/** The grid-feed interface is not re-exported by @tidegap/core's index;
 *  derive it structurally from the factory we already import. */
type GridFeed = ReturnType<typeof buildDefaultGridFeed>;

/**
 * Server version — read from this package's own package.json at runtime so
 * lockstep version bumps can never drift the advertised version. Sole
 * source of truth for both the MCP `serverInfo` field and the stderr
 * ready banner.
 */
const requireFromHere = createRequire(import.meta.url);
export const SERVER_VERSION: string = (
  requireFromHere("../package.json") as { version: string }
).version;

/**
 * The server instructions of the initialize answer: the task model in at
 * most 1,000 characters. They name only MCP tools and MCP parameters.
 */
/** The built-in retry policy, read from the run-limits registry. */
const RETRIES_DEFAULT = String(runLimitDefinition("retries").defaults.command);
const RETRY_DELAY_DEFAULT = formatDuration(runLimitDefinition("retry_delay").defaults.command!);

export const SERVER_INSTRUCTIONS =
  "Tidegap is a queue for work that can wait. One task is one run of one runner: a model API call, a claude-code run (claude -p) or a shell command the user queued; Tidegap never starts more than one per task, so several jobs are several tasks. " +
  "The tick daemon (`tidegap tick`) runs each task at the cleanest grid hour between its earliest start (not_before) and its deadline, from a 72-hour forecast: not_before is a bound, not a run time. " +
  "Long deadlines may use the provider Batch API; every task gets a signed carbon receipt. " +
  `A failed run retries by its retries (default ${RETRIES_DEFAULT}, first after ${RETRY_DELAY_DEFAULT}); only the final outcome notifies. ` +
  "Recurring work is schedule_task with repeat, not cron. " +
  "Nothing is pushed over MCP: read a result with check_queue_status, or ask for a file with result_path or output_path. " +
  "In Claude Code with the Tidegap plugin, the next prompt carries a notice when a task finishes, and wake_session wakes an idle session. " +
  "Preview a run time with recommend_window.";

/**
 * Resolve where the scheduler should store its persistent queue. v0.7.1
 * makes persistence the default — without it, every MCP server restart
 * dropped the entire queue (one of the loudest UX bugs reported). The
 * order:
 *
 *   1. `TIDEGAP_DB_PATH` env var if set (explicit path, used unchanged).
 *   2. `~/.tidegap/queue.db` otherwise. Parent directory is created if
 *      missing so the first call doesn't crash with ENOENT.
 *
 * To opt out of persistence and use the old in-memory mode, set
 * `TIDEGAP_DB_PATH=:memory:` — the SQLite driver treats that as an ephemeral
 * database. Mostly useful for tests.
 *
 * If the parent directory cannot be created, we genuinely fall back to
 * in-memory mode (dbPath: undefined → the Scheduler constructs no store)
 * instead of crashing on first use of a dead path; the caller surfaces
 * `fallbackNote` in the ready banner so the operator knows persistence is
 * off.
 */
export function resolveStartupDb(explicit = readEnvCredentials().dbPath): {
  dbPath: string | undefined;
  fallbackNote?: string;
} {
  const requested = explicit ?? join(resolveTidegapHome(), "queue.db");
  if (requested === ":memory:") return { dbPath: ":memory:" };
  try {
    mkdirSync(dirname(requested), { recursive: true });
    return { dbPath: requested };
  } catch (err) {
    return {
      dbPath: undefined,
      fallbackNote:
        `could not create ${dirname(requested)} ` +
        `(${err instanceof Error ? err.message : String(err)})`,
    };
  }
}

/**
 * Build the dispatch adapters from host-supplied credentials.
 *
 * `@tidegap/core` no longer reads the environment, so the MCP server (the host)
 * reads it once via `readEnvCredentials()` and injects the values here. The
 * registration rules are unchanged: an adapter appears exactly when its
 * credential is present, Gemini prefers GEMINI_API_KEY over GOOGLE_API_KEY,
 * and Ollama is an explicit OLLAMA_HOST opt-in.
 */
export function buildAdapters(
  creds: ProviderCredentials = readEnvCredentials(),
): TickAdapters {
  const out: TickAdapters = {};
  if (creds.anthropicApiKey) {
    out.anthropic = new AnthropicAdapter({ apiKey: creds.anthropicApiKey });
  }
  if (creds.openaiApiKey) {
    out.openai = new OpenAIAdapter({ apiKey: creds.openaiApiKey });
  }
  // Gemini reads GEMINI_API_KEY, falling back to GOOGLE_API_KEY (resolved in
  // readEnvCredentials, so `geminiApiKey` here is already the winner).
  if (creds.geminiApiKey) {
    out.gemini = new GeminiAdapter({ apiKey: creds.geminiApiKey });
  }
  // Ollama is local + keyless: register it only when OLLAMA_HOST is set, an
  // explicit opt-in that a local server is being run. (The adapter still
  // defaults to http://localhost:11434 when constructed.)
  if (creds.ollamaHost) out.ollama = new OllamaAdapter({ host: creds.ollamaHost });
  return out;
}

// ─── Tool input schemas (derived from @tidegap/core's canonical surface) ─────
//
// The tool surface — names, descriptions, parameter sets, requiredness — is
// the single source of truth shared with the OpenClaw plugin
// (`@tidegap/core`'s tool-surface module, audit §2.2). Here we render each
// tool's neutral parameter descriptors into the zod validators the MCP server
// both parses incoming arguments with AND advertises (via z.toJSONSchema).
//
// The MCP renderer is the STRICT one: it applies every facet the descriptor
// carries (date-time format, string min-length, integer bounds, positivity).
// Since zod 4, date-times must be RFC 3339: seconds required, offset `Z` or
// `+HH:MM` (no `+HHMM`). (Audit §1.9: the
// previous hand-written JSON schema for schedule_task silently omitted 5
// implemented parameters — deriving the schema forecloses that class of drift.)

/** Render one neutral parameter descriptor into its MCP zod validator. */
function buildZodField(param: ToolParam): z.ZodTypeAny {
  let base: z.ZodTypeAny;
  switch (param.kind) {
    case "string": {
      let s = z.string();
      if (param.minLength !== undefined) s = s.min(param.minLength);
      if (param.format === "date-time") s = s.datetime({ offset: true });
      base = s;
      break;
    }
    case "number": {
      let n = z.number();
      if (param.integer) n = n.int();
      if (param.min !== undefined) n = n.min(param.min);
      if (param.max !== undefined) n = n.max(param.max);
      if (param.positive) n = n.positive();
      base = n;
      break;
    }
    case "boolean":
      base = z.boolean();
      break;
    case "enum":
      base = z.enum(param.values as [string, ...string[]]);
      break;
    case "array":
      base =
        param.itemKind === "enum"
          ? z.array(z.enum(param.values as [string, ...string[]]))
          : z.array(z.string());
      break;
    case "object": {
      const shape: Record<string, z.ZodTypeAny> = {};
      for (const sub of param.properties ?? []) {
        shape[sub.name] = buildZodField(sub);
      }
      base = z.object(shape);
      break;
    }
  }
  base = base.describe(param.description);
  return paramOptionalForHost(param, "mcp") ? base.optional() : base;
}

/** Render a canonical tool's MCP parameters into a zod object validator. */
function buildMcpSchema(def: CanonicalToolDef): z.ZodObject<z.ZodRawShape> {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const param of paramsForHost(def, "mcp")) {
    shape[param.name] = buildZodField(param);
  }
  return z.object(shape);
}

/** One advertised MCP tool: name + description + the zod validator that is
 *  also used to parse incoming arguments. Derived from the shared surface. */
export interface ToolDefinition {
  name: string;
  description: string;
  annotations?: ToolAnnotations;
  schema: z.ZodObject<z.ZodRawShape>;
}

export const TOOL_DEFINITIONS: ReadonlyArray<ToolDefinition> = toolsForHost(
  "mcp",
).map((def) => ({
  name: def.name,
  description: def.description,
  ...(def.annotations ? { annotations: def.annotations } : {}),
  schema: buildMcpSchema(def),
}));

/** The zod validator for a tool, by name. */
const SCHEMA_BY_NAME: ReadonlyMap<string, z.ZodObject<z.ZodRawShape>> = new Map(
  TOOL_DEFINITIONS.map((d) => [d.name, d.schema]),
);

function schemaOf(name: string): z.ZodObject<z.ZodRawShape> {
  const schema = SCHEMA_BY_NAME.get(name);
  if (!schema) throw new Error(`no MCP schema for tool: ${name}`);
  return schema;
}

/**
 * Convert a zod object validator into the JSON schema advertised over MCP.
 * Draft-07, refs inlined (MCP clients don't resolve refs), objects closed
 * with `additionalProperties: false`, and date-times advertised by `format`
 * alone (zod 4 also emits its validation regex as `pattern`). The `$schema`
 * marker is stripped because the MCP spec carries its own envelope.
 */
export function toInputSchema(
  schema: z.ZodTypeAny,
): { type: "object"; [k: string]: unknown } {
  const json = z.toJSONSchema(schema, {
    target: "draft-7",
    io: "output",
    reused: "inline",
    override: ({ jsonSchema }) => {
      if (jsonSchema.format === "date-time") delete jsonSchema.pattern;
    },
  }) as Record<string, unknown>;
  delete json.$schema;
  return json as { type: "object"; [k: string]: unknown };
}

/** The exact tool list served to ListTools clients. */
export function buildToolList(): Array<{
  name: string;
  description: string;
  inputSchema: { type: "object"; [k: string]: unknown };
  annotations?: ToolAnnotations;
}> {
  return TOOL_DEFINITIONS.map((def) => ({
    name: def.name,
    description: def.description,
    inputSchema: toInputSchema(def.schema),
    ...(def.annotations ? { annotations: def.annotations } : {}),
  }));
}

/**
 * Every task this scheduler knows about: the persisted ledger (survives
 * MCP-host restarts — audit §0.10) plus any in-memory-only tasks (present
 * only when the scheduler runs without a store). Persisted rows win on id
 * collision.
 */
function listKnownTasks(scheduler: Scheduler): TaskRecord<unknown>[] {
  const persisted = scheduler.listPersistedTasks();
  const ids = new Set(persisted.map((t) => t.taskId));
  const memoryOnly = scheduler.listTasks().filter((t) => !ids.has(t.taskId));
  return [...persisted, ...memoryOnly];
}

/** The in-memory tasks the ledger does not hold (all of them without a ledger). */
function memoryOnlyTasks(scheduler: Scheduler, keep: (t: TaskRecord<unknown>) => boolean = () => true): TaskRecord<unknown>[] {
  return scheduler.listTasks().filter((t) => keep(t) && !scheduler.loadPersistedTask(t.taskId));
}

/** A task's children, in the order {@link listKnownTasks} lists them, read through the parent index. */
function knownChildren(scheduler: Scheduler, taskId: string): string[] {
  const persisted = scheduler.listPersistedTasks({ parentTaskId: taskId });
  return [...persisted, ...memoryOnlyTasks(scheduler, (t) => t.parentTaskId === taskId)].map((t) => t.taskId);
}

/**
 * The tasks the summary lists: every task with `all` or without a ledger;
 * otherwise every open task and the newest finished ones, with the counts
 * of every task and how many finished ones were left out.
 */
function summaryTasks(
  scheduler: Scheduler,
  all: boolean,
): { tasks: TaskRecord<unknown>[]; counts?: Partial<Record<TaskStatus, number>>; omitted: number } {
  const store = scheduler.ledger();
  if (all || !store) return { tasks: listKnownTasks(scheduler), omitted: 0 };
  const bounded = boundedTaskList(store);
  const tasks = [...bounded.rows, ...memoryOnlyTasks(scheduler)];
  if (bounded.omitted === 0) return { tasks, omitted: 0 };
  const counts = { ...bounded.counts };
  for (const t of tasks.slice(bounded.rows.length)) counts[t.status] = (counts[t.status] ?? 0) + 1;
  return { tasks, counts, omitted: bounded.omitted };
}

/**
 * Tick interval the MCP server assumes. It cannot see the daemon unit
 * (KTD2: ledger only), so it uses the daemon's 300 s: a tick a few minutes
 * old is never reported as "no tick daemon" (R2: problems only on evidence).
 */
const LEDGER_TICK_INTERVAL_S = 300;

/**
 * Readiness from the ledger only (coherence KTD2): the last tick, the
 * tick's runner snapshot while fresh, and the pending tasks. The daemon is
 * "unknown" here, so a ledger nobody ticked reads as "no tick daemon".
 */
export function ledgerReadiness(
  scheduler: Scheduler,
  store: Pick<TaskStore, "getMeta"> | undefined,
  now: Date = new Date(),
): Readiness {
  const ledger = scheduler.ledger();
  const runs = ledger && runRead(ledger);
  // The server's own store: the facts of the tick and the live runs in one statement.
  const meta = ledger && ledger === store ? ledger.changeCountAndMeta([TICK_RUNNERS_META_KEY, LAST_TICK_META_KEY, RUN_REGISTER_META_KEY]).meta : undefined;
  if (meta) runs?.adopt(meta.get(RUN_REGISTER_META_KEY));
  const facts = meta ? { getMeta: (key: string) => meta.get(key) } : store;
  const snapshot = facts ? readTickRunners(facts) : null;
  const pendingByProvider = ledger?.pendingProviderCounts() ?? {};
  // Core picks the pending statuses; only tasks of the status it asks for are looked up in the ledger.
  const extra = pendingProvidersFromStore({ list: ({ status }) => memoryOnlyTasks(scheduler, (t) => t.status === status) });
  for (const [provider, n] of Object.entries(extra)) pendingByProvider[provider] = (pendingByProvider[provider] ?? 0) + n;
  return assessReadiness({
    daemon: "unknown",
    lastTickAt: (meta ? meta.get(LAST_TICK_META_KEY) : scheduler.lastTickAt()) ?? null,
    tickIntervalS: LEDGER_TICK_INTERVAL_S,
    runners:
      snapshot && snapshotIsFresh(snapshot, now, LEDGER_TICK_INTERVAL_S) ? runnersFromSnapshot(snapshot) : null,
    pendingByProvider,
    waits: runs ? runWaits(runs, { now }) : noRunWaits(),
    now,
  });
}

/** The run slots and the waits of the ledger; none without one. */
function waitsOf(scheduler: Scheduler): RunWaits {
  const ledger = scheduler.ledger();
  return ledger ? runWaits(ledger) : noRunWaits();
}

/**
 * The closing line of a schedule reply (R6): the readiness sentence when
 * tasks will not run, else when this one runs.
 */
export function readinessReplyLine(readiness: Readiness, record: TaskRecord<unknown>, now: Date = new Date()): string {
  if (!readiness.ready) return readiness.line ?? "Tasks will not run.";
  const at = record.scheduledFor ? new Date(record.scheduledFor) : undefined;
  return at && at.getTime() > now.getTime()
    ? `Runs at ${localTimeLabel(at, now)} local.`
    : readiness.slots && readiness.slots.in_use >= readiness.slots.total
      ? `Runs at a tick after a run slot is free (${readiness.slots.in_use} of ${readiness.slots.total} in use).`
      : "Runs on the next tick.";
}

export interface EbbServerDeps {
  /** Grid feed. Defaults to buildDefaultGridFeed() (live feeds when keys
   *  are configured, deterministic mock otherwise). */
  feed?: GridFeed;
  /** Pre-built scheduler (tests). When set, `dbPath` is not used to
   *  construct one. */
  scheduler?: Scheduler;
  /** SQLite ledger path. undefined → pure in-memory scheduler (no store);
   *  ":memory:" → ephemeral SQLite store. */
  dbPath?: string;
  /** Host default region (tests); stands in for `TIDEGAP_DEFAULT_REGION`. */
  defaultRegion?: string;
  /** Region setting file (tests). Defaults to `~/.tidegap/config`, re-read when it changes. */
  regionSettingPath?: string;
  /** IANA time zone for the region guess (tests). Defaults to the host's. */
  timeZone?: string;
  /** Receives the ignored-region-setting warning (tests). Defaults to stderr. */
  warn?: (message: string) => void;
  /** Anthropic default model; other providers use DEFAULT_MODEL_BY_PROVIDER. */
  defaultModel?: string;
  /** Aggregate carbon-budget config (tests). Defaults to `loadCarbonBudgetConfig()`. */
  carbonBudget?: CarbonBudgetConfig;
  /**
   * Quota-reset config path (tests). Defaults to `~/.tidegap/config`. Read on
   * each quota-aware call so config edits apply without a restart.
   */
  quotaConfigPath?: string;
  /** Usage read overrides (tests): cache path, config path, env, fetch, log home. */
  usage?: UsageDocumentOptions;
  /** Origin capture overrides (tests): env, ancestor pid, capture reader, cwd. */
  origin?: Partial<OriginSources>;
  /** File access of the `runs_in:` preview (tests). */
  sessionFs?: SessionFs;
}

/** True under a test runner: no test walks the real process tree. */
function underTest(): boolean {
  return process.env.VITEST !== undefined || process.env.NODE_ENV === "test";
}

/**
 * The origin sources of this process; the ancestor `claude` and its start
 * time are looked up once (this server ends with that process, so neither
 * changes; a `ps` per tool call would).
 */
function originSources(over: Partial<OriginSources> = {}): OriginSources {
  const env = over.env ?? readOriginEnv();
  let pid: number | undefined | null = null;
  const starts = new Map<number, number>();
  const startedAt = (p: number): number | undefined => {
    const known = starts.get(p) ?? psStartTime(p);
    if (known !== undefined) starts.set(p, known);
    return known;
  };
  return {
    env,
    claudePid:
      over.claudePid ??
      (() => {
        if (pid !== null) return pid;
        const found = underTest() ? undefined : findAncestorPid("claude");
        // Under Claude Code a failed lookup (a slow `ps`) is tried again next call.
        if (found !== undefined || !env.claudeCode) pid = found;
        return found;
      }),
    readCapture: over.readCapture ?? ((p) => readCapture(p, undefined, startedAt)),
    fallbackCwd: over.fallbackCwd ?? (() => originCwd()),
  };
}

/**
 * The `runs_in:` reply line (R10): where the task is expected to run, by the
 * same rule the claude-code adapter applies at the clean hour (KTD8).
 */
function runsInLine(
  provider: ProviderName,
  origin: ResolvedOrigin,
  tools: string[] | undefined,
  sources: OriginSources,
  fs: SessionFs | undefined,
  cwd?: string,
): string {
  const settings = resumeSettings({
    resume: sources.env.resume,
    maxTokens: sources.env.resumeMaxTokens,
    claudeConfigDir: sources.env.claudeConfigDir,
  });
  const runTools = effectiveTools(tools, origin.run, DEFAULT_CLAUDE_CODE_TOOLS);
  const warning = origin.warning ? `warning: ${origin.warning}\n` : "";
  if (provider === "claude-code" && cwd !== undefined && cwd !== origin.run?.cwd) {
    // A handed-off folder that is not the session's: a fresh run there.
    const why = isClaudeOrigin(origin.run) ? freshReasonText("other-cwd") : freshReasonText("no-origin");
    return `runs_in: a fresh session in ${cwd} (${why})\n${warning}`;
  }
  const plan = planRun({ provider, origin: origin.run, tools: runTools, settings, ...(fs ? { fs } : {}) });
  return `runs_in: ${describeRunsIn(plan, origin.run, runTools, settings)}\n${warning}`;
}

/**
 * The refusal of `expedite_task` / `retry_task` for a `claude-code` task:
 * this server has no Claude Code adapter, so the task stays as it is and
 * the reply names the CLI command that runs it. Undefined for other tasks.
 */
function claudeCodeRefusal(scheduler: Scheduler, taskId: string, tool: string) {
  const record = scheduler.getTask(taskId);
  if (!record || taskProvider(record) !== "claude-code") return undefined;
  return {
    content: [
      {
        type: "text" as const,
        text:
          `${tool} rejected: task ${taskId} runs through Claude Code, which only \`tidegap tick\` can start. ` +
          `Run \`tidegap queue run-now ${taskId}\` to run it on the next tick.`,
      },
    ],
    isError: true,
  };
}

/**
 * The working directory to record as a task's origin: the host's project
 * directory (MCP hosts launch servers from the workspace). `/` and the home
 * directory carry no information, so they are not stored.
 */
export function originCwd(cwd: string = process.cwd()): string | undefined {
  return cwd === "/" || cwd === homedir() ? undefined : cwd;
}

/**
 * Build the real tidegap-mcp Server with all nine tool handlers registered.
 * Extracted from main() so tests can drive the actual handlers over an
 * InMemoryTransport instead of re-implementing a stub.
 */
export function createEbbServer(deps: EbbServerDeps = {}): {
  server: Server;
  scheduler: Scheduler;
  feed: GridFeed;
  dbPath: string | undefined;
  /** The default region now: resolved on each call (KTD11). */
  resolveDefaultRegion: () => RegionResolution;
  defaultModel: string;
} {
  // The MCP server is the HOST: it reads its environment here, once, and
  // injects the values into the environment-pure core library.
  const env = readEnvCredentials();
  const feed = deps.feed ?? buildDefaultGridFeed(env.grid);
  // Default region, resolved per call so a stored setting applies without a
  // restart: TIDEGAP_DEFAULT_REGION > ~/.tidegap/config setting > time-zone
  // guess > GB. A tool argument beats all of them (regionFor below).
  const settingPath = deps.regionSettingPath;
  const readRegionSetting = regionSettingReader({
    ...(settingPath !== undefined ? { path: () => settingPath } : {}),
    // eslint-disable-next-line no-console
    warn: deps.warn ?? ((m) => console.error(`[tidegap-mcp] ${m}`)),
  });
  const configuredRegion = deps.defaultRegion ?? env.defaultRegion;
  const resolveDefaultRegion = (): RegionResolution =>
    resolveRegion({
      configured: { value: configuredRegion, source: "env" },
      setting: readRegionSetting(),
      ...("timeZone" in deps ? { timeZone: deps.timeZone } : {}),
    });
  // A tool argument must be a catalog zone, or a zone a configured key gives
  // a live feed (Electricity Maps: any zone; ENTSO-E: IT).
  const regionFor = (requested: string | undefined): RegionResolution => {
    if (!requested?.trim()) return resolveDefaultRegion();
    const checked = checkRequestedRegion(requested, env.grid);
    if ("error" in checked) throw new Error(checked.error);
    return checked;
  };
  // Anthropic default: injected > TIDEGAP_DEFAULT_MODEL > the shared map. Other
  // providers always take their own entry, so a task never carries another
  // vendor's model id (TIDEGAP_DEFAULT_MODEL is an Anthropic override only).
  const defaultModel =
    deps.defaultModel ??
    env.defaultModel ??
    DEFAULT_MODEL_BY_PROVIDER.anthropic;
  const defaultModelFor = (provider: ProviderName): string =>
    provider === "anthropic" ? defaultModel : DEFAULT_MODEL_BY_PROVIDER[provider];
  const dbPath = deps.dbPath;
  // Aggregate carbon-budget config (ROADMAP item 4): loaded so
  // check_queue_status can render a budget block. The MCP server does not
  // tick, so no onCarbonAlert hook is wired here — alerts fire from the
  // tickers (tidegap tick / the OpenClaw plugin). Display-only.
  const carbonBudget: CarbonBudgetConfig | undefined =
    deps.carbonBudget ?? loadCarbonBudgetConfig({ env: env.carbonBudget });
  const loadQuota = (): QuotaResetConfig =>
    loadQuotaResetConfig(
      deps.quotaConfigPath !== undefined ? { path: deps.quotaConfigPath } : {},
    );
  // The server keeps the store handle so readiness can read ledger meta
  // (the tick's runner snapshot); the scheduler owns and closes it.
  const store = deps.scheduler === undefined && dbPath ? new TaskStore({ dbPath }) : undefined;
  const scheduler =
    deps.scheduler ??
    new Scheduler({
      actor: "agent:mcp",
      feed,
      defaultRegion: () => resolveDefaultRegion().region,
      // cancel_task skips a series occurrence, which rolls a quota_reset
      // series to the label's next reset (ui v2).
      quotaConfig: loadQuota,
      // postpone_task after_limit_reset reads this machine's Claude limits.
      limitReset: usageLimitResetSource({ env: readUsageEnv(), ...deps.usage }),
      ...(store ? { store } : {}),
      ...(carbonBudget ? { carbonBudget } : {}),
    });
  const persistedAt =
    dbPath === undefined || dbPath === ":memory:" ? "(in-memory)" : dbPath;
  const origins = originSources(deps.origin);

  /**
   * schedule_task with a job repeat (KTD16): create a prompt job whose runs
   * start fresh in the session's project directory with read-only tools
   * (KD8). Per-task options a job cannot keep are refused by name.
   */
  const scheduleJob = async (
    parsed: {
      prompt: string;
      title?: string;
      deadline?: string;
      provider?: ProviderName;
      model?: string;
      tools?: string[];
      every_hours?: number;
      days?: string[];
      window?: string;
      time_zone?: string;
      until?: string;
      count?: number;
      origin_session_id?: string;
      dispatch?: boolean;
      wake_session?: boolean;
      wake_match?: string;
    } & Record<string, unknown>,
    repeat: JobRepeat,
    caps: { llmTimeoutMs?: DurationValue; retries?: number; retryDelayMs?: number },
  ) => {
    const unsupportedError = jobUnsupportedRefusal(parsed);
    if (unsupportedError) throw new Error(unsupportedError);
    const wakeRule = jobWakeArgs(parsed);
    if (wakeRule) {
      const ledgerError = wakeLedgerError(dbPath, wakeRule.on === "match" ? "wake_match" : "wake_session");
      if (ledgerError) throw new Error(ledgerError);
    }
    const origin = resolveOrigin(parsed.origin_session_id, origins);
    const provider: ProviderName =
      parsed.provider ?? (origin.spec?.agent === "claude-code" ? "claude-code" : "anthropic");
    // A job never forks the session: claude-code runs get the read-only file
    // tools in the project directory by default, else the web tools.
    const tools =
      provider !== "claude-code"
        ? "none"
        : parsed.tools !== undefined
          ? jobToolsFor(parsed.tools)
          : origin.cwd
            ? "files"
            : "web";
    const model = parsed.model ?? defaultModelFor(provider);
    const job = await createJob(
      scheduler,
      scheduleJobInput({
        prompt: parsed.prompt,
        title: parsed.title,
        repeat,
        everyHours: parsed.every_hours,
        days: parsed.days,
        window: parsed.window,
        timeZone: parsed.time_zone,
        deadline: parsed.deadline,
        until: parsed.until,
        count: parsed.count,
        provider,
        model,
        tools,
        cwd: origin.cwd,
        ...caps,
        ...(wakeRule ? { wake: { ...wakeRule, sessionId: origin.sessionId, agent: origin.spec?.agent } } : {}),
        host: "mcp",
      }),
      { actor: "agent:mcp" },
    );
    const wakeSession = jobWakeSession(job);
    const noHooks = wakeSession && origin.hooks && origin.hooks !== "on" ? jobWakeNotArmedLine(origin.hooks) : undefined;
    // Without the hooks the rule's own line would promise a wake: the not-armed line takes its place.
    const wakeLine = wakeSession ? `${noHooks ?? `wake: ${jobWakeText(job)}`}\n${wakeMarkerLine(wakeSession)}` : "";
    const view = jobToolView(scheduler, job);
    const first = view.nextTaskId ? scheduler.loadPersistedTask(view.nextTaskId) : undefined;
    const now = new Date();
    const planned = first?.scheduledFor ? new Date(first.scheduledFor) : undefined;
    const carbon = first?.estimatedCarbonGCo2;
    const firstLine = planned
      ? `First run planned ${clockLabel(planned, now)} (${first!.region}${carbon !== undefined ? ` ${carbon} g` : ""}).`
      : `First run not planned yet; the next tick plans it.`;
    const gridSource = first ? await fetchGridSource(feed, first.region) : undefined;
    const ends = jobEndsText(job);
    return {
      content: [
        {
          type: "text" as const,
          text:
            `Job ${job.jobId} created: ${view.guarantee}${ends ? `; ${ends}` : ""}. ${firstLine} ` +
            `End it with cancel_task series=true on any of its runs.\n` +
            `job_id: ${job.jobId}\n` +
            `title: ${stripControlChars(job.title)}\n` +
            `repeat: ${repeat}\n` +
            `guarantee: ${view.guarantee}\n` +
            `time_zone: ${job.timeZone}\n` +
            (ends ? `ends: ${ends.replace(/^ends /, "")}\n` : "") +
            (view.nextTaskId ? `first_task_id: ${view.nextTaskId}\n` : "") +
            `provider: ${provider}\n` +
            `model: ${model}\n` +
            `tools: ${tools}\n` +
            `runs_in: a fresh run each time${origin.cwd ? ` in ${origin.cwd}` : ""}, never a copy of this session\n` +
            wakeLine +
            (first
              ? `region: ${first.region}\n` +
                `scheduled_for: ${first.scheduledFor ?? "(unplanned)"}\n` +
                `deadline: ${first.deadline}\n` +
                `estimated_carbon_g_co2: ${carbon ?? "(not scored)"}\n`
              : "") +
            (gridSource ? `${formatGridSourceLine(gridSource)}\n` : "") +
            `persisted_to: ${persistedAt}\n` +
            (first ? `\n${readinessReplyLine(ledgerReadiness(scheduler, store), first)}` : ""),
        },
      ],
    };
  };

  const server = new Server(
    { name: "tidegap", version: SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: buildToolList(),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = req.params.arguments ?? {};

    try {
      if (name === "get_grid_forecast") {
        const parsed = schemaOf("get_grid_forecast").parse(args) as {
          region: string;
          hours?: number;
        };
        const hours = parsed.hours ?? 24;
        let region: string;
        try {
          region = regionFor(parsed.region).region;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { content: [{ type: "text", text: `get_grid_forecast rejected: ${msg}` }], isError: true };
        }
        const forecast = await feed.fetchForecast(region, hours);
        return {
          content: [
            {
              type: "text",
              text: formatForecast(forecast),
            },
          ],
        };
      }

      if (name === "recommend_window") {
        const parsed = schemaOf("recommend_window").parse(args) as {
          deadline: string;
          region: string;
          carbon_budget_g?: number;
          model?: string;
          candidates?: string[];
          route_weights?: { carbon?: number; cost?: number; latency?: number };
        };
        try {
          const result = await recommendWindow(
            {
              deadline: parsed.deadline,
              region: regionFor(parsed.region).region,
              carbonBudgetG: parsed.carbon_budget_g,
              model: parsed.model,
              candidates: parsed.candidates,
              routeWeights: parsed.route_weights,
            },
            { feed },
          );
          return {
            content: [
              { type: "text", text: formatRecommendation(result) },
            ],
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            content: [
              { type: "text", text: `recommend_window rejected: ${msg}` },
            ],
            isError: true,
          };
        }
      }

      if (name === "schedule_task") {
        // The schema drops unknown keys, so a shell-like argument is checked
        // on the raw arguments (KD10: agents create prompt jobs only).
        const commandRefusal = commandJobRefusal(args);
        if (commandRefusal) {
          return { content: [{ type: "text", text: `schedule_task rejected: ${commandRefusal}` }], isError: true };
        }
        const parsed = schemaOf("schedule_task").parse(args) as {
          prompt: string;
          deadline?: string;
          title?: string;
          deadline_kind?: "absolute" | "quota_reset";
          quota_provider?: string;
          model?: string;
          region?: string;
          carbon_budget_g?: number;
          dry_run?: boolean;
          dispatch?: boolean;
          provider?: ProviderName;
          output_path?: string;
          redact_in_receipt?: string[];
          candidates?: string[];
          route_weights?: { carbon?: number; cost?: number; latency?: number };
          repeat?: RepeatRule | "weekdays" | "every_n_hours";
          every_hours?: number;
          days?: string[];
          window?: string;
          time_zone?: string;
          until?: string;
          count?: number;
          origin_session_id?: string;
          after_limit_reset?: boolean;
          not_before?: string;
          tools?: string[];
          runner?: ProviderName;
          cwd?: string;
          permission_profile?: HandoffProfile;
          result_path?: string;
          wake_session?: boolean;
          llm_timeout?: string;
          retries?: number;
          retry_delay?: string;
        };
        // Chosen here so a failed call can ask the ledger whether the task exists.
        const newTaskId = `t-${randomUUID()}`;
        let persistedId: string | undefined = newTaskId;
        try {
          const llmTimeoutMs = llmTimeoutArg(parsed.llm_timeout);
          const ownCaps = {
            ...(llmTimeoutMs !== undefined ? { llmTimeoutMs } : {}),
            ...retryCapsArgs(parsed),
          };
          // `runner` is another name for `provider`.
          if (parsed.runner !== undefined) {
            if (parsed.provider !== undefined && parsed.provider !== parsed.runner) {
              throw new Error(`runner ${JSON.stringify(parsed.runner)} and provider ${JSON.stringify(parsed.provider)} differ; pass one of them`);
            }
            parsed.provider = parsed.runner;
            delete parsed.runner;
          }
          // A job repeat creates a job, except with deadline_kind quota_reset:
          // jobs have no quota-reset cadence, so 'daily' and 'weekly' keep the
          // older series there (series coexistence, KTD16).
          const quotaSeries = parsed.deadline_kind === "quota_reset";
          if (quotaSeries && (parsed.repeat === "weekdays" || parsed.repeat === "every_n_hours")) {
            throw new Error(`repeat "${parsed.repeat}" cannot follow a quota reset; use daily, weekly or quota_reset`);
          }
          if (quotaSeries && isJobRepeat(parsed.repeat)) {
            const stray = JOB_ONLY_PARAMS.filter((p) => (parsed as Record<string, unknown>)[p] !== undefined);
            if (stray.length > 0) {
              throw new Error(
                `${stray.join(", ")} cannot be used with deadline_kind "quota_reset", which keeps a series, not a job; drop deadline_kind for a job`,
              );
            }
          }
          const jobRepeat = isJobRepeat(parsed.repeat) && !quotaSeries ? parsed.repeat : undefined;
          const given = Object.keys(parsed).filter((k) => (parsed as Record<string, unknown>)[k] !== undefined);
          const paramsError = jobParamsRefusal(jobRepeat, given);
          if (paramsError) throw new Error(paramsError);
          // Checked before dry_run too, so a preview never shows a tool set
          // the real enqueue would refuse.
          const toolsError = parsed.tools !== undefined ? claudeCodeToolsError(parsed.tools) : undefined;
          if (toolsError) throw new Error(toolsError);
          if (jobRepeat) {
            // A job path writes no task under newTaskId: a refusal names the job it left, or nothing.
            persistedId = undefined;
            return await scheduleJob(parsed, jobRepeat, ownCaps);
          }
          // Resolve the deadline. A quota_reset task gets the next reset
          // minus margin from ~/.tidegap/config; `tidegap tick` re-resolves it if
          // that reset passes before the task runs.
          let deadline: string;
          let quotaLine = "";
          const kindOpts: {
            deadlineKind?: "absolute" | "quota_reset";
            quotaProvider?: string;
          } = {};
          if (parsed.deadline_kind === "quota_reset") {
            const pick = resolveQuotaProvider(loadQuota(), parsed.quota_provider);
            if (!pick.ok) throw new Error(pick.error);
            const resolved = resolveQuotaDeadline(pick.schedule, new Date());
            deadline = resolved.deadline.toISOString();
            kindOpts.deadlineKind = "quota_reset";
            kindOpts.quotaProvider = pick.schedule.label;
            quotaLine =
              `deadline_kind: quota reset (${pick.schedule.label}), ` +
              `reset_at ${resolved.resetAt.toISOString()}, margin_h ${pick.schedule.marginH}\n`;
          } else {
            if (parsed.quota_provider !== undefined) {
              throw new Error(`quota_provider is only valid with deadline_kind "quota_reset"`);
            }
            if (!parsed.deadline) {
              throw new Error(`deadline is required unless deadline_kind is "quota_reset"`);
            }
            deadline = parsed.deadline;
          }
          // after_limit_reset: the earliest start is the Claude limit reset
          // (KTD5). No limit state refuses, and nothing is queued.
          let notBefore: Date | undefined;
          let resetLine = "";
          if (parsed.not_before !== undefined) {
            if (parsed.after_limit_reset) throw new Error("pass not_before or after_limit_reset, not both");
            if (parsed.dispatch === false) throw new Error("not_before needs a persisted task (omit dispatch=false)");
            const now = new Date();
            const at = new Date(parsed.not_before);
            if (Number.isNaN(at.getTime())) throw new Error("not_before is not an ISO-8601 instant");
            if (at.getTime() <= now.getTime()) throw new Error(`not_before ${parsed.not_before} is not in the future`);
            if (at.getTime() > Date.parse(deadline)) {
              throw new Error(`not_before ${parsed.not_before} is after the deadline ${deadline}`);
            }
            notBefore = at;
            resetLine = `not_before: ${at.toISOString()} (${clockLabel(at, now)} local)\n`;
          }
          if (parsed.after_limit_reset) {
            if (parsed.dispatch === false) {
              throw new Error("after_limit_reset needs a persisted task (omit dispatch=false)");
            }
            const now = new Date();
            const res = await hostResetTarget({ env: readUsageEnv(), ...deps.usage, now });
            if (!res.ok) throw new Error(res.reason);
            notBefore = res.target.at;
            resetLine =
              `not_before: ${notBefore.toISOString()} (after the ${windowLabel(res.target.window)} limit reset, ` +
              `${clockLabel(notBefore, now)} local)\n`;
          }
          // KTD1: the argument (only when it looks like a real session id: an
          // unsubstituted "${CLAUDE_SESSION_ID}" is dropped), the hook's
          // capture file, then the environment.
          const origin = resolveOrigin(parsed.origin_session_id, origins);
          const { region, source: regionSource } = regionFor(parsed.region);
          const regionSourceLine = `region_source: ${regionSource}\n`;
          // KTD5: a task from a Claude Code session runs through Claude Code
          // unless the call names a provider.
          const provider: ProviderName =
            parsed.provider ?? (origin.spec?.agent === "claude-code" ? "claude-code" : "anthropic");
          // The handed-off work shape; the core checks it again at enqueue.
          const handoff: HandoffSpec = {
            ...(parsed.cwd !== undefined ? { cwd: parsed.cwd } : {}),
            ...(parsed.permission_profile !== undefined ? { profile: parsed.permission_profile } : {}),
            ...(parsed.result_path !== undefined ? { resultPath: parsed.result_path } : {}),
            // The core refuses a wake without a checked session origin.
            ...(parsed.wake_session === true ? { wake: true } : {}),
          };
          const ledgerError = handoff.wake ? wakeLedgerError(dbPath, "wake_session") : undefined;
          if (ledgerError) throw new Error(ledgerError);
          const hasHandoff = Object.keys(handoff).length > 0;
          const profile = provider === "claude-code" ? profileTools(parsed.permission_profile, parsed.cwd) : {};
          const runTools = profile.tools ?? parsed.tools;
          const runsIn = runsInLine(provider, origin, runTools, origins, deps.sessionFs, parsed.cwd);
          // The wake line names the task id, which only the enqueue knows: a dry run shows it as <task_id>.
          const handoffLines = (taskId: string): string =>
            (parsed.cwd !== undefined ? `cwd: ${parsed.cwd}\n` : "") +
            (profile.profile ? `profile: ${profile.profile}\n` : "") +
            (runTools !== undefined ? `tools: ${runTools.length > 0 ? runTools.join(", ") : "none"}\n` : "") +
            (parsed.result_path !== undefined ? `result_path: ${parsed.result_path}\n` : "") +
            (parsed.wake_session === true
              ? `${origin.hooks && origin.hooks !== "on" ? wakeNotArmedLine(origin.hooks, taskId) : `wake: ${WAKE_ON}`}\n`
              : "");
          const identity = {
            title: parsed.title,
            originHost: "mcp" as const,
            originCwd: origin.cwd,
            originSessionId: origin.sessionId,
            ...(parsed.repeat !== undefined ? { repeat: parsed.repeat as RepeatRule } : {}),
            ...kindOpts,
          };
          // dry_run: return the planned dispatch without persisting.
          if (parsed.dry_run) {
            const spec: ProviderCallSpec = {
              type: "provider_call",
              provider,
              // Same default as the real enqueue below — dry_run must
              // preview exactly what commit would do.
              model: parsed.model ?? defaultModelFor(provider),
              prompt: parsed.prompt,
              outputPath: parsed.output_path,
              redactInReceipt: parsed.redact_in_receipt,
              candidates: parsed.candidates,
              routeWeights: parsed.route_weights,
              ...(parsed.tools !== undefined ? { tools: parsed.tools } : {}),
              ...(hasHandoff ? { handoff } : {}),
              ...(origin.spec ? { origin: origin.spec } : {}),
            };
            const plan = await scheduler.previewProviderCall(spec, {
              deadline,
              region,
              carbonBudgetG: parsed.carbon_budget_g,
              ...(notBefore ? { notBefore } : {}),
              ...(origin.cwd ? { originCwd: origin.cwd } : {}),
            });
            const gridSource = await fetchGridSource(feed, plan.region);
            return {
              content: [
                {
                  type: "text",
                  text:
                    `dry_run plan (nothing persisted):\n` +
                    `provider: ${spec.provider}\n` +
                    `model: ${spec.model}\n` +
                    runsIn +
                    handoffLines("<task_id>") +
                    `region: ${plan.region}\n` +
                    regionSourceLine +
                    `scheduled_for: ${plan.scheduledFor}\n` +
                    `deadline: ${notBefore ? plan.deadline : deadline}\n` +
                    quotaLine +
                    resetLine +
                    `intensity_g_co2_per_kwh: ${plan.intensityGCo2PerKwh}\n` +
                    `band: ${plan.band}\n` +
                    `estimated_carbon_g_co2: ${plan.estimatedCarbonGCo2}\n` +
                    `batch_eligible: ${plan.batchEligible}\n` +
                    (plan.routingPreview
                      ? `routing_preview: ${JSON.stringify(routingBlockPayload(plan.routingPreview))}\n`
                      : "") +
                    formatGridSourceLine(gridSource),
                },
              ],
            };
          }
          // Persistence-by-default (v0.7.1+) — dispatchable by `tidegap tick`.
          // Opt out with `dispatch=false` for the legacy in-memory closure
          // mode (mostly useful for testing or no-dispatch placeholders).
          const shouldDispatch = parsed.dispatch ?? true;
          if (shouldDispatch) {
            const spec: ProviderCallSpec = {
              type: "provider_call",
              provider,
              model: parsed.model ?? defaultModelFor(provider),
              prompt: parsed.prompt,
              outputPath: parsed.output_path,
              redactInReceipt: parsed.redact_in_receipt,
              candidates: parsed.candidates,
              routeWeights: parsed.route_weights,
              ...(parsed.tools !== undefined ? { tools: parsed.tools } : {}),
              ...(hasHandoff ? { handoff } : {}),
              ...(origin.spec ? { origin: origin.spec } : {}),
              ...(Object.keys(ownCaps).length > 0 ? { caps: ownCaps } : {}),
            };
            const record = await scheduler.enqueueProviderCall(spec, {
              taskId: newTaskId,
              deadline,
              region,
              carbonBudgetG: parsed.carbon_budget_g,
              ...(notBefore ? { notBefore } : {}),
              ...identity,
            });
            // The marker lets Tidegap's Stop hook start its waiter in this same turn.
            const wakeLine = handoff.wake && origin.sessionId ? wakeMarkerLine(origin.sessionId) : "";
            const gridSource = await fetchGridSource(feed, record.region);
            const resume = resumeCommand(record);
            return {
              content: [
                {
                  type: "text",
                  text:
                    `Task persisted (provider_call, dispatchable by \`tidegap tick\`).\n` +
                    `task_id: ${record.taskId}\n` +
                    (record.title ? `title: ${record.title}\n` : "") +
                    (record.repeat && record.repeat !== "none"
                      ? `repeat: ${record.repeat} (series ${record.seriesId})\n`
                      : "") +
                    (resume ? `resume: ${resume}\n` : "") +
                    `provider: ${spec.provider}\n` +
                    `model: ${spec.model}\n` +
                    runsIn +
                    handoffLines(record.taskId) +
                    wakeLine +
                    `region: ${record.region}\n` +
                    regionSourceLine +
                    `status: ${record.status}\n` +
                    `scheduled_for: ${record.scheduledFor ?? "(immediate)"}\n` +
                    `deadline: ${notBefore ? record.deadline : deadline}\n` +
                    quotaLine +
                    resetLine +
                    `estimated_carbon_g_co2: ${record.estimatedCarbonGCo2 ?? "(not scored)"}\n` +
                    (ownCaps.llmTimeoutMs !== undefined && spec.preferBatch !== false && mayRunAsBatch(spec.provider, Date.parse(record.deadline ?? ""), Date.now())
                      ? `llm_timeout: ${BATCH_LLM_TIMEOUT_NOTE}\n`
                      : "") +
                    (record.routingDecision
                      ? `routing: ${record.routingDecision.reasoning}\n`
                      : "") +
                    `${formatGridSourceLine(gridSource)}\n` +
                    `persisted_to: ${persistedAt}\n` +
                    `\n` +
                    readinessReplyLine(ledgerReadiness(scheduler, store), record),
                },
              ],
            };
          }
          if (hasHandoff) throw new Error("cwd, permission_profile, result_path and wake_session need a persisted task (omit dispatch=false)");
          // Legacy closure-based mode (opt-in via dispatch=false). The closure
          // does no LLM work — it's a placeholder useful for testing or for
          // workflows where the caller dispatches inline.
          const record = scheduler.enqueue(
            async () => ({
              prompt: parsed.prompt,
              model: parsed.model ?? null,
              dispatched: false,
              note: "closure placeholder — dispatch=true on schedule_task to persist a real provider_call",
            }),
            {
              taskId: newTaskId,
              deadline,
              region,
              carbonBudgetG: parsed.carbon_budget_g,
              ...identity,
            },
          );
          return {
            content: [
              {
                type: "text",
                text:
                  `Task queued (closure placeholder, in-process only).\n` +
                  `task_id: ${record.taskId}\n` +
                  `region: ${record.region}\n` +
                  regionSourceLine +
                  `status: ${record.status}\n` +
                  `deadline: ${deadline}\n` +
                  `Note: dispatch=false placeholder. Will NOT actually call ` +
                  `the LLM. Remove dispatch=false to enqueue a real ` +
                  `provider_call (default in v0.7.1+).`,
              },
            ],
          };
        } catch (err) {
          return {
            content: [
              {
                type: "text",
                text: `schedule_task rejected: ${scheduleRefusal(err, () => (persistedId ? scheduler.loadPersistedTask(persistedId) : undefined))}`,
              },
            ],
            isError: true,
          };
        }
      }

      if (name === "tidegap_usage") {
        const parsed = schemaOf("tidegap_usage").parse(args) as { include_spend?: boolean };
        const doc = await readUsageDocument({
          env: readUsageEnv(),
          ...deps.usage,
          now: new Date(),
          spend: parsed.include_spend === true,
        });
        return {
          content: [{ type: "text", text: `${doc.line || "Claude limits: off"}\n${JSON.stringify(doc, null, 2)}` }],
        };
      }

      if (name === "check_queue_status") {
        const parsed = schemaOf("check_queue_status").parse(args) as {
          task_id?: string;
          all?: boolean;
        };
        if (parsed.task_id) {
          // Persisted row first: a task this session scheduled is cached in
          // memory, but `tidegap tick` may have finished it in another process.
          // The in-memory record is the fallback when no store backs the
          // scheduler.
          const fresh = (): TaskRecord<unknown> | undefined =>
            scheduler.loadPersistedTask(parsed.task_id!) ??
            scheduler.getTask(parsed.task_id!);
          const task = fresh();
          if (!task) {
            return {
              content: [
                { type: "text", text: `Unknown task_id: ${parsed.task_id}` },
              ],
              isError: true,
            };
          }
          // Viewing a finished task's result marks it read (v0.17); the
          // store ignores unfinished tasks and already-read ones.
          if (task.status === "completed" || task.status === "failed") {
            scheduler.markTaskRead(task.taskId);
          }
          // A wake task of this session without Tidegap's hooks: say what queue add said, not the stored rule.
          let noHooks: NoHooks | undefined;
          if (task.originSessionId && taskWorkShape(task).wake) {
            const caller = resolveOrigin(undefined, origins);
            if (caller.sessionId === task.originSessionId && caller.hooks && caller.hooks !== "on") noHooks = caller.hooks;
          }
          return {
            content: [
              {
                type: "text",
                text: formatTask(fresh() ?? task, loadQuota(), {
                  children: knownChildren(scheduler, task.taskId),
                  events: scheduler.listTaskEvents(task.taskId, { limit: MCP_TASK_EVENTS }),
                  limits: scheduler.taskRunLimits(fresh() ?? task),
                  noHooks,
                  wait: runWaitFields(waitsOf(scheduler), task.taskId),
                }),
              },
            ],
          };
        }
        // Persisted ledger first (survives MCP-host restarts), in-memory
        // fallback when the scheduler runs without a store.
        const { tasks, counts, omitted } = summaryTasks(scheduler, parsed.all === true);
        // Aggregate carbon-budget status block (ROADMAP item 4): appended
        // only when a budget is configured and a store backs the scheduler.
        const budget = scheduler.getCarbonBudgetStatus();
        const waits = waitsOf(scheduler);
        const summary = formatQueueSummary(tasks, {
          waits,
          counts,
          omitted,
          lastTickAt: scheduler.lastTickAt(),
          jobs: scheduler.ledger() ? listJobs(scheduler).map((j) => jobToolView(scheduler, j, waits)) : [],
        });
        return {
          content: [
            {
              type: "text",
              text: budget
                ? `${summary}\n\n${formatCarbonBudget(budget)}`
                : summary,
            },
          ],
        };
      }

      if (name === "cancel_task") {
        const parsed = schemaOf("cancel_task").parse(args) as {
          task_id: string;
          series?: boolean;
        };
        try {
          // series=true on a job's run ends the job first (stop flag first),
          // then cancels this run; a plain cancel is a skip (KTD9).
          const job = parsed.series ? await endJobOfTask(scheduler, parsed.task_id, { actor: "agent:mcp" }) : undefined;
          const rec = scheduler.cancelTask(parsed.task_id, { series: parsed.series === true && !job });
          // The session's last wake task or bound job gone: its marker goes now (KTD12).
          for (const session of new Set([isWakeTask(rec) ? rec.originSessionId : undefined, job ? jobWakeSession(job) : undefined])) {
            releaseWakeMarker(scheduler.ledger(), dbPath, session);
          }
          return {
            content: [
              {
                type: "text",
                text:
                  `Task ${parsed.task_id} status: ${rec.status}\n` +
                  (rec.completedAt ? `terminated_at: ${rec.completedAt}\n` : ``) +
                  (job ? `job ${job.jobId}: ended\n` : ``) +
                  (rec.seriesId && parsed.series ? `series ${rec.seriesId}: ended\n` : ``),
              },
            ],
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { content: [{ type: "text", text: `cancel_task rejected: ${msg}` }], isError: true };
        }
      }

      if (name === "expedite_task") {
        const parsed = schemaOf("expedite_task").parse(args) as { task_id: string };
        try {
          const refusal = claudeCodeRefusal(scheduler, parsed.task_id, "expedite_task");
          if (refusal) return refusal;
          const adapters = buildAdapters();
          if (!adapters.anthropic && !adapters.openai) {
            return {
              content: [
                {
                  type: "text",
                  text:
                    `expedite_task rejected: no provider API key set (ANTHROPIC_API_KEY / OPENAI_API_KEY). ` +
                    `Set one in the MCP server env block, restart, and retry.`,
                },
              ],
              isError: true,
            };
          }
          const entry = await scheduler.expediteTask(parsed.task_id, adapters);
          return {
            content: [
              {
                type: "text",
                text:
                  `Task ${parsed.task_id} expedited.\n` +
                  `status: ${entry.status}\n` +
                  (entry.error ? `error: ${entry.error}\n` : ``),
              },
            ],
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { content: [{ type: "text", text: `expedite_task rejected: ${msg}` }], isError: true };
        }
      }

      if (name === "postpone_task") {
        const parsed = schemaOf("postpone_task").parse(args) as {
          task_id: string;
          preset?: PostponePreset;
          until?: string;
          delay_minutes?: number;
          reset_at?: string;
        };
        try {
          const given = [parsed.preset, parsed.until, parsed.delay_minutes].filter((v) => v !== undefined);
          if (given.length !== 1) throw new Error("pass exactly one of preset, until or delay_minutes");
          if (parsed.reset_at !== undefined && parsed.preset !== "after_limit_reset") {
            throw new Error(`reset_at is only valid with preset "after_limit_reset"`);
          }
          const target: PostponeTarget =
            parsed.preset !== undefined
              ? { preset: parsed.preset, ...(parsed.reset_at !== undefined ? { resetAt: parsed.reset_at } : {}) }
              : parsed.until !== undefined
                ? { until: parsed.until }
                : { delayMs: parsed.delay_minutes! * 60_000 };
          const rec = await scheduler.postponeTask(parsed.task_id, target);
          const now = new Date();
          const local = (iso: string | undefined) =>
            iso ? `${iso} (${localTimeLabel(new Date(iso), now)} local)` : "(none)";
          return {
            content: [
              {
                type: "text",
                text:
                  `Task ${parsed.task_id} moved later.\n` +
                  `status: ${rec.status}\n` +
                  `not_before: ${local(rec.notBefore)}\n` +
                  `scheduled_for: ${rec.scheduledFor ? local(rec.scheduledFor) : "(picked at the window)"}\n` +
                  `deadline: ${local(rec.deadline)}`,
              },
            ],
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const hint = msg.endsWith(NEEDS_RESET_TIME) ? "; pass reset_at (ISO-8601, the time the limit resets)" : "";
          return { content: [{ type: "text", text: `postpone_task rejected: ${msg}${hint}` }], isError: true };
        }
      }

      if (name === "reply_task") {
        const parsed = schemaOf("reply_task").parse(args) as {
          task_id: string;
          text: string;
          deadline?: string;
        };
        try {
          if (parsed.text.length > REPLY_MAX_CHARS) {
            throw new Error(`text is longer than ${REPLY_MAX_CHARS} characters`);
          }
          // A reply resumes the parent's session only when it comes from
          // that session; a reply from any other session runs fresh.
          const parentSession = scheduler.getTask(parsed.task_id)?.originSessionId;
          const caller = resolveOrigin(undefined, origins).sessionId;
          const child = await scheduler.replyToTask(parsed.task_id, parsed.text, {
            keepOrigin: parentSession !== undefined && caller === parentSession,
            ...(parsed.deadline !== undefined ? { deadline: parsed.deadline } : {}),
          });
          return {
            content: [
              {
                type: "text",
                text:
                  `Reply queued as a new task.\n` +
                  `task_id: ${child.taskId}\n` +
                  `parent_task_id: ${parsed.task_id}\n` +
                  `status: ${child.status}\n` +
                  `scheduled_for: ${child.scheduledFor ?? "(immediate)"}\n` +
                  `deadline: ${child.deadline}\n` +
                  `Runs on the next \`tidegap tick\` after its window (one provider call).`,
              },
            ],
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { content: [{ type: "text", text: `reply_task rejected: ${msg}` }], isError: true };
        }
      }

      if (name === "update_deadline") {
        const parsed = schemaOf("update_deadline").parse(args) as {
          task_id: string;
          deadline: string;
        };
        try {
          // An explicit deadline replaces a quota_reset rule (v0.17).
          const rec = await scheduler.updateDeadline(parsed.task_id, parsed.deadline, {
            deadlineKind: "absolute",
          });
          return {
            content: [
              {
                type: "text",
                text:
                  `Task ${parsed.task_id} updated.\n` +
                  `status: ${rec.status}\n` +
                  `scheduled_for: ${rec.scheduledFor ?? "(immediate)"}\n` +
                  `new_deadline: ${parsed.deadline}`,
              },
            ],
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { content: [{ type: "text", text: `update_deadline rejected: ${msg}` }], isError: true };
        }
      }

      if (name === "cancel_all") {
        const parsed = schemaOf("cancel_all").parse(args) as {
          status?: "queued" | "scheduled";
        };
        // Persisted ledger first (audit §0.10: the in-memory map is empty
        // after an MCP-host restart while queue.db still holds scheduled
        // tasks); in-memory fallback when the scheduler has no store.
        const statuses: TaskStatus[] = parsed.status ? [parsed.status] : ["queued", "scheduled"];
        const persisted = scheduler.listPersistedTasks({ status: statuses });
        // A task already listed needs no ledger lookup to know it is persisted.
        const ids = new Set(persisted.map((t) => t.taskId));
        const targets = [...persisted, ...memoryOnlyTasks(scheduler, (t) => statuses.includes(t.status) && !ids.has(t.taskId))];
        let cancelled = 0;
        const errors: string[] = [];
        for (const t of targets) {
          try {
            // Only a row still pending: one a tick claimed meanwhile runs to its end.
            const { record: rec, cancelled: changed } = scheduler.cancelIfPending(t.taskId);
            if (!changed) {
              errors.push(`${t.taskId}: ${notCancelledReason(rec)}`);
              continue;
            }
            cancelled++;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            errors.push(`${t.taskId}: ${msg}`);
          }
        }
        const lines = [
          // The same line as `tidegap queue cancel --all`.
          `Cancelled ${cancelled} of ${targets.length} ${parsed.status ?? "queued or scheduled"} tasks.`,
        ];
        if (errors.length > 0) {
          lines.push("");
          lines.push("Errors:");
          for (const e of errors) lines.push(`  ${e}`);
        }
        return { content: [{ type: "text", text: lines.join("\n") }] };
      }

      if (name === "retry_task") {
        const parsed = schemaOf("retry_task").parse(args) as { task_id: string };
        try {
          // With a key for the task's provider the call runs now; a command
          // or claude-code task, or one this server has no key for, is due
          // now and the next tidegap tick runs it.
          const entry = await scheduler.retryTask(parsed.task_id, buildAdapters(), { actor: "agent:mcp" });
          if (entry.status === "scheduled") {
            return {
              content: [
                {
                  type: "text",
                  text: `Task ${parsed.task_id} queued for a retry.\nstatus: scheduled\n${waitsOf(scheduler).waiting.get(parsed.task_id)?.text ?? "runs on the next tick"}\n`,
                },
              ],
            };
          }
          return {
            content: [
              {
                type: "text",
                text:
                  `Task ${parsed.task_id} retried.\n` +
                  `status: ${entry.status}\n` +
                  (entry.retryAt ? `next_attempt_at: ${entry.retryAt}\n` : ``) +
                  (entry.error ? `error: ${entry.error}\n` : ``),
              },
            ],
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { content: [{ type: "text", text: `retry_task rejected: ${msg}` }], isError: true };
        }
      }

      return {
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
        isError: true,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: "text", text: `Error: ${msg}` }],
        isError: true,
      };
    }
  });

  return { server, scheduler, feed, dbPath, resolveDefaultRegion, defaultModel };
}

/** Longest reply text accepted by reply_task (same cap as the `tidegap ui` API). */
const REPLY_MAX_CHARS = 32_000;

/** Events `check_queue_status` shows for one task: the newest five. */
const MCP_TASK_EVENTS = 5;

export function formatTask(
  task: TaskRecord<unknown> | undefined,
  quota: QuotaResetConfig = {},
  related: { children?: readonly string[]; events?: readonly TaskEvent[]; limits?: TaskRunLimitsView; noHooks?: NoHooks; wait?: ReturnType<typeof runWaitFields> } = {},
): string {
  if (!task) return "";
  const lines = [`task_id: ${task.taskId}`];
  if (task.title) lines.push(`title: ${task.title}`);
  lines.push(
    `status: ${task.status}${related.wait?.stopping ? " (stopping: its run has not ended yet)" : ""}`,
    ...(related.wait?.waits ? [related.wait.waits.replace(/^waits /, "waits: ")] : []),
    `region: ${task.region}`,
    `enqueued_at: ${task.enqueuedAt}`,
  );
  if (task.originHost)
    lines.push(`origin: ${task.originHost}${task.originCwd ? ` (${task.originCwd})` : ""}`);
  if (task.originSessionId) lines.push(`origin_session_id: ${task.originSessionId}`);
  const resume = resumeCommand(task);
  if (resume) lines.push(`resume: ${resume}`);
  if (task.receipt?.session) lines.push(`ran: ${stripControlChars(runSessionSummary(task.receipt.session))}`);
  const fork = forkCommand(task);
  if (fork) lines.push(`open: ${fork}`);
  if (task.parentTaskId) lines.push(`parent_task_id: ${task.parentTaskId}`);
  if (related.children && related.children.length > 0)
    lines.push(`children: ${related.children.join(", ")}`);
  if (task.jobId) lines.push(`job_id: ${task.jobId}`);
  if (task.seriesId) lines.push(`series_id: ${task.seriesId}`);
  if (task.repeat && task.repeat !== "none") lines.push(`repeat: ${task.repeat}`);
  else if (task.seriesId) lines.push(`repeat: none (series ended)`);
  if (task.scheduledFor) lines.push(`scheduled_for: ${task.scheduledFor}`);
  if (task.deadline) lines.push(`deadline: ${task.deadline}`);
  lines.push(`deadline_kind: ${deadlineKindLabel(task, quota)}`);
  if (task.completedAt) lines.push(`completed_at: ${task.completedAt}`);
  if (task.readAt) lines.push(`read_at: ${task.readAt}`);
  if (task.carbonBudgetG)
    lines.push(`carbon_budget_g: ${task.carbonBudgetG}`);
  // The work shape: what runs, where, with which tools, and its result file.
  const shape = taskWorkShape(task);
  if (shape.runner) lines.push(`runner: ${shape.runner}`);
  if (shape.cwd) lines.push(`cwd: ${stripControlChars(shape.cwd)}`);
  if (shape.profile) lines.push(`profile: ${shape.profile}`);
  if (shape.tools) lines.push(`tools: ${shape.tools.length > 0 ? shape.tools.join(", ") : "none"}`);
  if (shape.resultPath) {
    lines.push(`result_path: ${stripControlChars(shape.resultPath)}`);
    lines.push(`result_file: ${stripControlChars(resultFileText(latestResultFile(related.events)))}`);
  }
  const wake = wakeShapeText(shape);
  if (wake && related.noHooks) {
    lines.push(shape.wakeRule ? jobWakeNotArmedLine(related.noHooks) : wakeNotArmedLine(related.noHooks, task.taskId));
  } else if (wake) lines.push(`wake: ${wake}`);
  const ifNow = related.limits?.from === "dispatch" ? "" : ", if it ran now";
  const limits = related.limits ? runLimitsText(related.limits.limits) : undefined;
  if (limits) lines.push(`time_limits: ${limits}${ifNow}`);
  const retries = related.limits ? retryPolicyText(related.limits.limits) : undefined;
  if (retries) lines.push(`retries: ${retries}${ifNow}`);
  for (const line of attemptLines(related.events ?? [])) lines.push(`${line.key}: ${stripControlChars(line.text)}`);
  if (shape.command !== undefined) {
    lines.push(`command: ${stripControlChars(shape.command, { multiline: true })}`);
  } else {
    const prompt = taskPrompt(task);
    if (prompt !== undefined) {
      lines.push(`prompt: ${stripControlChars(prompt, { multiline: true })}`);
    }
  }
  if (task.receipt) {
    lines.push("");
    lines.push("Carbon receipt:");
    lines.push(`  ran_at: ${task.receipt.ranAt}`);
    lines.push(`  estimated_carbon_g: ${task.receipt.estimatedCarbonGCo2}`);
    if (task.receipt.actualCarbonGCo2 !== undefined)
      lines.push(`  actual_carbon_g: ${task.receipt.actualCarbonGCo2}`);
    if (task.receipt.deltaPct !== undefined)
      lines.push(`  delta_pct: ${task.receipt.deltaPct}`);
    if (task.receipt.intensityGCo2PerKwh !== undefined)
      lines.push(
        `  intensity_g_co2_per_kwh: ${task.receipt.intensityGCo2PerKwh}`,
      );
    if (task.receipt.gridSource !== undefined)
      lines.push(
        `  grid_source: ${task.receipt.gridSource}` +
          (task.receipt.gridSource === "mock"
            ? " — SYNTHETIC (mock) grid data, not a measurement"
            : "") +
          (task.receipt.signalType === "marginal"
            ? " (marginal-emissions signal — not an average-grid figure)"
            : ""),
      );
    if (task.receipt.energySource !== undefined)
      lines.push(`  energy_source: ${task.receipt.energySource}`);
    if (task.receipt.energyResolution !== undefined)
      lines.push(`  energy_resolution: ${task.receipt.energyResolution}`);
    // Batch 27 (KTD1): the grams rest on a count the run did not report.
    if (task.receipt.tokenCounts === "partial")
      lines.push(`  token_counts: ${TOKEN_COUNTS_PARTIAL_TEXT}`);
    else if (task.receipt.tokenCounts === "typical")
      lines.push(`  token_counts: ${TOKEN_COUNTS_TYPICAL_TEXT}`);
    if (task.receipt.durationMs)
      lines.push(`  duration_ms: ${task.receipt.durationMs}`);
  }
  // Cross-provider routing (ROADMAP item 1): show the scored candidate list
  // and the chosen candidate. Prefer the signed receipt's copy (post-run);
  // fall back to the schedule-time decision on the task row (pre-run).
  const routing = task.receipt?.routing ?? task.routingDecision;
  if (routing) {
    lines.push("");
    lines.push("Cross-provider routing:");
    lines.push(`  chosen: ${routing.chosen}`);
    if (routing.fallbackFrom)
      lines.push(`  fallback_from: ${routing.fallbackFrom}`);
    lines.push(
      `  weights: carbon=${routing.weights.carbon} cost=${routing.weights.cost} latency=${routing.weights.latency}`,
    );
    lines.push("  considered:");
    for (const c of routing.considered) {
      lines.push(
        `    ${c.provider}:${c.model} — score ${c.score}, carbon ${c.estCarbonG}g, cost $${c.estCostUsd}, latency ${c.latencyClass}`,
      );
    }
    lines.push(`  reasoning: ${routing.reasoning}`);
  }
  if (task.result !== undefined) {
    lines.push("");
    lines.push("Result:");
    lines.push(
      typeof task.result === "string"
        ? task.result
        : JSON.stringify(task.result, null, 2),
    );
  }
  if (task.error) lines.push(`error: ${task.error}`);
  if (related.events && related.events.length > 0) {
    lines.push("", "Events (newest last):");
    for (const e of related.events) lines.push(`  ${stripControlChars(formatTaskEvent(e))}`);
  }
  return lines.join("\n");
}

export function formatQueueSummary(
  tasks: ReadonlyArray<TaskRecord<unknown> | undefined>,
  opts: {
    lastTickAt?: string;
    jobs?: readonly JobToolView[];
    /** Every task per status, when `tasks` leaves `omitted` finished ones out. */
    counts?: Partial<Record<TaskStatus, number>>;
    omitted?: number;
    /** Why due tasks wait, and the cancelled ones whose run has not stopped yet. */
    waits?: RunWaits;
  } = {},
): string {
  // When a ticker (`tidegap tick` or the OpenClaw loop) last ran: tells the
  // caller whether scheduled tasks are actually being dispatched.
  const tickLine = `last_tick_at: ${opts.lastTickAt ?? "never recorded"}`;
  const jobLines = formatJobLines(opts.jobs ?? []);
  if (tasks.length === 0) {
    return [`Queue is empty.`, tickLine, ...jobLines].join("\n");
  }
  const omitted = opts.omitted ?? 0;
  let counts: Record<string, number> = {};
  let total = tasks.length;
  if (omitted > 0 && opts.counts) {
    // Known statuses in their lifecycle order, then any other the ledger holds.
    const known = opts.counts as Record<string, number | undefined>;
    counts = Object.fromEntries([...SUMMARY_STATUSES, ...Object.keys(known)].filter((s) => known[s]).map((s) => [s, known[s]!]));
    total = Object.values(counts).reduce((n, c) => n + c, 0);
  } else {
    for (const t of tasks) {
      if (!t) continue;
      counts[t.status] = (counts[t.status] ?? 0) + 1;
    }
  }
  const lines = [
    `Total tasks: ${total}`,
    ...Object.entries(counts).map(([s, n]) => `  ${s}: ${n}`),
    tickLine,
    "",
    "Tasks:",
  ];
  for (const t of tasks) {
    if (!t) continue;
    const wait = opts.waits ? runWaitFields(opts.waits, t.taskId) : {};
    lines.push(
      `  ${t.taskId} | ${t.status.padEnd(10)} | region=${t.region}${
        t.scheduledFor ? ` | sched=${t.scheduledFor}` : ""
      }${t.deadlineKind === "quota_reset" ? ` | quota=${t.quotaProvider ?? "?"}` : ""}${
        t.jobId ? ` | job=${t.jobId}` : ""
      }${wait.waits ? ` | ${wait.waits}` : ""}${wait.stopping ? " | stopping" : ""}${t.title ? ` | ${t.title}` : ""}`,
    );
  }
  if (omitted > 0) {
    lines.push(`  ${omitted} older finished ${omitted === 1 ? "task" : "tasks"} not shown; call check_queue_status with all: true to list every task.`);
  }
  lines.push(...jobLines);
  return lines.join("\n");
}

/** The order of the status counts in a summary that left finished tasks out. */
const SUMMARY_STATUSES: readonly TaskStatus[] = ["queued", "scheduled", "running", "submitted", "completed", "failed", "cancelled"];

/** The `Jobs:` block of the queue summary: one line per active or paused job. */
function formatJobLines(jobs: readonly JobToolView[]): string[] {
  if (jobs.length === 0) return [];
  return [
    "",
    "Jobs:",
    ...jobs.map(
      (j) =>
        `  ${j.jobId} | ${j.status.padEnd(6)} | ${j.guarantee} | next=${j.nextRun ?? "none"} | last=${j.lastOutcome ?? "none"}` +
        `${j.nextTaskId ? ` | run=${j.nextTaskId}` : ""}` +
        `${j.waits ? ` | ${j.waits}` : ""}` +
        `${j.pauseReason ? ` | paused: ${stripControlChars(j.pauseReason)}` : ""} | ${stripControlChars(j.title)}`,
    ),
  ];
}

/**
 * Render the aggregate carbon-budget status block (ROADMAP item 4) for
 * check_queue_status: used / threshold / window / alerted. snake_case keys
 * to match the rest of the MCP text payloads.
 */
export function formatCarbonBudget(status: CarbonBudgetStatus): string {
  const lines = [
    "carbon_budget:",
    `  window: ${status.windowKind}`,
    `  window_start: ${status.windowStart}`,
    `  used_g: ${status.usedG}`,
    `  threshold_g: ${status.thresholdG}`,
    `  percent: ${status.pct}%`,
    `  tasks: ${status.taskCount}`,
    `  exceeded: ${status.exceeded}`,
    `  alerted: ${status.alerted}`,
  ];
  return lines.join("\n");
}

/** Start the stdio server: the `tidegap-mcp` bin, and the `@ebb-ai/mcp` 0.17.1 shim. */
export async function main() {
  const { dbPath, fallbackNote } = resolveStartupDb();
  if (fallbackNote) {
    // stderr only — stdout belongs to the MCP stdio protocol.
    // eslint-disable-next-line no-console
    console.error(
      `[tidegap-mcp] ${fallbackNote} — falling back to an in-memory queue; ` +
        `tasks will NOT survive a restart of this server.`,
    );
  }
  const { server, feed, resolveDefaultRegion } = createEbbServer({ dbPath });
  const region = resolveDefaultRegion();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const dbLabel =
    dbPath === undefined
      ? fallbackNote
        ? "in-memory (FALLBACK: db directory unavailable)"
        : "in-memory"
      : dbPath === ":memory:"
        ? "in-memory"
        : dbPath;
  // eslint-disable-next-line no-console
  console.error(
    `[tidegap-mcp] ready (stdio, v${SERVER_VERSION}) — region=${region.region} (${region.source}), ` +
      `grid feed=${feed.source}, ` +
      `db=${dbLabel}`,
  );
}

/** Run main() only when executed as a script (node dist/server.js or the
 *  `tidegap-mcp` bin shim) — importing this module has no side effects. */
function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    // realpath: npm bin shims are symlinks into dist/.
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  main().catch((err: unknown) => {
    // eslint-disable-next-line no-console
    console.error("[tidegap-mcp] fatal:", err);
    process.exit(1);
  });
}

const LEDGER_BUSY = "the ledger is busy (another process held its write lock too long)";

/**
 * Why `schedule_task` was refused. On a busy ledger the ledger decides the
 * words: no row means not queued; a row (a later write of the same call
 * failed) is named, so the caller does not schedule it twice. A job whose
 * create failed and whose undo the ledger refused is named the same way.
 */
function scheduleRefusal(err: unknown, persisted: () => TaskRecord<unknown> | undefined): string {
  if (err instanceof JobLeftInLedgerError) return jobLeftRefusal(err);
  const msg = err instanceof Error ? err.message : String(err);
  if (!isLedgerBusy(err)) return msg;
  let row: TaskRecord<unknown> | undefined;
  try {
    row = persisted();
  } catch {
    return msg;
  }
  if (!row) return `the task was not queued: ${LEDGER_BUSY}. Try again.`;
  return `${LEDGER_BUSY} after the task was written: task_id ${row.taskId} is ${row.status} in the ledger. Check it with check_queue_status before you schedule it again.`;
}

/** The answer for a job the ledger holds although its create failed: it names the job and invites no retry. */
function jobLeftRefusal(err: JobLeftInLedgerError): string {
  return err.answer("check_queue_status (or tidegap jobs)", err.taskId ? `cancel_task series=true on ${err.taskId}` : `tidegap jobs remove ${err.jobId}`);
}

/** The `cancel_all` line of a row this call did not cancel, as `tidegap queue cancel --all` prints it. */
function notCancelledReason(rec: TaskRecord<unknown>): string {
  return rec.status === "cancelled" ? "it is cancelled now, not by this call" : `it is ${rec.status} now, not cancelled`;
}

/** Why a wake cannot fire on this server's ledger, or undefined: Tidegap's Stop hook reads only the default one. */
function wakeLedgerError(dbPath: string | undefined, param: string): string | undefined {
  if (dbPath && isDefaultLedger(dbPath)) return undefined;
  return (
    `${param} needs the default ledger (${defaultLedgerShown()}): Tidegap's Stop hook reads only that one, ` +
    (dbPath === undefined
      ? `and this server keeps its tasks in memory (it could not create its data folder); drop ${param}`
      : `so the wake could never fire; unset TIDEGAP_DB_PATH or drop ${param}`)
  );
}

/** How a job reply names its wake rule. */
function jobWakeText(job: { wake?: { on: string; pattern?: string } }): string {
  return job.wake?.on === "match"
    ? `on a match (wakes this session on a run whose output matches ${JSON.stringify(stripControlChars(job.wake.pattern ?? ""))}; the output never enters the session)`
    : "on a failure (wakes this session on a run that failed after its retries)";
}

/** How a reply and `check_queue_status` name a task's wake setting. */
const WAKE_ON = "on (wakes its idle session when it finishes)";

/** Write the wake marker of a session; "" when it is written, else the reply line that says the notice waits for the next prompt. */
function wakeMarkerLine(sessionId: string): string {
  const err = writeWakeMarker(sessionId);
  return err ? `wake_marker: not written (${stripControlChars(err)}); the notice comes with the session's next prompt\n` : "";
}
