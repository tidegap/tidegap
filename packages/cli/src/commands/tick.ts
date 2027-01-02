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
  defaultDbPath,
  defaultLedgerShown,
  isDefaultLedger,
  LAST_TICK_META_KEY,
  loadRunLimitSettings,
  ownProcess,
  prepareTick,
  Scheduler,
  tickGone,
  TaskStore,
  writeTickSleep,
  type CarbonAlert,
  type SleepReading,
  type LockedTick,
  type OwnerProbe,
  type TickDetails,
} from "@tidegap/core";
import { randomUUID } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ClaudeLookup } from "../claude-code.js";
import { macos } from "../platform/index.js";
import type { ProbeExec } from "../platform/probe.js";
import { readSleep } from "../platform/sleep.js";
import type { ChannelSender } from "../channels/emit.js";
import { FORCED_STOP_GAP_MS } from "../jobs/run-shell.js";
import { clockLabel, type HostLimitsOptions } from "../usage/index.js";
import { tryFileLock, type FileLock } from "../atomic-file.js";
import { installLogStamps, removeLogStamps } from "../log-stamp.js";
import { processStartedAt } from "../run/child-identity.js";
import { childState, endLeftovers, hostChildReads } from "../run/leftovers.js";
import { endsWithin, FinishQueue, LEFT_STEPS_MS, type NotifySpawner } from "../run/finish.js";
import { setUpPass } from "../run/setup.js";
import { rotateOwnLog } from "../logs/rotate.js";
import { checkForUpdateWhenStale, type UpdateCheckOptions } from "../update/cache.js";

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
  /** The update check's inputs (tests); default the Tidegap home's cache, this env and the env file. */
  updateCheck?: UpdateCheckOptions;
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
  /** Settles when the finish steps that the tick went on without have ended; absent when there are none. */
  left?: Promise<unknown>;
}

// The default ledger and its rule live in the core, so the MCP server applies the same one.
export { defaultDbPath, defaultLedgerShown, isDefaultLedger };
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
  const setup = await setUpPass(opts, dbPath, opts.startedBy ?? tickStartedBy(process.env, opts.daemon));
  const { runners, quotaConfig, missingKeys } = setup;
  if (setup.idle) {
    const finish = new FinishQueue(opts, dbPath, setup);
    await finish.endTick();
    // Loud warning when pending provider tasks exist but no adapter is
    // configured (no ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY /
    // OLLAMA_HOST).
    const detail =
      missingKeys.length > 0
        ? `; pending tasks need ${missingKeys.join(" / ")} — set them in ~/.config/tidegap/env`
        : "";
    return {
      exitCode: 0,
      message:
        `tick: no adapters configured (set ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY, or OLLAMA_HOST for local, ` +
        `or install Claude Code (\`claude\` on PATH, or TIDEGAP_CLAUDE_BIN)); nothing to dispatch${detail}` +
        finish.warnings.map((w) => `\n${w}`).join(""),
      left: finish.left(),
    };
  }
  const sleepNow = setup.sleepNow();
  const scheduler = new Scheduler({
    dbPath,
    actor: "tick",
    // A quota_reset series rolls to the label's next reset (ui v2).
    quotaConfig: () => quotaConfig,
    defaultRegion: setup.region,
    // Same feed the MCP server uses, so the receipt's dispatch-time
    // intensity comes from the region's live feed (mock only as fallback).
    feed: setup.feed,
    // Stored on each `dispatched` event: the job sweep counts a run's age on awake time.
    sleepCounter: () => sleepNow,
    runLimits: () => loadRunLimitSettings(opts.budgetConfig !== undefined ? { path: opts.budgetConfig } : {}),
    ...(running.lockedTick ? { lockedTick: running.lockedTick } : {}),
    ...(setup.carbonBudget
      ? {
          carbonBudget: setup.carbonBudget,
          // At once, not with the tick's message: the ledger marks the alert as
          // fired here, so a tick that throws or is stopped would lose it.
          onCarbonAlert: (a: CarbonAlert) => {
            // eslint-disable-next-line no-console
            console.log(
              `!! CARBON BUDGET ALERT: ${a.windowKind} carbon budget crossed — ` +
                `${a.actualG} gCO2e used this window vs ${a.thresholdG} g threshold ` +
                `(crossed by task ${a.taskIdThatCrossed}). ` +
                `Window started ${a.windowStart}.`,
            );
          },
        }
      : {}),
  });
  runners.ledger.of = () => scheduler.ledger();
  running.scheduler = scheduler;
  const finish = new FinishQueue(opts, dbPath, setup, scheduler);
  try {
    // First: a run that a dead tick left behind is ended before any sweep settles or claims its row.
    await endLeftovers(scheduler, hostChildReads(opts.exec), { signal: opts.signal });
    // Shared pre-tick step (same as the OpenClaw loop): record last_tick_at,
    // run the job sweep, and re-resolve quota_reset tasks whose weekly reset
    // already passed, so they are rescheduled through the window picker, not
    // dispatched late.
    const preTick = await prepareTick(scheduler, { quotaConfig, sleepNow });
    // With no LLM adapter at all (a machine kept for command jobs), a due
    // prompt row waits for a host that can run it instead of failing. With
    // some keys, a row for a missing provider still fails loudly.
    //
    // Each run is reported as it ends, beside the runs that follow it.
    const result = await scheduler.tick(runners.adapters, {
      holdUnserved: runners.llmCount === 0,
      signal: opts.signal,
      onEnded: (entry) => finish.add(entry),
    });
    // Then the jobs whose occurrence did not end here, and the tick itself.
    await finish.endTick();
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
    for (const line of [...preTick, ...finish.jobLines]) msg += `\n${line}`;
    for (const line of setup.claudeWarnings) msg += `\n${line}`;
    for (const w of finish.warnings) msg += `\n${w}`;
    if (missingKeys.length > 0) {
      msg +=
        `\n!! WARNING: pending tasks need ${missingKeys.join(" / ")} ` +
        `but that key is not set — those tasks cannot dispatch. ` +
        `Add it to ~/.config/tidegap/env.`;
    }
    return { exitCode: result.failed > 0 ? 1 : 0, message: msg, left: finish.left() };
  } finally {
    // After an error too: a run that ended is still reported.
    await finish.drained();
    scheduler.shutdown();
  }
}

const TICK_LOGS = ["tick.log", "ui-tick.log"] as const;

/** KTD3: after the tick's work and its line, a stale cache asks the registry; it never throws. */
function updateCheckAfterTick(opts: TickCommandOptions): Promise<unknown> {
  return checkForUpdateWhenStale({ ...(opts.envFile !== undefined ? { envFile: opts.envFile } : {}), ...opts.updateCheck });
}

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
    let left: Promise<unknown> | undefined;
    try {
      while (!stop.signal.aborted) {
        rotateOwnLog(TICK_LOGS);
        const result = await runTickOnce({ ...opts, signal: stop.signal });
        // eslint-disable-next-line no-console
        console.log(result.message);
        if (result.left) left = Promise.all([left, result.left]);
        // Not awaited: the next tick never waits on the registry; the lock keeps two checks apart.
        void updateCheckAfterTick(opts);
        await delay(interval * 1000, undefined, { signal: stop.signal }).catch(() => undefined);
      }
      if (left) await endsWithin(left, LEFT_STEPS_MS);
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
  // Awaited, so the process does not exit under the request; it ends within the check's timeout.
  await updateCheckAfterTick(opts);
  // The CLI exits the process next, which would cut a message that is still on its way.
  if (result.left) await endsWithin(result.left, LEFT_STEPS_MS);
  return result.exitCode;
}
