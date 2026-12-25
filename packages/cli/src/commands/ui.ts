/**
 * `tidegap ui` — serve the local task page (timeline, inbox, task detail) on
 * 127.0.0.1 with a per-run bearer token. The page can cancel, reschedule,
 * run now and reply (ui v2): each action writes the ledger through a
 * Scheduler with no adapters. It never dispatches; `tidegap tick` (or the
 * OpenClaw loop) does, and the page can start `tidegap tick --daemon` when no
 * dispatcher is running.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { homedir } from "node:os";

import {
  buildDefaultGridFeed,
  resolveTidegapHome,
  type GridFeed,
  type GridFeedCredentials,
} from "@tidegap/core";

import { setLockWaitMs } from "../atomic-file.js";
import { readEnvCredentials, readUsageEnv } from "../env.js";
import { daemonStatus } from "../platform/index.js";
import { gatherReadiness } from "../readiness.js";
import { usageProvider } from "../usage/host.js";
import { usageLimitResetSource } from "../usage/reset-source.js";
import { DEFAULT_UI_PORT, removeDiscovery, writeDiscovery } from "../ui/discovery.js";
import { startUiServer, type UiServer, type UiServerOptions } from "../ui/server.js";
import { updateCachePath, updateSource } from "../update/cache.js";
import { QA_TEST_MODE_LINE, qaServiceManager } from "../ui/qa-service-manager.js";
import { ServiceInstaller } from "../ui/service-install.js";
import { serviceChecks } from "../ui/service-check.js";
import { createInstallListener } from "../channels/telegram-setup.js";
import { openable, type GuardOptions } from "../providers/macos-privacy.js";
import { dropEnvFileKeys, envFilePath, loadEnvFileIntoProcess } from "./env-file.js";
import { resolveLauncher } from "./install.js";
import { actionScheduler, quotaConfigUnlessGuarded } from "./queue.js";
import { defaultDbPath } from "./tick.js";
import { currentRegion, regionGetter } from "../region.js";

/**
 * Reads from this server reuse a limit reading for 10 minutes (KTD4): the
 * Mac app and the extension poll `/api/summary` every minute, and the usage
 * API allows about 30 requests an hour per account.
 */
const SERVER_TTL_S = 600;
/** `/api/summary` and the list's Later options wait at most this for the usage API. */
const SUMMARY_TIMEOUT_MS = 2_000;
/**
 * A page settings write waits at most this for a settings file lock. The
 * wait blocks the event loop, so a busy file must not hold every other
 * request for the CLI's 5 s.
 */
const PAGE_LOCK_WAIT_MS = 250;
/**
 * This user's home on this platform: on macOS the server never opens a
 * settings or secrets file that lies in or links into a folder macOS guards
 * (a privacy prompt nobody sees would hold it). The settings, integrations
 * and job secrets routes answer 409; every other reader takes its "no file"
 * answer.
 */
const PAGE_GUARD: GuardOptions = {};

/**
 * Sync `~/.config/tidegap/env` into the environment, unless it lies in or
 * links into a guarded folder: then the keys it set before are dropped, so
 * they are not used. The explicit path skips the 0.17 file notice, which
 * reads `~/.config/ebb` without the guard.
 */
function loadEnvUnlessGuarded(guard: GuardOptions = PAGE_GUARD): void {
  const path = envFilePath(guard.home);
  if (openable(path, guard)) loadEnvFileIntoProcess(path);
  else dropEnvFileKeys();
}

/** `TIDEGAP_DEFAULT_REGION` after that sync, read on each request as `liveEnvRegion` does. */
function pageEnvRegion(): string | undefined {
  loadEnvUnlessGuarded();
  return process.env.TIDEGAP_DEFAULT_REGION;
}

/** The env file's mtime and size; "guarded" for a file the page will not open, "none" for no file. */
function envFileStamp(guard: GuardOptions): string {
  const path = envFilePath(guard.home);
  if (!openable(path, guard)) return "guarded";
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "none";
  }
}

/**
 * The grid keys and the feed built from them, rebuilt when the env file
 * changes: a key written after `tidegap ui` started is used by the next
 * forecast and region read. A guarded env file is never read.
 */
export function liveGridCredentials(guard: GuardOptions = PAGE_GUARD): { credentials: () => GridFeedCredentials; feed: GridFeed } {
  let stamp: string | undefined;
  let grid: GridFeedCredentials = {};
  let feed: GridFeed | undefined;
  const current = (): GridFeed => {
    const now = envFileStamp(guard);
    if (now !== stamp || !feed) {
      stamp = now;
      loadEnvUnlessGuarded(guard);
      grid = readEnvCredentials(undefined, guard).grid;
      feed = buildDefaultGridFeed(grid);
    }
    return feed;
  };
  return {
    credentials: () => {
      current();
      return grid;
    },
    feed: {
      get source() {
        return current().source;
      },
      fetchForecast: (region, hours) => current().fetchForecast(region, hours),
    },
  };
}

export interface UiCommandOptions {
  db?: string;
  /** Explicit port (0 = any free one). Absent: DEFAULT_UI_PORT, else a free port. */
  port?: number;
  /** Port tried when `port` is absent; default DEFAULT_UI_PORT (tests inject one). */
  defaultPort?: number;
  /** Directory of `ui.json` and `ui-clients.json`; default: the Tidegap home. */
  stateDir?: string;
  /** CLI version written to `ui.json`. */
  cliVersion?: string;
  /** `false` (`--no-open`) only prints the URL. */
  open?: boolean;
  region?: string;
}

/** Open a URL in the default browser; failure is silent (the URL is printed). */
export function openBrowser(url: string, platform: NodeJS.Platform = process.platform): void {
  const [cmd, args] =
    platform === "darwin"
      ? ["open", [url]]
      : platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args as string[], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // ignore: the URL is on the terminal
  }
}

export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Start the server on `port`. When `fallback` is true and that port is
 * taken, serve on a free port and return the warning to print.
 */
async function listenWithFallback(
  opts: UiServerOptions,
  port: number,
  fallback: boolean,
): Promise<{ server: UiServer; warning?: string }> {
  try {
    return { server: await startUiServer({ ...opts, port }) };
  } catch (err) {
    if (!fallback || (err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
    const server = await startUiServer({ ...opts, port: 0 });
    return {
      server,
      warning:
        `tidegap ui: port ${port} is in use, serving on ${server.port} instead. ` +
        `The browser extension and the Mac app look for port ${port} and will not find this server.`,
    };
  }
}

export async function startUi(
  opts: UiCommandOptions = {},
): Promise<{ server: UiServer; link: string; warning?: string; testMode?: string }> {
  setLockWaitMs(PAGE_LOCK_WAIT_MS);
  // QA flows only: a fake service manager in an isolated HOME (it refuses the
  // real one). Read before the settings file is loaded, which cannot switch it on.
  const qa = qaServiceManager();
  // Grid-feed credentials live in the same secrets file the tick reads.
  loadEnvUnlessGuarded();
  const env = readEnvCredentials(undefined, PAGE_GUARD);
  const token = newToken();
  const dbPath = opts.db ?? defaultDbPath();
  const stateDir = opts.stateDir ?? resolveTidegapHome();
  const grid = liveGridCredentials();
  const feed = grid.feed;
  const region = {
    flag: opts.region,
    env: pageEnvRegion,
    get credentials() {
      return grid.credentials();
    },
    guard: PAGE_GUARD,
  };
  const defaultRegion = currentRegion(region).region;
  // Later → after limit reset reads this machine's Claude limits; the API
  // resolves `later_options` with the same source.
  const usageEnv = readUsageEnv();
  const limitReset = usageLimitResetSource({ env: usageEnv, ttlS: SERVER_TTL_S, timeoutMs: SUMMARY_TIMEOUT_MS, guard: PAGE_GUARD });
  const scheduler = actionScheduler({ dbPath, feed, region: regionGetter(region), limitReset, guard: PAGE_GUARD });
  // The loaded check and the sleep counter run in the background: a status read never waits on them.
  const live = serviceChecks(qa ? { exec: qa.check } : {});
  live.start(process.platform, homedir(), { nowMs: Date.now() });
  const launcher = resolveLauncher(undefined, [], undefined, undefined, PAGE_GUARD);
  const { server, warning } = await listenWithFallback(
    {
      token,
      dbPath,
      stateDir,
      feed,
      defaultRegion,
      region,
      ...(env.defaultModel ? { defaultModel: env.defaultModel } : {}),
      quota: () => quotaConfigUnlessGuarded(PAGE_GUARD),
      daemonStatus: () => daemonStatus(),
      readiness: (read) => gatherReadiness({ dbPath, guard: PAGE_GUARD, live, ...read }),
      limitReset,
      usage: usageProvider({ env: usageEnv, ttlS: SERVER_TTL_S, guard: PAGE_GUARD }, SUMMARY_TIMEOUT_MS),
      // Writes only: this scheduler has no adapters and never dispatches.
      scheduler,
      // Settings → Integrations: the token lives in ~/.config/tidegap/env.
      integrations: { guard: PAGE_GUARD, ...(qa ? { installListener: createInstallListener({ exec: qa.exec, out: () => {} }) } : {}) },
      guard: PAGE_GUARD,
      // Start dispatcher spawns this same binary: `<launcher> tick --daemon`.
      launcher,
      // The release check's cache, read only: the field never asks the network (the entry asks once at start when the cache is stale).
      update: updateSource({ ...(opts.cliVersion ? { running: opts.cliVersion } : {}), cachePath: updateCachePath(stateDir), guard: PAGE_GUARD }),
      ...(qa ? { serviceInstall: new ServiceInstaller({ launcher, dbPath, guard: PAGE_GUARD, install: { exec: qa.exec, mode: "laptop" } }), testMode: QA_TEST_MODE_LINE } : {}),
    },
    opts.port ?? opts.defaultPort ?? DEFAULT_UI_PORT,
    opts.port === undefined,
  ).catch((err: unknown) => {
    scheduler.shutdown();
    throw err;
  });
  writeDiscovery(stateDir, {
    pid: process.pid,
    port: server.port,
    url: server.url,
    started_at: new Date().toISOString(),
    cli_version: opts.cliVersion ?? "0.0.0",
  });
  const close = server.close.bind(server);
  server.close = async () => {
    removeDiscovery(stateDir, process.pid);
    await close();
    scheduler.shutdown();
  };
  return { server, link: `${server.url}#token=${token}`, ...(warning ? { warning } : {}), ...(qa ? { testMode: QA_TEST_MODE_LINE } : {}) };
}

export async function runUi(opts: UiCommandOptions = {}): Promise<number> {
  // Listen first: a stop right after ui.json or the link line exits 0.
  const stopped = new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  const { server, link, warning, testMode } = await startUi(opts);
  // eslint-disable-next-line no-console
  if (warning) console.warn(warning);
  // eslint-disable-next-line no-console
  if (testMode) console.warn(testMode);
  // eslint-disable-next-line no-console
  console.log(
    `tidegap ui: ${link}\n` +
      `Serving on 127.0.0.1 only. The link carries a one-run access token; ` +
      `do not share it. Press Ctrl-C to stop.`,
  );
  if (opts.open !== false) openBrowser(link);
  await stopped;
  await server.close();
  return 0;
}
