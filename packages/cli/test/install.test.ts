import { spawnSync } from "node:child_process";
import { existsSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_AGENTS_BLOCK, mockGridFeed, Scheduler, TaskStore, WORK_OWNER_META_KEY } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tryFileLock } from "../src/atomic-file.js";
import { INSTALL_LOCK_STALENESS, InstallBusyError, runInstall, type InstallOptions } from "../src/commands/install.js";

const monotonicNow = (): number => Number(process.hrtime.bigint() / 1_000_000n);
import type { ExecResult, PlatformExec } from "../src/platform/index.js";

// A test launcher that stands in for `[process.execPath, realpath(argv1)]`.
const LAUNCHER = ["/usr/bin/node", "/opt/tidegap/dist/index.js"];

describe("tidegap install (macOS, dry-run)", () => {
  it("produces a plist + helper script for --laptop", async () => {
    const r = await runInstall({
      mode: "laptop",
      platform: "macos",
      launcher: LAUNCHER,
      dbPath: "/Users/test/.tidegap/queue.sqlite",
      tickIntervalSec: 300,
      dryRun: true,
    });
    expect(r.platform).toBe("macos");
    expect(r.plistPath).toContain("Library/LaunchAgents/com.tidegap.tick.plist");
    expect(r.plistContent).toContain("<key>StartInterval</key>");
    expect(r.helperPath).toContain(".tidegap/laptop-wake.sh");
    expect(r.helperContent).toContain("register-wake");
    expect(r.nextSteps).not.toContain("launchctl load");
    expect(r.load).toBeNull();
  });

  it("pins the exact node interpreter + resolved script in ProgramArguments", async () => {
    const r = await runInstall({
      mode: "server",
      platform: "macos",
      launcher: LAUNCHER,
      dbPath: "/Users/test/.tidegap/queue.sqlite",
      dryRun: true,
    });
    // Both launcher elements appear as separate <string> tokens, before `tick`.
    expect(r.plistContent).toContain("<string>/usr/bin/node</string>");
    expect(r.plistContent).toContain("<string>/opt/tidegap/dist/index.js</string>");
    expect(r.plistContent).toContain("<string>tick</string>");
    expect(r.plistContent).toContain("<string>--once</string>");
    // The old hardcoded fallback must be gone.
    expect(r.plistContent).not.toContain("/usr/local/bin/tidegap");
    expect(r.launcher).toEqual(LAUNCHER);
  });

  it("resolves process.execPath + realpath(argv1) when no launcher override", async () => {
    const r = await runInstall({
      mode: "server",
      platform: "macos",
      dbPath: "/Users/test/.tidegap/queue.sqlite",
      dryRun: true,
    });
    // First element is the real node binary.
    expect(r.launcher[0]).toBe(process.execPath);
    expect(r.launcher.length).toBeGreaterThanOrEqual(1);
    expect(r.plistContent).toContain(`<string>${process.execPath}</string>`);
  });

  it("omits the wake helper for --server", async () => {
    const r = await runInstall({
      mode: "server",
      platform: "macos",
      launcher: LAUNCHER,
      dbPath: "/srv/.tidegap/queue.sqlite",
      dryRun: true,
    });
    expect(r.helperPath).toBe("");
    expect(r.helperContent).toBe("");
    expect(r.nextSteps).not.toContain("register-wake");
  });

  it("mentions the ~/.config/tidegap/env secrets path in next-steps", async () => {
    const r = await runInstall({
      mode: "server",
      platform: "macos",
      launcher: LAUNCHER,
      dbPath: "/srv/.tidegap/queue.sqlite",
      dryRun: true,
    });
    expect(r.envFilePath).toContain(".config/tidegap/env");
    expect(r.nextSteps).toContain(".config/tidegap/env");
    expect(r.nextSteps).toContain("ANTHROPIC_API_KEY");
  });
});

describe("tidegap install (linux, dry-run)", () => {
  it("produces a service + timer + helper for --laptop", async () => {
    const r = await runInstall({
      mode: "laptop",
      platform: "linux",
      launcher: LAUNCHER,
      dbPath: "/var/lib/tidegap/queue.sqlite",
      tickIntervalSec: 300,
      dryRun: true,
    });
    expect(r.platform).toBe("linux");
    expect(r.plistContent).toBe("");
    expect(r.servicePath).toContain(".config/systemd/user/tidegap-tick.service");
    expect(r.timerPath).toContain(".config/systemd/user/tidegap-tick.timer");
    expect(r.serviceContent).toContain(
      "ExecStart=/usr/bin/node /opt/tidegap/dist/index.js tick --db /var/lib/tidegap/queue.sqlite --once",
    );
    expect(r.serviceContent).not.toContain("/usr/local/bin/tidegap");
    expect(r.serviceContent).toContain("EnvironmentFile=-%h/.config/tidegap/env");
    expect(r.timerContent).toContain("OnUnitActiveSec=300s");
    expect(r.helperPath).toContain(".tidegap/laptop-wake.sh");
    expect(r.helperContent).toContain("register-wake");
    expect(r.nextSteps).toContain(
      "systemctl --user daemon-reload && systemctl --user enable --now tidegap-tick.timer",
    );
  });

  it("omits the wake helper for --server", async () => {
    const r = await runInstall({
      mode: "server",
      platform: "linux",
      launcher: LAUNCHER,
      dbPath: "/srv/.tidegap/queue.sqlite",
      dryRun: true,
    });
    expect(r.helperPath).toBe("");
    expect(r.helperContent).toBe("");
    expect(r.nextSteps).not.toContain("register-wake");
    expect(r.serviceContent).toContain("ExecStart=");
  });
});

describe("tidegap install (windows = template only)", () => {
  it("returns an honest schtasks template built from the launcher", async () => {
    const r = await runInstall({
      mode: "server",
      platform: "windows",
      launcher: ["C:\\Program Files\\nodejs\\node.exe", "C:\\tidegap\\index.js"],
      dbPath: "C:\\ProgramData\\tidegap\\queue.sqlite",
      dryRun: true,
    });
    expect(r.plistContent).toBe("");
    expect(r.nextSteps.toLowerCase()).toContain("schtasks");
    expect(r.nextSteps.toLowerCase()).toContain("not supported");
    // No leftover POSIX path, no "planned for v0.5".
    expect(r.nextSteps).not.toContain("/usr/local/bin/tidegap");
    expect(r.nextSteps).not.toContain("v0.5");
    expect(r.nextSteps).toContain("index.js");
  });
});

describe("tidegap install laptop helper script", () => {
  it("registers each scheduled id from queue list --json; nothing else (no table header, separator or last tick line)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tidegap-helper-"));
    try {
      const db = join(dir, "queue.db");
      const store = new TaskStore({ dbPath: db });
      for (const taskId of ["t-one", "job-1a2b3c4d~3r"]) {
        store.upsert({ taskId, status: "scheduled", enqueuedAt: "2026-10-15T10:00:00.000Z", scheduledFor: "2026-10-18T03:00:00.000Z", region: "DE" } as never);
      }
      store.setMeta("last_tick_at", "2026-10-15T10:05:00.000Z");
      store.close();
      // A stand-in CLI: `queue list` prints what the real one prints, `register-wake` logs its task id.
      const { runQueueList } = await import("../src/commands/queue.js");
      const list = join(dir, "list.json");
      writeFileSync(list, (await runQueueList({ db, status: "scheduled", json: true })).rendered);
      const calls = join(dir, "calls.log");
      const fake = join(dir, "tidegap");
      writeFileSync(
        fake,
        `#!/usr/bin/env bash\nif [ "$1" = queue ]; then case " $* " in *" --json "*) cat '${list}';; *) echo 'ID STATUS'; echo '--- ---'; echo 't-one scheduled'; echo; echo 'last tick: never';; esac; else echo "$@" >> '${calls}'; fi\n`,
        { mode: 0o755 },
      );
      const r = await runInstall({ mode: "laptop", platform: "macos", launcher: [fake], dbPath: db, dryRun: true });
      const helper = join(dir, "laptop-wake.sh");
      writeFileSync(helper, r.helperContent, { mode: 0o755 });
      const { spawnSync } = await import("node:child_process");
      expect(spawnSync("bash", [helper], { encoding: "utf8" }).status).toBe(0);
      const { readFileSync } = await import("node:fs");
      expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([`register-wake --db ${db} t-one`, `register-wake --db ${db} job-1a2b3c4d~3r`]);
      // No scheduled task: the helper registers nothing and still exits 0.
      writeFileSync(list, (await runQueueList({ db, status: "running", json: true })).rendered);
      rmSync(calls);
      expect(spawnSync("bash", [helper], { encoding: "utf8" }).status).toBe(0);
      expect(existsSync(calls)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes --db to BOTH queue list and register-wake", async () => {
    const r = await runInstall({
      mode: "laptop",
      platform: "linux",
      launcher: LAUNCHER,
      dbPath: "/custom/path/queue.db",
      dryRun: true,
    });
    // The custom db path is bound to $DB and threaded through both invocations.
    expect(r.helperContent).toContain(`DB='/custom/path/queue.db'`);
    expect(r.helperContent).toContain(`queue list --db "$DB"`);
    expect(r.helperContent).toContain(`register-wake --db "$DB"`);
  });

  it("shell-quotes each launcher token into a TIDEGAP array", async () => {
    const r = await runInstall({
      mode: "laptop",
      platform: "macos",
      launcher: LAUNCHER,
      dbPath: "/Users/test/.tidegap/queue.sqlite",
      dryRun: true,
    });
    expect(r.helperContent).toContain(`TIDEGAP=('/usr/bin/node' '/opt/tidegap/dist/index.js')`);
    expect(r.helperContent).toContain(`"\${TIDEGAP[@]}"`);
  });
});

describe("tidegap install through the @ebb-ai/cli shim", () => {
  it("warns that the unit would pin a script inside @ebb-ai/cli", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { resolveLauncher } = await import("../src/commands/install.js");
    const root = mkdtempSync(join(tmpdir(), "tidegap-shim-"));
    const entry = join(root, "node_modules", "@ebb-ai", "cli", "node_modules", "@tidegap", "cli", "dist", "index.js");
    mkdirSync(join(entry, ".."), { recursive: true });
    writeFileSync(entry, "");
    const saved = process.argv[1]!;
    process.argv[1] = entry;
    try {
      const warnings: string[] = [];
      resolveLauncher(undefined, warnings);
      expect(warnings.some((w) => w.includes("@ebb-ai/cli") && w.includes("npm install -g @tidegap/cli"))).toBe(true);
    } finally {
      process.argv[1] = saved;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("tidegap install from a folder macOS guards (KTD10)", () => {
  let home: string;
  let saved: string;
  let savedBinary: string | undefined;
  /** A file at `rel` under the temp home, and the warnings resolveLauncher gives with it as the entry. */
  const entryAt = (rel: string) => {
    const entry = join(home, rel);
    mkdirSync(join(entry, ".."), { recursive: true });
    writeFileSync(entry, "");
    return entry;
  };
  const warningsFor = async (platform: "macos" | "linux") => {
    const { resolveLauncher } = await import("../src/commands/install.js");
    const warnings: string[] = [];
    resolveLauncher(undefined, warnings, platform, home);
    return warnings.filter((w) => w.includes("macOS guards"));
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tidegap-guarded-"));
    saved = process.argv[1]!;
    savedBinary = process.env.TIDEGAP_BINARY;
    delete process.env.TIDEGAP_BINARY;
  });
  afterEach(() => {
    process.argv[1] = saved;
    if (savedBinary === undefined) delete process.env.TIDEGAP_BINARY;
    else process.env.TIDEGAP_BINARY = savedBinary;
    rmSync(home, { recursive: true, force: true });
  });

  it("warns once when the entry script is under ~/Documents on macOS, and names the folder and the fix", async () => {
    process.argv[1] = entryAt("Documents/projects/tidegap/packages/cli/dist/index.js");
    const warnings = await warningsFor("macos");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("~/Documents");
    expect(warnings[0]).toContain("npm install -g @tidegap/cli");
    expect(warnings[0]).toContain("#jobs-macos");
  });

  it("warns for a TIDEGAP_BINARY under ~/Desktop and for iCloud Drive", async () => {
    process.env.TIDEGAP_BINARY = entryAt("Desktop/bin/tidegap");
    expect((await warningsFor("macos"))[0]).toContain("~/Desktop");
    process.env.TIDEGAP_BINARY = entryAt("Library/Mobile Documents/com~apple~CloudDocs/tidegap");
    expect((await warningsFor("macos"))[0]).toContain("~/Library/Mobile Documents");
  });

  it("follows a symlink from outside into a guarded folder (real path)", async () => {
    const { symlinkSync } = await import("node:fs");
    const target = entryAt("Downloads/tidegap/dist/index.js");
    const link = join(home, "bin", "tidegap.js");
    mkdirSync(join(link, ".."), { recursive: true });
    symlinkSync(target, link);
    process.env.TIDEGAP_BINARY = link;
    expect((await warningsFor("macos"))[0]).toContain("~/Downloads");
  });

  it("compares real paths when the home folder is a symlink", async () => {
    const { realpathSync, symlinkSync } = await import("node:fs");
    const entry = entryAt("Documents/tidegap/dist/index.js");
    const linkedHome = join(realpathSync(tmpdir()), `tidegap-home-link-${process.pid}`);
    symlinkSync(home, linkedHome);
    try {
      process.argv[1] = entry;
      const { resolveLauncher } = await import("../src/commands/install.js");
      const warnings: string[] = [];
      resolveLauncher(undefined, warnings, "macos", linkedHome);
      expect(warnings.filter((w) => w.includes("macOS guards"))).toHaveLength(1);
    } finally {
      rmSync(linkedHome, { force: true });
    }
  });

  it("runInstall passes its platform and home, and the install still completes", async () => {
    process.argv[1] = entryAt("Documents/tidegap/dist/index.js");
    const r = await runInstall({ mode: "server", platform: "macos", home, dbPath: join(home, ".tidegap", "queue.sqlite"), dryRun: true });
    expect(r.plistContent).toContain("<key>ProgramArguments</key>");
    expect(r.nextSteps).toContain("a folder macOS guards");
  });

  it("does not warn on linux, nor for a path elsewhere", async () => {
    process.argv[1] = entryAt("Documents/tidegap/dist/index.js");
    expect(await warningsFor("linux")).toEqual([]);
    process.argv[1] = entryAt("opt/tidegap/dist/index.js");
    expect(await warningsFor("macos")).toEqual([]);
    process.argv[1] = entryAt("Documentsx/tidegap/dist/index.js");
    expect(await warningsFor("macos")).toEqual([]);
  });
});

/** A fake `pmset` / `launchctl` / `systemctl`: records calls, answers from `reply`. */
function fakeExec(reply: (cmd: string, args: string[]) => Partial<ExecResult> = () => ({})): {
  exec: PlatformExec;
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    exec: (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      return { status: 0, stdout: "", stderr: "", ...reply(cmd, args) };
    },
  };
}

/** launchctl that reports the agent as not loaded until it is bootstrapped. */
function launchd(opts: { loaded?: boolean; battery?: boolean; bootstrapFails?: string } = {}) {
  let loaded = opts.loaded ?? false;
  return fakeExec((cmd, args) => {
    if (cmd === "pmset") {
      return { stdout: opts.battery ? " -InternalBattery-0 (id=1)\t87%; charging" : "Now drawing from 'AC Power'" };
    }
    if (cmd === "launchctl" && args[0] === "print") return { status: loaded ? 0 : 113 };
    if (cmd === "launchctl" && args[0] === "bootout") {
      if (!loaded) return { status: 3, stderr: "Boot-out failed: 3: No such process" };
      loaded = false;
      return {};
    }
    if (cmd === "launchctl" && args[0] === "bootstrap") {
      if (opts.bootstrapFails) return { status: 5, stderr: opts.bootstrapFails };
      loaded = true;
      return {};
    }
    return {};
  });
}

describe("tidegap install: default mode and load", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tidegap-install-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const base = (extra: Partial<InstallOptions> = {}): InstallOptions => ({
    platform: "macos",
    launcher: LAUNCHER,
    home,
    dbPath: join(home, ".tidegap", "queue.db"),
    uid: 501,
    ...extra,
  });
  const plist = () => join(home, "Library", "LaunchAgents", "com.tidegap.tick.plist");

  it("picks --laptop on a Mac with a battery and says why", async () => {
    const { exec } = launchd({ battery: true });
    const r = await runInstall(base({ exec }));
    expect(r.mode).toBe("laptop");
    expect(r.nextSteps).toContain("Picked --laptop: this Mac has a battery.");
    expect(r.helperPath).not.toBe("");
  });

  it("picks --server on a desktop Mac", async () => {
    const { exec } = launchd({ battery: false });
    const r = await runInstall(base({ exec }));
    expect(r.mode).toBe("server");
    expect(r.nextSteps).toContain("Picked --server: this Mac has no battery.");
  });

  it("picks --server on Linux", async () => {
    const { exec, calls } = fakeExec((cmd, args) => (args[1] === "is-active" ? { status: 3 } : {}));
    const r = await runInstall(base({ platform: "linux", exec }));
    expect(r.mode).toBe("server");
    expect(r.nextSteps).toContain("Picked --server: this machine is not a Mac.");
    expect(calls).not.toContain("pmset -g batt");
  });

  it("an explicit flag skips the battery probe", async () => {
    const { exec, calls } = launchd({ battery: true });
    const r = await runInstall(base({ mode: "server", exec }));
    expect(r.mode).toBe("server");
    expect(r.nextSteps).not.toContain("Picked");
    expect(calls.some((c) => c.startsWith("pmset"))).toBe(false);
  });

  it("boots out then bootstraps into gui/<uid>, ignoring 'not loaded', and ends with status lines", async () => {
    const { exec, calls } = launchd();
    const r = await runInstall(base({ mode: "server", exec }));
    expect(r.exitCode).toBe(0);
    const boot = calls.filter((c) => c.startsWith("launchctl bootout") || c.startsWith("launchctl bootstrap"));
    expect(boot).toEqual(["launchctl bootout gui/501/com.tidegap.tick", `launchctl bootstrap gui/501 ${plist()}`]);
    expect(r.nextSteps).toContain("Loaded com.tidegap.tick");
    expect(r.nextSteps).not.toContain("launchctl load");
    // Loaded and never ticked: a fresh install is not a warning.
    expect(r.nextSteps).toContain("Daemon:     installed and loaded");
    expect(r.nextSteps).not.toContain("Tasks will not run");
    // The status lines come last before the agent block (R36).
    const status = r.nextSteps.slice(0, r.nextSteps.indexOf("Make your agent prefer Tidegap"));
    expect(status.trimEnd().split("\n").at(-1)).toMatch(/^Tasks will run\.$/);
  });

  it("leaves an agent loaded with a byte-identical plist alone", async () => {
    await runInstall(base({ mode: "server", load: false }));
    const { exec, calls } = launchd({ loaded: true });
    const r = await runInstall(base({ mode: "server", exec }));
    expect(calls.some((c) => c.includes("bootout"))).toBe(false);
    expect(r.load?.action).toBe("unchanged");
  });

  it("does not reload a changed plist while a task is running and prints the manual command", async () => {
    mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(plist(), "<old/>");
    mkdirSync(join(home, ".tidegap"), { recursive: true });
    const store = new TaskStore({ dbPath: join(home, ".tidegap", "queue.db") });
    store.upsert({ taskId: "t-run", status: "running", enqueuedAt: new Date().toISOString(), region: "DE" });
    store.close();
    const { exec, calls } = launchd({ loaded: true });
    const r = await runInstall(base({ mode: "server", exec }));
    expect(calls.some((c) => c.includes("bootout"))).toBe(false);
    expect(r.load?.action).toBe("deferred");
    expect(r.nextSteps).toContain(`launchctl bootout gui/501/com.tidegap.tick; launchctl bootstrap gui/501 ${plist()}`);
    // The plist on disk is now current, but launchd still runs the old one: the next install reloads.
    const store2 = new TaskStore({ dbPath: join(home, ".tidegap", "queue.db") });
    store2.upsert({ taskId: "t-run", status: "completed", enqueuedAt: new Date().toISOString(), region: "DE" });
    store2.close();
    const next = launchd({ loaded: true });
    const again = await runInstall(base({ mode: "server", exec: next.exec }));
    expect(again.load?.action).toBe("loaded");
    expect(next.calls.some((c) => c.startsWith("launchctl bootstrap"))).toBe(true);
    const third = launchd({ loaded: true });
    expect((await runInstall(base({ mode: "server", exec: third.exec }))).load?.action).toBe("unchanged");
  });

  it("does not reload a changed plist while a tick holds its lock, before it marks a task running", async () => {
    mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(plist(), "<old/>");
    mkdirSync(join(home, ".tidegap"), { recursive: true });
    writeFileSync(join(home, ".tidegap", "queue.db.tick.lock"), "");
    const { exec, calls } = launchd({ loaded: true });
    const r = await runInstall(base({ mode: "server", exec }));
    expect(calls.some((c) => c.includes("bootout"))).toBe(false);
    expect(r.load?.action).toBe("deferred");
  });

  it("no tick can start a run between the service manager's answer and the reload, and one can after it", async () => {
    mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(plist(), "<old/>");
    mkdirSync(join(home, ".tidegap"), { recursive: true });
    const dbPath = join(home, ".tidegap", "queue.db");
    new TaskStore({ dbPath }).close();
    // A tick that took a stale lock file: only the ledger can stop it.
    const tick = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false, lockedTick: { tick: { id: "tick-b", pid: 4242, started_at: new Date().toISOString() }, isRunning: () => true } });
    try {
      const { exec: answer, calls } = launchd({ loaded: true });
      const may: [string, boolean][] = [];
      const exec: typeof answer = (cmd, args) => {
        if (cmd === "launchctl") may.push([args[0]!, tick.takeWork()]);
        return answer(cmd, args);
      };
      expect((await runInstall(base({ mode: "server", exec }))).load?.action).toBe("loaded");
      expect(calls.some((c) => c.startsWith("launchctl bootout"))).toBe(true);
      expect(may.slice(0, 3)).toEqual([["print", false], ["bootout", false], ["bootstrap", false]]);
      expect(tick.takeWork()).toBe(true);
    } finally {
      tick.shutdown();
    }
  });

  it.each([
    ["the ledger cannot be read", (store: TaskStore) => store.setMeta("run_register", "{ cut"), "Tidegap cannot read its ledger"],
    ["another process has the right to start work", (store: TaskStore) => store.setMeta(WORK_OWNER_META_KEY, JSON.stringify({ id: "tick-b", pid: process.ppid, kind: "tick", beat: Date.now() })), "A tick is at work now."],
  ])("postpones the reload when %s", async (_name, set, why) => {
    mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(plist(), "<old/>");
    mkdirSync(join(home, ".tidegap"), { recursive: true });
    const store = new TaskStore({ dbPath: join(home, ".tidegap", "queue.db") });
    set(store);
    store.close();
    const { exec, calls } = launchd({ loaded: true });
    const r = await runInstall(base({ mode: "server", exec }));
    expect(calls.some((c) => c.includes("bootout"))).toBe(false);
    expect(r.load).toMatchObject({ action: "deferred", message: expect.stringContaining(why) });
  });

  it("one install at a time: a second one while the first waits on launchctl throws busy, writes nothing and calls nothing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { exec: inner, calls } = launchd();
    const slow: PlatformExec = async (cmd, args) => {
      if (args[0] === "bootstrap") await gate;
      return inner(cmd, args);
    };
    const first = runInstall(base({ mode: "server", exec: slow }));
    await new Promise((r) => setImmediate(r));
    const lock = join(home, ".tidegap", "install.lock");
    expect(existsSync(lock)).toBe(true);
    const second = launchd();
    await expect(runInstall(base({ mode: "server", exec: second.exec }))).rejects.toBeInstanceOf(InstallBusyError);
    expect(second.calls).toEqual([]);
    release();
    expect((await first).load?.action).toBe("loaded");
    expect(calls.filter((c) => c.startsWith("launchctl bootstrap"))).toHaveLength(1);
    expect(existsSync(lock)).toBe(false);
    // The unit went through a temp file and a rename: nothing half-written is left beside it.
    expect(readdirSync(join(home, "Library", "LaunchAgents"))).toEqual(["com.tidegap.tick.plist"]);
    expect(statSync(plist()).mode & 0o777).toBe(0o644);
  });

  it("another process's install lock refuses; a lock not touched for a minute was left by a dead installer and is taken over", async () => {
    mkdirSync(join(home, ".tidegap"), { recursive: true });
    const held = tryFileLock(join(home, ".tidegap", "install"))!;
    await expect(runInstall(base({ mode: "server", exec: launchd().exec }))).rejects.toThrow(/Another Tidegap install is running/);
    expect(existsSync(plist())).toBe(false);
    // The holder dies without releasing: its lock stays, untouched.
    const old = new Date(Date.now() - 61_000);
    utimesSync(join(home, ".tidegap", "install.lock"), old, old);
    expect((await runInstall(base({ mode: "server", exec: launchd().exec }))).load?.action).toBe("loaded");
    held.release();
  });

  it("the install lock holds the installer's pid and monotonic clock; a killed installer's lock is free at once", async () => {
    mkdirSync(join(home, ".tidegap"), { recursive: true });
    const path = join(home, ".tidegap", "install.lock");
    const held = tryFileLock(join(home, ".tidegap", "install"), 60_000, INSTALL_LOCK_STALENESS)!;
    expect(readFileSync(path, "utf8")).toMatch(new RegExp(`^${process.pid} \\d+\\n$`));
    held.release();
    // Killed (SIGKILL, Ctrl-C) a second ago: its pid is gone, its mtime is fresh.
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    writeFileSync(path, `${dead} ${monotonicNow()}\n`);
    expect((await runInstall(base({ mode: "server", exec: launchd().exec }))).load?.action).toBe("loaded");
    expect(existsSync(path)).toBe(false);
  });

  it("a live installer's lock stays held after a sleep or a clock change; its monotonic reading, not its mtime, ages it", async () => {
    mkdirSync(join(home, ".tidegap"), { recursive: true });
    const path = join(home, ".tidegap", "install.lock");
    const hourAgo = new Date(Date.now() - 3_600_000);
    // A live holder (this process) whose mtime looks an hour old: the wall clock moved, the holder did not stop.
    writeFileSync(path, `${process.pid} ${monotonicNow()}\n`);
    utimesSync(path, hourAgo, hourAgo);
    await expect(runInstall(base({ mode: "server", exec: launchd().exec }))).rejects.toBeInstanceOf(InstallBusyError);
    // Not touched for 61 s of monotonic time: the holder hangs; taken over.
    writeFileSync(path, `${process.pid} ${monotonicNow() - 61_000}\n`);
    expect((await runInstall(base({ mode: "server", exec: launchd().exec }))).load?.action).toBe("loaded");
    // A reading ahead of now was written before a restart: taken over.
    writeFileSync(path, `${process.pid} ${monotonicNow() + 600_000}\n`);
    expect((await runInstall(base({ mode: "server", exec: launchd().exec }))).load?.action).toBe("loaded");
  });

  it("a symlink at the install lock is judged as itself: a fresh one refuses at once, an old one is moved, its target untouched", async () => {
    mkdirSync(join(home, ".tidegap"), { recursive: true });
    const path = join(home, ".tidegap", "install.lock");
    symlinkSync(join(home, "missing"), path);
    // Before the fix a dangling link spun the open forever.
    await expect(runInstall(base({ mode: "server", exec: launchd().exec }))).rejects.toBeInstanceOf(InstallBusyError);
    const target = join(home, "kept");
    writeFileSync(target, "keep");
    rmSync(path);
    symlinkSync(target, path);
    const old = new Date(Date.now() - 61_000);
    lutimesSync(path, old, old);
    expect((await runInstall(base({ mode: "server", exec: launchd().exec }))).load?.action).toBe("loaded");
    expect(readFileSync(target, "utf8")).toBe("keep");
    expect(existsSync(path)).toBe(false);
  });

  it("a dry run takes no lock", async () => {
    mkdirSync(join(home, ".tidegap"), { recursive: true });
    const held = tryFileLock(join(home, ".tidegap", "install"))!;
    await expect(runInstall(base({ mode: "server", dryRun: true }))).resolves.toMatchObject({ load: null });
    held.release();
  });

  it("exits 1 with the launchctl error and the manual command when bootstrap fails", async () => {
    const { exec } = launchd({ bootstrapFails: "Bootstrap failed: 5: Input/output error" });
    const r = await runInstall(base({ mode: "server", exec }));
    expect(r.exitCode).toBe(1);
    expect(r.nextSteps).toContain("Bootstrap failed: 5: Input/output error");
    expect(r.nextSteps).toContain(`launchctl bootstrap gui/501 ${plist()}`);
  });

  it("--no-load writes the plist and runs no launchctl command", async () => {
    const { exec, calls } = launchd();
    const r = await runInstall(base({ mode: "server", load: false, exec }));
    expect(existsSync(plist())).toBe(true);
    expect(calls.filter((c) => c.startsWith("launchctl") && !c.startsWith("launchctl print"))).toEqual([]);
    expect(r.load).toBeNull();
    expect(r.nextSteps).toContain("Not loaded (--no-load)");
  });

  it("Linux runs daemon-reload then enable --now tidegap-tick.timer", async () => {
    const { exec, calls } = fakeExec((cmd, args) => (args[1] === "is-active" && calls.length < 2 ? { status: 3 } : {}));
    const r = await runInstall(base({ platform: "linux", mode: "server", exec }));
    expect(r.exitCode).toBe(0);
    const sys = calls.filter((c) => c.startsWith("systemctl") && !c.includes("is-active"));
    expect(sys).toEqual(["systemctl --user daemon-reload", "systemctl --user enable --now tidegap-tick.timer"]);
    expect(r.nextSteps).toContain("Enabled tidegap-tick.timer");
  });

  const CLAUDE_LINE = "Claude Code: the Tidegap plugin already does this; without it, tidegap jobs snippet --host claude prints the block for CLAUDE.md.";
  const MCP_LINE = "For an agent that uses the MCP server instead: tidegap jobs snippet prints the MCP variant.";
  const HOST_LINE = "For a host's own files: tidegap jobs snippet --host <generic|claude|opencode|codex|cursor|gemini> [--cli]";

  it("ends a real install with the agent block on macOS, Linux and the Windows fallback (R36)", async () => {
    const mac = await runInstall(base({ mode: "server", exec: launchd().exec }));
    const linux = await runInstall(base({ platform: "linux", mode: "server", exec: fakeExec(() => ({})).exec }));
    const windows = await runInstall(base({ platform: "windows", mode: "server" }));
    for (const r of [mac, linux, windows]) {
      expect(r.nextSteps, r.platform).toContain(
        `Make your agent prefer Tidegap over cron: add this to AGENTS.md (or GEMINI.md). The agent runs the tidegap CLI.\n\n${CLI_AGENTS_BLOCK}`,
      );
      expect(r.nextSteps, r.platform).toContain(CLAUDE_LINE);
      expect(r.nextSteps, r.platform).toContain(MCP_LINE);
      expect(r.nextSteps.trimEnd().endsWith(HOST_LINE), r.platform).toBe(true);
    }
  });

  it("prints no agent block on a dry run", async () => {
    for (const platform of ["macos", "linux", "windows"] as const) {
      const r = await runInstall(base({ platform, mode: "server", dryRun: true }));
      expect(r.nextSteps, platform).not.toContain("Make your agent prefer Tidegap");
      expect(r.nextSteps, platform).not.toContain("tidegap jobs snippet");
    }
  });
});
