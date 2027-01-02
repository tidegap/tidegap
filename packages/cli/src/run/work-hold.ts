/**
 * Keeps every tick away from a ledger while `tidegap update` replaces the
 * program or `tidegap install` reloads the tick agent. A tick is kept out
 * twice: by the tick lock, and by the right to start work in the ledger
 * (`work_owner`), which also stops a tick that believes it has the lock.
 *
 * Every module is loaded at the start: the update replaces the files of the
 * program while it holds the ledger.
 */

import { ownProcess, processExists, releaseWorkRight, stripControlChars, takeWorkRight, TaskStore, tickGone, WORK_BEAT_MS, type WorkOwner } from "@tidegap/core";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

import type { ProbeExec } from "../platform/probe.js";
import { processStartedAt } from "./child-identity.js";
import type { LiveWork } from "./live-work.js";
import { takeTickLock, tickRunning } from "./tick-lock.js";

const ledgerError = (err: unknown): LiveWork => ({ why: "ledger", error: stripControlChars(err instanceof Error ? err.message : String(err)) });

/** The tasks with a live run: each `running` row, and each run whose process is not known to have ended. */
function liveRuns(store: TaskStore): string[] {
  const ids = [...store.list({ status: "running" }), ...store.runRegister().values()].map((run) => stripControlChars(run.taskId));
  return [...new Set(ids)].sort();
}

/** What works on a ledger now; undefined when nothing does. Never creates the ledger. */
export function liveWork(dbPath: string): LiveWork | undefined {
  if (existsSync(dbPath)) {
    let store: TaskStore | undefined;
    try {
      store = new TaskStore({ dbPath });
      const ids = liveRuns(store);
      if (ids.length > 0) return { why: "runs", ids };
    } catch (err) {
      return ledgerError(err);
    } finally {
      store?.close();
    }
  }
  return tickRunning(dbPath) ? { why: "tick" } : undefined;
}

/** The longest wait between two tries of {@link releaseLater}. */
const RELEASE_RETRY_MAX_MS = 60_000;

/**
 * Give back a right that the ledger kept at the release. Without this, a
 * process that lives on (the page server) would keep every tick from work.
 * It tries again until the right is gone or another holder has it, on a timer
 * that does not hold the process: when that ends, the next tick sees it.
 */
function releaseLater(dbPath: string, id: string, waitMs = 1_000): void {
  setTimeout(() => {
    if (!existsSync(dbPath)) return;
    let store: TaskStore | undefined;
    try {
      // Short: a wait for the ledger blocks the whole process.
      store = new TaskStore({ dbPath, busyTimeoutMs: 100 });
      releaseWorkRight(store, id);
    } catch (err) {
      const nextMs = Math.min(2 * waitMs, RELEASE_RETRY_MAX_MS);
      if (waitMs < RELEASE_RETRY_MAX_MS && nextMs === RELEASE_RETRY_MAX_MS) {
        console.warn(`[tidegap] no task starts, because this process (${process.pid}) cannot give the ledger back: ${stripControlChars(err instanceof Error ? err.message : String(err))}. It tries again every minute; to start tasks sooner, end it`);
      }
      releaseLater(dbPath, id, nextMs);
    } finally {
      store?.close();
    }
  }, waitMs).unref();
}

export interface WorkHold {
  /** Let ticks work again; a second call does nothing. */
  release: () => void;
}

/** Keep every tick away from a ledger until `release`, or say what works on it. Never creates the ledger. */
export function holdWork(dbPath: string, kind: Exclude<WorkOwner["kind"], "tick">, exec?: ProbeExec): WorkHold | LiveWork {
  const undo: (() => void)[] = [];
  const release = () => {
    for (const step of undo.splice(0).reverse()) {
      try {
        step();
      } catch {
        // the next tick sees that this process has ended
      }
    }
  };
  const refuse = (work: LiveWork): LiveWork => {
    release();
    return work;
  };
  try {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    const lock = takeTickLock(dbPath, exec);
    if (!lock) return liveWork(dbPath) ?? { why: "tick" };
    undo.push(lock.release);
    // Without a ledger the lock alone keeps a tick out.
    if (!existsSync(dbPath)) return { release };
    const store = new TaskStore({ dbPath });
    undo.push(() => store.close());
    const owner = { id: randomUUID(), ...ownProcess(), kind };
    const ended = (holder: WorkOwner) => tickGone(holder, { self: ownProcess(), platform: process.platform, exists: processExists, startedAt: (pid) => processStartedAt(pid, exec) });
    const take = () => takeWorkRight(store, owner, ended);
    if (!take()) return refuse({ why: "tick" });
    undo.push(() => {
      try {
        releaseWorkRight(store, owner.id);
      } catch {
        releaseLater(dbPath, owner.id);
      }
    });
    // After the right is taken: from here on no run can start.
    const ids = liveRuns(store);
    if (ids.length > 0) return refuse({ why: "runs", ids });
    const beat = setInterval(() => {
      try {
        take();
      } catch {
        // a busy ledger: the next beat marks it
      }
    }, WORK_BEAT_MS);
    beat.unref();
    undo.push(() => clearInterval(beat));
    return { release };
  } catch (err) {
    return refuse(ledgerError(err));
  }
}
