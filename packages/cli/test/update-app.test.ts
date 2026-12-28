/**
 * `tidegap update --app` (updates plan U12, KTD10, KTD12): fakes for fetch,
 * exec (`ditto`, `xattr`, `plutil`, `ps`, `osascript`, `open`) and the
 * process table; a temp home with a fake bundle whose Info.plist is JSON the
 * fake `plutil` reads. No program runs, no signal is sent, no app is touched.
 */

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { APP_PROCESS_FILE, appSupportDir, defaultAppPath, runAppUpdate } from "../src/update/app.js";
import { MACOS_APP_ASSET, releaseUrl } from "../src/update/archive.js";
import { UPDATE_LOCK_FILE, UPDATE_RUN_FILE } from "../src/update/run-file.js";
import type { UpdateExec } from "../src/update/run.js";
import { words } from "../src/update/words.js";
import { runUpdateWorker } from "../src/update/worker.js";
import { fakeFetch, probeKill, quietHost, sha256, storedZip, tempWorld, type Reply } from "./update-archive-helpers.js";

const V = "0.37.0";
const OLD = "0.36.1";
const URL_APP = releaseUrl(V, MACOS_APP_ASSET)!;
const ZIP = storedZip(["Tidegap.app/", "Tidegap.app/Contents/", "Tidegap.app/Contents/Info.plist", "__MACOSX/Tidegap.app/._Info.plist"]);
const APP_PID = 4242;

const roots: string[] = [];
afterEach(() => {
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
  /** The opened app writes its process file with its version. */
  reports?: boolean;
  /** Paths `xattr -p com.apple.quarantine` finds the mark on, by suffix. */
  quarantine?: string[];
  unpackedVersion?: string;
  /** The opened app runs but writes no process file (needs reports: false). */
  runsSilently?: boolean;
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
  const exec: UpdateExec = async (cmd, args) => {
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
        return ok();
      }
      case "open": {
        if (o.reports === false && !o.runsSilently) return ok();
        const { pid, startedAt } = launch(args[0]!);
        if (o.reports ?? true) report(pid, startedAt, plist(join(args[0]!, "Contents", "Info.plist")).CFBundleShortVersionString!);
        return ok();
      }
    }
    return no(`unexpected ${cmd}`);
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
    sleep: async (ms: number) => {
      clock += ms;
    },
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
  };
  const installed = (path = bundle) => plist(join(path, "Contents", "Info.plist")).CFBundleShortVersionString;
  const leftovers = () => [...readdirSync(w.tidegapHome).filter((n) => n.startsWith(".update-")), ...readdirSync(join(w.home, "Applications")).filter((n) => n.startsWith("."))];
  const run = () => JSON.parse(readFileSync(join(w.tidegapHome, UPDATE_RUN_FILE), "utf8")) as Record<string, unknown>;
  const cmds = () => calls.map(([c]) => c);
  return { ...w, ctx, f, calls, cmds, out, err, bundle, procs, signals, installed, leftovers, run, writeBundle, elapsed: () => clock - Date.parse("2026-12-25T10:01:00Z") };
}

describe("tidegap update --app", () => {
  it("quits the running app, swaps the bundle, opens it and waits for the new version", async () => {
    const w = world({ running: true });
    expect(await runAppUpdate(w.ctx)).toBe(0);
    expect(w.installed()).toBe(V);
    expect(w.installed(`${w.bundle}.prev`)).toBe(OLD);
    expect(w.out).toEqual([words.appUpdated(V, w.bundle, `${w.bundle}.prev`, true)]);
    expect(w.out[0]).toContain("macOS may ask again for the app's permissions");
    expect(w.cmds()).toEqual(["plutil", "plutil", "xattr", "ditto", "xattr", "plutil", "plutil", "ps", "osascript", "open"]);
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

  it("scenario 5: a new app that does not report its version in 30 seconds: the backup goes back and opens", async () => {
    const w = world({ running: true, reports: false });
    w.writeBundle(`${w.bundle}.prev`, "0.35.0");
    expect(await runAppUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.appRestored(V, w.bundle, true)]);
    expect(w.elapsed()).toBeGreaterThanOrEqual(30_000);
    expect(w.installed()).toBe(OLD);
    expect(w.installed(`${w.bundle}.prev`)).toBe("0.35.0");
    expect(w.calls.filter(([c]) => c === "open")).toEqual([
      ["open", [w.bundle]],
      ["open", [w.bundle]],
    ]);
    expect(w.leftovers()).toEqual([]);
    expect(w.run()).toMatchObject({ state: "rolled_back" });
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
    expect(w.err).toEqual([words.appUnproven(V, w.bundle, `${w.bundle}.prev`)]);
    expect(w.installed()).toBe(V);
    expect(w.installed(`${w.bundle}.prev`)).toBe(OLD);
    expect(w.calls.filter(([c]) => c === "open")).toHaveLength(1);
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
