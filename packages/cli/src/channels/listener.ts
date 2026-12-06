/**
 * The listener process entry point (coherence U14, KTD11):
 * `tidegap channels serve [--once]`. S4b registers the command and runs it
 * under its own KeepAlive unit (`com.tidegap.channels` /
 * `tidegap-channels.service`).
 *
 * Reads the env file and `TIDEGAP_TELEGRAM_BOT_TOKEN`, opens the ledger and
 * a write-only scheduler (no adapters, no signing; the usage module as the
 * limit-reset source), and polls until SIGTERM or SIGINT.
 */

import {
  buildDefaultGridFeed,
  commandContextFor,
  defaultDbPath,
  loadQuotaResetConfig,
  Scheduler,
  TaskStore,
  TelegramClient,
} from "@tidegap/core";

import { loadEnvFileIntoProcess } from "../commands/env-file.js";
import { readEnvCredentials, readTelegramEnv } from "../env.js";
import { usageLimitResetSource } from "../usage/reset-source.js";
import { attachmentsRoot } from "../jobs/attachments.js";
import { channelSender, registryDeps } from "./emit.js";
import { channelSecretsPath } from "./secrets.js";
import { ChannelListener, type ListenerOptions } from "./serve.js";
import { installLogStamps, removeLogStamps } from "../log-stamp.js";
import { rotateOwnLog } from "../logs/rotate.js";
import { liveEnvRegion, regionGetter } from "../region.js";

export interface RunListenerOptions {
  db?: string;
  envFile?: string;
  /** Default `~/.config/tidegap/channel-secrets.json`. */
  secretsFile?: string;
  /** One poll cycle, then exit (QA). */
  once?: boolean;
  log?: (line: string) => void;
  /** Tests: a scheduler or fetch instead of the defaults. */
  scheduler?: Scheduler;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  pollTimeoutS?: number;
  readiness?: ListenerOptions["readiness"];
  sleep?: ListenerOptions["sleep"];
}

const CHANNELS_LOGS = ["channels.log"] as const;

/** Run the listener; returns the process exit code. Without `once` it stamps each line it writes with the UTC time. */
export async function runListener(opts: RunListenerOptions = {}): Promise<number> {
  if (opts.once) return listen(opts);
  installLogStamps();
  try {
    return await listen(opts);
  } finally {
    removeLogStamps();
  }
}

async function listen(opts: RunListenerOptions): Promise<number> {
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  loadEnvFileIntoProcess(opts.envFile);
  const env = readTelegramEnv();
  if (env.apiBaseRejected) log("tidegap channels: TIDEGAP_TELEGRAM_API_BASE is not a loopback http URL; using the public Bot API");
  if (!env.token) {
    log("tidegap channels serve: no TIDEGAP_TELEGRAM_BOT_TOKEN in ~/.config/tidegap/env; run `tidegap channels add telegram`");
    return 1;
  }
  const dbPath = opts.db ?? defaultDbPath();
  const store = new TaskStore({ dbPath });
  const scheduler =
    opts.scheduler ??
    new Scheduler({
      store,
      feed: buildDefaultGridFeed(readEnvCredentials().grid),
      defaultRegion: regionGetter({ env: liveEnvRegion }),
      signing: false,
      eager: false,
      quotaConfig: () => loadQuotaResetConfig(),
      limitReset: usageLimitResetSource(),
    });
  if (!store.listChannels().some((c) => c.kind === "telegram" && c.enabled)) {
    log("tidegap channels serve: no paired Telegram chat; run `tidegap channels add telegram`");
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  opts.signal?.addEventListener("abort", stop, { once: true });
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    // Each Bot API call (one long poll per cycle, and each send) first rotates the log, between this process's writes.
    const client = new TelegramClient({
      token: env.token,
      baseUrl: env.apiBase,
      fetch: (input, init) => {
        rotateOwnLog(CHANNELS_LOGS);
        return (opts.fetch ?? globalThis.fetch)(input, init);
      },
    });
    const files = attachmentsRoot(dbPath);
    const listener = new ChannelListener({
      store,
      client,
      send: channelSender({ telegram: client, attachmentsRoot: files, log, ...registryDeps({ dbPath, secretsFile: opts.secretsFile ?? channelSecretsPath(), log }) }),
      attachmentsRoot: files,
      commands: commandContextFor(scheduler, store),
      log,
      signal: controller.signal,
      pollTimeoutS: opts.pollTimeoutS,
      readiness: opts.readiness,
      sleep: opts.sleep,
    });
    const ok = await listener.run({ once: opts.once });
    return ok ? 0 : 1;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    if (!opts.scheduler) scheduler.shutdown();
    else store.close();
  }
}
