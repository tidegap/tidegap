/**
 * The loop of the process that works on a ledger: passes beside live runs,
 * and the end when nothing is left. Fake time; the tests of the whole command
 * are in tick-lock.test.ts.
 */

import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createJob, LAST_PASS_META_KEY, LAST_TICK_META_KEY, mockGridFeed, Scheduler, TaskStore, WORK_OWNER_META_KEY, type ProviderAdapter, type TaskRecord, type TickDetails } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TickCommandOptions } from "../src/commands/tick.js";
import { Coordinator, type CoordinatorOptions, type CoordinatorResult } from "../src/run/coordinator.js";
import { setUpPass, type PassSetup } from "../src/run/setup.js";

/** Set to hold the end of leftover children until it settles. */
let leftovers: (() => Promise<boolean>) | undefined;
vi.mock("../src/run/leftovers.js", async (original) => {
  const real = await original<typeof import("../src/run/leftovers.js")>();
  return { ...real, endLeftovers: (...args: Parameters<typeof real.endLeftovers>) => (leftovers ? leftovers() : real.endLeftovers(...args)) };
});

const SEC = 1_000;
const MIN = 60 * SEC;
const H = 60 * MIN;
const NOW = Date.parse("2026-11-05T12:00:00.000Z");
const ME: TickDetails = { id: "tick-a", pid: 4343, started_at: "2026-11-05T09:00:00.000Z" };
const OTHER: TickDetails = { id: "tick-b", pid: 4242, started_at: "2026-11-05T10:00:00.000Z" };
const iso = (ms: number) => new Date(ms).toISOString();

let dir: string;
let dbPath: string;
let store: TaskStore;
let base: PassSetup;
let log: string[];
/** Each call of the fake provider, with its time after NOW. */
let started: { id: string; at: number }[];
let liveNow: number;
let mostLive: number;
/** How long the call of a task takes; 10 s without an entry. */
let lasts: Record<string, number>;
let batch: { submits: string[]; polls: string[]; submitLasts: number };
let forecasts: { hang: boolean };
let ended: CoordinatorResult | undefined;
let running: Promise<void> | undefined;
let coordinator: Coordinator;
let stop: AbortController;

const adapter: ProviderAdapter = {
  provider: "anthropic",
  ready: true,
  async dispatch(model, prompt) {
    started.push({ id: prompt, at: Date.now() - NOW });
    mostLive = Math.max(mostLive, ++liveNow);
    await new Promise((r) => setTimeout(r, lasts[prompt] ?? 10 * SEC));
    liveNow--;
    return { text: "ok", model, provider: "anthropic", raw: null };
  },
  async dispatchBatch(_model, prompts) {
    batch.submits.push(prompts[0]!);
    await new Promise((r) => setTimeout(r, batch.submitLasts));
    return { batchId: `batch-${prompts[0]}`, provider: "anthropic", size: 1 };
  },
  async retrieveBatch(id) {
    batch.polls.push(id);
    return { status: "in_progress" };
  },
};

beforeEach(async () => {
  for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OLLAMA_HOST"]) vi.stubEnv(k, undefined);
  vi.stubEnv("TIDEGAP_CLAUDE_CODE", "0");
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tidegap-coordinator-")));
  dbPath = join(dir, "queue.db");
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  store = new TaskStore({ dbPath });
  base = await setUpPass(options(), dbPath, "manual");
  log = [];
  started = [];
  liveNow = mostLive = 0;
  lasts = {};
  batch = { submits: [], polls: [], submitLasts: SEC };
  forecasts = { hang: false };
  ended = running = leftovers = undefined;
  stop = new AbortController();
});

afterEach(async () => {
  if (running && !ended) {
    stop.abort();
    leftovers = undefined;
    for (let i = 0; i < 200 && !ended; i++) await advance(MIN);
  }
  store.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const options = (): TickCommandOptions => ({
  db: dbPath,
  region: "DE",
  envFile: join(dir, "no-env"),
  budgetConfig: join(dir, "no-config"),
  jobSecretsFile: join(dir, "no-secrets"),
  notify: false,
  sleepNow: null,
  exec: () => ({ status: null }),
});

/** Let time pass, with turns of the event loop for the work that waits for no timer. */
async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
  await vi.advanceTimersByTimeAsync(0);
}

function coordinate(extra: Partial<CoordinatorOptions> = {}): void {
  const mock = mockGridFeed();
  const setup: PassSetup = {
    ...base,
    runners: { ...base.runners, adapters: { anthropic: adapter }, llmCount: 1 },
    feed: { source: mock.source, fetchForecast: (zone, hours) => (forecasts.hang ? new Promise(() => undefined) : mock.fetchForecast(zone, hours)) },
  };
  coordinator = new Coordinator({
    opts: { ...options(), signal: stop.signal },
    dbPath,
    lockedTick: { tick: ME, isRunning: () => false },
    setup,
    setUp: async () => setup,
    log: (line) => void log.push(line),
    ...extra,
  });
  running = coordinator.run().then((result) => void (ended = result));
}

function put(taskId: string, extra: Partial<TaskRecord<unknown>> = {}): void {
  store.upsert({
    taskId,
    status: "scheduled",
    enqueuedAt: iso(NOW - H),
    scheduledFor: iso(Date.now() - SEC),
    deadline: iso(NOW + 6 * H),
    region: "DE",
    bodyJson: JSON.stringify({ type: "provider_call", provider: "anthropic", model: "m", prompt: taskId }),
    ...extra,
  } as TaskRecord<unknown>);
}

const status = (id: string) => store.get(id)?.status;
const ids = () => started.map((s) => s.id);
const startOf = (id: string) => started.find((s) => s.id === id)?.at;

describe("starts beside a live run", () => {
  it("starts a task of another project within 60 s, which completes while an hour-long run works on", async () => {
    lasts.long = H;
    put("long", { originCwd: "/a" });
    coordinate({ total: 6 });
    await advance(10 * MIN + 7 * SEC);
    put("short", { originCwd: "/b" });
    await advance(MIN);
    expect(startOf("short")! - (10 * MIN + 7 * SEC)).toBeLessThanOrEqual(MIN);
    await advance(10 * SEC);
    expect([status("short"), status("long")]).toEqual(["completed", "running"]);
    expect(log).toContain("task short: completed");
    await advance(H);
    expect(status("long")).toBe("completed");
    expect(ended).toMatchObject({ exitCode: 0, message: "tick: 2 inspected, 2 dispatched, 0 failed" });
  });

  it("with every slot in use it goes on with passes: `last_tick_at` moves, and the due row starts when the run ends", async () => {
    lasts.long = H;
    put("long");
    coordinate({
      setUp: async (before, evidence) => {
        await setUpPass(options(), dbPath, "manual", { before, evidence });
        return before;
      },
    });
    await advance(SEC);
    put("due");
    await advance(30 * MIN);
    expect([status("long"), status("due")]).toEqual(["running", "scheduled"]);
    const at = Date.parse(store.getMeta(LAST_TICK_META_KEY)!);
    expect(Date.now() - at).toBeLessThan(6 * MIN);
    await advance(31 * MIN);
    expect([status("long"), status("due")]).toEqual(["completed", "completed"]);
    expect(ended).toMatchObject({ exitCode: 0 });
  });

  it("starts the run of another project when one project has its two", async () => {
    Object.assign(lasts, { a1: H, a2: H });
    for (const id of ["a1", "a2"]) put(id, { originCwd: "/a" });
    coordinate({ total: 6 });
    await advance(SEC);
    put("a3", { originCwd: "/a", scheduledFor: iso(NOW - MIN) });
    put("b", { originCwd: "/b" });
    await advance(MIN);
    expect(ids().sort()).toEqual(["a1", "a2", "b"]);
    expect(status("a3")).toBe("scheduled");
    // A waiting row is told once, not with every pass.
    await advance(5 * MIN);
    expect(log.filter((l) => l.includes("a3")).length).toBeLessThanOrEqual(1);
  });

  it("works through 50 short tasks of one project, two at a time, the next two right after the first two", async () => {
    for (let i = 0; i < 50; i++) put(`t${i}`, { originCwd: "/a" });
    coordinate({ total: 6 });
    await advance(0);
    expect(started.map((s) => s.at)).toEqual([0, 0]);
    await advance(11 * SEC);
    expect(started).toHaveLength(4);
    for (const s of started.slice(2)) expect(s.at - 10 * SEC).toBeLessThanOrEqual(SEC);
    for (let i = 0; i < 40 && !ended; i++) await advance(10 * SEC);
    expect(ended?.message).toBe("tick: 50 inspected, 50 dispatched, 0 failed");
    expect(mostLive).toBe(2);
  });

  it("a row due right after a pass starts within 40 s when the process checks of the next pass take 10 s", async () => {
    lasts.long = H;
    put("long", { originCwd: "/a" });
    put("foreign", { status: "running", originCwd: "/c" });
    store.recordEvent("foreign", { kind: "dispatched", actor: "tick", details: { tick: { ...OTHER } } });
    let checks = 0;
    const isRunning = () => {
      checks++;
      vi.setSystemTime(Date.now() + 10 * SEC);
      return true;
    };
    coordinate({ total: 6, lockedTick: { tick: ME, isRunning } });
    await advance(0);
    const due = Date.now() - NOW;
    checks = 0;
    put("short", { originCwd: "/b" });
    await advance(40 * SEC);
    expect(checks).toBeGreaterThan(0);
    expect(startOf("short")! - due).toBeLessThanOrEqual(40 * SEC);
  });

  it("a row due while a pass plans starts when the 20 s of planning are over", async () => {
    forecasts.hang = true;
    put("unplanned", { status: "queued", scheduledFor: undefined });
    coordinate({ total: 6 });
    await advance(SEC);
    put("short");
    await advance(18 * SEC);
    expect(ids()).toEqual([]);
    await advance(SEC);
    expect(startOf("short")).toBe(20 * SEC);
  });
});

describe("one run at a time, the default", () => {
  it("a second due run waits while a job occurrence is planned and a batch is polled", async () => {
    const other = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false });
    const job = await createJob(
      other,
      { title: "Digest", cadence: { kind: "daily" }, timeZone: "UTC", template: { runner: "prompt", prompt: "job", provider: "anthropic", tools: "none" } },
      { actor: "cli" },
    );
    other.shutdown();
    const first = store.getJob(job.jobId)!.pendingTaskId!;
    lasts.long = H;
    put("long", { scheduledFor: iso(NOW - MIN) });
    put("second");
    put("sent", { status: "submitted", batchId: "batch-sent", scheduledFor: undefined, deadline: iso(NOW + 30 * H) });
    coordinate();
    await advance(5 * SEC);
    store.upsert({ ...store.get(first)!, status: "completed", completedAt: iso(Date.now()) });
    await advance(2 * MIN);
    const next = store.getJob(job.jobId)!.pendingTaskId!;
    expect(next).not.toBe(first);
    expect(store.get(next)).toMatchObject({ status: "scheduled", scheduledFor: expect.any(String) });
    expect(batch.polls).toEqual(["batch-sent"]);
    expect(ids()).toEqual(["long"]);
    expect(status("second")).toBe("scheduled");
    await advance(H);
    expect(ids().slice(0, 2)).toEqual(["long", "second"]);
  });
});

describe("the end of the process", () => {
  it("makes one pass and ends when nothing is due, and leaves no mark of a worker", async () => {
    const pass = vi.spyOn(Scheduler.prototype, "pass");
    const exec = vi.fn(() => ({ status: null }));
    put("later", { scheduledFor: iso(NOW + H) });
    coordinate({ opts: { ...options(), exec } });
    await advance(0);
    expect(ended).toEqual({ exitCode: 0, message: "tick: 0 inspected, 0 dispatched, 0 failed", outdated: false });
    expect(pass).toHaveBeenCalledTimes(1);
    expect(exec).not.toHaveBeenCalled();
    expect(store.getMeta(WORK_OWNER_META_KEY)).toBeUndefined();
  });

  it("a list of running tasks that cannot be read: nothing starts, the log says it once with the repair, and a pass after the repair starts the task", async () => {
    lasts = { long: 5 * MIN };
    put("long");
    coordinate();
    await advance(0);
    const good = store.getMeta("run_register")!;
    store.setMeta("run_register", "{ cut");
    put("due", { originCwd: "/elsewhere" });
    await advance(3 * MIN);
    expect(ids()).toEqual(["long"]);
    expect(log.filter((line) => line.includes("cannot be read"))).toEqual([
      "the list of running tasks in the ledger cannot be read, so no task starts; when no earlier task runs any more, `tidegap queue cancel --release` clears the list",
    ]);
    store.setMeta("run_register", good);
    await advance(5 * MIN);
    expect(ids()).toEqual(["long", "due"]);
    expect(status("long")).toBe("completed");
  });

  it("starts a row that became due during the last pass before it exits", async () => {
    let once = true;
    base = {
      ...base,
      // Read by the last step of the tick, after the last pass.
      eiaNoticeDay: () => {
        if (once) put("late");
        once = false;
        return undefined;
      },
    };
    coordinate();
    await advance(0);
    expect(ids()).toEqual(["late"]);
    await advance(10 * SEC);
    expect(ended?.message).toBe("tick: 1 inspected, 1 dispatched, 0 failed");
  });

  it("does not stay for a batch that waits at its provider", async () => {
    put("sent", { status: "submitted", batchId: "batch-sent", scheduledFor: undefined, deadline: iso(NOW + 30 * H) });
    coordinate();
    await advance(SEC);
    expect(batch.polls).toEqual(["batch-sent"]);
    expect(ended?.exitCode).toBe(0);
    expect(status("sent")).toBe("submitted");
  });

  it("stays while the ledger refuses an outcome, and a later pass stores it", async () => {
    put("a");
    coordinate();
    const ledger = coordinator.scheduler.ledger()!;
    const write = ledger.transitionIf.bind(ledger);
    let refusals = 3;
    vi.spyOn(ledger, "transitionIf").mockImplementation((...args) => {
      if (args[0].status === "completed" && refusals-- > 0) throw new Error("database is locked");
      return write(...args);
    });
    await advance(11 * SEC);
    expect(status("a")).toBe("running");
    expect(ended).toBeUndefined();
    await advance(2 * MIN);
    expect(status("a")).toBe("completed");
    expect(ids()).toEqual(["a"]);
    expect(ended?.message).toBe("tick: 1 inspected, 1 dispatched, 0 failed");
  });

  it("stays while a batch call is out", async () => {
    batch.submitLasts = 20 * SEC;
    put("b", { deadline: iso(NOW + 48 * H), scheduledFor: iso(NOW + H) });
    coordinate();
    await advance(19 * SEC);
    expect(batch.submits).toEqual(["b"]);
    expect(ended).toBeUndefined();
    await advance(2 * SEC);
    expect(status("b")).toBe("submitted");
    expect(ended?.exitCode).toBe(0);
    expect(log).toEqual(["task b: goes to the Batch API", "task b: waits for the Batch API"]);
  });

  it("stays while a leftover child is being ended, and makes a pass when it has ended", async () => {
    const pass = vi.spyOn(Scheduler.prototype, "pass");
    let end!: (ended: boolean) => void;
    leftovers = () => new Promise((resolve) => (end = resolve));
    coordinate();
    await advance(5 * SEC);
    expect(ended).toBeUndefined();
    expect(pass).toHaveBeenCalledTimes(1);
    leftovers = undefined;
    end(true);
    await advance(0);
    expect(pass).toHaveBeenCalledTimes(2);
    expect(ended?.exitCode).toBe(0);
  });

  it("goes on with passes after one failed", async () => {
    lasts.a = 5 * MIN;
    put("a");
    const pass = Scheduler.prototype.pass;
    let n = 0;
    vi.spyOn(Scheduler.prototype, "pass").mockImplementation(async function (this: Scheduler, ...args) {
      if (++n === 2) throw new Error("disk I/O error");
      return pass.apply(this, args);
    });
    coordinate({ total: 6 });
    await advance(31 * SEC);
    expect(log).toContain("tick: a pass failed: disk I/O error; the next one tries again");
    put("b");
    await advance(30 * SEC);
    expect(ids()).toEqual(["a", "b"]);
  });
});

it("a stop names the runs it waits for", async () => {
  lasts.a = 2 * H;
  put("a");
  coordinate();
  await advance(MIN);
  stop.abort();
  await advance(SEC);
  expect(log.join("\n")).toMatch(/^tick: stops, and waits for a to end; a second signal ends the process at once$/m);
});

describe("a wall clock that is set back beside a live run", () => {
  it("the passes and the beats go on, and a task that becomes due starts", async () => {
    const dog = { start: vi.fn(), beat: vi.fn() };
    lasts.a = 2 * H;
    put("a");
    coordinate({ total: 6, watchdog: dog });
    await advance(MIN);
    vi.setSystemTime(Date.now() - H);
    put("b");
    for (let i = 0; i < 12; i++) {
      dog.beat.mockClear();
      await advance(MIN);
      expect(dog.beat).toHaveBeenCalled();
    }
    expect(ids()).toEqual(["a", "b"]);
  });
});

describe("passes that do not succeed", () => {
  it("the only one: nothing could start, so the process exits 1", async () => {
    failing();
    put("a");
    coordinate();
    await advance(SEC);
    expect(ended?.exitCode).toBe(1);
    expect(status("a")).toBe("scheduled");
  });

  const failing = () => vi.spyOn(Scheduler.prototype, "pass").mockRejectedValue(new Error("database is locked"));
  const told = () => log.filter((l) => l.includes("no pass has succeeded for 10 minutes"));

  it("for 10 minutes beside a live run: one line, the last complete pass stays in the ledger, and the run ends normally", async () => {
    lasts.a = 30 * MIN;
    put("a");
    coordinate({ total: 6 });
    await advance(SEC);
    const at = store.getMeta(LAST_PASS_META_KEY);
    expect(at).toBe(iso(NOW));
    const pass = failing();
    put("b");
    await advance(9 * MIN);
    expect(told()).toEqual([]);
    await advance(11 * MIN);
    expect(told()).toEqual(["tick: no pass has succeeded for 10 minutes; the live runs go on, and nothing else starts until one succeeds"]);
    expect(store.getMeta(LAST_PASS_META_KEY)).toBe(at);
    expect([status("a"), status("b")]).toEqual(["running", "scheduled"]);
    pass.mockRestore();
    await advance(MIN);
    expect(ids()).toEqual(["a", "b"]);
    expect(store.getMeta(LAST_PASS_META_KEY)).not.toBe(at);
    await advance(10 * MIN);
    expect(status("a")).toBe("completed");
    expect(ended?.exitCode).toBe(0);
  });

  it("with nothing live: the process leaves", async () => {
    // Leftover children keep the loop going until it is told to leave.
    const scheduler = Scheduler.prototype.pass;
    let n = 0;
    vi.spyOn(Scheduler.prototype, "pass").mockImplementation(async function (this: Scheduler, ...args) {
      if (++n > 1) throw new Error("database is locked");
      return scheduler.apply(this, args);
    });
    let end!: (ended: boolean) => void;
    leftovers = () => new Promise((resolve) => (end = resolve));
    coordinate();
    await advance(9 * MIN);
    expect([told().length, ended]).toEqual([0, undefined]);
    await advance(2 * MIN);
    expect(told()).toEqual(["tick: no pass has succeeded for 10 minutes; this process ends, and the next start tries again"]);
    const before = n;
    await advance(5 * MIN);
    expect(n).toBe(before);
    end(false);
    await advance(0);
    expect(ended).toBeDefined();
  });

  it("the sleep of the machine between two failed passes is not counted as 10 minutes", async () => {
    lasts.a = 12 * H;
    put("a");
    coordinate();
    await advance(SEC);
    failing();
    await advance(MIN);
    vi.setSystemTime(Date.now() + 8 * H);
    await advance(2 * MIN);
    expect(told()).toEqual([]);
  });
});

describe("the watchdog", () => {
  const watchdog = () => ({ start: vi.fn(), beat: vi.fn() });

  it("is started by a second pass: the process stays, here for a leftover child", async () => {
    const dog = watchdog();
    leftovers = () => new Promise(() => undefined);
    coordinate({ watchdog: dog });
    await advance(SEC);
    expect(dog.start).not.toHaveBeenCalled();
    await advance(30 * SEC);
    expect(dog.start).toHaveBeenCalled();
    leftovers = undefined;
  });

  it("is not started by a pass that claims nothing", async () => {
    const dog = watchdog();
    coordinate({ watchdog: dog });
    await advance(0);
    expect(ended).toBeDefined();
    expect(dog.start).not.toHaveBeenCalled();
  });

  it("gets no beat before the first pass has returned, so a first pass that takes long gets the thread", async () => {
    const dog = watchdog();
    let end!: () => void;
    const real = Scheduler.prototype.pass;
    vi.spyOn(Scheduler.prototype, "pass").mockImplementationOnce(async function (this: Scheduler, ...args) {
      await new Promise<void>((resolve) => (end = resolve));
      return real.apply(this, args);
    });
    coordinate({ watchdog: dog });
    await advance(5 * MIN);
    expect(dog.beat).not.toHaveBeenCalled();
    end();
    await advance(0);
    expect(dog.beat).toHaveBeenCalled();
    expect(ended).toBeDefined();
  });

  it.each(["run", "batch call"])("is started by the first %s", async (kind) => {
    const dog = watchdog();
    put("a", kind === "run" ? {} : { deadline: iso(NOW + 48 * H), scheduledFor: iso(NOW + H) });
    coordinate({ watchdog: dog });
    await advance(0);
    expect(kind === "run" ? ids() : batch.submits).toEqual(["a"]);
    expect(dog.start).toHaveBeenCalled();
  });

  it("gets a beat at least each minute while passes fail beside a live run, and while the process only waits for its run", async () => {
    const dog = watchdog();
    let installed = "1.0.0";
    lasts.a = H;
    put("a");
    coordinate({ watchdog: dog, version: "1.0.0", installed: () => installed });
    await advance(SEC);
    const beatsEachMinute = async () => {
      for (let i = 0; i < 12; i++) {
        dog.beat.mockClear();
        await advance(MIN);
        expect(dog.beat).toHaveBeenCalled();
      }
    };
    const pass = vi.spyOn(Scheduler.prototype, "pass").mockRejectedValue(new Error("database is locked"));
    await beatsEachMinute();
    pass.mockRestore();
    installed = "1.1.0";
    await beatsEachMinute();
    expect(ended).toBeUndefined();
  });
});

describe("what makes the process start nothing more", () => {
  it("a stop: the live run is ended and settled, and the due one is left", async () => {
    Object.assign(lasts, { a: H, b: H });
    for (const id of ["a", "b"]) put(id, { scheduledFor: iso(NOW - MIN) });
    coordinate({ total: 6 });
    await advance(SEC);
    expect(ids()).toEqual(["a", "b"]);
    put("c");
    stop.abort();
    await advance(SEC);
    expect(ended).toBeDefined();
    expect([status("a"), status("b")]).not.toContain("running");
    expect(status("c")).toBe("scheduled");
    expect(ids()).toEqual(["a", "b"]);
    expect(store.runRegister().size).toBe(0);
  });

  it("a stop waits 5 minutes for a message that is being sent, and then says that it is not sent", async () => {
    store.insertChannel({ id: "w", kind: "webhook", enabled: true, events: ["task_done"], config: {}, createdAt: iso(NOW) });
    put("a");
    coordinate({ opts: { ...options(), signal: stop.signal, channelSend: () => new Promise(() => undefined) } });
    await advance(11 * SEC);
    expect(status("a")).toBe("completed");
    stop.abort();
    await advance(4 * MIN);
    expect(ended).toBeUndefined();
    await advance(2 * MIN);
    expect(ended).toBeDefined();
    expect(log.join("\n")).toMatch(/^tick: ends before its reports are done; not sent: .*a/m);
  });

  it("a message that never ends: the process leaves 5 minutes after the last report that did, without a stop", async () => {
    store.insertChannel({ id: "w", kind: "webhook", enabled: true, events: ["task_done"], config: {}, createdAt: iso(NOW) });
    store.insertChannel({ id: "v", kind: "webhook", enabled: true, events: ["task_done"], config: {}, createdAt: iso(NOW) });
    put("a");
    const channelSend: TickCommandOptions["channelSend"] = ({ id }) => new Promise((resolve) => (id === "v" ? setTimeout(resolve, 3 * MIN) : undefined));
    coordinate({ opts: { ...options(), signal: stop.signal, channelSend } });
    await advance(4 * MIN);
    expect(ended).toBeUndefined();
    await advance(6 * MIN);
    expect(ended).toBeDefined();
    expect(log.join("\n")).toMatch(/^tick: ends before its reports are done; not sent: .*a/m);
    expect(store.getMeta(WORK_OWNER_META_KEY)).toBeUndefined();
  });

  it("another version on disk: no new claim, the live run ends by itself, and the process leaves", async () => {
    let installed = "1.0.0";
    lasts.a = 5 * MIN;
    put("a");
    coordinate({ total: 6, version: "1.0.0", installed: () => installed });
    await advance(SEC);
    installed = "1.1.0";
    put("b");
    await advance(4 * MIN);
    expect(ids()).toEqual(["a"]);
    expect(ended).toBeUndefined();
    await advance(MIN);
    expect(ended).toMatchObject({ outdated: true, exitCode: 0 });
    expect([status("a"), status("b")]).toEqual(["completed", "scheduled"]);
    expect(log.filter((l) => l.includes("version 1.1.0 is installed and this process runs 1.0.0"))).toHaveLength(1);
  });

  it("another process that has the right to start work", async () => {
    store.setMeta(WORK_OWNER_META_KEY, JSON.stringify({ ...OTHER, kind: "tick", beat: NOW }));
    put("a");
    coordinate({ lockedTick: { tick: ME, isRunning: () => true } });
    await advance(0);
    expect(ended?.message).toBe("tick: 0 inspected, 0 dispatched, 0 failed");
    expect(log).toEqual(["tick: another process works on this ledger; this one starts nothing"]);
    expect(status("a")).toBe("scheduled");
    expect(store.getMeta(WORK_OWNER_META_KEY)).toContain(OTHER.id);
  });
});

it("keeps the right to start work fresh while a run works, and gives it back at the end", async () => {
  lasts.a = 30 * MIN;
  put("a");
  coordinate();
  await advance(20 * MIN);
  const { beat } = JSON.parse(store.getMeta(WORK_OWNER_META_KEY)!) as { beat: number };
  expect(Date.now() - beat).toBeLessThanOrEqual(2 * MIN);
  await advance(11 * MIN);
  expect(ended).toBeDefined();
  expect(store.getMeta(WORK_OWNER_META_KEY)).toBeUndefined();
  expect(existsSync(`${dbPath}.tick.lock`)).toBe(false);
});

it("reads the settings again with each pass, and keeps the last ones when they cannot be read", async () => {
  lasts.a = 2 * MIN;
  put("a");
  const setUp = vi.fn(async (before: PassSetup) => before).mockRejectedValueOnce(new Error("no file"));
  const housekeeping = vi.fn();
  coordinate({ total: 6, setUp, housekeeping });
  await advance(31 * SEC);
  expect(log).toContain("tick: could not read the settings: no file; the last ones stay");
  put("b");
  await advance(31 * SEC);
  expect(ids()).toEqual(["a", "b"]);
  await advance(MIN);
  // The tick's own part keeps its cadence of a minute.
  expect(setUp.mock.calls.map(([, evidence]: unknown[]) => evidence).filter(Boolean).length).toBe(housekeeping.mock.calls.length);
  expect(housekeeping.mock.calls.length).toBeLessThan(setUp.mock.calls.length);
  expect(housekeeping.mock.calls.length).toBeGreaterThan(0);
});
