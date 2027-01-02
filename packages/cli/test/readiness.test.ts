/**
 * CLI readiness gatherer (coherence U2): live daemon probe through an
 * injected exec, the ledger facts, and the runner fact from a fresh
 * `tick_runners` snapshot or, without one, the `claude` lookup and keys.
 * No real `launchctl` or `systemctl` runs; HOME is a temp dir.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LAST_TICK_META_KEY, mockGridFeed, Scheduler, TaskStore, writeTickRunners, type ProviderName } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseDarwinSleep, readSleep } from "../src/platform/sleep.js";
import { runStatus } from "../src/commands/status.js";
import { startRun } from "./live-run.js";
import { gatherReadiness, parseLastExit, type ProbeExec, type ReadinessCreds } from "../src/readiness.js";

const NOW = new Date("2026-10-20T12:00:00.000Z");
const NO_KEYS: ReadinessCreds = { claudeCodeDisabled: false };

let home: string;
let dbPath: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tidegap-readiness-cli-"));
  dbPath = join(home, "queue.db");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function plist(): void {
  const dir = join(home, "Library", "LaunchAgents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "com.tidegap.tick.plist"), "<plist/>");
}

function exec(status: number | null, calls: string[][] = [], stdout?: string): ProbeExec {
  return (cmd, args) => {
    calls.push([cmd, ...args]);
    return { status, stdout };
  };
}

async function enqueue(provider: ProviderName): Promise<void> {
  const s = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false, rng: () => 0 });
  await s.enqueueProviderCall(
    { type: "provider_call", provider, model: "m", prompt: "p" },
    { deadline: new Date(Date.now() + 6 * 3_600_000), region: "DE" },
  );
  s.shutdown();
}

function meta(set: (store: TaskStore) => void): void {
  const store = new TaskStore({ dbPath });
  set(store);
  store.close();
}

const NO_CLAUDE = { path: "", isExecutable: () => false, loginShell: async () => undefined };
const opts = (extra: Record<string, unknown> = {}) => ({ home, dbPath, now: NOW, creds: NO_KEYS, claudeLookup: NO_CLAUDE, ...extra });

describe("sleep and exit parsing", () => {
  it("parses the macOS sleep counter: boot to last wake minus the awake ticks", () => {
    const out = [
      "{ sec = 1792355119, usec = 481599 } Sun Oct 18 16:25:19 2026",
      "{ sec = 1792682659, usec = 83247 } Thu Oct 22 11:24:19 2026",
      "7817520433837",
      "24000000",
    ].join("\n");
    const r = parseDarwinSleep(out)!;
    expect(r.boot_at).toBe(1792355119481);
    expect(r.woke_at).toBe(1792682659083);
    expect(Math.round(r.slept_ms / 1000)).toBe(1810);
    expect(parseDarwinSleep("{ sec = 1, usec = 0 }\n{ sec = 0, usec = 0 }\n5\n24000000")).toEqual({ boot_at: 1000, slept_ms: 0 });
    expect(parseDarwinSleep("garbage")).toBeNull();
    // A key missing on an older macOS shortens the output: no reading, never a throw.
    expect(parseDarwinSleep("{ sec = 1, usec = 0 }\n{ sec = 2, usec = 0 }\n24000000")).toBeNull();
  });

  it("readSleep: a failed or empty sysctl reads as none; Linux is the boot clock minus the monotonic clock", () => {
    expect(readSleep("darwin", exec(1, [], "x"))).toBeNull();
    expect(readSleep("darwin", exec(0, [], ""))).toBeNull();
    expect(readSleep("darwin", exec(null))).toBeNull();
    expect(readSleep("win32", exec(0))).toBeNull();
    const clocks = { uptimeS: () => 3_600, monoMs: () => 3_000_000, nowMs: () => 10_000_000 };
    expect(readSleep("linux", exec(0), clocks)).toEqual({ boot_at: 10_000_000 - 3_600_000, slept_ms: 600_000 });
  });

  it("reads the launchd last exit code; never exited reads as unknown", () => {
    expect(parseLastExit("\tstate = not running\n\tlast exit code = 78: EX_CONFIG\n")).toBe(78);
    expect(parseLastExit("\tlast exit code = (never exited)\n")).toBeNull();
    expect(parseLastExit(undefined)).toBeNull();
    expect(parseLastExit("\tstate = running\n\tpid = 4\n")).toBeNull();
  });
});

describe("gatherReadiness", () => {
  it("a command run a locked tick dispatched 11 minutes ago under a loaded daemon → long_run, and tidegap status prints it", async () => {
    plist();
    const now = new Date(Date.now() + 11 * 60_000 + 5_000);
    meta((store) => {
      store.setMeta(LAST_TICK_META_KEY, new Date(now.getTime() - 30_000).toISOString());
      writeTickRunners(store, { at: new Date(now.getTime() - 30_000).toISOString(), providers: ["command"], claude_lookup: "done" });
      store.upsert({
        taskId: "long-1",
        status: "running",
        enqueuedAt: new Date().toISOString(),
        region: "DE",
        bodyJson: JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "", caps: { commandTimeoutMs: 1_800_000 } }),
      });
      store.recordEvent("long-1", { kind: "dispatched", actor: "tick", details: { tick: { id: "tick-a", pid: 4242 } } });
    });
    const line = "Task long-1 has run for 11 minutes (time limit 30m); due tasks wait until it ends. Run `tidegap queue cancel long-1`.";
    const r = await gatherReadiness(opts({ platform: "darwin", exec: exec(0), now }));
    expect(r.problems.map((p) => [p.code, p.task_id])).toEqual([["long_run", "long-1"]]);
    expect(r.line).toBe(line);
    const status = await runStatus({ home, db: dbPath, now, platform: "darwin", exec: exec(0), creds: NO_KEYS, claudeLookup: NO_CLAUDE });
    expect(status.exitCode).toBe(1);
    expect(status.rendered).toContain(line);
  });

  describe("a live run of this version beside a due task", () => {
    const ran = 95;
    const now = new Date(Date.now() + ran * 60_000);
    const seed = (deadlineMin: number) => {
      plist();
      meta((store) => {
        store.setMeta(LAST_TICK_META_KEY, new Date(now.getTime() - 30_000).toISOString());
        writeTickRunners(store, { at: new Date(now.getTime() - 30_000).toISOString(), providers: ["command"], claude_lookup: "done" });
        for (const id of ["live-1", "due-1"]) {
          store.upsert({
            taskId: id,
            status: "scheduled",
            enqueuedAt: new Date().toISOString(),
            scheduledFor: new Date(Date.now() - 60_000).toISOString(),
            deadline: new Date(now.getTime() + deadlineMin * 60_000).toISOString(),
            region: "DE",
            bodyJson: JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "" }),
          });
        }
        startRun(store, "live-1");
      });
    };
    const gather = () => gatherReadiness(opts({ platform: "darwin", exec: exec(0), now }));

    it("is no long_run: the tick works beside it, and the wait is a note", async () => {
      seed(60);
      const r = await gather();
      expect(r.problems).toEqual([]);
      expect(r.ready).toBe(true);
      expect(r.slots).toEqual({ total: 1, in_use: 1, waiting: 1 });
      expect(r.notes).toContain("1 due task waits for a run slot: 1 of 1 in use");
      const status = await runStatus({ home, db: dbPath, now, platform: "darwin", exec: exec(0), creds: NO_KEYS, claudeLookup: NO_CLAUDE });
      expect(status.exitCode).toBe(0);
      expect(status.rendered).toContain("Run slots:  1 of 1 in use; nothing new starts until a run ends");
    });

    it("is slots_full once the due task is past its deadline, with the run to cancel", async () => {
      seed(-1);
      const r = await gather();
      expect(r.problems).toMatchObject([{ code: "slots_full", tasks: 1, task_id: "live-1", fix: "tidegap queue cancel live-1" }]);
    });
  });

  it("macOS, loaded, 21 minutes since the last tick, 19 of them asleep → ready with the sleep note", async () => {
    plist();
    meta((s) => {
      const at = NOW.getTime() - 21 * 60_000;
      s.setMeta(LAST_TICK_META_KEY, new Date(at).toISOString());
      s.setMeta("last_tick_sleep", JSON.stringify({ boot_at: 1_000, slept_ms: 0, at }));
    });
    const sleepNow = { boot_at: 1_000, slept_ms: 19 * 60_000, woke_at: NOW.getTime() - 60_000 };
    const r = await gatherReadiness(opts({ platform: "darwin", exec: exec(0), uid: 501, sleepNow }));
    expect(r.ready).toBe(true);
    expect(r.notes[0]).toMatch(/^the tick daemon paused while the Mac slept \(\d\d:\d\d–\d\d:\d\d\)$/);
  });

  it("a stored reading but a failing sysctl now → the old wall-clock rule (daemon_stale), no throw", async () => {
    plist();
    meta((s) => {
      const at = NOW.getTime() - 21 * 60_000;
      s.setMeta(LAST_TICK_META_KEY, new Date(at).toISOString());
      s.setMeta("last_tick_sleep", JSON.stringify({ boot_at: 1_000, slept_ms: 0, at }));
    });
    const calls: string[][] = [];
    const probe: ProbeExec = (cmd, args) => {
      calls.push([cmd, ...args]);
      return cmd === "sysctl" ? { status: 1 } : { status: 0 };
    };
    const r = await gatherReadiness(opts({ platform: "darwin", exec: probe, uid: 501 }));
    expect(calls.map((c) => c[0])).toEqual(["launchctl", "sysctl"]);
    expect(r.problems.map((p) => p.code)).toEqual(["daemon_stale"]);
    expect(r.ticker.slept_s).toBe(0);
  });

  it("macOS, loaded, last exit 1, no sleep → the tick --once advice with the code", async () => {
    plist();
    meta((s) => s.setMeta(LAST_TICK_META_KEY, new Date(NOW.getTime() - 21 * 60_000).toISOString()));
    const r = await gatherReadiness(opts({ platform: "darwin", exec: exec(0, [], "\tlast exit code = 1\n"), uid: 501 }));
    expect(r.line).toBe("Tasks may not run: the tick daemon last ran 21 minutes ago and exited with code 1. Run `tidegap tick --once` and check the error.");
  });

  it("macOS, plist present, launchctl print exits 0 → loaded", async () => {
    plist();
    const calls: string[][] = [];
    const r = await gatherReadiness(opts({ platform: "darwin", exec: exec(0, calls), uid: 501 }));
    expect(r.ticker.daemon).toBe("loaded");
    expect(calls).toEqual([["launchctl", "print", "gui/501/com.tidegap.tick"]]);
    expect(r.ready).toBe(true);
  });

  it("macOS, plist present, launchctl print exits 113 → installed_not_loaded", async () => {
    plist();
    const r = await gatherReadiness(opts({ platform: "darwin", exec: exec(113), uid: 501 }));
    expect(r.ticker.daemon).toBe("installed_not_loaded");
    expect(r.problems.map((p) => p.code)).toEqual(["daemon_not_loaded"]);
  });

  it("linux probes the user timer", async () => {
    const dir = join(home, ".config", "systemd", "user");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "tidegap-tick.timer"), "");
    const calls: string[][] = [];
    const r = await gatherReadiness(opts({ platform: "linux", exec: exec(3, calls) }));
    expect(calls).toEqual([["systemctl", "--user", "is-active", "tidegap-tick.timer"]]);
    expect(r.ticker.daemon).toBe("installed_not_loaded");
  });

  it("windows → daemon unknown and no probe", async () => {
    const calls: string[][] = [];
    const r = await gatherReadiness(opts({ platform: "win32", exec: exec(0, calls) }));
    expect(r.ticker.daemon).toBe("unknown");
    expect(calls).toEqual([]);
  });

  it("no ledger file → no SQLite error, no_daemon only, and no file is created", async () => {
    const r = await gatherReadiness(opts({ platform: "darwin", exec: exec(0) }));
    expect(r.problems.map((p) => p.code)).toEqual(["no_daemon"]);
    expect(existsSync(dbPath)).toBe(false);
  });

  it("no snapshot, fake claude found, no keys, pending anthropic task → no no_runner", async () => {
    await enqueue("anthropic");
    const fake = join(home, "bin", "claude");
    const r = await gatherReadiness(
      opts({ platform: "linux", exec: exec(0), claudeLookup: { ...NO_CLAUDE, path: join(home, "bin"), isExecutable: (p: string) => p === fake } }),
    );
    expect(r.runners).toEqual({ source: "probe", providers: ["claude-code", "anthropic"], unknown: [] });
    expect(r.problems.map((p) => p.code)).not.toContain("no_runner");
  });

  it("TIDEGAP_CLAUDE_BIN pointing at a missing file → claude-code absent, not ready, with a hint", async () => {
    await enqueue("claude-code");
    const r = await gatherReadiness(
      opts({ platform: "linux", exec: exec(0), creds: { ...NO_KEYS, claudeBin: "/nonexistent/claude" }, claudeLookup: { ...NO_CLAUDE, isExecutable: (p: string) => p !== "/nonexistent/claude", path: "/usr/bin" } }),
    );
    expect(r.runners.providers).not.toContain("claude-code");
    expect(r.ready).toBe(false);
    expect(r.problems.map((p) => [p.code, p.provider])).toContainEqual(["no_runner", "claude-code"]);
    expect(r.notes.join("\n")).toContain("TIDEGAP_CLAUDE_BIN=/nonexistent/claude is not an executable file");
  });

  it("a fresh snapshot without openai wins over an exported OPENAI_API_KEY", async () => {
    await enqueue("openai");
    meta((s) => {
      s.setMeta(LAST_TICK_META_KEY, new Date(NOW.getTime() - 30_000).toISOString());
      writeTickRunners(s, { at: new Date(NOW.getTime() - 30_000).toISOString(), providers: ["claude-code", "anthropic"], claude_lookup: "done" });
    });
    const r = await gatherReadiness(opts({ platform: "linux", exec: exec(0), creds: { ...NO_KEYS, openaiApiKey: "sk-test" } }));
    expect(r.runners.source).toBe("snapshot");
    expect(r.problems.map((p) => [p.code, p.provider])).toEqual([["no_runner", "openai"]]);
  });

  it("an old snapshot is ignored: the probe sees the key", async () => {
    await enqueue("openai");
    meta((s) => writeTickRunners(s, { at: "2026-10-19T00:00:00.000Z", providers: [], claude_lookup: "done" }));
    const r = await gatherReadiness(opts({ platform: "linux", exec: exec(0), creds: { ...NO_KEYS, openaiApiKey: "sk-test" } }));
    expect(r.runners.source).toBe("probe");
    expect(r.problems.map((p) => p.code)).not.toContain("no_runner");
  });

  it("a key in the env file counts as present", async () => {
    await enqueue("openai");
    const envFile = join(home, "env");
    writeFileSync(envFile, "OPENAI_API_KEY=sk-file\n");
    const r = await gatherReadiness(opts({ platform: "linux", exec: exec(0), envFile }));
    expect(r.runners.providers).toContain("openai");
  });

  it("with the page server's guard, an env file linked into ~/Documents is not read", async () => {
    await enqueue("openai");
    mkdirSync(join(home, "Documents"));
    writeFileSync(join(home, "Documents", "env"), "OPENAI_API_KEY=sk-file\n");
    const envFile = join(home, "env");
    symlinkSync(join(home, "Documents", "env"), envFile);
    const read = (platform: NodeJS.Platform) => gatherReadiness(opts({ platform: "linux", exec: exec(0), envFile, guard: { home, platform } }));
    expect((await read("darwin")).runners.providers).not.toContain("openai");
    expect((await read("linux")).runners.providers).toContain("openai");
  });

  it("no binary, no keys, pending anthropic task → no_runner for anthropic", async () => {
    await enqueue("anthropic");
    const r = await gatherReadiness(opts({ platform: "linux", exec: exec(0) }));
    expect(r.problems.map((p) => [p.code, p.provider])).toEqual([
      ["no_daemon", undefined],
      ["no_runner", "anthropic"],
    ]);
  });

  it("two calls within 30 s spawn the probe once; after 30 s it probes again", async () => {
    plist();
    const calls: string[][] = [];
    const probe = exec(0, calls);
    await gatherReadiness(opts({ platform: "darwin", exec: probe, uid: 501 }));
    await gatherReadiness(opts({ platform: "darwin", exec: probe, uid: 501, now: new Date(NOW.getTime() + 20_000) }));
    expect(calls).toHaveLength(1);
    await gatherReadiness(opts({ platform: "darwin", exec: probe, uid: 501, now: new Date(NOW.getTime() + 31_000) }));
    expect(calls).toHaveLength(2);
  });

  it("fresh probes again within 30 s, and its answer replaces the kept one", async () => {
    plist();
    const calls: string[][] = [];
    let status = 113;
    const probe: ProbeExec = (cmd, args) => {
      calls.push([cmd, ...args]);
      return { status, stdout: "" };
    };
    expect((await gatherReadiness(opts({ platform: "darwin", exec: probe, uid: 501 }))).ticker.daemon).toBe("installed_not_loaded");
    status = 0;
    expect((await gatherReadiness(opts({ platform: "darwin", exec: probe, uid: 501, now: new Date(NOW.getTime() + 1_000) }))).ticker.daemon).toBe("installed_not_loaded");
    expect((await gatherReadiness(opts({ platform: "darwin", exec: probe, uid: 501, fresh: true, now: new Date(NOW.getTime() + 2_000) }))).ticker.daemon).toBe("loaded");
    expect((await gatherReadiness(opts({ platform: "darwin", exec: probe, uid: 501, now: new Date(NOW.getTime() + 3_000) }))).ticker.daemon).toBe("loaded");
    expect(calls).toHaveLength(2);
  });

  it("a ledger that exists but cannot be read calls onLedgerError; a missing one does not", async () => {
    let errors = 0;
    await gatherReadiness(opts({ platform: "win32", onLedgerError: () => errors++ }));
    expect(errors).toBe(0);
    writeFileSync(dbPath, "not a database, just text long enough to be read as a header ............................................");
    await gatherReadiness(opts({ platform: "win32", onLedgerError: () => errors++ }));
    expect(errors).toBe(1);
  });
});
