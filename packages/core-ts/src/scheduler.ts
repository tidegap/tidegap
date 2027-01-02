/**
 * Scheduler — the in-process orchestrator for Tidegap.
 *
 * Responsibilities:
 *   - Hold a queue of deferrable tasks (closure-based `defer`/`enqueue`
 *     and JSON-persistable provider-call tasks).
 *   - Score candidate execution windows for each task using a grid feed.
 *   - Sleep until the chosen window (closure tasks) or mark the window
 *     for a later `tick()` (provider-call tasks), then dispatch.
 *   - Record a signed carbon receipt on the resulting TaskRecord.
 *   - Optionally write every state transition through to a SQLite
 *     audit ledger (`dbPath`), shared safely across processes via WAL
 *     plus a row-level dispatch claim.
 *
 * Still out of scope (see ROADMAP.md):
 *   - Cross-provider routing.
 *   - Multi-region failover.
 */

import { randomUUID } from "node:crypto";
import {
  carbonBudgetUsage,
  receiptCarbonG,
  windowBounds,
  type CarbonAlert,
  type CarbonBudgetConfig,
  type CarbonBudgetWindowKind,
} from "./budget.js";
import { billModelUsage, gramsForIntensity, resolveModelEnergy, singleModelCounts, type RunUsage } from "./energy.js";
import { claudeCodeToolsError } from "./claude-tools.js";
import { handoffCwdError, outputPathError, profileTools, resultPathError, sameTools, wakeError } from "./handoff.js";
import { mockGridFeed } from "./grid.js";
import { BATCH_DOWNLOAD_LIMIT_MS, BATCH_LATE_DOWNLOAD_LIMIT_MS, BatchLane, BatchTimeLimitError, retrieveWithinLimits, type BatchCall } from "./batch-lane.js";
import type { DispatchOptions, ModelUsage, ProviderAdapter, RunDetails } from "./providers/base.js";
import {
  interruptedSteps,
  isBatchEntry,
  releaseWorkRight,
  runIsOver,
  runKey,
  RunRegisterError,
  takeWorkRight,
  type BatchPhase,
  type ChildState,
  type ClaimResult,
  type RunEntry,
  type RunKey,
  type RunStart,
  type RunStep,
} from "./run-register.js";
import type { RunSession } from "./run-session.js";
import { deferRetryAt } from "./providers/defer.js";
import {
  postponeOptions,
  resolveLimitReset,
  resolvePostpone,
  taskProvider,
  writeLimitResetHint,
  type LimitResetSource,
  type PostponeOption,
  type PostponeTarget,
} from "./postpone.js";
import {
  candidateId,
  parseCandidates,
  previewRouting,
  scoreCandidates,
  type RoutingDecision,
  type RoutingPreview,
} from "./routing.js";
import { capHistory, deriveTitle, displayTitle, isRepeating, taskActions, taskHistory } from "./history.js";
import { BATCH_LOST_AFTER_MS, BATCH_SUBMIT_INTERRUPTED_ERROR, batchLostError, isBatchLostError, JOB_CAPS_KEYS, JOB_INTERRUPTED_ERROR, oneOffPastLimits, sweepJobs } from "./jobs.js";
import {
  attemptNumber,
  CAPS_VERSION,
  capValueError,
  classifyFailure,
  failureFactsOf,
  finalFailureError,
  isRetryableFailure,
  loadRunLimitSettings,
  planRetry,
  resolveTaskRunLimits,
  retryPolicyOf,
  runLimitsDetails,
  taskRunLimitsView,
  type FailureClass,
  type FailureFacts,
  type ResolvedRunLimits,
  type RunLimitSettings,
  type TaskRunLimitsView,
} from "./run-limits.js";
import { byStart, isDue, isLongRun } from "./run-slots.js";
import { runRead } from "./run-waits.js";
import { quotaRepairs, quotaResetPassed, replanWork, resolveQuotaDeadline, type PlanWork, type QuotaResetConfig } from "./quota.js";
import { tickDispatch } from "./readiness.js";
import { redactBodyJson, redactPrompt } from "./redact.js";
import { parseBody } from "./types.js";
import { selectWindow } from "./select-window.js";
import {
  loadOrCreateSigningKey,
  signReceipt,
  type SigningKeyPair,
} from "./sign.js";
import { UsageHolds, type UsageDeferrals } from "./usage-holds.js";
import { COMPLETED_SINCE_SLACK_MS, isLedgerBusy, TaskStore, type TaskListFilter } from "./storage/sqlite.js";
import {
  PROGRESS_BUSY_MS,
  createProgressRecorder,
  eventDetails,
  impliedEventKind,
  newestDispatch,
  ownerGone,
  ownProcess,
  processExists,
  readOwner,
  type OwnerProbe,
  type ProgressRecorder,
  type TaskEvent,
  type TaskEventActor,
  type TaskEventInput,
} from "./task-events.js";
import type {
  CarbonReceipt,
  DeferOptions,
  DeferrableTask,
  GridFeed,
  JobCaps,
  GridForecast,
  GridForecastEntry,
  ProviderCallOrigin,
  ProviderCallSpec,
  ProviderName,
  RepeatRule,
  TaskRecord,
  TaskStatus,
  TitleSource,
  TickResult,
  TickResultEntry,
} from "./types.js";

/** Target of {@link Scheduler.rescheduleTask} (ui v2): exactly one shape. */
export type RescheduleTarget =
  /** A new deadline; the window picker chooses the hour. */
  | { deadline: string | Date }
  /** An exact time; no picker. The deadline rises to it if needed. */
  | { at: string | Date }
  /** A local day as two instants; the picker chooses an hour inside it. */
  | { dayStart: string | Date; dayEnd: string | Date }
  /**
   * An earliest start (a usage-limit reset); the picker chooses an hour at
   * or after it. The deadline rises to at least `notBefore + 2 h`.
   */
  | { notBefore: string | Date; deadline?: string | Date };

/** Options of {@link Scheduler.replyToTask} (ui v2). */
export interface ReplyOptions {
  /** Default: one hour from now. */
  deadline?: string | Date;
  /** Default: "Re: <parent title>". */
  title?: string;
  /** Defaults to the parent's origin. */
  originHost?: DeferOptions["originHost"];
  originCwd?: string;
  originSessionId?: string;
  /**
   * Keep the parent's origin session (`spec.origin`), so the reply runs in
   * a copy of that session too. Default false: only a caller that is the
   * user (the CLI, the page) or that session itself may resume it; any other
   * caller's reply runs fresh.
   */
  keepOrigin?: boolean;
}

export const PENDING_STATUSES: readonly TaskStatus[] = ["queued", "scheduled"];
export const UNFINISHED_STATUSES: readonly TaskStatus[] = ["queued", "scheduled", "submitted", "running"];
const TERMINAL: ReadonlySet<TaskStatus> = new Set(["completed", "failed", "cancelled"]);
/** The providers whose rows may go to a Batch API. */
const BATCH_PROVIDERS = ["anthropic", "openai"] as const;
/** A row goes to a Batch API only with a deadline more than this far ahead. */
const BATCH_MIN_LEAD_MS = 24 * 60 * 60 * 1000;

/** The time one pass waits for forecasts; the rows it did not reach wait for the next pass. */
const PASS_PLAN_MS = 20_000;

/** How long a job waits after a run that this host could not start, before its next one may fail the same way: the time between two ticks of the daemon. */
const REFUSE_AGAIN_MS = 5 * 60 * 1000;

/** After this many tries a row whose usage window could not be planned again starts as it is. */
const REPAIR_TRIES = 3;
/** The same after this time, for a row whose turn to be planned did not come. */
const REPAIR_WAIT_MS = 10 * 60_000;

const DEFAULT_REGION = "US-CAL-CISO";
const MAX_HORIZON_HOURS = 72;
/** Ledger meta key holding the ISO time a ticker last ran. */
export const LAST_TICK_META_KEY = "last_tick_at";
/** Ledger meta key holding the ISO time of the last complete pass ({@link PassResult.complete}); a tick that is kept from its work moves only `last_tick_at`. */
export const LAST_PASS_META_KEY = "last_pass_at";

/**
 * The adapters map `tick` (and the expedite / retry / batch helpers) accept:
 * a provider name → adapter. A partial record so a caller can supply only the
 * providers it has configured; an unmapped provider fails the task with a
 * clear "no adapter configured" error rather than silently dropping it.
 */
export type TickAdapters = Partial<Record<ProviderName, ProviderAdapter>>;

/** Options of {@link Scheduler.tick}. */
export interface TickOptions {
  /**
   * Leave a due row whose provider has no adapter (and no routing candidate
   * with one) `scheduled` instead of failing it. For a host that serves no
   * LLM provider at all, such as the CLI tick with only command jobs: the
   * row waits for a host that can run it.
   */
  holdUnserved?: boolean;
  /**
   * Stop the tick cooperatively: once aborted, no further row is claimed,
   * submitted, dispatched or polled. A dispatch already running finishes
   * (its runner decides how a stop signal ends it); the tick returns what
   * it did so far. Rows it did not reach stay as they were.
   */
  signal?: AbortSignal;
  /**
   * Told of each run or batch call that completed or failed, in the order
   * they end, once its outcome is in the ledger and before the next row
   * starts. The tick does not wait for what the host does with it. A host
   * that passes it checks the carbon budget itself
   * ({@link Scheduler.checkCarbonBudget}); `tick` then does not.
   */
  onEnded?: (entry: TickResultEntry) => void;
  /** Called when a {@link Scheduler.pass} has claimed a row, before its work starts. */
  onClaim?: () => void;
}

/** A run or batch call that a pass started. */
export interface StartedRun {
  taskId: string;
  phase: HeldPhase;
  /**
   * Never rejects. Resolves once the work has ended and its outcome is in the
   * ledger; undefined when a failed batch submit put its row back in the
   * queue for a direct run, which is no outcome to report.
   */
  done: Promise<TickResultEntry | undefined>;
}

/** What one {@link Scheduler.pass} did. */
export interface PassResult {
  /** The rows it settled without a run: dead runs, refusals, deferrals. */
  entries: TickResultEntry[];
  /** The work it started, which goes on after the pass. */
  started: StartedRun[];
  /** The log lines of its sweeps. */
  messages: string[];
  /** Another process has the right to start work on this ledger ({@link Scheduler.takeWork}): nothing was claimed. */
  refused: boolean;
  /** It reached its end: no step failed, and each row it picked was claimed or got an answer. */
  complete: boolean;
}

/** Providers `enqueueProviderCall` accepts. Keep in sync with {@link ProviderName}. */
const SUPPORTED_PROVIDERS: ReadonlySet<ProviderName> = new Set([
  "anthropic",
  "openai",
  "gemini",
  "ollama",
  "claude-code",
]);

/** Thrown when no candidate window meets the user-supplied carbon budget. */
export class CarbonBudgetExceededError extends Error {
  constructor(public readonly minimumGCo2: number, public readonly budgetGCo2: number) {
    super(
      `No window inside the deadline keeps the task under ${budgetGCo2.toFixed(1)} gCO2e. ` +
        `Cheapest reachable window costs ${minimumGCo2.toFixed(1)} gCO2e.`,
    );
    this.name = "CarbonBudgetExceededError";
  }
}

/** Thrown when the supplied deadline cannot be parsed or is already in the past. */
export class InvalidDeadlineError extends Error {
  constructor(public readonly received: unknown) {
    super(`Invalid deadline: expected an ISO-8601 timestamp in the future, received ${JSON.stringify(received)}`);
    this.name = "InvalidDeadlineError";
  }
}

export interface SchedulerOptions {
  feed?: GridFeed;
  /**
   * Default region to use when DeferOptions does not name one. A getter is
   * called on every schedule, so a host can follow a changed setting
   * without a restart.
   */
  defaultRegion?: string | (() => string);
  /** If true (default), background loop ticks immediately on `defer`. */
  eager?: boolean;
  /**
   * Absolute path to a SQLite file for durable persistence. When set,
   * every state transition writes through to the on-disk audit ledger
   * and persisted records can be reloaded after restart via
   * `Scheduler.listPersistedTasks()` / `Scheduler.loadPersistedTask()`.
   * Omit for v0.1-style in-memory operation.
   */
  dbPath?: string;
  /** Inject a pre-built TaskStore. Mostly for tests. */
  store?: TaskStore;
  /**
   * Ed25519 receipt-signing configuration. By default the scheduler
   * signs every receipt with a per-installation keypair at
   * `~/.tidegap/signing.key` (lazily created on first dispatch). Pass:
   *   - `false` to disable signing entirely (receipts shipped without
   *     signature/signerPublicKey/signedAt fields — back to v0.10 shape).
   *   - `{ keyPath: "..." }` to override the keypair location (mostly
   *     for tests so each scheduler instance gets a fresh key).
   *
   * v0.11+.
   */
  signing?: false | { keyPath?: string };
  /**
   * Inject a pseudo-random number generator returning [0, 1). Defaults to
   * `Math.random`. Used by the cleanest-tolerance-band tie-break in every
   * committing scheduling path so a region's committed tasks spread across
   * the clean band instead of all landing on the single trough hour
   * (§2.1). A seeded PRNG makes window selection deterministic in tests.
   */
  rng?: () => number;
  /**
   * Aggregate carbon-budget alerts (ROADMAP item 4). When set, every
   * `tick()` that completes a receipt checks the configured rolling
   * window's total consumption (actual, falling back to estimated) against
   * `thresholdG` and, on the first crossing per (window, threshold), records
   * a DB marker and invokes {@link SchedulerOptions.onCarbonAlert}. Distinct
   * from the per-task `carbonBudgetG` hard cap. Requires a store (dbPath) —
   * the marker lives in the ledger. Omit to disable. A getter is called at
   * every check, so a long-lived host can follow a changed setting.
   */
  carbonBudget?: CarbonBudgetConfig | (() => CarbonBudgetConfig | undefined);
  /**
   * Hook fired exactly once per (window, threshold) when the aggregate
   * carbon budget is first crossed inside `tick()`. Receives the crossing
   * window, the threshold, the window's total consumption, and the id of the
   * task whose completion pushed it over. May be async; a throwing hook is
   * logged and swallowed so it can never disturb dispatch. No-op unless
   * `carbonBudget` is also set.
   */
  onCarbonAlert?: (alert: CarbonAlert) => void | Promise<void>;
  /**
   * Quota reset schedules (ui v2), read when a `repeat: "quota_reset"`
   * series rolls over: the successor's deadline is the label's next reset
   * minus the margin. Without it the successor falls back to +7 days and
   * the quota sweep corrects the drift. A getter, so a long-lived scheduler
   * sees config edits.
   */
  quotaConfig?: () => QuotaResetConfig;
  /**
   * The plugged-in limit-reset source for "Later → after limit reset"
   * (coherence KTD5), for example the CLI usage module's Claude reset.
   * A caller-given reset wins over it; a stored hint is the fallback.
   */
  limitReset?: LimitResetSource;
  /**
   * Who this scheduler's writes are recorded as in `task_events` (for
   * example `cli`, `tick`, `agent:mcp`). Default `system`. A mutation
   * method's own `{ actor }` wins.
   */
  actor?: TaskEventActor;
  /**
   * The machine's sleep counter (`boot_at`, `slept_ms`), read by the host
   * (the CLI tick). Stored on each `dispatched` event as `sleep`, so the job
   * sweep counts a run's age on awake time: a run the machine slept
   * through is not interrupted (`sleep-gap-is-not-a-dead-daemon.md`).
   */
  sleepCounter?: () => { boot_at: number; slept_ms: number } | null;
  /**
   * The locked tick this scheduler runs under: the CLI tick, which holds
   * `<ledger>.tick.lock`. Its details go on each `dispatched` event as
   * `tick`, and `tick()` first frees the one-off rows another tick left
   * `running` once that tick's process is gone; the job sweep frees job
   * rows by the same rule ({@link Scheduler.deadTickRun}). A host that does
   * not hold the lock leaves it out.
   */
  lockedTick?: LockedTick;
  /**
   * The run-limit settings of `~/.tidegap/config`, read at each run start, so
   * a change applies to the next run without a restart. Default: the core
   * reader of that file. A host passes its own to read another path.
   */
  runLimits?: () => RunLimitSettings;
  /** The run slots of a {@link Scheduler.pass}. Default 1. `tick` runs one row after another and reads no total. */
  maxRuns?: number;
}

/** The `tick` details of a `dispatched` event: the locked tick that ran the row. */
export interface TickDetails {
  /** Random, one per locked tick. */
  id: string;
  pid: number;
  /** ISO-8601 start of the tick's process, when the host could read it. */
  started_at?: string;
}

/** A locked tick: its details, and how to tell whether another tick's process still runs. */
export interface LockedTick {
  tick: TickDetails;
  /**
   * Whether the process `tick` names still runs, read through `probe` (the
   * tick's shared reads, so its `ps` reads count against the tick's budget):
   * the rule is core's `tickGone`. Undefined when the host cannot tell.
   */
  isRunning(tick: TickDetails, probe: OwnerProbe): boolean | undefined;
  /**
   * The start time of process `pid` from `ps`, ISO-8601; undefined when the
   * host cannot read it. The closure-owner check reads it ({@link ownerGone});
   * without it, only an owner pid no process has is proven gone.
   */
  startedAt?(pid: number): string | undefined;
  /**
   * Whether the child a run registered is gone. It only looks: no signal
   * beyond signal 0. Without it a run with a registered child is never
   * proven over ({@link runIsOver}), and its row stays.
   */
  child?(entry: RunEntry): ChildState;
}

/** The error of a closure task whose owner process ended before the task finished. */
export const CLOSURE_OWNER_GONE_ERROR =
  "interrupted: the process that held this task ended before the task finished. " +
  "A task queued with defer or enqueue (or schedule_task with dispatch=false) runs only in that process; queue it again to run it.";

/**
 * The `ps` time one tick spends on closure owners; past it, an owner's start
 * time reads as unknown and its row stays. Each read has its own 5 s timeout.
 */
const OWNER_PS_BUDGET_MS = 10_000;

/** How often a held run's row is read for a cancel, or any other move off `running`, by another writer. */
const RUN_STATUS_CHECK_MS = 10_000;

/** The tick result of a run stopped because its task was cancelled. */
const STOPPED_RUN_ERROR = "task was cancelled while running; its run was stopped";

/**
 * How a provider-call run failed, for {@link Scheduler.failRun}: the error,
 * the facts the failure class comes from, and extra keys for the event.
 */
interface RunFailure {
  error: string;
  /** The facts of the failure ({@link classifyFailure}); `{ permanent: true }` for a refusal. */
  facts: FailureFacts;
  /** Extra keys for the `failed` or `attempt_failed` event (`steps`, `stopped_by`, `reason`, ...). */
  details?: Record<string, unknown>;
  /** A final failure does not roll the series on (a missing adapter: a skip, not an outcome). */
  keepSeries?: boolean;
}

/** Per-call options of the task actions: who the change is recorded as. */
export interface ActorOptions {
  actor?: TaskEventActor;
}

/** What {@link Scheduler.retryTask} did: the run's result, or the task due now for the next tick. */
export type RetryResult = TickResultEntry | { taskId: string; status: "scheduled"; scheduledFor: string; error?: undefined };

/** What a row the tick holds is doing: a forced stop settles each phase its own way (batch 25 KTD4). */
type HeldPhase = "provider_call" | BatchPhase;

/** How a claim under the tick lock names the work, and which call started it. */
interface HoldIds {
  /** The run of a direct claim: each write of the run checks that it is still the row's newest dispatch. */
  dispatchId?: number;
  /** The identity of the register entry ({@link runKey}): each settling write and the removal compare it. */
  entryId?: RunKey;
  /** A pass started it: `record` is the run's own copy, and an outcome the ledger refuses waits in `unwritten`. */
  ofPass?: boolean;
}

/** A row the tick holds. */
interface HeldRun extends HoldIds {
  record: TaskRecord<unknown>;
  phase: HeldPhase;
  /** The write of an outcome the ledger refused: the run keeps its slot and its entry until a pass stores it. True when it hit. */
  unwritten?: () => boolean;
  /** `unwritten` missed, or the process ends without it: nobody may report the outcome. */
  dropped?: boolean;
  /** Writes the result file, once `unwritten` is stored. */
  writeFile?: () => Promise<void>;
  /** Ends the wait of {@link Scheduler.holding} for `unwritten`. */
  settled?: () => void;
  /** Ends a call to a provider that is under way, and settles the run as interrupted ({@link Scheduler.stopCalls}); absent for work that has no such call now. */
  interrupt?: () => void;
  /** This process stopped the run (a time limit, a cancel, its own stop) instead of seeing it end: its child may still be ending. */
  stopped?: boolean;
}

/** What a provider-call row's dispatch does: a run, or why there is none. */
type PreparedRun =
  | { run: true; spec: ProviderCallSpec; adapter: ProviderAdapter; limits: ResolvedRunLimits; routingDecision?: RoutingDecision }
  | { run: false; failure: RunFailure }
  /** An earlier task of this tick met the usage limit of the same model. */
  | { run: false; deferUntil: Date; reason: string };

type DueRecord = TaskRecord<unknown> & { scheduledFor: string };

type RefusedRun = Extract<PreparedRun, { run: false }>;

/** What the claims of one tick or pass share. */
interface ClaimContext {
  /** A pass checks {@link Scheduler.takeWork} before its first claim, and the ledger checks it again in each one. Undefined: not asked yet. */
  mayWork?: boolean;
  /** Set for a pass. */
  checkRight?: boolean;
  adapters: TickAdapters;
  /** The rows whose wait is logged. */
  waiting: Set<string>;
  deferrals?: UsageDeferrals;
  maxRuns?: number;
  windowPassed?: (row: TaskRecord<unknown>) => boolean;
  onClaim?: () => void;
  /** A claim threw: its row was neither claimed nor answered. */
  unanswered?: boolean;
  /** The ledger was busy at a claim, which can block for seconds: a pass tries no other one. */
  busy?: boolean;
}

/** What {@link Scheduler.claimRun} read and wrote; no `dispatchId`: nothing was written, the row gets no run. */
interface DirectClaim {
  prepared: PreparedRun;
  dispatchId?: number;
}

export class Scheduler {
  private readonly feed: GridFeed;
  private readonly defaultRegionOption: string | (() => string);
  private readonly rng: () => number;
  private readonly tasks = new Map<string, TaskRecord<unknown>>();
  private readonly pendingTimers = new Map<string, NodeJS.Timeout>();
  private readonly resolvers = new Map<
    string,
    { resolve: (v: unknown) => void; reject: (e: unknown) => void }
  >();
  private readonly bodies = new Map<string, DeferrableTask<unknown>>();
  /** Rows a tick moved to `running` whose dispatch has not settled (KTD12), and what each is doing. */
  private readonly held = new Map<string, HeldRun>();
  /** The run of each private row copy a pass made: a late write of a stopped call must not pass as the run that holds the row now. */
  private readonly runOfCopy = new WeakMap<TaskRecord<unknown>, HeldRun>();
  /** A pass said that the register cannot be read. */
  private toldUnreadable = false;
  /** When a pass last failed a run of the job because this host could not start it ({@link mayRefuse}). */
  private readonly refusedJobs = new Map<string, number>();
  /** Failed attempts per task without a ledger, where no `attempt_failed` event is stored to count. */
  private readonly attemptsWithoutLedger = new Map<string, number>();
  private readonly store: TaskStore | undefined;
  // Mutable: a single load failure disables signing for the rest of
  // this scheduler instance (see `getSigningKey`).
  private signingConfig: false | { keyPath?: string };
  private signingKey: SigningKeyPair | undefined;
  private readonly carbonBudgetOption: SchedulerOptions["carbonBudget"];
  private readonly onCarbonAlert:
    | ((alert: CarbonAlert) => void | Promise<void>)
    | undefined;
  private readonly quotaConfig: (() => QuotaResetConfig) | undefined;
  private readonly limitReset: LimitResetSource | undefined;
  private readonly actor: TaskEventActor;
  private readonly sleepCounter: SchedulerOptions["sleepCounter"];
  private readonly lockedTick: LockedTick | undefined;
  /** The process reads of the current tick ({@link tickProbe}); a new tick starts with none. */
  private probe: OwnerProbe | undefined;
  private readonly runLimitSettings: () => RunLimitSettings;
  private readonly maxRuns: number;
  /** What passes remember between each other: the batch lane, the usage limits met, the rows whose forecast is still out, and since when and how often passes tried to plan a passed usage window again. */
  private readonly batchLane = new BatchLane();
  private readonly usageHolds = new UsageHolds();
  private readonly planningRows = new Set<string>();
  private repairs = new Map<string, { tries: number; since: number }>();
  /** The due rows the last pass looked at, each with its planned start. */
  private seenDue = new Set<string>();
  /** The due rows that the passes said are waiting, so that each wait is one log line. */
  private readonly toldWaiting = new Set<string>();
  /** This tick took the right of {@link takeWork} and did not give it back. */
  private tookWork = false;

  private defaultRegion(): string {
    const option = this.defaultRegionOption;
    return typeof option === "function" ? option() : option;
  }

  private carbonBudget(): CarbonBudgetConfig | undefined {
    const option = this.carbonBudgetOption;
    return typeof option === "function" ? option() : option;
  }

  constructor(opts: SchedulerOptions = {}) {
    this.feed = opts.feed ?? mockGridFeed();
    this.defaultRegionOption = opts.defaultRegion ?? DEFAULT_REGION;
    this.rng = opts.rng ?? Math.random;
    if (opts.store) {
      this.store = opts.store;
    } else if (opts.dbPath) {
      this.store = new TaskStore({ dbPath: opts.dbPath });
    }
    this.signingConfig = opts.signing ?? {};
    this.carbonBudgetOption = opts.carbonBudget;
    this.onCarbonAlert = opts.onCarbonAlert;
    this.quotaConfig = opts.quotaConfig;
    this.limitReset = opts.limitReset;
    this.actor = opts.actor ?? "system";
    this.lockedTick = opts.lockedTick;
    this.sleepCounter = opts.sleepCounter;
    this.runLimitSettings = opts.runLimits ?? (() => loadRunLimitSettings());
    this.maxRuns = opts.maxRuns ?? 1;
  }

  /**
   * The time limits a run of `spec` gets if it starts now: the stored
   * values, then the settings, then the defaults. A settings read that
   * throws gives the stored values and the defaults.
   */
  runLimitsFor(spec: Pick<ProviderCallSpec, "provider" | "caps" | "summarize">): ResolvedRunLimits {
    return resolveTaskRunLimits(spec, this.settingsNow());
  }

  /** A task's time limits as views show them: the ones its newest run recorded, else the ones a run now gets. */
  taskRunLimits(record: TaskRecord<unknown>, events: readonly TaskEvent[] = this.listTaskEvents(record.taskId)): TaskRunLimitsView {
    return taskRunLimitsView(record.bodyJson, events, this.settingsNow());
  }

  /** The run-limit settings now; a reader that throws gives none (the stored values and the defaults apply). */
  private settingsNow(): RunLimitSettings {
    try {
      return this.runLimitSettings();
    } catch {
      return { values: {}, ignored: [] };
    }
  }

  /**
   * Compute the current aggregate carbon-budget status (ROADMAP item 4)
   * over this scheduler's ledger, or `undefined` when no budget is
   * configured or there is no store to read. Read-only; used by
   * `check_queue_status` and callers that want the used/threshold/percent
   * figure without ticking.
   */
  getCarbonBudgetStatus(
    at: Date = new Date(),
  ): import("./budget.js").CarbonBudgetStatus | undefined {
    const budget = this.carbonBudget();
    if (!budget || !this.store) return undefined;
    const rows = this.completedInWindow(this.store, budget.windowKind, at);
    const usage = carbonBudgetUsage(rows, budget.windowKind, at);
    let alerted = false;
    try {
      alerted = this.store.hasBudgetAlert(
        budget.windowKind,
        usage.windowStart,
        budget.thresholdG,
      );
    } catch {
      // best-effort: a probe failure just reports "not yet alerted"
    }
    const pct =
      budget.thresholdG > 0
        ? Math.round((usage.usedG / budget.thresholdG) * 100)
        : 0;
    return {
      windowKind: budget.windowKind,
      windowStart: usage.windowStart,
      windowEnd: usage.windowEnd,
      thresholdG: budget.thresholdG,
      usedG: usage.usedG,
      pct,
      taskCount: usage.taskCount,
      exceeded: usage.usedG >= budget.thresholdG,
      alerted,
    };
  }

  /**
   * The completed rows that can count in the budget window of `kind`
   * containing `at`: a run's receipt (`ranAt`) is written before its row
   * completes, so `completed_at` is at or after the window start (less
   * {@link COMPLETED_SINCE_SLACK_MS}). The window test on `ranAt` stays with
   * the caller.
   */
  private completedInWindow(store: TaskStore, kind: CarbonBudgetWindowKind, at: Date): TaskRecord<unknown>[] {
    const since = windowBounds(kind, at).start.getTime() - COMPLETED_SINCE_SLACK_MS;
    return store.list({ status: "completed", completedSince: new Date(since).toISOString() });
  }

  /**
   * Check whether the completions of a tick pushed the configured rolling
   * window over its threshold, and fire the alert hook exactly once per
   * (window, threshold). `completedTaskIds` are the completed runs not
   * checked yet, in the order they ended, so the alert names the run that
   * crossed it. Called from `tick`, or by the host that reports each run as
   * it ends ({@link TickOptions.onEnded}), so expedite / retry / closure
   * dispatch do NOT fire alerts — they
   * still count toward consumption, but the alert is a tick-time signal.
   *
   * Idempotency + the multi-process double-fire guard live in the DB marker
   * (`recordBudgetAlert`): only the caller that inserts the row invokes the
   * hook. A restart re-runs this harmlessly — the marker is already there.
   */
  async checkCarbonBudget(completedTaskIds: readonly string[]): Promise<void> {
    const budget = this.carbonBudget();
    if (!budget || !this.store || completedTaskIds.length === 0) return;
    const at = new Date();
    let rows: TaskRecord<unknown>[];
    try {
      rows = this.completedInWindow(this.store, budget.windowKind, at);
    } catch {
      return;
    }
    const usage = carbonBudgetUsage(rows, budget.windowKind, at);
    if (usage.usedG < budget.thresholdG) return;
    // Attribute the crossing honestly: replay this tick's completions on top
    // of the pre-tick baseline and take the first one to tip the window over.
    const { start, end } = windowBounds(budget.windowKind, at);
    const startMs = start.getTime();
    const endMs = end.getTime();
    const completedSet = new Set(completedTaskIds);
    const gramsById = new Map<string, number>();
    let baseline = 0;
    for (const row of rows) {
      if (!row.receipt?.ranAt) continue;
      const t = new Date(row.receipt.ranAt).getTime();
      if (Number.isNaN(t) || t < startMs || t >= endMs) continue;
      const g = receiptCarbonG(row.receipt);
      if (completedSet.has(row.taskId)) {
        gramsById.set(row.taskId, g);
      } else {
        baseline += g;
      }
    }
    let running = baseline;
    let crossingId: string | undefined;
    for (const id of completedTaskIds) {
      running += gramsById.get(id) ?? 0;
      if (running >= budget.thresholdG) {
        crossingId = id;
        break;
      }
    }
    crossingId ??= completedTaskIds[completedTaskIds.length - 1]!;
    let fired = false;
    try {
      fired = this.store.recordBudgetAlert(
        budget.windowKind,
        usage.windowStart,
        budget.thresholdG,
        usage.usedG,
        crossingId,
        new Date().toISOString(),
      );
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[tidegap/scheduler] failed to record carbon-budget alert marker: ${describeErr(err)}`,
      );
      return;
    }
    if (!fired) return;
    const alert: CarbonAlert = {
      windowKind: budget.windowKind,
      windowStart: usage.windowStart,
      thresholdG: budget.thresholdG,
      actualG: usage.usedG,
      taskIdThatCrossed: crossingId,
    };
    try {
      await this.onCarbonAlert?.(alert);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[tidegap/scheduler] onCarbonAlert hook threw (${describeErr(err)}); ignoring`,
      );
    }
  }

  /**
   * Lazy-load the signing keypair the first time a receipt needs to be
   * signed. Returns undefined when signing is disabled or a fatal error
   * is encountered while loading; the scheduler then drops back to v0.10
   * unsigned receipts rather than failing the dispatch.
   */
  private getSigningKey(): SigningKeyPair | undefined {
    if (this.signingConfig === false) return undefined;
    if (this.signingKey) return this.signingKey;
    try {
      this.signingKey = loadOrCreateSigningKey({
        privateKeyPath: this.signingConfig.keyPath,
      });
      return this.signingKey;
    } catch (err) {
      // The receipt remains valid — it just goes out unsigned. Log to
      // stderr once so operators notice without crashing dispatch.
      // eslint-disable-next-line no-console
      console.warn(
        `[tidegap/scheduler] failed to load signing key, receipts will go out unsigned: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      this.signingConfig = false;
      return undefined;
    }
  }

  /** Sign a receipt if signing is enabled; otherwise return it unchanged. */
  private maybeSign(receipt: CarbonReceipt): CarbonReceipt {
    const key = this.getSigningKey();
    if (!key) return receipt;
    return signReceipt(receipt, key);
  }

  /** Reload a previously-persisted task by id. */
  loadPersistedTask<T>(taskId: string): TaskRecord<T> | undefined {
    return this.store?.get(taskId) as TaskRecord<T> | undefined;
  }

  /** Snapshot every persisted task (queued, running, completed, failed), or those `filter` matches. */
  listPersistedTasks(filter?: TaskListFilter): TaskRecord<unknown>[] {
    return this.store?.list(filter) ?? [];
  }

  /**
   * Mark a finished task read (v0.17). Returns true iff this call set the
   * marker. No-op without a store, for unfinished tasks, or when already read.
   */
  markTaskRead(taskId: string, at: Date = new Date()): boolean {
    const changed = this.store?.markRead(taskId, at) ?? false;
    if (changed) {
      const cached = this.tasks.get(taskId);
      if (cached) cached.readAt = at.toISOString();
    }
    return changed;
  }

  /** Clear a task's read marker (v0.17). Returns true iff it was set. */
  markTaskUnread(taskId: string): boolean {
    const changed = this.store?.markUnread(taskId) ?? false;
    const cached = this.tasks.get(taskId);
    if (cached) cached.readAt = undefined;
    return changed;
  }

  /** A task's events from the ledger, oldest first; [] without a store. */
  listTaskEvents(taskId: string, opts: { limit?: number } = {}): TaskEvent[] {
    return this.store?.listTaskEvents(taskId, opts) ?? [];
  }

  /** Record that a ticker ran at `at` (ledger meta `last_tick_at`). No-op without a store. */
  recordTickRun(at: Date = new Date()): void {
    this.store?.setMeta(LAST_TICK_META_KEY, at.toISOString());
  }

  /** When a ticker (`tidegap tick` or the OpenClaw loop) last ran, if ever recorded. */
  lastTickAt(): string | undefined {
    return this.store?.getMeta(LAST_TICK_META_KEY);
  }

  /** The ledger this scheduler writes through to, if any. Jobs live there too. */
  ledger(): TaskStore | undefined {
    return this.store;
  }

  /**
   * Insert one job occurrence and plan it (floating recurring jobs, KTD4).
   * The row is built here, not through `enqueueProviderCall` (which refuses
   * `provider: "command"`): `scheduled`, `notBefore = earliest`,
   * `scheduledFor = earliest + 1 min` (never equal to `notBefore`, which
   * would read as an exact pin), the slot deadline with no widening,
   * `repeat = none` and no series, so `rollSeries` never touches it. The
   * insert is `insertIfAbsent` on the derived id; returns false, writing
   * nothing, when the row exists. Planning picks the cleanest forecast hour
   * inside `[earliest, deadline]`, or leaves the row unplanned for
   * `replanSweep` when the forecast does not reach it (or fails).
   *
   * `runNow` (a job's extra run): the row is due now as a run-now row is
   * (`scheduledFor` now, no `notBefore`, `intensitySource: "expedited"`, so
   * never the Batch API), with no planning; `actor` is on its `created` event.
   * `plan: false` leaves the row at its fallback time for `replanSweep`.
   */
  async materializeOccurrence(
    occ: {
      taskId: string;
      jobId: string;
      earliest: string;
      deadline: string;
      title: string;
      /** The job's title source; undefined (a job an older version wrote) leaves the run's NULL. */
      titleSource?: TitleSource;
      bodyJson: string;
      originHost?: TaskRecord["originHost"];
      originCwd?: string;
      /** The session a bound job wakes; its runs become that session's notices (KTD7). */
      originSessionId?: string;
    },
    details: Record<string, unknown>,
    opts: { runNow?: { actor?: string }; plan?: boolean } = {},
  ): Promise<boolean> {
    if (!this.store) throw new Error("materializeOccurrence: jobs need a ledger (dbPath)");
    const earliestMs = Date.parse(occ.earliest);
    const deadlineMs = Date.parse(occ.deadline);
    const record: TaskRecord<unknown> = {
      taskId: occ.taskId,
      status: "scheduled",
      enqueuedAt: new Date().toISOString(),
      region: this.defaultRegion(),
      bodyJson: occ.bodyJson,
      deadline: new Date(deadlineMs).toISOString(),
      ...(opts.runNow
        ? { scheduledFor: new Date().toISOString(), intensitySource: "expedited" as const }
        : { notBefore: new Date(earliestMs).toISOString(), scheduledFor: new Date(Math.min(earliestMs + MINUTE_MS, deadlineMs)).toISOString() }),
      title: occ.title,
      titleSource: occ.titleSource,
      originHost: occ.originHost,
      originCwd: occ.originCwd,
      ...(occ.originSessionId ? { originSessionId: occ.originSessionId } : {}),
      repeat: "none",
      jobId: occ.jobId,
    };
    const created = this.eventFor(undefined, record, { kind: "created", actor: opts.runNow?.actor ?? "system", details });
    if (!this.store.insertIfAbsent(record, created)) return false;
    if (record.originSessionId) this.store.startSessionNotices(new Date(record.enqueuedAt));
    this.cacheRow(record);
    if (opts.runNow || opts.plan === false) return true;
    try {
      await this.scheduleProviderCall(record.taskId, new Date(deadlineMs));
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[tidegap/scheduler] could not plan job occurrence ${record.taskId}: ${describeErr(err)}; replanSweep plans it later`,
      );
    }
    return true;
  }

  /**
   * Defer a task. Returns a promise that resolves with the task's eventual
   * result when Tidegap dispatches it.
   *
   * For testing / synchronous workflows, see `enqueue` + `tick` + `flush`.
   */
  async defer<T>(task: DeferrableTask<T>, opts: DeferOptions = {}): Promise<T> {
    const record = this.enqueue(task, opts);
    return new Promise<T>((resolve, reject) => {
      this.resolvers.set(record.taskId, {
        resolve: resolve as (v: unknown) => void,
        reject,
      });
    });
  }

  /**
   * Enqueue a task without awaiting it. Returns the TaskRecord immediately
   * with status "queued". Mostly used by the MCP server, which returns the
   * task_id to the caller and lets them poll.
   */
  enqueue<T>(task: DeferrableTask<T>, opts: DeferOptions = {}): TaskRecord<T> {
    const deadline = normalizeDeadline(opts.deadline);
    if (opts.taskId !== undefined) {
      if (typeof opts.taskId !== "string" || opts.taskId.length === 0) {
        throw new Error(`Invalid taskId: must be a non-empty string`);
      }
      // Check both the in-memory map and the durable store: a fresh
      // process re-using an old id must not silently overwrite a
      // persisted (possibly completed + signed) ledger row.
      if (this.tasks.has(opts.taskId) || this.store?.get(opts.taskId)) {
        throw new Error(`Task id "${opts.taskId}" is already in the queue`);
      }
    }
    validateDeadlineKind(opts);
    if (validateRepeat(opts.repeat) !== "none") {
      throw new Error(
        `repeat ${JSON.stringify(opts.repeat)} needs a provider-call task; closure tasks cannot repeat`,
      );
    }
    const taskId = opts.taskId ?? `t-${randomUUID()}`;
    const region = opts.region ?? this.defaultRegion();
    const record: TaskRecord<T> = {
      taskId,
      status: "queued",
      enqueuedAt: new Date().toISOString(),
      region,
      carbonBudgetG: opts.carbonBudgetG,
      deadline: deadline.toISOString(),
      ...titled(opts.title !== undefined ? deriveTitle(opts.title) : undefined, "typed"),
      ...identityFields(taskId, opts),
    };
    // Ledger first: a write that fails (a busy ledger) leaves nothing in memory.
    // The row has no body, so only this process can run it: its `created`
    // event names this process as the owner.
    this.store?.upsert(
      record,
      this.eventFor(undefined, record, { kind: "created", actor: opts.actor, details: { owner: ownProcess() } }),
    );
    this.tasks.set(taskId, record);
    this.bodies.set(taskId, task as DeferrableTask<unknown>);
    // Fire-and-forget, but never unhandled: a rejecting grid feed (or any
    // scheduling error) must fail the task — rejecting the defer() promise
    // — instead of crashing the process with an unhandledRejection.
    this.schedule(taskId, deadline).catch((err) => this.failClosure(taskId, err));
    return record;
  }

  /**
   * Enqueue a persistent provider-call task. The body is JSON-serialized
   * into the SQLite ledger, so the task survives the enqueuing process
   * exiting — `Scheduler.tick(adapters)`, typically invoked from
   * `tidegap tick` on a cron, can rehydrate the spec and dispatch it.
   *
   * Unlike `enqueue`, no in-process closure is registered; the scheduler
   * does NOT call `dispatch` for these tasks at the chosen window. They
   * are exclusively driven by `tick` so that any process (this one, or a
   * later cron-tick) can pick them up.
   */
  async enqueueProviderCall(
    spec: ProviderCallSpec,
    opts: DeferOptions = {},
  ): Promise<TaskRecord<unknown>> {
    return this.enqueueProviderCallTitled(spec, opts);
  }

  /**
   * {@link enqueueProviderCall}, where `givenSource` is the source of a
   * non-blank `opts.title` the caller did not type itself (a reply's
   * `Re: <parent title>` takes its parent's).
   */
  private async enqueueProviderCallTitled(
    spec: ProviderCallSpec,
    opts: DeferOptions,
    givenSource: TitleSource = "typed",
  ): Promise<TaskRecord<unknown>> {
    if (spec.type !== "provider_call") {
      throw new Error(
        `enqueueProviderCall: spec.type must be "provider_call", got ${JSON.stringify((spec as { type?: unknown }).type)}`,
      );
    }
    if (!SUPPORTED_PROVIDERS.has(spec.provider)) {
      throw new Error(
        `enqueueProviderCall: unsupported provider ${JSON.stringify(spec.provider)}`,
      );
    }
    if (typeof spec.model !== "string" || spec.model.length === 0) {
      throw new Error("enqueueProviderCall: spec.model must be a non-empty string");
    }
    if (typeof spec.prompt !== "string" || spec.prompt.length === 0) {
      throw new Error("enqueueProviderCall: spec.prompt must be a non-empty string");
    }
    if (spec.caps !== undefined) {
      spec = { ...spec, caps: checkedCaps(spec.caps, MODEL_CALL_CAPS_KEYS, "enqueueProviderCall") };
    }
    const checked = checkedHandoff(spec, opts, "enqueueProviderCall");
    if (checked.tools !== undefined) {
      const toolsError = claudeCodeToolsError(checked.tools);
      if (toolsError) throw new Error(`enqueueProviderCall: ${toolsError}`);
    }
    // The title is never rewritten at terminal transitions, so it is stored
    // redacted from the start (same patterns as the receipt prompt).
    // A blank title falls back to the prompt.
    const given = opts.title !== undefined ? deriveTitle(opts.title, spec.redactInReceipt) : undefined;
    return this.insertProviderCall(
      checked,
      opts,
      given !== undefined ? titled(given, givenSource) : titled(deriveTitle(spec.prompt, spec.redactInReceipt), "derived"),
    );
  }

  /**
   * Queue a one-off shell command (`tidegap queue add --runner command`):
   * the row of a command job run (`provider: "command"`, `model: "none"`,
   * an empty prompt) with `command.origin: "cli"` and no job id, planned
   * like any provider call. Only the CLI tick's command adapter runs it.
   * Checks: a command of 1 to 32,000 characters, an existing absolute
   * folder, valid caps, and the result path rules. Only the caps the caller
   * set are stored; the time limits not set come from the settings when the
   * run starts. `enqueueProviderCall` keeps refusing `command`, and
   * `retryTask` refuses these rows: running a shell command again is the
   * user's call.
   */
  async enqueueCommandTask(
    task: {
      run: string;
      cwd: string;
      caps?: Partial<JobCaps>;
      resultPath?: string;
      /** The checked agent session that queued it, for its notice. */
      origin?: ProviderCallOrigin;
      /** Wake that session when the task finishes; needs `origin` and `opts.originSessionId`. */
      wake?: boolean;
    },
    opts: DeferOptions = {},
  ): Promise<TaskRecord<unknown>> {
    if (typeof task.run !== "string" || task.run.trim() === "") {
      throw new Error("enqueueCommandTask: the command must be a non-empty string");
    }
    if (task.run.length > COMMAND_MAX_CHARS) {
      throw new Error(`enqueueCommandTask: the command is longer than ${COMMAND_MAX_CHARS} characters`);
    }
    const cwdError = handoffCwdError(task.cwd, "command");
    if (cwdError) throw new Error(`enqueueCommandTask: ${cwdError}`);
    const caps = checkedCaps(task.caps, JOB_CAPS_KEYS, "enqueueCommandTask");
    if (task.resultPath !== undefined) {
      const pathError = resultPathError(task.resultPath, { cwd: task.cwd, originCwd: opts.originCwd });
      if (pathError) throw new Error(`enqueueCommandTask: ${pathError}`);
    }
    const wakeRefused = wakeError(task.wake, task.origin, opts.originSessionId);
    if (wakeRefused) throw new Error(`enqueueCommandTask: ${wakeRefused}`);
    const handoff = {
      ...(task.resultPath !== undefined ? { resultPath: task.resultPath } : {}),
      ...(task.wake === true ? { wake: true } : {}),
    };
    const spec: ProviderCallSpec = {
      type: "provider_call",
      provider: "command",
      model: "none",
      prompt: "",
      command: { run: task.run, cwd: task.cwd, secrets: [], origin: "cli" },
      caps,
      ...(Object.keys(handoff).length > 0 ? { handoff } : {}),
      ...(task.origin ? { origin: task.origin } : {}),
    };
    // A blank title gives no title (not the command), as it always has.
    return this.insertProviderCall(spec, opts, titled(deriveTitle(opts.title ?? task.run), opts.title !== undefined ? "typed" : "derived"));
  }

  /** Insert a checked provider-call row with its `created` event, then plan its window. */
  private async insertProviderCall(
    spec: ProviderCallSpec,
    opts: DeferOptions,
    titled: Pick<TaskRecord<unknown>, "title" | "titleSource">,
  ): Promise<TaskRecord<unknown>> {
    const requested = normalizeDeadline(opts.deadline);
    const notBefore = earliestStart(opts.notBefore);
    const start = notBefore ? startFields(notBefore.getTime(), requested.getTime()) : undefined;
    const deadline = start ? new Date(start.deadline) : requested;
    if (opts.taskId !== undefined) {
      if (typeof opts.taskId !== "string" || opts.taskId.length === 0) {
        throw new Error(`Invalid taskId: must be a non-empty string`);
      }
      // A persisted row with this id (possibly completed + signed) is
      // refused by the insert-once below, with the same error, so a given
      // id costs no extra ledger read.
      if (this.tasks.has(opts.taskId)) {
        throw new Error(`Task id "${opts.taskId}" is already in the queue`);
      }
    }
    validateDeadlineKind(opts);
    if (validateRepeat(opts.repeat) === "quota_reset" && opts.deadlineKind !== "quota_reset") {
      throw new Error(`repeat "quota_reset" needs deadlineKind "quota_reset" and a quotaProvider label`);
    }
    const taskId = opts.taskId ?? `t-${randomUUID()}`;
    const region = opts.region ?? this.defaultRegion();
    const record: TaskRecord<unknown> = {
      taskId,
      status: "queued",
      enqueuedAt: new Date().toISOString(),
      region,
      carbonBudgetG: opts.carbonBudgetG,
      bodyJson: JSON.stringify(spec),
      deadline: deadline.toISOString(),
      ...titled,
      ...identityFields(taskId, opts),
    };
    if (start) {
      record.notBefore = start.notBefore;
      record.scheduledFor = start.scheduledFor;
    }
    // Insert once: a row with this id, from an earlier run or another
    // process, keeps its row. Ledger first: an insert that fails (a busy
    // ledger) leaves nothing in memory.
    const created = this.eventFor(undefined, record, {
      kind: "created",
      actor: opts.actor,
      details: opts.parentTaskId ? { parent_task_id: opts.parentTaskId } : {},
    });
    if (this.store && !this.store.insertIfAbsent(record, created)) {
      throw new Error(`Task id "${taskId}" is already in the queue`);
    }
    this.tasks.set(taskId, record);
    // A task from a session counts for that session's notices even when the
    // first notice query runs only after it finished.
    if (record.originSessionId) this.store?.startSessionNotices(new Date(record.enqueuedAt));
    // Schedule a carbon window but DO NOT register an in-process timer that
    // calls `dispatch` — provider-call tasks are driven exclusively by
    // `Scheduler.tick`. We still write `scheduled` + `scheduledFor` so the
    // ledger reflects the chosen window and so `tick` can compare against
    // `Date.now()`.
    try {
      await this.scheduleProviderCall(taskId, deadline);
    } catch (err) {
      // A scheduling failure after the queued-row upsert must not strand
      // a permanently-"queued" row in the ledger. Queued only: a row
      // another process ran or moved during the forecast keeps that write.
      try {
        this.failTask(taskId, err instanceof Error ? err : new Error(String(err)), ["queued"]);
      } catch (failErr) {
        // The ledger refused the fail too (busy): the cached copy may hold
        // a window the ledger never got, so the next read takes the row.
        this.tasks.delete(taskId);
        throw failErr;
      }
      throw err;
    }
    return record;
  }

  /**
   * Drain due provider-call tasks against the supplied adapters. Returns a
   * `TickResult` summarising what happened. Closure-based tasks
   * (`enqueue` / `defer`) are NOT touched by this method — only this
   * process can run those.
   *
   * One row after another, and it returns once all have ended. It is for
   * hosts without the tick lock, such as OpenClaw and callers of the library;
   * `tidegap tick` makes passes ({@link pass}).
   */
  async tick(adapters: TickAdapters, opts: TickOptions = {}): Promise<TickResult> {
    const results: TickResultEntry[] = [];
    let dispatched = 0;
    let failed = 0;
    let deferred = 0;
    let retrying = 0;
    let inspected = 0;
    // Provider and model → retryAt after its first defer this tick: later due
    // tasks on that provider and model defer to the same time without a
    // dispatch (KTD7.4). Keyed by model too: a spent per-model window (for
    // example a weekly "Fable" limit) must not hold back the other models.
    const deferrals = new Map<string, Date>();
    const count = (entry: TickResultEntry) => {
      if (entry.status === "completed") dispatched++;
      else if (entry.status === "deferred") deferred++;
      else if (entry.status === "retrying") retrying++;
      else failed++;
    };
    const add = (entry: TickResultEntry) => {
      results.push(entry);
      if (entry.status !== "submitted") count(entry);
      if (entry.status === "completed" || entry.status === "failed") opts.onEnded?.(entry);
    };

    const unreadable = this.store && this.liveRuns(this.store).unreadable;
    if (unreadable !== undefined) {
      // eslint-disable-next-line no-console
      console.warn(`[tidegap/scheduler] tick: ${unreadable}`);
      return { inspected, dispatched, failed, results, batchSubmitted: 0, batchPolled: 0, deferred, retrying };
    }

    // ---- (0) Rows a dead tick left running, under the tick lock only ----
    this.probe = undefined;
    for (const entry of this.freeDeadTickRuns()) {
      add(await this.planRetryWindow(entry));
    }

    // ---- (1) Batch-submit sweep, BEFORE the due sweep ----
    // A batch-eligible task's deferral mechanism IS the Batch API: the
    // provider runs it within its own 24h SLA and picks the execution
    // hour. We deliberately do NOT wait for a clean local window — the
    // whole point is to submit early and let the provider place the run.
    // Carbon scoring does not apply to batch-routed tasks (the provider
    // owns the hour); cost does (50% off). See §0.1.
    let batchSubmitted = 0;
    // Tasks submitted in THIS tick must not be polled in the same tick's
    // poll sweep — submit and poll are distinct ticks (the provider needs
    // time to start the batch).
    const submittedThisTick = new Set<string>();
    // Job rows held back this tick: a due row the Batch API could take meets
    // both sweeps, and its wait is logged once.
    const waiting = new Set<string>();
    // The rows this scheduler held before the tick, in cache order. Both
    // sweeps below visit them first, then the rest in ledger order. For a
    // scheduler's first tick (`tidegap tick`) that is the order the full
    // read gave. A long-lived scheduler (OpenClaw) cached every scheduled row
    // at each full read; it now caches another process's row only once a
    // narrow read returns it, so such a row can come after a row this
    // process queued later.
    const known = new Set(this.tasks.keys());
    const unqueued: UnqueuedRun[] = [];
    for (const record of this.collectBatchSubmitCandidates(adapters, known)) {
      if (opts.signal?.aborted) break;
      // Reuse the scheduled→running claim so a racing tick can't submit
      // the same row twice (double-billed batch). In-memory-only mode
      // has no cross-process race, so claim only when a store exists.
      let entryId: RunKey | undefined;
      if (this.store && this.lockedTick) {
        entryId = this.claimBatch(this.store, this.lockedTick, "batch_submit", record, { adapters, waiting });
        if (entryId === undefined) continue;
      } else if (this.store) {
        if (!this.claimForTick(this.store, record, waiting, " for batch submit")) continue;
        // The claim succeeded on the stored row; re-read it so a write from
        // another process (run now, reschedule) since our list is honoured.
        // If the fresh row no longer qualifies for the Batch API, it goes
        // back to `scheduled`; the due sweep below takes it when it is due.
        this.reloadClaimed(record);
        if (!this.isBatchCandidate(record, adapters, Date.now())) {
          this.releaseClaim(record);
          continue;
        }
      } else {
        // In-memory guard: flip to running so a re-entrant tick skips it.
        if (record.status !== "scheduled") continue;
        record.status = "running";
      }
      const entry = await this.holding(record, "batch_submit", () => this.submitBatch(record, adapters, unqueued), { entryId });
      // Back in the queue for a direct run, or about to be: the due sweep below takes it.
      if (!entry) continue;
      inspected++;
      add(entry);
      if (entry.status === "submitted") {
        batchSubmitted++;
        submittedThisTick.add(record.taskId);
      }
    }
    for (const entry of queueAgain(unqueued)) {
      inspected++;
      add(entry);
    }

    // ---- (2) Due sweep (sync provider calls) ----
    for (const record of this.dueRows(adapters, opts, known)) {
      if (opts.signal?.aborted) break;
      // Row-level claim: only one tick gets to dispatch this task. If
      // the store is configured, the claim is also visible to other
      // processes pointing at the same SQLite file (e.g. an
      // interactive `tidegap tick` racing the launchd cron).
      // A locked tick's claim also names the owner of the run.
      let claim: DirectClaim | undefined;
      if (this.store && this.lockedTick) {
        claim = this.claimRun(this.store, this.lockedTick, record, { adapters, waiting, deferrals });
        if (!claim) continue;
      } else if (this.store) {
        if (!this.claimForTick(this.store, record, waiting)) continue;
        // Re-read after the claim (KTD1): a reschedule written between our
        // list and the claim must not be dispatched on the old time.
        this.reloadClaimed(record);
        if (!isDue(record, Date.now())) {
          this.releaseClaim(record);
          continue;
        }
      }
      inspected++;
      const entry = await this.holding(record, "provider_call", () => this.dispatchProviderCall(record, adapters, { deferrals, claim }), {
        dispatchId: claim?.dispatchId,
        entryId: claim?.dispatchId,
      });
      add(entry);
    }

    // ---- (3) Batch-poll sweep, AFTER the due sweep ----
    this.freeStrandedPolls(Date.now());
    let batchPolled = 0;
    for (const record of this.collectSubmittedCandidates(submittedThisTick)) {
      if (opts.signal?.aborted) break;
      // Claim submitted→running so two racing ticks can't double-complete.
      let entryId: RunKey | undefined;
      if (this.store && this.lockedTick) {
        entryId = this.claimBatch(this.store, this.lockedTick, "batch_poll", record, { adapters, waiting });
        if (entryId === undefined) continue;
      } else if (this.store) {
        let claimed = false;
        try {
          claimed = this.store.claimSubmitted(record.taskId);
        } catch (err) {
          // eslint-disable-next-line no-console
          console.warn(
            `[tidegap/scheduler] tick: could not claim submitted task ${record.taskId}: ${describeErr(err)}; skipping this round`,
          );
          continue;
        }
        if (!claimed) continue;
      } else {
        if (record.status !== "submitted") continue;
        record.status = "running";
      }
      inspected++;
      const entry = await this.holding(record, "batch_poll", () => this.pollBatch(record, adapters), { entryId });
      add(entry);
      if (entry.status === "submitted") batchPolled++;
    }

    // The direct runs still not queued, once more: the next tick then makes their calls.
    for (const entry of queueAgain(unqueued)) {
      inspected++;
      add(entry);
    }
    for (const { refused } of unqueued) {
      inspected++;
      // eslint-disable-next-line no-console
      console.warn(`[tidegap/scheduler] task ${refused.taskId}: ${refused.error}`);
      add(refused);
    }

    // ---- (4) Aggregate carbon-budget alert (ROADMAP item 4) ----
    // After every receipt this tick wrote (sync due-sweep + batch poll),
    // check the rolling window against the configured threshold and fire
    // the alert hook once per (window, threshold). No-op unless a budget is
    // configured. Fail-soft: never let the budget check disturb the tick.
    if (this.carbonBudgetOption && !opts.onEnded) {
      const completedIds = results
        .filter((e) => e.status === "completed")
        .map((e) => e.taskId);
      await this.checkCarbonBudget(completedIds);
    }

    return {
      inspected,
      dispatched,
      failed,
      results,
      batchSubmitted,
      batchPolled,
      deferred,
      retrying,
    };
  }

  /**
   * One short pass of the process that holds the tick lock: settle what dead
   * owners left, decide and start what is due, plan, start what became due.
   * The runs it starts go on after it, each with its own copy of its row, and
   * a later pass works beside them; passes themselves never overlap. Batch
   * calls take no run slot and go one at a time.
   *
   * It waits for forecasts only, {@link PASS_PLAN_MS} at most, and after the
   * first starts. The caller keeps `recordTickRun` and its own housekeeping,
   * and checks the carbon budget as the runs end. A step that fails (a busy
   * ledger) leaves a message, and the others go on.
   */
  async pass(adapters: TickAdapters, opts: TickOptions = {}): Promise<PassResult> {
    const { store, lockedTick } = this;
    if (!store || !lockedTick) throw new Error("pass: needs a ledger and the tick lock");
    const out: PassResult = { entries: [], started: [], messages: [], refused: false, complete: true };
    this.seenDue = new Set();
    const step = async (what: string, work: () => void | Promise<void>): Promise<void> => {
      try {
        await work();
      } catch (err) {
        out.complete = false;
        out.messages.push(`${what}: ${describeErr(err)}; the next pass tries again`);
      }
    };
    let quota: QuotaResetConfig = {};
    await step("could not read the usage resets", () => {
      quota = this.quotaConfig?.() ?? {};
    });
    const claim: ClaimContext = {
      adapters,
      waiting: this.toldWaiting,
      deferrals: this.usageHolds,
      maxRuns: this.maxRuns,
      windowPassed: (row) => !this.repairGivenUp(row) && quotaResetPassed(quota, row, new Date()),
      checkRight: true,
      onClaim: opts.onClaim,
    };

    // ---- (1) What dead owners left, and the jobs ----
    this.probe = undefined;
    this.writeOutcomes();
    let live: { count?: number; unreadable?: string } = {};
    await step("could not read the running tasks", () => {
      live = this.liveRuns(store);
    });
    const { unreadable } = live;
    if (unreadable !== undefined) {
      if (!this.toldUnreadable) out.messages.push(unreadable);
      this.toldUnreadable = true;
      out.complete = false;
      return out;
    }
    this.toldUnreadable = false;
    await step("could not settle dead runs", async () => {
      out.entries.push(...this.freeDeadTickRuns());
      if (live.count !== 0) this.endDeadRuns();
      this.freeStrandedPolls(Date.now());
      out.messages.push(...(await sweepJobs(this, new Date(), { sleepNow: this.sleepDetails().sleep, plan: false })).messages);
    });

    // ---- (2) Start what is due ----
    const startDue = () => step("could not start due rows", () => this.startDue(store, lockedTick, claim, opts, out));
    await step("could not make a batch call", () => {
      if (!opts.signal?.aborted) this.startBatchCall(store, lockedTick, claim, out);
    });
    await startDue();

    // ---- (3) Plan: passed usage windows first, then the rest ----
    let planned = true;
    await step("could not plan", async () => {
      const plan = await this.planRows(quota, opts.signal);
      planned = plan.rows > 0;
      out.messages.push(...plan.messages);
    });

    // ---- (4) Start what became due; with nothing to plan, no time passed ----
    if (planned) await startDue();
    out.refused = claim.mayWork === false;
    if (out.refused || claim.unanswered) out.complete = false;
    return out;
  }

  /**
   * The due rows that the last pass did not look at: what became due since.
   * A host that is about to exit asks, so that such a row does not wait for
   * its next start.
   */
  hasNewDue(adapters: TickAdapters, opts: TickOptions = {}): boolean {
    return this.dueRows(adapters, opts, new Set()).some((row) => !this.seenDue.has(dueKey(row)));
  }

  /**
   * Take the right to start work on this ledger, or keep it: one `meta` key
   * names the process that has it. The tick lock is a file, and two processes
   * that meet over an old one can both believe that they hold it; the ledger
   * lets one of them through ({@link takeWorkRight}).
   */
  takeWork(): boolean {
    const { store, lockedTick } = this;
    if (!store || !lockedTick) return false;
    return (this.tookWork = takeWorkRight(store, { ...lockedTick.tick, kind: "tick" }, (holder) => {
      const running = lockedTick.isRunning(holder, this.tickProbe(lockedTick));
      return running === undefined ? undefined : !running;
    }));
  }

  /** Give the right of {@link takeWork} back, when this tick has it. */
  releaseWork(): void {
    if (!this.tookWork) return;
    if (this.store && this.lockedTick) releaseWorkRight(this.store, this.lockedTick.tick.id);
    // Last: after a busy ledger the next call tries again.
    this.tookWork = false;
  }

  /** {@link takeWork}, once in a pass. A claim that the ledger refused meanwhile ends the right for the rest of it. */
  private mayWork(claim: ClaimContext): boolean {
    return (claim.mayWork ??= this.takeWork());
  }

  /** How many runs the register holds, or the sentence of {@link RunRegisterError} when it cannot be read: nothing starts then, and no earlier run is judged. */
  private liveRuns(store: TaskStore): { count?: number; unreadable?: string } {
    try {
      return { count: store.runRegister().size };
    } catch (err) {
      if (err instanceof RunRegisterError) return { unreadable: err.message };
      throw err;
    }
  }

  /** The live runs, for a caller that starts nothing and frees nothing by what is missing: none when the register cannot be read, which each pass says. */
  private knownRuns(): ReadonlyMap<string, RunEntry> {
    try {
      return this.store?.runRegister() ?? new Map();
    } catch (err) {
      if (err instanceof RunRegisterError) return new Map();
      throw err;
    }
  }

  /** Try the outcomes again that the ledger refused ({@link HeldRun.unwritten}). One that lands, or whose row moved on, ends its hold. */
  private writeOutcomes(): void {
    const refused = [...this.held.values()].filter((run) => run.unwritten);
    for (const [run, hit] of writeAgain(refused, (r) => r.unwritten!(), refused.length)) {
      if (!hit) {
        // eslint-disable-next-line no-console
        console.warn(`[tidegap/scheduler] task ${run.record.taskId} moved on before its outcome could be written; the outcome is dropped`);
      }
      run.dropped = !hit;
      // Before the release: a run that has not looked yet must not wait for a later try.
      run.unwritten = undefined;
      this.release(run);
      run.settled?.();
    }
  }

  /** Make the next batch call ({@link BatchLane}), unless one is live. */
  private startBatchCall(store: TaskStore, locked: LockedTick, claim: ClaimContext, out: PassResult): void {
    for (const run of this.held.values()) if (run.phase !== "provider_call") return;
    const { adapters } = claim;
    // Without an adapter that can poll, no call can be made: no read at all.
    if (!BATCH_PROVIDERS.some((p) => typeof adapters[p]?.retrieveBatch === "function")) return;
    const submitted = store.list({ status: "submitted" }).filter((row) => row.batchId);
    const submits = this.collectBatchSubmitCandidates(adapters, new Set());
    for (const call of this.batchLane.order(submits, submitted)) {
      if (claim.busy || !this.mayWork(claim)) return;
      const record = { ...call.row };
      const entryId = this.claimBatch(store, locked, call.phase, record, claim);
      if (entryId === undefined) continue;
      this.batchLane.started(call);
      const work = (): Promise<TickResultEntry | undefined> =>
        call.phase === "batch_submit" ? this.submitBatch(record, adapters) : this.pollUntilStopped(record, adapters);
      out.started.push(this.startWork(record, call.phase, work, { entryId }));
      return;
    }
  }

  /** {@link pollBatch}, until {@link stopCalls}: the row then goes back to `submitted`, and a late answer changes nothing. A poll that has settled the row keeps its outcome, also while that waits for the ledger. */
  private pollUntilStopped(record: TaskRecord<unknown>, adapters: TickAdapters): Promise<TickResultEntry> {
    const run = this.held.get(record.taskId)!;
    const stopped = new Promise<TickResultEntry>((resolve) => {
      run.interrupt = () => {
        if (record.status !== "running") return;
        this.failHeldRun(run);
        resolve({ taskId: record.taskId, status: "submitted" });
      };
    });
    return Promise.race([this.pollBatch(record, adapters), stopped]);
  }

  /** Claim and start the due rows that get a run slot, oldest planned start first; settle those that get no run. */
  private startDue(store: TaskStore, locked: LockedTick, claim: ClaimContext, opts: TickOptions, out: PassResult): void {
    const { adapters, deferrals } = claim;
    for (const row of this.dueRows(adapters, opts, new Set()).sort(byStart)) {
      if (opts.signal?.aborted || claim.busy || !this.mayWork(claim)) return;
      // The batch lane's: not seen, so that a row planned after it ran gets one more pass ({@link hasNewDue}).
      if (this.isBatchCandidate(row, adapters, Date.now())) continue;
      this.seenDue.add(dueKey(row));
      const record = { ...row };
      const got = this.claimRun(store, locked, record, claim);
      if (!got) continue;
      if (!got.prepared.run) {
        if (record.jobId && "failure" in got.prepared && !this.mayRefuse(record, record.jobId, got.prepared.failure.error, claim.waiting)) continue;
        try {
          out.entries.push(this.settleWithoutRun(record, got.prepared, [record.status], record));
        } catch (err) {
          out.complete = false;
          out.messages.push(`could not settle ${record.taskId}: ${describeErr(err)}; the next pass tries again`);
        }
        this.refreshCached(record.taskId);
        continue;
      }
      deferrals?.asked?.(deferKeyOf(got.prepared.spec));
      const ids = { dispatchId: got.dispatchId, entryId: got.dispatchId };
      out.started.push(this.startWork(record, "provider_call", () => this.dispatchProviderCall(record, adapters, { deferrals, claim: got }), ids));
    }
  }

  /**
   * Whether a run of the job may fail now because this host cannot start it:
   * once per {@link REFUSE_AGAIN_MS}, as in the time of one pass per process.
   * Each such failure counts toward the auto-pause of the job, and its next
   * run can be due at once.
   */
  private mayRefuse(record: TaskRecord<unknown>, jobId: string, error: string, waiting: Set<string>): boolean {
    const now = performance.now();
    const last = this.refusedJobs.get(jobId);
    if (last !== undefined && now - last < REFUSE_AGAIN_MS) {
      this.logWaiting(record, waiting, `job ${jobId}: ${error}; ${record.taskId} stays scheduled for now`);
      return false;
    }
    this.refusedJobs.set(jobId, now);
    return true;
  }

  /** Start claimed work that outlives the pass ({@link StartedRun}). */
  private startWork(record: TaskRecord<unknown>, phase: HeldPhase, work: () => Promise<TickResultEntry | undefined>, ids: HoldIds): StartedRun {
    const { taskId } = record;
    const done = this.holding(record, phase, work, { ...ids, ofPass: true })
      .catch((err: unknown): TickResultEntry => {
        // No longer held, and its row still `running`: the next pass settles it as interrupted.
        // eslint-disable-next-line no-console
        console.warn(`[tidegap/scheduler] task ${taskId}: its run ended with an unexpected error: ${describeErr(err)}`);
        return { taskId, status: "failed", error: err instanceof Error ? err.message : String(err) };
      })
      .finally(() => this.refreshCached(taskId));
    return { taskId, phase, done };
  }

  /** {@link refreshTask} after work on a private copy; a busy ledger leaves the cached row to the next read. */
  private refreshCached(taskId: string): void {
    try {
      this.refreshTask(taskId);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(`[tidegap/scheduler] task ${taskId}: could not read its row after its run: ${describeErr(err)}`);
    }
  }

  /**
   * The planning of a pass: the sweeps of the serial tick, for at most
   * {@link PASS_PLAN_MS} together. A forecast that is still out then goes on
   * by itself; its row is skipped until it answers, and its late write
   * misses when the row started meanwhile.
   */
  private async planRows(quota: QuotaResetConfig, signal?: AbortSignal): Promise<{ messages: string[]; rows: number }> {
    const messages: string[] = [];
    let rows = 0;
    let over = false;
    let end!: () => void;
    const limit = new Promise<void>((resolve) => {
      end = () => {
        over = true;
        resolve();
      };
    });
    const timer = setTimeout(end, PASS_PLAN_MS);
    signal?.addEventListener("abort", end, { once: true });
    if (signal?.aborted) end();
    /** Runs the steps in time; returns the rows that had their try, with whether it ended with an error. */
    const run = async (work: PlanWork): Promise<Map<string, boolean>> => {
      const tried = new Map<string, boolean>();
      messages.push(...work.messages);
      rows += work.steps.length;
      for (const step of work.steps) {
        // A forecast that is still out is the try of this pass too.
        if (this.planningRows.has(step.taskId)) tried.set(step.taskId, false);
        if (over || tried.has(step.taskId)) continue;
        this.planningRows.add(step.taskId);
        const done = step.run().finally(() => this.planningRows.delete(step.taskId));
        const result = await Promise.race([done, limit]);
        if (result?.message !== undefined) messages.push(result.message);
        tried.set(step.taskId, result?.failed === true);
      }
      return tried;
    };
    try {
      const now = Date.now();
      const work = quotaRepairs(this, quota, new Date(now));
      const seen = (step: { taskId: string; deadline?: string }) => this.repairs.get(repairKey(step)) ?? { tries: 0, since: now };
      // The rows with the fewest tries first, so each one gets its turn.
      work.steps.sort((a, b) => seen(a).tries - seen(b).tries);
      const tried = await run(work);
      // A row planned again has another deadline, so its count ends here.
      this.repairs = new Map(
        work.steps.map((step) => {
          const { tries, since } = seen(step);
          const failed = tried.get(step.taskId);
          return [repairKey(step), { since, tries: failed === undefined ? tries : failed ? REPAIR_TRIES : tries + 1 }];
        }),
      );
      if (!over) await run(replanWork(this, new Date()));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", end);
    }
    return { messages, rows };
  }

  /** Whether a row whose usage window passed starts as it is: it had its tries, or waited its time. */
  private repairGivenUp(row: { taskId: string; deadline?: string }): boolean {
    const seen = this.repairs.get(repairKey(row));
    return seen !== undefined && (seen.tries >= REPAIR_TRIES || Date.now() - seen.since >= REPAIR_WAIT_MS);
  }

  /**
   * The due rows this host runs. The ledger is the source of truth: the rows
   * are read fresh and refresh their cached copies, so a long-lived scheduler
   * (OpenClaw) sees writes made by other processes. Only rows SQL keeps for
   * `isDue` at this same time (see `TaskListFilter.scheduledBy`); a cached
   * row the ledger no longer holds as scheduled is not visited, so it gets no
   * claim attempt. Without a ledger, the rows of this process.
   */
  private dueRows(adapters: TickAdapters, opts: TickOptions, known: ReadonlySet<string>): DueRecord[] {
    const now = Date.now();
    const scheduled = this.store ? this.scheduledRows({ scheduledBy: new Date(now).toISOString() }, known) : [...this.tasks.values()];
    return scheduled.filter((record): record is DueRecord => {
      if (record.status !== "scheduled" || !record.bodyJson || !isDue(record, now)) return false;
      // A command job's shell step runs only where a `command` adapter
      // exists (the CLI tick). Elsewhere the row stays `scheduled`: no
      // claim, no failure. With `holdUnserved`, so does any row this host
      // has no adapter for.
      return !unservedCommand(record, adapters) && !(opts.holdUnserved && unserved(record, adapters));
    });
  }

  /**
   * Collect scheduled provider-call tasks that should be routed through a
   * Batch API this tick: preferBatch !== false, an adapter that can
   * submit and poll a batch, a deadline is persisted, and
   * (deadline − now) > 24h. Legacy rows with no persisted deadline are
   * skipped (they fall through to the sync due-sweep), never errored.
   */
  private collectBatchSubmitCandidates(adapters: TickAdapters, known: ReadonlySet<string>): TaskRecord<unknown>[] {
    // Without a batch-capable adapter no row qualifies: no read at all.
    if (!BATCH_PROVIDERS.some((p) => typeof adapters[p]?.dispatchBatch === "function")) return [];
    const now = Date.now();
    const scheduled = this.store ? this.scheduledRows({ deadlineAfter: new Date(now + BATCH_MIN_LEAD_MS).toISOString() }, known) : this.tasks.values();
    const out: TaskRecord<unknown>[] = [];
    for (const record of scheduled) {
      if (record.status !== "scheduled") continue;
      if (this.isBatchCandidate(record, adapters, now)) out.push(record);
    }
    return out;
  }

  /**
   * The `scheduled` rows `filter` keeps, each merged into the cache: those
   * `known` holds in its order, then the rest in ledger order (the order
   * the full read gave; see the note on `known` in `tick`).
   */
  private scheduledRows(filter: TaskListFilter, known: ReadonlySet<string>): TaskRecord<unknown>[] {
    const fresh = new Map<string, TaskRecord<unknown>>();
    for (const row of this.store!.list({ ...filter, status: "scheduled" })) fresh.set(row.taskId, this.cacheRow(row));
    const out: TaskRecord<unknown>[] = [];
    for (const id of known) {
      const record = fresh.get(id);
      if (record) out.push(record);
    }
    for (const [id, record] of fresh) if (!known.has(id)) out.push(record);
    return out;
  }

  /**
   * Batch API eligibility of one scheduled row: preferBatch !== false, an
   * adapter that can submit and poll a batch, a persisted deadline more than
   * 24 h away, not run-now (`expedited`), not pinned to an exact time, and no future
   * `notBefore`. A pinned row would otherwise be submitted on the next tick
   * and run whenever the provider picks, ignoring the chosen time.
   */
  private isBatchCandidate(record: TaskRecord<unknown>, adapters: TickAdapters, now: number): boolean {
    if (!record.bodyJson) return false;
    if (!record.deadline) return false; // legacy row → sync path
    if (!(Date.parse(record.deadline) - now > BATCH_MIN_LEAD_MS)) return false; // NaN: not a date → sync path
    if (record.intensitySource === "expedited") return false;
    if (record.notBefore) {
      if (Date.parse(record.notBefore) > now) return false;
      if (record.notBefore === record.scheduledFor) return false;
    }
    let spec: Partial<ProviderCallSpec> | undefined;
    try {
      spec = parseBody(record.bodyJson);
    } catch {
      // Not JSON, like a non-object body: the sync due-sweep fails it with a clear error.
    }
    if (spec?.type !== "provider_call") return false;
    if (spec.preferBatch === false) return false;
    if (spec.provider !== "anthropic" && spec.provider !== "openai") return false;
    const adapter = adapters[spec.provider];
    return typeof adapter?.dispatchBatch === "function" && typeof adapter.retrieveBatch === "function";
  }

  /**
   * The tick's row-level claim ({@link TaskStore.claimScheduled}). False
   * when the row is not this tick's this round: another process claimed it
   * or moved it on; another run of its job is running or submitted, so it
   * stays `scheduled` for a later tick (one log line per tick, kept in
   * `waiting`); or the claim threw (a locked ledger under heavy contention),
   * which never aborts the tick.
   */
  private claimForTick(store: TaskStore, record: TaskRecord<unknown>, waiting: Set<string>, purpose = ""): boolean {
    try {
      if (store.claimScheduled(record.taskId)) return true;
      if (this.endDeadRuns() && store.claimScheduled(record.taskId)) return true;
      if (waiting.has(record.taskId)) return false;
      const earlier = store.earlierRun(record.taskId);
      const active = record.jobId && !earlier ? store.activeJobRun(record.taskId) : undefined;
      if (earlier) this.logWaiting(record, waiting, `${record.taskId} ${earlier.text}`);
      else if (active) this.logWaiting(record, waiting, `job ${record.jobId}: another run is active (${active}), waiting`);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(`[tidegap/scheduler] tick: could not claim task ${record.taskId}${purpose}: ${describeErr(err)}; skipping this round`);
    }
    return false;
  }

  /** One log line for a due row that stays `scheduled`: per tick, or for a process that makes passes until the row is claimed. */
  private logWaiting(record: TaskRecord<unknown>, waiting: Set<string>, text: string): void {
    if (waiting.has(record.taskId)) return;
    waiting.add(record.taskId);
    // eslint-disable-next-line no-console
    console.warn(`[tidegap/scheduler] tick: ${text}`);
  }

  /**
   * The claim of a direct run under the tick lock ({@link TaskStore.claimRun}):
   * the row's status, its `dispatched` event with this tick as the owner and
   * its register entry, in one write. Undefined when the row is not this tick's
   * this round, as for {@link claimForTick}. A row that gets no run (no
   * adapter, a usage limit met this tick) is not written: the returned claim
   * has no `dispatchId`, and {@link dispatchProviderCall} settles it.
   */
  private claimRun(
    store: TaskStore,
    locked: LockedTick,
    record: TaskRecord<unknown>,
    claim: ClaimContext,
  ): DirectClaim | undefined {
    const { adapters, deferrals, maxRuns, windowPassed, checkRight } = claim;
    const now = Date.now();
    let fresh = record;
    let prepared: PreparedRun | undefined;
    const result = this.lockedClaim(record, claim, `task ${record.taskId}`, () =>
      store.claimRun(record.taskId, {
        owner: locked.tick,
        checkRight,
        now,
        maxRuns,
        windowPassed,
        describe: (row) => {
          fresh = row;
          if (this.isBatchCandidate(row, adapters, now)) return "batch";
          prepared = this.prepareRun(row, adapters, deferrals);
          return prepared.run ? this.runStart(store, row, prepared, locked.tick) : "no_run";
        },
      }),
    );
    if (result?.claimed) {
      Object.assign(record, result.record);
      return { prepared: prepared!, dispatchId: result.dispatchId };
    }
    if (result?.why !== "no_run") return undefined;
    Object.assign(record, fresh);
    return { prepared: prepared! };
  }

  /**
   * The claim of a batch call under the tick lock ({@link TaskStore.claimBatch}).
   * The id of its register entry; undefined when the row is not this tick's
   * this round, or no longer goes to the Batch API (the due sweep takes it
   * when it is due).
   */
  private claimBatch(
    store: TaskStore,
    locked: LockedTick,
    phase: BatchPhase,
    record: TaskRecord<unknown>,
    claim: ClaimContext,
  ): RunKey | undefined {
    const { adapters, windowPassed, checkRight } = claim;
    const what = phase === "batch_submit" ? `task ${record.taskId} for batch submit` : `submitted task ${record.taskId}`;
    const accepts = (row: TaskRecord<unknown>) => this.isBatchCandidate(row, adapters, Date.now());
    const result = this.lockedClaim(record, claim, what, () => store.claimBatch(record.taskId, { phase, owner: locked.tick, accepts, windowPassed, checkRight }));
    if (!result?.claimed) return undefined;
    Object.assign(record, result.record);
    return result.token ?? result.dispatchId;
  }

  /** Try a claim, once more when dead runs held it back; logs why the row waits. Undefined when the claim threw, which never aborts the tick. */
  private lockedClaim(record: TaskRecord<unknown>, context: ClaimContext, what: string, claim: () => ClaimResult): ClaimResult | undefined {
    const { waiting } = context;
    try {
      let result = claim();
      if (!result.claimed && result.why === "earlier_run" && this.endDeadRuns()) result = claim();
      if (result.claimed) {
        context.onClaim?.();
        waiting.delete(record.taskId);
        return result;
      }
      if (result.why === "other_owner") context.mayWork = false;
      if (result.why === "job_active") {
        this.logWaiting(record, waiting, `job ${record.jobId}: another run is active (${result.activeTaskId}), waiting`);
      } else if (result.why === "earlier_run") {
        this.logWaiting(record, waiting, `${record.taskId} ${result.wait.text}`);
      }
      return result;
    } catch (err) {
      context.unanswered = true;
      if (isLedgerBusy(err)) context.busy = true;
      // eslint-disable-next-line no-console
      console.warn(`[tidegap/scheduler] tick: could not claim ${what}: ${describeErr(err)}; skipping this round`);
      return undefined;
    }
  }

  /**
   * The runs in the register whose owner is proven gone: another tick's run
   * that only a locked tick may end. Empty without the lock. One statement
   * while no run is live.
   */
  ownerlessRuns(): RunEntry[] {
    const locked = this.lockedTick;
    if (!locked || !this.store) return [];
    return [...this.knownRuns().values()].filter((run) => this.ownerRuns(run.taskId, run.owner, locked) === false);
  }

  /**
   * Remove the register entries of runs that are over ({@link runIsOver})
   * though no write of their own removed them: the row left `running` (a
   * cancel, a time limit, an older runtime) before the run was seen to end.
   * Read when an entry holds a claim back, and at the head of a tick that
   * found one. Rows still `running` are the dead-run check's. An entry that
   * cannot be judged stays, and the others go on. True when it removed one.
   */
  endDeadRuns(): boolean {
    const store = this.store;
    if (!this.lockedTick || !store) return false;
    let removed = false;
    for (const run of this.knownRuns().values()) {
      try {
        if (store.get(run.taskId)?.status === "running" || this.runOver(run) !== true) continue;
        if (store.endRun(run.taskId, runKey(run))) removed = true;
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn(`[tidegap/scheduler] task ${run.taskId}: could not judge its earlier run: ${describeErr(err)}; the run keeps its entry`);
      }
    }
    return removed;
  }

  /** {@link runIsOver} with this scheduler's process checks; without the tick lock it has none, and no run is over. */
  private runOver(entry: RunEntry): boolean | undefined {
    const locked = this.lockedTick;
    return locked ? runIsOver(entry, this.ownerRuns(entry.taskId, entry.owner, locked), locked.child?.bind(locked)) : false;
  }

  /** Replace a just-claimed cached record with the stored row (status `running`). */
  private reloadClaimed(record: TaskRecord<unknown>): void {
    const fresh = this.store?.get(record.taskId);
    if (fresh) Object.assign(record, fresh);
  }

  /** Undo a claim on a row that turned out not to be ready: back to `scheduled`. */
  private releaseClaim(record: TaskRecord<unknown>): void {
    this.writeIf(record, { ...record, status: "scheduled" }, ["running"]);
  }

  /**
   * The head of the Batch-poll sweep (batch 27 KTD9): a plain row that a
   * killed tick left `running` with its batch id goes back to `submitted`
   * once its deadline plus `STRANDED_POLL_GRACE_MS` has passed, and the sweep
   * then polls it. The batch id proves a live batch. A row goes to a Batch
   * API only with a deadline over a day ahead, and the providers end every
   * batch within 24 h, so a row past its deadline has a finished batch: the
   * step rarely meets a live poll in another process, and compare-and-set
   * still lands one completion if it does. A locked tick also leaves a poll
   * whose registered owner lives ({@link deadTickRun}); without the lock every
   * registered owner reads as live, so the time alone decides. Job rows are
   * the job sweep's; rows this scheduler's tick holds are live. No event, as
   * in `failHeldRuns`.
   */
  private freeStrandedPolls(now: number): void {
    if (!this.store) return;
    let rows: TaskRecord<unknown>[];
    try {
      rows = this.store.list({ status: "running" });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[tidegap/scheduler] tick: could not read running rows: ${describeErr(err)}; no stranded Batch poll freed this round`,
      );
      return;
    }
    for (const row of rows) {
      if (!row.batchId || row.jobId || this.held.has(row.taskId)) continue;
      const deadline = Date.parse(row.deadline ?? "");
      if (!Number.isFinite(deadline) || now - deadline <= STRANDED_POLL_GRACE_MS) continue;
      const record = this.tasks.get(row.taskId) ?? row;
      try {
        if (this.lockedTick && this.deadTickRun(row) === false) continue;
        this.writeIf(record, { ...row, status: "submitted", completedAt: undefined, error: undefined }, ["running"]);
        this.tasks.set(row.taskId, record);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn(
          `[tidegap/scheduler] tick: could not free stranded Batch poll ${row.taskId}: ${describeErr(err)}; skipping this round`,
        );
      }
    }
  }

  /**
   * Collect every "submitted" provider-call task awaiting batch results.
   * `exclude` skips tasks submitted earlier in the same tick — submit and
   * poll are distinct ticks by design.
   */
  private collectSubmittedCandidates(
    exclude: Set<string> = new Set(),
  ): TaskRecord<unknown>[] {
    const out: TaskRecord<unknown>[] = [];
    const seen = new Set<string>();
    for (const record of this.tasks.values()) {
      if (exclude.has(record.taskId)) continue;
      if (record.status !== "submitted") continue;
      if (!record.batchId) continue;
      out.push(record);
      seen.add(record.taskId);
    }
    if (this.store) {
      for (const record of this.store.list({ status: "submitted" })) {
        if (exclude.has(record.taskId) || seen.has(record.taskId)) continue;
        if (!record.batchId) continue;
        this.tasks.set(record.taskId, record);
        out.push(record);
      }
    }
    return out;
  }

  /**
   * Look up a task by id. Returns the in-process record if present;
   * otherwise hydrates it from the durable store, so cancel / update /
   * retry / dispatch keep working after the enqueuing process has exited
   * (e.g. an OpenClaw gateway restart). The store is the source of truth
   * for persisted tasks — `this.tasks` is a write-through cache, not the
   * sole index.
   */
  private resolveTask(taskId: string): TaskRecord<unknown> | undefined {
    const inMemory = this.tasks.get(taskId);
    if (inMemory) return inMemory;
    const persisted = this.store?.get(taskId);
    if (persisted) {
      this.tasks.set(taskId, persisted);
      return persisted;
    }
    return undefined;
  }

  /**
   * Fresh read for a write path (ui v2): the stored row, merged into the
   * cached object so every holder sees it. Falls back to the cache for
   * in-memory schedulers and process-local closure tasks.
   */
  private refreshTask(taskId: string): TaskRecord<unknown> | undefined {
    const stored = this.store?.get(taskId);
    if (!stored) return this.tasks.get(taskId);
    return this.cacheRow(stored);
  }

  /** Stop and forget the in-process timer for `taskId`, if any. */
  private clearPendingTimer(taskId: string): void {
    const timer = this.pendingTimers.get(taskId);
    if (timer) {
      clearTimeout(timer);
      this.pendingTimers.delete(taskId);
    }
  }

  /** Merge a stored row into the cache, keeping the cached object identity. */
  private cacheRow(row: TaskRecord<unknown>): TaskRecord<unknown> {
    const cached = this.tasks.get(row.taskId);
    if (!cached) {
      this.tasks.set(row.taskId, row);
      return row;
    }
    Object.assign(cached, row);
    return cached;
  }

  /**
   * The progress callback of one run: the lines an adapter reports become
   * `progress` events (actor `tick`) within the core caps. None without a
   * ledger. Each write waits at most `PROGRESS_BUSY_MS` for a busy ledger.
   * A failed write costs its line, never the run; the first failure of a
   * task logs one warning that says later failed lines are dropped too.
   */
  private progressFor(taskId: string): ProgressRecorder | undefined {
    const store = this.store;
    if (!store) return undefined;
    let warned = false;
    return createProgressRecorder(
      (details) => {
        try {
          store.recordEvent(taskId, { kind: "progress", actor: "tick", details }, { busyMs: PROGRESS_BUSY_MS });
        } catch (err) {
          if (warned) return;
          warned = true;
          // eslint-disable-next-line no-console
          console.warn(`[tidegap/scheduler] task ${taskId}: could not record a progress event (this and later failed lines are dropped): ${describeErr(err)}`);
        }
      },
      { existing: () => store.lastProgressSeq(taskId) },
    );
  }

  /** The details of a direct run's `dispatched` event. */
  private dispatchDetails(spec: ProviderCallSpec, limits: ResolvedRunLimits): Record<string, unknown> {
    return {
      provider: spec.provider,
      model: spec.model,
      limits: runLimitsDetails(limits),
      ...this.sleepDetails(),
      ...this.tickDetails(),
    };
  }

  /** `{ tick }` for a `dispatched` event under the tick lock; else nothing. */
  private tickDetails(): { tick?: TickDetails } {
    return this.lockedTick ? { tick: this.lockedTick.tick } : {};
  }

  /** `{ sleep }` for a `dispatched` event when the host reads a sleep counter; else nothing. Never throws. */
  private sleepDetails(): { sleep?: { boot_at: number; slept_ms: number } } {
    try {
      const r = this.sleepCounter?.();
      return r && Number.isFinite(r.boot_at) && Number.isFinite(r.slept_ms) ? { sleep: { boot_at: r.boot_at, slept_ms: r.slept_ms } } : {};
    } catch {
      return {};
    }
  }

  /**
   * Compare-and-set write: store `next` only while the row's status is in
   * `expected` (and, with `unchangedSince`, its timing columns are the ones
   * that row holds; for a run this process holds, while that run still has the
   * row, and for any other one with `key`, while that one has); on success copy it onto the cached record. On a miss
   * the cache is reloaded from the ledger and false is returned. Without a
   * store the write always succeeds. `onHit` runs only when the write hit, in
   * the same transaction, while the cached record is still the old one.
   * For a run of a pass, a write the ledger refuses counts as made: the run
   * keeps it ({@link HeldRun.unwritten}), and each later pass tries it again.
   */
  private writeIf(
    record: TaskRecord<unknown>,
    next: TaskRecord<unknown>,
    expected: readonly TaskStatus[],
    event?: TaskEventInput,
    unchangedSince?: TaskRecord<unknown>,
    key?: RunKey,
    onHit?: () => void,
  ): boolean {
    const store = this.store;
    const run = this.runOfCopy.get(record) ?? this.held.get(record.taskId);
    // Once: a later try must describe the same change.
    const stored = this.eventFor(record, next, event);
    const update = (): boolean => {
      const keepRun = run !== undefined && next.status !== "running" && this.stillStopping(run);
      const hit = !store || store.transitionIf(next, expected, unchangedSince, stored, run?.entryId ?? key, keepRun);
      if (hit) onHit?.();
      return hit;
    };
    const write = () => (store && onHit ? store.atomically(update) : update());
    let hit: boolean;
    try {
      hit = write();
    } catch (err) {
      if (!run?.ofPass || run.record !== record || next.status === "running") throw err;
      run.unwritten = write;
      // eslint-disable-next-line no-console
      console.warn(`[tidegap/scheduler] task ${record.taskId}: could not write its outcome: ${describeErr(err)}; the next pass tries again`);
      hit = true;
    }
    if (!hit) {
      const current = store?.get(record.taskId);
      if (current) Object.assign(record, current);
      return false;
    }
    Object.assign(record, next);
    return true;
  }

  /** The write of a completed run, its series rolled on first: {@link rollSeries}, then {@link writeIf}. */
  private complete(record: TaskRecord<unknown>, completed: TaskRecord<unknown>, event?: TaskEventInput): boolean {
    const before = { ...record };
    this.rollSeries(before);
    const hit = this.writeIf(record, completed, ["running"], event);
    const run = this.held.get(record.taskId);
    const write = run?.unwritten;
    if (run && write) {
      // The ledger most likely refused the successor too; the insert is made once.
      run.unwritten = () => {
        this.rollSeries(before);
        return write();
      };
    }
    return hit;
  }

  /**
   * The `task_events` row for a write from `prev` to `next`: the given kind,
   * or a terminal kind the status change implies; undefined = no event.
   * `spec.details` are extra keys on top of {@link eventDetails}.
   */
  private eventFor(
    prev: TaskRecord<unknown> | undefined,
    next: TaskRecord<unknown>,
    spec?: TaskEventInput,
  ): TaskEventInput | undefined {
    const kind = spec?.kind ?? (prev ? impliedEventKind(prev.status, next.status) : undefined);
    if (!kind) return undefined;
    return { kind, actor: spec?.actor ?? this.actor, details: eventDetails(kind, prev, next, spec?.details) };
  }

  /**
   * Series rollover (ui v2, KTD6). Called when an occurrence with a repeat
   * rule finishes (completed, failed, or cancelled as a skip), before its
   * body is redacted: BEFORE the terminal write of a completion or a cancel,
   * so a crash between the two writes leaves the series alive; IN the
   * transaction of a failure, whose write may miss. Inserts the successor
   * `<series_id>~<n+1>` with `insertIfAbsent`, so two dispatchers create one
   * successor.
   * The successor is `scheduled` and unplanned: `notBefore` = the previous
   * deadline, `scheduledFor` = its deadline minus one hour, no estimate;
   * `replanSweep` gives it a window once the forecast reaches it. No
   * forecast is fetched here. A stop written by another process (stored
   * `repeat = none`) wins. Failures are logged, never thrown.
   */
  private rollSeries(record: TaskRecord<unknown>): void {
    if (!isRepeating(record) || !record.seriesId || !record.bodyJson) return;
    try {
      const stored = this.store?.get(record.taskId);
      const rule = stored ? stored.repeat : record.repeat;
      if (!rule || rule === "none") return;
      const now = Date.now();
      const prevMs = record.deadline ? Date.parse(record.deadline) : now;
      let deadlineMs: number;
      let deadlineKind = record.deadlineKind;
      let quotaProvider = record.quotaProvider;
      if (rule === "quota_reset") {
        // Kind and label follow the series rule, so one moved (absolute)
        // occurrence does not detach the series from the reset.
        deadlineKind = "quota_reset";
        quotaProvider = this.seriesQuotaLabel(record) ?? quotaProvider;
        const schedule = quotaProvider ? this.quotaConfig?.()[quotaProvider] : undefined;
        deadlineMs = schedule
          ? resolveQuotaDeadline(schedule, new Date(Math.max(prevMs, now + HOUR_MS))).deadline.getTime()
          : nextPeriod(prevMs, 7 * DAY_MS, now);
      } else {
        deadlineMs = nextPeriod(prevMs, rule === "daily" ? DAY_MS : 7 * DAY_MS, now);
      }
      const successor: TaskRecord<unknown> = {
        taskId: `${record.seriesId}~${occurrenceNumber(record) + 1}`,
        status: "scheduled",
        enqueuedAt: new Date(now).toISOString(),
        region: record.region,
        carbonBudgetG: record.carbonBudgetG,
        bodyJson: withoutBatchMark(record.bodyJson),
        deadline: new Date(deadlineMs).toISOString(),
        notBefore: new Date(prevMs).toISOString(),
        scheduledFor: new Date(Math.max(deadlineMs - HOUR_MS, prevMs)).toISOString(),
        title: record.title,
        titleSource: record.titleSource,
        originHost: record.originHost,
        originCwd: record.originCwd,
        originSessionId: record.originSessionId,
        seriesId: record.seriesId,
        repeat: rule,
        deadlineKind,
        quotaProvider: deadlineKind === "quota_reset" ? quotaProvider : undefined,
      };
      if (this.store) {
        const created = this.eventFor(undefined, successor, {
          kind: "created",
          actor: "system",
          details: { series_id: record.seriesId, previous_task_id: record.taskId },
        });
        if (this.store.insertIfAbsent(successor, created)) {
          this.cacheRow(successor);
          // A stop written between the read above and the insert: end the
          // successor too. `cancelTask(..., {series})` also cancels pending
          // occurrences after its write, so one side always sees the other.
          if (this.store.get(record.taskId)?.repeat === "none") this.endSeriesOccurrences(record);
        }
      } else if (!this.tasks.has(successor.taskId)) {
        this.tasks.set(successor.taskId, successor);
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[tidegap/scheduler] series rollover after ${record.taskId} failed: ${describeErr(err)}`,
      );
    }
  }

  /**
   * Cancel every pending occurrence of `record`'s series other than
   * `record` itself, with `repeat = none` (stop series). Compare-and-set per
   * row; a row another process claimed meanwhile is left to the dispatcher.
   */
  private endSeriesOccurrences(record: TaskRecord<unknown>, actor?: TaskEventActor): void {
    if (!this.store || !record.seriesId) return;
    for (const row of this.store.list({ seriesId: record.seriesId })) {
      if (row.taskId === record.taskId) continue;
      if (row.status !== "queued" && row.status !== "scheduled") continue;
      const cached = this.tasks.get(row.taskId) ?? row;
      this.clearPendingTimer(row.taskId);
      this.writeIf(
        cached,
        {
          ...row,
          status: "cancelled",
          completedAt: new Date().toISOString(),
          bodyJson: redactBodyJson(row.bodyJson),
          repeat: "none",
        },
        ["queued", "scheduled"],
        { kind: "cancelled", actor, details: { series: true } },
      );
    }
  }

  /** The newest quota label stored on any occurrence of the record's series. */
  private seriesQuotaLabel(record: TaskRecord<unknown>): string | undefined {
    const rows = this.store?.list({ seriesId: record.seriesId! }) ?? [];
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i]!.quotaProvider) return rows[i]!.quotaProvider;
    }
    return undefined;
  }

  /** Snapshot the current state of one task. */
  getTask<T>(taskId: string): TaskRecord<T> | undefined {
    return this.resolveTask(taskId) as TaskRecord<T> | undefined;
  }

  /**
   * Cancel a task. Idempotent — if the task is already in a terminal
   * state, this is a no-op and returns the existing record. Throws
   * only if the task does not exist on this scheduler.
   *
   * The row is re-read from the ledger and written with a status
   * compare-and-set, so a cancel from another process (the UI, the CLI)
   * never overwrites a completion a ticker wrote meanwhile. When a ticker
   * claimed the row first, the cancel lands on the `running` row; the
   * dispatcher re-checks the status before finalizing and drops the late
   * result. `opts.series` also ends the series (`repeat = none`) in the
   * same write ("stop series"); on a finished occurrence it ends the
   * series at its live occurrence. `opts.expectedStatus` cancels only a row in
   * one of those states and returns any other row unchanged: the job code
   * passes the pending states, so a row a tick claimed runs to its end.
   */
  cancelTask(
    taskId: string,
    opts: { series?: boolean; details?: Record<string, unknown>; expectedStatus?: readonly TaskStatus[] } & ActorOptions = {},
  ): TaskRecord<unknown> {
    return this.cancelRow(taskId, opts).record;
  }

  /**
   * Cancel a row only while it is queued or scheduled. `cancelled` is the
   * ledger's answer for this call: true only when this call's write changed
   * the row, so a row another process cancelled first is not counted.
   */
  cancelIfPending(
    taskId: string,
    opts: { details?: Record<string, unknown> } & ActorOptions = {},
  ): { record: TaskRecord<unknown>; cancelled: boolean } {
    return this.cancelRow(taskId, { ...opts, expectedStatus: PENDING_STATUSES });
  }

  private cancelRow(
    taskId: string,
    opts: { series?: boolean; details?: Record<string, unknown>; expectedStatus?: readonly TaskStatus[] } & ActorOptions,
  ): { record: TaskRecord<unknown>; cancelled: boolean } {
    for (let attempt = 0; attempt < 2; attempt++) {
      const record = this.refreshTask(taskId);
      if (!record) {
        throw new TaskActionError(`cancelTask: task ${JSON.stringify(taskId)} not found`);
      }
      if (TERMINAL.has(record.status)) {
        // The ledger says it is over (another process may have cancelled
        // it): no timer runs it, and a defer() awaiter hears the status.
        this.clearPendingTimer(taskId);
        this.rejectMissedClosure(taskId, record);
        // "Stop series" from a finished occurrence ends the series at its
        // live occurrence, so a later run does not roll it on.
        if (opts.series && record.seriesId) {
          const live = this.store?.list({ seriesId: record.seriesId }).find((r) => !TERMINAL.has(r.status));
          if (live) this.cancelTask(live.taskId, { series: true, actor: opts.actor });
        }
        return { record, cancelled: false };
      }
      if (opts.expectedStatus && !opts.expectedStatus.includes(record.status)) return { record, cancelled: false };
      if (record.status === "submitted") {
        // The task is already in flight at the provider's Batch API. We
        // have no adapter handle here (cancelTask takes no adapters), so we
        // cannot issue a provider-side cancel — mark it cancelled locally
        // and warn that the batch may still run and bill.
        // eslint-disable-next-line no-console
        console.warn(
          `[tidegap/scheduler] cancelTask: task ${taskId} was submitted to the provider's Batch API (batch id ${record.batchId ?? "unknown"}); marking cancelled locally, but the provider-side batch may still run and bill`,
        );
      }
      const next: TaskRecord<unknown> = {
        ...record,
        status: "cancelled",
        completedAt: new Date().toISOString(),
        // Terminal transition: redact secrets out of the persisted body so
        // the ledger does not retain raw prompts forever.
        bodyJson: redactBodyJson(record.bodyJson),
        repeat: opts.series ? "none" : record.repeat,
      };
      // Cancel as a skip keeps the series going; a stop ends it.
      if (!opts.series) this.rollSeries(record);
      // A miss means another process moved the row (claimed or finished it)
      // between our read and this write: re-read and try once more.
      const event: TaskEventInput = {
        kind: "cancelled",
        actor: opts.actor,
        details: { ...opts.details, ...(opts.series ? { series: true } : {}) },
      };
      if (!this.writeIf(record, next, [record.status], event)) continue;
      // Only after the ledger holds the cancel: a write that throws (a busy
      // ledger) leaves the task able to run, as the ledger still says.
      this.clearPendingTimer(taskId);
      if (opts.series) this.endSeriesOccurrences(record, opts.actor);
      const resolver = this.resolvers.get(taskId);
      resolver?.reject(new Error(`task ${taskId} cancelled`));
      this.bodies.delete(taskId);
      this.resolvers.delete(taskId);
      return { record, cancelled: true };
    }
    return { record: this.refreshTask(taskId)!, cancelled: false };
  }

  /**
   * Run a pending provider-call task at the next tick (ui v2). A write
   * only: no dispatch happens here, so a process without adapters (the
   * `tidegap ui` server) can call it. The row becomes `scheduled` for now with
   * `intensitySource: "expedited"`, which keeps it out of the Batch API and
   * survives onto the completed row. Throws when the task's state does not
   * allow it (see `taskActions`).
   */
  runNow(taskId: string, opts: ActorOptions = {}): TaskRecord<unknown> {
    const record = this.refreshTask(taskId);
    if (!record) throw new TaskActionError(`runNow: task ${JSON.stringify(taskId)} not found`);
    if (!taskActions(record).runNow) {
      throw new TaskActionError(
        refusal("runNow", record, "only queued or scheduled provider-call tasks can run now"),
      );
    }
    this.clearPendingTimer(taskId);
    const next: TaskRecord<unknown> = {
      ...record,
      status: "scheduled",
      scheduledFor: new Date().toISOString(),
      intensitySource: "expedited",
      notBefore: undefined,
    };
    if (!this.writeIf(record, next, PENDING_STATUSES, { kind: "expedited", actor: opts.actor })) {
      throw new TaskActionError(
        refusal("runNow", record, "only queued or scheduled provider-call tasks can run now"),
      );
    }
    return record;
  }

  /**
   * Move a queued or scheduled provider-call task (ui v2). `{deadline}`
   * re-runs the window picker up to the new deadline; `{at}` pins the exact
   * time; `{dayStart, dayEnd}` picks an hour inside the day. A day beyond
   * the forecast is written at the task's current hour of day, unplanned
   * (no estimate), and `replanSweep` gives it a window once the forecast
   * reaches it. A `quota_reset` task becomes `absolute`. Every write is a
   * compare-and-set on the pending statuses; throws when the task is not
   * movable.
   */
  async rescheduleTask(taskId: string, target: RescheduleTarget, opts: ActorOptions = {}): Promise<TaskRecord<unknown>> {
    return this.moveTask(taskId, target, { kind: "rescheduled", actor: opts.actor });
  }

  /** `rescheduleTask` with the event to record (`rescheduled` or `postponed`). */
  private async moveTask(taskId: string, target: RescheduleTarget, event: TaskEventInput): Promise<TaskRecord<unknown>> {
    const why = "only queued or scheduled provider-call tasks can be rescheduled";
    const shape = rescheduleShape(target);
    const record = this.refreshTask(taskId);
    if (!record) throw new TaskActionError(`reschedule: task ${JSON.stringify(taskId)} not found`);
    if (!taskActions(record).reschedule) throw new TaskActionError(refusal("reschedule", record, why));
    this.clearPendingTimer(taskId);
    const absolute = {
      deadlineKind: "absolute" as const,
      // A quota_reset series keeps its label for the next occurrence.
      quotaProvider: record.repeat === "quota_reset" ? record.quotaProvider : undefined,
      intensitySource: undefined,
    };
    if (shape.kind === "at") {
      const at = parseFutureInstant(shape.at, "at");
      const deadlineMs = Math.max(record.deadline ? Date.parse(record.deadline) : 0, at.getTime());
      const next: TaskRecord<unknown> = {
        ...record,
        ...absolute,
        status: "scheduled",
        scheduledFor: at.toISOString(),
        notBefore: at.toISOString(),
        deadline: new Date(deadlineMs).toISOString(),
        estimatedCarbonGCo2: undefined,
      };
      if (!this.writeIf(record, next, PENDING_STATUSES, event)) {
        throw new TaskActionError(refusal("reschedule", record, why));
      }
      return record;
    }
    let deadline: Date;
    if (shape.kind === "notBefore") {
      const start = parseInstant(shape.notBefore, "notBefore");
      const startMs = Math.max(start.getTime(), Date.now());
      const given = shape.deadline !== undefined ? normalizeDeadline(shape.deadline).getTime() : 0;
      const current = record.deadline ? Date.parse(record.deadline) : 0;
      const fields = startFields(startMs, given || current);
      deadline = new Date(fields.deadline);
      Object.assign(record, absolute, fields, { estimatedCarbonGCo2: undefined });
    } else if (shape.kind === "deadline") {
      deadline = normalizeDeadline(shape.deadline);
      Object.assign(record, absolute, { notBefore: undefined, deadline: deadline.toISOString() });
    } else {
      const dayStart = parseInstant(shape.dayStart, "dayStart");
      deadline = parseFutureInstant(shape.dayEnd, "dayEnd");
      const span = deadline.getTime() - dayStart.getTime();
      if (span < HOUR_MS || span > 25 * HOUR_MS) {
        throw new TaskActionError(`reschedule: a day must span 1 to 25 hours, got ${(span / HOUR_MS).toFixed(1)} h`);
      }
      // Fallback hour when the forecast does not reach the day yet: the
      // task's current time of day, moved into the new day. Day bounds are
      // instants from the client, so no time zone is needed here.
      const current = Date.parse(record.scheduledFor ?? record.deadline ?? "");
      const offset = Number.isFinite(current)
        ? (((current - dayStart.getTime()) % DAY_MS) + DAY_MS) % DAY_MS
        : 12 * HOUR_MS;
      // `scheduledFor === notBefore` marks an exact-time pin, which
      // `replanSweep` and the batch sweep skip. A fallback on the day's
      // first instant (a task now scheduled at that time of day) would read
      // as one and never be planned, so it moves one minute into the day.
      Object.assign(record, absolute, {
        notBefore: dayStart.toISOString(),
        deadline: deadline.toISOString(),
        scheduledFor: new Date(dayStart.getTime() + Math.max(offset, MINUTE_MS)).toISOString(),
      });
    }
    if (!(await this.scheduleProviderCall(taskId, deadline, event))) {
      throw new TaskActionError(refusal("reschedule", record, why));
    }
    // Planning can fail the task (no hour under its carbon budget): report
    // it as refused instead of a successful move.
    if (record.status === "failed") {
      throw new TaskActionError(`reschedule: task ${taskId} failed: ${record.error ?? "no window"}`);
    }
    return record;
  }

  /**
   * "Later" (coherence KTD4): move a queued or scheduled provider-call task
   * so it never runs earlier than its planned start. Resolves the target
   * with {@link resolvePostpone} and writes it through `rescheduleTask`, so
   * the write is the same compare-and-set on the pending statuses. An
   * `after_limit_reset` target uses its own `resetAt` (stored as the hint),
   * else the plugged-in `limitReset` source, else a still-future hint.
   * Throws `TaskActionError` with the refusal reason.
   */
  async postponeTask(taskId: string, target: PostponeTarget, opts: ActorOptions = {}): Promise<TaskRecord<unknown>> {
    const record = this.refreshTask(taskId);
    if (!record) throw new TaskActionError(`later: task ${JSON.stringify(taskId)} not found`);
    const now = new Date();
    const afterReset = "preset" in target && target.preset === "after_limit_reset";
    const givenReset = afterReset ? target.resetAt : undefined;
    const reset = afterReset && givenReset === undefined ? await resolveLimitReset(record, now, this.limitReset, this.store) : null;
    // Resolve against the row as it is after the wait: another process may
    // have moved it meanwhile, and "later" is measured from its current plan.
    const current = this.refreshTask(taskId);
    if (!current) throw new TaskActionError(`later: task ${JSON.stringify(taskId)} not found`);
    const resolved = resolvePostpone(current, target, now, reset);
    if (!resolved.ok) throw new TaskActionError(`later: task ${taskId}: ${resolved.reason}`);
    const moved = await this.moveTask(taskId, resolved.reschedule, {
      kind: "postponed",
      actor: opts.actor,
      details: "preset" in target ? { preset: target.preset } : {},
    });
    if (givenReset !== undefined) writeLimitResetHint(this.store, new Date(givenReset), taskProvider(record));
    return moved;
  }

  /**
   * The Later presets of a task with their resolved times (KTD6), using
   * the plugged-in reset source and the stored hint.
   */
  async postponeOptionsFor(task: string | TaskRecord<unknown>, now: Date = new Date()): Promise<PostponeOption[]> {
    const record = typeof task === "string" ? this.refreshTask(task) : task;
    if (!record) throw new TaskActionError(`later: task ${JSON.stringify(task)} not found`);
    const reset = taskActions(record).later
      ? await resolveLimitReset(record, now, this.limitReset, this.store)
      : null;
    return postponeOptions(record, now, reset);
  }

  /**
   * Reply to a completed provider-call task (ui v2, brainstorm R16/R17):
   * enqueue a child with the parent's conversation as history, the reply as
   * the new user turn, and the parent's provider, model and region. The
   * child runs through the normal window picker (default deadline one hour
   * ahead) and never repeats. Refuses failed and cancelled parents (AE4).
   */
  async replyToTask(
    parentId: string,
    text: string,
    opts: ReplyOptions & ActorOptions = {},
  ): Promise<TaskRecord<unknown>> {
    const parent = this.refreshTask(parentId);
    if (!parent) throw new TaskActionError(`reply: task ${JSON.stringify(parentId)} not found`);
    if (!taskActions(parent).reply) {
      throw new TaskActionError(
        refusal("reply", parent, "only completed provider-call tasks accept a reply"),
      );
    }
    if (typeof text !== "string" || text.trim().length === 0) {
      throw new TaskActionError("reply: text must be a non-empty string");
    }
    const spec = parseBody(parent.bodyJson) as ProviderCallSpec;
    const handoff = replyHandoff(spec);
    const child: ProviderCallSpec = {
      type: "provider_call",
      provider: spec.provider,
      model: spec.model,
      prompt: text,
      // Oldest turns dropped past HISTORY_MAX_CHARS (see capHistory).
      messages: capHistory(taskHistory(parent)),
      ...(spec.systemPrompt !== undefined ? { systemPrompt: spec.systemPrompt } : {}),
      ...(spec.maxTokens !== undefined ? { maxTokens: spec.maxTokens } : {}),
      ...(spec.temperature !== undefined ? { temperature: spec.temperature } : {}),
      ...(spec.preferBatch !== undefined && !spec.batchFailed ? { preferBatch: spec.preferBatch } : {}),
      ...(spec.redactInReceipt !== undefined ? { redactInReceipt: spec.redactInReceipt } : {}),
      ...(spec.tools !== undefined ? { tools: spec.tools } : {}),
      // The reply works in the parent's folder with its profile (checked
      // again at enqueue); it writes no result file of its own.
      ...(handoff ? { handoff } : {}),
      // With keepOrigin, the reply runs in the parent's origin session too
      // (with the parent's turns as history), so it keeps the facts the run needs.
      ...(opts.keepOrigin === true && spec.origin !== undefined ? { origin: spec.origin } : {}),
    };
    const created = await this.enqueueProviderCallTitled(
      child,
      {
        actor: opts.actor,
        deadline: opts.deadline ?? new Date(Date.now() + HOUR_MS),
        region: parent.region,
        parentTaskId: parent.taskId,
        title: opts.title ?? `Re: ${displayTitle(parent) ?? parent.taskId}`,
        originHost: opts.originHost ?? parent.originHost,
        originCwd: opts.originCwd ?? parent.originCwd,
        originSessionId: opts.originSessionId ?? parent.originSessionId,
      },
      // `Re: <parent title>` is as typed as the parent's title.
      opts.title !== undefined ? "typed" : (parent.titleSource ?? "derived"),
    );
    // The child is already committed (with its own `created` event): a
    // failed audit write on the parent must not fail the reply.
    try {
      this.store?.recordEvent(parent.taskId, {
        kind: "replied",
        actor: opts.actor ?? this.actor,
        details: { child_task_id: created.taskId },
      });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(`[tidegap/scheduler] task ${parent.taskId}: could not record the replied event: ${String(err)}`);
    }
    return created;
  }

  /**
   * Dispatch a queued/scheduled provider-call task immediately,
   * bypassing the scheduler's chosen window. Receipt records
   * `intensitySource: "expedited"`. Closure-based tasks (from
   * `defer`) are not expediteable; we throw a clear error.
   */
  async expediteTask(
    taskId: string,
    adapters: TickAdapters,
    opts: ActorOptions = {},
  ): Promise<TickResultEntry> {
    const record = this.refreshTask(taskId);
    if (!record) {
      throw new Error(`expediteTask: task ${JSON.stringify(taskId)} not found`);
    }
    if (record.status === "running") {
      throw new Error(`expediteTask: task ${taskId} is already running`);
    }
    if (record.status === "submitted") {
      throw new Error(
        `expediteTask: task ${taskId} is already submitted to the provider's Batch API (batch id ${record.batchId ?? "unknown"}); poll with tick / check_queue_status`,
      );
    }
    if (
      record.status === "completed" ||
      record.status === "failed" ||
      record.status === "cancelled"
    ) {
      throw new Error(`expediteTask: task ${taskId} is already ${record.status}`);
    }
    if (!record.bodyJson) {
      throw new Error(
        `expediteTask: task ${taskId} is a closure-based task; only provider-call tasks can be expedited`,
      );
    }
    if (unservedCommand(record, adapters)) {
      throw new Error(
        `expediteTask: task ${taskId} runs a shell command, which only the tidegap tick runs; use run now instead`,
      );
    }
    this.clearPendingTimer(taskId);
    const next: TaskRecord<unknown> = {
      ...record,
      scheduledFor: new Date().toISOString(),
      status: "scheduled",
      intensitySource: "expedited",
      notBefore: undefined,
    };
    // Same row-level claim `tick` uses: if a concurrent process (e.g. the
    // cron tick) grabbed the row between our read and here, do NOT
    // dispatch a second (double-billed) provider call.
    const racing = `task ${taskId} was just claimed by another process (racing tick?)`;
    if (!this.writeIf(record, next, PENDING_STATUSES, { kind: "expedited", actor: opts.actor })) throw new Error(racing);
    const provider = taskProvider(record);
    if (this.store && (provider === "command" || provider === "claude-code")) {
      const claim = this.claimHere(this.store, record, adapters, racing);
      return this.holding(record, "provider_call", () => this.dispatchProviderCall(record, adapters, { claim }), { dispatchId: claim.dispatchId, entryId: claim.dispatchId });
    }
    if (this.store && !this.store.claimScheduled(taskId)) {
      const runs = runRead(this.store);
      const earlier = this.store.earlierRun(taskId, runs);
      if (earlier) throw new Error(`expediteTask: ${taskId} ${earlier.text}; it runs at a tick after that`);
      const active = record.jobId ? this.store.activeJobRun(taskId, runs) : undefined;
      throw new Error(active ? otherRunActive(record, active) : racing);
    }
    return this.dispatchProviderCall(record, adapters);
  }

  /**
   * The claim of a direct start of a run with a child process: it gets a
   * register entry as in a tick, with this process as its owner, so that no
   * tick starts a second run of the task or its job while this one may live.
   * It waits for no run slot. Throws when the row is not this process's.
   */
  private claimHere(store: TaskStore, record: TaskRecord<unknown>, adapters: TickAdapters, racing: string): DirectClaim {
    const owner = this.lockedTick?.tick ?? { id: randomUUID(), ...ownProcess() };
    let prepared!: PreparedRun;
    const result = store.claimRun(record.taskId, {
      owner,
      now: Date.now(),
      describe: (row) => {
        prepared = this.prepareRun(row, adapters);
        return prepared.run ? this.runStart(store, row, prepared, owner) : "no_run";
      },
    });
    if (result.claimed) {
      Object.assign(record, result.record);
      return { prepared, dispatchId: result.dispatchId };
    }
    if (result.why === "no_run") return { prepared };
    if (result.why === "earlier_run") throw new Error(`expediteTask: ${record.taskId} ${result.wait.text}; it runs at a tick after that`);
    if (result.why === "job_active") throw new Error(otherRunActive(record, result.activeTaskId));
    throw new Error(racing);
  }

  /** What a claim stores for the run it starts. */
  private runStart(store: TaskStore, row: TaskRecord<unknown>, { spec, limits, routingDecision }: Extract<PreparedRun, { run: true }>, owner: TickDetails): RunStart {
    const project = row.originCwd ?? (row.jobId ? store.getJob(row.jobId)?.originCwd : undefined);
    return {
      ...(project !== undefined ? { project } : {}),
      long: isLongRun(spec.provider, limits),
      event: this.eventFor(row, { ...row, status: "running" }, { kind: "dispatched", details: { ...this.dispatchDetails(spec, limits), tick: owner } })!,
      ...(routingDecision ? { routingDecision } : {}),
    };
  }

  /**
   * Re-score and reschedule a queued/scheduled task against a new
   * deadline. Throws if the task is already running or terminal, or
   * if the new deadline is invalid.
   *
   * `opts.deadlineKind: "absolute"` turns a `quota_reset` task into a plain
   * deadline (a caller-chosen time replaces the quota rule). Omitted, the
   * stored kind is kept, which is what the quota sweep relies on.
   */
  async updateDeadline(
    taskId: string,
    newDeadline: string | Date,
    opts: { deadlineKind?: "absolute" } & ActorOptions = {},
  ): Promise<TaskRecord<unknown>> {
    const record = this.refreshTask(taskId);
    if (!record) {
      throw new Error(`updateDeadline: task ${JSON.stringify(taskId)} not found`);
    }
    if (
      record.status === "running" ||
      record.status === "completed" ||
      record.status === "failed" ||
      record.status === "cancelled"
    ) {
      throw new Error(
        `updateDeadline: task ${taskId} is ${record.status}; can only update queued/scheduled tasks`,
      );
    }
    const parsedDeadline = normalizeDeadline(newDeadline);
    record.deadline = parsedDeadline.toISOString();
    if (opts.deadlineKind === "absolute") {
      record.deadlineKind = "absolute";
      record.quotaProvider = undefined;
    }
    this.clearPendingTimer(taskId);
    if (record.bodyJson) {
      // A new deadline replaces any pinned earliest start.
      record.notBefore = undefined;
      const event: TaskEventInput = { kind: "rescheduled", actor: opts.actor, details: { reason: "deadline" } };
      if (!(await this.scheduleProviderCall(taskId, parsedDeadline, event))) {
        throw new Error(
          `updateDeadline: task ${taskId} is ${record.status}; can only update queued/scheduled tasks`,
        );
      }
    } else if (this.bodies.has(taskId)) {
      await this.schedule(taskId, parsedDeadline);
    }
    return record;
  }

  /**
   * The quota sweep's reschedule (`sweepQuotaDeadlines`). Same window
   * selection as `updateDeadline`, but the ledger write is conditional on
   * the row still being `queued` / `scheduled`: a concurrent ticker may claim,
   * submit or finish the task between the sweep's read and this write.
   * Returns false, writing nothing, when the task is no longer pending.
   * Process-local closure tasks keep the `updateDeadline` path.
   */
  async rescheduleIfPending(taskId: string, newDeadline: Date): Promise<boolean> {
    const record = this.resolveTask(taskId);
    if (!record) return false;
    if (!record.bodyJson) {
      if (record.status !== "queued" && record.status !== "scheduled") return false;
      await this.updateDeadline(taskId, newDeadline);
      return true;
    }
    // Refresh a cached copy: this process may hold a stale status.
    const current = this.store?.get(taskId);
    if (current) Object.assign(record, current);
    if (record.status !== "queued" && record.status !== "scheduled") return false;
    record.deadline = newDeadline.toISOString();
    this.clearPendingTimer(taskId);
    return this.scheduleProviderCall(taskId, newDeadline, {
      kind: "rescheduled",
      actor: "system",
      details: { reason: "quota_sweep" },
    });
  }

  /**
   * Retry a failed task by hand, starting a new attempt count. With a ready
   * adapter for the task's provider in `adapters`, the call runs now and
   * its result comes back. Otherwise, and always for a `command` or
   * `claude-code` task, which only the tidegap tick runs, the task is due
   * now ({@link retryLater}) and the next tick runs it. A manual retry
   * ignores the deadline: the user asked for it. While the failed run has
   * not stopped, the task is due now and a tick after that runs it. Throws
   * for a task that is not failed, stopped during its Batch submit,
   * closure-based or a run of a job.
   */
  async retryTask(taskId: string, adapters: TickAdapters, opts: ActorOptions = {}): Promise<RetryResult> {
    const record = this.refreshTask(taskId);
    if (!record) {
      throw new TaskActionError(`retryTask: task ${JSON.stringify(taskId)} not found`);
    }
    retryRefusal("retryTask", record);
    const provider = taskProvider(record);
    const adapter = provider ? adapters[provider as ProviderName] : undefined;
    if (provider === "command" || provider === "claude-code" || !adapter?.ready) {
      const queued = this.retryLater(taskId, opts);
      return { taskId, status: "scheduled", scheduledFor: queued.scheduledFor! };
    }
    // Row-level claim: don't double-dispatch if a concurrent tick in
    // another process grabbed the freshly re-scheduled row first.
    const racing = () => new TaskActionError(`retryTask: task ${taskId} was just claimed by another process (racing tick?)`);
    if (!this.writeIf(record, retryWrite(record), ["failed"], retryEvent(opts))) throw racing();
    this.attemptsWithoutLedger.delete(taskId);
    if (this.store && !this.store.claimScheduled(taskId)) {
      if (this.store.earlierRun(taskId)) return { taskId, status: "scheduled", scheduledFor: record.scheduledFor! };
      throw racing();
    }
    return await this.dispatchProviderCall(record, adapters);
  }

  /**
   * Retry a failed task on the next tick: `failed → scheduled`, due now, its
   * earliest start, error and completion time cleared, with a `rescheduled`
   * event (`reason: retry`), which starts a new attempt count. A write
   * only, for a process that does not dispatch (the CLI, the page's server)
   * or holds no adapter for the task. A manual retry ignores the deadline.
   * Throws {@link TaskActionError} for a task that is not failed, stopped
   * during its Batch submit, closure-based or a run of a job, and when
   * another process moved the row first.
   */
  retryLater(taskId: string, opts: ActorOptions = {}): TaskRecord<unknown> {
    const record = this.refreshTask(taskId);
    if (!record) throw new TaskActionError(`retryLater: task ${JSON.stringify(taskId)} not found`);
    retryRefusal("retryLater", record);
    this.clearPendingTimer(taskId);
    if (!this.writeIf(record, retryWrite(record), ["failed"], retryEvent(opts))) {
      throw new TaskActionError(`retryLater: task ${taskId} was just claimed by another process (racing tick?)`);
    }
    this.attemptsWithoutLedger.delete(taskId);
    return record;
  }

  /**
   * Pure read-only planning helper: compute the scheduled window and
   * carbon receipt that the same call to `enqueueProviderCall` would
   * produce, without persisting anything. Useful for `schedule_task`
   * with `dry_run: true`.
   */
  async previewProviderCall(
    spec: ProviderCallSpec,
    opts: DeferOptions = {},
  ): Promise<{
    scheduledFor: string;
    estimatedCarbonGCo2: number;
    intensityGCo2PerKwh: number;
    band: GridForecastEntry["band"];
    batchEligible: boolean;
    region: string;
    /** The deadline the commit would store (raised by a `notBefore`). */
    deadline: string;
    /**
     * How many near-equal low-carbon windows sat in the cleanest-tolerance
     * band the shared `selectWindow` chose from (§2.1). A committed
     * `enqueueProviderCall` picks randomly within this same set, so the
     * preview's `scheduledFor` may legitimately differ from the eventual
     * commit's — but the candidate SET is identical. Undefined when no
     * in-deadline window existed (the "run now" fallback below).
     */
    cleanBandSize?: number;
    /**
     * Non-binding cross-provider routing preview (ROADMAP item 1) — the
     * scored candidate list + provisional pick this dry_run WOULD persist,
     * scored at the previewed window's intensity. Present only when the spec
     * carried >= 2 candidates. The binding pick is made at schedule time.
     */
    routingPreview?: RoutingPreview;
  }> {
    // The same refusals as the commit path, so a preview never shows a task
    // the real enqueue would refuse.
    checkedHandoff(spec, opts, "previewProviderCall");
    const requested = normalizeDeadline(opts.deadline);
    // An earliest start (after_limit_reset): same rule as the commit path.
    const notBefore = earliestStart(opts.notBefore);
    const deadline = notBefore
      ? new Date(startFields(notBefore.getTime(), requested.getTime()).deadline)
      : requested;
    const earliestMs = notBefore ? notBefore.getTime() + MINUTE_MS : 0;
    const region = opts.region ?? this.defaultRegion();
    const horizonH = Math.max(
      1,
      Math.min(
        MAX_HORIZON_HOURS,
        Math.ceil((deadline.getTime() - Date.now()) / (60 * 60 * 1000)),
      ),
    );
    const forecast = await this.feed.fetchForecast(region, horizonH);
    const entries = notBefore
      ? forecast.entries.filter((e) => Date.parse(e.datetime) + HOUR_MS > notBefore.getTime())
      : forecast.entries;
    const budgetG = opts.carbonBudgetG;
    const survivors =
      budgetG !== undefined
        ? entries.filter((e) => intensityToGrams(e.carbonIntensityGCo2PerKwh, spec.model) <= budgetG)
        : entries;
    // Shared selection (§2.1): preview and the eventual commit both run
    // `selectWindow` over the same budget survivors, so they agree on the
    // candidate band even though each makes its own random pick within it.
    const selection = selectWindow(survivors, deadline, { rng: this.rng });
    const candidate = selection?.chosen;
    // batchEligible reflects whether the *deadline* is far enough out
    // that Batch API (24h SLA) is still a viable route, not whether the
    // chosen window itself is more than 24h away.
    const batchEligible = deadline.getTime() - Date.now() > 24 * 60 * 60 * 1000;
    if (!candidate) {
      if (budgetG !== undefined && forecast.entries.length > 0) {
        const cheapest = forecast.entries.reduce((a, b) =>
          a.carbonIntensityGCo2PerKwh <= b.carbonIntensityGCo2PerKwh ? a : b,
        );
        const cheapestG = intensityToGrams(cheapest.carbonIntensityGCo2PerKwh, spec.model);
        if (cheapestG > budgetG) {
          throw new CarbonBudgetExceededError(cheapestG, budgetG);
        }
      }
      // No usable window inside the deadline. Mirror what the commit path
      // (`scheduleProviderCall`) does — schedule for "now" — instead of
      // throwing, so dry_run and the real call cannot diverge.
      const head = entries[0] ?? forecast.entries[0];
      if (!head) {
        throw new Error("previewProviderCall: forecast returned no entries");
      }
      // Routing preview at the run-now intensity — same math the commit path's
      // run-now fallback (`scheduleProviderCall`) uses. No-op unless >= 2
      // candidates were supplied.
      const routingPreviewNow = previewRouting(spec.candidates, {
        intensityGCo2PerKwh: head.carbonIntensityGCo2PerKwh,
        weights: spec.routeWeights,
        batchEligible,
        rng: this.rng,
      });
      return {
        scheduledFor: new Date(Math.max(Date.now(), earliestMs)).toISOString(),
        estimatedCarbonGCo2:
          Math.round(intensityToGrams(head.carbonIntensityGCo2PerKwh, spec.model) * 10) / 10,
        intensityGCo2PerKwh: head.carbonIntensityGCo2PerKwh,
        band: head.band,
        batchEligible,
        region,
        deadline: deadline.toISOString(),
        ...(routingPreviewNow ? { routingPreview: routingPreviewNow } : {}),
      };
    }
    // Routing preview at the CHOSEN window's intensity — the block this
    // dry_run would persist. No-op unless >= 2 candidates were supplied.
    const routingPreview = previewRouting(spec.candidates, {
      intensityGCo2PerKwh: candidate.carbonIntensityGCo2PerKwh,
      weights: spec.routeWeights,
      batchEligible,
      rng: this.rng,
    });
    return {
      // A candidate whose hour started in the past is the *current* hour —
      // the commit path dispatches now, so the preview says "now" too.
      scheduledFor:
        earliestMs > new Date(candidate.datetime).getTime()
          ? new Date(earliestMs).toISOString()
          : new Date(candidate.datetime).getTime() <= Date.now()
            ? new Date().toISOString()
            : candidate.datetime,
      estimatedCarbonGCo2: Math.round(intensityToGrams(candidate.carbonIntensityGCo2PerKwh, spec.model) * 10) / 10,
      intensityGCo2PerKwh: candidate.carbonIntensityGCo2PerKwh,
      band: candidate.band,
      batchEligible,
      region,
      deadline: deadline.toISOString(),
      cleanBandSize: selection!.band.length,
      ...(routingPreview ? { routingPreview } : {}),
    };
  }

  /** Snapshot the queue (immutable copy). */
  listTasks(): ReadonlyArray<TaskRecord<unknown>> {
    return Array.from(this.tasks.values());
  }

  /**
   * Runs the dispatch of a row the tick moved to `running`, holding the row
   * until it settles. The run has then ended, whatever its row says (a
   * cancel keeps it), so its register entry goes ({@link endHeldRun}).
   */
  private async holding<T extends TickResultEntry | undefined>(
    record: TaskRecord<unknown>,
    phase: HeldPhase,
    dispatch: () => Promise<T>,
    ids: HoldIds = {},
  ): Promise<T | TickResultEntry> {
    const run: HeldRun = { record, phase, ...ids };
    this.held.set(record.taskId, run);
    if (ids.ofPass) this.runOfCopy.set(record, run);
    try {
      const entry = await dispatch();
      if (run.unwritten) await new Promise<void>((resolve) => (run.settled = resolve));
      if (run.dropped) return droppedEntry(record.taskId, "its outcome could not be stored in time and is dropped");
      await run.writeFile?.();
      return entry;
    } finally {
      this.release(run);
    }
  }

  /** End the hold of a run, once. */
  private release(run: HeldRun): void {
    if (this.held.get(run.record.taskId) !== run) return;
    const { record, entryId, dropped } = run;
    this.held.delete(record.taskId);
    this.endHeldRun(run);
    // The ledger has the finished row: a tick that lives for hours keeps no copy of it.
    if (entryId !== undefined && !dropped && TERMINAL.has(record.status) && this.tasks.get(record.taskId) === record) this.tasks.delete(record.taskId);
  }

  /**
   * Remove the register entry of a run this process held. It stays, for
   * {@link endDeadRuns} or the dead-run check of a later tick, while the
   * child of a stopped run is not proven gone, while the row is `running`
   * (its outcome could not be written, and the entry holds the steps it
   * reached), and when the ledger is busy.
   */
  private endHeldRun(run: HeldRun): void {
    const { dispatchId, entryId, record } = run;
    if (entryId === undefined || !this.store) return;
    try {
      const entry = this.knownRuns().get(record.taskId);
      if (!entry || runKey(entry) !== entryId) return;
      const running = dispatchId !== undefined ? this.store.ownsRun(record.taskId, dispatchId) : this.store.get(record.taskId)?.status === "running";
      if (running) return;
      if (this.stillStopping(run)) {
        // The stop is over, whichever way the run settled: from now on the user may release it.
        if (this.store.get(record.taskId)?.status === "cancelled") this.noteStopped(record.taskId);
        return;
      }
      this.store.endRun(record.taskId, entryId);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(`[tidegap/scheduler] task ${run.record.taskId}: could not remove its run entry: ${describeErr(err)}`);
    }
  }

  /** Whether a run this process stopped has a registered child that is not proven gone. */
  private stillStopping(run: HeldRun): boolean {
    if (!run.stopped || run.dispatchId === undefined) return false;
    const entry = this.knownRuns().get(run.record.taskId);
    return entry?.dispatchId === run.dispatchId && runIsOver(entry, false, this.lockedTick?.child?.bind(this.lockedTick)) === false;
  }

  /** Note on the `cancelled` event of a task that its run has been stopped; `queue cancel --release` waits for it. */
  private noteStopped(taskId: string): void {
    try {
      this.store?.annotateEvent(taskId, "cancelled", { stopped_run: true });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(`[tidegap/scheduler] task ${taskId}: could not note the stopped run: ${describeErr(err)}`);
    }
  }

  /** Mark the held run of a task as stopped ({@link HeldRun.stopped}). */
  private markStopped(taskId: string): void {
    const run = this.held.get(taskId);
    if (run) run.stopped = true;
  }

  /**
   * Watch a held row while its run is in flight: read its status every
   * {@link RUN_STATUS_CHECK_MS} and abort the returned signal once another
   * writer moved it off `running` (a cancel, or a `failed` written
   * elsewhere), so a retry can never overlap the run; `end` stops the watch
   * when the run settles.
   */
  private cancelWatch(taskId: string): { signal: AbortSignal; abort: () => void; end: () => void } {
    const controller = new AbortController();
    const timer = setInterval(() => {
      let status: TaskStatus | undefined;
      try {
        status = (this.store?.get(taskId) ?? this.tasks.get(taskId))?.status;
      } catch {
        return; // a busy ledger: the next check reads it again
      }
      if (status === undefined || status === "running") return;
      clearInterval(timer);
      controller.abort();
    }, RUN_STATUS_CHECK_MS);
    timer.unref?.();
    return { signal: controller.signal, abort: () => controller.abort(), end: () => clearInterval(timer) };
  }

  /**
   * A run the watch stopped because its row left `running`. A cancel keeps
   * the row, and its event gains `stopped_run: true`; any other move (a row
   * failed elsewhere) keeps what that writer wrote. Nothing else is written,
   * as for a late result; the writer that moved the row settled its series.
   */
  private stoppedRun(record: TaskRecord<unknown>): TickResultEntry {
    let status: TaskStatus = "cancelled";
    try {
      status = this.store?.get(record.taskId)?.status ?? record.status;
    } catch {
      // A busy ledger: report it as the cancel the watch most likely saw.
    }
    record.status = status;
    if (status !== "cancelled") {
      // eslint-disable-next-line no-console
      console.warn(`[tidegap/scheduler] task ${record.taskId} was ${status} while running; its run was stopped`);
      return { taskId: record.taskId, status: "failed", error: `task was ${status} while running; its run was stopped` };
    }
    this.noteStopped(record.taskId);
    // eslint-disable-next-line no-console
    console.warn(`[tidegap/scheduler] task ${record.taskId} was cancelled while running; its run was stopped`);
    return { taskId: record.taskId, status: "failed", error: STOPPED_RUN_ERROR };
  }

  /**
   * The retry funnel: every provider-call run that fails ends here. A
   * one-off row whose failure class may retry, with retries left and a next
   * start that fits before its deadline, goes back to `scheduled`
   * (compare-and-set on `expected`, `running` by default) with an
   * `attempt_failed` event: `notBefore` is the next start, the fallback time
   * one minute later, the deadline unchanged, the estimate, the run-now mark
   * and any batch id cleared. Anything else fails for good: `failed`, with
   * `attempts` and `failure_class` on the event and `(after N attempts)` on
   * the error when more than one ran. A job row always fails for good (the
   * job sweep makes its retry row). The series rolls on a final failure
   * only, in the transaction of its write. `unchangedSince` (for a row that is still open
   * to a reschedule) and `key` as in {@link writeIf}. Synchronous; an async caller then
   * plans the next attempt's window ({@link planRetryWindow}).
   */
  private failRun(
    record: TaskRecord<unknown>,
    failure: RunFailure,
    expected: readonly TaskStatus[] = ["running"],
    unchangedSince?: TaskRecord<unknown>,
    key?: RunKey,
  ): TickResultEntry {
    const now = Date.now();
    const failureClass: FailureClass = classifyFailure(failure.facts);
    const attempt = this.store ? attemptNumber(this.listTaskEvents(record.taskId)) : (this.attemptsWithoutLedger.get(record.taskId) ?? 0) + 1;
    let spec: Pick<ProviderCallSpec, "provider" | "caps" | "summarize"> | undefined;
    try {
      spec = JSON.parse(record.bodyJson ?? "null") as ProviderCallSpec | undefined;
    } catch {
      spec = undefined;
    }
    const deadlineMs = record.deadline ? Date.parse(record.deadline) : Number.NaN;
    const notBeforeMs = record.notBefore ? Date.parse(record.notBefore) : Number.NaN;
    let plan: ReturnType<typeof planRetry> | undefined;
    if (!record.jobId && typeof spec?.provider === "string" && isRetryableFailure(failureClass)) {
      plan = planRetry({
        attempt,
        ...retryPolicyOf(this.runLimitsFor(spec)),
        failedAt: now,
        ...(Number.isFinite(deadlineMs) ? { deadline: deadlineMs } : {}),
        ...(Number.isFinite(notBeforeMs) ? { notBefore: notBeforeMs } : {}),
      });
    }
    const firstLine = failure.error.split("\n")[0]!.slice(0, 300);
    if (plan && "retryAt" in plan) {
      const retryAt = new Date(plan.retryAt).toISOString();
      const fallback = Number.isFinite(deadlineMs) ? Math.min(plan.retryAt + MINUTE_MS, deadlineMs) : plan.retryAt + MINUTE_MS;
      const next: TaskRecord<unknown> = {
        ...record,
        status: "scheduled",
        notBefore: retryAt,
        scheduledFor: new Date(fallback).toISOString(),
        estimatedCarbonGCo2: undefined,
        intensitySource: undefined,
        batchId: undefined,
        bodyJson: withoutBatchMark(record.bodyJson),
        completedAt: undefined,
        error: undefined,
      };
      const event: TaskEventInput = {
        kind: "attempt_failed",
        details: { ...failure.details, attempt, failure_class: failureClass, error: firstLine, retry_at: retryAt },
      };
      if (!this.writeIf(record, next, expected, event, unchangedSince, key)) {
        return droppedEntry(record.taskId, `task was ${record.status} while running; retry dropped`);
      }
      if (!this.store) this.attemptsWithoutLedger.set(record.taskId, attempt);
      return { taskId: record.taskId, status: "retrying", retryAt, error: failure.error };
    }
    // The Batch submit marker stays exact: retry refusals compare the error with it.
    const error =
      failureClass === "batch_submit_interrupted" ? failure.error : finalFailureError(failure.error, attempt, plan && "final" in plan ? plan.final : undefined);
    const event: TaskEventInput = { kind: "failed", details: { ...failure.details, attempts: attempt, failure_class: failureClass } };
    const failed: TaskRecord<unknown> = { ...record, status: "failed", completedAt: new Date(now).toISOString(), error };
    const roll = failure.keepSeries ? undefined : () => this.rollSeries(record);
    if (!this.writeIf(record, failed, expected, event, unchangedSince, key, roll)) {
      return droppedEntry(record.taskId, `task was ${record.status} while running; failure dropped`);
    }
    this.attemptsWithoutLedger.delete(record.taskId);
    return { taskId: record.taskId, status: "failed", error };
  }

  /** {@link failRun} for a thrown error: its facts, and its run details (`steps`, `stopped_by`, `truncated`) for the event. */
  private failRunWith(record: TaskRecord<unknown>, err: unknown): TickResultEntry {
    const details = runDetails((err as { details?: unknown } | null)?.details);
    return this.failRun(record, { error: err instanceof Error ? err.message : String(err), facts: failureFactsOf(err), details });
  }

  /**
   * After {@link failRun} queued another attempt: plan it at the cleanest
   * hour between its earliest start and its deadline. Best effort: without
   * a deadline, or when the forecast fails, the row keeps its fallback time
   * and `replanSweep` plans it before a later tick, as for every run of a pass.
   */
  private async planRetryWindow(entry: TickResultEntry): Promise<TickResultEntry> {
    if (entry.status !== "retrying" || this.held.get(entry.taskId)?.ofPass) return entry;
    const record = this.tasks.get(entry.taskId);
    if (!record?.deadline) return entry;
    try {
      await this.scheduleProviderCall(entry.taskId, new Date(record.deadline));
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(`[tidegap/scheduler] could not plan the next attempt of ${entry.taskId}: ${describeErr(err)}; replanSweep plans it later`);
    }
    return entry;
  }

  /**
   * The tick-lock rule for a `running` row, shared by the head of a locked
   * tick and the job sweep: true when the run was dispatched under another
   * locked tick whose process is gone, or under this one and this process no
   * longer holds it (an unexpected error dropped it); false when this
   * process holds it, the other tick's process still runs, or the run's
   * register entry says it may live ({@link runIsOver}; without the lock an
   * entry always does). Undefined when this scheduler holds no lock, the row's newest event (progress lines
   * aside) is not a dispatch with tick details (no locked tick ran it, or the row moved on since), or the host
   * cannot tell whether that tick's process runs: the run may be live.
   */
  deadTickRun(row: TaskRecord<unknown>): boolean | undefined {
    const entry = this.store?.runRegister().get(row.taskId);
    const over = entry && this.runOver(entry);
    // A batch call is named by its entry alone: its claim writes no event.
    if (over === false || isBatchEntry(entry)) return over;
    const locked = this.lockedTick;
    if (!locked) return undefined;
    const tick = tickDispatch(this.listTaskEvents(row.taskId))?.tick;
    if (!tick) return undefined;
    const runs = this.ownerRuns(row.taskId, tick, locked);
    return runs === undefined ? undefined : !runs;
  }

  /** Whether `owner` still runs the task: this process's own map says so for its own id, the process check for another; undefined when it cannot tell. */
  private ownerRuns(taskId: string, owner: TickDetails, locked: LockedTick): boolean | undefined {
    if (owner.id === locked.tick.id) return this.held.has(taskId);
    try {
      return locked.isRunning(owner, this.tickProbe(locked));
    } catch {
      return undefined;
    }
  }

  /**
   * The head of a locked tick, before any sweep claims a row: a one-off
   * `running` row whose run a dead tick dispatched ({@link deadTickRun})
   * fails as interrupted through the retry funnel (another attempt when the
   * policy allows it), and a Batch row with its batch id goes back to
   * `submitted` for the poll sweep. A row whose batch submit died fails for
   * good: the provider may have the batch. Compare-and-set from `running`. Job rows
   * are the job sweep's; rows this scheduler holds are live. A closure row
   * (no body) whose owner process is gone fails as interrupted
   * ({@link failGoneOwner}). One read for both, so an idle tick makes one
   * statement. Returns the entries of the rows it failed or queued again.
   */
  private freeDeadTickRuns(): TickResultEntry[] {
    if (!this.lockedTick || !this.store) return [];
    let rows: TaskRecord<unknown>[];
    try {
      rows = this.store.list({ runningOrClosure: true });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(`[tidegap/scheduler] tick: could not read running or closure rows: ${describeErr(err)}; no dead run or dead owner's row freed this round`);
      return [];
    }
    const out: TickResultEntry[] = [];
    const probe = this.tickProbe(this.lockedTick);
    for (const row of rows) {
      if (row.jobId || this.held.has(row.taskId)) continue;
      try {
        if (row.bodyJson === undefined) {
          const entry = this.failGoneOwner(row, probe);
          if (entry) out.push(entry);
          continue;
        }
        // Read before the evidence, and compared in the write: a run that another tick starts meanwhile is not the one judged here.
        const run = this.store.runRegister().get(row.taskId);
        const key = run?.token ?? newestDispatch(this.listTaskEvents(row.taskId))?.id;
        const dead = this.deadTickRun(row);
        // Undecided: the job sweep's time rule, each possible send counted (a live tick stopped the run by then).
        if (dead === false || (dead === undefined && !(tickDispatch(this.listTaskEvents(row.taskId))?.tick && oneOffPastLimits(this, row, this.sleepDetails().sleep)))) continue;
        const record = this.cacheRow(row);
        if (row.batchId) {
          this.writeIf(record, { ...row, status: "submitted", completedAt: undefined, error: undefined }, ["running"], undefined, undefined, key);
          continue;
        }
        const entry = this.failRun(record, interruption(run?.phase === "batch_submit", run), ["running"], undefined, key);
        if (entry.status === "retrying" || record.status === "failed") out.push(entry);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn(`[tidegap/scheduler] tick: could not free ${row.taskId} of a dead tick: ${describeErr(err)}; skipping this round`);
      }
    }
    return out;
  }

  /** The process reads of the current tick, shared by the closure-owner check and the tick lock rule. */
  private tickProbe(locked: LockedTick): OwnerProbe {
    return (this.probe ??= this.ownerProbe(locked));
  }

  /**
   * The reads of the closure-owner check and the tick lock rule for one
   * tick: each pid is signalled (signal 0) and read by `ps` at most once, and
   * `ps` runs only for a pid
   * that exists and is not this process. Each `ps` read waits synchronously
   * (up to its own timeout): once the reads of this tick took
   * {@link OWNER_PS_BUDGET_MS}, the rest read as unknown and their rows
   * stay, so a slow `ps` cannot hold the tick (and its lock) for long.
   */
  private ownerProbe(locked: LockedTick): OwnerProbe {
    const exists = new Map<number, boolean>();
    const started = new Map<number, string | undefined>();
    let psMs = 0;
    return {
      self: ownProcess(),
      platform: process.platform,
      exists: (pid) => {
        if (!exists.has(pid)) exists.set(pid, processExists(pid));
        return exists.get(pid)!;
      },
      startedAt: (pid) => {
        if (!started.has(pid)) {
          if (psMs >= OWNER_PS_BUDGET_MS) return undefined;
          const from = performance.now();
          started.set(pid, locked.startedAt?.(pid));
          psMs += performance.now() - from;
        }
        return started.get(pid);
      },
    };
  }

  /**
   * A closure row (no body) whose owner process is gone ({@link ownerGone},
   * the owner in its `created` event): fail it as interrupted, with no
   * retry, since no other process can run it. Kept: a row this process holds
   * the closure of, a row with no owner fact (an older runtime, a Python
   * process that could not read its start time), and every row whose owner
   * may live. Compare-and-set from the status as read, with the timing
   * guard: a row another writer cancelled, ran or moved since is not failed
   * and gets no notice.
   */
  private failGoneOwner(row: TaskRecord<unknown>, probe: OwnerProbe): TickResultEntry | undefined {
    if (this.bodies.has(row.taskId)) return undefined;
    const owner = readOwner(this.listTaskEvents(row.taskId).find((e) => e.kind === "created")?.details);
    if (!owner || !ownerGone(owner, probe)) return undefined;
    const record = this.cacheRow(row);
    const failed = this.writeIf(
      record,
      { ...row, status: "failed", completedAt: new Date().toISOString(), error: CLOSURE_OWNER_GONE_ERROR },
      [row.status],
      { kind: "failed", details: { reason: "interrupted", attempts: 1, failure_class: "interrupted" } },
      row,
    );
    return failed ? { taskId: row.taskId, status: "failed", error: CLOSURE_OWNER_GONE_ERROR } : undefined;
  }

  /**
   * A forced stop of the tick (KTD12, batch 25 KTD4): settle every row this
   * scheduler moved to `running` in a tick whose dispatch has not settled,
   * by what the row was doing:
   *   - a provider call fails as interrupted (`JOB_INTERRUPTED_ERROR`)
   *     through the retry funnel: a one-off row with retries left is
   *     queued again, its window planned before a later tick;
   *   - a Batch poll goes back to `submitted` with its `batchId`: the batch
   *     is live at the provider, and the next tick polls it again;
   *   - a Batch submit fails with `BATCH_SUBMIT_INTERRUPTED_ERROR`: the
   *     provider may have accepted the batch, so no retry path runs it again.
   * Compare-and-set from `running`, so a row another writer finished first
   * keeps its status; rows another process holds, or a crashed tick
   * stranded, are not touched (the job sweep frees job runs, and the next
   * tick a Batch poll past its deadline: `freeStrandedPolls`). Each row is
   * settled by itself: one failed write leaves that row and its register
   * entry to the next tick and does not stop the others. Synchronous, for
   * a process about to exit. Returns the ids it failed or queued again; a
   * second call changes nothing.
   */
  failHeldRuns(): string[] {
    const failed: string[] = [];
    for (const run of this.held.values()) {
      run.stopped = true;
      // The process ends: a write refused now is the next tick's to settle.
      run.ofPass = false;
      try {
        if (run.unwritten) {
          run.dropped = true;
          run.dropped = !run.unwritten();
          run.unwritten = undefined;
        } else if (this.failHeldRun(run)) failed.push(run.record.taskId);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn(`[tidegap/scheduler] task ${run.record.taskId}: could not settle its stopped run: ${describeErr(err)}; the next tick settles it`);
      }
      this.endHeldRun(run);
      run.settled?.();
    }
    this.held.clear();
    return failed;
  }

  /** {@link failHeldRuns} for one row; true when it failed it or queued it again. */
  private failHeldRun(run: HeldRun): boolean {
    const { record, phase } = run;
    if (phase === "batch_poll") {
      this.writeIf(record, { ...record, status: "submitted", completedAt: undefined, error: undefined }, ["running"]);
      return false;
    }
    return this.failInterrupted(run).status === "retrying" || record.status === "failed";
  }

  /** Settle a run whose process stops. Its next attempt keeps the fallback time; a later pass plans it. */
  private failInterrupted({ record, phase }: HeldRun): TickResultEntry {
    const failure = interruption(phase === "batch_submit", this.knownRuns().get(record.taskId));
    if (record.jobId) failure.details = { ...failure.details, job_id: record.jobId };
    return this.failRun(record, failure);
  }

  /**
   * The first stop of the process: end the calls to providers that are under
   * way, each settled as in {@link failHeldRuns}. The runs with a child
   * process settle when their runner has stopped it. A Batch submit goes on:
   * the provider may have taken it, and only its answer names the batch.
   */
  stopCalls(): void {
    for (const run of this.held.values()) {
      const { interrupt } = run;
      run.interrupt = undefined;
      interrupt?.();
    }
  }

  /** Cancel and clean up timers. Mostly for tests. */
  shutdown(): void {
    for (const timer of this.pendingTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
    this.store?.close();
  }

  private async schedule(taskId: string, deadline: Date): Promise<void> {
    const record = this.tasks.get(taskId);
    if (!record) return;
    const horizonH = Math.max(
      1,
      Math.min(
        MAX_HORIZON_HOURS,
        Math.ceil((deadline.getTime() - Date.now()) / (60 * 60 * 1000)),
      ),
    );
    const forecast = await this.feed.fetchForecast(record.region, horizonH);
    // Optional carbon-budget filter. If a budget is set, drop entries whose
    // estimated grams exceed it; if zero usable windows remain, fail rather
    // than dispatch into a dirty hour.
    const budgetG = record.carbonBudgetG;
    const survivors =
      budgetG !== undefined
        ? forecast.entries.filter((e) => intensityToGrams(e.carbonIntensityGCo2PerKwh) <= budgetG)
        : forecast.entries;
    // Shared selection: cleanest-tolerance-band tie-break with the
    // scheduler's rng, so committed tasks spread across the clean band
    // instead of all colliding on the single trough hour (§2.1).
    const candidate = selectWindow(survivors, deadline, { rng: this.rng })?.chosen;
    if (!candidate) {
      if (budgetG !== undefined && forecast.entries.length > 0) {
        const cheapest = forecast.entries.reduce((a, b) =>
          a.carbonIntensityGCo2PerKwh <= b.carbonIntensityGCo2PerKwh ? a : b,
        );
        const cheapestG = intensityToGrams(cheapest.carbonIntensityGCo2PerKwh);
        if (cheapestG > budgetG) {
          this.failTask(taskId, new CarbonBudgetExceededError(cheapestG, budgetG));
          return;
        }
      }
      // No usable window inside the deadline — dispatch immediately rather
      // than miss the deadline.
      this.dispatchSafe(taskId, new Date(), undefined);
      return;
    }
    if (new Date(candidate.datetime).getTime() <= Date.now()) {
      // The chosen window is the *current* hour (its start is in the
      // past) — dispatch now, keeping the scored entry for the receipt.
      this.dispatchSafe(taskId, new Date(), candidate);
      return;
    }
    if (
      !this.writeIf(
        record,
        { ...record, status: "scheduled", scheduledFor: candidate.datetime },
        PENDING_STATUSES,
      )
    ) {
      // Cancelled from another process during the forecast fetch.
      this.rejectMissedClosure(taskId, record);
      return;
    }
    const wait = Math.max(0, new Date(candidate.datetime).getTime() - Date.now());
    // Node's setTimeout overflows the signed-32-bit ms range (~24.85 days).
    // Cap each hop at 2_000_000_000 ms (~23.1 days) and re-schedule when
    // the timer fires before the actual window.
    const safeWait = Math.min(wait, 2_000_000_000);
    const timer = setTimeout(() => {
      this.pendingTimers.delete(taskId);
      if (safeWait < wait) {
        // Re-entry after a capped hop. Errors route to failTask so a
        // transient feed failure never becomes an unhandledRejection.
        this.schedule(taskId, deadline).catch((err) => this.failClosure(taskId, err));
      } else {
        this.dispatchSafe(taskId, new Date(candidate.datetime), candidate);
      }
    }, safeWait);
    this.pendingTimers.set(taskId, timer);
  }

  /** Fire-and-forget wrapper around `dispatch` that routes any unexpected
   *  rejection to `failTask` instead of an unhandledRejection. */
  private dispatchSafe(
    taskId: string,
    ranAt: Date,
    forecastEntry: GridForecastEntry | undefined,
  ): void {
    this.dispatch(taskId, ranAt, forecastEntry).catch((err) => this.failClosure(taskId, err));
  }

  /**
   * The `.catch` of a closure task's fire-and-forget step: fail the task,
   * and never throw. Only this process holds the closure, so a fail a busy
   * ledger refused is tried again here after {@link REFUSED_FAIL_RETRY_MS}
   * until the ledger takes it; any other refusal rejects the awaiter.
   */
  private failClosure(taskId: string, err: unknown, retry = false): void {
    const error = err instanceof Error ? err : new Error(String(err));
    try {
      this.failTask(taskId, error);
    } catch (failErr) {
      if (!isLedgerBusy(failErr)) {
        // eslint-disable-next-line no-console
        console.warn(`[tidegap/scheduler] task ${taskId}: could not record its failure: ${describeErr(failErr)}`);
        this.resolvers.get(taskId)?.reject(error);
        this.bodies.delete(taskId);
        this.resolvers.delete(taskId);
        return;
      }
      if (!retry) {
        // eslint-disable-next-line no-console
        console.warn(`[tidegap/scheduler] task ${taskId}: could not record its failure: ${describeErr(failErr)}; trying again`);
      }
      this.clearPendingTimer(taskId);
      const timer = setTimeout(() => {
        this.pendingTimers.delete(taskId);
        this.failClosure(taskId, error, true);
      }, REFUSED_FAIL_RETRY_MS);
      this.pendingTimers.set(taskId, timer);
    }
  }

  /**
   * Plan a provider-call row the ledger holds `queued` with no window
   * (`replanSweep`): a busy ledger refused its window write and its fail,
   * and no tick takes such a row. A row enqueued less than
   * {@link STRANDED_QUEUED_GRACE_MS} before `now` is left alone: its own
   * process may still be planning it. Same path as a fresh enqueue. A plan
   * error other than a busy ledger fails the row while it is still `queued`
   * (never a row another process planned meanwhile); a busy ledger throws,
   * and the next sweep tries again. Returns whether this call wrote the row.
   */
  async planStranded(taskId: string, now: Date = new Date()): Promise<boolean> {
    const record = this.refreshTask(taskId);
    if (!record?.bodyJson || record.status !== "queued" || !record.deadline) return false;
    if (!(Date.parse(record.enqueuedAt) <= now.getTime() - STRANDED_QUEUED_GRACE_MS)) return false;
    try {
      return await this.scheduleProviderCall(taskId, new Date(record.deadline));
    } catch (err) {
      if (isLedgerBusy(err)) throw err;
      return this.failTask(taskId, err instanceof Error ? err : new Error(String(err)), ["queued"]);
    }
  }

  /**
   * A closure task's write missed: another process cancelled, claimed or
   * finished its row. Reject the awaiter with the status the ledger now
   * holds and drop the body, so `defer()` never waits forever. A no-op for
   * a provider call, which has no awaiter.
   */
  private rejectMissedClosure(taskId: string, record: TaskRecord<unknown>): void {
    this.resolvers.get(taskId)?.reject(new Error(`task ${taskId} ${record.status}`));
    this.bodies.delete(taskId);
    this.resolvers.delete(taskId);
  }

  /**
   * Fail a task with a compare-and-set on `expected` and, with
   * `unchangedSince` (the row read before a forecast await), on its timing:
   * a row another process moved meanwhile keeps that write.
   */
  private failTask(
    taskId: string,
    err: Error,
    expected: readonly TaskStatus[] = UNFINISHED_STATUSES,
    unchangedSince?: TaskRecord<unknown>,
  ): boolean {
    const record = this.tasks.get(taskId);
    if (!record) return false;
    // Never overwrite a terminal state (a completed = billed dispatch, or
    // an explicit cancellation) with "failed".
    if (
      record.status === "completed" ||
      record.status === "failed" ||
      record.status === "cancelled"
    ) {
      return false;
    }
    const next: TaskRecord<unknown> = {
      ...record,
      status: "failed",
      completedAt: new Date().toISOString(),
      error: err.message,
    };
    // Compare-and-set: never overwrite a row another process finished,
    // cancelled or moved meanwhile.
    if (!this.writeIf(record, next, expected, undefined, unchangedSince)) {
      this.rejectMissedClosure(taskId, record);
      return false;
    }
    const resolver = this.resolvers.get(taskId);
    resolver?.reject(err);
    this.bodies.delete(taskId);
    this.resolvers.delete(taskId);
    return true;
  }

  private async dispatch(
    taskId: string,
    ranAt: Date,
    forecastEntry: GridForecastEntry | undefined,
  ): Promise<void> {
    const record = this.tasks.get(taskId);
    const body = this.bodies.get(taskId);
    const resolver = this.resolvers.get(taskId);
    if (!record || !body) return;
    if (!this.writeIf(record, { ...record, status: "running" }, PENDING_STATUSES, { kind: "dispatched" })) {
      // Cancelled (possibly from another process) before the window came.
      this.rejectMissedClosure(taskId, record);
      return;
    }
    const start = Date.now();
    // The try/catch is deliberately narrow: it covers ONLY the user's task
    // body. Once the body has succeeded, every piece of bookkeeping below
    // (intensity fetch, receipt build/sign, ledger write) is fail-soft —
    // a successful run must never be re-labelled "failed" by its paperwork.
    let result: unknown;
    try {
      result = await body();
    } catch (err) {
      this.writeIf(
        record,
        {
          ...record,
          status: "failed",
          completedAt: new Date().toISOString(),
          error: err instanceof Error ? err.message : String(err),
        },
        ["running"],
      );
      resolver?.reject(err);
      this.bodies.delete(taskId);
      this.resolvers.delete(taskId);
      return;
    }
    const durationMs = Date.now() - start;

    // The task may have been cancelled while the body was running — the
    // resolver was already rejected by cancelTask. Do not overwrite the
    // cancelled ledger row with a completed record + late result.
    // (Widen through a local: TS otherwise keeps `record.status` narrowed
    // to the "running" literal assigned above.)
    const statusAfterRun = record.status as TaskRecord["status"] as string;
    if (statusAfterRun === "cancelled") {
      // eslint-disable-next-line no-console
      console.warn(
        `[tidegap/scheduler] task ${taskId} was cancelled while running; dropping its late result`,
      );
      this.bodies.delete(taskId);
      this.resolvers.delete(taskId);
      return;
    }

    // The scheduler scored `forecastEntry` when it picked the window —
    // that is the estimate. `actual` is the intensity observed when the
    // task actually ran. If we dispatched without a forecast (immediate
    // fallback) there is no separate estimate, so the two coincide.
    let source: "scored" | "current" = "scored";
    let estimatedIntensityG: number | undefined;
    if (forecastEntry) {
      estimatedIntensityG = forecastEntry.carbonIntensityGCo2PerKwh;
    } else {
      source = "current";
    }
    let actualIntensityG: number | undefined;
    let gridSource: GridForecast["source"] | undefined;
    let signalType: GridForecast["signalType"];
    try {
      const current = await this.fetchCurrentIntensity(record.region, ranAt);
      actualIntensityG = current.intensityG;
      gridSource = current.source;
      signalType = current.signalType;
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[tidegap/scheduler] intensity fetch for the receipt failed (${describeErr(err)}); receipt falls back to the schedule-time estimate`,
      );
    }
    let receipt: CarbonReceipt | undefined;
    try {
      const intensityForActual = actualIntensityG ?? estimatedIntensityG;
      const actualCarbonGCo2 =
        intensityForActual !== undefined
          ? Math.round(intensityToGrams(intensityForActual) * 10) / 10
          : 0;
      const estimatedCarbonGCo2 =
        estimatedIntensityG !== undefined
          ? Math.round(intensityToGrams(estimatedIntensityG) * 10) / 10
          : actualCarbonGCo2;
      const deltaPct =
        estimatedCarbonGCo2 > 0
          ? Math.round(
              ((actualCarbonGCo2 - estimatedCarbonGCo2) / estimatedCarbonGCo2) * 1000,
            ) / 10
          : 0;
      receipt = this.maybeSign({
        taskId,
        ranAt: ranAt.toISOString(),
        region: record.region,
        estimatedCarbonGCo2,
        actualCarbonGCo2,
        deltaPct,
        durationMs,
        // Provenance: the raw intensity + which feed produced it. Left
        // undefined when the receipt-side fetch failed. Closure tasks
        // have no model, so the energy coefficients are the flat legacy
        // fallback tier.
        intensityGCo2PerKwh: actualIntensityG,
        gridSource,
        signalType,
        energySource: "fallback",
        energyResolution: "default",
      });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[tidegap/scheduler] failed to build the carbon receipt for ${taskId}: ${describeErr(err)}; task stays completed without a receipt`,
      );
    }
    try {
      this.writeIf(
        record,
        {
          ...record,
          status: "completed",
          completedAt: new Date().toISOString(),
          result,
          receipt,
          intensitySource: source,
        },
        ["running"],
      );
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[tidegap/scheduler] failed to persist completed task ${taskId}: ${describeErr(err)}`,
      );
    }
    resolver?.resolve(result);
    this.bodies.delete(taskId);
    this.resolvers.delete(taskId);
  }

  /**
   * Pick a carbon window for a provider-call task and write it with a
   * compare-and-set on the pending statuses. Returns false when another
   * process moved the row on meanwhile (nothing written, cache reloaded).
   *
   * A future `notBefore` (a pinned day or a series successor) drops forecast
   * hours that end before it. When the forecast does not reach it yet, the
   * row is written `scheduled` at its current `scheduledFor` clamped into
   * [notBefore, deadline] with no estimate ("unplanned"); `replanSweep`
   * re-scores it once the forecast covers it.
   */
  private async scheduleProviderCall(taskId: string, deadline: Date, event?: TaskEventInput): Promise<boolean> {
    const record = this.tasks.get(taskId);
    if (!record) return false;
    // The stored row before the forecast await: the final write misses when
    // another process changed the row's timing meanwhile (run now, a pin).
    const before = this.store?.get(taskId);
    // Parse the full spec out of the persisted body so the per-model energy
    // coefficients (v0.10) factor into the budget filter + estimated-carbon
    // receipt, and so cross-provider routing (ROADMAP item 1) can see the
    // candidate list. `specModel` drives WINDOW selection (chosen once,
    // before provider scoring); routing may overwrite the model afterward.
    let spec: ProviderCallSpec | undefined;
    let specModel: string | undefined;
    if (record.bodyJson) {
      try {
        spec = parseBody(record.bodyJson) as ProviderCallSpec | undefined;
        if (typeof spec?.model === "string") specModel = spec.model;
      } catch {
        // Corrupt body; downstream dispatch will fail it. Fall back to
        // the legacy flat estimate here.
      }
    }
    const horizonH = Math.max(
      1,
      Math.min(
        MAX_HORIZON_HOURS,
        Math.ceil((deadline.getTime() - Date.now()) / (60 * 60 * 1000)),
      ),
    );
    const forecast = await this.feed.fetchForecast(record.region, horizonH);
    const notBeforeMs = record.notBefore ? Date.parse(record.notBefore) : Number.NaN;
    const pinned = Number.isFinite(notBeforeMs) && notBeforeMs > Date.now();
    let entries = forecast.entries;
    if (pinned) {
      entries = entries.filter((e) => Date.parse(e.datetime) + HOUR_MS > notBeforeMs);
      // Unplanned until the forecast covers the window's first day (or the
      // whole window when shorter); `replanSweep` plans it then. Planning on
      // the first hours alone would fix the run time at the day's start.
      const last = entries[entries.length - 1];
      const coveredTo = last ? Date.parse(last.datetime) + HOUR_MS : Number.NEGATIVE_INFINITY;
      // One hour of slack: forecast hours start on the hour, so a forecast
      // fetched up to the deadline can end just short of it.
      const needEnd = Math.min(deadline.getTime(), notBeforeMs + DAY_MS) - HOUR_MS;
      if (entries.length === 0 || coveredTo < needEnd) {
        record.status = "scheduled";
        record.scheduledFor = clampIso(record.scheduledFor, notBeforeMs, deadline.getTime());
        record.estimatedCarbonGCo2 = undefined;
        return this.persist(record, before, event);
      }
    }
    // One minute past a pinned start: a picked hour that contains it would
    // otherwise give `scheduledFor === notBefore`, which reads as an exact pin.
    const earliest = pinned ? notBeforeMs + MINUTE_MS : Date.now();
    const budgetG = record.carbonBudgetG;
    const survivors =
      budgetG !== undefined
        ? entries.filter((e) => intensityToGrams(e.carbonIntensityGCo2PerKwh, specModel) <= budgetG)
        : entries;
    // Shared selection (§2.1): same cleanest-tolerance-band tie-break as
    // the recommend path, so committed provider-call tasks spread too.
    const candidate = selectWindow(survivors, deadline, { rng: this.rng })?.chosen;
    if (!candidate) {
      if (budgetG !== undefined && entries.length > 0) {
        const cheapest = entries.reduce((a, b) =>
          a.carbonIntensityGCo2PerKwh <= b.carbonIntensityGCo2PerKwh ? a : b,
        );
        const cheapestG = intensityToGrams(cheapest.carbonIntensityGCo2PerKwh, specModel);
        if (cheapestG > budgetG) {
          return this.failTask(taskId, new CarbonBudgetExceededError(cheapestG, budgetG), PENDING_STATUSES, before);
        }
      }
      // No usable window — schedule for `now` (or the pinned start) so the
      // next due `tick` runs the task rather than miss the deadline. Route
      // (if a candidate list was supplied) against the current-hour intensity.
      const nowIntensity = entries[0]?.carbonIntensityGCo2PerKwh;
      record.status = "scheduled";
      record.scheduledFor = new Date(Math.max(Date.now(), earliest)).toISOString();
      const routedModelNow =
        nowIntensity !== undefined
          ? this.applyRoutingIfNeeded(record, spec, nowIntensity)
          : specModel;
      if (nowIntensity !== undefined) {
        record.estimatedCarbonGCo2 =
          Math.round(intensityToGrams(nowIntensity, routedModelNow) * 10) / 10;
      }
      return this.persist(record, before, event);
    }
    record.status = "scheduled";
    // A candidate whose hour started in the past is the *current* hour —
    // schedule for "now" so the very next tick dispatches immediately. A
    // pinned start inside the chosen hour moves the time up to the pin.
    const at = Math.max(Date.parse(candidate.datetime), earliest);
    record.scheduledFor = at <= Date.now() ? new Date().toISOString() : new Date(at).toISOString();
    // Cross-provider routing (ROADMAP item 1): the window `candidate` was
    // chosen ONCE above; now score the caller's candidates at that window's
    // intensity, overwrite the spec's provider/model with the winner, and
    // record the decision. No-op unless >= 2 candidates were supplied.
    const routedModel = this.applyRoutingIfNeeded(
      record,
      spec,
      candidate.carbonIntensityGCo2PerKwh,
    );
    record.estimatedCarbonGCo2 =
      Math.round(intensityToGrams(candidate.carbonIntensityGCo2PerKwh, routedModel) * 10) / 10;
    return this.persist(record, before, event);
  }

  /**
   * Write a scheduling result with a compare-and-set on the pending
   * statuses and, given `before`, on the timing columns read before the
   * forecast fetch: when another process moved the row on meanwhile, nothing is
   * written, the cached record is reloaded from the ledger, and false is
   * returned.
   */
  private persist(record: TaskRecord<unknown>, before?: TaskRecord<unknown>, event?: TaskEventInput): boolean {
    if (!this.store) return true;
    const ev = event ? this.eventFor(before, record, event) : undefined;
    if (this.store.transitionIf(record, PENDING_STATUSES, before, ev)) return true;
    const current = this.store.get(record.taskId);
    if (current) Object.assign(record, current);
    return false;
  }

  /**
   * Cross-provider routing (ROADMAP item 1). When the spec carries >= 2
   * candidates, score them at `intensityForScoring` (the already-chosen
   * window's intensity), overwrite `spec.provider`/`spec.model` with the
   * winner, re-serialize `record.bodyJson`, and stash the full decision on
   * `record.routingDecision`. Returns the model that should drive the
   * estimated-carbon figure (the routed winner, or the spec's own model when
   * routing did not run). A missing price throws loudly (MissingPriceError)
   * — which fails the task at schedule time, by design.
   */
  private applyRoutingIfNeeded(
    record: TaskRecord<unknown>,
    spec: ProviderCallSpec | undefined,
    intensityForScoring: number,
  ): string | undefined {
    if (!spec) return undefined;
    const specs = spec.candidates;
    if (!Array.isArray(specs) || specs.length < 2) return spec.model;
    const candidates = parseCandidates(specs);
    const batchEligible = record.deadline
      ? new Date(record.deadline).getTime() - Date.now() > 24 * 60 * 60 * 1000
      : false;
    const decision = scoreCandidates({
      candidates,
      intensityGCo2PerKwh: intensityForScoring,
      weights: spec.routeWeights,
      batchEligible,
      rng: this.rng,
    });
    const chosen = decision.considered.find((c) => candidateId(c) === decision.chosen);
    if (chosen) {
      spec.provider = chosen.provider;
      spec.model = chosen.model;
      record.bodyJson = JSON.stringify(spec);
    }
    record.routingDecision = decision;
    return chosen?.model ?? spec.model;
  }

  /**
   * What the dispatch of `record` will do, read from the row, the adapters
   * and this tick's deferrals; writes nothing. Cross-provider routing
   * fallback (ROADMAP item 1): with a routing decision, the run goes to the
   * highest-scoring candidate whose adapter is configured and ready (has a
   * key); another candidate than the planned one is recorded as the fallback.
   */
  private prepareRun(record: TaskRecord<unknown>, adapters: TickAdapters, deferrals?: Pick<UsageDeferrals, "get">): PreparedRun {
    const refuse = (error: string, keepSeries: boolean): PreparedRun => ({ run: false, failure: { error, facts: { permanent: true }, keepSeries } });
    let spec: ProviderCallSpec;
    try {
      spec = parseBody(record.bodyJson) as ProviderCallSpec;
    } catch (err) {
      return refuse(`tick: corrupt body_json: ${err instanceof Error ? err.message : String(err)}`, true);
    }
    if (!spec || spec.type !== "provider_call") return refuse("tick: body is not a provider_call spec", true);
    let routingDecision: RoutingDecision | undefined;
    const routing = record.routingDecision;
    if (routing) {
      const ordered = [...routing.considered].sort((a, b) => a.score - b.score);
      const picked = ordered.find((c) => adapters[c.provider]?.ready);
      if (!picked) {
        return refuse(
          `tick: no configured/ready adapter for any routing candidate ` +
            `(${routing.considered.map((c) => candidateId(c)).join(", ")})`,
          false,
        );
      }
      const pickedId = candidateId(picked);
      if (pickedId !== routing.chosen) {
        routingDecision = {
          ...routing,
          fallbackFrom: routing.chosen,
          chosen: pickedId,
          reasoning: `${routing.reasoning} — dispatch fell back to ${pickedId} (originally ${routing.chosen} unavailable / missing key)`,
        };
        spec.model = picked.model;
      }
      spec.provider = picked.provider;
    }
    const adapter = adapters[spec.provider];
    // No rollover: a missing adapter is a skip (OpenClaw restores the row
    // to `scheduled`), and a successor would run beside the occurrence.
    // A retry that completes rolls the series then.
    if (!adapter) return refuse(`tick: no adapter configured for provider ${spec.provider}`, true);
    const deferUntil = deferrals?.get(deferKeyOf(spec));
    if (deferUntil) {
      return { run: false, deferUntil, reason: `${spec.provider}: deferred with an earlier task this tick until ${deferUntil.toISOString()}` };
    }
    return { run: true, spec, adapter, limits: this.runLimitsFor(spec), ...(routingDecision ? { routingDecision } : {}) };
  }

  /**
   * Run one provider call and settle its row. With a `claim`
   * ({@link claimRun}) the row's `dispatched` event is already written; a
   * caller without one claimed the row itself, and the event is written here.
   */
  private async dispatchProviderCall(
    record: TaskRecord<unknown>,
    adapters: TickAdapters,
    opts: { deferrals?: UsageDeferrals; claim?: DirectClaim } = {},
  ): Promise<TickResultEntry> {
    const { deferrals, claim } = opts;
    const prepared = claim?.prepared ?? this.prepareRun(record, adapters, deferrals);
    if (!prepared.run) {
      // A claim that wrote nothing left the row as it read it.
      return claim ? this.settleWithoutRun(record, prepared, [record.status], record) : this.settleWithoutRun(record, prepared);
    }
    const { spec, adapter, limits } = prepared;
    if (prepared.routingDecision) record.routingDecision = prepared.routingDecision;
    const deferKey = deferKeyOf(spec);
    let stillOurs = true;
    try {
      // The row was claimed (`running`) or, without a store, is ours. A
      // cancel that landed after the claim wins: do not make the call.
      if (claim?.dispatchId !== undefined) {
        stillOurs = this.store!.ownsRun(record.taskId, claim.dispatchId);
        if (!stillOurs) this.reloadClaimed(record);
      } else {
        stillOurs = this.writeIf(record, { ...record, status: "running" }, ["running", "scheduled"], {
          kind: "dispatched",
          details: this.dispatchDetails(spec, limits),
        });
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[tidegap/scheduler] failed to ${claim ? "read" : "persist"} running status for ${record.taskId}: ${describeErr(err)}`,
      );
    }
    if (!stillOurs) {
      return {
        taskId: record.taskId,
        status: "failed",
        error: `task was ${record.status} before dispatch; not sent`,
      };
    }
    const start = Date.now();
    const startedAt = performance.now();
    const ranAt = new Date();
    // The try/catch is deliberately narrow: it covers ONLY the (billed)
    // provider call. Everything after a successful call — intensity fetch,
    // receipt build/sign, ledger write, output file — is fail-soft: a paid
    // dispatch must NEVER be re-labelled "failed" (a retry would bill the
    // provider a second time).
    let result: unknown;
    // Lines the run reports while it runs (the command adapter's output);
    // nothing is written once the call settled.
    const progress = this.progressFor(record.taskId);
    const watch = this.cancelWatch(record.taskId);
    const dispatchId = claim?.dispatchId;
    const run = this.held.get(record.taskId);
    let interrupted = false;
    // A runner with a child process stops it itself, and the run ends with it.
    const stopped = new Promise<never>((_, reject) => {
      if (!run || spec.provider === "command" || spec.provider === "claude-code") return;
      run.interrupt = () => {
        interrupted = true;
        reject(new Error(JOB_INTERRUPTED_ERROR));
        watch.abort();
      };
    });
    let refused = false;
    let notRecorded: unknown;
    const recordStep = async (step: RunStep): Promise<boolean> => {
      try {
        refused = !this.store!.recordRunStep(record.taskId, dispatchId!, step);
        notRecorded = undefined;
        return !refused;
      } catch (err) {
        notRecorded = err;
        throw err;
      }
    };
    try {
      // Batch routing (deadline > 24h) is handled by the dedicated
      // submit/poll sweeps in tick(); by the time a task reaches this
      // sync due-sweep it is a genuine synchronous call.
      const call = retryWithBackoff(
        () =>
          adapter.dispatch(spec.model, spec.prompt, {
            temperature: spec.temperature,
            maxTokens: spec.maxTokens,
            system: spec.systemPrompt,
            messages: spec.messages,
            ...(spec.tools !== undefined ? { tools: spec.tools } : {}),
            ...dispatchOrigin(record, spec),
            ...jobDispatchOptions(record, spec, limits),
            ...(progress ? { onProgress: (line: string) => progress.onLine(line), onProgressEnd: () => progress.close() } : {}),
            ...(dispatchId !== undefined ? { recordStep } : {}),
            signal: watch.signal,
          }),
        watch.signal,
      ).finally(() => progress?.close());
      result = await Promise.race([call, stopped]);
      if (watch.signal.aborted || stoppedByCap(result)) this.markStopped(record.taskId);
    } catch (err) {
      if (interrupted) return this.failInterrupted(run!);
      const aborted = watch.signal.aborted || refused;
      if (aborted || stoppedByCap(err) || failureFactsOf(err).interrupted) this.markStopped(record.taskId);
      if (aborted) return this.stoppedRun(record);
      const msg = err instanceof Error ? err.message : String(err);
      // No child acted: the run starts later and uses no attempt.
      if (notRecorded !== undefined) return this.deferTask(record, new Date(Date.now() + MINUTE_MS), msg);
      const retryAt = deferRetryAt(err);
      if (retryAt) {
        deferrals?.set(deferKey, retryAt);
        return this.deferTask(record, retryAt, msg);
      }
      return this.planRetryWindow(this.failRunWith(record, err));
    } finally {
      watch.end();
      if (run) run.interrupt = undefined;
    }
    const durationMs = Date.now() - start;
    deferrals?.completed?.(deferKey, startedAt);

    // The task may have been cancelled while the provider call was in
    // flight (this process, or another one via the shared store). Keep the
    // cancelled ledger row: do not overwrite it with completed + result.
    let cancelledElsewhere = false;
    try {
      cancelledElsewhere = this.store?.get(record.taskId)?.status === "cancelled";
    } catch {
      // Store read failure — fall back to the in-memory status only.
    }
    const statusAfterCall = record.status as TaskRecord["status"] as string;
    if (statusAfterCall === "cancelled" || cancelledElsewhere) {
      record.status = "cancelled";
      // eslint-disable-next-line no-console
      console.warn(
        `[tidegap/scheduler] task ${record.taskId} was cancelled while running; dropping its late result`,
      );
      return {
        taskId: record.taskId,
        status: "failed",
        error: "task was cancelled while running; late result dropped",
      };
    }

    let intensityG: number | undefined;
    let gridSource: GridForecast["source"] | undefined;
    let signalType: GridForecast["signalType"];
    try {
      const current = await this.fetchCurrentIntensity(record.region, ranAt);
      intensityG = current.intensityG;
      gridSource = current.source;
      signalType = current.signalType;
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[tidegap/scheduler] intensity fetch for the receipt failed (${describeErr(err)}); receipt falls back to the schedule-time estimate`,
      );
    }
    // A run-now row keeps its `expedited` marker on the completed record.
    const source: "scored" | "expedited" =
      record.intensitySource === "expedited" ? "expedited" : "scored";
    // `estimatedCarbonGCo2` was projected at schedule time from the
    // forecast entry the scheduler scored; `actual` is billed against
    // the intensity observed when the task actually ran. The delta is
    // the forecast drift between those two moments. For the actual side
    // we re-estimate energy with the real token counts the provider
    // reported (when available) — that turns the receipt from "typical
    // task at this model" into "this specific call at this model".
    // A count that is absent, not a number, negative or not finite is
    // unreported: billed at the typical count and left out (KTD2).
    const counts = singleModelCounts((result as { usage?: RunUsage }).usage);
    const modelUsage = (result as { modelUsage?: ModelUsage[] }).modelUsage;
    let receipt: CarbonReceipt | undefined;
    try {
      // A run that used two or more models is billed model by model (KTD7);
      // the totals, the dominant model and the weakest tiers come from the
      // bill. Otherwise `usage` is billed under one model, as before.
      const bill = Array.isArray(modelUsage) ? billModelUsage(intensityG, modelUsage) : undefined;
      const actualModel = bill?.model ?? (result as { model?: string }).model ?? spec.model;
      const totalTokens = bill ? bill.totalTokens : counts.totalTokens;
      const tokenCounts = bill ? bill.tokenCounts : counts.tokenCounts;
      const actualCarbonGCo2 =
        intensityG !== undefined
          ? Math.round(
              (bill?.carbonGCo2 ??
                gramsForIntensity(intensityG, {
                  model: actualModel,
                  inputTokens: counts.inputTokens,
                  outputTokens: counts.outputTokens,
                })) * 10,
            ) / 10
          : (record.estimatedCarbonGCo2 ?? 0);
      const estimatedCarbonGCo2 = record.estimatedCarbonGCo2 ?? actualCarbonGCo2;
      const deltaPct =
        estimatedCarbonGCo2 > 0
          ? Math.round(
              ((actualCarbonGCo2 - estimatedCarbonGCo2) / estimatedCarbonGCo2) * 1000,
            ) / 10
          : 0;
      receipt = this.maybeSign({
        taskId: record.taskId,
        ranAt: ranAt.toISOString(),
        region: record.region,
        estimatedCarbonGCo2,
        actualCarbonGCo2,
        deltaPct,
        // Record what actually ran (the adapter's DispatchResult), not just
        // what was requested — the OpenClaw runtime bridge may run a
        // different model than spec.model. The batch path has no model.
        provider:
          (result as { provider?: string }).provider ?? spec.provider,
        model: actualModel,
        durationMs,
        prompt: redactPrompt(spec.prompt, spec.redactInReceipt),
        totalTokens,
        // Provenance (v0.12): the raw intensity, which feed produced it
        // ("mock" = synthetic), and the confidence tier of the per-model
        // energy coefficients. Undefined intensity/gridSource means the
        // receipt-side fetch failed and the actual side reuses the
        // schedule-time estimate.
        intensityGCo2PerKwh: intensityG,
        gridSource,
        signalType,
        energySource: bill?.energySource ?? resolveModelEnergy(actualModel).coeffs.source,
        energyResolution: bill?.energyResolution ?? resolveModelEnergy(actualModel).tier,
        // Cross-provider routing provenance (ROADMAP item 1): the scored
        // candidate list, weights, chosen id (+ any dispatch fallbackFrom).
        // Inside the signed payload; omitted when routing was not used.
        routing: record.routingDecision,
        tools: (result as { tools?: string[] }).tools,
        session: (result as { session?: RunSession }).session,
        // Per-model breakdown (KTD5): inside the signed payload; absent for
        // a single-model run, whose receipt is unchanged.
        models: bill?.models,
        // Signed; written only when a count was not reported in full, so a
        // fully reported receipt keeps its canonical bytes (KTD1).
        ...(tokenCounts !== undefined ? { tokenCounts } : {}),
      });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[tidegap/scheduler] failed to build the carbon receipt for ${record.taskId}: ${describeErr(err)}; task stays completed without a receipt`,
      );
    }
    // Terminal transition: redact secrets out of the persisted body. The
    // original (unredacted) body was needed up to this point so the live
    // dispatch used the caller's exact prompt; the ledger keeps only the
    // redacted form. (Failed tasks intentionally keep the original body —
    // retryTask must re-dispatch the exact prompt.) Compare-and-set on
    // `running`: a cancel written meanwhile by another process wins.
    const completed: TaskRecord<unknown> = {
      ...record,
      status: "completed",
      completedAt: new Date().toISOString(),
      result,
      receipt,
      intensitySource: source,
      bodyJson: redactBodyJson(record.bodyJson),
    };
    const completedDetails = runDetails((result as { details?: unknown }).details);
    try {
      if (!this.complete(record, completed, completedDetails ? { kind: "completed", details: completedDetails } : undefined)) {
        // eslint-disable-next-line no-console
        console.warn(
          `[tidegap/scheduler] task ${record.taskId} was ${record.status} while running; dropping its late result`,
        );
        return droppedEntry(record.taskId, `task was ${record.status} while running; late result dropped`);
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[tidegap/scheduler] failed to persist completed task ${record.taskId}: ${describeErr(err)}`,
      );
    }
    await this.writeResult(record, spec, result, receipt);
    return { taskId: record.taskId, status: "completed" };
  }

  /** Write the result file of a completed run; while the ledger refuses the outcome, leave it to {@link holding}. */
  private async writeResult(record: TaskRecord<unknown>, spec: ProviderCallSpec, result: unknown, receipt: CarbonReceipt | undefined): Promise<void> {
    const { outputPath } = spec;
    if (!outputPath || !receipt) return;
    const write = (): Promise<unknown> => writeOutputFile(outputPath, record.taskId, result, receipt, { cwd: spec.handoff?.cwd, originCwd: record.originCwd });
    const run = this.held.get(record.taskId);
    if (run?.record === record && (run.unwritten || run.dropped)) run.writeFile = async () => void (await write());
    else await write();
  }

  /**
   * Settle a row whose dispatch makes no run ({@link prepareRun}): the failure or
   * the deferral it asks for. The deferred row made no direct call, so it keeps
   * the mark of a failed batch submit and stays out of the Batch API.
   */
  private settleWithoutRun(
    record: TaskRecord<unknown>,
    prepared: RefusedRun,
    expected?: readonly TaskStatus[],
    unchangedSince?: TaskRecord<unknown>,
  ): TickResultEntry {
    if ("failure" in prepared) return this.failRun(record, prepared.failure, expected ?? UNFINISHED_STATUSES, unchangedSince);
    return this.deferTask(record, prepared.deferUntil, prepared.reason, expected, true);
  }

  /**
   * Put a running task back in the queue until `retryAt` (KTD7): `scheduled`,
   * `notBefore = retryAt`, one minute later as the fallback time, the
   * deadline raised to at least `retryAt + 2 h`, the estimate cleared so
   * `replanSweep` moves it to the cleanest hour once the forecast covers it.
   * Compare-and-set on `expected`, `running` by default: a cancel during the
   * run wins. Past the 8-day cap from `enqueuedAt` the task fails with
   * `message` instead. The mark of a failed batch submit goes, except with
   * `keepBatchMark`.
   */
  private deferTask(
    record: TaskRecord<unknown>,
    retryAt: Date,
    message: string,
    expected: readonly TaskStatus[] = ["running"],
    keepBatchMark = false,
  ): TickResultEntry {
    const retryMs = retryAt.getTime();
    const capMs = Date.parse(record.enqueuedAt) + DEFER_CAP_MS;
    // A row still `scheduled` is open to a reschedule: that one wins.
    const unchangedSince = expected.includes("scheduled") ? record : undefined;
    if (retryMs + NOT_BEFORE_SPAN_MS > capMs) {
      // A later attempt would meet the same cap: permanent.
      return this.failRun(record, { error: `${message}; limit did not reset before the 8-day cap`, facts: { permanent: true } }, expected, unchangedSince);
    }
    const next: TaskRecord<unknown> = {
      ...record,
      status: "scheduled",
      ...startFields(retryMs, record.deadline ? Date.parse(record.deadline) : 0),
      bodyJson: keepBatchMark ? record.bodyJson : withoutBatchMark(record.bodyJson),
      estimatedCarbonGCo2: undefined,
      intensitySource: undefined,
    };
    const event: TaskEventInput = {
      kind: "deferred",
      details: { retry_at: retryAt.toISOString(), reason: message.split("\n")[0]!.slice(0, 300) },
    };
    if (!this.writeIf(record, next, expected, event, unchangedSince)) {
      return droppedEntry(record.taskId, `task was ${record.status} while running; deferral dropped`);
    }
    return { taskId: record.taskId, status: "deferred", retryAt: retryAt.toISOString(), error: message };
  }

  /**
   * Submit a batch-eligible task to the provider's Batch API. The row was
   * already claimed (scheduled → running) by the caller. On success the
   * task transitions to "submitted" with the returned batchId persisted —
   * the provider now owns the execution hour (within its 24h SLA), and a
   * later tick's poll sweep completes it. On submit failure → failed
   * (retryTask can re-dispatch sync), or, for a routed row, back in the
   * queue for a direct run (undefined). No receipt is written here: carbon
   * is scored only when real results (and usage) arrive at poll time.
   */
  private async submitBatch(
    record: TaskRecord<unknown>,
    adapters: TickAdapters,
    unqueued?: UnqueuedRun[],
  ): Promise<TickResultEntry | undefined> {
    let spec: ProviderCallSpec;
    try {
      spec = parseBody(record.bodyJson) as ProviderCallSpec;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return this.failRun(record, { error: `tick: corrupt body_json: ${msg}`, facts: { permanent: true }, keepSeries: true }, UNFINISHED_STATUSES);
    }
    const adapter = adapters[spec.provider];
    const dispatchBatch = adapter?.dispatchBatch;
    if (!adapter || typeof dispatchBatch !== "function") {
      // Should not happen — collectBatchSubmitCandidates already filtered
      // — but stay defensive: fall back to a clear failure.
      const msg = `tick: batch submit selected but adapter/dispatchBatch missing for ${spec.provider}`;
      return this.failRun(record, { error: msg, facts: { permanent: true }, keepSeries: true }, UNFINISHED_STATUSES);
    }
    try {
      const handle = await retryWithBackoff(() =>
        dispatchBatch.call(adapter, spec.model, [spec.prompt], {
          temperature: spec.temperature,
          maxTokens: spec.maxTokens,
          system: spec.systemPrompt,
          messages: spec.messages,
        }),
      );
      try {
        if (
          !this.writeIf(
            record,
            { ...record, status: "submitted", batchId: handle.batchId },
            ["running"],
            { kind: "dispatched", details: { batch_id: handle.batchId, ...this.tickDetails() } },
          )
        ) {
          // Another writer moved the row (a cancel) during the submit: it
          // keeps its status, and the live batch is reported, not stored.
          const error = `task was ${record.status} while its batch was submitted; batch ${handle.batchId} is not stored, and the provider may still run and bill it`;
          // eslint-disable-next-line no-console
          console.warn(`[tidegap/scheduler] ${record.taskId}: ${error}`);
          return { taskId: record.taskId, status: "failed", error };
        }
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn(
          `[tidegap/scheduler] failed to persist submitted status for ${record.taskId}: ${describeErr(err)}`,
        );
      }
      return { taskId: record.taskId, status: "submitted" };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Cross-provider routing (ROADMAP item 1): a candidate chosen WITH a
      // batch discount whose batch submission fails falls back to its OWN
      // sync path first (the receipt then records the actual — sync — path),
      // and only then, if the sync adapter is unavailable, to the next-best
      // scored candidate (handled inside dispatchProviderCall). Non-routed
      // batch tasks keep the historical behavior: fail, and let retryTask
      // re-dispatch sync.
      if (record.routingDecision) {
        // eslint-disable-next-line no-console
        console.warn(
          `[tidegap/scheduler] batch submit failed for ${record.taskId} (${msg}); falling back to the synchronous dispatch path for the routed candidate`,
        );
        return this.queueDirectRun(record, spec, unqueued);
      }
      // The submit failed, so no batch exists: a later attempt may submit again.
      return this.planRetryWindow(this.failRunWith(record, err));
    }
  }

  /**
   * A routed row whose batch submit failed, so that no batch exists: due now,
   * and marked in its body so that no runtime sends it to a Batch API again.
   * It makes its direct call under a claim of its own. Undefined once it is
   * queued. A write that the ledger refused goes to `unqueued`, for the tick
   * to try again ({@link queueAgain}), before its due sweep and at its end. A
   * row that is never written stays `running`, and a later tick settles it as
   * an interrupted submit.
   */
  private queueDirectRun(record: TaskRecord<unknown>, spec: ProviderCallSpec, unqueued?: UnqueuedRun[]): TickResultEntry | undefined {
    const next: TaskRecord<unknown> = {
      ...record,
      status: "scheduled",
      scheduledFor: new Date().toISOString(),
      batchId: undefined,
      error: undefined,
      bodyJson: JSON.stringify({ ...spec, preferBatch: false, batchFailed: true }),
    };
    // Tried again after the hold has ended, too.
    const key = this.held.get(record.taskId)?.entryId;
    const write = (): TickResultEntry | undefined =>
      this.writeIf(record, next, ["running"], undefined, undefined, key)
        ? undefined
        : { taskId: record.taskId, status: "failed", error: `task was ${record.status} before dispatch; not sent` };
    try {
      return write();
    } catch (err) {
      const why = `its batch submit failed, and the direct run could not be queued: ${describeErr(err)}`;
      // eslint-disable-next-line no-console
      console.warn(`[tidegap/scheduler] task ${record.taskId}: ${why}`);
      const error = `${why}; it was not run, and a later tick reports it as an interrupted batch submit`;
      const refused: TickResultEntry = { taskId: record.taskId, status: "failed", error };
      if (!unqueued) return refused;
      unqueued.push({ write, refused });
      return undefined;
    }
  }

  /**
   * Poll a "submitted" task's batch. The row was already claimed
   * (submitted → running) by the caller. On:
   *   - in_progress: transition back to "submitted", stay pending.
   *   - completed:   build the full receipt exactly like the sync path
   *                  (real usage tokens + provenance + signing + output
   *                  file) and mark completed.
   *   - failed/expired: mark failed with the provider error (retryTask
   *                  re-dispatches sync via the expedite path).
   *   - a poll error: back to "submitted"; a day past the deadline, failed
   *                  for good as lost (`batchLostError`), unless our own time
   *                  limit ended the call.
   */
  private async pollBatch(
    record: TaskRecord<unknown>,
    adapters: TickAdapters,
  ): Promise<TickResultEntry> {
    let spec: ProviderCallSpec;
    try {
      spec = parseBody(record.bodyJson) as ProviderCallSpec;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return this.failRun(record, { error: `tick: corrupt body_json: ${msg}`, facts: { permanent: true }, keepSeries: true }, UNFINISHED_STATUSES);
    }
    const adapter = adapters[spec.provider];
    if (!adapter || typeof adapter.retrieveBatch !== "function") {
      // No poller available: return the row to "submitted" so a later
      // tick with a capable adapter can pick it up. Do not fail — the
      // batch is genuinely in flight at the provider.
      this.writeIf(record, { ...record, status: "submitted" }, ["running"]);
      // eslint-disable-next-line no-console
      console.warn(
        `[tidegap/scheduler] tick: no retrieveBatch on adapter for ${spec.provider}; leaving ${record.taskId} submitted`,
      );
      return { taskId: record.taskId, status: "submitted" };
    }
    const batchId = record.batchId;
    if (!batchId) {
      return this.failRun(record, { error: "tick: submitted task has no batchId", facts: { permanent: true }, keepSeries: true }, UNFINISHED_STATUSES);
    }
    const ranAt = new Date();
    const deadline = Date.parse(record.deadline ?? "");
    let poll: import("./providers/base.js").BatchRetrieveResult;
    try {
      poll = await retrieveWithinLimits(
        batchId,
        (id, options) => retryWithBackoff(() => adapter.retrieveBatch!(id, options), options.signal),
        ranAt.getTime() > deadline ? BATCH_LATE_DOWNLOAD_LIMIT_MS : BATCH_DOWNLOAD_LIMIT_MS,
      );
    } catch (err) {
      // A day past the deadline no live batch answers (KTD2): the row fails
      // for good with the lost marker, and no path runs it again.
      if (!(err instanceof BatchTimeLimitError) && Number.isFinite(deadline) && Date.now() - deadline > BATCH_LOST_AFTER_MS) {
        // eslint-disable-next-line no-console
        console.warn(`[tidegap/scheduler] tick: retrieveBatch failed for ${record.taskId} a day past its deadline (${describeErr(err)}); failing it as lost`);
        return this.failRun(record, { error: batchLostError(batchId), facts: { permanent: true } });
      }
      // A transient poll error must not fail a genuinely in-flight batch:
      // return it to "submitted" and let a later tick retry.
      this.writeIf(record, { ...record, status: "submitted" }, ["running"]);
      // eslint-disable-next-line no-console
      console.warn(
        `[tidegap/scheduler] tick: retrieveBatch failed for ${record.taskId} (${describeErr(err)}); leaving submitted`,
      );
      return { taskId: record.taskId, status: "submitted" };
    }

    if (poll.status === "in_progress") {
      this.writeIf(record, { ...record, status: "submitted" }, ["running"]);
      return { taskId: record.taskId, status: "submitted" };
    }
    if (poll.status === "failed" || poll.status === "expired") {
      // The batch is over at the provider: a later attempt submits the task again.
      return this.planRetryWindow(this.failRun(record, { error: poll.error ?? `batch ${poll.status}`, facts: {} }));
    }
    // completed — take the first (single-prompt) result.
    const first = poll.results?.[0];
    if (!first) {
      return this.planRetryWindow(this.failRun(record, { error: "batch completed with no results", facts: {} }));
    }
    // Shape a DispatchResult-like object so the receipt path is identical
    // to the sync dispatch.
    const result = {
      text: first.text,
      usage: first.usage,
      model: first.model ?? spec.model,
      provider: spec.provider,
      stopReason: first.stopReason,
      raw: poll,
    };

    let intensityG: number | undefined;
    let gridSource: GridForecast["source"] | undefined;
    let signalType: GridForecast["signalType"];
    try {
      const current = await this.fetchCurrentIntensity(record.region, ranAt);
      intensityG = current.intensityG;
      gridSource = current.source;
      signalType = current.signalType;
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[tidegap/scheduler] intensity fetch for the receipt failed (${describeErr(err)}); receipt falls back to the schedule-time estimate`,
      );
    }
    // The count rule of the sync path (KTD2).
    const counts = singleModelCounts(result.usage);
    const actualModel = result.model;
    let receipt: CarbonReceipt | undefined;
    try {
      const actualCarbonGCo2 =
        intensityG !== undefined
          ? Math.round(
              gramsForIntensity(intensityG, {
                model: actualModel,
                inputTokens: counts.inputTokens,
                outputTokens: counts.outputTokens,
              }) * 10,
            ) / 10
          : (record.estimatedCarbonGCo2 ?? 0);
      const estimatedCarbonGCo2 = record.estimatedCarbonGCo2 ?? actualCarbonGCo2;
      const deltaPct =
        estimatedCarbonGCo2 > 0
          ? Math.round(
              ((actualCarbonGCo2 - estimatedCarbonGCo2) / estimatedCarbonGCo2) * 1000,
            ) / 10
          : 0;
      receipt = this.maybeSign({
        taskId: record.taskId,
        ranAt: ranAt.toISOString(),
        region: record.region,
        estimatedCarbonGCo2,
        actualCarbonGCo2,
        deltaPct,
        provider: result.provider ?? spec.provider,
        model: actualModel,
        prompt: redactPrompt(spec.prompt, spec.redactInReceipt),
        totalTokens: counts.totalTokens,
        intensityGCo2PerKwh: intensityG,
        gridSource,
        signalType,
        energySource: resolveModelEnergy(actualModel).coeffs.source,
        energyResolution: resolveModelEnergy(actualModel).tier,
        // Cross-provider routing provenance (ROADMAP item 1) — see the sync
        // dispatch path. Present only when the task carried >= 2 candidates.
        routing: record.routingDecision,
        ...(counts.tokenCounts !== undefined ? { tokenCounts: counts.tokenCounts } : {}),
      });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[tidegap/scheduler] failed to build the carbon receipt for ${record.taskId}: ${describeErr(err)}; task stays completed without a receipt`,
      );
    }
    const completed: TaskRecord<unknown> = {
      ...record,
      status: "completed",
      completedAt: new Date().toISOString(),
      result,
      receipt,
      intensitySource: "scored",
      bodyJson: redactBodyJson(record.bodyJson),
    };
    try {
      if (!this.complete(record, completed)) {
        return droppedEntry(record.taskId, `task was ${record.status} while its batch ran; result dropped`);
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[tidegap/scheduler] failed to persist completed task ${record.taskId}: ${describeErr(err)}`,
      );
    }
    await this.writeResult(record, spec, result, receipt);
    return { taskId: record.taskId, status: "completed" };
  }

  /**
   * Look up the intensity figure (and its feed provenance) used for the
   * actual side of a receipt: re-fetch the forecast and pick the entry
   * closest to the moment the task ran.
   */
  private async fetchCurrentIntensity(
    region: string,
    at: Date,
  ): Promise<{
    intensityG: number;
    source: GridForecast["source"];
    signalType: GridForecast["signalType"];
  }> {
    const forecast = await this.feed.fetchForecast(region, 24);
    const target = at.getTime();
    let best: GridForecastEntry | undefined;
    let bestDelta = Infinity;
    for (const entry of forecast.entries) {
      const d = Math.abs(new Date(entry.datetime).getTime() - target);
      if (d < bestDelta) {
        best = entry;
        bestDelta = d;
      }
    }
    return {
      intensityG: best?.carbonIntensityGCo2PerKwh ?? 400,
      source: forecast.source,
      // Prefer the chosen entry's signal (WattTime sets it per-entry),
      // fall back to the forecast-level marker.
      signalType: best?.signalType ?? forecast.signalType,
    };
  }
}

/** A direct run that the ledger refused to queue: `write` tries again, and `refused` is its entry when no try of the tick lands. */
interface UnqueuedRun {
  write: () => TickResultEntry | undefined;
  refused: TickResultEntry;
}

/** How many refusals end {@link queueAgain}: each can wait for a busy ledger, and the tick waits with it. */
const QUEUE_AGAIN_REFUSALS = 3;

/** Try the refused writes again, in turn. Returns the entries of the rows that moved on meanwhile; the ones still refused stay in `unqueued`. */
function queueAgain(unqueued: UnqueuedRun[]): TickResultEntry[] {
  return writeAgain(unqueued, (run) => run.write(), QUEUE_AGAIN_REFUSALS).flatMap(([, entry]) => entry ?? []);
}

/** Make refused writes again, in turn, until `refusals` of them are refused once more. Returns the made ones with their results; the others stay in `waiting`. */
function writeAgain<T, R>(waiting: T[], write: (item: T) => R, refusals: number): Array<[T, R]> {
  const made: Array<[T, R]> = [];
  for (let left = refusals; waiting.length > 0 && left > 0; ) {
    const item = waiting.shift()!;
    try {
      made.push([item, write(item)]);
    } catch {
      left--;
      waiting.push(item);
    }
  }
  return made;
}

/** The failure of work whose process stopped: a run, or a batch submit, which the provider may have taken and which never runs again. */
function interruption(submit: boolean, entry: RunEntry | undefined): RunFailure {
  if (submit) return { error: BATCH_SUBMIT_INTERRUPTED_ERROR, facts: { interrupted: "batch_submit" }, details: { reason: "interrupted", phase: "batch_submit" } };
  const steps = interruptedSteps(entry);
  return { error: JOB_INTERRUPTED_ERROR, facts: { interrupted: "run", ...steps }, details: { reason: "interrupted", ...steps } };
}

/** Why a direct start of a run of a job waits. */
function otherRunActive(record: TaskRecord<unknown>, active: string): string {
  return `expediteTask: another run of job ${record.jobId} is active (${active}); ${record.taskId} runs at a tick after it ends`;
}

/** The entry of a run whose outcome is not the task's. */
function droppedEntry(taskId: string, error: string): TickResultEntry {
  return { taskId, status: "failed", error, dropped: true };
}

/** One planned start of a row. */
function dueKey(row: { taskId: string; scheduledFor?: string }): string {
  return `${row.taskId} ${row.scheduledFor ?? ""}`;
}

/** One usage window of a row: planned again, the row has another deadline. */
function repairKey(row: { taskId: string; deadline?: string }): string {
  return `${row.taskId} ${row.deadline ?? ""}`;
}

/** The body without the mark of a failed batch submit ({@link ProviderCallSpec.batchFailed}): it is about one direct run, so a retry of it may batch again. */
function withoutBatchMark(bodyJson: string): string;
function withoutBatchMark(bodyJson: string | undefined): string | undefined;
function withoutBatchMark(bodyJson: string | undefined): string | undefined {
  if (!bodyJson?.includes('"batchFailed"')) return bodyJson;
  const spec = parseBody(bodyJson) as ProviderCallSpec;
  if (!spec.batchFailed) return bodyJson;
  const { batchFailed: _mark, preferBatch: _direct, ...rest } = spec;
  return JSON.stringify(rest);
}

/** The caps keys a one-off model call takes: its LLM time limit and its retry policy. */
const MODEL_CALL_CAPS_KEYS: ReadonlySet<string> = new Set(["llmTimeoutMs", "retries", "retryDelayMs"]);

/**
 * The caps a one-off row stores: only the keys the caller set, each checked
 * (a time limit from 1 s to 7 days or `"none"`, retries from 0 to 10, a
 * retry delay from 1 s to 7 days, any other cap a positive number), with
 * `capsVersion: 2`. Throws on an unknown key or a bad value.
 */
function checkedCaps(caps: unknown, keys: ReadonlySet<string>, what: string): Partial<JobCaps> {
  if (caps === undefined) return { capsVersion: CAPS_VERSION };
  if (!caps || typeof caps !== "object" || Array.isArray(caps)) throw new Error(`${what}: caps must be an object`);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(caps)) {
    if (key === "capsVersion" || value === undefined) continue;
    if (!keys.has(key)) throw new Error(`${what}: unknown cap "${key}"`);
    const error = capValueError(key, value);
    if (error) throw new Error(`${what}: ${error}`);
    out[key] = value;
  }
  return { ...out, capsVersion: CAPS_VERSION };
}

/**
 * Dispatch options of a run: its resolved time limits, the caps' budget,
 * and for a row with `job_id` its working directory and job id. A
 * `claude-code` row without a job gets its handoff folder. A `command` body
 * also hands over its task id (for its attachments), shell and summarize steps.
 */
function jobDispatchOptions(record: TaskRecord<unknown>, spec: ProviderCallSpec, limits: ResolvedRunLimits): Partial<DispatchOptions> {
  const out: Partial<DispatchOptions> = {};
  if (limits.llm_timeout) out.timeoutMs = limits.llm_timeout.value;
  if (limits.command_timeout) out.commandTimeoutMs = limits.command_timeout.value;
  if (spec.caps?.maxBudgetUsd !== undefined) out.maxBudgetUsd = spec.caps.maxBudgetUsd;
  if (record.jobId) {
    out.jobId = record.jobId;
    if (record.originCwd) out.cwd = record.originCwd;
  } else if (spec.provider === "claude-code" && typeof spec.handoff?.cwd === "string") {
    // A handed-off folder: the adapter forks the origin session when it is
    // the session's project folder, else runs fresh there.
    out.cwd = spec.handoff.cwd;
  }
  if (spec.provider === "command") {
    out.taskId = record.taskId;
    if (spec.command) out.command = spec.command;
    if (spec.summarize) out.summarize = spec.summarize;
    if (spec.caps) out.caps = spec.caps;
  }
  return out;
}

/**
 * The usage limit a dispatch can hit: its provider and model. A command
 * job's limit is its summarize step's: when an earlier call this tick hit
 * that limit, the command job waits with it, not every command job. A
 * limit its own summarize step hits completes the run with no summary and
 * defers nothing.
 */
function deferKeyOf(spec: ProviderCallSpec): string {
  if (spec.provider === "command" && spec.summarize) {
    return `${spec.summarize.provider}\u0000${spec.summarize.model ?? spec.model}`;
  }
  return `${spec.provider}\u0000${spec.model}`;
}

/** The known {@link RunDetails} keys of an adapter result or error, or undefined when none is set. */
function runDetails(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const d = raw as RunDetails;
  const out: Record<string, unknown> = {};
  if (Array.isArray(d.steps)) out.steps = d.steps.filter((x) => typeof x === "string");
  if (typeof d.stopped_by === "string") out.stopped_by = d.stopped_by;
  if (d.truncated === true) out.truncated = true;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** True when a cap ended a child of the run ({@link RunDetails.stopped_by} of its result or error): the host stopped it, it did not exit by itself. */
function stoppedByCap(outcome: unknown): boolean {
  const cap = (outcome as { details?: RunDetails } | null)?.details?.stopped_by;
  return cap === "command_timeout" || cap === "llm_timeout" || cap === "output_limit";
}

/** True for a command-job row when `adapters` has no `command` adapter to run it. */
function unservedCommand(record: TaskRecord<unknown>, adapters: TickAdapters): boolean {
  if (adapters.command || !record.bodyJson) return false;
  try {
    return (JSON.parse(record.bodyJson) as { provider?: unknown }).provider === "command";
  } catch {
    return false;
  }
}

/** True when no adapter serves the row: none for its provider and none for a routing candidate. */
function unserved(record: TaskRecord<unknown>, adapters: TickAdapters): boolean {
  let provider: unknown;
  try {
    provider = (JSON.parse(record.bodyJson ?? "null") as { provider?: unknown } | null)?.provider;
  } catch {
    return false; // a corrupt body fails with its own error
  }
  if (typeof provider === "string" && adapters[provider as ProviderName]) return false;
  return !record.routingDecision?.considered.some((c) => adapters[c.provider] !== undefined);
}

/**
 * The `origin` dispatch option (KTD13): only for a `claude-code` task whose
 * record names a session and a directory and whose spec names the agent.
 * The adapter registered as `anthropic` may be the Claude Code adapter, so
 * the check is on the task's provider, not on the adapter.
 */
function dispatchOrigin(record: TaskRecord<unknown>, spec: ProviderCallSpec): Pick<DispatchOptions, "origin"> {
  // A job occurrence never resumes or forks a session (KD8).
  if (spec.provider !== "claude-code" || !spec.origin || record.jobId) return {};
  if (!record.originSessionId || !record.originCwd) return {};
  return {
    origin: {
      sessionId: record.originSessionId,
      cwd: record.originCwd,
      agent: spec.origin.agent,
      ...(spec.origin.transcriptPath ? { transcriptPath: spec.origin.transcriptPath } : {}),
    },
  };
}

function intensityToGrams(gCo2PerKwh: number, model?: string): number {
  return gramsForIntensity(gCo2PerKwh, { model });
}

/**
 * Convenience: a process-wide scheduler accessed via the top-level
 * `defer()` function. Most users want this; advanced users construct
 * their own `new Scheduler({ ... })`.
 */
let _default: Scheduler | undefined;
function getDefault(): Scheduler {
  _default ??= new Scheduler();
  return _default;
}

export async function defer<T>(
  task: DeferrableTask<T>,
  opts: DeferOptions = {},
): Promise<T> {
  return getDefault().defer(task, opts);
}

/** Validate the v0.17 deadline-kind options; throws on a bad combination. */
function validateDeadlineKind(opts: DeferOptions): void {
  const kind = opts.deadlineKind;
  if (kind !== undefined && kind !== "absolute" && kind !== "quota_reset") {
    throw new Error(
      `Invalid deadlineKind ${JSON.stringify(kind)}: expected "absolute" or "quota_reset"`,
    );
  }
  if (kind === "quota_reset") {
    if (typeof opts.quotaProvider !== "string" || opts.quotaProvider.length === 0) {
      throw new Error(`deadlineKind "quota_reset" requires a quotaProvider label`);
    }
  } else if (opts.quotaProvider !== undefined) {
    throw new Error(`quotaProvider is only valid with deadlineKind "quota_reset"`);
  }
}

const REPEAT_RULES: ReadonlySet<RepeatRule> = new Set([
  "none",
  "daily",
  "weekly",
  "quota_reset",
]);

/**
 * Validate a repeat option (ui v2) and return the effective rule. Omitted
 * means `none` for every task, `quota_reset` deadlines included: repeating
 * is opt-in.
 */
function validateRepeat(repeat: unknown): RepeatRule {
  if (repeat === undefined) return "none";
  if (typeof repeat !== "string" || !REPEAT_RULES.has(repeat as RepeatRule)) {
    throw new Error(
      `Invalid repeat ${JSON.stringify(repeat)}: expected "none", "daily", "weekly" or "quota_reset"`,
    );
  }
  return repeat as RepeatRule;
}

/** A new record's title and its source (KTD3); no source without a title. */
function titled(title: string | undefined, source: TitleSource): Pick<TaskRecord<unknown>, "title" | "titleSource"> {
  return { title, titleSource: title !== undefined ? source : undefined };
}

/** The insert-only identity fields of a new task record, but its title. */
function identityFields(
  taskId: string,
  opts: DeferOptions,
): Pick<
  TaskRecord<unknown>,
  | "originHost"
  | "originCwd"
  | "parentTaskId"
  | "deadlineKind"
  | "quotaProvider"
  | "seriesId"
  | "repeat"
  | "originSessionId"
> {
  const repeat = validateRepeat(opts.repeat);
  return {
    originHost: opts.originHost,
    originCwd: opts.originCwd,
    parentTaskId: opts.parentTaskId,
    deadlineKind: opts.deadlineKind ?? "absolute",
    quotaProvider: opts.deadlineKind === "quota_reset" ? opts.quotaProvider : undefined,
    // A repeating task starts its own series; a one-off belongs to none.
    seriesId: repeat !== "none" ? taskId : undefined,
    repeat: repeat !== "none" ? repeat : undefined,
    originSessionId: opts.originSessionId,
  };
}

/** Longest one-off shell command `enqueueCommandTask` accepts. */
export const COMMAND_MAX_CHARS = 32_000;

/**
 * The spec with its handoff fields checked and its profile turned into
 * tools; throws on a refusal. `cwd` and a profile apply to `claude-code`
 * only (a cwd alone means profile `read`); a stored tool list must equal the
 * profile's. A result path follows the create-only rules and an
 * `outputPath` the location rules, both against the task's folder, the
 * session's project folder (`originCwd`) and the temp folders. A result
 * path needs a one-off task: each run of a series would write the same new
 * file. A wake needs a checked session origin.
 */
function checkedHandoff(
  spec: ProviderCallSpec,
  opts: Pick<DeferOptions, "originCwd" | "originSessionId" | "repeat">,
  where: string,
): ProviderCallSpec {
  const { originCwd, repeat } = opts;
  let out = spec;
  const h = spec.handoff as unknown;
  if (h !== undefined) {
    if (!h || typeof h !== "object" || Array.isArray(h)) throw new Error(`${where}: handoff must be an object`);
    const handoff = h as NonNullable<ProviderCallSpec["handoff"]>;
    const { cwd, profile, resultPath } = handoff;
    const wakeRefused = wakeError(handoff.wake, spec.origin, opts.originSessionId);
    if (wakeRefused) throw new Error(`${where}: ${wakeRefused}`);
    if (cwd !== undefined || profile !== undefined) {
      if (spec.provider !== "claude-code") {
        throw new Error(`${where}: cwd and a tool profile apply to the claude-code runner only, not ${spec.provider}`);
      }
      if (Array.isArray(spec.candidates) && spec.candidates.length > 1) {
        throw new Error(`${where}: cwd and a tool profile cannot be combined with routing candidates`);
      }
    }
    if (cwd !== undefined) {
      const cwdError = handoffCwdError(cwd, "claude-code");
      if (cwdError) throw new Error(`${where}: ${cwdError}`);
    }
    const choice = profileTools(profile, cwd);
    if (choice.error) throw new Error(`${where}: ${choice.error}`);
    let tools = spec.tools;
    if (choice.tools) {
      if (tools !== undefined && !(Array.isArray(tools) && sameTools(tools, choice.tools))) {
        throw new Error(
          `${where}: tools ${JSON.stringify(tools)} differ from profile ${choice.profile} (${choice.tools.join(", ") || "no tools"}); pass one of them`,
        );
      }
      tools = choice.tools;
    }
    if (resultPath !== undefined) {
      if (repeat !== undefined && repeat !== "none") {
        throw new Error(`${where}: a result path needs a one-off task: each run of a series would write the same new file; omit repeat or the result path`);
      }
      const pathError = resultPathError(resultPath, { cwd, originCwd });
      if (pathError) throw new Error(`${where}: ${pathError}`);
    }
    out = {
      ...spec,
      ...(tools !== undefined ? { tools } : {}),
      handoff: { ...handoff, ...(choice.profile ? { profile: choice.profile } : {}) },
    };
  }
  if (spec.outputPath !== undefined) {
    const pathError = outputPathError(spec.outputPath, { cwd: out.handoff?.cwd, originCwd });
    if (pathError) throw new Error(`${where}: ${pathError}`);
  }
  return out;
}

/** The handoff a reply keeps from its parent: the folder and the profile, never the result path. */
function replyHandoff(spec: ProviderCallSpec): ProviderCallSpec["handoff"] | undefined {
  const h = spec.handoff;
  if (!h || typeof h !== "object") return undefined;
  const out = {
    ...(h.cwd !== undefined ? { cwd: h.cwd } : {}),
    ...(h.profile !== undefined ? { profile: h.profile } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/**
 * A plain Batch row that a killed tick left `running` goes back to
 * `submitted` once its deadline plus this grace has passed (batch 27 KTD9),
 * the job sweep's limit for a job's Batch row. Wall-clock time: a provider
 * ends a batch whether or not this machine slept.
 * `test/fixtures/stranded-batch-polls.json` holds it for both cores.
 */
export const STRANDED_POLL_GRACE_MS = 5 * MINUTE_MS;
/**
 * A provider-call row still `queued` this long after `enqueuedAt` is
 * stranded (`Scheduler.planStranded`): its own process wrote its window or
 * its fail well before, as an enqueue waits at most one busy timeout per
 * write and one forecast fetch (each feed source times out within 10 s).
 */
export const STRANDED_QUEUED_GRACE_MS = 2 * MINUTE_MS;
/** A closure task's fail a busy ledger refused is tried again after this. */
export const REFUSED_FAIL_RETRY_MS = 30_000;
/** Minimum span between an earliest start and the deadline. */
const NOT_BEFORE_SPAN_MS = 2 * HOUR_MS;
/** A deferred task never moves past `enqueuedAt` plus this. */
const DEFER_CAP_MS = 8 * DAY_MS;

/**
 * The timing columns of a task with an earliest start at `startMs`: the
 * deadline raised to at least `startMs + 2 h`, and the fallback time one
 * minute past the start, because `scheduledFor === notBefore` reads as an
 * exact-time pin, which `replanSweep` and the batch sweep skip.
 */
function startFields(startMs: number, deadlineMs: number): { notBefore: string; scheduledFor: string; deadline: string } {
  return {
    notBefore: new Date(startMs).toISOString(),
    scheduledFor: new Date(startMs + MINUTE_MS).toISOString(),
    deadline: new Date(Math.max(deadlineMs, startMs + NOT_BEFORE_SPAN_MS)).toISOString(),
  };
}

/** A future earliest start, or undefined (absent or past). */
function earliestStart(v: DeferOptions["notBefore"]): Date | undefined {
  if (v === undefined || v === null) return undefined;
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`notBefore is not an ISO-8601 instant: ${JSON.stringify(v)}`);
  }
  return d.getTime() > Date.now() ? d : undefined;
}

/**
 * The next deadline of a period series: `prevMs` plus whole periods until
 * it is at least one hour ahead of `now`.
 */
function nextPeriod(prevMs: number, periodMs: number, now: number): number {
  let next = prevMs + periodMs;
  if (next < now + HOUR_MS) {
    next += Math.ceil((now + HOUR_MS - next) / periodMs) * periodMs;
  }
  return next;
}

/** Occurrence number of a series row: the series id itself is 1, `<id>~n` is n. */
function occurrenceNumber(record: TaskRecord<unknown>): number {
  const prefix = `${record.seriesId}~`;
  if (!record.taskId.startsWith(prefix)) return 1;
  const n = Number.parseInt(record.taskId.slice(prefix.length), 10);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

/**
 * A task action refused by the task's state or by its input (ui v2): the
 * message is a one-line rule safe to show a user. Any other error from an
 * action is internal.
 */
export class TaskActionError extends Error {
  override name = "TaskActionError";
}

/** One-line refusal in the shared style: `<action>: task <id> is <status>; <allowed>`. */
function refusal(action: string, record: TaskRecord<unknown>, allowed: string): string {
  const what = record.bodyJson ? record.status : `${record.status} (closure-based)`;
  return `${action}: task ${record.taskId} is ${what}; ${allowed}`;
}

/**
 * Throws the refusal of a manual retry, or returns for a task that can be
 * retried: a failed provider-call one-off that did not stop during its
 * Batch submit.
 */
function retryRefusal(action: string, record: TaskRecord<unknown>): void {
  const taskId = record.taskId;
  if (record.status !== "failed") {
    throw new TaskActionError(`${action}: task ${taskId} has status ${record.status}; retry is only valid on failed tasks`);
  }
  if (record.error === BATCH_SUBMIT_INTERRUPTED_ERROR) {
    // Before the job-run refusal: the job does not retry this run either.
    throw new TaskActionError(
      `${action}: task ${taskId} stopped during its Batch submit, and the provider may have accepted the batch; ` +
        "a retry could run and bill it twice, so check the provider's batch list and enqueue the task again only if no batch exists",
    );
  }
  if (!record.bodyJson) {
    throw new TaskActionError(`${action}: task ${taskId} is closure-based; only provider-call tasks can be retried`);
  }
  if (isBatchLostError(record.error)) {
    throw new TaskActionError(
      `${action}: task ${taskId} lost its batch: its poll still failed a day after the deadline, and the batch may have run and been billed; ` +
        "a retry could run and bill it twice, so check the provider's batch list and enqueue the task again only if the batch has no result",
    );
  }
  if (record.jobId) {
    // The job sweep already recorded this failure and queued a retry or
    // the next run; a second run of the same slot would go unrecorded.
    throw new TaskActionError(
      `${action}: task ${taskId} is a run of job ${record.jobId}, which retries failed runs itself; use run now on the job`,
    );
  }
}

/**
 * A failed row retried by hand: due now with no earliest start, error and
 * completion time cleared, and no stale batch id (the retry dispatches
 * synchronously). The run-now mark keeps it off the Batch API.
 */
function retryWrite(record: TaskRecord<unknown>): TaskRecord<unknown> {
  return {
    ...record,
    status: "scheduled",
    scheduledFor: new Date().toISOString(),
    notBefore: undefined,
    completedAt: undefined,
    error: undefined,
    batchId: undefined,
    intensitySource: "expedited",
  };
}

/** The event of a manual retry; its reason starts a new attempt count. */
function retryEvent(opts: ActorOptions): TaskEventInput {
  return { kind: "rescheduled", actor: opts.actor, details: { reason: "retry" } };
}

type RescheduleShape =
  | { kind: "notBefore"; notBefore: string | Date; deadline?: string | Date }
  | { kind: "deadline"; deadline: string | Date }
  | { kind: "at"; at: string | Date }
  | { kind: "day"; dayStart: string | Date; dayEnd: string | Date };

/** Classify a reschedule target; exactly one shape must be given. */
function rescheduleShape(target: RescheduleTarget): RescheduleShape {
  const t = (target ?? {}) as Record<string, unknown>;
  const has = (k: string) => t[k] !== undefined && t[k] !== null;
  if (has("notBefore")) {
    if (has("at") || has("dayStart") || has("dayEnd")) {
      throw new TaskActionError("reschedule: {notBefore} takes only an optional deadline");
    }
    return {
      kind: "notBefore",
      notBefore: t.notBefore as string | Date,
      deadline: has("deadline") ? (t.deadline as string | Date) : undefined,
    };
  }
  const shapes = [has("deadline"), has("at"), has("dayStart") || has("dayEnd")].filter(Boolean);
  if (shapes.length !== 1) {
    throw new TaskActionError(
      "reschedule: pass exactly one of {deadline}, {at}, {dayStart, dayEnd} or {notBefore}",
    );
  }
  if (has("deadline")) return { kind: "deadline", deadline: t.deadline as string | Date };
  if (has("at")) return { kind: "at", at: t.at as string | Date };
  if (!has("dayStart") || !has("dayEnd")) {
    throw new TaskActionError("reschedule: a day target needs both dayStart and dayEnd");
  }
  return {
    kind: "day",
    dayStart: t.dayStart as string | Date,
    dayEnd: t.dayEnd as string | Date,
  };
}

function parseInstant(v: string | Date, name: string): Date {
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) {
    throw new TaskActionError(`reschedule: ${name} is not an ISO-8601 instant: ${JSON.stringify(v)}`);
  }
  return d;
}

function parseFutureInstant(v: string | Date, name: string): Date {
  const d = parseInstant(v, name);
  if (d.getTime() < Date.now() - 5_000) {
    throw new TaskActionError(`reschedule: ${name} is in the past: ${d.toISOString()}`);
  }
  return d;
}

/** `iso` clamped into [lo, hi − 1 min] (lo wins when the span is shorter). */
function clampIso(iso: string | undefined, lo: number, hi: number): string {
  const t = iso ? Date.parse(iso) : Number.NaN;
  const base = Number.isFinite(t) ? t : lo;
  return new Date(Math.max(lo, Math.min(base, hi - 60_000))).toISOString();
}

function normalizeDeadline(d: DeferOptions["deadline"]): Date {
  if (d === undefined || d === null) {
    return new Date(Date.now() + 24 * 60 * 60 * 1000);
  }
  const parsed = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(parsed.getTime())) {
    throw new InvalidDeadlineError(d);
  }
  // A deadline in the past is meaningless. Allow a small clock-skew tolerance
  // (5 seconds) so a deadline set "now" by the caller doesn't fail.
  if (parsed.getTime() < Date.now() - 5_000) {
    throw new InvalidDeadlineError(d);
  }
  return parsed;
}

/**
 * @deprecated Strict-minimum window pick, retained for API compat. Every
 * committing scheduler path now uses the shared {@link selectWindow}
 * (randomized cleanest-tolerance-band tie-break) so committed tasks spread
 * across the clean band instead of all colliding on the single trough hour
 * (§2.1). This helper still returns the strict minimum: it delegates to
 * `selectWindow` with an rng pinned to 0, which always picks the first
 * (cheapest) entry in the sorted band. Prefer `selectWindow` for new code.
 */
export function pickBestWindow(
  entries: GridForecastEntry[],
  deadline: Date,
): GridForecastEntry | undefined {
  // rng pinned to 0 → floor(0 * band.length) === 0 → the cheapest entry,
  // reproducing the historical strict-minimum behaviour exactly.
  return selectWindow(entries, deadline, { rng: () => 0 })?.chosen;
}

/**
 * Retry an async function with exponential backoff: up to 4 attempts
 * total (1 initial + 3 retries at 1s, 4s, 16s waits). Retries only on
 * errors that are safe to re-send: 429 rate-limits, 5xx, and network
 * errors raised *before* the request could reach the provider
 * (ECONNREFUSED / ENOTFOUND / EAI_AGAIN). Ambiguous mid-flight errors
 * (ETIMEDOUT, ECONNRESET) are NOT retried — the provider may already
 * have accepted and billed the call. Other 4xx bubble up immediately;
 * a 408 or 425 then gets the task retry (`isPermanentStatus` in run-limits).
 *
 * This is the in-call resend for Tidegap: provider adapters construct
 * their SDK clients with `maxRetries: 0` so vendor-side retries cannot
 * multiply with this one. The task's retry policy (a later attempt) is a
 * separate layer, in the scheduler's retry funnel.
 *
 * `signal` (the task's cancel watch) ends the waits: once it aborts, no
 * further call is made, even when the adapter ignored the signal, and the
 * last error is thrown.
 */
export async function retryWithBackoff<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const waits = [1_000, 4_000, 16_000];
  let lastErr: unknown;
  for (let attempt = 0; attempt <= waits.length; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isRetryable(err) || attempt === waits.length || signal?.aborted) {
        throw err;
      }
      // eslint-disable-next-line no-console
      console.warn(
        `[tidegap/scheduler] dispatch attempt ${attempt + 1} failed (${describeErr(err)}); retrying in ${waits[attempt]! / 1000}s`,
      );
      await waitUnlessAborted(waits[attempt]!, signal);
      if (signal?.aborted) throw err;
    }
  }
  throw lastErr;
}

/** Wait `ms`, or less when `signal` aborts first. */
function waitUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

function isRetryable(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  // A job's shell step, or a call retrying cannot help (NonRetryableError).
  if ((err as { nonRetryable?: unknown }).nonRetryable === true) return false;
  const e = err as {
    status?: number;
    statusCode?: number;
    code?: string;
    message?: string;
    cause?: { code?: string };
  };
  const status = e.status ?? e.statusCode;
  if (typeof status === "number") {
    if (status === 429) return true;
    if (status >= 500 && status < 600) return true;
    return false;
  }
  // Node fetch / undici errors often wrap the syscall error in `cause`.
  const code = e.code ?? e.cause?.code;
  if (typeof code === "string") {
    // Only pre-connect failures are safely retryable: the request never
    // reached the provider, so re-sending cannot double-bill. ETIMEDOUT /
    // ECONNRESET happen mid-flight — the provider may have accepted the
    // call — so they are deliberately NOT in this list.
    if (["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(code)) {
      return true;
    }
  }
  // Anthropic / OpenAI SDKs typically surface their HTTP status on the
  // error; if absent, assume non-retryable.
  return false;
}

function describeErr(err: unknown): string {
  if (!err) return "unknown error";
  if (typeof err === "object") {
    const e = err as { status?: number; code?: string; message?: string };
    const parts: string[] = [];
    if (e.status) parts.push(`status=${e.status}`);
    if (e.code) parts.push(`code=${e.code}`);
    if (e.message) parts.push(e.message);
    return parts.join(" · ") || JSON.stringify(err);
  }
  return String(err);
}

/**
 * Write { taskId, result, receipt } as JSON to the spec's `outputPath`,
 * after the location rules pass again (the folder must exist; a file there
 * must be a regular file this user owns, which is replaced; a link at the
 * path is never followed). Failures are logged but do not fail the task —
 * the SQLite ledger is the source of truth, the file is a convenience.
 */
async function writeOutputFile(
  path: string,
  taskId: string,
  result: unknown,
  receipt: CarbonReceipt,
  roots: { cwd?: string; originCwd?: string },
): Promise<void> {
  try {
    const refused = outputPathError(path, roots);
    if (refused) throw new Error(refused);
    const { open } = await import("node:fs/promises");
    const { constants } = await import("node:fs");
    // Never through a link, never into a pipe (O_NONBLOCK fails at once with
    // no reader), and no truncation before the opened file is checked.
    const flags = constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const file = await open(path, flags, 0o666);
    try {
      const st = await file.stat();
      const uid = process.getuid?.();
      // A second name (a hard link) could sit outside the allowed folders.
      if (!st.isFile() || st.nlink !== 1 || (uid !== undefined && st.uid !== uid)) {
        throw new Error("the file there is not a regular file you own with one name");
      }
      await file.truncate(0);
      await file.writeFile(JSON.stringify({ taskId, result, receipt }, null, 2));
    } finally {
      await file.close();
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[tidegap/scheduler] failed to write output_path=${path}: ${describeErr(err)}; result is still in the SQLite ledger`,
    );
  }
}
