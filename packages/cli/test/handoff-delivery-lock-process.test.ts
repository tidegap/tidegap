/**
 * The delivery lock (R4) with real processes: two `queue notices --hook`
 * of the built CLI run at once for one session, and a holder ended mid-way
 * by SIGKILL. Everything runs in a temp HOME. Signals go only to pids this
 * file started and recorded.
 */

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { SESSION_NOTICES_SINCE_META_KEY, TaskStore } from "@tidegap/core";
import type { TaskRecord } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, "..", "dist", "index.js");
const S = "5e55a0b1-4444-4333-8444-955566667777";
const ROUNDS = 5;

let root: string;
let home: string;
let started: ChildProcess[] = [];
const open: TaskStore[] = [];

beforeEach(() => {
  if (!existsSync(CLI)) throw new Error(`build the CLI first: ${CLI} is missing`);
  root = realpathSync(mkdtempSync(join(process.env.TIDEGAP_TEST_TMP_ROOT || tmpdir(), "tidegap-delivery-lock-proc-")));
  home = join(root, "home");
  mkdirSync(join(home, ".tidegap"), { recursive: true });
});

afterEach(() => {
  for (const s of open.splice(0)) s.close();
  // Only processes this file started, by the pid it recorded.
  for (const c of started) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  started = [];
  rmSync(root, { recursive: true, force: true });
});

const dbPath = () => join(home, ".tidegap", "queue.db");
const lockFile = () => join(home, ".tidegap", "sessions", "delivery", `${S}.lock`);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

function store(): TaskStore {
  const s = new TaskStore({ dbPath: dbPath() });
  open.push(s);
  return s;
}

function finished(taskId: string): TaskRecord<unknown> {
  return {
    taskId,
    status: "completed",
    enqueuedAt: new Date(Date.now() - 600_000).toISOString(),
    completedAt: new Date().toISOString(),
    region: "FR",
    title: `title ${taskId}`,
    originSessionId: S,
    bodyJson: JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "", origin: { agent: "claude-code", via: "hook" } }),
    result: { text: "secret output" },
  } as TaskRecord<unknown>;
}

interface Run {
  child: ChildProcess;
  /** Sends the hook input once the CLI opened its pipe: the CLI reads all of it before it looks at the ledger. */
  go: () => Promise<void>;
  done: Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>;
}

let fifos = 0;

/** Node 20-24 warn once that SQLite is experimental; any other stderr fails the test. */
const withoutSqliteWarning = (text: string) => text.replace(/^\(node:\d+\) ExperimentalWarning: SQLite[^\n]*\n\(Use `node --trace-warnings[^\n]*\n/m, "");

/** Start `queue notices --hook` of the built CLI; it waits in the open of its input (a named pipe) until `go`. */
function hook(): Run {
  const input = join(root, `input-${++fifos}`);
  execFileSync("mkfifo", [input]);
  const child = spawn(process.execPath, [CLI, "queue", "notices", "--hook", "--hook-input", input], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { HOME: home, PATH: "/usr/bin:/bin", LC_ALL: "C" },
  });
  started.push(child);
  let stdout = "";
  let stderr = "";
  child.stdout!.setEncoding("utf8").on("data", (d: string) => (stdout += d));
  child.stderr!.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((ok) =>
    child.on("close", (code, signal) => ok({ code, signal, stdout, stderr: withoutSqliteWarning(stderr) })),
  );
  const go = async () => {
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
  };
  return { child, go, done };
}

interface RawDb {
  exec(sql: string): void;
  close(): void;
}

/** A second writer on the ledger, as the tick is: its open write makes a claim wait (the hook's busy wait is 1 s). */
function rawDb(): RawDb {
  const req = createRequire(import.meta.url);
  try {
    const { DatabaseSync } = req("node:sqlite") as { DatabaseSync: new (p: string) => RawDb };
    return new DatabaseSync(dbPath());
  } catch {
    const Database = req("better-sqlite3") as new (p: string) => RawDb;
    return new Database(dbPath());
  }
}

const notified = (s: TaskStore, taskId: string) => s.listTaskEvents(taskId).filter((e) => e.kind === "notified");

describe("the delivery lock with real processes", () => {
  it(`covers AE2: two prompt hooks of one session started at once, ${ROUNDS} rounds: one prints the notice, the other prints nothing and exits 0`, async () => {
    const s = store();
    s.setMeta(SESSION_NOTICES_SINCE_META_KEY, "2026-01-01T00:00:00.000Z");
    for (let round = 1; round <= ROUNDS; round++) {
      const id = `t-${round}`;
      s.upsert(finished(id), { kind: "created", actor: "cli" });
      const runs = [hook(), hook()];
      // Both CLIs start up and block on their input; then both read the ledger at the same moment.
      await pause(1_000);
      await Promise.all(runs.map((r) => r.go()));
      const outs = await Promise.all(runs.map((r) => r.done));
      for (const o of outs) expect(o).toMatchObject({ code: 0, signal: null, stderr: "" });
      const printed = outs.filter((o) => o.stdout.includes(id));
      expect(printed, `round ${round}`).toHaveLength(1);
      expect(outs.filter((o) => o.stdout === "")).toHaveLength(1);
      expect(notified(s, id), `round ${round}`).toHaveLength(1);
      expect(existsSync(lockFile())).toBe(false);
    }
  }, 60_000);

  it("a holder ended mid-way (SIGKILL before its claim) leaves a lock that the next prompt hook takes over: the notice is printed and claimed once", async () => {
    const s = store();
    s.setMeta(SESSION_NOTICES_SINCE_META_KEY, "2026-01-01T00:00:00.000Z");
    s.upsert(finished("t-k"), { kind: "created", actor: "cli" });
    const writer = rawDb();
    let holderPid: number | undefined;
    try {
      // The holder reads, then waits in its claim behind the open write.
      writer.exec("BEGIN IMMEDIATE");
      const holder = hook();
      holderPid = holder.child.pid;
      await holder.go();
      // The holder creates its lock empty and writes its stamp next: wait for the stamp, not for the file.
      const stamp = new RegExp(`^${holderPid} \\d+\\n$`);
      const lockText = () => (existsSync(lockFile()) ? readFileSync(lockFile(), "utf8") : "");
      for (let i = 0; i < 200 && !stamp.test(lockText()); i++) await pause(10);
      expect(lockText()).toMatch(stamp);
      holder.child.kill("SIGKILL");
      expect(await holder.done).toMatchObject({ signal: "SIGKILL" });
    } finally {
      writer.exec("ROLLBACK");
      writer.close();
    }
    expect(notified(s, "t-k")).toEqual([]);
    // The dead holder's lock is still there.
    expect(readFileSync(lockFile(), "utf8")).toMatch(new RegExp(`^${holderPid} `));
    const next = hook();
    await next.go();
    const out = await next.done;
    expect(out).toMatchObject({ code: 0, signal: null, stderr: "" });
    expect(out.stdout).toContain("t-k");
    expect(notified(s, "t-k").map((e) => e.details.via)).toEqual(["prompt"]);
    expect(existsSync(lockFile())).toBe(false);
  }, 30_000);
});
