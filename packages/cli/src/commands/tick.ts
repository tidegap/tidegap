/**
 * `tidegap tick` — drain due provider-call tasks.
 *
 * One-shot by default; `--daemon` loops on the supplied interval until
 * SIGINT or SIGTERM, and a second one ends it at once. Reads API keys from
 * the environment and constructs the matching adapters lazily. If neither
 * key is set we still exit 0 with a warning — useful for "this cron only
 * kicks in once a key is added".
 */

import {
  AnthropicAdapter,
  assessReadiness,
  buildDefaultGridFeed,
  carbonBudgetConfigPath,
  defaultDbPath,
  defaultLedgerShown,
  GeminiAdapter,
  isDefaultLedger,
  eventTitle,
  jobEndedBody,
  jobPausedTitle,
  LAST_TICK_META_KEY,
  NOTICE_EMOJI,
  noticeStatus,
  runVerdict,
  TICKER_CODES,
  loadCarbonBudgetConfig,
  loadNoticeLanguage,
  loadQuotaResetConfig,
  loadRunLimitSettings,
  OllamaAdapter,
  OpenAIAdapter,
  osChannel,
  osNotifyCommand,
  parseKeyValues,
  prepareTick,
  regionDataSource,
  sweepJobs,
  runnersFromSnapshot,
  Scheduler,
  stripControlChars,
  taskNotificationContent,
  TaskStore,
  TelegramClient,
  writeTickRunners,
  TICK_BY_META_KEY,
  writeTickSleep,
  type CarbonAlert,
  type ChannelEvent,
  type SleepReading,
  type CleanWindowEvent,
  type GridFeed,
  type GridFeedCredentials,
  type LockedTick,
  type TickAdapters,
  type TickDetails,
  type TaskRecord,
  type TickResultEntry,
  type TickRunnersSnapshot,
} from "@tidegap/core";
import { EIA_NO_KEY_WARNING } from "@tidegap/core/grid";
import { spawn, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { constants as osConstants, platform as osPlatform } from "node:os";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  claudeChildEnv,
  claudeMaxBudget,
  claudeResumeMaxBudget,
  claudeTools,
  findClaudeBinary,
  type ClaudeLookup,
} from "../claude-code.js";
import { macos } from "../platform/index.js";
import { defaultExec, type ProbeExec } from "../platform/probe.js";
import { readSleep } from "../platform/sleep.js";
import { resumeSettings } from "../session/plan.js";
import { channelSender, emitEvents, registryDeps, RUNNER_CODES, splitBackoff, type ChannelSender } from "../channels/emit.js";
import { channelScrubValues, channelSecretsPath } from "../channels/secrets.js";
import { readEnvCredentials, readTelegramEnv, readUsageEnv, underTest, type ProviderCredentials } from "../env.js";
import { ClaudeCodeAdapter, type LimitReset } from "../providers/claude-code.js";
import { CommandAdapter } from "../providers/command.js";
import { ATTACHMENTS_SWEPT_META_KEY, attachmentSweepDue, attachmentsRoot, sweepAttachments } from "../jobs/attachments.js";
import { FORCED_STOP_GAP_MS } from "../jobs/run-shell.js";
import { jobSecretsPath, readJobSecrets } from "../jobs/secrets.js";
import { nextCleanWindow } from "../ui/summary.js";
import { clockLabel, hostResetTarget, type HostLimitsOptions } from "../usage/index.js";
import { envFileTelegramToken, loadEnvFileIntoProcess, TELEGRAM_TOKEN_KEYS } from "./env-file.js";
import { currentRegion } from "../region.js";
import { tryFileLock, type FileLock } from "../atomic-file.js";
import { installLogStamps, removeLogStamps } from "../log-stamp.js";
import { sweepDeliveryLocks } from "../handoff/delivery-lock.js";
import { refreshDeliveryScripts } from "../delivery/scripts.js";
import { noticeSweep, wakeSweep } from "../handoff/notices.js";
import { resultFileSweep } from "../handoff/results.js";
import { rotateOwnLog } from "../logs/rotate.js";

export interface TickCommandOptions {
  db?: string;
  daemon?: boolean;
  once?: boolean;
  interval?: number;
  region?: string;
  /** Override the secrets file path (tests). Defaults to ~/.config/tidegap/env. */
  envFile?: string;
  /** Channel secrets file; default `~/.config/tidegap/channel-secrets.json`. */
  secretsFile?: string;
  /**
   * Override the ~/.tidegap/config path (tests): the carbon budget, the
   * quota reset schedules and the run limits are read from it.
   */
  budgetConfig?: string;
  /** `false` (`--no-notify`) posts no OS notification for finished tasks. */
  notify?: boolean;
  /** Channel sender (tests); default Telegram from `readTelegramEnv()` plus the OS toast. */
  channelSend?: ChannelSender;
  /** Spawner for the notification command (tests). Defaults to node's spawn. */
  spawnNotify?: NotifySpawner;
  /** Platform for the notification command (tests). Defaults to os.platform(). */
  platform?: NodeJS.Platform;
  /** Inputs for the `claude` binary lookup (tests). Defaults to the real machine. */
  claudeLookup?: ClaudeLookup;
  /** Usage read overrides for the limit reset (tests). */
  usage?: HostLimitsOptions;
  /** Who started this tick (tests); default {@link tickStartedBy} on this process. */
  startedBy?: TickSource;
  /** The sleep reading (tests); default {@link readSleep}. */
  sleepNow?: SleepReading | null;
  /** Job secrets file; default `~/.config/tidegap/job-secrets.json`. */
  jobSecretsFile?: string;
  /** The daemon's stop: once aborted, the tick dispatches no further row. */
  signal?: AbortSignal;
  /** Ends the process on a forced daemon stop (tests); default `process.exit`. */
  exit?: (code: number) => void;
  /** Runs `ps` for the process start times of the tick lock rule (tests); default {@link defaultExec}. */
  exec?: ProbeExec;
}

/** Who started a tick: the unit (launchd, systemd, a `tick --daemon` loop) or a person. */
export type TickSource = "unit" | "manual";

/**
 * `unit` for a `--daemon` loop, a launchd job (launchd sets
 * `XPC_SERVICE_NAME` to the job label) or a systemd service (it sets
 * `INVOCATION_ID`); else `manual`, such as `tidegap tick --once` from a shell.
 */
export function tickStartedBy(env: NodeJS.ProcessEnv, daemon = false): TickSource {
  if (daemon) return "unit";
  const label = env.XPC_SERVICE_NAME;
  if (label === macos.LAUNCHD_LABEL || label === macos.LEGACY_LAUNCHD_LABEL) return "unit";
  return env.INVOCATION_ID ? "unit" : "manual";
}

/**
 * Whether a one-shot tick stamps its lines: the unit started it (see
 * {@link tickStartedBy}; the LaunchAgent and the systemd timer run
 * `tick --once`, so their log is the tick log) and stdout is not a
 * terminal. A tick run by hand prints no time.
 */
export function stampsOnceLog(env: NodeJS.ProcessEnv, isTTY: boolean | undefined): boolean {
  return !isTTY && tickStartedBy(env) === "unit";
}

/**
 * The claude-code adapter's limit resolver (KTD13): a forced usage read
 * (skips the TTL, honors a 429 back-off, reuses an entry under 60 s).
 */
function limitResolver(opts: TickCommandOptions): (model: string) => Promise<LimitReset | undefined> {
  return async (model) => {
    const res = await hostResetTarget({ env: readUsageEnv(), ...opts.usage, force: true, model });
    return res.ok ? { at: res.target.at, exhausted: res.target.exhausted } : undefined;
  };
}

/** Starts a notification process; the tick never waits on it. */
export type NotifySpawner = (cmd: string, args: string[], opts: SpawnOptions) => void;

const NOTIFY_TIMEOUT_MS = 5_000;

const defaultSpawnNotify: NotifySpawner = (cmd, args, opts) => {
  // A test that reaches the default spawner must not post a real notification.
  if (underTest()) return;
  const child = spawn(cmd, args, opts);
  // A missing binary (no notify-send) or a failed toast is not a tick error.
  child.on("error", () => {});
  child.unref();
};

/** `TIDEGAP_NOTIFY=0` (or false/off/no) in ~/.tidegap/config turns notifications off. */
export function notifyDisabledInConfig(path: string = carbonBudgetConfigPath()): boolean {
  try {
    if (!existsSync(path)) return false;
    const v = parseKeyValues(readFileSync(path, "utf8")).TIDEGAP_NOTIFY;
    return v !== undefined && /^(0|false|off|no)$/i.test(v.trim());
  } catch {
    return false;
  }
}

/**
 * A job run's toast: `<status emoji> <job title>`, then its verdict and the
 * last line of the one-off task toast (the grams and the show command).
 */
function jobRunToast(task: TaskRecord<unknown>, jobTitle: string): { title: string; body: string } {
  const plain = taskNotificationContent(task);
  const verdict = runVerdict(task) ?? (task.status === "failed" ? "failed" : "done");
  return { title: `${NOTICE_EMOJI[noticeStatus(task)]} ${eventTitle(task, jobTitle)}`, body: `${verdict}\n${plain.body.split("\n").pop()}` };
}

/**
 * The OS toast for a done or failed event, the `os` channel's sender.
 * Best-effort: an unknown platform or a spawner that throws posts nothing.
 */
function osToast(event: ChannelEvent, opts: TickCommandOptions): void {
  if (event.kind !== "task_done" && event.kind !== "task_failed") return;
  const { title, body } = event.jobEnded
    ? { title: `${NOTICE_EMOJI.ended} Tidegap: job ended`, body: jobEndedBody(event.jobEnded, event.task) }
    : event.kind === "task_failed" && event.jobPaused
      ? { title: `${NOTICE_EMOJI.failed} Tidegap: job paused`, body: `${jobPausedTitle(event.jobPaused)}\ntidegap jobs resume ${event.jobPaused.jobId}` }
      : event.jobTitle !== undefined
        ? jobRunToast(event.task, event.jobTitle)
        : taskNotificationContent(event.task);
  const command = osNotifyCommand(opts.platform ?? osPlatform(), title, body);
  if (!command) return;
  try {
    (opts.spawnNotify ?? defaultSpawnNotify)(command.cmd, command.args, {
      stdio: "ignore",
      timeout: NOTIFY_TIMEOUT_MS,
      ...(command.env ? { env: { ...process.env, ...command.env } } : {}),
    });
  } catch {
    // ignore: a notification never changes the tick outcome
  }
}

/** Meta: `<UTC date>|<region>` of the tick's last "no EIA API key" line. */
export const EIA_NOTICE_META_KEY = "eia_notice_day";

interface TickFeed {
  feed: GridFeed;
  /** The day to record; null: an EIA forecast had the key, so forget the day (a key removed later the same day prints the line again). */
  eiaNoticeDay: () => string | null | undefined;
}

/**
 * The tick's grid feed (R11). The core prints the "no EIA API key" line
 * once per process; the tick prints it itself, at the first keyless EIA
 * forecast of the tick, unless meta {@link EIA_NOTICE_META_KEY} already
 * names today's UTC date and the tick's region. So a tick prints it at least
 * once per UTC day and region, a `--daemon` too, and again on the next tick
 * when the key was not recorded.
 */
function tickFeed(credentials: GridFeedCredentials, dbPath: string, region: string): TickFeed {
  const inner = buildDefaultGridFeed(credentials, { quiet: true });
  let checked = false;
  let keyed = false;
  let printed: string | undefined;
  const feed: GridFeed = {
    source: inner.source,
    async fetchForecast(zone, hours) {
      const forecast = await inner.fetchForecast(zone, hours);
      const eiaZone = regionDataSource(zone).id === "watttime-eia";
      if (eiaZone && credentials.eiaApiKey) keyed = true;
      // The same case in which the core prints the line.
      if (!checked && forecast.source === "mock" && !credentials.eiaApiKey && eiaZone) {
        checked = true;
        const day = `${new Date().toISOString().slice(0, 10)}|${region}`;
        if (readMeta(dbPath, EIA_NOTICE_META_KEY) !== day) {
          // eslint-disable-next-line no-console
          console.warn(EIA_NO_KEY_WARNING);
          printed = day;
        }
      }
      return forecast;
    },
  };
  return { feed, eiaNoticeDay: () => printed ?? (keyed ? null : undefined) };
}

/** A meta value, or undefined when the ledger cannot be read. */
function readMeta(dbPath: string, key: string): string | undefined {
  let store: TaskStore | undefined;
  try {
    store = new TaskStore({ dbPath });
    return store.getMeta(key);
  } catch {
    return undefined;
  } finally {
    store?.close();
  }
}

/** The next clean window from a live forecast (never the mock, never the fallback hour), with whether it is running now. */
async function forecastCleanWindow(feed: GridFeed, region: string, now: Date): Promise<(CleanWindowEvent & { now: boolean }) | null> {
  try {
    const f = await feed.fetchForecast(region, 24);
    if (f.source === "mock") return null;
    const w = nextCleanWindow(
      f.entries.map((e) => ({ t: e.datetime, g: e.carbonIntensityGCo2PerKwh, band: e.band })),
      now,
    );
    return w && !w.fallback ? { start: w.start, end: w.end, g: w.g, now: w.now } : null;
  } catch {
    return null;
  }
}

/** The clean window that is running now. */
async function currentCleanWindow(feed: GridFeed, region: string, now: Date): Promise<CleanWindowEvent | null> {
  const w = await forecastCleanWindow(feed, region, now);
  return w?.now ? { start: w.start, end: w.end, g: w.g } : null;
}

/** The next clean window, running or not, for the daily summary. */
async function upcomingCleanWindow(feed: GridFeed, region: string, now: Date): Promise<CleanWindowEvent | null> {
  const w = await forecastCleanWindow(feed, region, now);
  return w ? { start: w.start, end: w.end, g: w.g } : null;
}

interface TickEmitInput {
  dbPath: string;
  opts: TickCommandOptions;
  /** The providers this tick can serve (the `tick_runners` snapshot). */
  runners: TickRunnersSnapshot;
  results: readonly TickResultEntry[];
  /** OS toasts on (`--no-notify`, `TIDEGAP_NO_NOTIFY`, `TIDEGAP_NOTIFY=0` turn them off). */
  osEnabled: boolean;
  feed: GridFeed;
  region: string;
}

/**
 * Channel events of this tick (coherence U15): done and failed tasks, a
 * clean window that started, the `no_runner` problems, "running again"
 * after a sent daemon alert and, once a day, the
 * daily summary (integrations U15). The OS toast is
 * the implicit `os` channel. Returns the warning lines; never throws.
 */
async function emitTickEvents(input: TickEmitInput): Promise<string[]> {
  const logs: string[] = [];
  let store: TaskStore | undefined;
  try {
    store = new TaskStore({ dbPath: input.dbPath });
    const now = new Date();
    // A channel in backoff does not count: no forecast fetch for it (emit skips it too).
    const channels = splitBackoff(store, store.listChannels(), now).ready;
    const wantsWindow = channels.some((c) => c.enabled && c.events.includes("clean_window"));
    const readiness = assessReadiness({
      daemon: "unknown",
      lastTickAt: now,
      runners: runnersFromSnapshot(input.runners),
      pendingByProvider: store.pendingProviderCounts(),
      now,
    });
    let send = input.opts.channelSend;
    if (!send) {
      // The env file first, read on every tick: a `tick --daemon` started by
      // the page inherits a process env that keeps an old token (KTD4).
      const tg = readTelegramEnv();
      const token = envFileTelegramToken(input.opts.envFile) ?? tg.token;
      send = channelSender({
        telegram: token ? new TelegramClient({ token, baseUrl: tg.apiBase }) : undefined,
        attachmentsRoot: attachmentsRoot(input.dbPath),
        log: (line) => logs.push(line),
        os: (_message, event) => osToast(event, input.opts),
        // Secrets are read on every send and never enter `process.env` (KTD4, AE6).
        ...registryDeps({ dbPath: input.dbPath, secretsFile: input.opts.secretsFile ?? channelSecretsPath(), log: (line) => logs.push(line) }),
        now: () => now,
      });
    }
    await emitEvents({
      store,
      send,
      results: input.results,
      readiness,
      readinessScope: [...RUNNER_CODES, ...TICKER_CODES],
      cleanWindow: wantsWindow ? await currentCleanWindow(input.feed, input.region, now) : null,
      digest: { store, nextWindow: () => upcomingCleanWindow(input.feed, input.region, now) },
      extraChannels: [osChannel(input.osEnabled)],
      log: (line) => logs.push(line),
      now,
    });
  } catch (err) {
    logs.push(`tidegap: channel events skipped: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    store?.close();
  }
  return logs;
}

export interface TickRunResult {
  exitCode: number;
  message: string;
}

// The default ledger and its rule live in the core, so the MCP server applies the same one.
export { defaultDbPath, defaultLedgerShown, isDefaultLedger };

/**
 * Build the tick adapters from host-supplied credentials.
 *
 * `@tidegap/core` no longer reads the environment, so the CLI (the host)
 * reads it once via `readEnvCredentials()` and injects the values here. An
 * API adapter appears exactly when its credential is present, Gemini
 * prefers GEMINI_API_KEY over GOOGLE_API_KEY, and Ollama is an explicit
 * OLLAMA_HOST opt-in.
 *
 * `claudeCode` is the claude-code adapter when the `claude` binary was
 * found. It registers as `claude-code`, and also serves `anthropic` tasks
 * when ANTHROPIC_API_KEY is not set. The receipt still records
 * `claude-code`, the provider that actually ran.
 */
export function buildAdapters(
  creds: ProviderCredentials = readEnvCredentials(),
  claudeCode: ClaudeCodeAdapter | null = null,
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
  // Ollama is local + keyless: register it only when OLLAMA_HOST is set
  // (explicit opt-in). The adapter defaults to http://localhost:11434.
  if (creds.ollamaHost) {
    out.ollama = new OllamaAdapter({ host: creds.ollamaHost });
  }
  if (claudeCode) {
    out["claude-code"] = claudeCode;
    if (!out.anthropic) out.anthropic = claudeCode;
  }
  return out;
}

/**
 * Provider key expected in the env for a given provider name. Ollama has no
 * key (it is local + keyless), so it is intentionally absent — a pending
 * Ollama task is never reported as "missing a key". `claude-code` needs no
 * key; when the tick did not find `claude`, TIDEGAP_CLAUDE_BIN is the fix.
 */
const PROVIDER_KEY: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  gemini: "GEMINI_API_KEY",
  "claude-code": "TIDEGAP_CLAUDE_BIN",
};

/**
 * The distinct providers of pending provider-call tasks in the ledger.
 * Best-effort — never throws (a broken/absent DB just yields none).
 */
function pendingProviders(dbPath: string): Set<string> {
  let store: TaskStore | undefined;
  try {
    store = new TaskStore({ dbPath });
    // A command job's summarize provider counts too: it needs its runner.
    return new Set(Object.keys(store.pendingProviderCounts()));
  } catch {
    // absent / unreadable DB — nothing to warn about.
    return new Set();
  } finally {
    store?.close();
  }
}

/**
 * True when the ledger has a `running` row: a dead tick may have left it,
 * and only a locked tick frees it, even on a machine with no LLM adapter.
 * Never throws.
 */
function hasRunningRows(dbPath: string): boolean {
  let store: TaskStore | undefined;
  try {
    store = new TaskStore({ dbPath });
    return store.list({ status: "running" }).length > 0;
  } catch {
    return false;
  } finally {
    store?.close();
  }
}

/**
 * True when the ledger has an active or paused command job. Its sweep
 * must run even on a machine with no LLM adapter: a run left `running` by
 * a tick that died is failed and followed only there. Never throws.
 */
function hasCommandJobs(dbPath: string): boolean {
  let store: TaskStore | undefined;
  try {
    store = new TaskStore({ dbPath });
    return store.listJobs({ status: ["active", "paused"] }).some((job) => job.template.runner === "command");
  } catch {
    return false;
  } finally {
    store?.close();
  }
}

/**
 * Inspect the ledger for pending provider-call tasks whose provider key
 * is missing from the environment. Returns the distinct missing keys. A
 * provider that already has an adapter (`anthropic` served by Claude Code)
 * needs no key. Best-effort — never throws.
 */
export function missingProviderKeysForPending(
  dbPath: string,
  adapters: TickAdapters = {},
  pending: ReadonlySet<string> = pendingProviders(dbPath),
): string[] {
  const missing = new Set<string>();
  for (const provider of pending) {
    const key = PROVIDER_KEY[provider];
    if (key && !process.env[key] && !(provider in adapters)) missing.add(key);
  }
  return [...missing];
}

/**
 * Ledger evidence for readiness (coherence KTD2): `last_tick_at`, the
 * `tick_runners` snapshot of the providers this tick can serve, the
 * machine's sleep counter at this tick (`last_tick_sleep`, with the tick
 * time; removed when it cannot be read) and who started the tick
 * (`last_tick_by`). Written before the no-adapter return, so a machine
 * without runners reads as `no_runner`, not `no_daemon`. Best-effort: an
 * unwritable ledger skips it.
 */
function recordTickEvidence(dbPath: string, snapshot: TickRunnersSnapshot, by: TickSource, sleepNow: SleepReading | null): void {
  let store: TaskStore | undefined;
  try {
    store = new TaskStore({ dbPath });
    store.setMeta(LAST_TICK_META_KEY, snapshot.at);
    writeTickRunners(store, snapshot);
    writeTickSleep(store, sleepNow, new Date(snapshot.at));
    store.setMeta(TICK_BY_META_KEY, by);
  } catch {
    // unreadable ledger: the tick itself reports the problem
  } finally {
    store?.close();
  }
}

/**
 * The tick's housekeeping after a pass, also on the no-adapter return (it
 * covers tasks another writer, the Python core, finished), on one ledger
 * handle, best-effort, in this order:
 * - result files (`handoff/results.ts`), before the notice markers, so a
 *   notice can name a written file; skipped while no task or event changed
 *   since a sweep that left nothing to retry;
 * - the session notice markers: one per session with a finished task it was
 *   not told about yet (`handoff/notices.ts`), and the wake markers with
 *   nothing left to wait for; only for the default ledger, whose markers
 *   they are;
 * - the delivery scripts `tidegap delivery on` copied (`delivery/scripts.ts`),
 *   replaced when they came from another CLI version; also only for the
 *   default ledger, so a tick on a test ledger never writes the home;
 * - the attachment store: a run's files go 30 days after their folder was
 *   last written; at most once an hour, so a folder goes up to an hour late.
 *
 * First it records the day of an EIA line this tick printed
 * ({@link EIA_NOTICE_META_KEY}); unwritten, the next tick prints it again.
 * A tick whose EIA forecast had the key forgets the day.
 */
function sweepHousekeeping(dbPath: string, eiaNoticeDay?: string | null): void {
  if (dbPath === ":memory:") return;
  let store: TaskStore | undefined;
  try {
    store = new TaskStore({ dbPath });
  } catch {
    // unreadable ledger: the tick reports it; the file sweeps below still run
  }
  try {
    if (store && eiaNoticeDay !== undefined) {
      try {
        if (eiaNoticeDay !== null) store.setMeta(EIA_NOTICE_META_KEY, eiaNoticeDay);
        else if (store.getMeta(EIA_NOTICE_META_KEY) !== undefined) store.deleteMeta(EIA_NOTICE_META_KEY);
      } catch {
        // the next tick prints the line again
      }
    }
    if (store) resultFileSweep(store);
    if (isDefaultLedger(dbPath)) {
      try {
        if (store) noticeSweep(store);
        wakeSweep(store);
      } catch {
        // old wake markers still go
        wakeSweep(undefined);
      }
      sweepDeliveryLocks();
      // The copies `tidegap delivery on` made follow this CLI's version.
      refreshDeliveryScripts();
    }
    sweepAttachmentStore(dbPath, store);
  } finally {
    store?.close();
  }
}

/** The attachment store's sweep, when {@link attachmentSweepDue}; every time without a ledger to record it in. */
function sweepAttachmentStore(dbPath: string, store: TaskStore | undefined): void {
  const root = attachmentsRoot(dbPath);
  if (!root) return;
  const now = new Date();
  let last: string | undefined;
  try {
    last = store?.getMeta(ATTACHMENTS_SWEPT_META_KEY);
  } catch {
    last = undefined;
  }
  if (!attachmentSweepDue(last, now)) return;
  sweepAttachments(root, now);
  try {
    store?.setMeta(ATTACHMENTS_SWEPT_META_KEY, now.toISOString());
  } catch {
    // unwritable meta: the next tick sweeps again
  }
}

/**
 * A tick that found another one running still records `last_tick_at`: a
 * job run can hold the lock for many minutes, and readiness must not read
 * that as a dead daemon. The sleep reading moves with it, or readiness
 * could not pair them and would count a later sleep as a dead daemon
 * (`sleep-gap-is-not-a-dead-daemon.md`). Best-effort.
 */
function recordBusyTick(dbPath: string, sleepNow: SleepReading | null): void {
  let store: TaskStore | undefined;
  try {
    store = new TaskStore({ dbPath });
    const at = new Date();
    store.setMeta(LAST_TICK_META_KEY, at.toISOString());
    writeTickSleep(store, sleepNow, at);
  } catch {
    // unreadable ledger: the running tick reports it
  } finally {
    store?.close();
  }
}

/** A tick lock this old belongs to a tick that died; a running tick touches it every {@link TICK_LOCK_TOUCH_MS}. */
export const TICK_LOCK_STALE_MS = 60_000;
const TICK_LOCK_TOUCH_MS = 10_000;

/**
 * Whether a Node tick runs on this ledger now: its tick lock is there and
 * was touched within {@link TICK_LOCK_STALE_MS} of `now`.
 */
export function tickRunning(dbPath: string, now: Date = new Date()): boolean {
  if (dbPath === ":memory:") return false;
  try {
    return Math.abs(now.getTime() - statSync(`${dbPath}.tick.lock`).mtimeMs) < TICK_LOCK_STALE_MS;
  } catch {
    return false;
  }
}

/** The message of a tick that found another one running. */
export const TICK_BUSY_MESSAGE = "tick: another tick is running; skipped";

/**
 * The start time of process `pid` as ISO-8601: `ps -o lstart=` read in UTC,
 * so two ticks in different time zones read the same value. Undefined when
 * `ps` cannot tell (no such process, a failed `ps`, a test run).
 */
export function processStartedAt(pid: number, exec: ProbeExec = defaultExec): string | undefined {
  const out = exec("env", ["TZ=UTC", "LC_ALL=C", "ps", "-o", "lstart=", "-p", String(pid)]);
  const line = out.status === 0 ? out.stdout?.trim().replace(/\s+/g, " ") : undefined;
  const at = line ? Date.parse(`${line} UTC`) : NaN;
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
}

/**
 * How far apart two readings of one process's start time may be. macOS
 * stores the start time; Linux `ps` adds the process's age to a boot time
 * that moves with the wall clock (an NTP step, a resume), in whole seconds.
 */
export const START_TIME_TOLERANCE_MS = 5_000;

/**
 * Whether the process a `dispatched` event's `tick` names still runs (the
 * tick lock rule). Gone (false): no process has the pid, or only another
 * user's does (no tick of this user runs there), or `ps` gives a start time
 * more than {@link START_TIME_TOLERANCE_MS} from the recorded one (the pid was
 * reused). This process's own pid under another tick id is an earlier tick
 * of this daemon, which has ended. Undefined when a live pid's start time
 * cannot be compared (none on record, or `ps` cannot read it): the caller
 * cannot tell, so a one-off row stays and a job row keeps its time rule.
 */
export function tickProcessRunning(tick: TickDetails, exec: ProbeExec = defaultExec): boolean | undefined {
  if (tick.pid <= 1 || tick.pid === process.pid) return false;
  try {
    process.kill(tick.pid, 0);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH" || code === "EPERM") return false;
  }
  const recorded = Date.parse(tick.started_at ?? "");
  if (!Number.isFinite(recorded)) return undefined;
  const startedAt = processStartedAt(tick.pid, exec);
  if (startedAt === undefined) return undefined;
  return Math.abs(Date.parse(startedAt) - recorded) <= START_TIME_TOLERANCE_MS;
}

/**
 * This process's start time in the form {@link processStartedAt} reads it
 * from `ps` (UTC, whole seconds), without a child process: the wall clock
 * Node read when this process started (`performance.timeOrigin`). Not the
 * clock minus `process.uptime()`: the uptime clock stops while the machine
 * sleeps, so after a sleep that start time would be late by the sleep, and
 * another tick would take this live tick's rows for a dead one's. It lands
 * within {@link START_TIME_TOLERANCE_MS} of what `ps` reports for this pid.
 */
export function ownStartedAt(originMs: number = performance.timeOrigin): string {
  return new Date(Math.floor(originMs / 1000) * 1000).toISOString();
}

/** The details of a locked tick of this process: a new id, the pid and the process start time. */
function lockedTick(exec: ProbeExec | undefined): LockedTick {
  return {
    tick: { id: randomUUID(), pid: process.pid, started_at: ownStartedAt() },
    isRunning: (tick) => tickProcessRunning(tick, exec),
  };
}

/**
 * What a forced daemon exit must close for the tick in flight (KTD2): it
 * settles the rows the tick's scheduler holds in `running`, each by what it
 * was doing (`Scheduler.failHeldRuns`), and releases the tick lock, which
 * `process.exit` would leave for {@link TICK_LOCK_STALE_MS}. Returns how many
 * rows it failed. Set while a locked tick runs; synchronous, like the ledger
 * store.
 */
let tickInFlight: (() => number) | undefined;

/**
 * One tick under `<ledger>.tick.lock`: the launchd tick and a manual
 * `tidegap tick` would otherwise both send the daily summary and the same
 * alerts. A second tick exits 0 at once with {@link TICK_BUSY_MESSAGE}. The
 * lock is the env and secrets files' lock (`tryFileLock`): a stale one,
 * left by a crashed tick, is taken over.
 */
export async function runTickOnce(
  opts: TickCommandOptions = {},
): Promise<TickRunResult> {
  const dbPath = opts.db ?? defaultDbPath();
  if (dbPath === ":memory:") return tickBody(opts, dbPath);
  let lock: FileLock | undefined;
  try {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    lock = tryFileLock(`${dbPath}.tick`, TICK_LOCK_STALE_MS);
  } catch {
    // An unwritable ledger folder: run without the lock; the tick reports the ledger problem.
    return tickBody(opts, dbPath);
  }
  if (!lock) {
    recordBusyTick(dbPath, opts.sleepNow !== undefined ? opts.sleepNow : readSleep());
    return { exitCode: 0, message: TICK_BUSY_MESSAGE };
  }
  const held = lock;
  const touch = setInterval(() => held.touch(), TICK_LOCK_TOUCH_MS);
  touch.unref();
  const running: TickRun = { lockedTick: lockedTick(opts.exec) };
  tickInFlight = () => {
    try {
      return running.scheduler?.failHeldRuns().length ?? 0;
    } finally {
      held.release();
    }
  };
  try {
    return await tickBody(opts, dbPath, running);
  } finally {
    tickInFlight = undefined;
    clearInterval(touch);
    held.release();
  }
}

/** What a locked tick shares with its body: the tick's details, and the scheduler once it is built. */
interface TickRun {
  scheduler?: Scheduler;
  lockedTick?: LockedTick;
}

async function tickBody(opts: TickCommandOptions, dbPath: string, running: TickRun = {}): Promise<TickRunResult> {
  // Sync the standardized secrets file into the environment on every tick,
  // so a `--daemon` drops a removed key and picks up a changed one — covers
  // launchd (bare env), systemd, and manual cron uniformly. Explicit env
  // always wins.
  loadEnvFileIntoProcess(opts.envFile);

  // The CLI is the HOST: it reads its environment here, once (after the
  // secrets file has been folded in), and injects the values into the
  // environment-pure core library.
  const env = readEnvCredentials();
  // The pending providers before this tick dispatches anything, read once on first use.
  let pendingBefore: Set<string> | undefined;
  const pendingNow = () => (pendingBefore ??= pendingProviders(dbPath));
  let needsClaude = false;
  const claudeBin = await findClaudeBinary(
    env,
    () => {
      const pending = pendingNow();
      needsClaude = pending.has("claude-code") || (!env.anthropicApiKey && pending.has("anthropic"));
      return needsClaude;
    },
    opts.claudeLookup,
  );
  // The macOS login-shell lookup runs only when a pending task needs
  // Claude Code; when it did not run, "no claude" is unknown, not missing.
  const lookupPlatform = opts.claudeLookup?.platform ?? osPlatform();
  const claudeLookup =
    !claudeBin && !env.claudeCodeDisabled && lookupPlatform === "darwin" && !needsClaude ? "skipped" : "done";
  const budget = claudeMaxBudget(env.claudeCodeMaxBudgetUsd);
  const toolSet = claudeTools(env.claudeTools);
  const resumeBudget = claudeResumeMaxBudget(env.claudeCodeResumeMaxBudgetUsd);
  const resume = resumeSettings({
    resume: env.resume,
    maxTokens: env.resumeMaxTokens,
    claudeConfigDir: env.claudeConfigDir,
  });
  const claudeCode = claudeBin
    ? new ClaudeCodeAdapter({
        binaryPath: claudeBin,
        env: claudeChildEnv(),
        maxBudgetUsd: budget.usd,
        resumeMaxBudgetUsd: resumeBudget.usd,
        resume,
        defaultTools: toolSet.tools,
        resetTarget: limitResolver(opts),
      })
    : null;
  const adapters = buildAdapters(env, claudeCode);
  const llmAdapterCount = Object.keys(adapters).length;
  // The scheduler is built below; the command adapter reads job rows through it.
  let ledgerOf: () => TaskStore | undefined = () => undefined;
  adapters.command = new CommandAdapter({
    adapters,
    jobRunner: (jobId) => ledgerOf()?.getJob(jobId)?.template.runner,
    jobTitle: (jobId) => {
      const title = ledgerOf()?.getJob(jobId)?.title;
      return title === undefined ? undefined : stripControlChars(title).trim() || undefined;
    },
    noticeLanguage: () => loadNoticeLanguage(opts.budgetConfig).language,
    attachmentsRoot: attachmentsRoot(dbPath),
    readSecrets: (names) => readJobSecrets(names, opts.jobSecretsFile ?? jobSecretsPath()),
    // The bot token as the env file holds it now, and as the process env holds it (it can be older).
    channelSecrets: () =>
      channelScrubValues(opts.secretsFile ?? channelSecretsPath(), [
        envFileTelegramToken(opts.envFile),
        ...TELEGRAM_TOKEN_KEYS.map((key) => process.env[key]),
      ]),
  });
  const runners: TickRunnersSnapshot = { at: new Date().toISOString(), providers: Object.keys(adapters).sort(), claude_lookup: claudeLookup };
  const tickStart = Date.now();
  const sleepNow = opts.sleepNow !== undefined ? opts.sleepNow : readSleep();
  recordTickEvidence(dbPath, runners, opts.startedBy ?? tickStartedBy(process.env, opts.daemon), sleepNow);
  const region = currentRegion({ flag: opts.region, env: env.defaultRegion, configPath: opts.budgetConfig }).region;
  const { feed, eiaNoticeDay } = tickFeed(env.grid, dbPath, region);
  const emit = (results: readonly TickResultEntry[]) =>
    emitTickEvents({
      dbPath,
      opts,
      runners,
      results,
      osEnabled: opts.notify !== false && !env.noNotify && !notifyDisabledInConfig(opts.budgetConfig),
      feed,
      region,
    });
  if (llmAdapterCount === 0 && !pendingNow().has("command") && !hasCommandJobs(dbPath) && !hasRunningRows(dbPath)) {
    // Loud warning when pending provider tasks exist but no adapter is
    // configured (no ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY /
    // OLLAMA_HOST).
    const missing = missingProviderKeysForPending(dbPath, {}, pendingNow());
    const detail =
      missing.length > 0
        ? `; pending tasks need ${missing.join(" / ")} — set them in ~/.config/tidegap/env`
        : "";
    const warnings = await emit([]);
    sweepHousekeeping(dbPath, eiaNoticeDay());
    return {
      exitCode: 0,
      message:
        `tick: no adapters configured (set ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY, or OLLAMA_HOST for local, ` +
        `or install Claude Code (\`claude\` on PATH, or TIDEGAP_CLAUDE_BIN)); nothing to dispatch${detail}` +
        warnings.map((w) => `\n${w}`).join(""),
    };
  }
  // Even with some keys present, warn about pending tasks needing a key
  // we do not have (e.g. OpenAI tasks queued but only ANTHROPIC set).
  const missingForPending = missingProviderKeysForPending(dbPath, adapters, pendingNow());
  // Aggregate carbon-budget alerts (ROADMAP item 4): read the local budget
  // config (env wins over ~/.tidegap/config) and log any crossing prominently.
  // Core no longer reads the environment, so the two TIDEGAP_CARBON_BUDGET_*
  // variables are read here and passed in — same precedence as before.
  const carbonBudget = loadCarbonBudgetConfig({
    path: opts.budgetConfig,
    env: env.carbonBudget,
  });
  const firedAlerts: CarbonAlert[] = [];
  const quotaConfig = loadQuotaResetConfig(
    opts.budgetConfig !== undefined ? { path: opts.budgetConfig } : {},
  );
  const scheduler = new Scheduler({
    dbPath,
    actor: "tick",
    // A quota_reset series rolls to the label's next reset (ui v2).
    quotaConfig: () => quotaConfig,
    defaultRegion: region,
    // Same feed the MCP server uses, so the receipt's dispatch-time
    // intensity comes from the region's live feed (mock only as fallback).
    feed,
    // Stored on each `dispatched` event: the job sweep counts a run's age on awake time.
    sleepCounter: () => sleepNow,
    runLimits: () => loadRunLimitSettings(opts.budgetConfig !== undefined ? { path: opts.budgetConfig } : {}),
    ...(running.lockedTick ? { lockedTick: running.lockedTick } : {}),
    ...(carbonBudget
      ? {
          carbonBudget,
          onCarbonAlert: (a: CarbonAlert) => {
            firedAlerts.push(a);
          },
        }
      : {}),
  });
  ledgerOf = () => scheduler.ledger();
  running.scheduler = scheduler;
  try {
    // Shared pre-tick step (same as the OpenClaw loop): record last_tick_at,
    // run the job sweep, and re-resolve quota_reset tasks whose weekly reset
    // already passed, so they are rescheduled through the window picker, not
    // dispatched late.
    const preTick = await prepareTick(scheduler, { quotaConfig, sleepNow });
    // With no LLM adapter at all (a machine kept for command jobs), a due
    // prompt row waits for a host that can run it instead of failing. With
    // some keys, a row for a missing provider still fails loudly.
    const result = await scheduler.tick(adapters, { holdUnserved: llmAdapterCount === 0, signal: opts.signal });
    // KTD2: a job whose occurrence finished in this tick gets its successor
    // now. A long tick reads the sleep counter again, so sleep during this
    // tick does not age another process's run.
    const sleepAfter = opts.sleepNow !== undefined || Date.now() - tickStart < 60_000 ? sleepNow : readSleep();
    const postTick = (await sweepJobs(scheduler, new Date(), { sleepNow: sleepAfter })).messages;
    const channelWarnings = await emit(result.results);
    sweepHousekeeping(dbPath, eiaNoticeDay());
    let msg = `tick: ${result.inspected} inspected, ${result.dispatched} dispatched, ${result.failed} failed`;
    if (result.deferred > 0) {
      const first = Math.min(
        ...result.results.filter((e) => e.status === "deferred" && e.retryAt).map((e) => Date.parse(e.retryAt!)),
      );
      msg += `, ${result.deferred} deferred until ${clockLabel(new Date(first), new Date())}`;
    }
    if (result.retrying > 0) {
      const next = Math.min(...result.results.filter((e) => e.status === "retrying" && e.retryAt).map((e) => Date.parse(e.retryAt!)));
      msg += `, ${result.retrying} to retry from ${clockLabel(new Date(next), new Date())}`;
    }
    for (const line of [...preTick, ...postTick]) msg += `\n${line}`;
    if (claudeCode && budget.warning) msg += `\n${budget.warning}`;
    if (claudeCode && toolSet.warning) msg += `\n${toolSet.warning}`;
    if (claudeCode && resumeBudget.warning) msg += `\n${resumeBudget.warning}`;
    if (claudeCode && resume.warning) msg += `\n${resume.warning}`;
    for (const a of firedAlerts) {
      msg +=
        `\n!! CARBON BUDGET ALERT: ${a.windowKind} carbon budget crossed — ` +
        `${a.actualG} gCO2e used this window vs ${a.thresholdG} g threshold ` +
        `(crossed by task ${a.taskIdThatCrossed}). ` +
        `Window started ${a.windowStart}.`;
    }
    for (const w of channelWarnings) msg += `\n${w}`;
    if (missingForPending.length > 0) {
      msg +=
        `\n!! WARNING: pending tasks need ${missingForPending.join(" / ")} ` +
        `but that key is not set — those tasks cannot dispatch. ` +
        `Add it to ~/.config/tidegap/env.`;
    }
    return { exitCode: result.failed > 0 ? 1 : 0, message: msg };
  } finally {
    scheduler.shutdown();
  }
}

const TICK_LOGS = ["tick.log", "ui-tick.log"] as const;

export async function runTick(opts: TickCommandOptions = {}): Promise<number> {
  if (opts.daemon) {
    const interval = Math.max(1, opts.interval ?? 60);
    // Each line in the daemon's log starts with its UTC time; launchd and systemd add none.
    installLogStamps();
    // SIGINT or SIGTERM: the tick dispatches no further row (a running
    // command is stopped by the runner's own handler), and the sleep wakes.
    // A later one, at least FORCED_STOP_GAP_MS after the first, ends the
    // process at once (KD1): the rows the tick holds settle by phase (a
    // provider call or a Batch submit fails, a Batch poll goes back to
    // `submitted`), the lock is released, and the exit listeners of the
    // runner and the claude-code adapter send SIGKILL to every group the
    // tick started.
    const stop = new AbortController();
    const exit = opts.exit ?? ((code: number) => process.exit(code));
    let firstStopAt: number | undefined;
    const onSignal = (signal: NodeJS.Signals) => {
      if (firstStopAt === undefined) {
        firstStopAt = Date.now();
        stop.abort();
        return;
      }
      if (Date.now() - firstStopAt < FORCED_STOP_GAP_MS) return;
      let failed = 0;
      try {
        failed = tickInFlight?.() ?? 0;
      } finally {
        // eslint-disable-next-line no-console
        console.error(
          `[tidegap] tick daemon: second ${signal}, exiting now` +
            (failed > 0 ? `; ${failed} run(s) in flight failed as interrupted` : ""),
        );
        exit(128 + osConstants.signals[signal]);
      }
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    // After the listeners: a stop that follows this line at once ends the daemon with exit 0.
    // eslint-disable-next-line no-console
    console.log(`[tidegap] tick daemon: every ${interval}s, db=${opts.db ?? defaultDbPath()}`);
    try {
      while (!stop.signal.aborted) {
        rotateOwnLog(TICK_LOGS);
        const result = await runTickOnce({ ...opts, signal: stop.signal });
        // eslint-disable-next-line no-console
        console.log(result.message);
        await delay(interval * 1000, undefined, { signal: stop.signal }).catch(() => undefined);
      }
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      removeLogStamps();
    }
    return 0;
  }
  // Kept until the process exits, so an error the CLI prints after a throw is stamped too.
  if (stampsOnceLog(process.env, process.stdout.isTTY)) installLogStamps();
  rotateOwnLog(TICK_LOGS);
  const result = await runTickOnce(opts);
  // eslint-disable-next-line no-console
  console.log(result.message);
  return result.exitCode;
}
