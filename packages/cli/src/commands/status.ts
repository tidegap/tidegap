/**
 * `tidegap status` (coherence U4, R4): will queued tasks run? One line per
 * fact (daemon, last tick, runners, pending tasks), then the readiness
 * line, then the release check's line when a newer release is out (updates
 * plan KTD14). The live runs, the last complete pass and a tick process that
 * gives no sign of life are facts too: a hang must show here. Exit 0 when
 * ready, 1 when not. Works with no `~/.tidegap` and no ledger, and never
 * creates either. Never asks the network: the release check comes from its
 * cache.
 */

import { existsSync } from "node:fs";

import { LAST_PASS_META_KEY, newestDispatch, pendingProvidersFromStore, problemLine, RUN_REGISTER_META_KEY, runRead, RunRegisterError, stripControlChars, TaskStore, type DaemonFact, type Readiness, type RunRead } from "@tidegap/core";

import { deliveryReport, statusDeliveryLine, type DeliveryOptions, type DeliveryReport } from "./delivery.js";
import { gatherReadiness, type GatherReadinessOptions } from "../readiness.js";
import { listenerUnitStatus, type DaemonStatus } from "../platform/index.js";
import { updateFieldOnce, type UpdateSourceOptions } from "../update/cache.js";
import { updateLine } from "../update/sentence.js";
import { heldBackLine, heldBackRuns, type HeldBackRun } from "../run/leftovers.js";
import { silentTick } from "../run/tick-lock.js";
import { defaultDbPath, tickRunning } from "./tick.js";

export interface StatusCommandOptions extends GatherReadinessOptions {
  /** Ledger path (`--db`); default the CLI's `defaultDbPath()`. */
  db?: string;
  json?: boolean;
  /** The delivery report's inputs; default the user's home (`home`) and `process.env`. */
  delivery?: DeliveryOptions;
  /** The release check's inputs (tests); default the cache, the env file and the package.json under `home`. */
  update?: UpdateSourceOptions;
}

export interface StatusResult {
  exitCode: number;
  rendered: string;
  readiness: Readiness;
}

const DAEMON_TEXT: Record<DaemonFact, string> = {
  loaded: "installed and loaded",
  installed: "installed (load state not checked)",
  installed_not_loaded: "installed, not loaded",
  not_installed: "not installed",
  unknown: "unknown on this platform",
};

/** Pending provider-call tasks by provider; none when the ledger does not exist. */
function pendingByProvider(dbPath: string): Record<string, number> {
  if (!existsSync(dbPath)) return {};
  let store: TaskStore | undefined;
  try {
    store = new TaskStore({ dbPath });
    return pendingProvidersFromStore(store);
  } catch {
    return {};
  } finally {
    store?.close();
  }
}

/** A live run, for `tidegap status`. */
export interface LiveRun {
  task_id: string;
  /** When it was sent, when the ledger has it. */
  started_at: string | null;
}

/** What the ledger says about the work of the ticks. */
interface TickWork {
  /** When a pass last reached its end. */
  lastPassAt?: string;
  live: LiveRun[];
  /** The runs that hold back another one and that no process owns. */
  held: HeldBackRun[];
  /** The sentence when the list of runs cannot be read. */
  unreadable?: string;
  /** The tick process that gives no sign of life. */
  silent?: { pid: number; since: Date };
}

/** {@link TickWork}; empty when the ledger does not exist. */
function tickWork(dbPath: string, now: Date, exec: StatusCommandOptions["exec"], store: TaskStore | undefined, runs: RunRead | undefined): TickWork {
  const out: TickWork = { live: [], held: [] };
  if (!existsSync(dbPath)) return out;
  out.silent = silentTick(dbPath, now, exec);
  if (!store || !runs) return out;
  try {
    const { meta } = store.changeCountAndMeta([LAST_PASS_META_KEY, RUN_REGISTER_META_KEY]);
    runs.adopt(meta.get(RUN_REGISTER_META_KEY));
    out.lastPassAt = meta.get(LAST_PASS_META_KEY);
    out.live = store.list({ status: "running" }).map(({ taskId }) => ({ task_id: taskId, started_at: newestDispatch(store.listTaskEvents(taskId))?.at ?? null }));
    out.held = heldBackRuns(store, { tickRuns: tickRunning(dbPath), now, exec, runs });
    // A run that waits for its end has its own line.
    const named = new Set(out.held.map((run) => run.task_id));
    out.live = out.live.filter((run) => !named.has(run.task_id));
  } catch (err) {
    if (err instanceof RunRegisterError) out.unreadable = `Tasks will not run: ${err.message}.`;
  }
  return out;
}

/** Ticks that go on this long after the last complete pass did not reach the end of theirs. */
const NO_PASS_MS = 10 * 60_000;

/** The lines about the work of the ticks that go after `Last tick:`. */
function tickWorkLines(work: TickWork, lastTickAt: string | null, sleptS: number, now: Date): string[] {
  const lines: string[] = [];
  const { lastPassAt, silent } = work;
  if (lastPassAt !== undefined && Number.isFinite(Date.parse(lastPassAt))) {
    const late = lastTickAt !== null && Date.parse(lastTickAt) - Date.parse(lastPassAt) > NO_PASS_MS;
    lines.push(`Last pass:  ${tickAge(lastPassAt, late ? 0 : sleptS, now)} (${lastPassAt})${late ? "; no tidegap tick has reached the end of a pass since then; its log says why if it still runs" : ""}`);
  }
  if (silent) {
    lines.push(
      `Tick:       process ${silent.pid} works on the queue, but has given no sign of life for ${Math.floor((now.getTime() - silent.since.getTime()) / 60_000)} min. ` +
        "After a sleep of the computer that ends within seconds. If it stays, the process hangs: end it, and the next tick goes on.",
    );
  }
  for (const run of work.live) lines.push(`Running:    ${stripControlChars(run.task_id)}${run.started_at ? `, started ${tickAge(run.started_at, 0, now)}` : ""}`);
  return lines;
}

/**
 * The age of the last tick in awake time: the time the machine slept since
 * that tick does not count; "just now", "N min ago", "N h ago" under 48 hours, then "N days ago".
 */
function tickAge(lastTickAt: string, sleptS: number, now: Date): string {
  const min = Math.round(Math.max(0, now.getTime() - Date.parse(lastTickAt) - sleptS * 1000) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const hr = Math.round(min / 60);
  return hr < 48 ? `${hr} h ago` : `${Math.round(hr / 24)} days ago`;
}

/** The paired telegram channels; 0 when the ledger does not exist. */
function telegramChannels(dbPath: string): number {
  if (!existsSync(dbPath)) return 0;
  let store: TaskStore | undefined;
  try {
    store = new TaskStore({ dbPath });
    return store.listChannels().filter((c) => c.kind === "telegram" && c.enabled).length;
  } catch {
    return 0;
  } finally {
    store?.close();
  }
}

/** The `Channels:` line, or null when no telegram channel is paired and no listener unit is on disk. */
export function channelsLine(paired: number, unit: DaemonStatus): string | null {
  if (paired === 0 && unit !== "installed") return null;
  const listener = unit === "installed" ? "listener unit installed" : unit === "not_installed" ? "listener unit not installed (run `tidegap channels add telegram`)" : "run `tidegap channels serve`";
  return `Channels:   telegram ${paired} paired; ${listener}`;
}

/** The status lines for a readiness result; `work.unreadable` says why no task starts although it is ready, and `update` (the summary's `lines.update`) goes last. */
export function renderStatus(r: Readiness, pending: Record<string, number>, now: Date, channels: string | null = null, delivery: string | null = null, update: string | null = null, work: TickWork = { live: [], held: [] }): string {
  const { held, unreadable } = work;
  const lines: string[] = [];
  lines.push(`Daemon:     ${DAEMON_TEXT[r.ticker.daemon]}`);
  lines.push(`Last tick:  ${r.ticker.last_tick_at ? `${tickAge(r.ticker.last_tick_at, r.ticker.slept_s, now)} (${r.ticker.last_tick_at})` : "never"}`);
  lines.push(...tickWorkLines(work, r.ticker.last_tick_at, r.ticker.slept_s, now));
  if (r.slots && r.slots.in_use >= r.slots.total) lines.push(`Run slots:  ${r.slots.in_use} of ${r.slots.total} in use; nothing new starts until a run ends`);
  const source = r.runners.source === "snapshot" ? " (from the last tick)" : r.runners.source === "probe" ? " (checked now)" : "";
  const known = r.runners.providers.length > 0 ? r.runners.providers.join(", ") : "none";
  const unknown = r.runners.unknown.length > 0 ? `; unknown: ${r.runners.unknown.join(", ")}` : "";
  lines.push(`Runners:    ${r.runners.source === "unknown" ? "unknown" : `${known}${unknown}${source}`}`);
  const entries = Object.entries(pending).filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b));
  lines.push(`Pending:    ${entries.length > 0 ? entries.map(([p, n]) => `${p} ${n}`).join(", ") : "none"}`);
  if (channels) lines.push(channels);
  if (delivery) lines.push(delivery);
  for (const run of held) lines.push(`Held run:   ${heldBackLine(run, stripControlChars(run.task_id))}`);
  for (const note of r.notes) lines.push(`Note:       ${note}`);
  lines.push("");
  if (unreadable) lines.push(unreadable);
  if (r.ready) {
    if (!unreadable) lines.push("Tasks will run.");
  } else {
    lines.push(r.line ?? "Tasks will not run.");
    for (const p of r.problems.slice(1)) {
      lines.push(problemLine(p));
    }
  }
  if (update) lines.push("", update);
  return lines.join("\n");
}

/** The delivery report; undefined when it cannot be made (delivery is optional: status never fails on it). */
function deliveryOf(opts: DeliveryOptions): DeliveryReport | undefined {
  try {
    return deliveryReport(opts);
  } catch {
    return undefined;
  }
}

/** The ledger; undefined when there is none or it cannot be opened. */
function openLedger(dbPath: string): TaskStore | undefined {
  try {
    return existsSync(dbPath) ? new TaskStore({ dbPath }) : undefined;
  } catch {
    return undefined;
  }
}

export async function runStatus(opts: StatusCommandOptions = {}): Promise<StatusResult> {
  const now = opts.now ?? new Date();
  const dbPath = opts.db ?? opts.dbPath ?? defaultDbPath();
  let store: TaskStore | undefined;
  let work: TickWork;
  let readiness: Readiness;
  try {
    store = openLedger(dbPath);
    const runs = store && runRead(store);
    work = tickWork(dbPath, now, opts.exec, store, runs);
    readiness = await gatherReadiness({ ...opts, dbPath, now, ...(runs ? { runs } : {}) });
  } finally {
    store?.close();
  }
  const delivery = deliveryOf({ home: opts.home, ...opts.delivery });
  const update = updateFieldOnce(opts.home, opts.update);
  const { held, unreadable } = work;
  const ready = readiness.ready && unreadable === undefined;
  const rendered = opts.json
    ? JSON.stringify({ ...readiness, ready, line: readiness.line ?? unreadable ?? null, last_pass_at: work.lastPassAt ?? null, silent_tick: work.silent ? { pid: work.silent.pid, since: work.silent.since.toISOString() } : null, live_runs: work.live, held_runs: held, run_register_error: unreadable ?? null, delivery: delivery ?? null, update: update ?? null }, null, 2)
    : renderStatus(
        readiness,
        pendingByProvider(dbPath),
        now,
        channelsLine(telegramChannels(dbPath), listenerUnitStatus(opts.platform, opts.home)),
        delivery ? statusDeliveryLine(delivery) : null,
        updateLine(update),
        work,
      );
  return { exitCode: ready ? 0 : 1, rendered, readiness };
}
