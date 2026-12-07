/**
 * The `tidegap` CLI's environment boundary.
 *
 * `@tidegap/core` is an environment-pure library: it reads no environment
 * variables and takes every credential as an explicit argument. The CLI is a
 * HOST, so reading the environment is its job — and this module is the single
 * place it happens. Every variable is read BY NAME into a closed shape; the
 * whole `process` environment object is never bound to a local or handed to
 * core.
 *
 * Behaviour is unchanged from before core became environment-pure: the same
 * variables, the same precedence (GEMINI_API_KEY before GOOGLE_API_KEY).
 *
 * The Tidegap variables are named `TIDEGAP_*`. 0.19 removed the 0.17 `EBB_*`
 * fallback: a left-over `EBB_*` variable (or `EBB_*` key in
 * `~/.tidegap/config`) is never used, and the process prints one stderr line
 * naming every such name and its new name.
 *
 * See also: `packages/mcp-server/src/env.ts` (the MCP server's copy of this
 * boundary) and `packages/openclaw-plugin` — which has NO environment
 * boundary at all, taking everything from OpenClaw plugin config so its
 * published bundle contains zero environment reads.
 */

import { existsSync, readFileSync } from "node:fs";
import {
  carbonBudgetConfigPath,
  isLoopbackApiBase,
  parseKeyValues,
  TELEGRAM_API_BASE,
  type CarbonBudgetEnv,
  type GridFeedCredentials,
} from "@tidegap/core";

import { openable, type GuardOptions } from "./providers/macos-privacy.js";
import type { UsageEnv } from "./usage/types.js";

/** Provider credentials the CLI forwards to `@tidegap/core`'s adapters. */
export interface ProviderCredentials {
  /** `ANTHROPIC_API_KEY` */
  anthropicApiKey?: string;
  /** `OPENAI_API_KEY` */
  openaiApiKey?: string;
  /** `GEMINI_API_KEY`, else `GOOGLE_API_KEY` */
  geminiApiKey?: string;
  /** `OLLAMA_HOST` (opt-in: unset means "do not register the Ollama adapter") */
  ollamaHost?: string;
}

export interface EnvCredentials extends ProviderCredentials {
  /** Grid-feed credentials for `buildDefaultGridFeed`. */
  grid: GridFeedCredentials;
  /** Aggregate carbon-budget overrides for `loadCarbonBudgetConfig`. */
  carbonBudget: CarbonBudgetEnv;
  /** `TIDEGAP_BINARY`: launcher override for `tidegap install`. */
  binary?: string;
  /** `TIDEGAP_NO_NOTIFY=1` (or true/yes/on): `tidegap tick` posts no OS notification. */
  noNotify: boolean;
  /** `TIDEGAP_VERBOSE=1`: one-off commands print the feed warnings the daemon logs. */
  verbose: boolean;
  /** `TIDEGAP_DEFAULT_MODEL`: Anthropic model for tasks queued without one (`tidegap ui` quick add). */
  defaultModel?: string;
  /** `TIDEGAP_CLAUDE_BIN`: explicit path of the `claude` binary for the claude-code adapter. */
  claudeBin?: string;
  /** `TIDEGAP_CLAUDE_CODE=0` (or false/off/no): `tidegap tick` does not look for Claude Code. */
  claudeCodeDisabled: boolean;
  /** `TIDEGAP_CLAUDE_CODE_MAX_BUDGET_USD`, unparsed: the claude-code `--max-budget-usd` cap. */
  claudeCodeMaxBudgetUsd?: string;
  /** `TIDEGAP_CLAUDE_TOOLS`, untrimmed: the default claude-code tool set ("" = none). */
  claudeTools?: string;
  /** `TIDEGAP_CLAUDE_CODE_RESUME_MAX_BUDGET_USD`, unparsed: the cap of a run that resumes a session. */
  claudeCodeResumeMaxBudgetUsd?: string;
  /** `TIDEGAP_RESUME`: `off` runs every task fresh. */
  resume?: string;
  /** `TIDEGAP_RESUME_MAX_TOKENS`, unparsed: the context cap of a resumed run. */
  resumeMaxTokens?: string;
  /** `CLAUDE_CONFIG_DIR`: where Claude Code keeps its sessions. */
  claudeConfigDir?: string;
  /** `TIDEGAP_DEFAULT_REGION`: the region override above the stored setting (region plan KTD2). */
  defaultRegion?: string;
}

/**
 * True under a test runner. A test that reaches a real side effect (an OS
 * notification, a lookup of the developer's own `claude`) without injecting
 * it must not run it.
 */
export function underTest(): boolean {
  return process.env.VITEST !== undefined || process.env.NODE_ENV === "test";
}

/** Trim and collapse an empty string to `undefined`. */
function val(raw: string | undefined): string | undefined {
  const v = raw?.trim();
  return v ? v : undefined;
}

/** Receives the one line about left-over `EBB_*` names. */
export type NoticeWriter = (line: string) => void;

let noticeReported = false;

/** Default writer: stderr, once per process. */
const writeOnce: NoticeWriter = (line) => {
  if (noticeReported) return;
  noticeReported = true;
  process.stderr.write(`${line}\n`);
};

/** The `TIDEGAP_<NAME>` suffixes whose 0.17 `EBB_<NAME>` twin is reported when left over. */
const RENAMED = ["ELECTRICITY_MAPS_API_KEY", "EIA_API_KEY", "ENTSOE_SECURITY_TOKEN", "CARBON_BUDGET_G", "CARBON_BUDGET_WINDOW", "BINARY", "NO_NOTIFY", "DEFAULT_MODEL"] as const;

/**
 * The 0.17 names that are set but no longer read: an `EBB_<NAME>` variable
 * whose `TIDEGAP_<NAME>` twin is unset, and every `EBB_*` key in
 * `~/.tidegap/config`. Values are never read.
 */
function leftOverNames(guard: GuardOptions | undefined): string[] {
  const out: string[] = [];
  for (const name of RENAMED) {
    if (val(process.env[`EBB_${name}`]) !== undefined && val(process.env[`TIDEGAP_${name}`]) === undefined) {
      out.push(`EBB_${name}`);
    }
  }
  try {
    const path = carbonBudgetConfigPath();
    if (openable(path, guard) && existsSync(path)) {
      for (const key of Object.keys(parseKeyValues(readFileSync(path, "utf8")))) {
        if (key.startsWith("EBB_") && !out.includes(key)) out.push(key);
      }
    }
  } catch {
    // An unreadable config is the loaders' concern, not this notice's.
  }
  return out;
}

/** One line naming every left-over `EBB_*` name and its new name. */
function reportLeftOverNames(write: NoticeWriter, guard: GuardOptions | undefined): void {
  const names = leftOverNames(guard);
  if (names.length === 0) return;
  const renames = names.map((n) => `${n} -> TIDEGAP_${n.slice(4)}`).join(", ");
  write(`tidegap: EBB_* names are no longer read (removed in 0.19); rename ${renames}.`);
}

/**
 * Snapshot every environment variable the CLI recognizes, by name.
 * Call this at an entry point and pass the result down — never re-read the
 * environment deeper in the call tree. Left-over `EBB_*` names go to `write`
 * (default: one stderr line per process). With `guard` (the page server), a
 * `~/.tidegap/config` in or linked into a folder macOS guards is not read
 * for that notice.
 */
export function readEnvCredentials(write: NoticeWriter = writeOnce, guard?: GuardOptions): EnvCredentials {
  const out: EnvCredentials = {
    anthropicApiKey: val(process.env.ANTHROPIC_API_KEY),
    openaiApiKey: val(process.env.OPENAI_API_KEY),
    geminiApiKey: val(process.env.GEMINI_API_KEY) ?? val(process.env.GOOGLE_API_KEY),
    ollamaHost: val(process.env.OLLAMA_HOST),
    grid: {
      electricityMapsApiKey: val(process.env.TIDEGAP_ELECTRICITY_MAPS_API_KEY),
      eiaApiKey: val(process.env.TIDEGAP_EIA_API_KEY),
      entsoeSecurityToken: val(process.env.TIDEGAP_ENTSOE_SECURITY_TOKEN),
      wattTimeUsername: val(process.env.WATTTIME_USERNAME),
      wattTimePassword: val(process.env.WATTTIME_PASSWORD),
    },
    carbonBudget: {
      TIDEGAP_CARBON_BUDGET_G: process.env.TIDEGAP_CARBON_BUDGET_G,
      TIDEGAP_CARBON_BUDGET_WINDOW: process.env.TIDEGAP_CARBON_BUDGET_WINDOW,
    },
    binary: val(process.env.TIDEGAP_BINARY),
    noNotify: /^(1|true|yes|on)$/i.test(val(process.env.TIDEGAP_NO_NOTIFY) ?? ""),
    verbose: val(process.env.TIDEGAP_VERBOSE) === "1",
    defaultModel: val(process.env.TIDEGAP_DEFAULT_MODEL),
    claudeBin: val(process.env.TIDEGAP_CLAUDE_BIN),
    claudeCodeDisabled: /^(0|false|off|no)$/i.test(val(process.env.TIDEGAP_CLAUDE_CODE) ?? ""),
    claudeCodeMaxBudgetUsd: val(process.env.TIDEGAP_CLAUDE_CODE_MAX_BUDGET_USD),
    // Not `val()`: an empty value means "no tools", not "unset".
    claudeTools: process.env.TIDEGAP_CLAUDE_TOOLS,
    claudeCodeResumeMaxBudgetUsd: val(process.env.TIDEGAP_CLAUDE_CODE_RESUME_MAX_BUDGET_USD),
    resume: val(process.env.TIDEGAP_RESUME),
    resumeMaxTokens: val(process.env.TIDEGAP_RESUME_MAX_TOKENS),
    claudeConfigDir: val(process.env.CLAUDE_CONFIG_DIR),
    defaultRegion: val(process.env.TIDEGAP_DEFAULT_REGION),
  };
  reportLeftOverNames(write, guard);
  return out;
}

/**
 * The usage settings and Claude Code location variables, by name (KTD2,
 * D1-D2): `TIDEGAP_USAGE`, `TIDEGAP_USAGE_OAUTH`, `CLAUDE_CONFIG_DIR`,
 * `CLAUDE_SECURESTORAGE_CONFIG_DIR` (defined-but-empty is meaningful),
 * `USER` (the Keychain account) and `CODEX_HOME` (the Codex logs).
 */
export function readUsageEnv(): UsageEnv {
  return {
    usage: val(process.env.TIDEGAP_USAGE),
    oauth: val(process.env.TIDEGAP_USAGE_OAUTH),
    claudeConfigDir: val(process.env.CLAUDE_CONFIG_DIR),
    claudeSecureStorageConfigDir: process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR,
    user: val(process.env.USER),
    codexHome: val(process.env.CODEX_HOME),
  };
}

/** The Telegram channel's settings (coherence KTD13). */
export interface TelegramEnv {
  /** `TIDEGAP_TELEGRAM_BOT_TOKEN`, else `TELEGRAM_BOT_TOKEN`. */
  token?: string;
  /** `TIDEGAP_TELEGRAM_API_BASE` when it is a loopback `http://` URL, else the public Bot API. */
  apiBase: string;
  /** True when `TIDEGAP_TELEGRAM_API_BASE` was set but not loopback, and was ignored. */
  apiBaseRejected: boolean;
  /**
   * `TIDEGAP_TELEGRAM_PAIR_TIMEOUT_MS` (1 000 to 600 000), only while the API base is the loopback test double:
   * QA and the pictures reach the end of pairing without waiting 10 minutes. Never set against the real Bot API.
   */
  pairTimeoutMs?: number;
}

/**
 * The Telegram bot token and API base, by name. The API base override is
 * honoured only on loopback (tests and QA), so a misconfigured value
 * cannot send the token to another host.
 */
export function readTelegramEnv(): TelegramEnv {
  const token = val(process.env.TIDEGAP_TELEGRAM_BOT_TOKEN) ?? val(process.env.TELEGRAM_BOT_TOKEN);
  const base = val(process.env.TIDEGAP_TELEGRAM_API_BASE);
  const ok = base !== undefined && isLoopbackApiBase(base);
  const pairMs = Number(val(process.env.TIDEGAP_TELEGRAM_PAIR_TIMEOUT_MS));
  const pairTimeoutMs = ok && Number.isInteger(pairMs) && pairMs >= 1_000 && pairMs <= 600_000 ? pairMs : undefined;
  return { token, apiBase: ok ? base : TELEGRAM_API_BASE, apiBaseRejected: base !== undefined && !ok, ...(pairTimeoutMs ? { pairTimeoutMs } : {}) };
}

/** Host settings of the channel drivers (all-channels plan KTD8, KTD16). */
export interface ChannelDriverEnv {
  /** `TIDEGAP_PUSHOVER_API_BASE` when it is a loopback `http://` URL (tests and QA), else undefined: the public API. */
  pushoverApiBase?: string;
  /** True when `TIDEGAP_PUSHOVER_API_BASE` was set but not loopback, and was ignored. */
  pushoverApiBaseRejected: boolean;
  /** `TIDEGAP_SHORTCUTS_BIN` (tests and QA point it at a fake), else `/usr/bin/shortcuts`. */
  shortcutsBin: string;
  /** The whole environment of a Shortcuts or Command child: PATH, HOME, LANG and TMPDIR, nothing else (R17). */
  childEnv: Record<string, string>;
}

export function readChannelDriverEnv(): ChannelDriverEnv {
  const base = val(process.env.TIDEGAP_PUSHOVER_API_BASE);
  const ok = base !== undefined && isLoopbackApiBase(base);
  const childEnv: Record<string, string> = { PATH: val(process.env.PATH) ?? "/usr/bin:/bin:/usr/sbin:/sbin" };
  for (const key of ["HOME", "LANG", "TMPDIR"] as const) {
    const v = val(process.env[key]);
    if (v !== undefined) childEnv[key] = v;
  }
  return {
    ...(ok ? { pushoverApiBase: base } : {}),
    pushoverApiBaseRejected: base !== undefined && !ok,
    shortcutsBin: val(process.env.TIDEGAP_SHORTCUTS_BIN) ?? "/usr/bin/shortcuts",
    childEnv,
  };
}
