/**
 * `tidegap tick` — run due tasks.
 *
 * One process works on a ledger, under its tick lock, until nothing is left
 * (`run/coordinator.ts`). `--daemon` starts again on the supplied interval.
 * SIGINT or SIGTERM ends the work, and a second one ends the process at once.
 * Reads API keys from the environment and constructs the matching adapters
 * lazily. If neither key is set we still exit 0 with a warning — useful for
 * "this cron only kicks in once a key is added".
 */

import {
  defaultDbPath,
  defaultLedgerShown,
  isDefaultLedger,
  LAST_TICK_META_KEY,
  ownProcess,
  tickGone,
  TaskStore,
  writeTickSleep,
  type SleepReading,
  type LockedTick,
  type OwnerProbe,
  type TickDetails,
} from "@tidegap/core";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ClaudeLookup } from "../claude-code.js";
import { macos } from "../platform/index.js";
import type { ProbeExec } from "../platform/probe.js";
import { readSleep } from "../platform/sleep.js";
import type { ChannelSender } from "../channels/emit.js";
import { FORCED_STOP_GAP_MS } from "../jobs/run-shell.js";
import type { HostLimitsOptions } from "../usage/index.js";
import { installLogStamps, removeLogStamps } from "../log-stamp.js";
import { processStartedAt } from "../run/child-identity.js";
import { Coordinator, type TickLog } from "../run/coordinator.js";
import { childState, hostChildReads } from "../run/leftovers.js";
import { endsWithin, FinishQueue, LEFT_STEPS_MS, type NotifySpawner } from "../run/finish.js";
import { setUpPass } from "../run/setup.js";
import type { Watchdog } from "../run/watchdog.js";
import { takeTickLock, TICK_LOCK_STALE_MS, tickRunning } from "../run/tick-lock.js";
import { rotateOwnLog } from "../logs/rotate.js";
import { checkForUpdateWhenStale, packageVersion, type UpdateCheckOptions } from "../update/cache.js";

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
  /** The stop of the process: once aborted, the tick starts nothing more, stops its runs and returns. */
  signal?: AbortSignal;
  /** Ends the process on a second stop signal (tests); default `process.exit`. */
  exit?: (code: number) => void;
  /** Runs `ps` for the process start times of the tick lock rule (tests); default {@link defaultExec}. */
  exec?: ProbeExec;
  /** The update check's inputs (tests); default the Tidegap home's cache, this env and the env file. */
  updateCheck?: UpdateCheckOptions;
  /** The version on disk (tests); default the package.json of this copy, read again in each pass. */
  installedVersion?: () => string | undefined;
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

export interface TickRunResult {
  exitCode: number;
  message: string;
  /** Another version is installed, so this process starts nothing more. */
  outdated?: boolean;
}

// The default ledger and its rule live in the core, so the MCP server applies the same one.
export { defaultDbPath, defaultLedgerShown, isDefaultLedger };
export { TICK_LOCK_STALE_MS, tickRunning };
export { buildAdapters, EIA_NOTICE_META_KEY, missingProviderKeysForPending } from "../run/setup.js";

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

/** The message of a tick that found another one running. */
export const TICK_BUSY_MESSAGE = "tick: another tick process is running and starts the due tasks itself, or an update or install holds them back; this one started nothing";

/**
 * Whether the process a `dispatched` event's `tick` names still runs (the
 * tick lock rule), read through `probe`: core's `tickGone`, negated. False
 * when no process has the pid, when this process has it (an earlier tick of
 * this daemon: this tick holds the lock, so that one ended), or when `ps`
 * proves the pid reused (a later start, darwin only). Another user's
 * process, pid 1 and an earlier `ps` start count as running. Undefined when
 * it cannot tell: the caller frees the row only by its time rule.
 */
export function tickProcessRunning(tick: TickDetails, probe: OwnerProbe): boolean | undefined {
  const gone = tickGone(tick, probe);
  return gone === undefined ? undefined : !gone;
}

/** The details of a locked tick of this process: a new id, the pid and the process start time. */
function lockedTick(exec: ProbeExec | undefined): LockedTick {
  const reads = hostChildReads(exec);
  return {
    tick: { id: randomUUID(), ...ownProcess() },
    isRunning: tickProcessRunning,
    startedAt: (pid) => processStartedAt(pid, exec),
    child: (entry) => childState(entry, reads),
  };
}

/**
 * Ends the tick in flight for a process that exits now: settles the runs it
 * holds (`Coordinator.forceStop`) and releases the tick lock, which
 * `process.exit` would leave. Returns what that ends, for the log. Set while a
 * tick has the lock; synchronous, like the ledger store.
 */
let tickInFlight: (() => string[]) | undefined;

/** What the process around a tick gives it. */
export interface TickHost {
  /** Takes each line as it happens; without it the lines follow the summary in the message, and those of single runs are left out. */
  log?: TickLog;
  /** Done again and again while the tick stays for long work. */
  housekeeping?: () => void;
  /** The version whose code this process runs. */
  version?: string;
  /** Ends this process when the tick hangs; armed once the tick has its lock. */
  watchdog?: () => Promise<Watchdog>;
}

/**
 * One tick under `<ledger>.tick.lock`: it works until nothing is left, which
 * can take as long as its longest run. The launchd tick and a manual
 * `tidegap tick` would otherwise both send the daily summary and the same
 * alerts. A second tick exits 0 at once with {@link TICK_BUSY_MESSAGE}. A
 * lock that cannot be opened proves nothing about other ticks, so nothing is
 * started then.
 */
export async function runTickOnce(opts: TickCommandOptions = {}, host: TickHost = {}): Promise<TickRunResult> {
  const dbPath = opts.db ?? defaultDbPath();
  let lock: ReturnType<typeof takeTickLock>;
  if (dbPath !== ":memory:") {
    try {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
      lock = takeTickLock(dbPath, opts.exec);
    } catch (err) {
      return { exitCode: 1, message: `tick: cannot open the tick lock: ${err instanceof Error ? err.message : String(err)}; nothing was started` };
    }
    if (!lock) {
      recordBusyTick(dbPath, opts.sleepNow !== undefined ? opts.sleepNow : readSleep());
      return { exitCode: 0, message: TICK_BUSY_MESSAGE };
    }
  }
  let watchdog: Watchdog | undefined;
  try {
    // The work goes on without it.
    // eslint-disable-next-line no-console
    watchdog = await host.watchdog?.().catch((err: unknown) => void console.warn(`[tidegap] tick: a hang of this process will not be seen: ${err instanceof Error ? err.message : String(err)}`));
    return await lockedRound(opts, dbPath, host, () => lock?.release(), watchdog);
  } finally {
    watchdog?.stop();
    tickInFlight = undefined;
    lock?.release();
  }
}

async function lockedRound(opts: TickCommandOptions, dbPath: string, host: TickHost, releaseLock: () => void, watchdog?: Watchdog): Promise<TickRunResult> {
  let coordinator: Coordinator | undefined;
  tickInFlight = () => {
    try {
      return coordinator?.forceStop() ?? [];
    } finally {
      releaseLock();
    }
  };
  const lines: string[] = [];
  const log: TickLog = host.log ?? ((line, run) => void (run || lines.push(line)));
  const message = (summary: string) => [summary, ...lines].join("\n");

  const startedBy = opts.startedBy ?? tickStartedBy(process.env, opts.daemon);
  const setup = await setUpPass(opts, dbPath, startedBy);
  if (setup.idle) {
    const finish = new FinishQueue(opts, dbPath, () => setup, log);
    void finish.endTick();
    await endsWithin(finish.settled(), LEFT_STEPS_MS);
    // Loud warning when pending provider tasks exist but no adapter is
    // configured (no ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY /
    // OLLAMA_HOST).
    const detail =
      setup.missingKeys.length > 0
        ? `; pending tasks need ${setup.missingKeys.join(" / ")} — set them in ~/.config/tidegap/env`
        : "";
    return {
      exitCode: 0,
      message: message(
        `tick: no adapters configured (set ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY, or OLLAMA_HOST for local, ` +
          `or install Claude Code (\`claude\` on PATH, or TIDEGAP_CLAUDE_BIN)); nothing to dispatch${detail}`,
      ),
    };
  }
  coordinator = new Coordinator({
    opts,
    dbPath,
    lockedTick: lockedTick(opts.exec),
    setup,
    setUp: (before, evidence) => setUpPass(opts, dbPath, startedBy, { before, evidence }),
    log,
    housekeeping: host.housekeeping,
    version: host.version,
    installed: opts.installedVersion ?? packageVersion,
    watchdog,
  });
  const { exitCode, message: summary, outdated } = await coordinator.run();
  return { exitCode, message: message(summary), ...(outdated ? { outdated } : {}) };
}

const TICK_LOGS = ["tick.log", "ui-tick.log"] as const;

/** KTD3: after the tick's work and its line, a stale cache asks the registry; it never throws. */
function updateCheckAfterTick(opts: TickCommandOptions): Promise<unknown> {
  return checkForUpdateWhenStale({ ...(opts.envFile !== undefined ? { envFile: opts.envFile } : {}), ...opts.updateCheck });
}

/**
 * Run `work` with the stop of a tick: SIGINT or SIGTERM aborts the signal it
 * gets, and the tick then starts nothing more, stops its runs and settles
 * them. A later one, at least {@link FORCED_STOP_GAP_MS} after the first, ends
 * the process at once (KD1): the rows the tick holds settle by phase (a
 * provider call or a Batch submit fails, a Batch poll goes back to
 * `submitted`), the lock is released, and the exit listeners of the runner and
 * the claude-code adapter send SIGKILL to every group the tick started. One
 * that is still alive keeps its entry, and the next tick ends it. Returns the
 * signal that stopped it, with the result.
 */
async function stoppable<T>(opts: TickCommandOptions, work: (stop: AbortSignal) => Promise<T>): Promise<{ result: T; stoppedBy: NodeJS.Signals | undefined }> {
  const stop = new AbortController();
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  let first: { signal: NodeJS.Signals; at: number } | undefined;
  const onSignal = (signal: NodeJS.Signals) => {
    if (!first) {
      first = { signal, at: Date.now() };
      stop.abort();
      return;
    }
    if (Date.now() - first.at < FORCED_STOP_GAP_MS) return;
    let ended: string[] = [];
    try {
      ended = tickInFlight?.() ?? [];
    } finally {
      // eslint-disable-next-line no-console
      console.error([`[tidegap] tick${opts.daemon ? " daemon" : ""}: second ${signal}, exiting now`, ...ended].join("; "));
      exit(exitCodeOf(signal));
    }
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    return { result: await work(stop.signal), stoppedBy: (first as { signal: NodeJS.Signals } | undefined)?.signal };
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

/** The exit code of a process that `signal` ended. */
const exitCodeOf = (signal: NodeJS.Signals) => 128 + osConstants.signals[signal];

export async function runTick(opts: TickCommandOptions = {}): Promise<number> {
  const stamped = opts.daemon === true || stampsOnceLog(process.env, process.stdout.isTTY);
  const host: TickHost = {
    // eslint-disable-next-line no-console
    log: (line) => console.log(line),
    housekeeping: () => {
      rotateOwnLog(TICK_LOGS);
      // Not awaited: no run waits on the registry; the lock keeps two checks apart.
      void updateCheckAfterTick(opts);
    },
    version: (opts.installedVersion ?? packageVersion)(),
    // Its own bundle: a command that runs no tick does not load it.
    watchdog: async () => new (await import("../entries/watchdog.js")).Watchdog({ stamped }),
  };
  if (opts.daemon) {
    const interval = Math.max(1, opts.interval ?? 60);
    // Each line in the daemon's log starts with its UTC time; launchd and systemd add none.
    installLogStamps();
    let outdated = false;
    try {
      await stoppable(opts, async (stop) => {
        // After the listeners: a stop that follows this line at once ends the daemon with exit 0.
        // eslint-disable-next-line no-console
        console.log(`[tidegap] tick daemon: every ${interval}s, db=${opts.db ?? defaultDbPath()}`);
        while (!stop.aborted) {
          rotateOwnLog(TICK_LOGS);
          const result = await runTickOnce({ ...opts, signal: stop }, host);
          // eslint-disable-next-line no-console
          console.log(result.message);
          if (result.outdated) {
            outdated = true;
            // eslint-disable-next-line no-console
            console.error("[tidegap] tick daemon: ends because another version is installed; no task runs until you start it again");
            return;
          }
          void updateCheckAfterTick(opts);
          await delay(interval * 1000, undefined, { signal: stop }).catch(() => undefined);
        }
      });
    } finally {
      removeLogStamps();
    }
    // Not a stop that somebody asked for: a supervisor that restarts a failed service must see it.
    return outdated ? 1 : 0;
  }
  // Kept until the process exits, so an error the CLI prints after a throw is stamped too.
  if (stamped) installLogStamps();
  rotateOwnLog(TICK_LOGS);
  const { result, stoppedBy } = await stoppable(opts, async (stop) => {
    const ended = await runTickOnce({ ...opts, signal: stop }, host);
    // eslint-disable-next-line no-console
    console.log(ended.message);
    // Awaited, so the process does not exit under the request; it ends within the check's timeout.
    if (!stop.aborted) await updateCheckAfterTick(opts);
    return ended;
  });
  return stoppedBy ? exitCodeOf(stoppedBy) : result.exitCode;
}
