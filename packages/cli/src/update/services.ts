/**
 * KTD9, the services after an install: the tick needs nothing (each run is a
 * new process); the channels listener restarts when its unit is loaded; a
 * page-started dispatcher is stopped only after its pid is vetted, else
 * named; the page server and the MCP hosts are told to restart.
 */

import { join } from "node:path";

import type { ExecResult } from "../platform/index.js";
import { words } from "./words.js";

/** The `ui_dispatcher` ledger meta the page writes when it starts a dispatcher. */
export interface DispatcherRecord {
  pid: number;
  started_at: string;
}

/** What the vetting reads about a pid; every reader is injected in tests. */
export interface ProcessProbe {
  alive: (pid: number) => boolean;
  /** The process's start time (ISO), or undefined. */
  startedAt: (pid: number) => string | undefined;
  /** The process's command line, or undefined. */
  args: (pid: number) => string | undefined;
}

/**
 * The page writes `started_at` right after the spawn, and `ps` reads the
 * start to the second: a start up to this long before the record (or within
 * the second after) is the same process.
 */
export const DISPATCHER_START_SLACK_MS = 5_000;

/**
 * True when `record` names a live dispatcher of the ledger `db` that this
 * process may signal: pid above 1 and not this process, alive, the start
 * time the record names, and a command line that is `tick --daemon` on
 * that ledger (`docs/solutions/best-practices/vetting-a-process-by-pid-before-signalling.md`).
 */
export function vetDispatcher(record: DispatcherRecord, db: string, probe: ProcessProbe, selfPid: number = process.pid): boolean {
  const { pid } = record;
  if (!Number.isInteger(pid) || pid <= 1 || pid === selfPid || !probe.alive(pid)) return false;
  const recorded = Date.parse(record.started_at);
  const started = Date.parse(probe.startedAt(pid) ?? "");
  if (!Number.isFinite(recorded) || !Number.isFinite(started)) return false;
  if (started > recorded + 1_000 || recorded - started > DISPATCHER_START_SLACK_MS) return false;
  const args = probe.args(pid);
  if (args === undefined || !args.includes(" tick --daemon")) return false;
  return args.endsWith(` --db ${db}`) || args.includes(` --db ${db} `);
}

/**
 * Stop a vetted dispatcher with SIGTERM, or name it. Called while the update
 * holds the tick lock, so the dispatcher is between ticks. The vetting runs
 * right before the signal.
 */
export function stopDispatcher(
  record: DispatcherRecord | undefined,
  db: string,
  probe: ProcessProbe,
  kill: (pid: number, signal: NodeJS.Signals | 0) => void,
): string | undefined {
  if (!record || !probe.alive(record.pid)) return undefined;
  if (!vetDispatcher(record, db, probe)) return words.dispatcherOld(record.pid);
  try {
    kill(record.pid, "SIGTERM");
    return words.dispatcherStopped(record.pid);
  } catch {
    return words.dispatcherOld(record.pid);
  }
}

export type ServiceExec = (cmd: string, args: string[]) => Promise<ExecResult>;

export interface ListenerOptions {
  platform: NodeJS.Platform;
  home: string;
  uid: number;
  exec: ServiceExec;
  exists: (path: string) => boolean;
}

const CHANNELS_LABEL = "com.tidegap.channels";
const CHANNELS_UNIT = "tidegap-channels";

/** The last line of a failed command's output, for the sentence. */
const reason = (r: ExecResult): string => (r.stderr || r.stdout).trim().split("\n").pop() || `exit ${r.status ?? "?"}`;

/**
 * Restart the channels listener when its unit is on disk and loaded:
 * `launchctl kickstart -k` on macOS, `systemctl --user restart` on Linux.
 * Undefined when there is no listener to restart.
 */
export async function restartListener(o: ListenerOptions): Promise<string | undefined> {
  if (o.platform === "darwin") {
    if (!o.exists(join(o.home, "Library", "LaunchAgents", `${CHANNELS_LABEL}.plist`))) return undefined;
    const target = `gui/${o.uid}/${CHANNELS_LABEL}`;
    if ((await o.exec("launchctl", ["print", target])).status !== 0) return undefined;
    const r = await o.exec("launchctl", ["kickstart", "-k", target]);
    return r.status === 0 ? words.listenerRestarted : words.listenerFailed(reason(r));
  }
  if (o.platform === "win32") return undefined;
  if (!o.exists(join(o.home, ".config", "systemd", "user", `${CHANNELS_UNIT}.service`))) return undefined;
  const active = await o.exec("systemctl", ["--user", "is-active", CHANNELS_UNIT]);
  if (active.status !== 0 || active.stdout.trim() !== "active") return undefined;
  const r = await o.exec("systemctl", ["--user", "restart", CHANNELS_UNIT]);
  return r.status === 0 ? words.listenerRestarted : words.listenerFailed(reason(r));
}
