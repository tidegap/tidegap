/**
 * A deliverer killed after it wrote a notice and before its claim commits,
 * with real processes: the built CLI, a temp HOME, and a raw `BEGIN
 * IMMEDIATE` held by the test, so the claim waits for the ledger's write
 * lock. The child's own output on its pipe is the moment of the kill, and
 * the kill is SIGKILL to the pid this file started or the pid its fake
 * `claude` started and recorded. Then the lock is released, the ledger has
 * no claim and no read mark, and the next deliverer offers the notice again.
 * The waiter wakes no sooner than 61 s after its start (no test knob), so
 * its cases take a minute or two.
 */

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { SESSION_NOTICES_SINCE_META_KEY, TaskStore, writeWakeMarker } from "@tidegap/core";
import type { TaskRecord } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { WAKE_FLOOR_MS } from "../src/handoff/waiter.js";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, "..", "dist", "index.js");
const WAKE_HOOK = join(here, "..", "..", "claude-code-plugin", "hooks", "session-wake.sh");
const FIXTURE = join(here, "fixtures", "fake-claude-session.mjs");
const S = "5e55a0b1-5555-4333-8444-955566667777";
/** A safety net far above a slow run: the wake floor plus polls, a slow `ps` and a slow CLI start. */
const WAKE_WAIT_MS = WAKE_FLOOR_MS + 40_000;

let root: string;
let home: string;
let started: ChildProcess[] = [];
/** Pids a fake `claude` of this file started and recorded, with what `ps` showed for each then. */
let pids: { pid: number; seen: string }[] = [];
const open: TaskStore[] = [];
const writers: RawDb[] = [];

beforeEach(() => {
  if (!existsSync(CLI)) throw new Error(`build the CLI first: ${CLI} is missing`);
  root = realpathSync(mkdtempSync(join(process.env.TIDEGAP_TEST_TMP_ROOT || tmpdir(), "tidegap-claim-proc-")));
  home = join(root, "home");
  const bin = join(root, "bin");
  for (const d of [join(home, ".tidegap"), bin, join(root, "claude-bin")]) mkdirSync(d, { recursive: true });
  // The hooks' `tidegap` is the built CLI, as installed.
  writeFileSync(join(bin, "tidegap"), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`);
  chmodSync(join(bin, "tidegap"), 0o755);
  // A Stop hook whose waiter is the hook process itself, with its stderr on the fake claude's pipe.
  writeFileSync(join(root, "waiter-hook.sh"), "exec tidegap queue notices --wait --rewake --hook-input -\n");
  symlinkSync(process.execPath, join(root, "claude-bin", "claude"));
}, 30_000);

afterEach(async () => {
  for (const w of writers.splice(0)) w.close();
  for (const s of open.splice(0)) s.close();
  // Only a pid this file's fake claude recorded, and only while `ps` still shows the same process.
  for (const { pid, seen } of pids) {
    if (psLook(pid) !== seen) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // gone already
    }
  }
  for (const c of started) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  started = [];
  pids = [];
  rmSync(root, { recursive: true, force: true });
}, 30_000);

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dbPath = () => join(home, ".tidegap", "queue.db");
const waiterPidFile = () => join(home, ".tidegap", "sessions", "waiters", `${S}.pid`);

/** Node 20-24 warn once that SQLite is experimental; any other stderr fails the test. */
const withoutSqliteWarning = (text: string) => text.replace(/^\(node:\d+\) ExperimentalWarning: SQLite[^\n]*\n\(Use `node --trace-warnings[^\n]*\n/m, "");

/** `ps -o lstart=,ppid=` for one pid, "" when it does not run. Not `comm`: the hook execs the CLI and changes it. */
function psLook(pid: number): string {
  try {
    return execFileSync("ps", ["-o", "lstart=,ppid=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

function store(): TaskStore {
  const s = new TaskStore({ dbPath: dbPath() });
  open.push(s);
  return s;
}

/** A finished task of the session; with `wake`, one that wakes the idle session. */
function finished(taskId: string, opts: { wake?: boolean } = {}): TaskRecord<unknown> {
  return {
    taskId,
    status: "completed",
    enqueuedAt: new Date(Date.now() - 600_000).toISOString(),
    completedAt: new Date().toISOString(),
    region: "FR",
    title: `title ${taskId}`,
    originSessionId: S,
    bodyJson: JSON.stringify({
      type: "provider_call",
      provider: "command",
      model: "none",
      prompt: "",
      origin: { agent: "claude-code", via: "hook" },
      ...(opts.wake ? { handoff: { wake: true } } : {}),
    }),
    result: { text: `outcome of ${taskId}` },
  } as TaskRecord<unknown>;
}

function seed(taskId: string, opts: { wake?: boolean } = {}): TaskStore {
  const s = store();
  s.setMeta(SESSION_NOTICES_SINCE_META_KEY, "2026-01-01T00:00:00.000Z");
  s.upsert(finished(taskId, opts), { kind: "created", actor: "cli" });
  if (opts.wake) writeWakeMarker(S, join(home, ".tidegap", "sessions", "wake"));
  return s;
}

interface RawDb {
  exec(sql: string): void;
  close(): void;
}

/** A second writer on the ledger, as the tick is. Its open write makes every claim wait. */
function holdWriteLock(): RawDb {
  const req = createRequire(import.meta.url);
  let db: RawDb;
  try {
    const { DatabaseSync } = req("node:sqlite") as { DatabaseSync: new (p: string) => RawDb };
    db = new DatabaseSync(dbPath());
  } catch {
    const Database = req("better-sqlite3") as new (p: string) => RawDb;
    db = new Database(dbPath());
  }
  writers.push(db);
  db.exec("BEGIN IMMEDIATE");
  return db;
}

function release(db: RawDb): void {
  db.exec("ROLLBACK");
  db.close();
  writers.splice(writers.indexOf(db), 1);
}

const notified = (s: TaskStore, taskId: string) => s.listTaskEvents(taskId).filter((e) => e.kind === "notified");

/** Nothing of the delivery reached the ledger: no claim and no read mark. */
function untouched(s: TaskStore, taskId: string): void {
  expect(notified(s, taskId)).toEqual([]);
  expect(s.get(taskId)?.readAt).toBeUndefined();
}

type Exit = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

/**
 * Start the built CLI with `args`. `killOn` names a text: the first time the
 * child's `stream` holds it, the child gets SIGKILL from that data handler.
 */
function cli(args: string[], killOn?: { stream: "stdout" | "stderr"; text: string }): { child: ChildProcess; done: Promise<Exit> } {
  const child = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"], env: { HOME: home, PATH: "/usr/bin:/bin", LC_ALL: "C" } });
  started.push(child);
  const out = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"] as const) {
    child[name]!.setEncoding("utf8").on("data", (d: string) => {
      out[name] += d;
      if (killOn?.stream === name && out[name].includes(killOn.text) && child.signalCode === null) child.kill("SIGKILL");
    });
  }
  const done = new Promise<Exit>((ok) => child.on("close", (code, signal) => ok({ code, signal, stdout: out.stdout, stderr: withoutSqliteWarning(out.stderr) })));
  return { child, done };
}

let fifos = 0;

/** `queue notices --hook` for the session: it waits in the open of its input (a named pipe) until the test writes it. */
async function promptHook(killOn?: string): Promise<Exit> {
  const input = join(root, `input-${++fifos}`);
  execFileSync("mkfifo", [input]);
  const run = cli(["queue", "notices", "--hook", "--hook-input", input], killOn === undefined ? undefined : { stream: "stdout", text: killOn });
  // Non-blocking: ENXIO until the CLI opened the pipe; polled every 20 ms for 10 s, never a blocking open that could hang the test.
  let fd: number | undefined;
  for (let i = 0; i < 500 && fd === undefined; i++) {
    try {
      fd = openSync(input, constants.O_WRONLY | constants.O_NONBLOCK);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENXIO") throw err;
      await pause(20);
    }
  }
  if (fd === undefined) throw new Error("the CLI never opened its input");
  try {
    writeSync(fd, JSON.stringify({ session_id: S, hook_event_name: "UserPromptSubmit", prompt: "hi" }));
  } finally {
    closeSync(fd);
  }
  return run.done;
}

/** Poll every 50 ms, up to `ms`, until `path` holds one complete line; its text, or "" after the bound. */
async function lineWithin(path: string, ms = 15_000): Promise<string> {
  const read = () => (existsSync(path) ? readFileSync(path, "utf8") : "");
  for (let i = 0; i < ms / 50 && !read().endsWith("\n"); i++) await pause(50);
  return read().endsWith("\n") ? read() : "";
}

interface Session {
  /** The Stop hook's pid as the fake claude recorded it. */
  hook: number;
  /** Resolves with the hook's exit as the fake claude recorded it. */
  exit: () => Promise<{ code: number | null; signal: string | null; stderr: string } | undefined>;
}

/**
 * A fake `claude` (Node through a link named `claude`) runs `hookScript` as
 * its Stop hook, so the waiter finds it as its ancestor. With `killOn`, the
 * hook gets SIGKILL from the data handler of the fake claude's stderr pipe
 * the first time that stream holds the text.
 */
async function startSession(name: string, hookScript: string, killOn?: string): Promise<Session> {
  const out = join(root, name);
  mkdirSync(out);
  const claude = spawn(join(root, "claude-bin", "claude"), [FIXTURE, out, hookScript], {
    stdio: ["pipe", "ignore", "pipe"],
    env: { HOME: home, PATH: `${join(root, "bin")}:/usr/bin:/bin`, LC_ALL: "C" },
  });
  started.push(claude);
  claude.stdin!.end(JSON.stringify({ session_id: S, hook_event_name: "Stop", stop_hook_active: false }));
  const hook = Number(/^(\d+)\n$/.exec(await lineWithin(join(out, "hook.pid")))?.[1] ?? 0);
  expect(hook).toBeGreaterThan(1);
  const seen = psLook(hook);
  // A child of the fake claude this test started: the pid is that process, never another one.
  expect(seen).toMatch(new RegExp(`\\s${claude.pid}$`));
  pids.push({ pid: hook, seen });
  let text = "";
  claude.stderr!.setEncoding("utf8").on("data", (d: string) => {
    text += d;
    if (killOn !== undefined && text.includes(killOn) && psLook(hook) === seen) process.kill(hook, "SIGKILL");
  });
  const exit = async () => {
    const path = join(out, "hook.exit");
    for (let i = 0; i < WAKE_WAIT_MS / 50 && !existsSync(path); i++) await pause(50);
    if (!existsSync(path)) return undefined;
    const result = JSON.parse(readFileSync(path, "utf8"));
    return { ...result, stderr: withoutSqliteWarning(result.stderr) };
  };
  return { hook, exit };
}

describe("a deliverer killed while its claim waits for the ledger", () => {
  it("the wake waiter killed after it wrote the notice: nothing is claimed or read, the next prompt hook prints it once and the one after prints nothing", async () => {
    const s = seed("t-wake", { wake: true });
    const writer = holdWriteLock();
    const session = await startSession("first", join(root, "waiter-hook.sh"), "Tidegap: ");
    expect(Number(await lineWithin(waiterPidFile()))).toBe(session.hook);
    const exit = await session.exit();
    expect(exit).toMatchObject({ code: null, signal: "SIGKILL" });
    expect(exit!.stderr).toContain("t-wake");
    release(writer);
    untouched(s, "t-wake");

    const first = await promptHook();
    expect(first).toMatchObject({ code: 0, signal: null, stderr: "" });
    expect(first.stdout).toContain("t-wake");
    expect(notified(s, "t-wake").map((e) => e.details.via)).toEqual(["prompt"]);
    expect(s.get("t-wake")?.readAt).toBeDefined();
    expect(await promptHook()).toMatchObject({ code: 0, signal: null, stdout: "", stderr: "" });
  }, WAKE_WAIT_MS + 60_000);

  it("the wake waiter killed after it wrote the notice: nothing is claimed or read, and the next Stop hook's waiter wakes the session with it once", async () => {
    const s = seed("t-wake", { wake: true });
    const writer = holdWriteLock();
    const killed = await startSession("first", join(root, "waiter-hook.sh"), "Tidegap: ");
    expect(await killed.exit()).toMatchObject({ code: null, signal: "SIGKILL" });
    release(writer);
    untouched(s, "t-wake");

    const next = await startSession("second", WAKE_HOOK);
    const exit = await next.exit();
    expect(exit).toMatchObject({ code: 2, signal: null });
    expect(exit!.stderr.startsWith("Tidegap: ")).toBe(true);
    expect(exit!.stderr).toContain("t-wake");
    expect(notified(s, "t-wake").map((e) => e.details.via)).toEqual(["rewake"]);
    expect(s.get("t-wake")?.readAt).toBeDefined();
  }, 2 * WAKE_WAIT_MS + 60_000);

  it("the prompt hook killed after it printed the notice (its claim waits under the hook's 1 s busy limit): nothing is claimed or read, and the next prompt hook prints it again", async () => {
    const s = seed("t-note");
    const writer = holdWriteLock();
    const killed = await promptHook("t-note");
    expect(killed).toMatchObject({ code: null, signal: "SIGKILL" });
    expect(killed.stdout).toContain("t-note");
    release(writer);
    untouched(s, "t-note");

    const next = await promptHook();
    expect(next).toMatchObject({ code: 0, signal: null, stderr: "" });
    expect(next.stdout).toContain("t-note");
    expect(notified(s, "t-note").map((e) => e.details.via)).toEqual(["prompt"]);
  }, 30_000);

  it("queue wait killed after it printed the outcome: nothing is claimed or read, and the next prompt hook prints the notice once (the accepted duplicate)", async () => {
    const s = seed("t-wait");
    const writer = holdWriteLock();
    const killed = await cli(["queue", "wait", "t-wait"], { stream: "stdout", text: "outcome of t-wait" }).done;
    expect(killed).toMatchObject({ code: null, signal: "SIGKILL" });
    release(writer);
    untouched(s, "t-wait");

    const next = await promptHook();
    expect(next).toMatchObject({ code: 0, signal: null, stderr: "" });
    expect(next.stdout).toContain("t-wait");
    expect(notified(s, "t-wait").map((e) => e.details.via)).toEqual(["prompt"]);
    expect(await promptHook()).toMatchObject({ code: 0, signal: null, stdout: "", stderr: "" });
  }, 30_000);
});
