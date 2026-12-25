/**
 * `update-run.json` in the Tidegap home: the progress of the last update
 * that began to install, and the `run` of the `update` field. The update
 * writes it at each step (`withUpdateSession` in `run.ts`); the page's route
 * writes the first state with the worker's pid and start time
 * (`ui/update-route.ts`). A module of its own, so the page server reads the
 * run without the update code.
 *
 * A file that says "running" reads as running only while a live process
 * continues it: the update lock is held and fresh, or the worker the page
 * started is alive (its pid, start time and command line vetted, see
 * docs/solutions/best-practices/vetting-a-process-by-pid-before-signalling.md).
 * Otherwise the process ended without a last write (a SIGKILL, a power
 * loss): the run reads as failed, with the step it stopped at.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { fileLockHeld, holderStaleness, writeFileAtomic } from "../atomic-file.js";
import type { UpdateRun } from "./cache.js";
import { startedAsRecorded, type ProcessProbe } from "./process-probe.js";

export const UPDATE_RUN_FILE = "update-run.json";
/** `update.lock` in the Tidegap home, with the `install.lock` rules: the holder's pid and clock, touched while held. */
export const UPDATE_LOCK_FILE = "update";
export const UPDATE_LOCK_STALE_MS = 60_000;
/** A run that ended is shown this long after its end, then the field's `run` is null again. */
export const UPDATE_RUN_SHOWN_MS = 24 * 3_600_000;

/** The worker the page started: its pid and the time the route recorded right after the spawn (ISO). */
export interface UpdateWorker {
  pid: number;
  at: string;
}

/** The file's shape: the field's run, plus the page's worker until the update itself writes the file. */
export interface UpdateRunFile extends UpdateRun {
  worker?: UpdateWorker;
}

const STATES: readonly string[] = ["running", "done", "failed", "rolled_back"];
const WORKER_ARGS = /\supdate --worker(?: --app| --extension)?$/;

/** What `POST /api/update` and the worker update: the CLI, the Mac app or the extension files. */
export type UpdateTarget = "cli" | "app" | "extension";

export const updateRunPath = (tidegapHome: string): string => join(tidegapHome, UPDATE_RUN_FILE);

/** The file as written, or undefined when it is missing or not the run's shape. Never throws. */
export function readUpdateRunFile(tidegapHome: string): UpdateRunFile | undefined {
  try {
    const r = JSON.parse(readFileSync(updateRunPath(tidegapHome), "utf8")) as Record<string, unknown>;
    if (!r || typeof r !== "object" || typeof r.state !== "string" || !STATES.includes(r.state)) return undefined;
    const text = (v: unknown) => (typeof v === "string" ? v : "");
    const w = r.worker as Record<string, unknown> | undefined;
    const worker = w && Number.isInteger(w.pid) && typeof w.at === "string" ? { pid: w.pid as number, at: w.at } : undefined;
    return {
      state: r.state as UpdateRun["state"],
      target: text(r.target),
      step: text(r.step),
      line: text(r.line),
      started_at: text(r.started_at),
      ended_at: typeof r.ended_at === "string" ? r.ended_at : null,
      ...(worker ? { worker } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Replace the file in one rename. */
export function writeUpdateRunFile(tidegapHome: string, run: UpdateRunFile): void {
  writeFileAtomic(updateRunPath(tidegapHome), `${JSON.stringify(run)}\n`);
}

/** True while a live holder has the update lock. */
export function updateLockHeld(tidegapHome: string): boolean {
  return fileLockHeld(join(tidegapHome, UPDATE_LOCK_FILE), UPDATE_LOCK_STALE_MS, holderStaleness(UPDATE_LOCK_STALE_MS));
}

/** Per probe, the worker records whose pid another process holds now. */
const notWorkers = new WeakMap<ProcessProbe, Set<string>>();

/**
 * True when `worker` is the process the page started: pid above 1, alive,
 * started when the route recorded it (as the dispatcher record is vetted)
 * and running `update --worker` (with its target's flag).
 */
export function workerAlive(worker: UpdateWorker, probe: ProcessProbe): boolean {
  const seen = notWorkers.get(probe) ?? new Set<string>();
  const key = `${worker.pid}@${worker.at}`;
  if (seen.has(key)) return false;
  if (startedAsRecorded(worker.pid, worker.at, probe)) return WORKER_ARGS.test(probe.args(worker.pid)?.trim() ?? "");
  // A live pid that started at another time is another process for good: no `ps` for it on every later read.
  if (probe.alive(worker.pid) && probe.startedAt(worker.pid) !== undefined) notWorkers.set(probe, seen.add(key));
  return false;
}

/** `ps` of one process in UTC and the C locale; undefined when it cannot tell. */
function ps(pid: number, field: "lstart=" | "args="): string | undefined {
  try {
    const out = execFileSync("ps", ["-ww", "-o", field, "-p", String(pid)], { encoding: "utf8", env: { ...process.env, TZ: "UTC", LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 });
    return out.trim().replace(/\s+/g, " ") || undefined;
  } catch {
    return undefined;
  }
}

/** The real probe: signal 0, then `ps` for the start time and the command line. */
export const psProbe: ProcessProbe = {
  alive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code !== "ESRCH";
    }
  },
  startedAt: (pid) => {
    const line = ps(pid, "lstart=");
    const at = line ? Date.parse(`${line} UTC`) : NaN;
    return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
  },
  args: (pid) => ps(pid, "args="),
};

/** The line of a "running" file that no live process continues. */
export const interruptedLine = (step: string): string =>
  `The update stopped at ${step ? `the ${step} step` : "its start"} and did not finish: the process that ran it ended. Run tidegap update in a terminal to finish it.`;

export interface ReadRunOptions {
  probe?: ProcessProbe;
  now?: () => Date;
}

/**
 * The field's `run`: null with no file, or a run that ended more than
 * {@link UPDATE_RUN_SHOWN_MS} ago (an interrupted one: started); a "running"
 * file that no live process continues reads as failed, `ended_at` null. The
 * worker's pid never leaves this module.
 */
export function readUpdateRun(tidegapHome: string, opts: ReadRunOptions = {}): UpdateRun | null {
  const file = readUpdateRunFile(tidegapHome);
  if (!file) return null;
  const { worker, ...run } = file;
  if (run.state === "running" && (updateLockHeld(tidegapHome) || (worker && workerAlive(worker, opts.probe ?? psProbe)))) return run;
  // An interrupted run has no end: its start counts.
  const ended = Date.parse(run.ended_at ?? run.started_at);
  const now = (opts.now?.() ?? new Date()).getTime();
  if (Number.isFinite(ended) && now - ended > UPDATE_RUN_SHOWN_MS) return null;
  return run.state === "running" ? { ...run, state: "failed", line: interruptedLine(run.step) } : run;
}
