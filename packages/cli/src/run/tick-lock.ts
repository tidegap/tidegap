/**
 * The tick lock, `<ledger>.tick.lock`: one process works on a ledger at a
 * time. Its text names the holder, by pid and start time, so a holder that
 * lives keeps the lock however old the file is (the machine slept, the
 * process hung), and one that died loses it at once. A lock with another text
 * (an older version, the updater) is judged by its age.
 */

import { ownProcess, processExists, tickGone } from "@tidegap/core";
import { lstatSync, readFileSync } from "node:fs";
import { platform } from "node:os";

import { fileLockHeld, tryFileLock, type FileLock, type LockStaleness } from "../atomic-file.js";
import type { ProbeExec } from "../platform/probe.js";
import { processStartedAt } from "./child-identity.js";

/** A tick lock this old, whose holder cannot be judged, belongs to a tick that died; a running tick touches it every {@link TICK_LOCK_TOUCH_MS}. */
export const TICK_LOCK_STALE_MS = 60_000;
const TICK_LOCK_TOUCH_MS = 10_000;

function holderRule(exec?: ProbeExec): LockStaleness {
  return {
    stamp: () => `${process.pid} ${ownProcess().started_at}\n`,
    isStale: (text, ageMs) => {
      const m = /^(\d+) (\S+)\n?$/.exec(text);
      const pid = Number(m?.[1]);
      // Our own pid: another tick of this process, which touches the file, or one that had our pid before.
      if (!m || pid === process.pid) return undefined;
      if (!processExists(pid)) return true;
      // Touched lately: no need to ask `ps`.
      if (ageMs <= TICK_LOCK_STALE_MS) return false;
      return tickGone(
        { pid, started_at: m[2] },
        { self: ownProcess(), platform: platform(), exists: processExists, startedAt: (p) => processStartedAt(p, exec) },
      );
    },
  };
}

const lockTarget = (dbPath: string) => `${dbPath}.tick`;

/** Take the tick lock and keep it fresh until `release`; undefined while another tick has it. Throws when the lock cannot be opened. */
export function takeTickLock(dbPath: string, exec?: ProbeExec): Pick<FileLock, "release"> | undefined {
  const lock = tryFileLock(lockTarget(dbPath), TICK_LOCK_STALE_MS, holderRule(exec));
  if (!lock) return undefined;
  const touch = setInterval(() => lock.touch(), TICK_LOCK_TOUCH_MS);
  touch.unref();
  return {
    release: () => {
      clearInterval(touch);
      lock.release();
    },
  };
}

/** A running tick that did not touch its lock for this long gives no sign of life. */
const SILENT_MS = 2 * 60_000;

/** The process that has the tick lock and gives no sign of life at `now`, and since when; undefined while the holder does, or nothing holds it. */
export function silentTick(dbPath: string, now: Date, exec?: ProbeExec): { pid: number; since: Date } | undefined {
  if (!tickRunning(dbPath, now, exec)) return undefined;
  const path = `${lockTarget(dbPath)}.lock`;
  try {
    const since = lstatSync(path).mtime;
    const pid = Number(/^(\d+) /.exec(readFileSync(path, "utf8"))?.[1]);
    return pid > 0 && now.getTime() - since.getTime() > SILENT_MS ? { pid, since } : undefined;
  } catch {
    return undefined; // released meanwhile
  }
}

/** Whether a Node tick runs on this ledger at `now`: its tick lock is there and not stale. */
export function tickRunning(dbPath: string, now: Date = new Date(), exec?: ProbeExec): boolean {
  return dbPath !== ":memory:" && fileLockHeld(lockTarget(dbPath), TICK_LOCK_STALE_MS, holderRule(exec), now.getTime());
}
