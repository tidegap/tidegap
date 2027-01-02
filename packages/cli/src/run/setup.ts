/**
 * The setup of one pass: what a tick reads again before it starts work, the
 * environment, the settings, the runners and the grid feed. A live run keeps
 * the setup it started with. Reads only, besides the evidence of the tick
 * ({@link recordTickEvidence}).
 */

import {
  AnthropicAdapter,
  buildDefaultGridFeed,
  carbonBudgetConfigPath,
  GeminiAdapter,
  LAST_PASS_META_KEY,
  LAST_TICK_META_KEY,
  loadCarbonBudgetConfig,
  loadNoticeLanguage,
  loadQuotaResetConfig,
  OllamaAdapter,
  OpenAIAdapter,
  parseKeyValues,
  regionDataSource,
  RunRegisterError,
  stripControlChars,
  TaskStore,
  TICK_BY_META_KEY,
  writeTickRunners,
  writeTickSleep,
  type CarbonBudgetConfig,
  type GridFeed,
  type GridFeedCredentials,
  type QuotaResetConfig,
  type SleepReading,
  type TickAdapters,
  type TickRunnersSnapshot,
} from "@tidegap/core";
import { EIA_NO_KEY_WARNING } from "@tidegap/core/grid";
import { existsSync, readFileSync } from "node:fs";
import { platform as osPlatform } from "node:os";

import { channelScrubValues, channelSecretsPath } from "../channels/secrets.js";
import {
  claudeChildEnv,
  claudeMaxBudget,
  claudeResumeMaxBudget,
  claudeTools,
  findClaudeBinary,
} from "../claude-code.js";
import { envFileTelegramToken, loadEnvFileIntoProcess, TELEGRAM_TOKEN_KEYS } from "../commands/env-file.js";
import type { TickCommandOptions, TickSource } from "../commands/tick.js";
import { readEnvCredentials, readUsageEnv, type ProviderCredentials } from "../env.js";
import { attachmentsRoot } from "../jobs/attachments.js";
import { jobSecretsPath, readJobSecrets } from "../jobs/secrets.js";
import { readSleep } from "../platform/sleep.js";
import { ClaudeCodeAdapter, type LimitReset } from "../providers/claude-code.js";
import { CommandAdapter } from "../providers/command.js";
import { currentRegion } from "../region.js";
import { resumeSettings } from "../session/plan.js";
import { hostResetTarget } from "../usage/index.js";

/** The runners of a pass, and the settings they were built from. */
interface PassRunners {
  /** The settings as one string, compared only; it holds keys, so it is never printed or stored. */
  builtFrom: string;
  adapters: TickAdapters;
  /** Adapters that serve a prompt: every one but `command`. */
  llmCount: number;
  /** Reads the ledger of the scheduler in use; the command adapter reads job rows through it. */
  ledger: { of: () => TaskStore | undefined };
}

/** What one pass works with. */
export interface PassSetup {
  runners: PassRunners;
  /** The providers this pass can serve (the `tick_runners` snapshot). */
  snapshot: TickRunnersSnapshot;
  /** True when nothing here can run or has to be ended: no LLM adapter, no command work, no unfinished run. */
  idle: boolean;
  /** The keys that pending tasks need and the environment does not have. */
  missingKeys: string[];
  /** One line per Claude Code setting that could not be read, when `claude` was found. */
  claudeWarnings: string[];
  region: string;
  feed: GridFeed;
  /** What the feed was built from, compared only: it holds keys. */
  feedFrom: string;
  /** See {@link TickFeed}. */
  eiaNoticeDay: TickFeed["eiaNoticeDay"];
  /** OS toasts on (`--no-notify`, `TIDEGAP_NO_NOTIFY`, `TIDEGAP_NOTIFY=0` turn them off). */
  osEnabled: boolean;
  carbonBudget: CarbonBudgetConfig | undefined;
  quotaConfig: QuotaResetConfig;
  /** The sleep counter for a job sweep now: read again when the pass is over a minute old. */
  sleepNow: () => SleepReading | null;
}

/**
 * Read everything a pass needs. `before` is the setup of the process's last
 * pass: its adapters are kept while the settings they were built from are
 * the same, and its feed for the same UTC day too. `evidence` false leaves
 * the evidence of the tick as it is.
 */
export async function setUpPass(
  opts: TickCommandOptions,
  dbPath: string,
  startedBy: TickSource,
  { before, evidence = true }: { before?: PassSetup; evidence?: boolean } = {},
): Promise<PassSetup> {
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
  const builtFrom = JSON.stringify([env, claudeBin, claudeChildEnv(), budget.usd, resumeBudget.usd, resume, toolSet.tools]);
  const runners =
    before?.runners.builtFrom === builtFrom
      ? before.runners
      : passRunners(opts, dbPath, env, builtFrom, () =>
          claudeBin
            ? new ClaudeCodeAdapter({
                binaryPath: claudeBin,
                env: claudeChildEnv(),
                maxBudgetUsd: budget.usd,
                resumeMaxBudgetUsd: resumeBudget.usd,
                resume,
                defaultTools: toolSet.tools,
                resetTarget: limitResolver(opts),
              })
            : null,
        );
  const { adapters, llmCount } = runners;
  const snapshot: TickRunnersSnapshot = { at: new Date().toISOString(), providers: Object.keys(adapters).sort(), claude_lookup: claudeLookup };
  const start = Date.now();
  const sleepNow = opts.sleepNow !== undefined ? opts.sleepNow : readSleep();
  const idle = llmCount === 0 && !pendingNow().has("command") && !hasCommandJobs(dbPath) && !hasUnfinishedRuns(dbPath);
  if (evidence) recordTickEvidence(dbPath, snapshot, startedBy, sleepNow, idle);
  const region = currentRegion({ flag: opts.region, env: env.defaultRegion, configPath: opts.budgetConfig }).region;
  // A new feed each UTC day: it says once a day that a key is missing.
  const feedFrom = JSON.stringify([env.grid, region, snapshot.at.slice(0, 10)]);
  const { feed, eiaNoticeDay } = before?.feedFrom === feedFrom ? before : tickFeed(env.grid, dbPath, region);
  return {
    runners,
    snapshot,
    idle,
    // Even with some keys present: OpenAI tasks queued but only ANTHROPIC set.
    missingKeys: missingProviderKeysForPending(dbPath, adapters, pendingNow()),
    claudeWarnings: claudeBin ? [budget, toolSet, resumeBudget, resume].flatMap((s) => s.warning ?? []) : [],
    region,
    feed,
    feedFrom,
    eiaNoticeDay,
    osEnabled: opts.notify !== false && !env.noNotify && !notifyDisabledInConfig(opts.budgetConfig),
    // The environment wins over ~/.tidegap/config. Core does not read the
    // environment, so the two TIDEGAP_CARBON_BUDGET_* variables are passed in.
    carbonBudget: loadCarbonBudgetConfig({ path: opts.budgetConfig, env: env.carbonBudget }),
    quotaConfig: loadQuotaResetConfig(opts.budgetConfig !== undefined ? { path: opts.budgetConfig } : {}),
    sleepNow: () => (opts.sleepNow !== undefined || Date.now() - start < 60_000 ? sleepNow : readSleep()),
  };
}

/** Build the runners of a pass: the LLM adapters and the command adapter. */
function passRunners(
  opts: TickCommandOptions,
  dbPath: string,
  env: ProviderCredentials,
  builtFrom: string,
  claudeCode: () => ClaudeCodeAdapter | null,
): PassRunners {
  const adapters = buildAdapters(env, claudeCode());
  const llmCount = Object.keys(adapters).length;
  const ledger: PassRunners["ledger"] = { of: () => undefined };
  adapters.command = new CommandAdapter({
    adapters,
    jobRunner: (jobId) => ledger.of()?.getJob(jobId)?.template.runner,
    jobTitle: (jobId) => {
      const title = ledger.of()?.getJob(jobId)?.title;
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
  return { builtFrom, adapters, llmCount, ledger };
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
 * True when the ledger has a `running` row, or a closure row (no body) that
 * is `queued` or `scheduled`, or a run that has not stopped: a dead tick may
 * have left the first and the last, the second's owner process may be gone,
 * and only a locked tick ends any of them, even on a machine with no LLM
 * adapter. Never throws.
 */
function hasUnfinishedRuns(dbPath: string): boolean {
  let store: TaskStore | undefined;
  try {
    store = new TaskStore({ dbPath });
    return store.list({ runningOrClosure: true, limit: 1 }).length > 0 || store.runRegister().size > 0;
  } catch (err) {
    // A tick says that the register cannot be read.
    return err instanceof RunRegisterError;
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
 * without runners reads as `no_runner`, not `no_daemon`. An `idle` tick has
 * nothing to start and makes no pass, so it writes `last_pass_at` here.
 * Best-effort: an unwritable ledger skips it.
 */
function recordTickEvidence(dbPath: string, snapshot: TickRunnersSnapshot, by: TickSource, sleepNow: SleepReading | null, idle: boolean): void {
  let store: TaskStore | undefined;
  try {
    store = new TaskStore({ dbPath });
    store.setMetas({ [LAST_TICK_META_KEY]: snapshot.at, [TICK_BY_META_KEY]: by, ...(idle ? { [LAST_PASS_META_KEY]: snapshot.at } : {}) });
    writeTickRunners(store, snapshot);
    writeTickSleep(store, sleepNow, new Date(snapshot.at));
  } catch {
    // unreadable ledger: the tick itself reports the problem
  } finally {
    store?.close();
  }
}
