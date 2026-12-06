/**
 * Size-bounded daemon logs (KTD9): the process that writes a default log
 * (`~/.tidegap/logs/tick.log`, `ui-tick.log`, `channels.log`) rotates it
 * between its own writes. Above {@link LOG_ROTATE_BYTES} the file is copied
 * to `<name>.1` (replacing an older one) and truncated in place: launchd,
 * systemd and the page's dispatcher open these files for append, so the next
 * write of every descriptor lands at offset 0.
 *
 * Only a default log is touched: stdout or stderr must be that very file
 * (same device and inode, not a link to it, not hard-linked). A terminal, a
 * pipe, `/dev/null`, a file the user chose and a link are left alone. Any
 * error (a read-only folder, a full disk, `EACCES`) leaves the log as it was
 * and prints nothing; this process then waits 15 minutes before it tries
 * that log again.
 */

import {
  closeSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statfsSync,
  writeSync,
  type Stats,
} from "node:fs";
import { dirname, join } from "node:path";

import { resolveTidegapHome } from "@tidegap/core";

import { tryFileLock, type FileLock } from "../atomic-file.js";

/** A log above this size is rotated: 5 MiB. */
export const LOG_ROTATE_BYTES = 5 * 1024 * 1024;

/** A rotation lock older than this belongs to a process that died mid-copy. */
const ROTATE_LOCK_STALE_MS = 60_000;

/** After a failed rotation this process waits this long before it tries again (the listener checks before each Bot API call). */
const RETRY_AFTER_FAILURE_MS = 15 * 60_000;

const CHUNK = 1024 * 1024;

/** Per log path, when this process last failed to rotate it (monotonic ms). */
const failedAt = new Map<string, number>();

export interface RotateOptions {
  /** The logs folder; default `~/.tidegap/logs`. */
  logDir?: string;
  /** Default {@link LOG_ROTATE_BYTES}. */
  limit?: number;
  /** The descriptors that may be the log; default stdout and stderr. */
  fds?: readonly number[];
  /** How long this process waits after a failed rotation of a log before it tries again; default 15 minutes. */
  retryAfterMs?: number;
  /** A descriptor's `/proc/self/fdinfo` text, undefined where there is none; default the real one (Linux). */
  fdInfo?: (fd: number) => string | undefined;
}

/**
 * Rotate this process's log when it is one of the default logs `names` and
 * is above the limit. Returns the rotated path, else undefined. Never throws.
 * Below the limit it costs one `fstat` per descriptor.
 */
export function rotateOwnLog(names: readonly string[], opts: RotateOptions = {}): string | undefined {
  const limit = opts.limit ?? LOG_ROTATE_BYTES;
  try {
    const outs = (opts.fds ?? [1, 2]).map((fd) => ({ fd, st: fstatOrUndefined(fd) }));
    for (const { st: out } of outs) {
      if (!out?.isFile() || out.size <= limit) continue;
      // Silent: a 0.17 home's notice is printed by the command, not here.
      const dir = opts.logDir ?? join(resolveTidegapHome({ warn: () => {} }), "logs");
      for (const name of names) {
        const path = join(dir, name);
        const st = lstatSync(path, { throwIfNoEntry: false });
        if (!st?.isFile() || !sameFile(st, out)) continue;
        // A hard link may be a file the user keeps; every descriptor of ours on the log must append.
        if (st.nlink !== 1 || outs.some((o) => o.st && sameFile(o.st, st) && !appendMode(o.fd, opts.fdInfo ?? procFdInfo))) return undefined;
        const failed = failedAt.get(path);
        if (failed !== undefined && performance.now() - failed < (opts.retryAfterMs ?? RETRY_AFTER_FAILURE_MS)) return undefined;
        const result = rotateFile(path, st.ino, limit);
        if (result === "failed") failedAt.set(path, performance.now());
        else failedAt.delete(path);
        return result === "rotated" ? path : undefined;
      }
    }
  } catch {
    // left as it was
  }
  return undefined;
}

const sameFile = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;

function fstatOrUndefined(fd: number) {
  try {
    return fstatSync(fd);
  } catch {
    return undefined;
  }
}

/**
 * False only when the descriptor is known not to append (Linux shows its
 * flags in `/proc`): truncating under it would leave a hole of NULs at its
 * next write. Where the flags cannot be read (macOS), the default logs'
 * openers (launchd, systemd `append:`, the dispatcher) all append; a log
 * that starts with a NUL shows a writer that did not, and is not rotated
 * again (see {@link rotateFile}).
 */
function appendMode(fd: number, fdInfo: (fd: number) => string | undefined): boolean {
  const flags = /^flags:\s*([0-7]+)/m.exec(fdInfo(fd) ?? "")?.[1];
  return flags === undefined || (parseInt(flags, 8) & 0o2000) !== 0;
}

function procFdInfo(fd: number): string | undefined {
  try {
    return readFileSync(`/proc/self/fdinfo/${fd}`, "utf8");
  } catch {
    return undefined;
  }
}

type RotateResult = "rotated" | "skipped" | "failed";

/**
 * Copy `path` to `<path>.1` and truncate it, under `<path>.rotate.lock` so
 * two processes never both copy. Order: the copy is complete and renamed
 * over `.1` before the truncation, so a crash between the two leaves the
 * whole log in place, and the next run copies it again (the new `.1` is a
 * superset of the one it replaces: nothing lost, nothing twice). Bytes that
 * arrive during the copy are added to `.1`; the last read before the
 * truncation is the syscall just before it, so only bytes another process
 * appends between those two calls can be lost.
 *
 * It does not copy when `.1` is a folder or another special file, when the
 * disk has no room for the copy, or when the log starts with a NUL (a
 * writer without append left a hole after an earlier truncation: another
 * rotation would replace the good `.1` with that hole). `.1` that is a link
 * is replaced, never written through.
 */
function rotateFile(path: string, ino: number, limit: number): RotateResult {
  if (!lockUsable(`${path}.rotate.lock`)) return "failed";
  const lock = tryFileLock(`${path}.rotate`, ROTATE_LOCK_STALE_MS);
  if (!lock) return "skipped";
  const tmpPath = `${path}.1.tmp`;
  let src: number | undefined;
  let dst: number | undefined;
  let renamed = false;
  try {
    src = openSync(path, "r+");
    const st = fstatSync(src);
    // Another process rotated it, or replaced the file, since our check.
    if (st.ino !== ino || st.size <= limit) return "skipped";
    const buf = Buffer.allocUnsafe(CHUNK);
    if (readSync(src, buf, 0, 1, 0) === 1 && buf[0] === 0) return "failed";
    const old = lstatSync(`${path}.1`, { throwIfNoEntry: false });
    if (old && !old.isFile() && !old.isSymbolicLink()) return "failed";
    const disk = statfsSync(dirname(path));
    if (disk.bavail * disk.bsize < st.size + CHUNK) return "failed";
    rmSync(tmpPath, { force: true });
    dst = openSync(tmpPath, "wx", 0o600);
    fchmodSync(dst, 0o600);
    let copied = copyFrom(src, dst, 0, buf, lock);
    fsyncSync(dst);
    renameSync(tmpPath, `${path}.1`);
    renamed = true;
    copied = copyFrom(src, dst, copied, buf, lock);
    fsyncSync(dst);
    copyFrom(src, dst, copied, buf, lock);
    ftruncateSync(src, 0);
    return "rotated";
  } catch {
    try {
      if (!renamed) rmSync(tmpPath, { force: true });
    } catch {
      // a folder of that name: left alone
    }
    return "failed";
  } finally {
    if (dst !== undefined) closeSync(dst);
    if (src !== undefined) closeSync(src);
    lock.release();
  }
}

/**
 * The lock path is free or a plain file: the lock code does not handle a
 * link or a folder there (a link to nowhere would make it retry for ever).
 * A lock file dated more than a stale period in the future is from before
 * the clock was set back, and is removed, or it would stop every rotation
 * until the clock reached it.
 */
function lockUsable(lockPath: string): boolean {
  const st = lstatSync(lockPath, { throwIfNoEntry: false });
  if (!st) return true;
  if (!st.isFile()) return false;
  if (st.mtimeMs - Date.now() > ROTATE_LOCK_STALE_MS) rmSync(lockPath, { force: true });
  return true;
}

/** Append `src` from `from` to its current end onto `dst`, keeping the lock fresh; returns the new end. */
function copyFrom(src: number, dst: number, from: number, buf: Buffer, lock: FileLock): number {
  let pos = from;
  for (;;) {
    const n = readSync(src, buf, 0, CHUNK, pos);
    if (n === 0) return pos;
    let off = 0;
    while (off < n) off += writeSync(dst, buf, off, n - off);
    pos += n;
    lock.touch();
  }
}
