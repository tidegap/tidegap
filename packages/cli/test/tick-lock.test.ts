/**
 * The tick lock: two ticks at once never both dispatch a row, in one
 * process or in two, and the row-level compare-and-set still lets only one
 * of two schedulers that skip the lock run a row. The lock records this
 * process's start time from Node's time origin; it must match what `ps` reads for
 * the same pid, in any zone, or another tick would take a live tick's rows
 * for a dead one's.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { mockGridFeed, ownStartedAt, Scheduler, START_TIME_TOLERANCE_MS, TaskStore, WORK_OWNER_META_KEY } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runTick, runTickOnce, TICK_BUSY_MESSAGE, TICK_LOCK_STALE_MS, tickRunning, type TickCommandOptions } from "../src/commands/tick.js";
import { processStartedAt } from "../src/run/child-identity.js";
import * as leftovers from "../src/run/leftovers.js";
import { Coordinator } from "../src/run/coordinator.js";
import { setUpPass } from "../src/run/setup.js";
import type { ProbeExec } from "../src/platform/probe.js";

vi.mock("../src/run/leftovers.js", async (original) => ({ ...(await original<typeof leftovers>()) }));

const entry = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

/** Provider keys a developer's shell may set: cleared so the tick sees only the test's Ollama host. */
const ENV_KEYS = ["OLLAMA_HOST", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "TIDEGAP_CLAUDE_CODE", "TIDEGAP_CLAUDE_BIN"];

/** `ps` through the real spawnSync (the default probe returns nothing under test). */
const realExec: ProbeExec = (cmd, args) => {
  const out = spawnSync(cmd, args, { stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 5_000 });
  return out.error ? { status: null } : { status: out.status, stdout: out.stdout };
};

let dir: string;
let dbPath: string;
let server: Server;
let calls: number;
const saved = new Map<string, string | undefined>();
/** The tick processes of a test. */
const processes: { child: ChildProcess; closed: Promise<unknown> }[] = [];

/** A fake Ollama that answers each chat call after `delayMs`, so the first tick still runs while the second starts. */
async function fakeOllama(delayMs: number): Promise<string> {
  calls = 0;
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls++;
      setTimeout(() => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ model: "m", message: { role: "assistant", content: "ok" }, done: true, prompt_eval_count: 1, eval_count: 1 }));
      }, delayMs);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** One due row, for Ollama by default, in a region with no live feed (the mock forecast answers). */
function dueRow(taskId = "due", body: object = { provider: "ollama", model: "m", prompt: "p" }): void {
  const store = new TaskStore({ dbPath });
  try {
    store.upsert({
      taskId,
      status: "scheduled",
      enqueuedAt: new Date(Date.now() - 60_000).toISOString(),
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
      region: "US-MIDA-PJM",
      bodyJson: JSON.stringify({ type: "provider_call", ...body }),
      deadline: new Date(Date.now() + 3_600_000).toISOString(),
    });
  } finally {
    store.close();
  }
}

const dispatchedEvents = (taskId = "due") => {
  const store = new TaskStore({ dbPath });
  try {
    return store.listTaskEvents(taskId).filter((e) => e.kind === "dispatched").length;
  } finally {
    store.close();
  }
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-tick-lock2-"));
  dbPath = join(dir, "queue.db");
  for (const k of ENV_KEYS) {
    saved.set(k, process.env[k]);
    delete process.env[k];
  }
  process.env.TIDEGAP_CLAUDE_CODE = "0";
});
afterEach(async () => {
  for (const { child, closed } of processes.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed.catch(() => undefined);
  }
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

interface TickProcess {
  pid: number;
  signal(signal: NodeJS.Signals): void;
  closed: Promise<{ code: number | null; out: string }>;
}

/** `tidegap tick` of the built CLI in its own process, with its own home. */
function tickProcess(ollama = "http://127.0.0.1:9", args = ["--once"]): TickProcess {
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    TIDEGAP_HOME: join(home, ".tidegap"),
    OLLAMA_HOST: ollama,
    TIDEGAP_CLAUDE_CODE: "0",
    TIDEGAP_NO_NOTIFY: "1",
    TIDEGAP_UPDATE_CHECK: "off",
    NO_COLOR: "1",
  };
  const child = spawn(process.execPath, [entry, "tick", ...args, "--db", dbPath, "--no-notify"], { env, cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (out += c));
  const closed = new Promise<{ code: number | null; out: string }>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out }));
  });
  // Ends with the test when an assertion failed before it did.
  processes.push({ child, closed });
  return { pid: child.pid!, signal: (signal) => void child.kill(signal), closed };
}

/** Polls until `check` holds, for 20 s at most; a tick process that ended before says what it printed. */
async function until(check: () => boolean, tick?: TickProcess): Promise<void> {
  let ended: string | undefined;
  void tick?.closed.then((r) => (ended = r.out));
  for (const by = Date.now() + 20_000; !check(); await new Promise((r) => setTimeout(r, 25))) {
    if (ended !== undefined || Date.now() > by) throw new Error(`waited in vain: ${ended ?? "20 s"}`);
  }
}

const tickHere = (extra: Partial<TickCommandOptions> = {}) =>
  runTickOnce({ db: dbPath, envFile: join(dir, "no-env"), budgetConfig: join(dir, "no-config"), notify: false, sleepNow: null, exec: realExec, ...extra });

const lockFile = () => `${dbPath}.tick.lock`;

describe("two ticks at once", () => {
  it("in one process: one dispatches the row, the other is busy and dispatches nothing", async () => {
    process.env.OLLAMA_HOST = await fakeOllama(300);
    dueRow();
    const tick = () =>
      runTickOnce({ db: dbPath, envFile: join(dir, "no-env"), budgetConfig: join(dir, "no-config"), notify: false, sleepNow: null });
    const [a, b] = await Promise.all([tick(), tick()]);
    const messages = [a.message, b.message];
    expect(messages.filter((m) => m === TICK_BUSY_MESSAGE)).toHaveLength(1);
    expect(messages.filter((m) => /^tick: 1 inspected, 1 dispatched, 0 failed/.test(m))).toHaveLength(1);
    expect(calls).toBe(1);
    expect(dispatchedEvents()).toBe(1);
  });

  it("in two processes: the provider is called once and the row is dispatched once", async () => {
    const host = await fakeOllama(4_000);
    dueRow();
    const outs = (await Promise.all([tickProcess(host).closed, tickProcess(host).closed])).map((r) => r.out.trim());
    expect(outs.filter((o) => o === TICK_BUSY_MESSAGE), outs.join(" | ")).toHaveLength(1);
    expect(outs.filter((o) => /^tick: 1 inspected, 1 dispatched, 0 failed/m.test(o)), outs.join(" | ")).toHaveLength(1);
    expect(calls).toBe(1);
    expect(dispatchedEvents()).toBe(1);
  }, 30_000);

  it("two schedulers that skip the lock: the row-level compare-and-set lets one of them run the row", async () => {
    const host = await fakeOllama(200);
    dueRow();
    const a = new TaskStore({ dbPath });
    const b = new TaskStore({ dbPath });
    const ran: string[] = [];
    const adapter = (name: string) => ({
      provider: "ollama",
      ready: true,
      async dispatch(model: string) {
        ran.push(name);
        await fetch(`${host}/api/chat`, { method: "POST", body: "{}" });
        return { text: "ok", model, provider: "ollama", raw: null };
      },
    });
    try {
      const results = await Promise.all([
        new Scheduler({ store: a, feed: mockGridFeed(), signing: false }).tick({ ollama: adapter("a") }),
        new Scheduler({ store: b, feed: mockGridFeed(), signing: false }).tick({ ollama: adapter("b") }),
      ]);
      expect(results.map((r) => r.dispatched).sort()).toEqual([0, 1]);
      expect(ran).toHaveLength(1);
      expect(calls).toBe(1);
      expect(a.get("due")!.status).toBe("completed");
    } finally {
      a.close();
      b.close();
    }
  });
});

describe("who holds the lock", () => {
  /** A lock file with this text, last touched longer ago than a lock without a known holder may be. */
  function oldLock(text: string): void {
    writeFileSync(lockFile(), text);
    const old = new Date(Date.now() - TICK_LOCK_STALE_MS - 5_000);
    utimesSync(lockFile(), old, old);
  }
  const startOfParent = () => processStartedAt(process.ppid, realExec)!;

  it("an old lock whose holder lives is not taken", async () => {
    oldLock(`${process.ppid} ${startOfParent()}\n`);
    expect(await tickHere()).toEqual({ exitCode: 0, message: TICK_BUSY_MESSAGE });
    expect(existsSync(lockFile())).toBe(true);
  });

  it("an old lock whose pid is another process now, or whose holder nobody can judge, is taken", async () => {
    oldLock(`${process.ppid} 2001-01-01T00:00:00.000Z\n`);
    // Only ps on macOS reads a start time that proves it; elsewhere the age decides, with the same end.
    expect((await tickHere()).message).not.toBe(TICK_BUSY_MESSAGE);
    oldLock(`${process.ppid} ${startOfParent()}\n`);
    expect((await tickHere({ exec: () => ({ status: null }) })).message).not.toBe(TICK_BUSY_MESSAGE);
  });

  it("a fresh lock whose holder died is taken at once", async () => {
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(lockFile(), `${gone} ${new Date().toISOString()}\n`);
    expect(tickRunning(dbPath)).toBe(false);
    expect((await tickHere()).message).not.toBe(TICK_BUSY_MESSAGE);
    expect(existsSync(lockFile())).toBe(false);
  });

  it("a lock that cannot be opened: the error is told and nothing is started", async (ctx) => {
    if (process.getuid?.() === 0) return ctx.skip();
    process.env.OLLAMA_HOST = await fakeOllama(0);
    dueRow();
    chmodSync(dir, 0o500);
    try {
      const { exitCode, message } = await tickHere();
      expect(exitCode).toBe(1);
      expect(message).toMatch(/^tick: cannot open the tick lock: .*; nothing was started$/);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(calls).toBe(0);
    expect(dispatchedEvents()).toBe(0);
  });

  it("two processes that both believe they hold it: one claims, the other starts nothing and exits", async () => {
    const host = await fakeOllama(3_000);
    process.env.OLLAMA_HOST = host;
    dueRow();
    const other = tickProcess(host);
    await until(() => calls === 1);
    dueRow("second");
    // What a third process does that judged the old lock file before this one replaced it.
    rmSync(lockFile());
    const { exitCode, message } = await tickHere();
    expect(exitCode).toBe(0);
    expect(message).toContain("tick: another process works on this ledger; this one starts nothing");
    expect(dispatchedEvents("second")).toBe(0);
    expect((await other.closed).out).toMatch(/^tick: 2 inspected, 2 dispatched, 0 failed$/m);
    expect(calls).toBe(2);
  }, 30_000);
});

describe("how long the lock is held", () => {
  /** A second tick finds the first at work. */
  const held = async () => existsSync(lockFile()) && (await tickHere()).message === TICK_BUSY_MESSAGE;

  it("while a run is left", async () => {
    process.env.OLLAMA_HOST = await fakeOllama(500);
    dueRow();
    const tick = tickHere();
    await until(() => calls === 1);
    expect(await held()).toBe(true);
    expect((await tick).message).toMatch(/^tick: 1 inspected, 1 dispatched, 0 failed/);
    expect(existsSync(lockFile())).toBe(false);
  });

  it("while a batch call is left", async () => {
    let answer!: () => void;
    const pass = vi.spyOn(Scheduler.prototype, "pass").mockResolvedValueOnce({
      entries: [],
      started: [{ taskId: "b", phase: "batch_submit", done: new Promise((resolve) => (answer = () => resolve({ taskId: "b", status: "submitted" }))) }],
      messages: [],
      refused: false,
      complete: true,
    });
    try {
      process.env.OLLAMA_HOST = "http://127.0.0.1:9";
      const tick = tickHere();
      await until(() => pass.mock.calls.length === 1);
      await new Promise((r) => setTimeout(r, 100));
      expect(await held()).toBe(true);
      answer();
      await tick;
      expect(existsSync(lockFile())).toBe(false);
    } finally {
      pass.mockRestore();
    }
  });

  it("while an outcome is left that the ledger refused", async () => {
    process.env.OLLAMA_HOST = await fakeOllama(0);
    dueRow();
    const write = TaskStore.prototype.transitionIf;
    let refuse = true;
    let refused = 0;
    const spy = vi.spyOn(TaskStore.prototype, "transitionIf").mockImplementation(function (this: TaskStore, ...args) {
      if (args[0].status === "completed" && refuse) {
        refused++;
        throw new Error("database is locked");
      }
      return write.apply(this, args);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const stop = new AbortController();
    try {
      const tick = tickHere({ signal: stop.signal });
      await until(() => refused > 0);
      await new Promise((r) => setTimeout(r, 200));
      expect(await held()).toBe(true);
      refuse = false;
      stop.abort();
      await tick;
      expect(existsSync(lockFile())).toBe(false);
      const store = new TaskStore({ dbPath });
      expect(store.get("due")!.status).toBe("completed");
      store.close();
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
  });

  it("while a leftover child is being ended", async () => {
    process.env.OLLAMA_HOST = "http://127.0.0.1:9";
    let end!: (ended: boolean) => void;
    const spy = vi.spyOn(leftovers, "endLeftovers").mockImplementationOnce(() => new Promise((resolve) => (end = resolve)));
    try {
      const tick = tickHere();
      await until(() => spy.mock.calls.length === 1);
      await new Promise((r) => setTimeout(r, 100));
      expect(await held()).toBe(true);
      end(false);
      await tick;
      expect(existsSync(lockFile())).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("while finish work is left", async () => {
    process.env.OLLAMA_HOST = await fakeOllama(0);
    dueRow();
    const store = new TaskStore({ dbPath });
    store.insertChannel({ id: "w", kind: "webhook", enabled: true, events: ["task_done"], config: {}, createdAt: new Date().toISOString() });
    store.close();
    let send!: () => void;
    const tick = tickHere({ channelSend: () => new Promise<void>((resolve) => (send = resolve)) });
    await until(() => send !== undefined);
    expect(await held()).toBe(true);
    send();
    await tick;
    expect(existsSync(lockFile())).toBe(false);
  });

  it("the daemon frees it, and the right to start work, between two rounds", async () => {
    process.env.OLLAMA_HOST = await fakeOllama(0);
    dueRow();
    const daemon = tickProcess(process.env.OLLAMA_HOST, ["--daemon", "--interval", "3600"]);
    await until(() => calls === 1 && !existsSync(lockFile()));
    const store = new TaskStore({ dbPath });
    expect(store.getMeta(WORK_OWNER_META_KEY)).toBeUndefined();
    store.close();
    expect((await tickHere()).message).toMatch(/^tick: 0 inspected/);
    daemon.signal("SIGTERM");
    expect((await daemon.closed).code).toBe(0);
  }, 30_000);
});

it("a tick process that is killed during a provider call leaves nothing in the way: the next tick settles the run as interrupted and it waits for its retry", async () => {
  process.env.OLLAMA_HOST = await fakeOllama(60_000);
  dueRow();
  const tick = tickProcess(process.env.OLLAMA_HOST);
  await until(() => calls === 1, tick);
  tick.signal("SIGKILL");
  await tick.closed;
  expect(existsSync(lockFile())).toBe(true);
  expect((await tickHere()).message).not.toBe(TICK_BUSY_MESSAGE);
  const store = new TaskStore({ dbPath });
  try {
    expect(store.runRegister().size).toBe(0);
    expect(store.listTaskEvents("due").find((e) => e.kind === "attempt_failed")?.details).toMatchObject({ reason: "interrupted" });
    expect(store.get("due")).toMatchObject({ status: "scheduled" });
  } finally {
    store.close();
  }
}, 30_000);

it("the watchdog of a tick is armed after the lock is taken, and stopped at the end; a busy tick arms none", async () => {
  process.env.OLLAMA_HOST = await fakeOllama(0);
  dueRow();
  const dog = { start: vi.fn(), beat: vi.fn(), stop: vi.fn() };
  const watchdog = vi.fn(async () => {
    expect(existsSync(lockFile())).toBe(true);
    return dog as never;
  });
  const opts = { db: dbPath, envFile: join(dir, "no-env"), budgetConfig: join(dir, "no-config"), notify: false, sleepNow: null, exec: realExec };
  await runTickOnce(opts, { log: () => undefined, watchdog });
  expect([watchdog, dog.beat, dog.stop].map((f) => f.mock.calls.length > 0)).toEqual([true, true, true]);
  watchdog.mockClear();
  writeFileSync(lockFile(), `${process.ppid} ${new Date().toISOString()}\n`);
  expect((await runTickOnce(opts, { log: () => undefined, watchdog })).message).toBe(TICK_BUSY_MESSAGE);
  expect(watchdog).not.toHaveBeenCalled();
});

it("a watchdog that cannot be loaded: the tick says so and works without it", async () => {
  process.env.OLLAMA_HOST = await fakeOllama(0);
  dueRow();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const { message } = await runTickOnce(
    { db: dbPath, envFile: join(dir, "no-env"), budgetConfig: join(dir, "no-config"), notify: false, sleepNow: null, exec: realExec },
    { watchdog: () => Promise.reject(new Error("no file")) },
  );
  expect(message).toContain("1 dispatched");
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("a hang of this process will not be seen: no file"));
});

describe("the signals of a tick process", () => {
  const pidFile = () => join(dir, "pid");
  const running = () => existsSync(pidFile()) && readFileSync(pidFile(), "utf8").trim() !== "";
  const childPid = () => Number(readFileSync(pidFile(), "utf8"));
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  /** A due one-off command that writes its pid and then works for 30 s. */
  function dueCommand(taskId: string, before = ""): void {
    const run = `${before}echo $$ > '${pidFile()}'; sleep 30; sleep 30`;
    dueRow(taskId, { provider: "command", model: "none", prompt: "", command: { run, origin: "cli", timeoutS: 600 } });
  }

  it.each([
    ["SIGINT", ["--once"], 130],
    ["SIGTERM", ["--once"], 143],
    ["SIGINT", ["--daemon"], 0],
    ["SIGTERM", ["--daemon"], 0],
  ] as const)("%s to tick %s: starts nothing new, stops the run, settles it and exits with %i", async (signal, args, code) => {
    dueCommand("a");
    const tick = tickProcess(undefined, [...args]);
    await until(running, tick);
    dueRow("b");
    tick.signal(signal);
    expect((await tick.closed).code).toBe(code);
    expect(alive(childPid())).toBe(false);
    const store = new TaskStore({ dbPath });
    try {
      expect(store.get("a")!.status).not.toBe("running");
      expect(store.runRegister().size).toBe(0);
      expect(store.get("b")!.status).toBe("scheduled");
      expect(store.getMeta(WORK_OWNER_META_KEY)).toBeUndefined();
    } finally {
      store.close();
    }
    expect(existsSync(lockFile())).toBe(false);
  }, 30_000);

  it("the stop of a process with two live commands ends both and settles both rows", async () => {
    dueCommand("a", `echo $$ > '${join(dir, "pid-a")}'; `);
    dueCommand("b", `echo $$ > '${join(dir, "pid-b")}'; `);
    const pids = () => ["pid-a", "pid-b"].map((f) => (existsSync(join(dir, f)) ? Number(readFileSync(join(dir, f), "utf8")) : 0));
    const stop = new AbortController();
    const onSignal = () => stop.abort();
    const before = new Set<unknown>(process.listeners("SIGINT"));
    process.on("SIGINT", onSignal);
    const opts: TickCommandOptions = { db: dbPath, envFile: join(dir, "no-env"), budgetConfig: join(dir, "no-config"), notify: false, sleepNow: null, exec: realExec, signal: stop.signal };
    const setup = await setUpPass(opts, dbPath, "manual");
    const coordinator = new Coordinator({
      opts,
      dbPath,
      lockedTick: { tick: { id: "here", pid: process.pid, started_at: new Date().toISOString() }, isRunning: () => false, child: (entry) => leftovers.childState(entry, leftovers.hostChildReads(realExec)) },
      setup,
      setUp: async () => setup,
      log: () => undefined,
      total: 6,
    });
    const ended = coordinator.run();
    await until(() => pids().every((pid) => pid > 0));
    const live = pids();
    expect(live.map(alive)).toEqual([true, true]);
    // What a real signal calls, without one to the test worker: the stop above and the runner's own.
    for (const listener of process.listeners("SIGINT")) if (!before.has(listener)) listener("SIGINT");
    await ended;
    process.off("SIGINT", onSignal);
    expect(live.map(alive)).toEqual([false, false]);
    const store = new TaskStore({ dbPath });
    expect([store.get("a")!.status, store.get("b")!.status]).not.toContain("running");
    expect(store.runRegister().size).toBe(0);
    store.close();
  }, 30_000);

  it("a second SIGTERM while the child still lives: exits with 143 at once, and the entry of the run stays", async () => {
    dueCommand("a", "trap '' TERM; ");
    const tick = tickProcess();
    await until(running, tick);
    tick.signal("SIGTERM");
    await new Promise((r) => setTimeout(r, 1_200));
    expect(alive(childPid())).toBe(true);
    tick.signal("SIGTERM");
    const { code, out } = await tick.closed;
    expect(code).toBe(143);
    expect(out).toContain("[tidegap] tick: second SIGTERM, exiting now; 1 run(s) in flight failed as interrupted");
    const store = new TaskStore({ dbPath });
    expect([...store.runRegister().keys()]).toEqual(["a"]);
    store.close();
    expect(existsSync(lockFile())).toBe(false);
  }, 30_000);
});

it("the daemon leaves when another version is installed", async () => {
  process.env.OLLAMA_HOST = "http://127.0.0.1:9";
  let installed = "1.0.0";
  const log: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((line: string) => {
    log.push(line);
    installed = "1.1.0";
  });
  const error = vi.spyOn(console, "error").mockImplementation((line: string) => void log.push(line));
  try {
    const opts: TickCommandOptions = { db: dbPath, envFile: join(dir, "no-env"), budgetConfig: join(dir, "no-config"), notify: false, sleepNow: null };
    expect(await runTick({ ...opts, daemon: true, interval: 1, installedVersion: () => installed })).toBe(1);
  } finally {
    error.mockRestore();
    spy.mockRestore();
  }
  expect(log.some((l) => l.includes("version 1.1.0 is installed and this process runs 1.0.0"))).toBe(true);
  expect(log.at(-1)).toContain("no task runs until you start it again");
});

/**
 * A child process that queues two closure tasks and exits: one planned at a
 * later window (`scheduled`), one whose forecast never answers (`queued`).
 * Returns the child's pid once it has exited.
 */
async function ownerThatExits(): Promise<number> {
  const script = `
    import { mockGridFeed, Scheduler, TaskStore } from "@tidegap/core";
    const mock = mockGridFeed();
    const later = { source: "mock", async fetchForecast(region, hours) {
      const f = await mock.fetchForecast(region, hours);
      return { ...f, entries: f.entries.map((e, i) => ({ ...e, carbonIntensityGCo2PerKwh: i === 3 ? 10 : 900 })) };
    } };
    const never = { source: "mock", fetchForecast: () => new Promise(() => {}) };
    const deadline = new Date(Date.now() + 6 * 3600000);
    const store = new TaskStore({ dbPath: process.env.DB });
    new Scheduler({ store, feed: later, signing: false }).enqueue(async () => "a", { deadline, taskId: "owned-scheduled" });
    new Scheduler({ store: new TaskStore({ dbPath: process.env.DB }), feed: never, signing: false }).enqueue(async () => "b", { deadline, taskId: "owned-queued" });
    const until = Date.now() + 10000;
    while (store.get("owned-scheduled").status !== "scheduled") {
      if (Date.now() > until) process.exit(3);
      await new Promise((r) => setTimeout(r, 10));
    }
    process.exit(0);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: join(dirname(fileURLToPath(import.meta.url)), ".."),
    env: { ...process.env, DB: dbPath },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const pid = child.pid!;
  let err = "";
  child.stderr.on("data", (c) => (err += c));
  const code = await new Promise<number | null>((resolve) => child.on("exit", (c) => resolve(c)));
  expect(code, err).toBe(0);
  return pid;
}

describe("a closure task whose process ended", () => {
  const tick = () =>
    runTickOnce({ db: dbPath, envFile: join(dir, "no-env"), budgetConfig: join(dir, "no-config"), notify: false, sleepNow: null, exec: realExec });

  it("fails as interrupted at the next locked tick, once, and a second tick changes nothing", async () => {
    const pid = await ownerThatExits();
    const store = new TaskStore({ dbPath });
    try {
      expect(store.get("owned-scheduled")!.status).toBe("scheduled");
      expect(store.get("owned-queued")!.status).toBe("queued");
      const owner = store.listTaskEvents("owned-queued").find((e) => e.kind === "created")!.details.owner as { pid: number };
      expect(owner.pid).toBe(pid);

      const first = await tick();
      expect(first.message).toMatch(/^tick: \d+ inspected, 0 dispatched, 2 failed/);
      for (const id of ["owned-scheduled", "owned-queued"]) {
        const row = store.get(id)!;
        expect(row.status, id).toBe("failed");
        expect(row.error).toMatch(/^interrupted: the process that held this task ended/);
        expect(store.listTaskEvents(id).filter((e) => e.kind === "failed")).toHaveLength(1);
      }

      const second = await tick();
      expect(second.message).not.toMatch(/[1-9]\d* failed/);
      for (const id of ["owned-scheduled", "owned-queued"]) {
        expect(store.listTaskEvents(id).filter((e) => e.kind === "failed")).toHaveLength(1);
      }
    } finally {
      store.close();
    }
  }, 30_000);
});

describe("the lock's start time without ps", () => {
  it("is whole seconds in UTC, from the process's time origin", () => {
    expect(ownStartedAt(Date.parse("2026-11-05T10:00:00.700Z"))).toBe("2026-11-05T10:00:00.000Z");
    expect(ownStartedAt(Date.parse("2026-11-05T09:59:59.999Z"))).toBe("2026-11-05T09:59:59.000Z");
    expect(ownStartedAt()).toBe(new Date(Math.floor(performance.timeOrigin / 1000) * 1000).toISOString());
  });

  it("does not move with the uptime clock, which stops while the machine sleeps", () => {
    // A process that has run for a day and slept for an hour of it: the
    // uptime says 23 h, the time origin still says when it started.
    const first = ownStartedAt();
    const now = Date.now;
    const uptime = process.uptime;
    try {
      Date.now = () => performance.timeOrigin + 24 * 3_600_000;
      process.uptime = () => 23 * 3_600;
      expect(ownStartedAt()).toBe(first);
    } finally {
      Date.now = now;
      process.uptime = uptime;
    }
  });

  for (const zone of ["UTC", "Asia/Kolkata", "Asia/Kathmandu", "Pacific/Kiritimati", "America/St_Johns", "Etc/GMT+12"]) {
    it(`matches ps -o lstart= of the same pid within the checker's tolerance, TZ=${zone}`, async (ctx) => {
      if (realExec("ps", ["-o", "pid=", "-p", String(process.pid)]).status !== 0) ctx.skip();
      // A real child in the zone: it reports its time origin, then waits to be read.
      const child = spawn(process.execPath, ["-e", "process.stdout.write(`${performance.timeOrigin}\\n`); setTimeout(() => {}, 20000)"], {
        env: { ...process.env, TZ: zone },
        stdio: ["ignore", "pipe", "ignore"],
      });
      try {
        const line = await new Promise<string>((resolve) => child.stdout.once("data", (c) => resolve(String(c))));
        const fromOrigin = Date.parse(ownStartedAt(Number(line.trim())));
        const savedTz = process.env.TZ;
        process.env.TZ = zone;
        let fromPs: number;
        try {
          fromPs = Date.parse(processStartedAt(child.pid!, realExec) ?? "");
        } finally {
          if (savedTz === undefined) delete process.env.TZ;
          else process.env.TZ = savedTz;
        }
        expect(Number.isFinite(fromPs)).toBe(true);
        expect(Math.abs(fromOrigin - fromPs)).toBeLessThanOrEqual(START_TIME_TOLERANCE_MS);
      } finally {
        child.kill("SIGKILL");
      }
    });
  }
});
