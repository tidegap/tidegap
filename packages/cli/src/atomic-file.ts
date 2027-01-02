/**
 * Atomic, locked writes of the small config files more than one Tidegap
 * process edits: the env file (`setEnvFileKey`) and `channel-secrets.json`
 * (`writeSecrets`). The CLI and a running `tidegap ui` can write the same
 * file at once; each write is a read-modify-write, so without a lock the
 * second writer would drop the first one's change.
 *
 * - {@link writeTarget} resolves a symlink, so a symlinked file stays one,
 *   and creates the directory with mode 0700.
 * - {@link withFileLock} holds `<target>.lock` (O_EXCL) around the whole
 *   read-modify-write. A lock older than {@link STALE_LOCK_MS} is left by a
 *   crashed writer and is taken over: it is renamed to a name only the taker
 *   knows before it is deleted, so two writers that both find it stale cannot
 *   both get in, and a fresh lock is never deleted. A writer releases the
 *   lock only while the lock file is still its own. The wait is 5 s, or
 *   what {@link setLockWaitMs} set for this process.
 * - {@link tryFileLock} is the same lock without the wait, for a long
 *   holder (`tidegap tick`) that touches it to stay fresh.
 * - {@link writeFileAtomic} writes a temp file (0600 unless asked) in the target's
 *   directory, fsyncs it, renames it over the target and fsyncs the
 *   directory, so a reader never sees half a file and the rename survives a
 *   power loss.
 * - {@link sweepStaleTemps} removes a target's temp files that a killed
 *   writer left behind; both atomic writers call it after their rename.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, fstatSync, fsyncSync, ftruncateSync, futimesSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeSync, type Stats } from "node:fs";
import { basename, dirname, join } from "node:path";

/** A lock this old belongs to a writer that died; a real write takes milliseconds. */
export const STALE_LOCK_MS = 3_000;

/** How long a writer waits for the lock before it gives up; longer than {@link STALE_LOCK_MS}, so a crashed writer's lock never fails a write. */
const LOCK_WAIT_MS = 5_000;
const LOCK_POLL_MS = 20;

/** This process's wait budget for {@link withFileLock}. */
let lockWaitMs = LOCK_WAIT_MS;

/**
 * Set this process's lock wait budget; no argument restores the default 5 s.
 * The wait blocks the event loop, so `tidegap ui` sets a short one before it
 * serves: a busy settings file then holds every page request for at most
 * that long, and the request answers "try again". A crashed writer's lock
 * then fails page writes until it turns stale (3 s), and the next one takes
 * it over.
 */
export function setLockWaitMs(ms: number = LOCK_WAIT_MS): void {
  lockWaitMs = ms;
}

const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms: number) => Atomics.wait(SLEEP_CELL, 0, 0, ms);

/** The file a write goes to: the symlink's target, else `path`. Creates the directory (0700). */
export function writeTarget(path: string): string {
  let target = path;
  try {
    target = realpathSync(path);
  } catch {
    // Missing file: create it at `path`.
  }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  return target;
}

/** Run `fn` while holding `<target>.lock`; throws when another writer holds it longer than the wait budget (5 s unless set). */
export function withFileLock<T>(target: string, fn: () => T): T {
  const deadline = Date.now() + lockWaitMs;
  let lock: FileLock | undefined;
  while (!(lock = tryFileLock(target))) {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error("another Tidegap process is writing this file; try again");
    sleepSync(Math.min(LOCK_POLL_MS, left));
  }
  try {
    return fn();
  } finally {
    lock.release();
  }
}

/** A held `<target>.lock`. */
export interface FileLock {
  /** Move the lock's mtime to now, so a long holder is not taken for stale. */
  touch(): void;
  /** Delete the lock while it is still ours, and close it. */
  release(): void;
}

/** How a lock tells a live holder from a dead one, beyond its mtime. */
export interface LockStaleness {
  /** The text the holder writes into the lock when it takes it and at each touch. */
  stamp(): string;
  /** Stale or not from the lock's text and the age of its mtime; undefined (text not ours, unreadable) falls back to the mtime rule. */
  isStale(text: string, ageMs: number): boolean | undefined;
}

/** The system's monotonic clock in ms: the same for every process, still while the machine sleeps. */
const monotonicMs = (): number => Number(process.hrtime.bigint() / 1_000_000n);

/** False only when no process `pid` exists; signal 0 sends nothing. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * The holder writes its pid and the monotonic clock; the lock is stale when
 * that pid is gone, or when the clock reading is more than `maxMs` old or
 * ahead of now (a restart). Text in another shape falls back to the mtime.
 */
export function holderStaleness(maxMs: number): LockStaleness {
  return {
    stamp: () => `${process.pid} ${monotonicMs()}\n`,
    isStale: (text) => {
      const m = /^(\d+) (\d+)\n?$/.exec(text);
      if (!m) return undefined;
      const pid = Number(m[1]);
      const at = Number(m[2]);
      if (pid > 1 && !pidAlive(pid)) return true;
      const now = monotonicMs();
      return now < at || now - at > maxMs;
    },
  };
}

/** How many times {@link tryFileLock} opens the lock after a stale takeover before it gives up. */
const MAX_LOCK_ATTEMPTS = 8;

/**
 * One attempt at `<target>.lock`, with the stale takeover of
 * {@link withFileLock}; undefined when another process holds a lock younger
 * than `staleMs`, or when a stale lock cannot be moved away. A holder that runs longer than `staleMs` calls `touch()`
 * more often than that. With `staleness`, the lock's text decides first and
 * its mtime only when the text does not.
 */
export function tryFileLock(target: string, staleMs: number = STALE_LOCK_MS, staleness?: LockStaleness): FileLock | undefined {
  const lock = `${target}.lock`;
  // A bounded number of takeovers: a stale lock that cannot be moved (a folder this user may not write) must not spin forever.
  for (let attempt = 0; attempt < MAX_LOCK_ATTEMPTS; attempt++) {
    let fd: number;
    try {
      fd = openSync(lock, "wx", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (takeOverStale(lock, staleMs, staleness)) continue;
      return undefined;
    }
    // Write over the old text, then cut what is left of it: a holder killed between the two never leaves an empty lock.
    const stamp = () => {
      if (!staleness) return;
      ftruncateSync(fd, writeSync(fd, staleness.stamp(), 0));
    };
    try {
      stamp();
    } catch {
      // best effort: the mtime rule still holds
    }
    const mine = fstatSync(fd);
    let open = true;
    return {
      touch: () => {
        if (!open) return;
        try {
          stamp();
          const now = new Date();
          futimesSync(fd, now, now);
        } catch {
          // best effort
        }
      },
      release: () => {
        if (!open) return;
        open = false;
        // Before the close: while our descriptor is open, no new lock file can reuse our inode.
        release(lock, mine);
        closeSync(fd);
      },
    };
  }
  return undefined;
}

/** The stale rule of {@link tryFileLock} for the lock file at `path`: its text first (with `staleness`), else its mtime. Throws when it is missing. */
function lockFileStale(path: string, staleMs: number, staleness?: LockStaleness, now = Date.now()): boolean {
  const st = lstatSync(path);
  const ageMs = now - st.mtimeMs;
  if (staleness && st.isFile()) {
    let verdict: boolean | undefined;
    try {
      verdict = staleness.isStale(readFileSync(path, "utf8"), ageMs);
    } catch {
      // unreadable: the mtime decides
    }
    if (verdict !== undefined) return verdict;
  }
  return ageMs > staleMs;
}

/** True while a live holder has `<target>.lock` at `now` by the rules of {@link tryFileLock}; takes nothing. */
export function fileLockHeld(target: string, staleMs: number = STALE_LOCK_MS, staleness?: LockStaleness, now?: number): boolean {
  try {
    return !lockFileStale(`${target}.lock`, staleMs, staleness, now);
  } catch {
    return false;
  }
}

/**
 * Delete `lock` when it is stale; true when the caller should try the open
 * again at once. The lock is first renamed to a name only this writer knows,
 * so of two writers that saw it stale only one moves it. When the moved file
 * turns out to be fresh (another writer replaced the stale lock between our
 * stat and our rename), it is put back, not deleted. A symlink at the lock's
 * path is judged and moved as itself, never followed: a dangling one is not
 * "released" forever.
 */
function takeOverStale(lock: string, staleMs: number, staleness?: LockStaleness): boolean {
  const isStale = (path: string) => lockFileStale(path, staleMs, staleness);
  try {
    if (!isStale(lock)) return false;
  } catch {
    return true; // released between the open and the stat
  }
  const moved = `${lock}.${process.pid}.${randomBytes(4).toString("hex")}.stale`;
  try {
    renameSync(lock, moved);
  } catch {
    return true; // another writer moved or released it first
  }
  try {
    if (!isStale(moved)) linkSync(moved, lock);
  } catch {
    // A third writer holds the lock now; the moved one is gone for good.
  }
  try {
    unlinkSync(moved);
  } catch {
    // already gone
  }
  return true;
}

/** Delete `lock` when it is still the file this writer created. */
function release(lock: string, mine: Stats): void {
  try {
    const now = lstatSync(lock);
    if (now.ino === mine.ino && now.dev === mine.dev) unlinkSync(lock);
  } catch {
    // taken over as stale
  }
}

/** Replace `target` with `content` through a temp file (0600 unless `mode`) in its directory, fsync, rename and a directory fsync. */
export function writeFileAtomic(target: string, content: string, mode: number = 0o600): void {
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const fd = openSync(tmp, "wx", mode);
    try {
      writeSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(tmp, mode);
    renameSync(tmp, target);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // already gone
    }
    throw err;
  }
  syncDir(dirname(target));
  sweepStaleTemps(target);
}

/** A temp file older than this belongs to a writer that died; a write takes milliseconds. */
export const STALE_TEMP_MS = 5 * 60_000;

/** At most this many stale temp files are removed per write, so one write stays cheap. */
export const STALE_TEMP_MAX = 32;

/** The file operations {@link sweepStaleTemps} uses; tests inject failures. */
export interface SweepFs {
  readdir(dir: string): string[];
  lstat(path: string): Stats;
  unlink(path: string): void;
}

const NODE_SWEEP_FS: SweepFs = { readdir: (dir) => readdirSync(dir), lstat: (path) => lstatSync(path), unlink: (path) => unlinkSync(path) };

/**
 * Remove the temp files `<target>.<digits>.<alphanumerics>.tmp` that are
 * regular files (a link is never followed or removed) and older than
 * {@link STALE_TEMP_MS}, at most {@link STALE_TEMP_MAX} per call. A writer
 * killed between its temp file's create and its rename leaves one behind
 * (the statusline's `usage.json` writer, killed at Claude Code's timeout).
 * Best effort: never throws.
 */
export function sweepStaleTemps(target: string, now: number = Date.now(), fs: SweepFs = NODE_SWEEP_FS): void {
  try {
    const dir = dirname(target);
    const base = basename(target).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`^${base}\\.\\d+\\.[A-Za-z0-9]+\\.tmp$`);
    let removed = 0;
    for (const name of fs.readdir(dir)) {
      if (removed >= STALE_TEMP_MAX) break;
      if (!pattern.test(name)) continue;
      const path = join(dir, name);
      try {
        const st = fs.lstat(path);
        if (!st.isFile() || now - st.mtimeMs <= STALE_TEMP_MS) continue;
        fs.unlink(path);
        removed++;
      } catch {
        // gone already, or not ours to remove
      }
    }
  } catch {
    // the folder cannot be read: nothing to sweep
  }
}

/** Make a rename in `dir` durable. Best effort: some platforms cannot open or fsync a directory. */
function syncDir(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // not supported here
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
