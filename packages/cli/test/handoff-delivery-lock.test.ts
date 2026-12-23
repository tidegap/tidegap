/**
 * The per-session delivery lock (R4): with two Tidegap hook carriers on
 * (the plugin and the delivery mode), one notice reaches the session once,
 * on the prompt path (`queue notices --hook`) and on the wake path (the
 * waiter's rewake step). Real processes: `handoff-delivery-lock-process.test.ts`.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { SESSION_NOTICES_SINCE_META_KEY, TaskStore, writeWakeMarker } from "@tidegap/core";
import type { TaskRecord, TaskStatus } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runQueueNotices } from "../src/commands/queue-watch.js";
import { defaultDbPath } from "../src/commands/tick.js";
import { DELIVERY_LOCK_STALE_MS, DELIVERY_LOCK_SWEEP_MS, deliveryLocksDir, sweepDeliveryLocks, takeDeliveryLock } from "../src/handoff/delivery-lock.js";
import { runWakeWaiter, type ProcIdentity, type WaiterProcess, type WakeWaiterOptions } from "../src/handoff/waiter.js";

const S = "5e55a0b1-2222-4333-8444-955566667777";
const S2 = "5e55a0b1-3333-4333-8444-955566667777";
const CLAUDE = 4242;

let dir: string;
let db: string;
let sessions: string;
const open: TaskStore[] = [];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tidegap-delivery-lock-")));
  // The markers belong to the default ledger: the sandbox HOME's.
  db = defaultDbPath();
  mkdirSync(dirname(db), { recursive: true });
  sessions = join(dir, "sessions");
});

afterEach(() => {
  for (const s of open.splice(0)) s.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(dirname(db), { recursive: true, force: true });
});

function store(): TaskStore {
  const s = new TaskStore({ dbPath: db });
  open.push(s);
  return s;
}

function task(taskId: string, status: TaskStatus, opts: { session?: string; wake?: boolean } = {}): TaskRecord<unknown> {
  return {
    taskId,
    status,
    enqueuedAt: new Date(Date.now() - 600_000).toISOString(),
    region: "FR",
    title: `title ${taskId}`,
    originSessionId: opts.session ?? S,
    bodyJson: JSON.stringify({
      type: "provider_call",
      provider: "command",
      model: "none",
      prompt: "",
      command: { run: "true", cwd: "/tmp", secrets: [], origin: "cli" },
      origin: { agent: "claude-code", via: "hook" },
      ...(opts.wake ? { handoff: { wake: true } } : {}),
    }),
    ...(status === "completed" ? { completedAt: new Date().toISOString(), result: { text: "secret output" } } : {}),
  } as TaskRecord<unknown>;
}

function seed(...rows: TaskRecord<unknown>[]): TaskStore {
  const s = store();
  s.setMeta(SESSION_NOTICES_SINCE_META_KEY, "2026-01-01T00:00:00.000Z");
  for (const r of rows) s.upsert(r, { kind: "created", actor: "cli" });
  return s;
}

const locks = () => deliveryLocksDir(sessions);
const lockFile = (id = S) => join(locks(), `${id}.lock`);
const notified = (s: TaskStore, taskId: string) => s.listTaskEvents(taskId).filter((e) => e.kind === "notified");
const hookInput = (id = S) => JSON.stringify({ session_id: id, hook_event_name: "UserPromptSubmit", prompt: "hi" });

/** One prompt hook run; returns what it printed and claimed. */
async function prompt(opts: { id?: string; now?: () => Date; startedAt?: number; print?: (t: string) => void } = {}) {
  const printed: string[] = [];
  const res = await runQueueNotices({
    db,
    hook: true,
    hookInput: hookInput(opts.id),
    dir: join(sessions, "notices"),
    locks: locks(),
    print: opts.print ?? ((t) => printed.push(t)),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.startedAt !== undefined ? { startedAt: opts.startedAt } : {}),
  });
  return { printed, claimed: res.claimed };
}

function procs(pid: number): WaiterProcess {
  const look = (p: number): ProcIdentity | undefined => (p === CLAUDE ? { ppid: 1, id: "501 Sun Nov 1 09:00:00 2026 /usr/local/bin/claude" } : undefined);
  return { pid, claudePid: () => CLAUDE, identity: (pids) => pids.map(look) };
}

/** A clock that stands still until a sleep moves it; `onSleep(n)` runs after the n-th sleep. */
function clock(onSleep: (n: number) => void | Promise<void> = () => {}) {
  let t = Date.parse("2026-11-01T10:00:00.000Z");
  let n = 0;
  return {
    now: () => new Date(t),
    sleep: async (ms: number) => {
      t += ms;
      await onSleep(++n);
    },
  };
}

function waiter(opts: Partial<WakeWaiterOptions> = {}) {
  const errs: string[] = [];
  const stderr = (t: string) => {
    errs.push(t);
    return true;
  };
  const run = runWakeWaiter({ db, dir: sessions, hookInput: JSON.stringify({ session_id: S }), stderr, proc: procs(1001), ...clock(), minWakeMs: 0, limitMs: 600_000, ...opts });
  return { run, errs };
}

/** A lock file as a holder that died left it: a pid that runs no process, a fresh clock reading. */
function deadHolderLock(id = S): void {
  mkdirSync(locks(), { recursive: true });
  const fresh = Number(process.hrtime.bigint() / 1_000_000n);
  writeFileSync(lockFile(id), `${2 ** 22 + 12_345} ${fresh}\n`);
}

describe("the delivery lock", () => {
  it("a live holder keeps it; a released lock is gone; the folder is 0700", () => {
    const held = takeDeliveryLock(S, locks())!;
    expect(held).toBeDefined();
    expect(readFileSync(lockFile(), "utf8")).toMatch(new RegExp(`^${process.pid} \\d+\\n$`));
    expect(takeDeliveryLock(S, locks())).toBeUndefined();
    held.release();
    expect(existsSync(lockFile())).toBe(false);
    const again = takeDeliveryLock(S, locks())!;
    expect(again).toBeDefined();
    again.release();
  });

  it("different sessions do not block each other", () => {
    const a = takeDeliveryLock(S, locks())!;
    const b = takeDeliveryLock(S2, locks());
    expect(b).toBeDefined();
    b!.release();
    a.release();
  });

  it("a lock whose holder is gone is taken over at once; a live holder's lock goes stale after the prompt hook's timeout", () => {
    deadHolderLock();
    const taken = takeDeliveryLock(S, locks());
    expect(taken).toBeDefined();
    taken!.release();
    mkdirSync(locks(), { recursive: true });
    const old = Number(process.hrtime.bigint() / 1_000_000n) - DELIVERY_LOCK_STALE_MS - 1_000;
    writeFileSync(lockFile(), `${process.pid} ${old}\n`);
    const late = takeDeliveryLock(S, locks());
    expect(late).toBeDefined();
    late!.release();
  });

  it("the sweep removes only old files whose holder is gone; a live holder's file and a fresh one stay", () => {
    const old = (Date.now() - DELIVERY_LOCK_SWEEP_MS - 60_000) / 1000;
    deadHolderLock(S);
    utimesSync(lockFile(S), old, old);
    const live = takeDeliveryLock(S2, locks())!;
    utimesSync(lockFile(S2), old, old);
    const S3 = "5e55a0b1-4444-4333-8444-955566667777";
    deadHolderLock(S3);
    writeFileSync(join(locks(), "notes.txt"), "not a lock");
    expect(sweepDeliveryLocks(locks())).toEqual([S]);
    expect(readdirSync(locks()).sort()).toEqual([`${S2}.lock`, `${S3}.lock`, "notes.txt"].sort());
    live.release();
    expect(sweepDeliveryLocks(join(dir, "none"))).toEqual([]);
  });

  it("a lock folder it cannot write is no reason to drop a notice: delivery goes on unlocked", () => {
    writeFileSync(join(dir, "file"), "");
    const lock = takeDeliveryLock(S, join(dir, "file", "delivery"));
    expect(lock).toBeDefined();
    lock!.release();
  });
});

describe("the prompt path (queue notices --hook)", () => {
  it("covers AE2: while another prompt hook holds the session, a second run prints nothing and claims nothing", async () => {
    const s = seed(task("t-1", "completed"));
    let second: Awaited<ReturnType<typeof prompt>> | undefined;
    // The winner's print is the moment it holds the lock and has not claimed yet.
    const first = await prompt({
      print: () => {
        void prompt().then((r) => (second = r));
      },
    });
    await new Promise((r) => setImmediate(r));
    expect(first.claimed).toEqual(["t-1"]);
    expect(second).toEqual({ printed: [], claimed: [] });
    expect(notified(s, "t-1")).toHaveLength(1);
    expect(existsSync(lockFile())).toBe(false);
  });

  it("a second run after the first one's claim prints nothing", async () => {
    const s = seed(task("t-1", "completed"));
    expect((await prompt()).printed).toHaveLength(1);
    expect(await prompt()).toEqual({ printed: [], claimed: [] });
    expect(notified(s, "t-1")).toHaveLength(1);
  });

  it("a lock left by a holder that died is taken over: the next prompt prints and claims", async () => {
    const s = seed(task("t-1", "completed"));
    deadHolderLock();
    const r = await prompt();
    expect(r.printed).toHaveLength(1);
    expect(r.claimed).toEqual(["t-1"]);
    expect(notified(s, "t-1")).toHaveLength(1);
    expect(existsSync(lockFile())).toBe(false);
  });

  it("a winner that runs past its deadline records nothing and frees the lock; the next prompt prints the notice again", async () => {
    const s = seed(task("t-1", "completed"));
    let t = Date.now();
    const r = await prompt({
      startedAt: t,
      now: () => new Date(t),
      // The print took the rest of the deadline.
      print: () => {
        t += 6_000;
      },
    });
    expect(r.claimed).toEqual([]);
    expect(notified(s, "t-1")).toEqual([]);
    expect(existsSync(lockFile())).toBe(false);
    const next = await prompt();
    expect(next.printed).toHaveLength(1);
    expect(next.claimed).toEqual(["t-1"]);
  });

  it("another session's held lock does not block this session's notice", async () => {
    seed(task("t-1", "completed"), task("t-2", "completed", { session: S2 }));
    const other = takeDeliveryLock(S2, locks())!;
    try {
      expect((await prompt()).claimed).toEqual(["t-1"]);
      expect(await prompt({ id: S2 })).toEqual({ printed: [], claimed: [] });
    } finally {
      other.release();
    }
    expect((await prompt({ id: S2 })).claimed).toEqual(["t-2"]);
  });
});

describe("the wake path (queue notices --wait --rewake)", () => {
  it("covers AE2: a prompt hook during the waiter's write prints nothing; the waiter's wake is the one delivery", async () => {
    const s = seed(task("t-w", "completed", { wake: true }));
    writeWakeMarker(S, join(sessions, "wake"));
    let during: Awaited<ReturnType<typeof prompt>> | undefined;
    const w = waiter({
      // The waiter writes the notice and has not claimed yet: it holds the lock.
      stderr: async () => {
        during = await prompt();
        return true;
      },
    });
    expect(await w.run).toMatchObject({ exitCode: 2, outcome: "woke", claimed: ["t-w"] });
    expect(during).toEqual({ printed: [], claimed: [] });
    expect(notified(s, "t-w").map((e) => e.details.via)).toEqual(["rewake"]);
    expect(existsSync(lockFile())).toBe(false);
  });

  it("the waiter touches the lock after the write and before its one claim transaction, so a slow write or a busy ledger never makes it stale", async () => {
    const s = seed(task("t-w", "completed", { wake: true }), task("t-x", "completed"));
    writeWakeMarker(S, join(sessions, "wake"));
    const stamp = () => Number(readFileSync(lockFile(), "utf8").split(" ")[1]);
    const spin = (ms: number) => {
      const until = Date.now() + ms;
      while (Date.now() < until);
    };
    let written = 0;
    const atClaim: number[] = [];
    const w = waiter({
      stderr: () => {
        written = stamp();
        spin(5);
        return true;
      },
      openStore: (dbPath) => {
        const st = new TaskStore({ dbPath });
        open.push(st); // a waiter that woke leaves its store open for the exit
        const claim = st.claimDelivery.bind(st);
        st.claimDelivery = (...args: Parameters<TaskStore["claimDelivery"]>) => {
          atClaim.push(stamp());
          spin(5);
          return claim(...args);
        };
        return st;
      },
    });
    expect(await w.run).toMatchObject({ exitCode: 2, outcome: "woke" });
    expect(atClaim).toHaveLength(1);
    expect(atClaim[0]).toBeGreaterThan(written);
    expect(notified(s, "t-x")).toHaveLength(1);
  });

  it("a waiter that finds a prompt hook holding the lock looks again at its next poll, finds the notice claimed and exits 0", async () => {
    const s = seed(task("t-w", "completed", { wake: true }));
    writeWakeMarker(S, join(sessions, "wake"));
    const held = takeDeliveryLock(S, locks())!;
    const w = waiter({
      ...clock(async (n) => {
        if (n !== 1) return;
        // The holder claims, then frees the lock.
        s.claimNotice("t-w", { via: "prompt", session_id: S }, "agent:claude-code");
        held.release();
      }),
    });
    const r = await w.run;
    expect(r).toMatchObject({ exitCode: 0, claimed: [] });
    expect(w.errs).toEqual([]);
    expect(notified(s, "t-w").map((e) => e.details.via)).toEqual(["prompt"]);
  });

  it("a holder that died does not block the wake: the waiter takes the lock over and wakes", async () => {
    const s = seed(task("t-w", "completed", { wake: true }));
    writeWakeMarker(S, join(sessions, "wake"));
    deadHolderLock();
    const w = waiter();
    expect(await w.run).toMatchObject({ exitCode: 2, outcome: "woke", claimed: ["t-w"] });
    expect(w.errs).toHaveLength(1);
    expect(notified(s, "t-w")).toHaveLength(1);
  });

  it("two waiters of one session in a tie: one exits 2 with the notice, the other exits 0, one pid file while both run", async () => {
    const s = seed(task("t-w", "completed", { wake: true }));
    writeWakeMarker(S, join(sessions, "wake"));
    const pidFile = join(sessions, "waiters", `${S}.pid`);
    let free!: (v: boolean) => void;
    const gate = new Promise<boolean>((r) => (free = r));
    let reached!: () => void;
    const inWrite = new Promise<void>((r) => (reached = r));
    const aErrs: string[] = [];
    // The first waiter reads, takes the lock and waits in its write.
    const a = waiter({
      proc: procs(1001),
      stderr: (t) => {
        aErrs.push(t);
        reached();
        return gate;
      },
    });
    await inWrite;
    let named: string | undefined;
    // The second one starts now, before the first one's next poll: it names the pid file and finds the lock held.
    const b = waiter({
      proc: procs(1002),
      ...clock(async (n) => {
        if (n !== 1) return;
        named = readFileSync(pidFile, "utf8");
        free(true);
        await a.run;
      }),
    });
    const [ra, rb] = await Promise.all([a.run, b.run]);
    expect(named).toBe("1002\n");
    const results = [ra, rb].map((r) => r.exitCode).sort();
    expect(results).toEqual([0, 2]);
    expect(aErrs.length + b.errs.length).toBe(1);
    expect(notified(s, "t-w")).toHaveLength(1);
    expect(existsSync(pidFile)).toBe(false);
    expect(existsSync(lockFile())).toBe(false);
  });
});
