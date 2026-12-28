/**
 * `tidegap update --app` (updates plan U12, KTD10, KTD12): fakes for fetch,
 * exec (`ditto`, `xattr`, `plutil`, `ps`, `osascript`, `open`) and the
 * process table; a temp home with a fake bundle whose Info.plist is JSON the
 * fake `plutil` reads. No program runs, no signal is sent, no app is touched.
 */

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { APP_PROCESS_FILE, appSupportDir, defaultAppPath, runAppUpdate } from "../src/update/app.js";
import { MACOS_APP_ASSET, releaseUrl } from "../src/update/archive.js";
import { readUpdateRun, updateLockHeld, UPDATE_LOCK_FILE, UPDATE_RUN_FILE } from "../src/update/run-file.js";
import type { UpdateExec } from "../src/update/run.js";
import { words } from "../src/update/words.js";
import { runUpdateWorker } from "../src/update/worker.js";
import { fakeFetch, probeKill, quietHost, sha256, storedZip, tempWorld, type Reply } from "./update-archive-helpers.js";

const V = "0.37.0";
const OLD = "0.36.1";
const URL_APP = releaseUrl(V, MACOS_APP_ASSET)!;
const ZIP = storedZip(["Tidegap.app/", "Tidegap.app/Contents/", "Tidegap.app/Contents/Info.plist", "__MACOSX/Tidegap.app/._Info.plist"]);
const APP_PID = 4242;
/** What `open` prints when LaunchServices matched an app whose process ended. */
const NOT_FOUND = (app: string) =>
  `The application ${app} cannot be opened for an unexpected reason, error=Error Domain=NSOSStatusErrorDomain Code=-600 "procNotFound: no eligible process with specified descriptor" UserInfo={_LSLine=392, _LSFunction=_LSAnnotateAndSendAppleEventWithOptions}`;
const REFUSED = NOT_FOUND("~/Applications/Tidegap.app").replace(/ UserInfo=.*/, "");

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

interface Opts {
  platform?: NodeJS.Platform;
  table?: Record<string, Reply>;
  recorded?: boolean;
  /** The app runs and wrote its process file. */
  running?: boolean;
  /** The installed app's version; default {@link OLD}. */
  appVersion?: string;
  /** The app runs from the bundle but wrote no process file (an older app). */
  runningUnrecorded?: boolean;
  /** The app quits when asked. */
  quits?: boolean;
  /** The opened app writes its process file with its version; false: it ends at once (unless {@link runsSilently}). */
  reports?: boolean;
  /** Paths `xattr -p com.apple.quarantine` finds the mark on, by suffix. */
  quarantine?: string[];
  unpackedVersion?: string;
  /** The opened app runs but writes no process file (needs reports: false). */
  runsSilently?: boolean;
  /** The opened app writes its process file this long after it started. */
  reportsAfterMs?: number;
  /** macOS still lists the app that quit for this long: `open` finds it instead of starting the bundle, and fails. */
  listedMs?: number;
  /** `open` runs into its time limit; nothing runs yet. */
  openHangs?: boolean;
  /** The swap stops: the staged bundle is gone when the app quits. */
  stageLost?: boolean;
  /** Extra entries the fake unpack makes inside the unpacked folder. */
  unpackExtra?: (dest: string) => void;
  /** The user id the update runs as (the fake bundle belongs to this test's user). */
  uid?: number;
}

function world(o: Opts = {}) {
  const w = tempWorld("u-app-", o.recorded === false ? {} : { [MACOS_APP_ASSET]: ZIP });
  roots.push(w.root);
  let clock = Date.parse("2026-12-25T10:00:00Z");
  const now = () => new Date(clock);
  const procs = new Map<number, { startedAt: string; args: string }>();
  const signals: [number, string][] = [];
  const bundle = defaultAppPath(w.home);
  const pidFile = join(appSupportDir(w.home), APP_PROCESS_FILE);
  const writeBundle = (path: string, version: string) => {
    mkdirSync(join(path, "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(path, "Contents", "Info.plist"), JSON.stringify({ CFBundleIdentifier: "com.tidegap.mac", CFBundleShortVersionString: version }));
    writeFileSync(join(path, "Contents", "MacOS", "Tidegap"), version);
  };
  let nextPid = APP_PID;
  let quitAt = -Infinity;
  const timers: [number, () => void][] = [];
  const launch = (from: string) => {
    const pid = nextPid++;
    const startedAt = now().toISOString();
    procs.set(pid, { startedAt, args: `${from}/Contents/MacOS/Tidegap` });
    return { pid, startedAt };
  };
  const report = (pid: number, startedAt: string, version: string) => {
    mkdirSync(appSupportDir(w.home), { recursive: true });
    writeFileSync(pidFile, JSON.stringify({ pid, started_at: startedAt, bundle_path: bundle, version }));
  };
  const appVersion = o.appVersion ?? OLD;
  writeBundle(bundle, appVersion);
  if (o.running) {
    const { pid, startedAt } = launch(bundle);
    report(pid, startedAt, appVersion);
  }
  if (o.runningUnrecorded) launch(bundle);
  clock += 60_000;

  const f = fakeFetch(o.table ?? { [URL_APP]: { status: 200, body: ZIP } });
  const calls: [string, string[]][] = [];
  const plist = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
  const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
  const no = (stderr = "") => ({ status: 1, stdout: "", stderr });
  const exec: UpdateExec = async (cmd, args, opts) => {
    calls.push([cmd, args]);
    switch (cmd) {
      case "ditto": {
        writeBundle(join(args[3]!, "Tidegap.app"), o.unpackedVersion ?? V);
        o.unpackExtra?.(args[3]!);
        return ok();
      }
      case "plutil": {
        try {
          const v = plist(args[5]!)[args[1]!];
          return v === undefined ? no("no value") : ok(`${v}\n`);
        } catch {
          return no("no file");
        }
      }
      case "xattr":
        return (o.quarantine ?? []).some((s) => args[2]!.endsWith(s)) ? ok("0081;...") : no("No such xattr");
      case "ps":
        return ok([...procs].map(([pid, p]) => `${pid} ${p.args}`).join("\n"));
      case "osascript": {
        if (o.quits ?? true) for (const [pid, p] of procs) if (p.args.startsWith(`${bundle}/`)) procs.delete(pid);
        quitAt = clock;
        if (o.stageLost) rmSync(join(w.home, "Applications", ".Tidegap.app.update"), { recursive: true });
        return ok();
      }
      case "open": {
        if (clock < quitAt + (o.listedMs ?? 0)) return no(NOT_FOUND(args[0]!));
        if (o.openHangs) {
          tick(opts!.timeoutMs!);
          return { status: null, stdout: "", stderr: "" };
        }
        if (o.reports === false && !o.runsSilently) return ok();
        const { pid, startedAt } = launch(args[0]!);
        const { CFBundleShortVersionString: version } = plist(join(args[0]!, "Contents", "Info.plist"));
        if (o.reports ?? true) timers.push([clock + (o.reportsAfterMs ?? 0), () => report(pid, startedAt, version!)]);
        tick(0);
        return ok();
      }
    }
    return no(`unexpected ${cmd}`);
  };
  const tick = (ms: number) => {
    clock += ms;
    if (vi.isFakeTimers()) vi.advanceTimersByTime(ms);
    for (const [at, fire] of timers.splice(0)) at <= clock ? fire() : timers.push([at, fire]);
  };
  const out: string[] = [];
  const err: string[] = [];
  const ctx = {
    running: V,
    platform: o.platform ?? ("darwin" as const),
    home: w.home,
    tidegapHome: w.tidegapHome,
    env: {},
    exec,
    fetchAsset: f.fetch,
    cliManifest: w.manifest,
    host: quietHost(w.tidegapHome, procs),
    kill: probeKill(procs, signals),
    ...(o.uid !== undefined ? { uid: o.uid } : {}),
    now,
    sleep: async (ms: number) => tick(ms),
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
  };
  const installed = (path = bundle) => plist(join(path, "Contents", "Info.plist")).CFBundleShortVersionString;
  const leftovers = () => [...readdirSync(w.tidegapHome).filter((n) => n.startsWith(".update-")), ...readdirSync(join(w.home, "Applications")).filter((n) => n.startsWith("."))];
  const run = () => JSON.parse(readFileSync(join(w.tidegapHome, UPDATE_RUN_FILE), "utf8")) as Record<string, unknown>;
  const cmds = () => calls.map(([c]) => c);
  const opens = () => cmds().filter((c) => c === "open").length;
  return { ...w, ctx, f, calls, cmds, opens, out, err, bundle, procs, signals, installed, leftovers, run, writeBundle, tick, elapsed: () => clock - Date.parse("2026-12-25T10:01:00Z") };
}

/** Answers one program in place of the world's fake; `next` runs the fake. */
function around(w: ReturnType<typeof world>, program: string, answer: (next: () => ReturnType<UpdateExec>, ...a: [string[], Parameters<UpdateExec>[2]]) => Awaited<ReturnType<UpdateExec>> | ReturnType<UpdateExec>): void {
  const { exec } = w.ctx;
  w.ctx.exec = async (cmd, args, opts) => (cmd === program ? answer(() => exec(cmd, args, opts), args, opts) : exec(cmd, args, opts));
}

describe("tidegap update --app", () => {
  it("quits the running app, swaps the bundle, opens it and waits for the new version", async () => {
    const w = world({ running: true });
    expect(await runAppUpdate(w.ctx)).toBe(0);
    expect(w.installed()).toBe(V);
    expect(w.installed(`${w.bundle}.prev`)).toBe(OLD);
    expect(w.out).toEqual([words.appUpdated(V, w.bundle, `${w.bundle}.prev`, true)]);
    expect(w.out[0]).toContain("macOS may ask again for the app's permissions");
    expect(w.cmds()).toEqual(["plutil", "plutil", "xattr", "ditto", "xattr", "plutil", "plutil", "ps", "osascript", "ps", "open"]);
    const osa = w.calls.find(([c]) => c === "osascript")![1];
    expect(osa).toEqual(["-e", "ignoring application responses", "-e", 'tell application id "com.tidegap.mac" to quit', "-e", "end ignoring"]);
    expect(w.calls.find(([c]) => c === "open")![1]).toEqual([w.bundle]);
    expect(w.calls.find(([c]) => c === "ditto")![1].slice(0, 2)).toEqual(["-x", "-k"]);
    expect(w.signals).toEqual([]);
    expect(w.leftovers()).toEqual([]);
    expect(w.run()).toMatchObject({ state: "done", target: V });
  });

  it("removes the backup before the earlier app only after the new app reported", async () => {
    const w = world({ running: true });
    w.writeBundle(`${w.bundle}.prev`, "0.35.0");
    expect(await runAppUpdate(w.ctx)).toBe(0);
    expect(w.installed(`${w.bundle}.prev`)).toBe(OLD);
    expect(w.leftovers()).toEqual([]);
  });

  it("replaces a bundle that does not run without a quit and without an open", async () => {
    const w = world();
    expect(await runAppUpdate(w.ctx)).toBe(0);
    expect(w.installed()).toBe(V);
    expect(w.cmds()).not.toContain("osascript");
    expect(w.cmds()).not.toContain("open");
    expect(w.out).toEqual([words.appUpdated(V, w.bundle, `${w.bundle}.prev`, false)]);
  });

  it.each([
    ["this CLI's version", V, "the CLI is 0.37.0. Nothing to install."],
    ["newer than this CLI", "0.38.0", "the CLI is 0.37.0, an older version. Nothing to install."],
  ])("an installed app that is %s: nothing is fetched, quit or renamed, and the backup stays", async (_name, version, end) => {
    const w = world({ running: true, appVersion: version });
    w.writeBundle(`${w.bundle}.prev`, OLD);
    const inodes = () => [w.bundle, `${w.bundle}.prev`].map((p) => statSync(p).ino);
    const before = inodes();
    expect(await runAppUpdate(w.ctx)).toBe(0);
    expect(w.out).toEqual([`Mac app ${version} is installed at ${w.bundle}; ${end}`]);
    expect(w.err).toEqual([]);
    expect(w.f.urls).toEqual([]);
    expect(w.cmds()).toEqual(["plutil", "plutil"]);
    expect(inodes()).toEqual(before);
    expect(w.installed(`${w.bundle}.prev`)).toBe(OLD);
    expect(w.procs.has(APP_PID)).toBe(true);
    expect(w.leftovers()).toEqual([]);
    // As a plain update with nothing newer: no run file from a terminal, and the lock is free.
    expect(existsSync(join(w.tidegapHome, UPDATE_RUN_FILE))).toBe(false);
    expect(existsSync(join(w.tidegapHome, UPDATE_LOCK_FILE))).toBe(false);
  });

  it("a current bundle that an older app still runs from: the sentence says to quit and open it", async () => {
    const w = world({ running: true });
    w.writeBundle(w.bundle, V);
    expect(await runAppUpdate(w.ctx)).toBe(0);
    expect(w.out).toEqual([words.appCurrent(V, w.bundle, V, OLD)]);
    expect(w.out[0]).toContain(`The app that runs is still ${OLD}: quit it from its menu, then open it again.`);
    expect(w.f.urls).toEqual([]);
    expect(w.cmds()).toEqual(["plutil", "plutil"]);
    expect(w.procs.has(APP_PID)).toBe(true);
  });

  it.each<[string, Opts, (w: ReturnType<typeof world>) => void]>([
    ["the recorded app ended", { running: true }, (w) => w.procs.delete(APP_PID)],
    ["its pid went to a later process of the bundle", { running: true }, (w) => w.procs.set(APP_PID, { startedAt: "2026-12-25T10:00:30.000Z", args: `${w.bundle}/Contents/MacOS/Tidegap` })],
    ["its pid went to another program", { running: true }, (w) => w.procs.set(APP_PID, { startedAt: "2026-12-25T10:00:00.000Z", args: "/usr/bin/other" })],
    ["an app runs that recorded no process", { runningUnrecorded: true }, () => {}],
    ["no app runs", {}, () => {}],
  ])("a current bundle, and %s: the sentence names no running version", async (_name, opts, change) => {
    const w = world(opts);
    w.writeBundle(w.bundle, V);
    change(w);
    expect(await runAppUpdate(w.ctx)).toBe(0);
    expect(w.out).toEqual([words.appCurrent(V, w.bundle, V, undefined)]);
    expect(w.f.urls).toEqual([]);
  });

  it("the app became current after the page started the worker: the run ends done with the same sentence", async () => {
    const w = world({ running: true, appVersion: V });
    const started = "2026-12-25T10:00:30.000Z";
    writeFileSync(join(w.tidegapHome, UPDATE_RUN_FILE), JSON.stringify({ state: "running", target: "", step: "starting", line: words.pageStarting, started_at: started, ended_at: null, worker: { pid: process.pid, at: started } }));
    expect(await runUpdateWorker(w.ctx, "app")).toBe(0);
    expect(w.run()).toEqual({ state: "done", target: "", step: "starting", line: words.appCurrent(V, w.bundle, V, undefined), started_at: started, ended_at: "2026-12-25T10:01:00.000Z" });
    expect(w.f.urls).toEqual([]);
    expect(w.cmds()).toEqual(["plutil", "plutil"]);
  });

  it.each([
    ["no version", undefined],
    ["an empty version", ""],
    ["a version that is not semver", "dev"],
    ["a four-part version", "0.37.0.1"],
    ["a prerelease of this version", "0.37.0-rc.1"],
    ["a build suffix on this version", "0.37.0+5"],
  ])("an installed app with %s: the update goes on", async (_name, version) => {
    const w = world();
    writeFileSync(join(w.bundle, "Contents", "Info.plist"), JSON.stringify({ CFBundleIdentifier: "com.tidegap.mac", CFBundleShortVersionString: version }));
    expect(await runAppUpdate(w.ctx)).toBe(0);
    expect(w.installed()).toBe(V);
    expect(w.f.urls).toEqual([URL_APP]);
  });

  it("scenario 1: a hash mismatch replaces nothing and quits nothing", async () => {
    const w = world({ running: true, table: { [URL_APP]: { status: 200, body: storedZip(["Tidegap.app/", "Tidegap.app/evil"]) } } });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.hashMismatch("Mac app")]);
    expect(w.installed()).toBe(OLD);
    expect(existsSync(`${w.bundle}.prev`)).toBe(false);
    expect(w.cmds()).not.toContain("ditto");
    expect(w.cmds()).not.toContain("osascript");
    expect(w.leftovers()).toEqual([]);
    expect(w.run()).toMatchObject({ state: "failed" });
  });

  it("scenario 2: an archive not attached yet (404) says so and replaces nothing", async () => {
    const w = world({ running: true, table: {} });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.notAttached("Mac app", V)]);
    expect(w.installed()).toBe(OLD);
    expect(w.cmds()).not.toContain("osascript");
    expect(w.leftovers()).toEqual([]);
  });

  it("scenario 3: an app that does not quit in 10 seconds stops the update; nothing is replaced", async () => {
    const w = world({ running: true, quits: false });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.appDidNotQuit(APP_PID)]);
    expect(w.elapsed()).toBeGreaterThanOrEqual(10_000);
    expect(w.installed()).toBe(OLD);
    expect(existsSync(`${w.bundle}.prev`)).toBe(false);
    expect(w.cmds()).not.toContain("open");
    expect(w.signals).toEqual([]);
    expect(w.procs.has(APP_PID)).toBe(true);
    expect(w.leftovers()).toEqual([]);
  });

  it("scenario 4: a quarantine attribute on the download stops the update with the reason", async () => {
    const w = world({ running: true, quarantine: [MACOS_APP_ASSET] });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err[0]).toContain("com.apple.quarantine");
    expect(w.err[0]).toContain("Nothing was replaced");
    expect(w.installed()).toBe(OLD);
    expect(w.calls.filter(([c]) => c === "xattr").every(([, a]) => a[0] === "-p")).toBe(true);
    expect(w.cmds()).not.toContain("osascript");
  });

  it("scenario 4: a quarantine attribute on the unpacked bundle stops it too", async () => {
    const w = world({ running: true, quarantine: ["unpacked/Tidegap.app"] });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err[0]).toContain("unpacked/Tidegap.app");
    expect(w.err[0]).toContain("com.apple.quarantine");
    expect(w.installed()).toBe(OLD);
  });

  it("macOS still lists the app that just quit: open fails, the update asks again and the new app starts", async () => {
    const w = world({ running: true, listedMs: 200 });
    expect(await runAppUpdate(w.ctx)).toBe(0);
    expect(w.opens()).toBe(2);
    expect(w.installed()).toBe(V);
    expect(w.out).toEqual([words.appUpdated(V, w.bundle, `${w.bundle}.prev`, true)]);
    expect(w.elapsed()).toBeLessThan(1_000);
    expect(w.run()).toMatchObject({ state: "done" });
  });

  it("an open that macOS keeps refusing: the earlier app goes back, and the sentence gives macOS's reason", async () => {
    const w = world({ running: true, listedMs: 16_000 });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.appRestored(V, w.bundle, words.appRefused(REFUSED), words.againOpen)]);
    expect(w.err[0]).toContain(`did not start (${REFUSED})`);
    expect(w.err[0]).toContain(", and it is open again.");
    // The wait for a report never began: the time is the asking again (once more for the earlier app).
    expect(w.elapsed()).toBeLessThan(17_000);
    expect(w.installed()).toBe(OLD);
    expect(w.run()).toMatchObject({ state: "rolled_back" });
  });

  it("open is refused but a process runs from the new bundle (the user opened it): the bundle stays", async () => {
    const w = world({ running: true, listedMs: Infinity });
    const sleep = w.ctx.sleep;
    w.ctx.sleep = async (ms) => {
      await sleep(ms);
      if (w.opens() === 2) w.procs.set(9000, { startedAt: "2026-12-25T10:01:01.000Z", args: `${w.bundle}/Contents/MacOS/Tidegap` });
    };
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.appUnproven(V, w.bundle, `${w.bundle}.prev`, words.appSilent)]);
    expect(w.installed()).toBe(V);
  });

  it("the earlier app does not open either: the sentence does not say that it is open", async () => {
    const w = world({ running: true, listedMs: Infinity });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.appRestored(V, w.bundle, words.appRefused(REFUSED), words.againRefused(REFUSED))]);
    expect(w.err[0]).toContain(", but macOS did not open it (");
    expect(w.installed()).toBe(OLD);
  });

  it("a start that takes 45 seconds, then reports: no restore, and one sentence while it waits", async () => {
    vi.useFakeTimers();
    const w = world({ running: true, reportsAfterMs: 45_000 });
    expect(await runAppUpdate(w.ctx)).toBe(0);
    expect(w.elapsed()).toBeGreaterThanOrEqual(45_000);
    expect(w.opens()).toBe(1);
    expect(w.installed()).toBe(V);
    expect(w.out).toEqual([words.appSlow(V), words.appUpdated(V, w.bundle, `${w.bundle}.prev`, true)]);
  });

  it("scenario 5: nothing runs from the new bundle after 30 seconds: the backup goes back and opens", async () => {
    const w = world({ running: true, reports: false });
    w.writeBundle(`${w.bundle}.prev`, "0.35.0");
    expect(await runAppUpdate(w.ctx)).toBe(1);
    // The earlier app ends at once too (`open` still exits 0): the sentence does not say that it is open.
    expect(w.err).toEqual([words.appRestored(V, w.bundle, words.appStopped, words.againStopped)]);
    expect(w.procs.size).toBe(0);
    expect(w.elapsed()).toBeGreaterThanOrEqual(35_000);
    expect(w.elapsed()).toBeLessThan(36_000);
    expect(w.installed()).toBe(OLD);
    expect(w.installed(`${w.bundle}.prev`)).toBe("0.35.0");
    expect(w.calls.filter(([c]) => c === "open")).toEqual([
      ["open", [w.bundle]],
      ["open", [w.bundle]],
    ]);
    expect(w.leftovers()).toEqual([]);
    expect(w.run()).toMatchObject({ state: "rolled_back" });
  });

  it("an open that hit its time limit may still start the app: nothing is moved back under it", async () => {
    const w = world({ running: true, openHangs: true });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.appUnproven(V, w.bundle, `${w.bundle}.prev`, words.appSilent)]);
    expect(w.opens()).toBe(1);
    expect(w.elapsed()).toBe(90_000);
    expect(w.installed()).toBe(V);
    expect(w.installed(`${w.bundle}.prev`)).toBe(OLD);
  });

  it("each open is slow and refused: the whole wait still ends at 90 seconds", async () => {
    const w = world({ running: true });
    around(w, "open", (_next, _args, opts) => {
      const limit = opts!.timeoutMs!;
      w.tick(Math.min(20_000, limit));
      return { status: limit < 20_000 ? null : 1, stdout: "", stderr: "busy" };
    });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.appUnproven(V, w.bundle, `${w.bundle}.prev`, words.appSilent)]);
    expect(w.elapsed()).toBe(90_000);
  });

  it("the open of the earlier app hits its time limit: the sentence says that Tidegap could not tell", async () => {
    const w = world({ running: true });
    around(w, "open", (_next, _args, opts) => {
      if (w.installed() === V) return { status: 1, stdout: "", stderr: "no" };
      w.tick(opts!.timeoutMs!);
      return { status: null, stdout: "", stderr: "" };
    });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.appRestored(V, w.bundle, words.appRefused("no"), words.againUnknown)]);
    expect(w.elapsed()).toBe(15_750 + 30_000);
    expect(w.installed()).toBe(OLD);
  });

  it.each<[string, (w: { bundle: string; home: string }) => string, string]>([
    ["with a line break, control characters, error internals and home paths", (w) => `The application ${w.bundle}\n\u001b[31mfailed\u0007 UserInfo={\n  path=${w.home}/private\n}\n`, "The application ~/Applications/Tidegap.app [31mfailed"],
    ["of 5,000 characters", () => "x".repeat(5_000), "x".repeat(300)],
    ["that is empty", () => "", "exit 1"],
  ])("a reason of macOS %s is one clean, short line in the sentence", async (_name, stderr, reason) => {
    const w = world({ running: true });
    around(w, "open", () => ({ status: 1, stdout: "", stderr: stderr(w) }));
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.appRestored(V, w.bundle, words.appRefused(reason), words.againRefused(reason))]);
  });

  it("the old app runs on, but a lookup of its pid fails: nothing is replaced under it", async () => {
    const w = world({ running: true, quits: false });
    const { args } = w.ctx.host;
    w.ctx.host.args = (pid) => (w.cmds().includes("osascript") ? undefined : args(pid));
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.appDidNotQuit(APP_PID)]);
    expect(w.installed()).toBe(OLD);
    expect(w.leftovers()).toEqual([]);
  });

  it("ps does not answer after the quit: nothing is replaced, and the earlier app opens again", async () => {
    const w = world({ running: true });
    around(w, "ps", (next) => (w.cmds().includes("osascript") && w.opens() === 0 ? { status: null, stdout: "", stderr: "" } : next()));
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.appQuitUnknown(w.bundle, words.againOpen)]);
    expect(w.installed()).toBe(OLD);
    expect(w.procs.size).toBe(1);
    expect(w.leftovers()).toEqual([]);
  });

  it.each<[string, (w: ReturnType<typeof world>, scans: number) => boolean, (w: ReturnType<typeof world>) => string, string]>([
    ["once, after macOS refused the new app: the earlier app goes back, with macOS's reason", (w, scans) => w.installed() === V && scans === 1, (w) => words.appRestored(V, w.bundle, words.appRefused("no"), words.againOpen), OLD],
    ["from the swap on: both bundles stay where they are", (w) => w.installed() === V, (w) => words.appUnproven(V, w.bundle, `${w.bundle}.prev`, words.appSilent), V],
    ["after the earlier app was opened: the sentence says that Tidegap could not tell", (w) => w.installed() === OLD && w.opens() > 0, (w) => words.appRestored(V, w.bundle, words.appRefused("no"), words.againUnknown), OLD],
  ])("ps does not answer %s", async (_name, fails, sentence, at) => {
    const w = world({ running: true });
    around(w, "open", (next) => (w.installed() === V ? { status: 1, stdout: "", stderr: "no" } : next()));
    let scans = 0;
    around(w, "ps", (next) => (fails(w, w.installed() === V ? ++scans : 0) ? { status: null, stdout: "", stderr: "" } : next()));
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([sentence(w)]);
    expect(w.installed()).toBe(at);
    expect(existsSync(`${w.bundle}.prev`)).toBe(at === V);
    if (at === V) expect(w.installed(`${w.bundle}.prev`)).toBe(OLD);
    expect(w.leftovers()).toEqual([]);
  });

  it("an app that runs from a folder with a non-ASCII name is found: nothing is replaced under it", async () => {
    const w = world();
    const bundle = join(w.home, "Dépôt", "Tidegap.app").normalize("NFC");
    w.writeBundle(bundle, OLD);
    const startedAt = "2026-12-25T10:00:00.000Z";
    mkdirSync(appSupportDir(w.home), { recursive: true });
    writeFileSync(join(appSupportDir(w.home), APP_PROCESS_FILE), JSON.stringify({ pid: APP_PID, started_at: startedAt, bundle_path: bundle, version: OLD }));
    // What ps prints with no UTF-8 locale, as under launchd; the vetting of one pid reads this too.
    const args = `${bundle}/Contents/MacOS/Tidegap`;
    const escaped = args.replaceAll("é", "M-CM-)").replaceAll("ô", "M-CM-4");
    w.procs.set(APP_PID, { startedAt, args: escaped });
    around(w, "ps", (_next, _args, opts) => ({ status: 0, stdout: `${APP_PID} ${opts?.env?.LC_ALL === "en_US.UTF-8" ? args.normalize("NFD") : escaped}\n`, stderr: "" }));
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.appRunningUnrecorded(bundle)]);
    expect(w.installed(bundle)).toBe(OLD);
    expect(existsSync(`${bundle}.prev`)).toBe(false);
  });

  it("the app was opened again between the quit and the swap: nothing is replaced under it", async () => {
    const w = world({ running: true });
    around(w, "osascript", async (next) => {
      const r = await next();
      w.procs.set(9000, { startedAt: "2026-12-25T10:01:00.000Z", args: `${w.bundle}/Contents/MacOS/Tidegap` });
      return r;
    });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.appCameBack(w.bundle)]);
    expect(w.installed()).toBe(OLD);
    expect(w.opens()).toBe(0);
    expect(w.leftovers()).toEqual([]);
  });

  it.each([
    ["nothing runs from it: the earlier app goes back, and nothing is opened", false],
    ["the user opened it: the new bundle stays", true],
  ])("the version of a bundle that did not run cannot be read after the swap, and %s", async (_name, opened) => {
    const w = world();
    around(w, "plutil", (next, args) => {
      if (!existsSync(`${w.bundle}.prev`) || !args[5]!.startsWith(`${w.bundle}/`)) return next();
      if (opened) w.procs.set(9000, { startedAt: "2026-12-25T10:01:00.000Z", args: `${w.bundle}/Contents/MacOS/Tidegap` });
      return { status: 1, stdout: "", stderr: "" };
    });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([opened ? words.appUnproven(V, w.bundle, `${w.bundle}.prev`, words.appUnread) : words.appRestored(V, w.bundle, words.appUnread, "")]);
    expect(w.installed()).toBe(opened ? V : OLD);
    expect(w.opens()).toBe(0);
  });

  it("the backup before the earlier app cannot go back: the earlier app is in place and opens", async () => {
    const w = world({ running: true });
    w.writeBundle(`${w.bundle}.prev`, "0.35.0");
    around(w, "open", (next) => {
      if (w.installed() === OLD) return next();
      rmSync(join(w.home, "Applications", ".Tidegap.app.older"), { recursive: true, force: true });
      return { status: 1, stdout: "", stderr: "no" };
    });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.appRestored(V, w.bundle, words.appRefused("no"), words.againOpen)]);
    expect(w.installed()).toBe(OLD);
    expect(w.procs.size).toBe(1);
  });

  it("the new bundle cannot move away: the earlier app stays at the backup, and the sentence names it", async () => {
    const w = world({ running: true });
    around(w, "open", () => {
      w.writeBundle(join(w.home, "Applications", ".Tidegap.app.update"), "0.0.0");
      return { status: 1, stdout: "", stderr: "no" };
    });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err[0]).toMatch(/the earlier app did not go back\. It is at .*Tidegap\.app\.prev\. Move .* to the Trash if it is there, rename /);
    expect(w.installed(`${w.bundle}.prev`)).toBe(OLD);
    expect(w.run()).toMatchObject({ state: "failed" });
  });

  it("a start of 80 seconds: the page reads a live run all the time, so a second click is refused", async () => {
    vi.useFakeTimers();
    const w = world({ running: true, reportsAfterMs: 80_000 });
    const states = new Set<string | undefined>();
    const { sleep } = w.ctx;
    w.ctx.sleep = async (ms) => {
      await sleep(ms);
      states.add(updateLockHeld(w.tidegapHome) ? readUpdateRun(w.tidegapHome)?.state : "free");
    };
    expect(await runAppUpdate(w.ctx)).toBe(0);
    expect(w.elapsed()).toBeGreaterThanOrEqual(80_000);
    expect([...states]).toEqual(["running"]);
  });

  it("a swap that stops opens the earlier app again, also while macOS still lists it", async () => {
    const w = world({ running: true, stageLost: true, listedMs: 200 });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err[0]).toMatch(/^The swap of the Mac app stopped \(ENOENT.*holds the earlier app, and it is open again\./);
    expect(w.opens()).toBe(2);
    expect(w.installed()).toBe(OLD);
    expect(w.leftovers()).toEqual([]);
  });

  it("scenario 6: the app quits while the worker runs, and the worker finishes the update", async () => {
    const w = world({ running: true });
    expect(await runUpdateWorker(w.ctx, "app")).toBe(0);
    expect(w.procs.has(APP_PID)).toBe(false);
    expect(w.installed()).toBe(V);
    expect(w.run()).toMatchObject({ state: "done", target: V });
  });

  it("a leftover .Tidegap.app.older next to a backup goes; the update goes on", async () => {
    const w = world({ running: true });
    const older = join(w.home, "Applications", ".Tidegap.app.older");
    w.writeBundle(older, "0.34.0");
    w.writeBundle(`${w.bundle}.prev`, "0.35.0");
    expect(await runAppUpdate(w.ctx)).toBe(0);
    expect(w.installed()).toBe(V);
    expect(w.installed(`${w.bundle}.prev`)).toBe(OLD);
    expect(w.leftovers()).toEqual([]);
  });

  it("a leftover .Tidegap.app.older with no backup becomes the backup again", async () => {
    const w = world({ running: true, reports: false });
    const older = join(w.home, "Applications", ".Tidegap.app.older");
    w.writeBundle(older, "0.35.0");
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.installed()).toBe(OLD);
    expect(w.installed(`${w.bundle}.prev`)).toBe("0.35.0");
    expect(w.leftovers()).toEqual([]);
  });

  it("no bundle but a backup an earlier update left: the sentence names the rename; nothing is fetched", async () => {
    const w = world();
    rmSync(w.bundle, { recursive: true });
    w.writeBundle(`${w.bundle}.prev`, OLD);
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.noApp(w.bundle, true)]);
    expect(w.f.urls).toEqual([]);
  });

  it("a bundle this user does not own is refused before the download and before the quit", async () => {
    const w = world({ running: true, uid: 12_345 });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.appNotYours(w.bundle)]);
    expect(w.f.urls).toEqual([]);
    expect(w.cmds()).not.toContain("osascript");
    expect(w.installed()).toBe(OLD);
  });

  it("a process file that names another app's bundle: refused by its bundle id; nothing quit or replaced", async () => {
    const w = world({ running: true });
    const other = join(w.root, "Other", "Safari.app");
    mkdirSync(join(other, "Contents"), { recursive: true });
    writeFileSync(join(other, "Contents", "Info.plist"), JSON.stringify({ CFBundleIdentifier: "com.apple.Safari", CFBundleShortVersionString: "18.0" }));
    const pidFile = join(appSupportDir(w.home), APP_PROCESS_FILE);
    writeFileSync(pidFile, JSON.stringify({ ...JSON.parse(readFileSync(pidFile, "utf8")), bundle_path: other }));
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.notTheApp(other)]);
    expect(w.f.urls).toEqual([]);
    expect(w.cmds()).not.toContain("osascript");
  });

  it.each([
    ["a relative path", () => "Applications/Tidegap.app"],
    ["a path with ..", (bundle: string) => bundle.replace("/Applications/", "/x/../Applications/")],
    ["a path that is not an .app", (bundle: string) => join(bundle, "..")],
    ["a trailing slash", (bundle: string) => `${bundle}/`],
    ["a newline", (bundle: string) => `${bundle}\n.app`],
  ])("a process file with %s counts as no file", async (_name, path) => {
    const w = world({ runningUnrecorded: true });
    mkdirSync(appSupportDir(w.home), { recursive: true });
    writeFileSync(join(appSupportDir(w.home), APP_PROCESS_FILE), JSON.stringify({ pid: APP_PID, started_at: "2026-12-25T10:00:00.000Z", bundle_path: path(w.bundle), version: OLD }));
    expect(await runAppUpdate(w.ctx)).toBe(1);
    // The default bundle, which runs with no vetted record: nothing is quit.
    expect(w.err).toEqual([words.appRunningUnrecorded(w.bundle)]);
    expect(w.cmds()).not.toContain("osascript");
  });

  it("a new app that runs but does not report stays in place: no bundle a process runs from is removed", async () => {
    const w = world({ running: true, reports: false, runsSilently: true });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.appUnproven(V, w.bundle, `${w.bundle}.prev`, words.appSilent)]);
    expect(w.elapsed()).toBeGreaterThanOrEqual(90_000);
    expect(w.installed()).toBe(V);
    expect(w.installed(`${w.bundle}.prev`)).toBe(OLD);
    expect(w.opens()).toBe(1);
    expect(w.run()).toMatchObject({ state: "failed" });
  });

  // A folder mode stops a non-root user only; Windows has no such mode.
  const modesHold = process.platform !== "win32" && process.getuid?.() !== 0;

  it.runIf(modesHold)("a stage that cannot move next to the app stops the update before the quit; the app runs on", async () => {
    const apps = (w: { home: string }) => join(w.home, "Applications");
    const w = world({ running: true, unpackExtra: () => chmodSync(apps(w), 0o555) });
    try {
      expect(await runAppUpdate(w.ctx)).toBe(1);
    } finally {
      chmodSync(apps(w), 0o755);
    }
    expect(w.err).toHaveLength(1);
    expect(w.err[0]).toMatch(/^Tidegap could not move the new app into .*Nothing was replaced, and the app was not quit\.$/);
    expect(w.cmds()).not.toContain("osascript");
    expect(w.procs.has(APP_PID)).toBe(true);
    expect(w.installed()).toBe(OLD);
    expect(w.leftovers()).toEqual([]);
    expect(w.run()).toMatchObject({ state: "failed" });
  });

  it.runIf(modesHold)("a backup before the earlier app that cannot be removed leaves the update done; the next update meets it", async () => {
    const w = world({ running: true });
    const prev = `${w.bundle}.prev`;
    w.writeBundle(prev, "0.35.0");
    mkdirSync(join(prev, "locked"));
    writeFileSync(join(prev, "locked", "f"), "");
    chmodSync(join(prev, "locked"), 0o555);
    const older = join(w.home, "Applications", ".Tidegap.app.older");
    try {
      expect(await runAppUpdate(w.ctx)).toBe(0);
    } finally {
      chmodSync(join(older, "locked"), 0o755);
    }
    expect(w.out).toEqual([words.appUpdated(V, w.bundle, prev, true)]);
    expect(w.run()).toMatchObject({ state: "done" });
    expect(w.installed()).toBe(V);
    expect(w.installed(prev)).toBe(OLD);
    expect(w.leftovers()).toEqual([".Tidegap.app.older"]);
  });

  it("an app that does not quit leaves no staged bundle next to it", async () => {
    const w = world({ running: true, quits: false });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(readdirSync(join(w.home, "Applications"))).toEqual(["Tidegap.app"]);
  });

  it("a link in the bundle that leaves it (to the unpack folder, or through another link) replaces nothing", async () => {
    for (const make of [
      (dest: string) => symlinkSync("..", join(dest, "Tidegap.app", "up")),
      // Inside as written (Contents/../L/.. is the bundle), outside as resolved: L is the bundle, its parent is not.
      (dest: string) => {
        symlinkSync(".", join(dest, "Tidegap.app", "L"));
        symlinkSync("../L/..", join(dest, "Tidegap.app", "Contents", "X"));
      },
      (dest: string) => symlinkSync("missing", join(dest, "Tidegap.app", "dangling")),
    ]) {
      const w = world({ running: true, unpackExtra: make });
      expect(await runAppUpdate(w.ctx)).toBe(1);
      expect(w.err[0]).toContain("a link that points out of the archive");
      expect(w.cmds()).not.toContain("osascript");
      expect(w.installed()).toBe(OLD);
    }
  });

  it("an app that runs from the bundle with no process file stops the update; nothing is quit or replaced", async () => {
    const w = world({ runningUnrecorded: true });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.appRunningUnrecorded(w.bundle)]);
    expect(w.cmds()).not.toContain("osascript");
    expect(w.installed()).toBe(OLD);
  });

  it("a process file whose pid was reused (another start time) is not the app", async () => {
    const w = world({ running: true });
    w.procs.set(APP_PID, { startedAt: "2026-12-25T09:30:00.000Z", args: `${w.bundle}/Contents/MacOS/Tidegap` });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.appRunningUnrecorded(w.bundle)]);
    expect(w.cmds()).not.toContain("osascript");
  });

  it("a CLI with no tidegap.assets says so; nothing is fetched or replaced", async () => {
    const w = world({ running: true, recorded: false });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.noHashes(V)]);
    expect(w.f.urls).toEqual([]);
    expect(w.calls).toEqual([]);
  });

  it("a wrong version in the archive replaces nothing", async () => {
    const w = world({ running: true, unpackedVersion: "0.36.9" });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.wrongVersion("Mac app", "0.36.9", V)]);
    expect(w.cmds()).not.toContain("osascript");
    expect(w.installed()).toBe(OLD);
  });

  it("an entry outside Tidegap.app replaces nothing and unpacks nothing", async () => {
    const zip = storedZip(["Tidegap.app/", "../Tidegap.app/x"]);
    const w = world({ table: { [URL_APP]: { status: 200, body: zip } } });
    writeFileSync(w.manifest, JSON.stringify({ tidegap: { assets: { [MACOS_APP_ASSET]: { sha256: sha256(zip) } } } }));
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err[0]).toContain("an entry outside its folder");
    expect(w.cmds()).not.toContain("ditto");
    expect(w.installed()).toBe(OLD);
  });

  it("--app on a platform other than macOS says so and does nothing", async () => {
    const w = world({ platform: "linux" });
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.appMacOnly]);
    expect(w.calls).toEqual([]);
    expect(w.f.urls).toEqual([]);
  });
});
