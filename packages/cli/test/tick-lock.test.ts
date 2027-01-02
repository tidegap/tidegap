/**
 * The tick lock: two ticks at once never both dispatch a row, in one
 * process or in two, and the row-level compare-and-set still lets only one
 * of two schedulers that skip the lock run a row. The lock records this
 * process's start time from Node's time origin; it must match what `ps` reads for
 * the same pid, in any zone, or another tick would take a live tick's rows
 * for a dead one's.
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { mockGridFeed, ownStartedAt, Scheduler, START_TIME_TOLERANCE_MS, TaskStore } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runTickOnce, TICK_BUSY_MESSAGE } from "../src/commands/tick.js";
import { processStartedAt } from "../src/run/child-identity.js";
import type { ProbeExec } from "../src/platform/probe.js";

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

/** One due Ollama row in a region with no live feed (the mock forecast answers). */
function dueRow(taskId = "due"): void {
  const store = new TaskStore({ dbPath });
  try {
    store.upsert({
      taskId,
      status: "scheduled",
      enqueuedAt: new Date(Date.now() - 60_000).toISOString(),
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
      region: "US-MIDA-PJM",
      bodyJson: JSON.stringify({ type: "provider_call", provider: "ollama", model: "m", prompt: "p" }),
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
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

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
    const home = join(dir, "home");
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      TIDEGAP_HOME: join(home, ".tidegap"),
      OLLAMA_HOST: host,
      TIDEGAP_CLAUDE_CODE: "0",
      TIDEGAP_NO_NOTIFY: "1",
      TIDEGAP_UPDATE_CHECK: "off",
      NO_COLOR: "1",
    };
    const run = () =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, [entry, "tick", "--once", "--db", dbPath, "--no-notify"], { env, cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        child.stdout.on("data", (c) => (out += c));
        child.on("error", reject);
        child.on("close", () => resolve(out.trim()));
      });
    const outs = await Promise.all([run(), run()]);
    expect(outs.filter((o) => o === TICK_BUSY_MESSAGE), outs.join(" | ")).toHaveLength(1);
    expect(outs.filter((o) => /^tick: 1 inspected, 1 dispatched, 0 failed/.test(o)), outs.join(" | ")).toHaveLength(1);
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
