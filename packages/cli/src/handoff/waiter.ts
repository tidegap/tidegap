/**
 * The wake waiter: `tidegap queue notices --wait --rewake`, started by the
 * plugin's `Stop` hook (`hooks/session-wake.sh`, Claude Code `asyncRewake`)
 * when the session has a wake marker. It waits in the background for a
 * task queued with wake to finish, then prints the session's notice to
 * stderr, claims it (`notified`, `via: "rewake"`) and exits 2, which wakes
 * the idle session with the notice. Every other way out exits 0 and leaves
 * the notice to the prompt hook.
 *
 * - One waiter per session: each writes its pid to
 *   `~/.tidegap/sessions/waiters/<session_id>.pid` (a temporary name renamed
 *   into place), so the newest wins; an older one that finds another pid
 *   there exits 0 at its next poll. Only that file ranks the waiters: one
 *   that finds the file missing writes it again and keeps waiting, so a
 *   wake enqueue (which refreshes the marker) never ends a waiter. The
 *   file is removed on every way out while it still names this process.
 * - It polls every {@link WAITER_POLL_MS}. When the ledger's `data_version`
 *   changed (another connection committed), it reads the ledger's change
 *   counter and the notices' start key (two one-row reads), and reads the
 *   session's rows only when one of them moved: a commit that wrote only
 *   meta (the tick's readiness, the channels heartbeat) costs no more. The
 *   notice window also moves with the clock, so a commit it did not read
 *   for is read for anyway once {@link TIME_CHECK_MS} passed since its last
 *   read, with or without a later commit.
 * - It stops when its `claude` ancestor is gone (the pid no longer runs the
 *   same process: owner, start time and name are compared, not the pid
 *   alone; a process table it cannot read 3 times in a row counts as gone,
 *   the start look included: an unreadable start look, the walk up to the
 *   `claude` process or its row, is taken again after a poll),
 *   when that process now runs another session (`/clear`, `/resume`: its
 *   capture file names another id) and at {@link WAITER_LIMIT_MS}, under
 *   the hook's timeout ({@link WAKE_HOOK_TIMEOUT_S}, 23 days).
 * - Started by the hook (`TIDEGAP_HOOK_PID` names the hook's shell), it also
 *   stops when that shell ends: the pid is gone, runs another process, or
 *   has a new parent (the shell's own parent ended). The same poll reads
 *   both processes, and the same 3-unreadable-looks rule applies. Without
 *   the variable (started by hand, an older plugin) this rule is off.
 * - Only a completed or failed wake task wakes; a cancel never does. A run
 *   of a bound job wakes only when the job sweep's `session_notice` event
 *   says `wake` (a failure under `failures`, a match under `match`).
 * - It never wakes before {@link WAKE_FLOOR_MS} after its start: a notice
 *   ready sooner waits for that time, while every exit-0 way out stays
 *   immediate. Claude Code holds a quick exit 2 for the next turn once
 *   background hooks woke the session 8 times in a row, but never a hook
 *   run of 60 s or more, and the hook's shell started before the waiter.
 * - The notice is written first, and claimed only once the write reached the
 *   hook's pipe, so a hook that is gone never gets a claimed notice it
 *   cannot pass on. Every claim and read mark of the delivery is one
 *   transaction (`claimDelivery`), the last ledger write before the exit:
 *   a waiter killed before it commits leaves the notice for the prompt hook
 *   or the next waiter. After the commit it only removes the notice marker
 *   (when nothing is left), releases the lock and exits; it does not close
 *   the store, and its connection runs no automatic checkpoint. The claim
 *   is insert-if-absent: a wake task the prompt hook claimed first makes
 *   the waiter exit 0 with nothing written.
 * - The read, the write and the claims run under the session's delivery
 *   lock (`delivery-lock.ts`), so a prompt hook or a second waiter of the
 *   same session never prints the same notice. A waiter that finds the
 *   lock held looks again at its next poll.
 * - It removes the wake marker when the session has nothing left to wait
 *   for (`sessionHasWaitWork`: no wake task unfinished or waiting for its
 *   result file, no unclaimed wake notice, no active job bound to it), then
 *   reads once more and puts it back for work added meanwhile. After a wake
 *   it leaves the marker: the woken turn's Stop starts a waiter that finds
 *   nothing to wait for and removes it, and the tick sweep removes such a
 *   marker at its next pass. The markers belong to the default ledger: a
 *   waiter on another ledger (`--db`) removes none.
 * - While it waits, it sets its marker's time to now about once per
 *   {@link MARKER_REFRESH_MS}, so the tick sweep's 7-day rule never removes
 *   the marker of a session it still serves. It never writes a missing
 *   marker back: the one that removed it decided.
 */

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { isValidSessionId, noticeWakes, removeWakeMarkerUnlessPending, SESSION_NOTICES_SINCE_META_KEY, sessionHasWaitWork, TaskStore, wakeMarkerPath } from "@tidegap/core";
import type { DeliveryClaim, SessionNotice } from "@tidegap/core";

import type { FileLock } from "../atomic-file.js";
import { hookSessionId } from "../commands/queue.js";
import { defaultDbPath, isDefaultLedger } from "../commands/tick.js";
import { findAncestorPid, parsePsEntry, readCapture, sessionsDir, type PsEntry } from "../session/capture.js";
import { deliveryLocksDir, takeDeliveryLock } from "./delivery-lock.js";
import { removeNoticeMarker, renderNoticeBlock } from "./notices.js";

/** How often the waiter checks the ledger, its pid file and its `claude` process. */
export const WAITER_POLL_MS = 5_000;
/**
 * The Stop hook's `timeout` in seconds: 23 days. `hooks/hooks.json` holds
 * the same number (a test pins it). It stays under 2^31-1 ms (24.85 days):
 * a longer timer delay fires at once.
 */
export const WAKE_HOOK_TIMEOUT_S = 1_987_200;
/**
 * The earliest wake, counted from the waiter's start: 61 s. Claude Code
 * (hooks reference, "Stop"; changelog 2.1.333) ends the turn instead of
 * waking after Stop-hook wakes continued it 8 times in a row
 * (`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`), and holds the hook's output for the
 * next turn. An `asyncRewake` hook that ran 60 s or more is exempt from
 * that cap, whatever other hooks counted. The cap counts the hook's run
 * from its shell's start, which comes before the waiter's, so 61 s of the
 * waiter's own clock is past 60 s of the hook's.
 */
export const WAKE_FLOOR_MS = 61_000;
/** The waiter gives up 10 minutes before the Stop hook's timeout. */
export const WAITER_LIMIT_MS = WAKE_HOOK_TIMEOUT_S * 1_000 - 10 * 60_000;
/**
 * After a commit that moved no task, job or event, the waiter still reads the
 * session's rows once its last read is this old, at that poll even when no
 * other commit comes: the notice window and the result-file window end by
 * the clock alone, and a ledger whose counter triggers an older writer
 * dropped moves only `data_version`. A notice that ages out ends the wait at
 * most this much later than with a read on every commit.
 */
export const TIME_CHECK_MS = 100_000;
/** How often a waiter sets its wake marker's time to now. */
export const MARKER_REFRESH_MS = 3_600_000;
/** Exit codes: 2 wakes the session (asyncRewake); 0 leaves the notice to the prompt hook. */
export const WAKE_EXIT = { idle: 0, wake: 2 } as const;
/** Polls in a row with an unreadable process table that count as the `claude` process gone. */
const UNKNOWN_IDENTITY_LIMIT = 3;

/** Why the waiter stopped (tests and logs). */
export type WaiterOutcome =
  | "woke"
  | "no-session"
  | "no-marker"
  | "no-ledger"
  | "no-claude"
  | "no-pid-file"
  | "nothing-pending"
  | "claimed-elsewhere"
  | "replaced"
  | "claude-gone"
  | "hook-gone"
  | "session-changed"
  | "no-reader"
  | "limit"
  | "stopped"
  | "error";

export interface WakeWaiterResult {
  exitCode: 0 | 2;
  outcome: WaiterOutcome;
  /** Tasks this waiter claimed. */
  claimed: string[];
}

/** What tells a running process apart from a later one with the same pid. */
export interface ProcIdentity {
  /** The parent pid: it changes when the process's parent ends. */
  ppid: number;
  /** Its owner, start time and command. */
  id: string;
}

/** The process facts the waiter needs. Tests describe processes that do not exist. */
export interface WaiterProcess {
  /** This process's pid. */
  pid: number;
  /**
   * The nearest ancestor `claude` process of this user, or undefined when
   * there is none; throws when the process table could not be read.
   */
  claudePid(): number | undefined;
  /**
   * One look at the process table per pid in `pids`, answers in the same
   * order: its identity, undefined when the pid does not run, null when it
   * cannot tell (the process table could not be read).
   */
  identity(pids: readonly number[]): (ProcIdentity | undefined | null)[];
  /** The session the `claude` process runs now (its capture file); default `readCapture`. */
  session?(pid: number): string | undefined;
}

/** True when `pid` runs no process this user can signal: gone, or reused by another user. */
function pidGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ESRCH" || code === "EPERM";
  }
}

/**
 * One `ps -o pid=,ppid=,uid=,lstart=,comm= -p <pid>` per pid (on macOS a
 * `ps` naming several pids reads the whole process table), whitespace
 * collapsed. A pid missing from a `ps` that ran is gone. A failed `ps` (a
 * timeout under load, a failed fork, or a gone pid) keeps a complete row
 * it printed (a row cut off by the timeout has no newline, so a shortened
 * identity never reads as another process) and is null for a pid that
 * still runs, so one bad poll does not end the wait.
 */
export function psIdentity(pids: readonly number[]): (ProcIdentity | undefined | null)[] {
  return pids.map(psOne);
}

function psOne(pid: number): ProcIdentity | undefined | null {
  let out: string;
  let ran = true;
  try {
    out = execFileSync("ps", ["-o", "pid=,ppid=,uid=,lstart=,comm=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch (err) {
    const printed = (err as { stdout?: unknown }).stdout;
    out = typeof printed === "string" ? printed : "";
    ran = false;
  }
  const lines = out.split("\n");
  // A failed `ps` keeps only complete lines: the text after the last newline is a row cut off.
  if (!ran) lines.pop();
  for (const line of lines) {
    const m = /^(\d+)\s+(\d+)\s+(\S.*)$/.exec(line.trim());
    if (m && Number(m[1]) === pid) return { ppid: Number(m[2]), id: m[3]!.replace(/\s+/g, " ") };
  }
  return ran || pidGone(pid) ? undefined : null;
}

/**
 * The highest pid the system hands out (macOS 99998, Linux at most
 * 4194304). `ps -p` with a larger value prints no rows at all, so such a
 * value would also hide the `claude` process.
 */
const PID_MAX = process.platform === "darwin" ? 99_999 : 4_194_304;

/** The hook shell's pid from `TIDEGAP_HOOK_PID`: digits only, above 1, within {@link PID_MAX}; anything else is undefined. */
function parseHookPid(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d{1,10}$/.test(raw)) return undefined;
  const pid = Number(raw);
  return pid > 1 && pid <= PID_MAX ? pid : undefined;
}

/** True when two looks name the same process with the same parent. */
function sameProcess(a: ProcIdentity, b: ProcIdentity): boolean {
  return a.id === b.id && a.ppid === b.ppid;
}

let stderrGuarded = false;

/**
 * Write the notice to stderr; true once it reached the pipe. A pipe with no
 * reader (the hook's shell is gone) gives false, and its error does not
 * end the process.
 */
function writeStderr(text: string): Promise<boolean> {
  if (!stderrGuarded) {
    stderrGuarded = true;
    process.stderr.on("error", () => {});
  }
  return new Promise((ok) => {
    try {
      process.stderr.write(`${text}\n`, (err) => ok(!err));
    } catch {
      ok(false);
    }
  });
}

/**
 * One step of the walk up to the `claude` process (`ps -o uid=,ppid=,comm=
 * -p <pid>`). A failed `ps` for a pid that still runs (a timeout under
 * load) throws, so the waiter tells an unreadable look from no `claude`.
 */
function ancestorPs(pid: number): PsEntry | undefined {
  let out: string;
  try {
    out = execFileSync("ps", ["-o", "uid=,ppid=,comm=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    if (pidGone(pid)) return undefined;
    throw new Error(`ps could not read pid ${pid}`);
  }
  return parsePsEntry(out);
}

export const defaultWaiterProcess: WaiterProcess = {
  pid: process.pid,
  claudePid: () => findAncestorPid("claude", { ps: ancestorPs }),
  identity: psIdentity,
};

export interface WakeWaiterOptions {
  db?: string;
  /** The hook's stdin JSON; only its `session_id` is read. */
  hookInput?: string;
  /**
   * `TIDEGAP_HOOK_PID` as given: the pid of the Stop hook's shell. The
   * waiter ends with that shell. Not digits, 0, 1 or above the pid limit: ignored.
   */
  hookPid?: string;
  /** `~/.tidegap/sessions` (tests). */
  dir?: string;
  /** Stops the wait (SIGTERM, SIGINT, SIGHUP in the CLI): exit 0. */
  signal?: AbortSignal;
  /**
   * Where the notice goes; default stderr. False (or a promise of false)
   * means it did not reach a reader: nothing is claimed.
   */
  stderr?: (text: string) => boolean | Promise<boolean>;
  /** Tests: the process facts, the clock and the sleep between polls. */
  proc?: WaiterProcess;
  now?: () => Date;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  pollMs?: number;
  limitMs?: number;
  /** The earliest wake after the start; default {@link WAKE_FLOOR_MS}. */
  minWakeMs?: number;
  openStore?: (dbPath: string) => TaskStore;
}

/** A sleep that ends early when `signal` aborts. */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((ok) => {
    if (signal?.aborted) return ok();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      ok();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** The pid a waiter pid file names, or undefined when it is missing or not one complete line of digits. */
function readPid(path: string): number | undefined {
  try {
    const m = /^(\d+)\n$/.exec(readFileSync(path, "utf8"));
    return m ? Number(m[1]) : undefined;
  } catch {
    return undefined;
  }
}

/** Write this waiter's pid file: a new file under a temporary name, renamed into place. */
function writePid(dir: string, path: string, pid: number): boolean {
  const tmp = join(dir, `.${pid}.${Date.now()}.tmp`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(tmp, `${pid}\n`, { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
    return true;
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      // never written
    }
    return false;
  }
}

/** True when a regular file is at `path` (a link is not followed). */
function isFile(path: string | undefined): path is string {
  if (!path) return false;
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** Set the marker's time to `at`; a missing marker or a link is left alone. */
function touchMarker(path: string, at: Date): void {
  if (!isFile(path)) return;
  try {
    utimesSync(path, at, at);
  } catch {
    // a read-only folder, or removed meanwhile: the marker keeps its age
  }
}

/**
 * Run the waiter of the session named in `hookInput`. Never throws: every
 * failure is a `0` exit, so the prompt hook keeps the notice.
 */
export async function runWakeWaiter(opts: WakeWaiterOptions = {}): Promise<WakeWaiterResult> {
  const idle = (outcome: WaiterOutcome, claimed: string[] = []): WakeWaiterResult => ({ exitCode: WAKE_EXIT.idle, outcome, claimed });
  const proc = opts.proc ?? defaultWaiterProcess;
  const now = opts.now ?? (() => new Date());
  const sleep = opts.sleep ?? abortableSleep;
  const pollMs = opts.pollMs ?? WAITER_POLL_MS;
  const limitMs = opts.limitMs ?? WAITER_LIMIT_MS;
  const minWakeMs = opts.minWakeMs ?? WAKE_FLOOR_MS;
  const stderr = opts.stderr ?? writeStderr;
  const root = opts.dir ?? sessionsDir();
  const wakeDir = join(root, "wake");
  const noticeDir = join(root, "notices");
  const waitersDir = join(root, "waiters");
  const locksDir = deliveryLocksDir(root);

  const sessionId = hookSessionId(opts.hookInput);
  if (!sessionId || !isValidSessionId(sessionId)) return idle("no-session");
  const marker = wakeMarkerPath(sessionId, wakeDir);
  if (!isFile(marker)) return idle("no-marker");
  const dbPath = opts.db ?? defaultDbPath();
  if (dbPath !== ":memory:" && !existsSync(dbPath)) return idle("no-ledger");
  // Tidegap's hooks read the default ledger only: another one's waiter may wake, but leaves the markers alone.
  const ownsMarkers = isDefaultLedger(dbPath);
  // No start-time check: `claude` is this waiter's live ancestor, and a `ps` per poll would cost more than it tells.
  const sessionOf = (pid: number): string | undefined =>
    proc.session ? proc.session(pid) : readCapture(pid, root, () => undefined)?.sessionId;
  const hookPid = parseHookPid(opts.hookPid);
  let claude: { pid: number; identity: string; session: string | undefined } | undefined;
  let hook: { pid: number; identity: ProcIdentity } | undefined;
  // The start look. One it cannot read (a slow `ps` under load) is taken
  // again after a poll; 3 unreadable looks in a row end it, as in the wait.
  for (let look = 1; ; look++) {
    claude = undefined;
    hook = undefined;
    let unread = false;
    try {
      const pid = proc.claudePid();
      if (pid !== undefined && pid > 1) {
        const [seen, hookAt] = proc.identity(hookPid === undefined ? [pid] : [pid, hookPid]);
        if (seen?.id) claude = { pid, identity: seen.id, session: sessionOf(pid) };
        if (hookPid !== undefined && hookAt?.id) hook = { pid: hookPid, identity: hookAt };
        unread = seen === null || (claude !== undefined && hookPid !== undefined && hookAt === null);
      }
    } catch {
      unread = true;
    }
    if (!unread || look >= UNKNOWN_IDENTITY_LIMIT) break;
    await sleep(pollMs, opts.signal);
    if (opts.signal?.aborted) return idle("stopped");
  }
  if (!claude) return idle("no-claude");
  if (hookPid !== undefined && !hook) return idle("hook-gone");

  const start = now().getTime();
  // The session's turn just ended: the marker's age (for the tick sweep) counts from here.
  if (ownsMarkers) touchMarker(marker, now());
  let refreshedAt = start;
  const pidPath = join(waitersDir, `${sessionId}.pid`);
  if (!writePid(waitersDir, pidPath, proc.pid)) return idle("no-pid-file");

  let store: TaskStore | undefined;
  let delivered = false;
  try {
    // No automatic checkpoint inside the claim's COMMIT: nothing may run between that commit and the exit.
    store = opts.openStore ? opts.openStore(dbPath) : new TaskStore({ dbPath, walAutocheckpoint: false });
    let version: number | undefined;
    let lastReadState: string | undefined;
    let lastReadAt = 0;
    /** A commit came since the last read and was not read for. */
    let skipped = false;
    let unknown = 0;
    for (;;) {
      if (opts.signal?.aborted) return idle("stopped");
      const named = readPid(pidPath);
      if (named === undefined) {
        // Another waiter removed it as it ended (a newer one that finished,
        // or an older one whose read raced this one's rename): this waiter
        // still serves the session, so it takes the file back.
        if (!writePid(waitersDir, pidPath, proc.pid)) return idle("no-pid-file");
      } else if (named !== proc.pid) {
        return idle("replaced");
      }
      const [seen, hookNow] = proc.identity(hook ? [claude.pid, hook.pid] : [claude.pid]);
      if (seen !== null && seen?.id !== claude.identity) return idle("claude-gone");
      if (hook && hookNow !== null && !(hookNow && sameProcess(hookNow, hook.identity))) return idle("hook-gone");
      if (seen === null || (hook && hookNow === null)) {
        if (++unknown >= UNKNOWN_IDENTITY_LIMIT) return idle(seen === null ? "claude-gone" : "hook-gone");
      } else {
        unknown = 0;
      }
      const runs = sessionOf(claude.pid);
      if (runs !== undefined && runs !== sessionId && runs !== claude.session) return idle("session-changed");
      const at = now().getTime();
      const elapsed = at - start;
      if (elapsed >= limitMs) return idle("limit");
      if (ownsMarkers && at - refreshedAt >= MARKER_REFRESH_MS) {
        refreshedAt = at;
        touchMarker(marker, new Date(at));
      }
      let v: number | undefined;
      try {
        v = store.dataVersion();
      } catch {
        v = undefined;
      }
      let nextMs = pollMs;
      const stale = elapsed - lastReadAt >= TIME_CHECK_MS;
      if (v === undefined || v !== version || (skipped && stale)) {
        // Read before the rows, so a commit that lands during the read moves it again for the next poll.
        const state = ledgerState(store);
        if (state !== undefined && state === lastReadState && !stale) {
          version = v;
          skipped = true;
        } else {
          // Neither a notice before the floor nor a failed read records the read, so the next poll reads again.
          const done = await check(store, elapsed);
          if (done === "too-early") {
            nextMs = Math.min(pollMs, minWakeMs - elapsed);
          } else if (done !== "read-failed") {
            version = v;
            lastReadState = state;
            lastReadAt = elapsed;
            skipped = false;
            if (done) {
              delivered = done.outcome === "woke";
              return done;
            }
          }
        }
      }
      await sleep(Math.max(0, Math.min(nextMs, limitMs - elapsed)), opts.signal);
    }
  } catch {
    // An unreadable ledger or process table: the prompt hook keeps the notice.
    return idle("error");
  } finally {
    if (readPid(pidPath) === proc.pid) {
      try {
        unlinkSync(pidPath);
      } catch {
        // gone already
      }
    }
    // After a wake the claim's commit is durable: a close would checkpoint the WAL before the exit 2.
    if (!delivered) {
      try {
        store?.close();
      } catch {
        // ignore
      }
    }
  }

  /**
   * What a read of the session's rows depends on besides the clock: the
   * change counter (every task, event and job write of any writer) and the
   * notices' start key. Undefined when it cannot be read.
   */
  function ledgerState(s: TaskStore): string | undefined {
    try {
      return `${s.ledgerChangeCount()} ${s.getMeta(SESSION_NOTICES_SINCE_META_KEY) ?? ""}`;
    } catch {
      return undefined;
    }
  }

  /**
   * One look at the ledger: the wake, a stop, undefined to keep waiting,
   * "read-failed" (a busy ledger) to look again at the next poll, or
   * "too-early" for a notice that waits for the floor (nothing written or
   * claimed yet).
   */
  async function check(s: TaskStore, elapsed: number): Promise<WakeWaiterResult | undefined | "read-failed" | "too-early"> {
    let notices: SessionNotice[];
    try {
      notices = s.listSessionNotices({ sessionId: sessionId!, now: now() });
    } catch {
      return "read-failed";
    }
    // A run of a bound job wakes when the job sweep said so; a cancel is someone's own act: it never spends a turn.
    const woke = notices.filter(noticeWakes);
    if (woke.length === 0) {
      let waitWork: boolean;
      try {
        waitWork = sessionHasWaitWork(s, sessionId!, now(), { notices });
      } catch {
        return "read-failed";
      }
      // An active bound job counts: its run may have finished before the sweep's decision.
      if (waitWork) return undefined;
      if (!ownsMarkers) return idle("nothing-pending");
      // A wake task queued since the read keeps the marker, and this waiter waits for it.
      const left = removeWakeMarkerUnlessPending(s, sessionId!, wakeDir, now());
      if (left === "removed") return idle("nothing-pending");
      return left === "unread" ? "read-failed" : undefined;
    }
    if (elapsed < minWakeMs) return "too-early";
    const lock = takeDeliveryLock(sessionId!, locksDir);
    // Another deliverer of this session prints now: look again at the next poll.
    if (!lock) return "read-failed";
    try {
      return await deliver(s, lock);
    } finally {
      try {
        lock.release();
      } catch {
        // A throw here after the claim's commit would turn the wake into exit 0 and lose the notice.
      }
    }
  }

  /**
   * Under the delivery lock: read the session's rows again, write the
   * notice, then claim it in one transaction, the last ledger write before
   * the exit. The lock is touched before the claim: the call waits at most
   * the busy timeout (5 s), less than the lock's stale limit, so a prompt
   * hook never takes the lock over and prints rows this waiter wrote.
   * After the commit nothing reads or writes the ledger.
   */
  async function deliver(s: TaskStore, lock: FileLock): Promise<WakeWaiterResult | undefined | "read-failed"> {
    let notices: SessionNotice[];
    try {
      notices = s.listSessionNotices({ sessionId: sessionId!, now: now() });
    } catch {
      return "read-failed";
    }
    const woke = notices.filter(noticeWakes);
    // Claimed by another deliverer since the first read: the next poll decides on the marker.
    if (woke.length === 0) return undefined;
    // The wake tasks come first, so the notice names them even when it is cut.
    const ordered = [...woke, ...notices.filter((n) => !noticeWakes(n))];
    const { text, listed } = renderNoticeBlock(ordered);
    if (hook) {
      let current: ProcIdentity | undefined | null;
      try {
        [current] = proc.identity([hook.pid]);
      } catch {
        current = null;
      }
      if (current !== null && !(current && sameProcess(current, hook.identity))) return idle("hook-gone");
    }
    // Claimed only once the hook has it: a claimed notice nobody can pass
    // on would never reach the prompt hook either. A claim that then fails
    // exits 0, and the hook drops what was written.
    let written: boolean;
    try {
      written = (await stderr(text)) !== false;
    } catch {
      written = false;
    }
    if (!written) return idle("no-reader");
    const shown = ordered.slice(0, listed);
    const ids = (wakes: boolean) => shown.filter((n) => noticeWakes(n) === wakes).map((n) => n.record.taskId);
    lock.touch();
    let claim: DeliveryClaim;
    try {
      // The wake task's claim decides between this waiter and the prompt hook.
      claim = s.claimDelivery({ sessionId: sessionId!, via: "rewake", actor: "agent:claude-code", deciding: ids(true), rest: ids(false), now: now() });
    } catch {
      return idle("error");
    }
    if (!claim.won) return idle("claimed-elsewhere");
    // Work left keeps the wake marker as well; the next Stop's waiter or the tick removes it.
    if (ownsMarkers && !claim.left) removeNoticeMarker(sessionId!, noticeDir);
    return { exitCode: WAKE_EXIT.wake, outcome: "woke", claimed: claim.claimed };
  }
}
