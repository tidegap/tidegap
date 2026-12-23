/**
 * The opt-in wake of an idle session: `queue add --wake` and its marker,
 * `queue show` naming the wake, the waiter behind `queue notices --wait
 * --rewake` (pid file, poll, `claude` ancestor, limit, the claim against the
 * prompt hook) and the tick sweep of old wake markers. Processes are fakes:
 * no test starts a real `claude`, and the clock is the test's.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createJob, mockGridFeed, Scheduler, SESSION_NOTICE_MAX_AGE_MS, SESSION_NOTICES_SINCE_META_KEY, sweepJobs, TaskStore, updateJob, writeWakeMarker } from "@tidegap/core";
import type { JobWakeInput, JobWakeRule, ProviderAdapter, TaskRecord, TaskStatus } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runQueueAdd } from "../src/commands/queue-add.js";
import { runQueueNotices } from "../src/commands/queue-watch.js";
import { runQueueCancel, runQueueShow } from "../src/commands/queue.js";
import { defaultDbPath } from "../src/commands/tick.js";
import { wakeSweep } from "../src/handoff/notices.js";
import { UsageError, type SessionSources } from "../src/handoff/session.js";
import { MARKER_REFRESH_MS, runWakeWaiter, TIME_CHECK_MS, WAITER_LIMIT_MS, WAITER_POLL_MS, WAKE_FLOOR_MS, WAKE_HOOK_TIMEOUT_S, type ProcIdentity, type WaiterProcess, type WakeWaiterOptions } from "../src/handoff/waiter.js";

const S = "5e55a0b1-2222-4333-8444-955566667777";
const CLAUDE = 4242;
/** The Stop hook's shell (`TIDEGAP_HOOK_PID`), a child of the `claude` process. */
const HOOK = 5151;
const T0 = Date.parse("2026-11-01T10:00:00.000Z");

let dir: string;
let db: string;
let sessions: string;
const open: TaskStore[] = [];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tidegap-wake-")));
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

/** A task of session S; `wake` puts `handoff.wake` in its body. */
function task(taskId: string, status: TaskStatus, opts: { wake?: boolean; title?: string } = {}): TaskRecord<unknown> {
  const done = status === "completed" || status === "failed" || status === "cancelled";
  return {
    taskId,
    status,
    enqueuedAt: new Date(T0 - 600_000).toISOString(),
    region: "FR",
    title: opts.title ?? `title ${taskId}`,
    originSessionId: S,
    bodyJson: JSON.stringify({
      type: "provider_call",
      provider: "command",
      model: "none",
      prompt: "",
      command: { run: "sleep 30", cwd: "/tmp", secrets: [], origin: "cli" },
      origin: { agent: "claude-code", via: "hook" },
      ...(opts.wake ? { handoff: { wake: true } } : {}),
    }),
    ...(done ? { completedAt: new Date().toISOString(), result: { text: "secret output" } } : {}),
  } as TaskRecord<unknown>;
}

/** A ledger whose notices cover everything finished this year, with `rows` in it. */
function seed(...rows: TaskRecord<unknown>[]): TaskStore {
  const s = store();
  s.setMeta(SESSION_NOTICES_SINCE_META_KEY, "2026-01-01T00:00:00.000Z");
  for (const r of rows) s.upsert(r, { kind: "created", actor: "cli" });
  return s;
}

/** Finish a task from another connection, as the tick does (so data_version changes). */
function finish(taskId: string, opts: { wake?: boolean; title?: string } = {}): void {
  const other = new TaskStore({ dbPath: db });
  try {
    other.upsert(task(taskId, "completed", opts), { kind: "completed", actor: "tick" });
  } finally {
    other.close();
  }
}

/** A `queue add --wake` from another process: it commits the row, then (unless `markerLost`) writes the marker. */
function enqueueWake(taskId: string, markerLost = false): void {
  const other = new TaskStore({ dbPath: db });
  try {
    other.upsert({ ...task(taskId, "scheduled", { wake: true }), enqueuedAt: new Date().toISOString() }, { kind: "created", actor: "cli" });
  } finally {
    other.close();
  }
  if (!markerLost) writeWakeMarker(S, wakeDir());
}

/** A store whose `n`-th read of the session's tasks runs `at` (n from 1): a commit landing between two of the waiter's steps. */
function onTaskRead(at: (n: number) => void): (path: string) => TaskStore {
  return (path) => {
    const st = new TaskStore({ dbPath: path });
    const list = st.list.bind(st);
    let n = 0;
    st.list = ((o) => {
      const rows = list(o);
      if (o?.originSessionId === S) at(++n);
      return rows;
    }) as typeof st.list;
    return st;
  };
}

const wakeDir = () => join(sessions, "wake");
const marker = () => join(wakeDir(), S);
const pidFile = () => join(sessions, "waiters", `${S}.pid`);
const hookInput = JSON.stringify({ session_id: S });

/**
 * A process table with one `claude` (pid 4242) and its hook shell (pid
 * 5151), whose identities the test can change, as when a pid is reused.
 */
function procs(pid = 1001) {
  let claude: string | undefined = "501 Sun Nov 1 09:00:00 2026 /usr/local/bin/claude";
  let hook: ProcIdentity | undefined = { ppid: CLAUDE, id: "501 Sun Nov 1 09:59:00 2026 /bin/sh" };
  const look = (p: number): ProcIdentity | undefined => {
    if (p === CLAUDE) return claude === undefined ? undefined : { ppid: 1, id: claude };
    return p === HOOK ? hook : undefined;
  };
  const proc: WaiterProcess = {
    pid,
    claudePid: () => CLAUDE,
    identity: (pids) => pids.map(look),
  };
  return {
    proc,
    reuse: () => {
      claude = "501 Sun Nov 1 11:00:00 2026 /usr/bin/vim";
    },
    exit: () => {
      claude = undefined;
    },
    hookExit: () => {
      hook = undefined;
    },
    hookReuse: () => {
      hook = { ppid: CLAUDE, id: "501 Sun Nov 1 11:00:00 2026 /usr/bin/vim" };
    },
    /** The shell's parent ended, so it now hangs under launchd or init. */
    hookOrphan: () => {
      hook = { ppid: 1, id: hook!.id };
    },
  };
}

/** A clock that stands still until a sleep moves it; `onSleep(n)` runs after the n-th sleep. */
function clock(onSleep: (n: number) => void | Promise<void> = () => {}, start = T0) {
  let t = start;
  let n = 0;
  return {
    now: () => new Date(t),
    sleep: async (ms: number) => {
      t += ms;
      await onSleep(++n);
    },
    sleeps: () => n,
    at: () => t,
  };
}

/**
 * Run a waiter on the test's ledger and sessions folder. The wake floor is
 * off unless the test passes `minWakeMs`: the cases under "the wake floor"
 * test it, the others test what comes after it.
 */
async function waiter(opts: Partial<WakeWaiterOptions> & { proc?: WaiterProcess } = {}) {
  const errs: string[] = [];
  const stderr = (t: string) => {
    errs.push(t);
    return true;
  };
  const res = await runWakeWaiter({ db, dir: sessions, hookInput, stderr, proc: procs().proc, ...clock(), minWakeMs: 0, ...opts });
  return { ...res, errs };
}

describe("queue add --wake", () => {
  // The plugin's SessionStart hook ran: its capture names the session the environment names.
  const inside: SessionSources = { claudePid: () => 4242, readCapture: (pid) => ({ sessionId: S, pid }), envSessionId: () => S };
  // The plugin is off: no capture, only the environment.
  const noHooks: SessionSources = { claudePid: () => 4242, readCapture: () => undefined, envSessionId: () => S };
  const outside: SessionSources = { claudePid: () => undefined, readCapture: () => undefined, envSessionId: () => undefined };
  const add = (sources: SessionSources, extra: Record<string, unknown> = {}) =>
    runQueueAdd("echo hi", { db, feed: mockGridFeed(), region: "DE", workDir: dir, runner: "command", by: "10m", wake: true, sessionSources: sources, ...extra });

  it("queue add --wake outside a session exits 2 and queues nothing", async () => {
    const err = await add(outside).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UsageError);
    expect((err as UsageError).exitCode).toBe(2);
    expect((err as Error).message).toMatch(/--wake needs a Claude Code session/);
    expect(existsSync(db) ? store().list() : []).toEqual([]);
  });

  it("inside a session it stores the wake, writes the wake marker and says so; --json has wake true", async () => {
    const home = join(homedir(), ".tidegap", "sessions", "wake", S);
    const res = await add(inside);
    expect(res.rendered.split("\n")).toContain("wake: on (this session wakes when the task finishes, if it is idle, while the session runs (up to 23 days after its last turn); otherwise the notice comes with the next prompt)");
    expect(JSON.parse(store().get(res.record.taskId)!.bodyJson!).handoff).toEqual({ wake: true });
    expect(statSync(home).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(home)).mode & 0o777).toBe(0o700);
    const json = JSON.parse((await add(inside, { json: true })).rendered);
    expect(json).toMatchObject({ wake: true, wake_armed: true });
  });

  it("when the wake marker cannot be written, the text says not armed and --json has wake_armed false", async () => {
    const home = join(homedir(), ".tidegap", "sessions", "wake", S);
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home, { recursive: true });
    try {
      const res = await add(inside);
      expect(res.rendered).toMatch(/^wake: not armed \(.*is not a regular file\); the notice comes with the next prompt$/m);
      const json = JSON.parse((await add(inside, { json: true })).rendered);
      expect(json).toMatchObject({ wake: true, wake_armed: false });
      const plain = JSON.parse((await add(inside, { json: true, wake: false })).rendered);
      expect(plain).toMatchObject({ wake: false, wake_armed: false });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("queue add --wake on another ledger exits 2 before it queues: no task in either ledger, no marker", async () => {
    const other = join(dir, "other.db");
    const err = await add(inside, { db: other }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UsageError);
    expect((err as UsageError).exitCode).toBe(2);
    expect((err as Error).message).toMatch(/--wake needs the default ledger \(~\/\.tidegap\/queue\.db\)/);
    expect(existsSync(other)).toBe(false);
    expect(existsSync(db) ? store().list() : []).toEqual([]);
    expect(existsSync(join(homedir(), ".tidegap", "sessions", "wake", S))).toBe(false);
  });

  it("queue add --wake with --db naming the default ledger through a linked folder is accepted and writes the marker", async () => {
    const alias = join(dir, "home-link");
    symlinkSync(dirname(db), alias);
    const res = await add(inside, { db: join(alias, "queue.db"), json: true });
    expect(JSON.parse(res.rendered)).toMatchObject({ wake: true, wake_armed: true });
    expect(existsSync(join(homedir(), ".tidegap", "sessions", "wake", S))).toBe(true);
  });

  it("without the plugin's hooks the task is queued and the marker written, but the text and --json say not armed and name queue wait; exit 0", async () => {
    const marker = join(homedir(), ".tidegap", "sessions", "wake", S);
    rmSync(marker, { force: true });
    const res = await add(noHooks);
    const id = res.record.taskId;
    const line = `wake: not armed in this session (Tidegap's hooks left no record of this Claude Code session); to get the result now, run tidegap queue wait ${id} in the background; for notices and wakes in later sessions, run tidegap delivery on`;
    const lines = res.rendered.split("\n");
    expect(lines).toContain(line);
    expect(lines).toContain(`origin_session: ${S}`);
    expect(res.rendered).not.toMatch(/^wake: on /m);
    expect(res.rendered).not.toMatch(/next prompt gets the notice/);
    expect(store().get(id)!.status).toBe("scheduled");
    expect(existsSync(marker)).toBe(true);
    const json = JSON.parse((await add(noHooks, { json: true })).rendered);
    expect(json).toMatchObject({ wake: true, wake_armed: false });
    expect(json.notes).toEqual([line.replace(id, json.task_id)]);
  });

  it("without the plugin's hooks and without --wake, one line says no notice comes with the next prompt; --json carries it in notes", async () => {
    const res = await add(noHooks, { wake: false });
    const id = res.record.taskId;
    const line = `notice: none with the next prompt (Tidegap's hooks left no record of this Claude Code session); to get the result now, run tidegap queue wait ${id} in the background; for notices and wakes in later sessions, run tidegap delivery on`;
    expect(res.rendered.split("\n").filter((l) => l.startsWith("notice:") || l.startsWith("wake:"))).toEqual([line]);
    const json = JSON.parse((await add(noHooks, { wake: false, json: true })).rendered);
    expect(json).toMatchObject({ wake: false, wake_armed: false, notes: [line.replace(id, json.task_id)] });
  });

  it("with the hooks run (the plugin's or delivery mode's: the same capture) there is no new line and notes stay empty; outside a session nothing changes", async () => {
    const res = await add(inside, { wake: false });
    expect(res.rendered).not.toMatch(/^notice:/m);
    const woken = await add(inside);
    expect(woken.rendered).toMatch(/^wake: on /m);
    expect(`${res.rendered}\n${woken.rendered}`).not.toContain("tidegap delivery on");
    expect(res.rendered).toContain(`origin_session: ${S} (its next prompt gets the notice)`);
    expect(JSON.parse((await add(inside, { json: true })).rendered).notes).toEqual([]);
    const out = await add(outside, { wake: false });
    expect(out.rendered).not.toMatch(/^notice:|^wake:/m);
    expect(out.rendered).toContain("notices: off (not queued from a Claude Code session); follow it with tidegap queue wait");
    expect(JSON.parse((await add(outside, { wake: false, json: true })).rendered).notes).toEqual([]);
  });

  it("after /clear without the hooks the task binds to the environment's new session and says not armed", async () => {
    // The capture still names the session before /clear; the environment names the new one.
    const cleared: SessionSources = { ...inside, envSessionId: () => "sess-other-0000" };
    const json = JSON.parse((await add(cleared, { json: true })).rendered);
    expect(store().get(json.task_id)!.originSessionId).toBe("sess-other-0000");
    expect(json).toMatchObject({ wake: true, wake_armed: false });
    expect(json.notes).toEqual([expect.stringMatching(/^wake: not armed in this session \(Tidegap's hooks left no record of this Claude Code session\)/)]);
  });

  it("no claude process found says not confirmed, never armed", async () => {
    const sources: SessionSources = { ...noHooks, claudePid: () => undefined };
    const json = JSON.parse((await add(sources, { json: true })).rendered);
    const line = `wake: not confirmed in this session (Tidegap could not confirm that its hooks ran in this Claude Code session); to get the result now, run tidegap queue wait ${json.task_id} in the background; for notices and wakes in later sessions, run tidegap delivery on`;
    expect(json).toMatchObject({ wake: true, wake_armed: false, notes: [line] });
    const res = await add(sources);
    expect(res.rendered.split("\n").filter((l) => l.startsWith("wake:") || l.startsWith("notice:"))).toEqual([line.replace(json.task_id, res.record.taskId)]);
    const plain = await add(sources, { wake: false });
    expect(plain.rendered).toContain(`notice: may not come with the next prompt (Tidegap could not confirm that its hooks ran in this Claude Code session); to get the result now, run tidegap queue wait ${plain.record.taskId} in the background; for notices and wakes in later sessions, run tidegap delivery on`);
  });

  it("queue show names the wake setting of a wake task, in text and JSON", async () => {
    const res = await add(inside, { runner: "anthropic", model: "claude-sonnet-5" });
    const text = (await runQueueShow(res.record.taskId, { db, markRead: false, config: join(dir, "none") })).rendered;
    expect(text).toMatch(/^wake: on \(wakes its idle session when it finishes\)$/m);
    const json = JSON.parse((await runQueueShow(res.record.taskId, { db, json: true, markRead: false, config: join(dir, "none") })).rendered);
    expect(json.wake).toBe(true);
    const plain = await runQueueAdd("x", { db, feed: mockGridFeed(), region: "DE", workDir: dir, runner: "anthropic", by: "1h", sessionSources: inside });
    expect(JSON.parse((await runQueueShow(plain.record.taskId, { db, json: true, markRead: false, config: join(dir, "none") })).rendered).wake).toBe(false);
  });
});

describe("the wake waiter", () => {
  it("without a wake marker it exits 0 at once and writes no pid file", async () => {
    seed(task("t-w", "scheduled", { wake: true }));
    const r = await waiter();
    expect(r).toMatchObject({ exitCode: 0, outcome: "no-marker" });
    expect(existsSync(pidFile())).toBe(false);
  });

  it("the waiter exits 0 at once when the session has no pending wake task, and removes the wake marker", async () => {
    seed(task("t-plain", "scheduled"));
    writeWakeMarker(S, wakeDir());
    const time = clock();
    const r = await waiter(time);
    expect(r).toMatchObject({ exitCode: 0, outcome: "nothing-pending" });
    expect(time.sleeps()).toBe(0);
    expect(existsSync(marker())).toBe(false);
    expect(existsSync(pidFile())).toBe(false);
  });

  it("covers AE5: it prints the notice to stderr, claims via rewake and exits 2 when a wake task completes", async () => {
    const s = seed(task("t-w", "scheduled", { wake: true, title: "tg wake" }), task("t-other", "scheduled"));
    finish("t-other");
    writeWakeMarker(S, wakeDir());
    let pidDuringWait: string | undefined;
    const time = clock((n) => {
      if (n === 1) pidDuringWait = readFileSync(pidFile(), "utf8");
      if (n === 3) finish("t-w", { wake: true, title: "tg wake" });
    });
    const r = await waiter(time);
    expect(r.exitCode).toBe(2);
    expect(r.outcome).toBe("woke");
    expect(pidDuringWait).toBe("1001\n");
    expect(time.sleeps()).toBe(3);
    // The wake task first, then the other finished task of the session; never the result text.
    expect(r.errs).toEqual([
      [
        "Tidegap: 2 tasks queued from this session finished:",
        '- t-w completed "tg wake"',
        '- t-other completed "title t-other"',
        "Read one with: /tidegap:check <id> (or tidegap queue show <id>).",
      ].join("\n"),
    ]);
    expect(r.claimed).toEqual(["t-w", "t-other"]);
    const notified = s.listTaskEvents("t-w").filter((e) => e.kind === "notified");
    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({ actor: "agent:claude-code", details: { via: "rewake", session_id: S } });
    expect(s.get("t-w")!.readAt).toBeTruthy();
    // The pid file is gone and the prompt hook has nothing to say.
    expect(existsSync(pidFile())).toBe(false);
    const printed: string[] = [];
    await runQueueNotices({ db, hook: true, hookInput, dir: join(sessions, "notices"), print: (t) => void printed.push(t) });
    expect(printed).toEqual([]);
    // The wake marker stays after the wake: the woken turn's Stop starts a waiter that finds nothing pending and removes it.
    expect(existsSync(marker())).toBe(true);
    expect(await waiter()).toMatchObject({ exitCode: 0, outcome: "nothing-pending" });
    expect(existsSync(marker())).toBe(false);
  });

  it("a wake task that finished before the turn ended wakes at the first look; another pending wake task keeps the marker", async () => {
    seed(task("t-w1", "completed", { wake: true }), task("t-w2", "scheduled", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const time = clock();
    const r = await waiter(time);
    expect(r).toMatchObject({ exitCode: 2, claimed: ["t-w1"] });
    expect(time.sleeps()).toBe(0);
    expect(existsSync(marker())).toBe(true);
  });

  it("a wake task with a result file wakes once the file is recorded, not when it only completed", async () => {
    const s = seed(task("t-w", "scheduled", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const withFile = (status: TaskStatus): TaskRecord<unknown> => {
      const r = task("t-w", status, { wake: true });
      const body = JSON.parse(r.bodyJson!);
      return { ...r, bodyJson: JSON.stringify({ ...body, handoff: { wake: true, resultPath: "/tmp/qa-wake.md" } }) };
    };
    s.upsert(withFile("scheduled"));
    const time = clock((n) => {
      const other = new TaskStore({ dbPath: db });
      try {
        if (n === 1) other.upsert(withFile("completed"), { kind: "completed", actor: "tick" });
        if (n === 4) other.recordResultFile("t-w", { path: "/tmp/qa-wake.md", written: true, bytes: 2 });
      } finally {
        other.close();
      }
    });
    const r = await waiter(time);
    expect(r).toMatchObject({ exitCode: 2, outcome: "woke", claimed: ["t-w"] });
    expect(time.sleeps()).toBe(4);
    expect(r.errs[0]).toContain("- t-w completed \"title t-w\" result_path: /tmp/qa-wake.md");
  });

  it("a waiter from a later Stop replaces the earlier one, which exits 0 at its next poll; the new one gets a fresh limit", async () => {
    seed(task("t-w", "scheduled", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const second = clock((n) => {
      if (n === 30) finish("t-w", { wake: true });
    }, T0 + WAITER_LIMIT_MS - WAITER_POLL_MS);
    let later: Promise<Awaited<ReturnType<typeof waiter>>> | undefined;
    const first = clock((n) => {
      // The next Stop, near the first waiter's limit: its waiter starts and writes its pid.
      if (n === 1) later = waiter({ ...second, proc: procs(1002).proc });
    }, T0 + WAITER_LIMIT_MS - 2 * WAITER_POLL_MS);
    const a = await waiter({ ...first, proc: procs(1001).proc });
    expect(a).toMatchObject({ exitCode: 0, outcome: "replaced" });
    expect(first.sleeps()).toBe(1);
    // The older waiter left the newer one's pid file alone.
    expect(readFileSync(pidFile(), "utf8")).toBe("1002\n");
    const b = await later!;
    // 30 polls of 5 s: past the first waiter's limit, inside its own.
    expect(b).toMatchObject({ exitCode: 2, outcome: "woke", claimed: ["t-w"] });
    expect(existsSync(pidFile())).toBe(false);
  });

  it("the waiter exits 0 when its claude ancestor is gone, also when its pid now runs another program", async () => {
    for (const end of ["exit", "reuse"] as const) {
      seed(task(`t-${end}`, "scheduled", { wake: true }));
      writeWakeMarker(S, wakeDir());
      const p = procs();
      const r = await waiter({
        proc: p.proc,
        ...clock((n) => {
          if (n === 2) p[end]();
        }),
      });
      expect(r, end).toMatchObject({ exitCode: 0, outcome: "claude-gone" });
      expect(existsSync(pidFile()), end).toBe(false);
    }
  });

  it("outside a Claude Code process it exits 0 without waiting", async () => {
    seed(task("t-w", "scheduled", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const time = clock();
    const r = await waiter({ proc: { pid: 1001, claudePid: () => undefined, identity: (pids) => pids.map(() => undefined) }, ...time });
    expect(r).toMatchObject({ exitCode: 0, outcome: "no-claude" });
    // No claude ancestor is an answer, not an unreadable look: no second look.
    expect(time.sleeps()).toBe(0);
    expect(existsSync(pidFile())).toBe(false);
  });

  it("the waiter's limit is 10 minutes under the Stop hook's 23-day timeout", () => {
    expect(WAKE_HOOK_TIMEOUT_S).toBe(1_987_200);
    expect(WAITER_LIMIT_MS).toBe(WAKE_HOOK_TIMEOUT_S * 1_000 - 10 * 60_000);
  });

  it("the waiter exits 0 at its limit and leaves the notice unclaimed for the prompt hook", async () => {
    const s = seed(task("t-w", "scheduled", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const time = clock();
    // The real limit is 23 days of 5 s polls: the same rule on a 1-hour limit with 5-minute polls.
    const r = await waiter({ ...time, limitMs: 3_600_000, pollMs: 300_000 });
    expect(r).toMatchObject({ exitCode: 0, outcome: "limit", claimed: [] });
    expect(time.at() - T0).toBe(3_600_000);
    expect(time.sleeps()).toBe(12);
    expect(existsSync(pidFile())).toBe(false);
    // The task finishes later: its notice goes to the next prompt.
    finish("t-w", { wake: true });
    const printed: string[] = [];
    await runQueueNotices({ db, hook: true, hookInput, dir: join(sessions, "notices"), print: (t) => void printed.push(t) });
    expect(printed.join("\n")).toContain("- t-w completed");
    expect(s.listTaskEvents("t-w").find((e) => e.kind === "notified")?.details).toMatchObject({ via: "prompt" });
  });

  it("a notice claimed by the prompt hook first makes the waiter exit 0", async () => {
    const s = seed(task("t-w", "scheduled", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const time = clock(async (n) => {
      if (n !== 2) return;
      finish("t-w", { wake: true });
      // The user typed a prompt first: the hook prints and claims the notice.
      await runQueueNotices({ db, hook: true, hookInput, dir: join(sessions, "notices"), print: () => {} });
    });
    const r = await waiter(time);
    expect(r).toMatchObject({ exitCode: 0, outcome: "nothing-pending", claimed: [] });
    expect(s.listTaskEvents("t-w").filter((e) => e.kind === "notified").map((e) => e.details.via)).toEqual(["prompt"]);
  });

  it("when the prompt hook claims between the waiter's read and its claim, the waiter exits 0 and marks nothing read", async () => {
    const s = seed(task("t-w", "completed", { wake: true }), task("t-x", "completed"));
    writeWakeMarker(S, wakeDir());
    const racing = (path: string): TaskStore => {
      const st = new TaskStore({ dbPath: path });
      const claim = st.claimDelivery.bind(st);
      st.claimDelivery = (o) => {
        s.claimNotice("t-w", { via: "prompt", session_id: S }, "agent:claude-code");
        return claim(o);
      };
      return st;
    };
    const r = await waiter({ openStore: racing });
    expect(r).toMatchObject({ exitCode: 0, outcome: "claimed-elsewhere", claimed: [] });
    expect(s.listTaskEvents("t-w").filter((e) => e.kind === "notified").map((e) => e.details.via)).toEqual(["prompt"]);
    // The lost decision rolls back the whole delivery: the other task is neither claimed nor read.
    expect(s.listTaskEvents("t-x").filter((e) => e.kind === "notified")).toEqual([]);
    expect(s.get("t-x")!.readAt).toBeFalsy();
  });

  it("reads rows only when data_version changed; after the claim nothing reads, so a wake costs 4 reads", async () => {
    seed(task("t-w", "scheduled", { wake: true }));
    writeWakeMarker(S, wakeDir());
    let reads = 0;
    const counting = (path: string): TaskStore => {
      const st = new TaskStore({ dbPath: path });
      const list = st.listSessionNotices.bind(st);
      st.listSessionNotices = (o) => {
        reads++;
        return list(o);
      };
      return st;
    };
    const r = await waiter({
      openStore: counting,
      ...clock((n) => {
        if (n === 10) finish("t-w", { wake: true });
      }),
    });
    expect(r.exitCode).toBe(2);
    // The first look, one after the other connection's commit, one under the delivery lock, and the claim transaction's read of what is left.
    expect(reads).toBe(4);
  });

  it("a read that fails after a data_version change reads again at the next poll", async () => {
    seed(task("t-w", "scheduled", { wake: true }));
    writeWakeMarker(S, wakeDir());
    let busy = false;
    const flaky = (path: string): TaskStore => {
      const st = new TaskStore({ dbPath: path });
      const list = st.listSessionNotices.bind(st);
      st.listSessionNotices = (o) => {
        if (busy) {
          busy = false;
          throw new Error("database is locked");
        }
        return list(o);
      };
      return st;
    };
    const time = clock((n) => {
      if (n === 2) {
        finish("t-w", { wake: true });
        busy = true;
      }
    });
    const r = await waiter({ openStore: flaky, ...time });
    // No other commit comes: the poll after the failed read still looks.
    expect(r).toMatchObject({ exitCode: 2, outcome: "woke", claimed: ["t-w"] });
    expect(time.sleeps()).toBe(3);
  });

  it("a read mark that fails inside the claim transaction rolls the claim back: exit 0, the notice stays for the prompt hook", async () => {
    const s = seed(task("t-w", "completed", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const noRead = (path: string): TaskStore => {
      const st = new TaskStore({ dbPath: path });
      st.markRead = () => {
        throw new Error("database is locked");
      };
      return st;
    };
    const r = await waiter({ openStore: noRead });
    expect(r).toMatchObject({ exitCode: 0, outcome: "error", claimed: [] });
    expect(s.listTaskEvents("t-w").filter((e) => e.kind === "notified")).toEqual([]);
    expect(s.listSessionNotices({ sessionId: S }).map((n) => n.record.taskId)).toEqual(["t-w"]);
  });

  it("a claim that fails exits 0 and leaves the notice unclaimed for the prompt hook", async () => {
    const s = seed(task("t-w", "completed", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const noClaim = (path: string): TaskStore => {
      const st = new TaskStore({ dbPath: path });
      st.claimDelivery = () => {
        throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
      };
      return st;
    };
    const r = await waiter({ openStore: noClaim });
    expect(r).toMatchObject({ exitCode: 0, outcome: "error", claimed: [] });
    expect(s.listTaskEvents("t-w").filter((e) => e.kind === "notified")).toEqual([]);
    expect(s.listSessionNotices({ sessionId: S }).map((n) => n.record.taskId)).toEqual(["t-w"]);
  });

  it("after the claim transaction returns, the waiter calls no store method: no read, no write, no close", async () => {
    seed(task("t-w", "completed", { wake: true }), task("t-x", "completed"));
    writeWakeMarker(S, wakeDir());
    const calls: string[] = [];
    const spying = (path: string): TaskStore => {
      const st = new TaskStore({ dbPath: path });
      open.push(st);
      return new Proxy(st, {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver);
          if (typeof value !== "function" || typeof key !== "string") return value;
          return (...args: unknown[]) => {
            calls.push(key);
            const out = (value as (...a: unknown[]) => unknown).apply(receiver, args);
            if (key === "claimDelivery") calls.push("claimDelivery returned");
            return out;
          };
        },
      });
    };
    const r = await waiter({ openStore: spying });
    expect(r).toMatchObject({ exitCode: 2, outcome: "woke", claimed: ["t-w", "t-x"] });
    expect(calls.filter((c) => c === "claimDelivery")).toHaveLength(1);
    expect(calls.at(-1)).toBe("claimDelivery returned");
    expect(calls).not.toContain("claimNotice");
  });

  it("the claim waits for the notice's write callback: no notified row and no read mark until the write resolves", async () => {
    const s = seed(task("t-w", "completed", { wake: true }));
    writeWakeMarker(S, wakeDir());
    let release!: () => void;
    let reached!: () => void;
    const writing = new Promise<void>((ok) => (reached = ok));
    const r = waiter({
      stderr: (t) => {
        expect(t).toContain("t-w");
        reached();
        return new Promise<boolean>((ok) => {
          release = () => ok(true);
        });
      },
    });
    await writing;
    await new Promise((ok) => setTimeout(ok, 20));
    const seen = { notified: s.listTaskEvents("t-w").filter((e) => e.kind === "notified").length, readAt: s.get("t-w")!.readAt };
    release();
    expect(await r).toMatchObject({ exitCode: 2, outcome: "woke" });
    expect(seen).toEqual({ notified: 0, readAt: undefined });
    expect(s.listTaskEvents("t-w").filter((e) => e.kind === "notified")).toHaveLength(1);
    expect(s.get("t-w")!.readAt).toBeTruthy();
  });

  it("a wake removes the notice marker when nothing is left and keeps it when a notice is left", async () => {
    const noticeMarker = join(sessions, "notices", S);
    const mark = () => {
      mkdirSync(dirname(noticeMarker), { recursive: true });
      writeFileSync(noticeMarker, "");
    };
    const s = seed(task("t-w", "completed", { wake: true }));
    writeWakeMarker(S, wakeDir());
    mark();
    expect(await waiter()).toMatchObject({ exitCode: 2, claimed: ["t-w"] });
    expect(existsSync(noticeMarker)).toBe(false);
    // Eleven more finished tasks: the notice lists ten, so one stays for the prompt hook.
    s.upsert(task("t-w2", "completed", { wake: true }), { kind: "created", actor: "cli" });
    for (let i = 0; i < 10; i++) s.upsert(task(`t-r${i}`, "completed"), { kind: "created", actor: "cli" });
    writeWakeMarker(S, wakeDir());
    mark();
    const r = await waiter();
    expect(r).toMatchObject({ exitCode: 2, outcome: "woke" });
    expect(r.claimed).toHaveLength(10);
    expect(existsSync(noticeMarker)).toBe(true);
    expect(s.listSessionNotices({ sessionId: S })).toHaveLength(1);
  });

  it("a notice that cannot reach the hook (its shell is gone) is never claimed", async () => {
    const s = seed(task("t-w", "completed", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const r = await waiter({ stderr: async () => false });
    expect(r).toMatchObject({ exitCode: 0, outcome: "no-reader", claimed: [] });
    expect(s.listTaskEvents("t-w").filter((e) => e.kind === "notified")).toEqual([]);
    expect(s.get("t-w")!.readAt).toBeFalsy();
  });

  it("U5 reproduction: a Stop after the session's only wake task was cancelled exits at the first look and removes the marker", async () => {
    seed(task("t-w", "cancelled", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const time = clock();
    const r = await waiter(time);
    expect(r).toMatchObject({ exitCode: 0, outcome: "nothing-pending", claimed: [] });
    expect(time.sleeps()).toBe(0);
    expect(existsSync(marker())).toBe(false);
  });

  it("a cancelled wake task wakes nobody; its notice goes to the next prompt", async () => {
    const s = seed(task("t-w", "scheduled", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const time = clock((n) => {
      if (n !== 2) return;
      const other = new TaskStore({ dbPath: db });
      try {
        other.upsert(task("t-w", "cancelled", { wake: true }), { kind: "cancelled", actor: "cli" });
      } finally {
        other.close();
      }
    });
    const r = await waiter(time);
    expect(r).toMatchObject({ exitCode: 0, outcome: "nothing-pending", claimed: [] });
    expect(r.errs).toEqual([]);
    expect(existsSync(marker())).toBe(false);
    expect(s.listSessionNotices({ sessionId: S }).map((n) => n.record.taskId)).toEqual(["t-w"]);
  });

  it("one unreadable process table keeps the wait; three in a row count as the claude process gone", async () => {
    for (const fails of [1, 3]) {
      seed(task(`t-ps${fails}`, "scheduled", { wake: true }));
      writeWakeMarker(S, wakeDir());
      const p = procs();
      let looks = 0;
      const proc: WaiterProcess = {
        ...p.proc,
        identity: (pids) => {
          looks++;
          // The start look, then `fails` failed ps runs at the next polls.
          return looks >= 2 && looks < 2 + fails ? pids.map(() => null) : p.proc.identity(pids);
        },
      };
      const r = await waiter({
        proc,
        ...clock((n) => {
          if (n === 5) finish(`t-ps${fails}`, { wake: true });
        }),
      });
      if (fails === 1) expect(r, "one failure").toMatchObject({ exitCode: 2, outcome: "woke" });
      else expect(r, "three failures").toMatchObject({ exitCode: 0, outcome: "claude-gone", claimed: [] });
    }
  });

  it("the waiter exits 0 when its hook shell ends, its pid runs another program, or its parent ended; it claims nothing and touches no marker", async () => {
    for (const end of ["hookExit", "hookReuse", "hookOrphan"] as const) {
      const s = seed(task(`t-${end}`, "scheduled", { wake: true }), task(`t-${end}-other`, "completed"));
      writeWakeMarker(S, wakeDir());
      const p = procs();
      const time = clock((n) => {
        if (n === 2) p[end]();
      });
      const r = await waiter({ proc: p.proc, hookPid: String(HOOK), ...time });
      expect(r, end).toMatchObject({ exitCode: 0, outcome: "hook-gone", claimed: [] });
      // Found at the third poll, the one after the change.
      expect(time.sleeps(), end).toBe(2);
      expect(r.errs, end).toEqual([]);
      expect(existsSync(marker()), end).toBe(true);
      expect(existsSync(pidFile()), end).toBe(false);
      expect(s.listSessionNotices({ sessionId: S }).map((n) => n.record.taskId), end).toContain(`t-${end}-other`);
      expect(s.listTaskEvents(`t-${end}-other`).filter((e) => e.kind === "notified"), end).toEqual([]);
    }
  });

  it("one unreadable look at the hook shell keeps the wait; three in a row count as the hook gone", async () => {
    for (const fails of [1, 3]) {
      seed(task(`t-hps${fails}`, "scheduled", { wake: true }));
      writeWakeMarker(S, wakeDir());
      const p = procs();
      let looks = 0;
      const proc: WaiterProcess = {
        ...p.proc,
        identity: (pids) => {
          looks++;
          const seen = p.proc.identity(pids);
          // The start look, then `fails` looks where only the hook shell's row is unreadable.
          return looks >= 2 && looks < 2 + fails ? seen.map((v, i) => (pids[i] === HOOK ? null : v)) : seen;
        },
      };
      const r = await waiter({
        proc,
        hookPid: String(HOOK),
        ...clock((n) => {
          if (n === 5) finish(`t-hps${fails}`, { wake: true });
        }),
      });
      if (fails === 1) expect(r, "one failure").toMatchObject({ exitCode: 2, outcome: "woke", claimed: [`t-hps${fails}`] });
      else expect(r, "three failures").toMatchObject({ exitCode: 0, outcome: "hook-gone", claimed: [] });
    }
  });

  it("a hook shell that is gone when the wake task completes gets no notice and nothing is claimed", async () => {
    const s = seed(task("t-w", "scheduled", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const p = procs();
    let looks = 0;
    const proc: WaiterProcess = {
      ...p.proc,
      identity: (pids) => {
        // The start look, poll 1, poll 2 (the task finished before it), then the look before the write.
        if (++looks === 4) p.hookExit();
        return p.proc.identity(pids);
      },
    };
    const r = await waiter({
      proc,
      hookPid: String(HOOK),
      ...clock((n) => {
        if (n === 1) finish("t-w", { wake: true });
      }),
    });
    expect(r).toMatchObject({ exitCode: 0, outcome: "hook-gone", claimed: [] });
    expect(looks).toBe(4);
    expect(r.errs).toEqual([]);
    expect(s.listTaskEvents("t-w").filter((e) => e.kind === "notified")).toEqual([]);
    expect(existsSync(marker())).toBe(true);
  });

  it("a hook shell that is gone at the start look: the waiter exits 0 at once, writes no pid file and claims nothing", async () => {
    const s = seed(task("t-hg0", "scheduled", { wake: true }), task("t-hg0-other", "completed"));
    writeWakeMarker(S, wakeDir());
    const p = procs();
    p.hookExit();
    const time = clock();
    const r = await waiter({ proc: p.proc, hookPid: String(HOOK), ...time });
    expect(r).toMatchObject({ exitCode: 0, outcome: "hook-gone", claimed: [] });
    expect(time.sleeps()).toBe(0);
    expect(existsSync(pidFile())).toBe(false);
    expect(existsSync(marker())).toBe(true);
    expect(s.listTaskEvents("t-hg0-other").filter((e) => e.kind === "notified")).toEqual([]);
  });

  it("a hook shell unreadable at the start look is not gone: the look is taken again after a poll; three unreadable start looks end it", async () => {
    for (const fails of [1, 2, 3]) {
      const id = `t-hs${fails}`;
      seed(task(id, "scheduled", { wake: true }));
      writeWakeMarker(S, wakeDir());
      const p = procs();
      let looks = 0;
      const proc: WaiterProcess = {
        ...p.proc,
        identity: (pids) => {
          const seen = p.proc.identity(pids);
          // The first `fails` start looks: only the hook shell's row is unreadable.
          return ++looks <= fails ? seen.map((v, i) => (pids[i] === HOOK ? null : v)) : seen;
        },
      };
      const time = clock((n) => {
        if (n === 4) finish(id, { wake: true });
      });
      const r = await waiter({ proc, hookPid: String(HOOK), ...time });
      if (fails < 3) {
        expect(r, `${fails} unreadable`).toMatchObject({ exitCode: 2, outcome: "woke", claimed: [id] });
      } else {
        expect(r, "3 unreadable").toMatchObject({ exitCode: 0, outcome: "hook-gone", claimed: [] });
        // A poll between start looks; no pid file was written.
        expect(time.sleeps()).toBe(2);
        expect(existsSync(pidFile())).toBe(false);
      }
    }
  });

  it("a hook shell first read at a later start look is held to that look: when its pid then runs another program, the wait ends", async () => {
    seed(task("t-hl", "scheduled", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const p = procs();
    let looks = 0;
    const proc: WaiterProcess = {
      ...p.proc,
      identity: (pids) => {
        const seen = p.proc.identity(pids);
        return ++looks === 1 ? seen.map((v, i) => (pids[i] === HOOK ? null : v)) : seen;
      },
    };
    const time = clock((n) => {
      if (n === 2) p.hookReuse();
    });
    const r = await waiter({ proc, hookPid: String(HOOK), ...time });
    expect(r).toMatchObject({ exitCode: 0, outcome: "hook-gone", claimed: [] });
    expect(time.sleeps()).toBe(2);
  });

  it("an unreadable start look at the claude process is taken again after a poll: the walk or its row unreadable twice keeps the wait, three times ends it", async () => {
    for (const how of ["walk", "row"] as const) {
      for (const fails of [1, 2, 3]) {
        const id = `t-cs-${how}${fails}`;
        seed(task(id, "scheduled", { wake: true }));
        writeWakeMarker(S, wakeDir());
        const p = procs();
        let walks = 0;
        let looks = 0;
        const proc: WaiterProcess = {
          ...p.proc,
          // A `ps` that timed out under load: the walk throws, or the claude row reads as unknown.
          claudePid: () => {
            if (how === "walk" && ++walks <= fails) throw new Error("ps timed out");
            return p.proc.claudePid();
          },
          identity: (pids) => (how === "row" && ++looks <= fails ? pids.map(() => null) : p.proc.identity(pids)),
        };
        const time = clock((n) => {
          if (n === 4) finish(id, { wake: true });
        });
        const r = await waiter({ proc, ...time });
        if (fails < 3) {
          expect(r, `${how} ${fails}`).toMatchObject({ exitCode: 2, outcome: "woke", claimed: [id] });
        } else {
          expect(r, `${how} 3`).toMatchObject({ exitCode: 0, outcome: "no-claude", claimed: [] });
          expect(time.sleeps(), `${how} 3`).toBe(2);
          expect(existsSync(pidFile()), `${how} 3`).toBe(false);
        }
      }
    }
  });

  it("an unreadable look right before the write is not a gone hook: the notice is written and claimed", async () => {
    seed(task("t-pw", "scheduled", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const p = procs();
    let looks = 0;
    const proc: WaiterProcess = {
      ...p.proc,
      // The start look, poll 1, poll 2 (the task finished before it), then the look before the write.
      identity: (pids) => (++looks === 4 ? pids.map(() => null) : p.proc.identity(pids)),
    };
    const r = await waiter({
      proc,
      hookPid: String(HOOK),
      ...clock((n) => {
        if (n === 1) finish("t-pw", { wake: true });
      }),
    });
    expect(looks).toBe(4);
    expect(r).toMatchObject({ exitCode: 2, outcome: "woke", claimed: ["t-pw"] });
  });

  it("without a valid hook pid the waiter keeps the rules it had before: the hook shell is not looked at", async () => {
    for (const hookPid of [undefined, "", "0", "1", "abc", "12x", "-5", " 5151", "4194305"]) {
      const id = `t-hp-${hookPid ?? "none"}`;
      seed(task(id, "scheduled", { wake: true }));
      writeWakeMarker(S, wakeDir());
      const p = procs();
      p.hookExit();
      const r = await waiter({
        proc: p.proc,
        hookPid,
        ...clock((n) => {
          if (n === 2) finish(id, { wake: true });
        }),
      });
      expect(r, String(hookPid)).toMatchObject({ exitCode: 2, outcome: "woke", claimed: [id] });
    }
  });

  it("when its claude process runs another session (/clear, /resume), the waiter exits 0 and claims nothing", async () => {
    const s = seed(task("t-w", "scheduled", { wake: true }));
    writeWakeMarker(S, wakeDir());
    let runs = S;
    const time = clock((n) => {
      if (n === 2) runs = "0aaa0000-0000-4000-8000-000000000002";
      if (n === 3) finish("t-w", { wake: true });
    });
    const r = await waiter({ proc: { ...procs().proc, session: () => runs }, ...time });
    expect(r).toMatchObject({ exitCode: 0, outcome: "session-changed", claimed: [] });
    expect(s.listTaskEvents("t-w").filter((e) => e.kind === "notified")).toEqual([]);
  });

  it("a waiter whose pid file is gone writes it again and keeps waiting, whatever the marker's time says", async () => {
    // A wake enqueue refreshes the marker, later than or in the same millisecond as the waiter's own start.
    for (const at of [T0 + 60_000, T0]) {
      const id = `t-${at}`;
      seed(task(id, "scheduled", { wake: true }));
      writeWakeMarker(S, wakeDir());
      let rewritten: string | undefined;
      const time = clock((n) => {
        if (n === 1) {
          rmSync(pidFile());
          writeWakeMarker(S, wakeDir(), new Date(at));
        }
        if (n === 2) rewritten = existsSync(pidFile()) ? readFileSync(pidFile(), "utf8") : undefined;
        if (n === 3) finish(id, { wake: true });
      });
      const r = await waiter(time);
      expect(r, String(at)).toMatchObject({ exitCode: 2, outcome: "woke", claimed: [id] });
      expect(rewritten, String(at)).toBe("1001\n");
    }
  });

  it("when a newer waiter ends and removes its own pid file, the older one writes it again and keeps waiting", async () => {
    seed(task("t-w", "scheduled", { wake: true }));
    writeWakeMarker(S, wakeDir());
    let newer: Awaited<ReturnType<typeof waiter>> | undefined;
    let refreshedAt: number | undefined;
    let rewritten: string | undefined;
    const time = clock(async (n) => {
      if (n === 1) {
        // The newer waiter starts a minute later (it refreshes the marker and writes its pid), then is stopped.
        const stop = new AbortController();
        stop.abort();
        newer = await waiter({ ...clock(() => {}, T0 + 60_000), proc: procs(1002).proc, signal: stop.signal });
        refreshedAt = statSync(marker()).mtimeMs;
      }
      if (n === 2) rewritten = existsSync(pidFile()) ? readFileSync(pidFile(), "utf8") : undefined;
      if (n === 3) finish("t-w", { wake: true });
    });
    const r = await waiter(time);
    expect(newer).toMatchObject({ exitCode: 0, outcome: "stopped" });
    expect(refreshedAt).toBe(T0 + 60_000);
    expect(rewritten).toBe("1001\n");
    expect(r).toMatchObject({ exitCode: 2, outcome: "woke", claimed: ["t-w"] });
  });

  it("three waiters of one session: the newest keeps the pid file, the two older ones exit 0 replaced", async () => {
    seed(task("t-w", "scheduled", { wake: true }));
    writeWakeMarker(S, wakeDir());
    let second: Promise<Awaited<ReturnType<typeof waiter>>> | undefined;
    let third: Promise<Awaited<ReturnType<typeof waiter>>> | undefined;
    let named: string | undefined;
    const c = clock((n) => {
      if (n === 1) named = readFileSync(pidFile(), "utf8");
      if (n === 2) finish("t-w", { wake: true });
    });
    // Each waiter's first sleep is the next Stop: a newer waiter starts and writes its pid.
    const b = clock((n) => {
      if (n === 1) third = waiter({ ...c, proc: procs(1003).proc });
    });
    const a = clock((n) => {
      if (n === 1) second = waiter({ ...b, proc: procs(1002).proc });
    });
    const first = await waiter({ ...a, proc: procs(1001).proc });
    expect(first).toMatchObject({ exitCode: 0, outcome: "replaced", claimed: [] });
    expect(await second!).toMatchObject({ exitCode: 0, outcome: "replaced", claimed: [] });
    expect(await third!).toMatchObject({ exitCode: 2, outcome: "woke", claimed: ["t-w"] });
    expect(named).toBe("1003\n");
    expect(existsSync(pidFile())).toBe(false);
  });

  it("a legacy-only home (only ~/.ebb/queue.sqlite): the waiter reads the file the hooks read and owns its markers", async () => {
    const legacy = join(homedir(), ".ebb", "queue.sqlite");
    mkdirSync(dirname(legacy), { recursive: true });
    try {
      rmSync(dirname(db), { recursive: true, force: true });
      const s = new TaskStore({ dbPath: legacy });
      open.push(s);
      expect(defaultDbPath()).toBe(legacy);
      s.setMeta(SESSION_NOTICES_SINCE_META_KEY, "2026-01-01T00:00:00.000Z");
      s.upsert(task("t-legacy", "completed", { wake: true }), { kind: "created", actor: "cli" });
      writeWakeMarker(S, wakeDir());
      // No --db: the default ledger, as the hook starts it.
      const r = await waiter({ db: undefined });
      expect(r).toMatchObject({ exitCode: 2, outcome: "woke", claimed: ["t-legacy"] });
      // As the default ledger's waiter it owns the marker: the next Stop's waiter finds nothing pending and removes it.
      expect(await waiter({ db: undefined })).toMatchObject({ exitCode: 0, outcome: "nothing-pending" });
      expect(existsSync(marker())).toBe(false);
    } finally {
      rmSync(dirname(legacy), { recursive: true, force: true });
    }
  });

  it("a wake task committed between the waiter's empty read and its removal of the marker keeps the marker; the waiter keeps waiting", async () => {
    seed(task("t-plain", "scheduled"));
    writeWakeMarker(S, wakeDir());
    let kept: boolean | undefined;
    const time = clock((n) => {
      if (n === 1) kept = existsSync(marker());
      if (n === 2) finish("t-late", { wake: true });
    });
    const r = await waiter({ ...time, openStore: onTaskRead((n) => n === 1 && enqueueWake("t-late")) });
    expect(kept).toBe(true);
    expect(r).toMatchObject({ exitCode: 2, outcome: "woke", claimed: ["t-late"] });
  });

  it("when the look after the removal fails, the marker is written again and the waiter looks again at its next poll", async () => {
    seed(task("t-plain", "scheduled"));
    writeWakeMarker(S, wakeDir());
    let kept: boolean | undefined;
    const time = clock((n) => {
      if (n === 1) kept = existsSync(marker());
    });
    const busy = onTaskRead((n) => {
      if (n === 2) throw new Error("database is locked");
    });
    const r = await waiter({ ...time, openStore: busy });
    expect(kept).toBe(true);
    // The next poll looks with no new commit, finds nothing and removes the marker.
    expect(time.sleeps()).toBe(1);
    expect(r).toMatchObject({ exitCode: 0, outcome: "nothing-pending" });
    expect(existsSync(marker())).toBe(false);
  });

  it("a wake task queued while the waiter claims keeps the marker: the waiter exits 2 and the next Stop waits for it", async () => {
    seed(task("t-w", "completed", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const claiming = (path: string): TaskStore => {
      const st = new TaskStore({ dbPath: path });
      const claim = st.claimNotice.bind(st);
      st.claimNotice = (id, details, actor) => {
        enqueueWake("t-next");
        return claim(id, details, actor);
      };
      return st;
    };
    const r = await waiter({ openStore: claiming });
    expect(r).toMatchObject({ exitCode: 2, outcome: "woke", claimed: ["t-w"] });
    expect(existsSync(marker())).toBe(true);
  });

  it("a waiter on another ledger removes no marker: not when nothing is pending there, not after a wake", async () => {
    const other = join(dir, "other.db");
    const o = new TaskStore({ dbPath: other });
    open.push(o);
    o.setMeta(SESSION_NOTICES_SINCE_META_KEY, "2026-01-01T00:00:00.000Z");
    o.upsert(task("t-plain", "scheduled"), { kind: "created", actor: "cli" });
    writeWakeMarker(S, wakeDir());
    const noticeMarker = join(sessions, "notices", S);
    mkdirSync(dirname(noticeMarker), { recursive: true });
    writeFileSync(noticeMarker, "x\n");
    expect(await waiter({ db: other })).toMatchObject({ exitCode: 0, outcome: "nothing-pending" });
    expect(existsSync(marker())).toBe(true);
    expect(existsSync(noticeMarker)).toBe(true);
    o.upsert(task("t-w", "completed", { wake: true }), { kind: "completed", actor: "tick" });
    expect(await waiter({ db: other })).toMatchObject({ exitCode: 2, outcome: "woke", claimed: ["t-w"] });
    expect(existsSync(marker())).toBe(true);
    expect(existsSync(noticeMarker)).toBe(true);
  });

  it("a stop signal ends the wait with exit 0 and removes the pid file", async () => {
    seed(task("t-w", "scheduled", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const stop = new AbortController();
    const r = await waiter({
      signal: stop.signal,
      ...clock((n) => {
        if (n === 2) stop.abort();
      }),
    });
    expect(r).toMatchObject({ exitCode: 0, outcome: "stopped" });
    expect(existsSync(pidFile())).toBe(false);
    expect(existsSync(marker())).toBe(true);
  });

  it("the waiter refreshes the marker's age at every start; the tick sweep removes a marker with nothing to wait for at its next pass, 1 minute old too", async () => {
    const s = seed(task("t-w", "scheduled", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const old = new Date(Date.now() - 13 * 3_600_000);
    utimesSync(marker(), old, old);
    const stop = new AbortController();
    await waiter({
      signal: stop.signal,
      now: () => new Date(),
      sleep: async () => {
        stop.abort();
      },
    });
    expect(Date.now() - statSync(marker()).mtimeMs).toBeLessThan(60_000);
    const stale = "aaaa1111-0000-4000-8000-000000000001";
    writeWakeMarker(stale, wakeDir());
    const minute = new Date(Date.now() - 60_000);
    utimesSync(join(wakeDir(), stale), minute, minute);
    expect(wakeSweep(s, wakeDir())).toEqual([stale]);
    expect(existsSync(marker())).toBe(true);
    expect(existsSync(join(wakeDir(), stale))).toBe(false);
  });

  it("a waiter on another ledger never touches the marker's time", async () => {
    const other = join(dir, "other.db");
    const o = new TaskStore({ dbPath: other });
    open.push(o);
    o.setMeta(SESSION_NOTICES_SINCE_META_KEY, "2026-01-01T00:00:00.000Z");
    o.upsert(task("t-w", "scheduled", { wake: true }), { kind: "created", actor: "cli" });
    writeWakeMarker(S, wakeDir());
    const old = new Date(T0 - 3 * 86_400_000);
    utimesSync(marker(), old, old);
    const r = await waiter({ db: other, ...clock(), pollMs: MARKER_REFRESH_MS, limitMs: 5 * MARKER_REFRESH_MS });
    expect(r).toMatchObject({ exitCode: 0, outcome: "limit" });
    expect(statSync(marker()).mtimeMs).toBe(old.getTime());
  });

  it("a waiter sets its marker's time once an hour, not at every poll", async () => {
    seed(task("t-w", "scheduled", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const seen: number[] = [];
    const time = clock(() => {
      seen.push(Math.round(statSync(marker()).mtimeMs));
    });
    const r = await waiter({ ...time, pollMs: 300_000, limitMs: 90 * 60_000 });
    expect(r).toMatchObject({ exitCode: 0, outcome: "limit" });
    // The start sets it to T0; the poll at 60 minutes, seen after the 13th sleep, sets it once more.
    expect([...new Set(seen)]).toEqual([T0, T0 + MARKER_REFRESH_MS]);
    expect(seen.indexOf(T0 + MARKER_REFRESH_MS)).toBe(12);
  });

  it("a marker removed by another process during the wait is not written back; the waiter keeps waiting while work is left", async () => {
    seed(task("t-w", "scheduled", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const stop = new AbortController();
    const time = clock((n) => {
      if (n === 2) rmSync(marker());
      if (n === 6) stop.abort();
    });
    const r = await waiter({ ...time, signal: stop.signal, pollMs: MARKER_REFRESH_MS, limitMs: 10 * MARKER_REFRESH_MS });
    expect(r).toMatchObject({ exitCode: 0, outcome: "stopped", claimed: [] });
    expect(time.sleeps()).toBe(6);
    expect(existsSync(marker())).toBe(false);
  });

  it("the sweep keeps an old marker while its session has a wake task to come, and removes any marker older than 7 days", () => {
    const now = new Date();
    const at = (msAgo: number) => new Date(now.getTime() - msAgo);
    const s = seed(task("t-open", "scheduled", { wake: true }));
    const pending = S;
    const fileDue = "bbbb2222-0000-4000-8000-000000000003";
    const fileDueOld = "cccc3333-0000-4000-8000-000000000004";
    const ancient = "dddd4444-0000-4000-8000-000000000005";
    // A completed wake task whose result file is not recorded yet; and one that completed 8 days ago.
    for (const [id, sid, completed] of [
      ["t-file", fileDue, at(3_600_000)],
      ["t-file-old", fileDueOld, at(8 * 86_400_000)],
      ["t-ancient", ancient, at(3_600_000)],
    ] as const) {
      const r = task(id, id === "t-ancient" ? "scheduled" : "completed", { wake: true });
      const body = JSON.parse(r.bodyJson!);
      s.upsert({
        ...r,
        originSessionId: sid,
        ...(id === "t-ancient" ? {} : { completedAt: completed.toISOString() }),
        bodyJson: JSON.stringify({ ...body, handoff: { wake: true, resultPath: `/tmp/${id}.md` } }),
      });
    }
    for (const sid of [pending, fileDue, fileDueOld]) {
      writeWakeMarker(sid, wakeDir());
      utimesSync(join(wakeDir(), sid), at(13 * 3_600_000), at(13 * 3_600_000));
    }
    writeWakeMarker(ancient, wakeDir());
    utimesSync(join(wakeDir(), ancient), at(8 * 86_400_000), at(8 * 86_400_000));
    expect(wakeSweep(s, wakeDir(), now).sort()).toEqual([ancient, fileDueOld].sort());
    expect(existsSync(join(wakeDir(), pending))).toBe(true);
    expect(existsSync(join(wakeDir(), fileDue))).toBe(true);
    // Without a ledger, only the 7-day rule applies.
    writeWakeMarker(ancient, wakeDir());
    utimesSync(join(wakeDir(), ancient), at(8 * 86_400_000), at(8 * 86_400_000));
    expect(wakeSweep(undefined, wakeDir(), now)).toEqual([ancient]);
  });

  it("the sweep puts back a marker whose session queued a wake task between the sweep's read and its removal", () => {
    for (const age of [60_000, 8 * 86_400_000]) {
      const s = seed(task("t-plain", "scheduled"));
      writeWakeMarker(S, wakeDir());
      utimesSync(marker(), new Date(Date.now() - age), new Date(Date.now() - age));
      // Within 7 days the sweep reads, then removes: the task lands after its read. Past 7 days it
      // removes without a read: the task's commit came first and its marker refresh is the one the removal undoes.
      if (age > 86_400_000) enqueueWake(`t-new-${age}`, true);
      const racing = onTaskRead((n) => n === 1 && age < 86_400_000 && enqueueWake(`t-new-${age}`))(db);
      open.push(racing);
      expect(wakeSweep(racing, wakeDir()), String(age)).toEqual([]);
      expect(existsSync(marker()), String(age)).toBe(true);
      // Without a new wake task, the same sweep removes it.
      s.upsert(task(`t-new-${age}`, "cancelled", { wake: true }), { kind: "cancelled", actor: "cli" });
      utimesSync(marker(), new Date(Date.now() - age), new Date(Date.now() - age));
      expect(wakeSweep(s, wakeDir()), String(age)).toEqual([S]);
    }
  });
  it("the sweep writes back a missing marker for a wake task of the last 7 days still to come, with that task's enqueue time", () => {
    const now = new Date();
    const queued = new Date(now.getTime() - 3_600_000);
    const old = "eeee5555-0000-4000-8000-000000000006";
    const plain = "ffff6666-0000-4000-8000-000000000007";
    const s = seed(
      // A remover died between its unlink and its second look: the task is pending, the marker is gone.
      { ...task("t-lost", "scheduled", { wake: true }), enqueuedAt: queued.toISOString() },
      { ...task("t-old", "scheduled", { wake: true }), originSessionId: old, enqueuedAt: new Date(now.getTime() - 8 * 86_400_000).toISOString() },
      { ...task("t-plain", "scheduled"), originSessionId: plain, enqueuedAt: queued.toISOString() },
    );
    expect(wakeSweep(s, wakeDir(), now)).toEqual([]);
    expect(Math.abs(statSync(marker()).mtimeMs - queued.getTime())).toBeLessThan(1_000);
    // Past the 7 days the marker rule removes it anyway; a task with no wake never gets one.
    expect(existsSync(join(wakeDir(), old))).toBe(false);
    expect(existsSync(join(wakeDir(), plain))).toBe(false);
    // The next sweep keeps it: a wake task is still to come.
    expect(wakeSweep(s, wakeDir(), now)).toEqual([]);
    expect(existsSync(marker())).toBe(true);
    // Without a ledger nothing comes back.
    rmSync(marker());
    expect(wakeSweep(undefined, wakeDir(), now)).toEqual([]);
    expect(existsSync(marker())).toBe(false);
  });
});

describe("the wake floor: no wake before 61 s, so Claude Code's cap on quick wakes never holds it", () => {
  /** A waiter with the real floor whose writes record the clock's time. */
  async function floored(time: ReturnType<typeof clock>, opts: Partial<WakeWaiterOptions> = {}) {
    const writes: number[] = [];
    const r = await waiter({
      ...time,
      minWakeMs: WAKE_FLOOR_MS,
      stderr: () => {
        writes.push(time.at());
        return true;
      },
      ...opts,
    });
    return { ...r, writes };
  }

  it("the floor is 61 s: Claude Code exempts a hook run of 60 s or more from the cap", () => {
    expect(WAKE_FLOOR_MS).toBe(61_000);
  });

  it("a notice ready at the start is written at 61 s, not before, and wakes", async () => {
    const s = seed(task("t-w", "completed", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const time = clock();
    const r = await floored(time);
    expect(r).toMatchObject({ exitCode: 2, outcome: "woke", claimed: ["t-w"] });
    expect(r.writes).toEqual([T0 + 61_000]);
    // Twelve 5 s polls, then the second left to the floor.
    expect(time.sleeps()).toBe(13);
    expect(s.listTaskEvents("t-w").filter((e) => e.kind === "notified").map((e) => e.details.via)).toEqual(["rewake"]);
  });

  it("a notice that comes at 5 minutes wakes at that poll, with no extra wait", async () => {
    seed(task("t-w", "scheduled", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const time = clock((n) => {
      if (n === 60) finish("t-w", { wake: true });
    });
    const r = await floored(time);
    expect(r).toMatchObject({ exitCode: 2, outcome: "woke", claimed: ["t-w"] });
    expect(r.writes).toEqual([T0 + 300_000]);
  });

  it("the prompt hook claims the notice at 30 s: the waiter writes nothing and exits 0", async () => {
    const s = seed(task("t-w", "completed", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const time = clock(async (n) => {
      // The user typed a prompt: the prompt hook prints and claims the notice.
      if (n === 6) await runQueueNotices({ db, hook: true, hookInput, dir: join(sessions, "notices"), print: () => {} });
    });
    const r = await floored(time);
    // The claimed notice is no longer pending, so the waiter finds nothing left and ends as at its first look.
    expect(r).toMatchObject({ exitCode: 0, outcome: "nothing-pending", claimed: [] });
    expect(r.writes).toEqual([]);
    expect(time.at()).toBe(T0 + 30_000);
    expect(s.listTaskEvents("t-w").filter((e) => e.kind === "notified").map((e) => e.details.via)).toEqual(["prompt"]);
  });

  it("the hook shell ends at 30 s with a notice waiting for the floor: exit 0 at that poll, nothing written or claimed", async () => {
    const s = seed(task("t-w", "completed", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const p = procs();
    const time = clock((n) => {
      if (n === 6) p.hookExit();
    });
    const r = await floored(time, { proc: p.proc, hookPid: String(HOOK) });
    expect(r).toMatchObject({ exitCode: 0, outcome: "hook-gone", claimed: [] });
    expect(r.writes).toEqual([]);
    expect(time.at()).toBe(T0 + 30_000);
    expect(s.listTaskEvents("t-w").filter((e) => e.kind === "notified")).toEqual([]);
  });

  it("the claude process ends at 20 s with a notice ready: exit 0 at that poll, nothing claimed, the marker kept", async () => {
    const s = seed(task("t-w", "completed", { wake: true }));
    writeWakeMarker(S, wakeDir());
    const p = procs();
    const time = clock((n) => {
      if (n === 4) p.exit();
    });
    const r = await floored(time, { proc: p.proc });
    expect(r).toMatchObject({ exitCode: 0, outcome: "claude-gone", claimed: [] });
    expect(r.writes).toEqual([]);
    expect(time.at()).toBe(T0 + 20_000);
    expect(s.listTaskEvents("t-w").filter((e) => e.kind === "notified")).toEqual([]);
    expect(existsSync(marker())).toBe(true);
  });

  it("nothing pending at the start: exit 0 at once, not at the floor", async () => {
    seed();
    writeWakeMarker(S, wakeDir());
    const time = clock();
    const r = await floored(time);
    expect(r).toMatchObject({ exitCode: 0, outcome: "nothing-pending" });
    expect(time.sleeps()).toBe(0);
  });
});

describe("the change counter: a commit that writes no task, event or job reads no rows", () => {
  interface RawDb {
    prepare(sql: string): { run(...a: unknown[]): unknown };
    exec(sql: string): void;
    close(): void;
  }
  /** A raw handle, as an older CLI or another core writes: node:sqlite, else better-sqlite3 (CI's Node 20). */
  function rawDb(): RawDb {
    const req = createRequire(import.meta.url);
    try {
      const { DatabaseSync } = req("node:sqlite") as { DatabaseSync: new (p: string) => RawDb };
      return new DatabaseSync(db);
    } catch {
      const Database = req("better-sqlite3") as new (p: string) => RawDb;
      return new Database(db);
    }
  }
  function raw(f: (r: RawDb) => void): void {
    const r = rawDb();
    try {
      f(r);
    } finally {
      r.close();
    }
  }
  function other(f: (s: TaskStore) => void): void {
    const s = new TaskStore({ dbPath: db });
    try {
      f(s);
    } finally {
      s.close();
    }
  }
  /** A commit of one meta key by another connection: the tick's readiness, the channels heartbeat. */
  const metaCommit = (n: number) => other((s) => s.setMeta("last_tick_at", new Date(T0 + n).toISOString()));
  const wakeBody = JSON.parse(task("t-w", "scheduled", { wake: true }).bodyJson!) as Record<string, unknown>;

  /** A store that counts the waiter's row reads; `everyCommit` reads the rows on every data_version move, as before the counter. */
  function opener(opts: { everyCommit?: boolean; onCount?: (n: number) => void; onRead?: (n: number) => void } = {}) {
    const seen = { reads: 0 };
    const openStore = (path: string): TaskStore => {
      const st = new TaskStore({ dbPath: path });
      const list = st.listSessionNotices.bind(st);
      st.listSessionNotices = (o) => {
        const rows = list(o);
        seen.reads++;
        opts.onRead?.(seen.reads);
        return rows;
      };
      const count = st.ledgerChangeCount.bind(st);
      let calls = 0;
      st.ledgerChangeCount = () => {
        calls++;
        const n = opts.everyCommit ? -calls : count();
        opts.onCount?.(calls);
        return n;
      };
      return st;
    };
    return { openStore, seen };
  }

  /** A new ledger and sessions folder with the session's wake task scheduled and its marker written. */
  function fresh(): void {
    for (const s of open.splice(0)) s.close();
    for (const sfx of ["", "-wal", "-shm"]) rmSync(db + sfx, { force: true });
    rmSync(sessions, { recursive: true, force: true });
    seed(task("t-w", "scheduled", { wake: true }), task("t-x", "scheduled"));
    writeWakeMarker(S, wakeDir());
  }

  /** The same script run under the old rule and the new one: what each waiter did and when. */
  async function differential(script: (n: number) => void, hooks: Parameters<typeof opener>[0] = {}) {
    const run = async (everyCommit: boolean) => {
      fresh();
      const o = opener({ ...hooks, everyCommit });
      const time = clock(script);
      const r = await waiter({ ...time, openStore: o.openStore, limitMs: 60_000 });
      return { exitCode: r.exitCode, outcome: r.outcome, claimed: r.claimed, errs: r.errs, sleeps: time.sleeps(), reads: o.seen.reads };
    };
    const before = await run(true);
    const after = await run(false);
    const { reads: readsBefore, ...b } = before;
    const { reads: readsAfter, ...a } = after;
    expect(a).toEqual(b);
    return { result: a, readsBefore, readsAfter };
  }

  const scripts: Array<[string, (n: number) => void, { exitCode: number; outcome: string }]> = [
    ["a completion by the tick", (n) => n === 3 && finish("t-w", { wake: true }), { exitCode: 2, outcome: "woke" }],
    [
      "a failure",
      (n) => n === 3 && other((s) => s.upsert({ ...task("t-w", "failed", { wake: true }), error: "boom" }, { kind: "failed", actor: "tick" })),
      { exitCode: 2, outcome: "woke" },
    ],
    [
      "a reply: a child task of the session that completes",
      (n) => n === 3 && other((s) => s.upsert({ ...task("t-reply", "completed", { wake: true }), parentTaskId: "t-w" }, { kind: "completed", actor: "tick" })),
      { exitCode: 2, outcome: "woke" },
    ],
    ["a cancel: no wake, and nothing is left to wait for", (n) => n === 3 && other((s) => s.upsert(task("t-w", "cancelled", { wake: true }), { kind: "cancelled", actor: "cli" })), { exitCode: 0, outcome: "nothing-pending" }],
    [
      "a write by an older CLI: one raw UPDATE, no event",
      (n) => n === 3 && raw((r) => r.prepare(`UPDATE tasks SET status = 'completed', completed_at = ? WHERE task_id = 't-w'`).run(new Date().toISOString())),
      { exitCode: 2, outcome: "woke" },
    ],
    [
      "a write by the Python core: its upsert and event in one transaction",
      (n) =>
        n === 3 &&
        raw((r) => {
          const at = new Date().toISOString();
          r.exec("BEGIN IMMEDIATE");
          r.prepare(
            `INSERT INTO tasks (task_id, status, enqueued_at, completed_at, region, body_json, title)
             VALUES ('t-w', 'completed', ?, ?, 'FR', ?, 'title t-w')
             ON CONFLICT(task_id) DO UPDATE SET status = excluded.status, completed_at = excluded.completed_at, body_json = excluded.body_json`,
          ).run(at, at, JSON.stringify(wakeBody));
          r.prepare(`INSERT INTO task_events (task_id, at, kind, actor, details) VALUES ('t-w', ?, 'completed', 'tick', '{}')`).run(at);
          r.exec("COMMIT");
        }),
      { exitCode: 2, outcome: "woke" },
    ],
    [
      "two commits in one poll: a meta write, then the completion",
      (n) => {
        if (n !== 3) return;
        metaCommit(n);
        finish("t-w", { wake: true });
      },
      { exitCode: 2, outcome: "woke" },
    ],
    [
      "five meta-only commits, then the completion",
      (n) => (n <= 5 ? metaCommit(n) : n === 6 && finish("t-w", { wake: true })),
      { exitCode: 2, outcome: "woke" },
    ],
  ];

  for (const [name, script, expected] of scripts) {
    it(`no missed wake against a read on every commit: ${name}`, async () => {
      const { result } = await differential(script);
      expect(result).toMatchObject(expected);
    });
  }

  it("meta-only commits read no rows; a task commit does", async () => {
    const { result, readsBefore, readsAfter } = await differential((n) => (n <= 5 ? metaCommit(n) : n === 6 && finish("t-x")));
    // Neither wakes on a task without wake; the session still waits, so the run ends at the limit.
    expect(result).toMatchObject({ exitCode: 0, outcome: "limit" });
    // The first look and the one after the task commit, against one per commit.
    expect(readsAfter).toBe(2);
    expect(readsBefore).toBe(7);
  });

  it("a completion that lands between the counter read and the row read is seen by that read; one right after the row read, at the next poll", async () => {
    for (const at of ["count", "read"] as const) {
      // Another task's commit at the second sleep; the waiter's second count and second read come at the poll after it.
      const { result } = await differential((n) => n === 2 && finish("t-x"), {
        onCount: (n) => at === "count" && n === 2 && finish("t-w", { wake: true }),
        onRead: (n) => at === "read" && n === 2 && finish("t-w", { wake: true }),
      });
      expect(result, at).toMatchObject({ exitCode: 2, outcome: "woke", claimed: ["t-w", "t-x"] });
      expect(result.sleeps, at).toBe(at === "count" ? 2 : 3);
    }
  });

  it("with the counter's triggers dropped by hand, a completion still wakes at the first commit 100 s after the last read", async () => {
    fresh();
    const dropTriggers = (r: RawDb) => {
      for (const t of ["tasks", "task_events", "jobs"]) for (const op of ["insert", "update", "delete"]) r.exec(`DROP TRIGGER IF EXISTS ledger_change_count_${t}_${op}`);
    };
    // Every TaskStore open creates the triggers again, so the writers here are raw handles.
    const time = clock((n) =>
      raw((r) => {
        if (n === 2) r.prepare(`UPDATE tasks SET status = 'completed', completed_at = ? WHERE task_id = 't-w'`).run(new Date().toISOString());
        else r.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('last_tick_at', ?)`).run(String(n));
      }),
    );
    const openStore = (path: string) => {
      const st = opener().openStore(path);
      raw(dropTriggers);
      return st;
    };
    const r = await waiter({ ...time, openStore, limitMs: 300_000 });
    expect(r).toMatchObject({ exitCode: 2, outcome: "woke", claimed: ["t-w"] });
    expect(time.at() - T0).toBeGreaterThanOrEqual(TIME_CHECK_MS);
    expect(time.at() - T0).toBeLessThan(TIME_CHECK_MS + WAITER_POLL_MS + 1);
  });

  it("with the counter's triggers dropped and no commit after the completion, the waiter still wakes 100 s after its last read", async () => {
    fresh();
    const dropTriggers = (r: RawDb) => {
      for (const t of ["tasks", "task_events", "jobs"]) for (const op of ["insert", "update", "delete"]) r.exec(`DROP TRIGGER IF EXISTS ledger_change_count_${t}_${op}`);
    };
    // The only commit: the completion, by a raw handle, while the counter cannot move.
    const time = clock((n) => {
      if (n === 2) raw((r) => r.prepare(`UPDATE tasks SET status = 'completed', completed_at = ? WHERE task_id = 't-w'`).run(new Date().toISOString()));
    });
    const openStore = (path: string) => {
      const st = opener().openStore(path);
      raw(dropTriggers);
      return st;
    };
    const r = await waiter({ ...time, openStore, limitMs: 300_000 });
    expect(r).toMatchObject({ exitCode: 2, outcome: "woke", claimed: ["t-w"] });
    expect(time.at() - T0).toBeGreaterThanOrEqual(TIME_CHECK_MS);
    expect(time.at() - T0).toBeLessThan(TIME_CHECK_MS + WAITER_POLL_MS + 1);
  });

  it("a notice window that ends by the clock ends the wait no later than 100 s after a read on every commit would", async () => {
    // The session's only work: a wake task that completed and waits for its result file, 30 s from the 7-day edge.
    const awaiting = (): void => {
      const r = task("t-w", "completed", { wake: true });
      const body = JSON.parse(r.bodyJson!) as Record<string, unknown>;
      store().upsert(
        { ...r, completedAt: new Date(T0 - SESSION_NOTICE_MAX_AGE_MS + 30_000).toISOString(), bodyJson: JSON.stringify({ ...body, handoff: { wake: true, resultPath: "/tmp/qa-wake.md" } }) },
        { kind: "completed", actor: "tick" },
      );
    };
    const run = async (everyCommit: boolean) => {
      fresh();
      awaiting();
      const time = clock((n) => metaCommit(n));
      const r = await waiter({ ...time, openStore: opener({ everyCommit }).openStore, limitMs: 300_000 });
      return { outcome: r.outcome, ms: time.at() - T0 };
    };
    const before = await run(true);
    const after = await run(false);
    expect(before.outcome).toBe("nothing-pending");
    expect(before.ms).toBeGreaterThan(30_000);
    expect(before.ms).toBeLessThanOrEqual(30_000 + WAITER_POLL_MS);
    expect(after.outcome).toBe("nothing-pending");
    expect(after.ms).toBeGreaterThanOrEqual(before.ms);
    expect(after.ms - before.ms).toBeLessThanOrEqual(TIME_CHECK_MS);
  });
});

describe("wake for jobs: the sweep decides, the waiter follows (KTD9, KTD10)", () => {
  const schedulers: Scheduler[] = [];
  afterEach(() => {
    for (const sch of schedulers.splice(0)) sch.shutdown();
  });

  /** A run that prints `text`. */
  const says = (text: string): ProviderAdapter => ({
    provider: "anthropic",
    ready: true,
    async dispatch(model) {
      return { text, model, provider: "anthropic", raw: null };
    },
  });

  /** A job of session S under `wake`, in the default ledger, and a tick that runs its pending run (as another process would). */
  async function boundJob(wake: JobWakeRule = { on: "match", pattern: "^ALERT" }, extra: Record<string, unknown> = {}) {
    seed();
    const sch = new Scheduler({ dbPath: db, feed: mockGridFeed(), signing: false, defaultRegion: "DE" });
    schedulers.push(sch);
    const job = await createJob(
      sch,
      {
        title: "Deploy monitor",
        cadence: { kind: "daily" },
        timeZone: "UTC",
        template: { runner: "prompt", prompt: "check the deploy", provider: "anthropic", tools: "none" },
        wake: { ...wake, sessionId: S, agent: "claude-code" } as JobWakeInput,
        ...extra,
      },
      { actor: "cli" },
    );
    writeWakeMarker(S, wakeDir());
    const run = async (text: string, sweep = true): Promise<string> => {
      const id = sch.ledger()!.getJob(job.jobId)!.pendingTaskId!;
      sch.runNow(id);
      await sch.tick({ anthropic: says(text) });
      if (sweep) await sweepJobs(sch);
      return id;
    };
    return { sch, job, run };
  }

  it("queue show of a job run follows the job's wake rule now: a job edited to --wake never shows wake false", async () => {
    const { sch, job, run } = await boundJob({ on: "failures" });
    const runId = await run("ok");
    const show = async (id: string) => JSON.parse((await runQueueShow(id, { db, json: true, markRead: false, config: join(dir, "none") })).rendered) as { wake: boolean };
    const text = async (id: string) => (await runQueueShow(id, { db, markRead: false, config: join(dir, "none") })).rendered;
    expect((await show(runId)).wake).toBe(true);
    expect(await text(runId)).toMatch(/^wake: failures /m);
    await updateJob(sch, job.jobId, { wake: { on: "never" } });
    expect((await show(runId)).wake).toBe(false);
    expect(await text(runId)).not.toMatch(/^wake:/m);
  });

  it("covers AE3: a matching run wakes the session: exit 2, the line names the run, completed and matched, never the output", async () => {
    const { run } = await boundJob();
    let runId = "";
    const time = clock(async (n) => {
      if (n === 1) runId = await run("ALERT disk 91%");
    });
    const r = await waiter(time);
    expect(r).toMatchObject({ exitCode: 2, outcome: "woke", claimed: [runId] });
    expect(r.errs[0]).toContain(`- ${runId} completed "Deploy monitor" (job: matched)`);
    expect(r.errs.join("\n")).not.toContain("disk");
  });

  it("covers AE4: a run that does not match makes no notice; the waiter keeps waiting and the prompt hook says nothing", async () => {
    const { run } = await boundJob();
    const time = clock(async (n) => {
      if (n === 1) await run("ok");
    });
    const r = await waiter({ ...time, limitMs: 4 * WAITER_POLL_MS });
    expect(r).toMatchObject({ exitCode: 0, outcome: "limit", claimed: [] });
    expect(existsSync(marker())).toBe(true);
    expect(store().listSessionNotices({ sessionId: S })).toEqual([]);
    const prompt = await runQueueNotices({ db, hook: true, hookInput, dir: join(sessions, "notices"), print: () => {} });
    expect(prompt.rendered).toBe("");
  });

  it("match: a run that failed for good is a notice for the next prompt; the waiter does not wake on it", async () => {
    const { sch, job } = await boundJob({ on: "match", pattern: "^ALERT" }, { caps: { retries: 0 } });
    const failing: ProviderAdapter = { provider: "anthropic", ready: true, dispatch: async () => Promise.reject(new Error("boom")) };
    const time = clock(async (n) => {
      if (n === 1) {
        const id = sch.ledger()!.getJob(job.jobId)!.pendingTaskId!;
        sch.runNow(id);
        await sch.tick({ anthropic: failing });
        await sweepJobs(sch);
      }
    });
    const r = await waiter({ ...time, limitMs: 3 * WAITER_POLL_MS });
    expect(r).toMatchObject({ exitCode: 0, outcome: "limit" });
    expect(store().listSessionNotices({ sessionId: S }).map((n) => n.jobNotice)).toEqual([{ reasons: ["failed"], wake: false }]);
  });
});

describe("marker hygiene (KTD11, KTD12)", () => {
  const schedulers: Scheduler[] = [];
  afterEach(() => {
    for (const sch of schedulers.splice(0)) sch.shutdown();
  });
  const says = (text: string): ProviderAdapter => ({
    provider: "anthropic",
    ready: true,
    async dispatch(model) {
      return { text, model, provider: "anthropic", raw: null };
    },
  });
  const homeMarker = () => join(homedir(), ".tidegap", "sessions", "wake", S);

  async function boundJob(extra: Record<string, unknown> = {}) {
    seed();
    const sch = new Scheduler({ dbPath: db, feed: mockGridFeed(), signing: false, defaultRegion: "DE" });
    schedulers.push(sch);
    const job = await createJob(sch, {
      title: "Deploy monitor",
      cadence: { kind: "daily" },
      timeZone: "UTC",
      template: { runner: "prompt", prompt: "check the deploy", provider: "anthropic", tools: "none" },
      wake: { on: "match", pattern: "^ALERT", sessionId: S, agent: "claude-code" },
      ...extra,
    });
    writeWakeMarker(S, wakeDir());
    const run = async (text: string, sweep = true): Promise<string> => {
      const id = sch.ledger()!.getJob(job.jobId)!.pendingTaskId!;
      sch.runNow(id);
      await sch.tick({ anthropic: says(text) });
      if (sweep) await sweepJobs(sch);
      return id;
    };
    return { sch, job, run };
  }

  it("covers AE5: queue cancel of the session's only wake task removes its marker before it returns; a second wake task keeps it", async () => {
    seed(task("t-a", "scheduled", { wake: true }), task("t-b", "scheduled", { wake: true }));
    writeWakeMarker(S);
    await runQueueCancel("t-a", { db });
    expect(existsSync(homeMarker())).toBe(true);
    await runQueueCancel("t-b", { db });
    expect(existsSync(homeMarker())).toBe(false);
  });

  it("queue cancel on another ledger removes no marker", async () => {
    const other = join(dir, "other.db");
    const s = new TaskStore({ dbPath: other });
    s.upsert(task("t-a", "scheduled", { wake: true }), { kind: "created", actor: "cli" });
    s.close();
    writeWakeMarker(S);
    await runQueueCancel("t-a", { db: other });
    expect(existsSync(homeMarker())).toBe(true);
  });

  it("wakeSweep: a 1-minute marker with nothing left goes; an active bound job, an open wake task or an unclaimed wake notice keeps it", async () => {
    const now = new Date();
    const fresh = (id: string) => {
      writeWakeMarker(id, wakeDir());
      utimesSync(join(wakeDir(), id), new Date(now.getTime() - 60_000), new Date(now.getTime() - 60_000));
    };
    const idle = "aaaa1111-0000-4000-8000-000000000011";
    const open1 = "bbbb2222-0000-4000-8000-000000000012";
    const noticed = "cccc3333-0000-4000-8000-000000000013";
    const { job } = await boundJob();
    const s = store();
    s.upsert({ ...task("t-open", "scheduled", { wake: true }), originSessionId: open1 }, { kind: "created", actor: "cli" });
    s.upsert({ ...task("t-done", "completed", { wake: true }), originSessionId: noticed }, { kind: "completed", actor: "tick" });
    for (const id of [S, idle, open1, noticed]) fresh(id);
    expect(wakeSweep(s, wakeDir(), now)).toEqual([idle]);
    for (const id of [S, open1, noticed]) expect(existsSync(join(wakeDir(), id)), id).toBe(true);
    // The notice claimed: nothing left for that session.
    s.claimNotice("t-done", { via: "prompt", session_id: noticed });
    expect(wakeSweep(s, wakeDir(), now)).toEqual([noticed]);
    expect(job.wake).toBeDefined();
  });

  it("the window: a bound job's run completed, the sweep has not run; the waiter keeps waiting, then wakes on the sweep's event", async () => {
    const { sch, run } = await boundJob();
    let runId = "";
    const time = clock(async (n) => {
      if (n === 1) runId = await run("ALERT", false);
      if (n === 3) await sweepJobs(sch);
    });
    const r = await waiter(time);
    expect(r).toMatchObject({ exitCode: 2, outcome: "woke", claimed: [runId] });
    expect(time.sleeps()).toBe(3);
  });

  it("a job that ends: the next wakeSweep removes the marker once the end notice is claimed, or at once when it does not wake", async () => {
    const { run } = await boundJob({ count: 1 });
    const id = await run("ok");
    const s = store();
    expect(s.listSessionNotices({ sessionId: S }).map((n) => n.jobNotice)).toEqual([{ reasons: ["ended"], wake: false }]);
    expect(wakeSweep(s, wakeDir())).toEqual([S]);
    expect(id).toMatch(/~1$/);
  });

  it("a matched end keeps the marker until its notice is claimed", async () => {
    const { run } = await boundJob({ count: 1 });
    const id = await run("ALERT");
    const s = store();
    expect(wakeSweep(s, wakeDir())).toEqual([]);
    s.claimNotice(id, { via: "rewake", session_id: S });
    expect(wakeSweep(s, wakeDir())).toEqual([S]);
  });

  it("restoreWakeMarkers writes back the marker of a session with an active bound job, at the bind time; none for a paused one", async () => {
    const { sch, job } = await boundJob();
    rmSync(marker());
    expect(wakeSweep(store(), wakeDir())).toEqual([]);
    expect(Math.abs(statSync(marker()).mtimeMs - Date.parse(job.wake!.boundAt))).toBeLessThan(1_000);
    const { pauseJob } = await import("@tidegap/core");
    await pauseJob(sch, job.jobId);
    rmSync(marker());
    expect(wakeSweep(store(), wakeDir())).toEqual([]);
    expect(existsSync(marker())).toBe(false);
  });

  it("the 7-day rule removes the marker of a session bound to a job more than 7 days ago that never stopped since", async () => {
    await boundJob();
    const later = new Date(Date.now() + 8 * 86_400_000);
    expect(wakeSweep(store(), wakeDir(), later)).toEqual([S]);
    expect(existsSync(marker())).toBe(false);
  });

  it("covers AE3: a waiter that runs 8 days keeps its marker fresh; the sweep 10 days after the bind keeps it", async () => {
    await boundJob();
    // The last turn ended 2 days after the bind; the waiter then waits 8 days, polling hourly.
    const stop = new AbortController();
    const time = clock((n) => {
      if (n === 8 * 24) stop.abort();
    }, Date.now() + 2 * 86_400_000);
    const r = await waiter({ ...time, signal: stop.signal, pollMs: MARKER_REFRESH_MS, limitMs: WAITER_LIMIT_MS });
    expect(r).toMatchObject({ exitCode: 0, outcome: "stopped" });
    // Linux stores mtime in ns: `mtimeMs` can be a fraction of a ms off the time set.
    const age = time.at() - Math.round(statSync(marker()).mtimeMs);
    expect(age).toBeGreaterThanOrEqual(0);
    expect(age).toBeLessThanOrEqual(MARKER_REFRESH_MS);
    expect(wakeSweep(store(), wakeDir(), new Date(time.at()))).toEqual([]);
    expect(existsSync(marker())).toBe(true);
  });

  it("the 7-day rule still holds when the job made a fresh run after the marker's last touch", async () => {
    const { run } = await boundJob();
    await new Promise((r) => setTimeout(r, 5));
    await run("ok");
    const later = new Date(Date.now() + 8 * 86_400_000);
    expect(wakeSweep(store(), wakeDir(), later)).toEqual([S]);
    expect(existsSync(marker())).toBe(false);
  });
});

describe("queue notices --wait --rewake through the built CLI", () => {
  const entry = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
  function cli(args: string[], input: string) {
    if (!existsSync(entry)) throw new Error(`build the CLI first: ${entry} is missing`);
    return spawnSync(process.execPath, [entry, ...args], { input, encoding: "utf8", env: { ...process.env, HOME: dir } });
  }

  it("without a wake marker it exits 0 with no output; --wait or --rewake alone exits 1, never 2", () => {
    seed(task("t-w", "completed", { wake: true }));
    const r = cli(["queue", "notices", "--wait", "--rewake", "--db", db, "--hook-input", "-"], hookInput);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    expect(store().listTaskEvents("t-w").some((e) => e.kind === "notified")).toBe(false);
    for (const flag of ["--wait", "--rewake"]) {
      const alone = cli(["queue", "notices", flag, "--db", db], hookInput);
      expect(alone.status, flag).toBe(1);
      expect(alone.stdout, flag).toBe("");
    }
  }, 30_000);

  it("queue notices --hook exits at once after its claim and the whole notice is on stdout: the claim came after the write callback", async () => {
    const s = seed();
    const ids = Array.from({ length: 12 }, (_, i) => `t-h${String(i).padStart(2, "0")}`);
    for (const id of ids) s.upsert(task(id, "completed", { title: `${id} ${"x".repeat(80)}` }), { kind: "created", actor: "cli" });
    const expected: string[] = [];
    await runQueueNotices({ db, hook: true, hookInput, peek: true, dir: join(sessions, "notices"), print: (t) => void expected.push(t) });
    const r = cli(["queue", "notices", "--hook", "--db", db, "--hook-input", "-"], hookInput);
    expect(r.status).toBe(0);
    // Node 22 prints its experimental warning for node:sqlite; nothing else may reach stderr.
    expect(r.stderr.replace(/^\(node:\d+\) ExperimentalWarning: SQLite[^\n]*\n\(Use `node --trace-warnings[^\n]*\n/m, "")).toBe("");
    expect(r.stdout).toBe(`${expected[0]}\n`);
    expect(r.stdout).toContain("and 2 more");
    const claimed = ids.filter((id) => s.listTaskEvents(id).some((e) => e.kind === "notified"));
    expect(claimed).toHaveLength(10);
    for (const id of claimed) expect(s.get(id)?.readAt, id).toBeTruthy();
  }, 30_000);
});
