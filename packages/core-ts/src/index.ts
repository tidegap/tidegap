/**
 * @tidegap/core — carbon-aware scheduling for agentic AI workflows.
 *
 * Everything re-exported below is the public surface; the export list
 * itself is the source of truth. The main entry points:
 *
 *   import { defer, Scheduler, recommendWindow } from "@tidegap/core";
 *   import { AnthropicAdapter, OpenAIAdapter } from "@tidegap/core";
 *   import { TaskStore } from "@tidegap/core";
 *
 * Highlights: Anthropic + OpenAI + Gemini + Ollama provider adapters,
 * SQLite-backed durable queue with a cross-process audit ledger,
 * per-model energy coefficients, Ed25519-signed carbon receipts,
 * multi-source grid feeds with a deterministic mock fallback.
 *
 * Still out of scope (tracked in ROADMAP.md):
 *   - Cross-provider routing.
 *
 * ── ENVIRONMENT PURITY ──────────────────────────────────────────────────────
 * This library reads NO environment variables. Every credential, host URL and
 * threshold is an explicit argument; the HOST application decides where its
 * configuration comes from and injects it:
 *
 *   - `tidegap` CLI and `@tidegap/mcp` server → read the documented env vars
 *     (ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY / GOOGLE_API_KEY,
 *     OLLAMA_HOST, TIDEGAP_EIA_API_KEY, TIDEGAP_ELECTRICITY_MAPS_API_KEY,
 *     TIDEGAP_ENTSOE_SECURITY_TOKEN, WATTTIME_USERNAME / WATTTIME_PASSWORD,
 *     TIDEGAP_CARBON_BUDGET_*) at their own entry points.
 *   - the OpenClaw plugin (`@vitalini/tidegap`) → reads its OpenClaw plugin
 *     config and reads no environment variables at all, so the published
 *     bundle contains zero ambient-environment accesses.
 *
 * The `~/.tidegap/config` FILE is still read by `loadCarbonBudgetConfig` —
 * that is filesystem I/O against a path this project owns, not ambient state.
 *
 * NOTE — deliberate TS/Python asymmetry: the Python mirror (`tidegap`, in
 * packages/core-py) is NOT environment-pure. It is used directly as its own
 * host (scripts, notebooks) rather than being bundled into a third-party
 * plugin, so its `os.environ` fallbacks stay for ergonomics.
 */

export {
  CarbonBudgetExceededError,
  CLOSURE_OWNER_GONE_ERROR,
  COMMAND_MAX_CHARS,
  defer,
  InvalidDeadlineError,
  LAST_PASS_META_KEY,
  LAST_TICK_META_KEY,
  pickBestWindow,
  Scheduler,
  TaskActionError,
} from "./scheduler.js";
export type {
  ReplyOptions,
  RescheduleTarget,
  SchedulerOptions,
  ActorOptions,
  RetryResult,
  TickAdapters,
  TickDetails,
  TickOptions,
  LockedTick,
  PassResult,
  StartedRun,
} from "./scheduler.js";
export { recommendWindow } from "./recommend.js";
// Task visibility (v0.17): titles, history, display helpers.
export {
  TITLE_MAX_CHARS,
  BATCH_SUBMIT_INTERRUPTED_ERROR,
  isBatchLostError,
  deadlineKindLabel,
  deriveTitle,
  displayTitle,
  isRepeating,
  isValidSessionId,
  resumeCommand,
  SESSION_ID_PATTERN,
  shellQuote,
  taskActions,
  stripControlChars,
  capHistory,
  HISTORY_MAX_CHARS,
  taskHistory,
  taskPrompt,
  taskResultText,
  taskSummaryError,
  taskSummaryText,
  ATTACHMENT_TYPES,
  attachmentDisplayName,
  formatBytes,
  isRedactedTask,
  sendableAttachments,
  taskAttachments,
  taskAttachmentsSkipped,
} from "./history.js";
export type { AttachmentType, SkippedAttachment, StoredAttachment, TaskAttachment, TaskActions } from "./history.js";
// Readiness (coherence KTD1 to KTD3).
export {
  assessReadiness,
  oldestTickRun,
  pendingProvidersFromStore,
  problemLine,
  readTickRunners,
  readTickSleep,
  sleepReadNeeded,
  runnersFromSnapshot,
  sleptBetween,
  snapshotIsFresh,
  TICKER_CODES,
  tickIntervalFor,
  TICK_RUNNERS_META_KEY,
  TICK_BY_META_KEY,
  TICK_SLEEP_META_KEY,
  writeTickRunners,
  writeTickSleep,
} from "./readiness.js";
export type {
  DaemonFact,
  OldestRun,
  Readiness,
  ReadinessCode,
  ReadinessFacts,
  ReadinessProblem,
  RunnerFact,
  SleepReading,
  TickRunnersSnapshot,
} from "./readiness.js";
// "Later" presets (coherence KTD4 to KTD6).
export {
  LIMIT_RESET_HINT_META_KEY,
  NEEDS_RESET_TIME,
  POSTPONE_LABELS,
  POSTPONE_PRESETS,
  localTimeLabel,
  MORNING_START_H,
  plannedStart,
  postponeOptions,
  readLimitResetHint,
  resolveLimitReset,
  resolvePostpone,
  taskProvider,
  TONIGHT_START_H,
  writeLimitResetHint,
} from "./postpone.js";
export type {
  LimitReset,
  LimitResetSource,
  PostponeOption,
  PostponePreset,
  PostponeTarget,
  ResolvedPostpone,
} from "./postpone.js";
// Channels: registry, Telegram client, bot commands and texts (coherence KTD10 to KTD15).
export {
  CALLBACK_ACTIONS,
  CALLBACK_PRESETS,
  cleanWindowMessage,
  commandContextFor,
  callbackFits,
  encodeCallback,
  CHANNEL_KINDS,
  channelQuiet,
  DELIVERY_CODES,
  descriptorData,
  EVENT_KINDS,
  keepsSecret,
  eventMessage,
  isChannelKind,
  isQuietTime,
  KIND_DESCRIPTORS,
  payloadFor,
  testPayload,
  TEST_MESSAGE_TEXT,
  validateFields,
  WEBHOOK_BODY_VERSION,
  webhookBody,
  PUSHOVER_MESSAGES_PATH,
  isLoopbackSmtpHost,
  HELP_TEXT,
  telegramCommands,
  isLoopbackApiBase,
  runPreview,
  runVerdict,
  NOTICE_EMOJI,
  noticeStatus,
  runSummary,
  structureSummary,
  headWithin,
  LATER_GRAMMAR,
  laterMenuMessage,
  laterTarget,
  LISTING_TTL_MS,
  messageTitle,
  nextClockTime,
  notReadyMessage,
  osChannel,
  parseCallback,
  parseCommand,
  planNotifications,
  foldIntoDigest,
  buildDigest,
  digestAt,
  digestDue,
  parseDigestAt,
  DEFAULT_DIGEST_AT,
  DIGEST_AT_META_KEY,
  DIGEST_LAST_META_KEY,
  DIGEST_LIST_MAX,
  DIGEST_SENT_META_KEY,
  DIGEST_MAX_WINDOW_MS,
  QUEUE_LIST_MAX,
  QueueListing,
  queueMessage,
  RESULT_MAX_PARTS,
  resultMessages,
  attachmentLine,
  ATTACHMENT_LINE_CHARS,
  runCallback,
  runCommand,
  splitMessage,
  taskDoneMessage,
  taskFailedMessage,
  eventTitle,
  jobDigestText,
  jobNextLabel,
  jobEndedBody,
  jobEndedMessage,
  jobEndedTitle,
  jobPausedMessage,
  jobPausedTitle,
  jobTitle,
  telegramChatId,
  TELEGRAM_API_BASE,
  TELEGRAM_CALL_TIMEOUT_MS,
  TELEGRAM_UPLOAD_TIMEOUT_MS,
  TELEGRAM_CALLBACK_MAX_BYTES,
  TELEGRAM_MESSAGE_MAX,
  TELEGRAM_PREVIEW_CHARS,
  TelegramClient,
  TelegramError,
} from "./channels/index.js";
export type {
  CallbackAction,
  CallbackActionName,
  CallbackOutcome,
  Channel,
  ChannelCommand,
  ChannelEvent,
  ChannelKind,
  CleanWindowEvent,
  DeliveryCode,
  DeliverySpec,
  DigestCovers,
  DigestEvent,
  DigestInput,
  JobDigestLine,
  NoticeStatus,
  StructuredSummary,
  JobEndedNotice,
  JobPausedNotice,
  FieldErrorCode,
  FieldInput,
  FieldOption,
  FieldValidation,
  FieldValues,
  KindDescriptor,
  KindDescriptorData,
  KindErrorText,
  KindField,
  KindPreset,
  KindStep,
  NotificationLevel,
  NotificationPayload,
  PayloadEvent,
  QuietMode,
  RegistryKind,
  CommandContext,
  EventKind,
  InlineButton,
  InlineKeyboard,
  LaterArg,
  OutgoingFiles,
  OutgoingMessage,
  TelegramFileMethod,
  TelegramUpload,
  SendJob,
  TaskRef,
  TelegramCallbackQuery,
  TelegramChannelConfig,
  TelegramChat,
  TelegramClientOptions,
  TelegramErrorKind,
  TelegramMessage,
  TelegramUpdate,
  TelegramUser,
} from "./channels/index.js";
// Cross-provider routing (ROADMAP item 1).
export {
  scoreCandidates,
  previewRouting,
  parseCandidate,
  parseCandidates,
  candidateId,
  normalizeRouteWeights,
  priceForModel,
  DEFAULT_ROUTE_WEIGHTS,
  ROUTING_PREVIEW_DISCLOSURE,
  SCORE_TIE_EPSILON,
  InvalidCandidateError,
  InvalidRouteWeightsError,
  MissingPriceError,
} from "./routing.js";
export type {
  RouteWeights,
  RoutingCandidate,
  RoutingDecision,
  RoutingPreview,
  ScoredCandidate,
  LatencyClass,
  ModelPrice,
  ScoreCandidatesOptions,
} from "./routing.js";
export {
  selectWindow,
  inDeadlineEntries,
  TOLERANCE_FLOOR_G,
  TOLERANCE_FRACTION,
} from "./select-window.js";
export type {
  SelectWindowOptions,
  SelectWindowResult,
} from "./select-window.js";
export {
  ASSUMED_KWH_PER_CALL,
  classifyBand,
  aggregateStats,
  aggregateByRegion,
  bandHistogram,
  achievements,
} from "./aggregator.js";
export type {
  CarbonStats,
  RegionStats,
  BandHistogram,
  Achievement,
} from "./aggregator.js";
// Aggregate carbon-budget alerts (ROADMAP item 4).
// Desktop notifications (v0.17): pure command builder, hosts spawn it.
export {
  NOTIFY_PREVIEW_CHARS,
  WIN_NOTIFY_BODY_VAR,
  WIN_NOTIFY_TITLE_VAR,
  firstErrorLine,
  osNotifyCommand,
  taskNotificationContent,
} from "./notify.js";
export type { OsNotifyCommand, OsNotifyOptions } from "./notify.js";
export {
  CLAUDE_CODE_TOOL_ALLOWLIST,
  DEFAULT_CLAUDE_CODE_TOOLS,
  DEFAULT_ORIGIN_TOOLS,
  claudeCodeToolsError,
  includesFileTool,
  includesWebTool,
} from "./claude-tools.js";
export {
  HANDOFF_PATH_MAX_CHARS,
  HANDOFF_PROFILES,
  PROFILE_TOOLS,
  defaultDbPath,
  defaultLedgerShown,
  handoffCwdError,
  isDefaultLedger,
  latestResultFile,
  nodeHandoffFs,
  outputPathError,
  profileTools,
  PROTECTED_HOME_DIRS,
  resultFileText,
  resultPathError,
  removeWakeMarker,
  sameTools,
  taskWorkShape,
  wakeShapeText,
  isWakeTask,
  noticeWakes,
  releaseWakeMarker,
  removeWakeMarkerUnlessPending,
  sessionHasWaitWork,
  wakeTasksToCome,
  wakeError,
  wakeMarkerPath,
  wakeMarkersDir,
  writeWakeMarker,
} from "./handoff.js";
export type {
  HandoffFs,
  HandoffFsEntry,
  HandoffPathContext,
  HandoffProfile,
  HandoffSpec,
  ProfileChoice,
  TaskWorkShape,
} from "./handoff.js";
export { forkCommand, freshReasonText, runSessionSummary, shortSessionId, taskOrigin, tokensLabel } from "./run-session.js";
export type { FreshReason, RunSession, RunSessionMode } from "./run-session.js";
export {
  carbonBudgetConfigPath,
  carbonBudgetStatus,
  carbonBudgetUsage,
  loadCarbonBudgetConfig,
  parseKeyValues,
  KEY_PREFIX,
  receiptCarbonG,
  windowBounds,
} from "./budget.js";
export type {
  CarbonAlert,
  CarbonBudgetConfig,
  CarbonBudgetEnv,
  CarbonBudgetStatus,
  CarbonBudgetUsage,
  CarbonBudgetWindowKind,
  LoadCarbonBudgetOptions,
} from "./budget.js";
// Quota-reset deadlines and the shared pre-tick step (v0.17).
export {
  DEFAULT_QUOTA_MARGIN_H,
  loadQuotaResetConfig,
  nextQuotaReset,
  prepareTick,
  previousQuotaReset,
  quotaResetPassed,
  replanSweep,
  resolveQuotaDeadline,
  resolveQuotaProvider,
  sweepQuotaDeadlines,
} from "./quota.js";
export type {
  LoadQuotaResetOptions,
  QuotaResetConfig,
  QuotaResetSchedule,
  ResolveQuotaProviderResult,
} from "./quota.js";
export {
  mockGridFeed,
  electricityMapsFeed,
  ukCarbonIntensityFeed,
  eiaFeed,
  entsoeFeed,
  wattTimeFeed,
  multiSourceGridFeed,
  buildDefaultGridFeed,
  regionDataSource,
} from "./grid.js";
export type { GridFeedCredentials, RegionDataSource } from "./grid.js";
export type {
  DeferOptions,
  GridFeed,
  GridForecast,
  GridForecastEntry,
  GridSignalType,
  CarbonReceipt,
  ReceiptModelEntry,
  TokenCounts,
  DeadlineKind,
  ProviderCallOrigin,
  ProviderCallSpec,
  ProviderName,
  RecommendAlternative,
  RecommendOptions,
  RecommendResult,
  RepeatRule,
  TaskRecord,
  TaskMessage,
  TaskOriginHost,
  TaskStatus,
  TitleSource,
  TickResult,
  TickResultEntry,
  JobCadence,
  JobCaps,
  JobNotify,
  JobOutcome,
  JobRecord,
  JobStatus,
  JobEndReason,
  JobNoticeReason,
  JobWake,
  JobTemplate,
  JobTools,
  JobWindow,
  Occurrence,
  Weekday,
} from "./types.js";
export { DEFAULT_JOB_CAPS, parseBody } from "./types.js";
// Floating recurring jobs: cadence, window and anchor math (KTD5).
export {
  guaranteeText,
  isCalendarAnchored,
  JobScheduleError,
  MAX_EVERY_HOURS,
  MIN_EVERY_HOURS,
  nextOccurrence,
  parseCadence,
  parseWindow,
  untilBoundMs,
  untilText,
  validateJobSchedule,
} from "./job-cadence.js";
export type { JobSchedule, NextOccurrenceInput } from "./job-cadence.js";
// IANA zone helpers shared by the quota and job code.
export { localToUtcMs, systemTimeZone, zoneTimeLabel } from "./zone-time.js";
// The notice language a job's summarize step writes in (`tidegap language`).
export { loadNoticeLanguage, NOTICE_LANGUAGE_KEY, NoticeLanguageError, parseNoticeLanguage } from "./notice-language.js";
export type { NoticeLanguage, NoticeLanguageSetting } from "./notice-language.js";

// Floating recurring jobs: actions and the job sweep (KTD2, KTD9).
export {
  createJob,
  validateJobInput,
  getJob,
  JOB_AUTO_PAUSE_FAILURES,
  JOB_AUTO_PAUSE_PREFIX,
  jobAutoPauseReason,
  jobEndsText,
  jobEndText,
  JOB_INTERRUPTED_ERROR,
  JOB_MAX_COUNT,
  DEFAULT_SUMMARIZE_PROMPT,
  effectiveSummarizePrompt,
  isDefaultSummarizePrompt,
  SUMMARIZE_GUARD_LINE,
  JOB_SECRET_NAME,
  JobActionError,
  JobLeftInLedgerError,
  JOB_FINAL_FAILURES_META_KEY,
  isExtraRunId,
  jobFinalFailureIds,
  queueJobFinalFailure,
  jobHistory,
  jobLastRun,
  jobNextRun,
  jobRunLimits,
  jobWakeSession,
  listJobs,
  pauseJob,
  removeJob,
  resumeJob,
  runJobNow,
  runNowRefusal,
  runOutcome,
  sweepJobs,
  updateJob,
} from "./jobs.js";
export type { JobActionOptions, JobCapsPatch, JobHistoryEntry, JobInput, JobPatch, JobSweepResult, JobUpdateOptions, JobWakeInput } from "./jobs.js";
// Wake rules of a job bound to a session (KTD7, KTD9).
export {
  JOB_WAKE_FORMS,
  JOB_WAKE_MATCH_TIMEOUT_MS,
  JOB_WAKE_PATTERN_MAX_CHARS,
  JOB_WAKE_TEXT_MAX_CHARS,
  JobWakeError,
  matchWake,
  parseWakeRule,
  wakePatternError,
} from "./job-wake.js";
export type { JobWakeRule, WakeMatch } from "./job-wake.js";
export {
  AnthropicAdapter,
  OpenAIAdapter,
  GeminiAdapter,
  OllamaAdapter,
  DEFAULT_MODEL_BY_PROVIDER,
  NonRetryableError,
  permanentError,
  ProviderRefusalError,
} from "./providers/index.js";
export { budgetMaxTokens, BudgetExceededError } from "./providers/budget.js";
export { MAX_TIMER_MS, withLlmTimeout } from "./providers/timeout.js";
export type { LlmRequestOptions } from "./providers/timeout.js";
export { httpFetch, limitDispatcher } from "./providers/http.js";
export { redactPrompt, SCRUB_MIN_LENGTH, scrubCutEdges, scrubValues } from "./redact.js";
export { retryWithBackoff } from "./scheduler.js";
// The pid and start time a closure row's `created` event records as its owner.
export { ownProcess, ownStartedAt, processExists, START_TIME_TOLERANCE_MS, tickGone } from "./task-events.js";
export type { OwnerProbe, ProcessOwner } from "./task-events.js";
export { ProviderDeferError } from "./providers/defer.js";
export type {
  BatchHandle,
  DispatchOptions,
  DispatchOrigin,
  DispatchResult,
  ModelUsage,
  ProviderAdapter,
  RunDetails,
} from "./providers/index.js";
export { COMPLETED_SINCE_SLACK_MS, isLedgerBusy, SESSION_NOTICE_MAX_AGE_MS, SESSION_NOTICES_SINCE_META_KEY, TaskStore } from "./storage/sqlite.js";
export { BOUNDED_LIST_FINISHED, boundedTaskList, type BoundedTaskList } from "./bounded-list.js";
export {
  PROGRESS_BUSY_MS,
  PROGRESS_GAP_MS,
  PROGRESS_LINE_MAX_CHARS,
  PROGRESS_MAX_EVENTS,
  PROGRESS_QUIET_MS,
  TASK_EVENT_KINDS,
  cleanProgressText,
  createProgressRecorder,
  attemptLines,
  eventSummary,
  formatTaskEvent,
  isTaskEventKind,
  newestDispatch,
  normalizeActor,
  progressLine,
  taskEventJson,
} from "./task-events.js";
export type { ProgressRecorder, TaskEvent, TaskEventActor, TaskEventInput, TaskEventKind } from "./task-events.js";
export type { DeliveryClaim, JobNotice, SessionNotice, TaskListFilter, TaskStoreOptions } from "./storage/sqlite.js";
export {
  countFinished,
  countWaitingAfter,
  countWaitingByDeadline,
  getMany,
  getTaskTimes,
  jobRunTotals,
  listFinishedOdd,
  listFinishedPage,
  listJobRuns,
  listJobsThatMayNeedYou,
  listTaskEventsOf,
  listTaskTimes,
  listUnreadCompleted,
  listUnreadFailures,
  listWaitingAfter,
  listWaitingOddAfter,
  unreadCompletedIds,
} from "./storage/view-reads.js";
export type { FinishedFilter, FinishedStatus, TaskTimes } from "./storage/view-reads.js";
export {
  FALLBACK_REGION,
  REGION_SETTING_KEY,
  REGION_CATALOG,
  TIMEZONE_REGION,
  APPROXIMATE_TIMEZONE_REGION,
  catalogZone,
  closestRegions,
  COUNTRY_ALIASES,
  regionForTimezone,
  guessRegionFromTimeZone,
  hostTimeZone,
  detectRegionFromTimezone,
  ignoredRegionMessage,
  loadRegionSetting,
  resolveRegion,
} from "./region.js";
export {
  checkRequestedRegion,
  regionRequestUrl,
  regionSettingReader,
  unknownRegionMessage,
} from "./region-host.js";
export type { RegionSettingReaderOptions } from "./region-host.js";
export type {
  RegionApproximation,
  RegionCatalogEntry,
  RegionResolution,
  RegionSource,
  ResolveRegionInput,
} from "./region.js";
export {
  BATCH_LLM_TIMEOUT_NOTE,
  CAPS_VERSION,
  DURATION_FORM_ERROR,
  DURATION_RANGE_ERROR,
  DURATION_ZERO_ERROR,
  DurationError,
  FAILURE_CLASSES,
  MAX_RETRIES,
  NO_TIME_LEFT_TEXT,
  RETRIES_ERROR,
  RETRY_DELAY_ERROR,
  RUN_LIMITS,
  attemptNumber,
  capValueError,
  classifyFailure,
  describeRunLimit,
  durationSeconds,
  failureFactsOf,
  finalFailureError,
  formatDuration,
  formatRunLimitValue,
  isRetryableFailure,
  isRunLimitCap,
  loadRunLimitSettings,
  mayRunAsBatch,
  parseDuration,
  parseRetries,
  parseRetryDelay,
  parseRunLimitValue,
  planRetry,
  resolveRunLimits,
  resolveTaskRunLimits,
  retryPolicyOf,
  retryPolicyText,
  runLimitDefinition,
  runLimitSettingsFromValues,
  runLimitValueError,
  runLimitsDetails,
  runLimitsFromDetails,
  runLimitsText,
  taskRunLimitsView,
  timeLimitError,
  versionedCaps,
} from "./run-limits.js";
export type {
  DurationValue,
  FailureClass,
  FailureFacts,
  FinalReason,
  IgnoredRunLimitLine,
  LoadRunLimitSettingsOptions,
  ResolvedRunLimit,
  ResolvedRunLimits,
  RetryPlan,
  RunLimitDefinition,
  RunLimitDetail,
  RunLimitName,
  RunLimitSettings,
  RunLimitsDetails,
  RunLimitSource,
  TaskRunLimitsView,
} from "./run-limits.js";
export { DEFAULT_MAX_RUNS, isLongRun, MAX_RUNS_KEY, maxRunsSetting, parseMaxRuns, planSlots, slotLimits, slotWait } from "./run-slots.js";
export type { DueRun, SlotLimits, SlotReason, SlotRun, SlotWait } from "./run-slots.js";
export { dueRunWaits, noRunWaits, runRead, runSlotTotal, runWaitFields, runWaitLines, runWaits, waitsForSlot } from "./run-waits.js";
export type { RunRead, RunWaits, RunWaitsOptions, RunWaitsStore } from "./run-waits.js";
export { parseRunRegister, parseWorkOwner, releaseWorkRight, RUN_REGISTER_META_KEY, runIsOver, runKey, RunRegisterError, takeWorkRight, WORK_BEAT_MS, WORK_OWNER_META_KEY } from "./run-register.js";
export type { BatchPhase, ChildState, ClaimBatchOptions, ClaimResult, ClaimRunOptions, RunChild, RunEntry, RunKey, RunStart, RunStep, WorkOwner } from "./run-register.js";
export {
  DEFAULT_PUE,
  LEGACY_KWH_PER_TASK,
  MODEL_ENERGY_COEFFICIENTS,
  MODEL_FAMILIES,
  ENERGY_SOURCES,
  normalizeModelName,
  lookupModelEnergy,
  resolveModelEnergy,
  estimateEnergyKwh,
  gramsForIntensity,
  TOKEN_COUNTS_PARTIAL_TEXT,
  TOKEN_COUNTS_TYPICAL_TEXT,
} from "./energy.js";
export type {
  EnergySourceTier,
  EnergyResolutionTier,
  ModelLifecycleStatus,
  ModelEnergyCoefficients,
  ModelFamily,
  ResolvedModelEnergy,
  EstimateEnergyOpts,
} from "./energy.js";
export {
  ALL_TOOL_HOSTS,
  TOOL_SURFACE,
  getToolDef,
  getToolDefOrThrow,
  toolsForHost,
  descriptionForHost,
  paramHosts,
  paramIncludedForHost,
  paramsForHost,
  paramOptionalForHost,
  neutralSurfaceForHost,
} from "./tool-surface.js";
// schedule_task sugar for floating recurring jobs (KTD16), shared by both hosts.
export {
  commandJobRefusal,
  QUEUE_ADD_COMMAND_LINE,
  endJobOfTask,
  isJobRepeat,
  JOB_ONLY_PARAMS,
  JOB_REPEATS,
  jobParamsRefusal,
  jobToolsFor,
  jobToolView,
  jobUnsupportedRefusal,
  jobWakeArgs,
  llmTimeoutArg,
  retryCapsArgs,
  scheduleJobInput,
} from "./schedule-job.js";
export type { JobRepeat, JobToolView, ScheduleJobArgs } from "./schedule-job.js";
export type {
  ToolHost,
  ToolParamKind,
  ToolParam,
  ToolAnnotations,
  CanonicalToolDef,
} from "./tool-surface.js";
export {
  canonicalize,
  defaultSigningKeyPath,
  loadOrCreateSigningKey,
  signReceipt,
  verifyReceipt,
} from "./sign.js";
export type {
  SigningKeyOptions,
  SigningKeyPair,
  VerifyOutcome,
  VerifyResult,
} from "./sign.js";
export {
  TIDEGAP_HOME_DIR,
  resolveTidegapHome,
  tidegapPath,
} from "./paths.js";
export type { ResolveHomeOptions } from "./paths.js";
export {
  AGENT_HOSTS,
  AGENTS_BLOCK,
  agentSnippet,
  CLI_AGENTS_BLOCK,
  isAgentHost,
  renderAgentSnippet,
} from "./agent-snippet.js";
export type { AgentHost, AgentSnippet, AgentSnippetFile, AgentSnippetOptions } from "./agent-snippet.js";
