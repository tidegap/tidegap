/**
 * The per-session delivery lock (R4): one process at a time prints and
 * claims a session's notice. Claude Code runs matching hooks in parallel,
 * and a plugin's copy of a hook stays apart from a settings copy, so with
 * both carriers on two prompt hooks (or two waiters) start for one session.
 * Each prints before it claims, so without the lock both would print.
 *
 * `~/.tidegap/sessions/delivery/<session_id>.lock` (O_EXCL, the env file's
 * lock). The prompt hook (`queue notices --hook`), plain `queue notices`
 * and the waiter's rewake step hold it from the read of the session's rows
 * to the claim transaction. A prompt hook that does not get it prints
 * nothing and exits 0; plain `queue notices` says so on stderr; a waiter
 * looks again at its next poll. No marker reader scans this folder.
 *
 * The holder writes its pid and the monotonic clock. The lock is stale
 * when that pid is gone (a holder that was killed frees it at once) or
 * after {@link DELIVERY_LOCK_STALE_MS}, the prompt hook's timeout: Claude
 * Code has dropped a prompt hook's output by then, and a hung holder never
 * blocks delivery for good. The prompt hook stops at its 5 s deadline; the
 * waiter touches the lock before its claim transaction, and one call waits at
 * most its 5 s busy timeout, so a live deliverer is never taken for stale.
 * The claim itself is once-only (an insert-if-absent): the lock decides
 * who prints.
 *
 * A holder that was killed leaves its file; the next delivery of that
 * session takes it over, and the tick removes files older than
 * {@link DELIVERY_LOCK_SWEEP_MS} ({@link sweepDeliveryLocks}).
 */

import { mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { isValidSessionId } from "@tidegap/core";

import { holderStaleness, tryFileLock, type FileLock } from "../atomic-file.js";
import { sessionsDir } from "../session/capture.js";

/** The `UserPromptSubmit` hook's timeout in `hooks/hooks.json` (10 s). */
export const DELIVERY_LOCK_STALE_MS = 10_000;

const STALENESS = holderStaleness(DELIVERY_LOCK_STALE_MS);

/** Age past which the tick removes a lock file: no live delivery holds one this long. */
export const DELIVERY_LOCK_SWEEP_MS = 60 * 60_000;

/** `~/.tidegap/sessions/delivery`. */
export function deliveryLocksDir(root: string = sessionsDir()): string {
  return join(root, "delivery");
}

const UNLOCKED: FileLock = { touch: () => {}, release: () => {} };

/**
 * Take the delivery lock of `sessionId`; undefined while another live
 * process holds it. A lock that cannot be written at all (a read-only
 * folder, an invalid id) is no reason to drop a notice: the caller then
 * delivers without it, as before the lock existed.
 */
export function takeDeliveryLock(sessionId: string, dir: string = deliveryLocksDir()): FileLock | undefined {
  if (!isValidSessionId(sessionId)) return UNLOCKED;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return tryFileLock(join(dir, sessionId), DELIVERY_LOCK_STALE_MS, STALENESS);
  } catch {
    return UNLOCKED;
  }
}

/**
 * Remove the lock files a killed holder left, older than
 * {@link DELIVERY_LOCK_SWEEP_MS}, through the lock itself (a live holder
 * keeps its file). Returns the session ids whose file went. Never throws:
 * a sweep must not fail the tick.
 */
export function sweepDeliveryLocks(dir: string = deliveryLocksDir(), now: number = Date.now()): string[] {
  const removed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return removed; // no folder yet
  }
  for (const name of names) {
    const id = name.endsWith(".lock") ? name.slice(0, -".lock".length) : "";
    if (!isValidSessionId(id)) continue;
    try {
      if (now - statSync(join(dir, name)).mtimeMs <= DELIVERY_LOCK_SWEEP_MS) continue;
      const lock = tryFileLock(join(dir, id), DELIVERY_LOCK_STALE_MS, STALENESS);
      if (!lock) continue;
      lock.release();
      removed.push(id);
    } catch {
      // gone already, or the folder is not writable
    }
  }
  return removed;
}
