/**
 * A child is registered before it acts: the start identity, the shell that
 * waits for its go line, the prompt `claude` gets only after the answer, and
 * what a refused or failed registration leaves behind. Real `/bin/sh`
 * children and a fake `claude`; only a pid a test recorded is probed.
 */

import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { mockGridFeed, Scheduler, TaskStore, type RunStep, type TickAdapters, type TickDetails } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { childEnv, runShell, type RunShellInput, type RunShellResult } from "../src/jobs/run-shell.js";
import { signalGroup } from "../src/process-group.js";
import { ClaudeCodeAdapter, LateStartError } from "../src/providers/claude-code.js";
import { CommandAdapter } from "../src/providers/command.js";
import { membersOf, processTable, provenGroup, registerChild, startIdentity, type IdentityReads } from "../src/run/child-identity.js";

/** Set: the program that runs instead of `/bin/ps`. */
let slowPs: string | undefined;
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  const execFile = ((file: string, ...rest: unknown[]) =>
    (real.execFile as (...args: unknown[]) => unknown)(slowPs !== undefined && file === "/bin/ps" ? slowPs : file, ...rest)) as typeof real.execFile;
  return { ...real, execFile };
});

const DIST = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tidegap-child-identity-")));
});
afterEach(() => {
  slowPs = undefined;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Polls every 50 ms, up to 5 s: a dead orphan exists until init reaps it. */
async function goneWithin5s(pid: number): Promise<boolean> {
  for (let i = 0; i < 100 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 50));
  return !isAlive(pid);
}

function shell(command: string, extra: Partial<RunShellInput> = {}): Promise<RunShellResult> {
  return runShell({
    command,
    cwd: root,
    env: childEnv({ PATH: "/usr/bin:/bin", HOME: root, LC_ALL: "C" }, { JOB_TOKEN: "a b" }),
    timeoutMs: 60_000,
    outputCapBytes: 64 * 1024,
    ...extra,
  });
}

/** From now on `performance.now` is 3 s ahead: longer than `claude` waits for its prompt. */
function threeSecondsLater(): void {
  const now = performance.now.bind(performance);
  vi.spyOn(performance, "now").mockImplementation(() => now() + 3_000);
}

/** A `claude` that leaves `acted` when a prompt reached it, and answers like the real one. */
function fakeClaude(): string {
  const path = join(root, "claude");
  writeFileSync(
    path,
    `#!/bin/sh\ncat > "${root}/stdin"\n[ -s "${root}/stdin" ] || exit 1\ncp "${root}/stdin" "${root}/acted"\nprintf '%s' '{"type":"result","is_error":false,"result":"OK","session_id":"s"}'\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

describe("startIdentity", () => {
  const linux = (boot: string, ticks: string, clock = ""): IdentityReads => ({
    platform: "linux",
    ps: async () => clock,
    file: async (path) => (path.endsWith("boot_id") ? `${boot}\n` : `77 (a (b) c) S 1 77 77 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 1 0 ${ticks} 1000 10\n`),
  });

  it("linux: a changed clock leaves it equal; another boot or another start is another process", async () => {
    const first = await startIdentity(77, linux("boot-a", "5021", "Fri Jan  1 10:00:00 2027"));
    expect(first).toBe("linux:boot-a:5021");
    expect(await startIdentity(77, linux("boot-a", "5021", "Fri Jan  1 16:00:00 2027"))).toBe(first);
    expect(await startIdentity(77, linux("boot-b", "5021"))).not.toBe(first);
    expect(await startIdentity(77, linux("boot-a", "5022"))).not.toBe(first);
  });

  it("macOS: the ps line read as UTC", async () => {
    const reads: IdentityReads = { platform: "darwin", ps: async () => "Fri Jan  1 10:00:05 2027\n", file: async () => "" };
    expect(await startIdentity(77, reads)).toBe("darwin:2027-01-01T10:00:05.000Z");
  });

  it("a failed read, an unknown text and another platform are null", async () => {
    const fail = async () => {
      throw new Error("cannot read");
    };
    expect(await startIdentity(77, { platform: "darwin", ps: fail, file: fail })).toBeNull();
    expect(await startIdentity(77, { platform: "linux", ps: fail, file: fail })).toBeNull();
    expect(await startIdentity(77, { platform: "darwin", ps: async () => "", file: fail })).toBeNull();
    expect(await startIdentity(77, linux("boot-a", "x"))).toBeNull();
    expect(await startIdentity(77, { platform: "win32", ps: fail, file: fail })).toBeNull();
  });

  // Skipped inside, not with `runIf`: the README's test count is the same on every system.
  it("macOS: a ps that hangs holds the child back for 2 s, not longer", async (ctx) => {
    if (process.platform !== "darwin") return ctx.skip();
    slowPs = join(root, "ps");
    writeFileSync(slowPs, "#!/bin/sh\nexec /bin/sleep 20\n");
    chmodSync(slowPs, 0o755);
    const from = Date.now();
    expect(await startIdentity(process.pid)).toBeNull();
    expect(Date.now() - from).toBeGreaterThanOrEqual(1_900);
    expect(Date.now() - from).toBeLessThan(5_000);
  }, 10_000);

  it("a child whose start cannot be read is registered as not proved and may act", async () => {
    const steps: RunStep[] = [];
    const reads: IdentityReads = { platform: "win32", ps: async () => "", file: async () => "" };
    await registerChild(async (step) => steps.push(step) > 0, 77, () => true, reads);
    expect(steps).toEqual([{ child: { pid: 77, start: null } }]);
  });

  it("a child that ended during the read is registered without a start: the one read may be another process's", async () => {
    const steps: RunStep[] = [];
    let held = true;
    const ps = async () => ((held = false), "Fri Jan  1 10:00:05 2027\n");
    await registerChild(async (step) => steps.push(step) > 0, 77, () => held, { platform: "darwin", ps, file: async () => "" });
    expect(steps).toEqual([{ child: { pid: 77, start: null } }]);
  });
});

describe("processTable", () => {
  const list = (stdout: string, status = 0) => processTable(() => ({ status, stdout }), "darwin");

  it("macOS: pid, parent, group and the same identity as startIdentity gives", () => {
    const own = `${process.pid}  345  812 Thu Nov  5 09:00:00 2026\n`;
    expect(list(`    1     0     1 Thu Nov  5 08:00:00 2026    \n  no process\n${own}`)).toEqual(
      new Map([
        [1, { ppid: 0, pgid: 1, start: "darwin:2026-11-05T08:00:00.000Z" }],
        [process.pid, { ppid: 345, pgid: 812, start: "darwin:2026-11-05T09:00:00.000Z" }],
      ]),
    );
  });

  it("a failed read, a list without this process and another platform are null", () => {
    expect(list(`${process.pid} 345 812 Thu Nov  5 09:00:00 2026`, 1)).toBeNull();
    expect(list("1 0 1 Thu Nov  5 08:00:00 2026")).toBeNull();
    expect(processTable(undefined, "win32")).toBeNull();
  });

  it("this host: a child in its own group is proven, one with another start is not", async () => {
    const child = spawn("/bin/sleep", ["30"], { detached: true, stdio: "ignore" });
    try {
      const pid = child.pid!;
      const table = processTable((cmd, args) => {
        const r = spawnSync(cmd, args, { encoding: "utf8" });
        return { status: r.status, stdout: r.stdout };
      });
      const start = await startIdentity(pid);
      expect(table?.get(pid)).toEqual({ ppid: process.pid, pgid: pid, start });
      expect(membersOf(table, pid)).toEqual([{ pid, start }]);
      expect(provenGroup(pid, [{ pid, start }], table)).toBe(true);
      expect(provenGroup(pid, [{ pid, start: "darwin:2026-11-05T09:00:00.000Z" }, { pid, start: null }], table)).toBe(false);
      const own = table!.get(process.pid)!;
      expect(provenGroup(own.pgid, [{ pid: process.pid, start: own.start }], table)).toBe(false);
    } finally {
      child.kill("SIGKILL");
    }
  });
});

describe("the shell waits for its registration", () => {
  const go = { beforeRun: async () => {} };
  /** What the caller reads of a run; the pid differs by nature. */
  const seen = ({ pid: _pid, quietMs: _quiet, ...rest }: RunShellResult) => rest;

  it.each([
    ["quotes and newlines", `printf '%s\\n' "it's \\"two\\"\nlines" $'x' '$1' "$0" "$#"`],
    ["its own exec", "exec /bin/echo replaced"],
    ["its own file descriptor 3", "exec 3>fd3; echo kept >&3; exec 3>&-; cat fd3; (echo x >&3) 2>/dev/null || echo closed"],
    ["standard input at its end", "cat; echo end"],
    ["the environment", "env | LC_ALL=C sort"],
    ["standard error and exit 3", "echo oops >&2; exit 3"],
    ["a syntax error", "if then"],
    ["a signal", "kill -KILL $$"],
  ])("%s: the same result as without the wait", async (_name, command) => {
    const waited = await shell(command, go);
    expect(seen(waited)).toEqual(seen(await shell(command)));
  });

  it("the registered pid is the command's own, the leader of its group, with an unchanged start", async () => {
    let registered = 0;
    let before: string | null = null;
    let during: Promise<string | null> | undefined;
    const run = await shell('echo "$$ $(ps -o pgid= -p $$)"; while [ ! -e done ]; do sleep 0.05; done', {
      beforeRun: async (pid) => {
        registered = pid;
        before = await startIdentity(pid);
      },
      onLine: () => {
        during = startIdentity(registered).finally(() => writeFileSync(join(root, "done"), ""));
      },
    });
    expect(run.stdout.trim().split(/\s+/).map(Number)).toEqual([registered, registered]);
    expect(before).toMatch(/^(darwin|linux):/);
    expect(await during).toBe(before);
  });

  it("nothing runs before the answer, and the time limit starts with the command", async () => {
    let early = true;
    const run = await shell("touch acted", {
      timeoutMs: 400,
      beforeRun: async () => {
        await new Promise((r) => setTimeout(r, 800));
        early = existsSync(join(root, "acted"));
      },
    });
    expect(early).toBe(false);
    expect(run).toMatchObject({ code: 0, timedOut: false });
    expect(existsSync(join(root, "acted"))).toBe(true);
  });

  it("the registration sees that its shell has ended", async () => {
    let ask = (): boolean | undefined => undefined;
    const run = await shell("touch acted", {
      beforeRun: async (pid, held) => {
        ask = held;
        expect(held()).toBe(true);
        process.kill(pid, "SIGKILL");
      },
    });
    expect(run.signal).toBe("SIGKILL");
    expect(ask()).toBe(false);
  });

  it("a cancel during the registration stops the shell; a late yes starts nothing", async () => {
    const cancel = new AbortController();
    const run = await shell("touch acted", {
      signal: cancel.signal,
      beforeRun: async () => cancel.abort(),
    });
    expect(run).toMatchObject({ cancelled: true, signal: "SIGTERM" });
    expect(existsSync(join(root, "acted"))).toBe(false);
  });
});

describe("a parent that dies before the registration", () => {
  /** Runs `body` in a node process that records the child's pid and kills itself before it answers; returns that pid. */
  async function dyingParent(body: string): Promise<number> {
    const script = join(root, "parent.mjs");
    const pidFile = join(root, "child.pid");
    writeFileSync(
      script,
      `import { writeFileSync } from "node:fs";\n` +
        `const die = (pid) => { writeFileSync(${JSON.stringify(pidFile)}, pid + "\\n"); process.kill(process.pid, "SIGKILL"); return new Promise(() => {}); };\n${body}\n`,
    );
    const parent = spawn(process.execPath, [script], { stdio: "ignore", env: { PATH: "/usr/bin:/bin", HOME: root } });
    const signal = await new Promise((resolve) => parent.on("exit", (_code, sig) => resolve(sig)));
    expect(signal).toBe("SIGKILL");
    return Number(readFileSync(pidFile, "utf8"));
  }
  const module = (path: string) => JSON.stringify(pathToFileURL(join(DIST, path)).href);

  it("a command has no effect and its shell is gone", async () => {
    const pid = await dyingParent(
      `const { runShell } = await import(${module("jobs/run-shell.js")});\n` +
        `await runShell({ command: "touch acted", cwd: ${JSON.stringify(root)}, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 60000, outputCapBytes: 1024, beforeRun: die });`,
    );
    expect(pid).toBeGreaterThan(1);
    expect(await goneWithin5s(pid)).toBe(true);
    expect(existsSync(join(root, "acted"))).toBe(false);
  });

  it("claude gets no prompt and is gone", async () => {
    const binaryPath = fakeClaude();
    const pid = await dyingParent(
      `const { ClaudeCodeAdapter } = await import(${module("providers/claude-code.js")});\n` +
        `await new ClaudeCodeAdapter({ binaryPath: ${JSON.stringify(binaryPath)}, scratchRoot: ${JSON.stringify(root)} }).dispatch("default", "hi", { recordStep: (step) => die(step.child.pid) });`,
    );
    expect(pid).toBeGreaterThan(1);
    expect(await goneWithin5s(pid)).toBe(true);
    expect(existsSync(join(root, "acted"))).toBe(false);
  });
});

describe("a run of the tick", () => {
  const TICK: TickDetails = { id: "tick-a", pid: 4343, started_at: "2026-11-05T09:00:00.000Z" };
  let s: Scheduler;
  let store: TaskStore;
  let other: TaskStore;
  let adapters: TickAdapters;

  beforeEach(() => {
    const dbPath = join(root, "queue.db");
    store = new TaskStore({ dbPath });
    other = new TaskStore({ dbPath });
    s = new Scheduler({ store, feed: mockGridFeed(), signing: false, lockedTick: { tick: TICK, isRunning: () => false } });
    const claude = new ClaudeCodeAdapter({ binaryPath: fakeClaude(), scratchRoot: root });
    adapters = {
      "claude-code": claude,
      command: new CommandAdapter({ adapters: { "claude-code": claude }, jobRunner: () => undefined, readSecrets: () => ({ values: {}, missing: [] }), env: { PATH: "/usr/bin:/bin", HOME: root }, home: root }),
    };
  });
  afterEach(() => {
    s.shutdown();
    other.close();
  });

  const when = () => ({ deadline: new Date(Date.now() + 6 * 3_600_000), region: "DE" });
  const queue = {
    command: () => s.enqueueCommandTask({ run: "touch acted", cwd: root }, when()),
    "claude-code": () => s.enqueueProviderCall({ type: "provider_call", provider: "claude-code", model: "default", prompt: "hi" }, when()),
  };
  /** Runs `hook` with each step just before it is written; the steps seen. */
  function onStep(hook: (taskId: string, step: RunStep) => void = () => {}): RunStep[] {
    const steps: RunStep[] = [];
    const record = store.recordRunStep.bind(store);
    store.recordRunStep = (taskId, dispatchId, step) => {
      steps.push(step);
      hook(taskId, step);
      return record(taskId, dispatchId, step);
    };
    return steps;
  }
  const childOf = (step: RunStep | undefined): number => (step && "child" in step ? step.child.pid : 0);

  it.each(["command", "claude-code"] as const)("%s: registered with its start, then it acts", async (provider) => {
    let acted = true;
    const steps = onStep(() => (acted = existsSync(join(root, "acted"))));
    const { taskId } = await queue[provider]();
    s.runNow(taskId);
    await s.tick(adapters);
    expect(acted).toBe(false);
    expect(steps).toEqual([{ child: { pid: expect.any(Number), start: expect.stringMatching(/^(darwin|linux):/) } }]);
    expect(store.get(taskId)!.status).toBe("completed");
    expect(existsSync(join(root, "acted"))).toBe(true);
    expect(store.runRegister().size).toBe(0);
  });

  it.each(["command", "claude-code"] as const)("%s: a task cancelled before the registration has no effect and uses no attempt", async (provider) => {
    const steps = onStep((taskId) => other.transitionIf({ ...other.get(taskId)!, status: "cancelled" }, ["running"]));
    const { taskId } = await queue[provider]();
    s.runNow(taskId);
    await s.tick(adapters);
    expect(store.get(taskId)!.status).toBe("cancelled");
    expect(existsSync(join(root, "acted"))).toBe(false);
    expect(store.listTaskEvents(taskId).filter((e) => ["attempt_failed", "failed"].includes(e.kind))).toEqual([]);
    expect(await goneWithin5s(childOf(steps[0]))).toBe(true);
    expect(store.runRegister().size).toBe(0);
  });

  it.each(["command", "claude-code"] as const)("%s: a registration that throws has no effect, uses no attempt, and the task runs later", async (provider) => {
    let busy = true;
    const steps = onStep(() => {
      if (busy) throw new Error("database is locked");
    });
    const { taskId } = await queue[provider]();
    s.runNow(taskId);
    await s.tick(adapters);
    expect(store.get(taskId)!.status).toBe("scheduled");
    expect(existsSync(join(root, "acted"))).toBe(false);
    expect(store.listTaskEvents(taskId).filter((e) => ["attempt_failed", "failed"].includes(e.kind))).toEqual([]);
    expect(await goneWithin5s(childOf(steps[0]))).toBe(true);
    busy = false;
    s.runNow(taskId);
    await s.tick(adapters);
    expect(store.get(taskId)!.status).toBe("completed");
  });

  it("claude-code: a registration that ends too late sends no prompt, uses no attempt, and the task runs later", async () => {
    let slow = true;
    const steps = onStep(() => slow && threeSecondsLater());
    const { taskId } = await queue["claude-code"]();
    s.runNow(taskId);
    const from = Date.now();
    await s.tick(adapters);
    const row = store.get(taskId)!;
    expect(row.status).toBe("scheduled");
    expect(Date.parse(row.notBefore!) - from).toBeGreaterThanOrEqual(60_000);
    expect(existsSync(join(root, "acted"))).toBe(false);
    expect(store.listTaskEvents(taskId).filter((e) => ["attempt_failed", "failed"].includes(e.kind))).toEqual([]);
    expect(await goneWithin5s(childOf(steps[0]))).toBe(true);
    expect(store.runRegister().size).toBe(0);
    slow = false;
    vi.restoreAllMocks();
    s.runNow(taskId);
    await s.tick(adapters);
    expect(store.get(taskId)!.status).toBe("completed");
  });

  it("claude-code: a claude that gave up before its registration ended did not fail", async () => {
    const binaryPath = join(root, "impatient");
    writeFileSync(binaryPath, `#!/bin/sh\ni=0; while [ ! -e "${root}/go" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done\nexit 1\n`);
    chmodSync(binaryPath, 0o755);
    const recordStep = () => {
      threeSecondsLater();
      writeFileSync(join(root, "go"), "");
      return new Promise<boolean>(() => {});
    };
    await expect(new ClaudeCodeAdapter({ binaryPath, scratchRoot: root }).dispatch("default", "hi", { recordStep })).rejects.toBeInstanceOf(LateStartError);
  });

  describe("a command with a summary", () => {
    const queueWithSummary = async (): Promise<string> => {
      const { taskId } = await queue.command();
      const row = store.get(taskId)!;
      const body = { ...JSON.parse(row.bodyJson!), prompt: "anything odd?", summarize: { provider: "claude-code", model: "default" } };
      store.transitionIf({ ...row, bodyJson: JSON.stringify(body) }, [row.status]);
      s.runNow(taskId);
      return taskId;
    };

    it("registers the command, its end, then the claude child", async () => {
      const phases: unknown[] = [];
      const steps = onStep((taskId) => phases.push(store.runRegister().get(taskId)!.phase));
      const taskId = await queueWithSummary();
      await s.tick(adapters);
      expect(steps).toEqual([{ child: expect.anything() }, { phase: "summary" }, { child: expect.anything() }]);
      expect(childOf(steps[2])).not.toBe(childOf(steps[0]));
      expect(phases).toEqual(["claimed", "claimed", "summary"]);
      expect(store.get(taskId)).toMatchObject({ status: "completed", result: { summary: "OK" } });
    });

    it("a summary that starts too late says so, and does not name a usage limit", async () => {
      onStep((_taskId, step) => "child" in step && existsSync(join(root, "acted")) && threeSecondsLater());
      const taskId = await queueWithSummary();
      await s.tick(adapters);
      expect(store.get(taskId)).toMatchObject({ status: "completed", result: { summaryError: expect.stringContaining("too slow") } });
    });

    it("starts no summary when its step is not written: the run completes with the output", async () => {
      const steps = onStep((_taskId, step) => {
        if ("phase" in step) throw new Error("database is locked");
      });
      const taskId = await queueWithSummary();
      await s.tick(adapters);
      expect(steps).toHaveLength(2);
      expect(existsSync(join(root, "stdin"))).toBe(false);
      expect(store.get(taskId)).toMatchObject({ status: "completed", result: { summaryError: expect.stringContaining("database is locked") } });
    });
  });
});

describe("the end of a registered group", () => {
  it("is seen by a probe of the recorded pid", async () => {
    let pid = 0;
    await shell("true", { beforeRun: async (p) => void (pid = p) });
    expect(pid).toBeGreaterThan(1);
    expect(signalGroup(pid, 0)).toBe("gone");
  });
});
