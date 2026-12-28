/**
 * `tidegap update --app` (updates plan KTD10, KTD12): the release's Mac app
 * archive of this CLI's version, checked against the SHA-256 this package
 * records, unpacked with `ditto -x -k`, and swapped in for the installed
 * bundle. macOS only.
 *
 * Where the app is and whether it runs come from the app's own process file
 * (`app-process.json` next to its client token, docs/spec/ui-client-api.md),
 * vetted by pid, start time and command line: a reused pid is not the app.
 * The worker asks the app to quit through its own quit (AppleScript, an
 * argv), waits for that pid to end, renames the bundle to a backup next to
 * it, moves the new bundle in and opens it, then waits for the new app to
 * write its new version to the process file. When it does not, the backup
 * goes back and opens again. No signal is ever sent and nothing is found by
 * name. With no process file (an older app, or the app is not running) the
 * bundle at `~/Applications/Tidegap.app` is replaced only while no process
 * runs from it; it is not opened. An installed app of this version, or a
 * newer one, ends the run before the download: nothing is fetched or quit.
 *
 * Every program it runs (`ditto`, `xattr`, `plutil`, `ps`, `osascript`,
 * `open`) goes through the update's `exec`, so a test runs none of them.
 */

import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";

import { fetchAndUnpack, hashFor, MACOS_APP_ASSET } from "./archive.js";
import { isNewerVersion } from "./cache.js";
import { startedAsRecorded } from "./process-probe.js";
import { lastLine, probe, QUICK_MS, resolveContext, withUpdateSession, type Resolved, type UpdateContext, type UpdateSession } from "./run.js";
import { words } from "./words.js";

export const APP_BUNDLE_ID = "com.tidegap.mac";
const APP_NAME = "Tidegap.app";
/** The app's process file, next to its client token. */
export const APP_PROCESS_FILE = "app-process.json";
export const appSupportDir = (home: string): string => join(home, "Library", "Application Support", "Tidegap");
/** Where the install docs and `install.sh` put the app. */
export const defaultAppPath = (home: string): string => join(home, "Applications", APP_NAME);

/** The app waits this long for its own quit, and the new app this long to report its version (KTD10, KTD12). */
export const QUIT_WAIT_MS = 10_000;
export const REPORT_WAIT_MS = 30_000;
const POLL_MS = 250;

/** What the app writes to {@link APP_PROCESS_FILE} when it starts. */
export interface AppProcess {
  pid: number;
  /** The process's start time (ISO 8601). */
  started_at: string;
  /** The running bundle's absolute path. */
  bundle_path: string;
  /** Its `CFBundleShortVersionString`. */
  version: string;
}

/** A bundle path the update may touch: absolute, normalized, no trailing `/` or line break, a folder named `*.app`. */
const bundlePathOk = (p: string): boolean => isAbsolute(p) && normalize(p) === p && !p.endsWith("/") && !/[\r\n\0]/.test(p) && basename(p).endsWith(".app");

/**
 * True when the update may replace `bundle`: a real folder (not a link) that
 * this user owns, in a folder this user can write. A bundle in
 * `/Applications` that root owns is refused before anything is downloaded.
 */
function userMayReplace(c: Resolved, bundle: string): boolean {
  try {
    const st = lstatSync(bundle);
    accessSync(dirname(bundle), constants.W_OK);
    return st.isDirectory() && st.uid === c.uid;
  } catch {
    return false;
  }
}

/** A remove whose failure changes no outcome: the next update removes what it left. */
function removeQuietly(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // A leftover in a folder the update owns; `prepareSwap` or the next temp folder deals with it.
  }
}

/** The app's process file, or undefined when it is missing or not its shape. */
export function readAppProcess(c: Resolved): AppProcess | undefined {
  try {
    const r = JSON.parse(c.readFile(join(appSupportDir(c.home), APP_PROCESS_FILE))) as Record<string, unknown>;
    const { pid, started_at, bundle_path, version } = r;
    if (!Number.isInteger(pid) || typeof started_at !== "string" || typeof bundle_path !== "string" || typeof version !== "string") return undefined;
    return bundlePathOk(bundle_path) ? { pid: pid as number, started_at, bundle_path, version } : undefined;
  } catch {
    return undefined;
  }
}

const executableIn = (bundle: string): string => `${bundle}/Contents/MacOS/`;

/** True while the recorded process is the app it names: alive, started when recorded, running that bundle's executable. */
export function appAlive(c: Resolved, rec: AppProcess): boolean {
  const p = probe(c);
  return startedAsRecorded(rec.pid, rec.started_at, p) && (p.args(rec.pid)?.startsWith(executableIn(rec.bundle_path)) ?? false);
}

/** The pids that run an executable of `bundle`, by path; undefined when `ps` cannot tell. */
async function pidsFrom(c: Resolved, bundle: string): Promise<number[] | undefined> {
  const r = await c.exec("ps", ["-axww", "-o", "pid=,args="], { timeoutMs: QUICK_MS });
  if (r.status !== 0) return undefined;
  const pids: number[] = [];
  for (const line of r.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m && m[2]!.startsWith(executableIn(bundle))) pids.push(Number(m[1]));
  }
  return pids;
}

/** One key of a bundle's Info.plist through `plutil`, or undefined. */
async function plistValue(c: Resolved, bundle: string, key: string): Promise<string | undefined> {
  const r = await c.exec("plutil", ["-extract", key, "raw", "-o", "-", join(bundle, "Contents", "Info.plist")], { timeoutMs: QUICK_MS });
  return r.status === 0 ? lastLine(r.stdout) || undefined : undefined;
}

/** True when `path` carries the quarantine attribute (`xattr -p`; never removed). */
async function quarantined(c: Resolved, path: string): Promise<boolean> {
  return (await c.exec("xattr", ["-p", "com.apple.quarantine", path], { timeoutMs: QUICK_MS })).status === 0;
}

/** Poll `done` every {@link POLL_MS} until it holds or `ms` passed; the count bounds the loop whatever the clock does. */
async function waitFor(c: Resolved, ms: number, done: () => boolean): Promise<boolean> {
  const sleep = c.sleep ?? ((t: number) => new Promise<void>((r) => setTimeout(r, t)));
  const deadline = c.now().getTime() + ms;
  for (let i = 0; i <= Math.ceil(ms / POLL_MS); i++) {
    if (done()) return true;
    if (c.now().getTime() >= deadline) break;
    await sleep(POLL_MS);
  }
  return done();
}

interface InstalledApp {
  bundle: string;
  recorded: AppProcess | undefined;
}

/** The installed app the update may replace, or the sentence of why there is none. */
async function installedApp(c: Resolved): Promise<InstalledApp | string> {
  const recorded = readAppProcess(c);
  const bundle = recorded?.bundle_path ?? defaultAppPath(c.home);
  if (!existsSync(join(bundle, "Contents", "Info.plist"))) return words.noApp(bundle, existsSync(join(`${bundle}.prev`, "Contents", "Info.plist")));
  if ((await plistValue(c, bundle, "CFBundleIdentifier")) !== APP_BUNDLE_ID) return words.notTheApp(bundle);
  return userMayReplace(c, bundle) ? { bundle, recorded } : words.appNotYours(bundle);
}

/**
 * The "Nothing to install" sentence when the bundle on disk is `version` or
 * newer, else undefined (also for a version that cannot be read). An older
 * app that still runs from it is named: only a quit and an open load the files.
 */
async function currentLine(c: Resolved, { bundle, recorded }: InstalledApp, version: string): Promise<string | undefined> {
  const found = await plistValue(c, bundle, "CFBundleShortVersionString");
  if (found === undefined || (found !== version && !isNewerVersion(found, version))) return undefined;
  const older = recorded && isNewerVersion(found, recorded.version) && appAlive(c, recorded) ? recorded.version : undefined;
  return words.appCurrent(found, bundle, version, older);
}

/** The page's question before it starts a worker of CLI `version`: {@link currentLine} of the installed app, or undefined. */
export async function appCurrentLine(c: Resolved, version: string): Promise<string | undefined> {
  if (c.platform !== "darwin") return undefined;
  const app = await installedApp(c);
  return typeof app === "string" ? undefined : currentLine(c, app, version);
}

/** `tidegap update --app`. Returns the exit code. */
export async function runAppUpdate(ctx: UpdateContext): Promise<number> {
  const c = resolveContext(ctx);
  if (c.platform !== "darwin") return c.err(words.appMacOnly), 1;
  const sha256 = hashFor(c, MACOS_APP_ASSET);
  if (!sha256) return c.err(words.noHashes(c.running)), 1;
  const app = await installedApp(c);
  if (typeof app === "string") return c.err(app), 1;

  return withUpdateSession(c, c.host.defaultDbPath(), async (s) => {
    const current = await currentLine(c, app, c.running);
    if (current) return c.out(current), 0;
    s.begin(c.running, "Mac app download");
    // Next to the Tidegap home's other state; the bundle moves next to the app before the swap.
    const tmp = mkdtempSync(join(c.tidegapHome, ".update-app-"));
    chmodSync(tmp, 0o700);
    try {
      return await install(c, s, { ...app, sha256, tmp });
    } finally {
      removeQuietly(tmp);
    }
  });
}

interface Plan extends InstalledApp {
  sha256: string;
  tmp: string;
}

async function install(c: Resolved, s: UpdateSession, { bundle, sha256, tmp, recorded }: Plan): Promise<number> {
  const what = "Mac app";
  const got = await fetchAndUnpack(c, {
    asset: MACOS_APP_ASSET,
    sha256,
    what,
    tmp,
    moves: APP_NAME,
    shape: (names) => (names.every((n) => n.startsWith(`${APP_NAME}/`) || n.startsWith("__MACOSX/")) && names.some((n) => n.startsWith(`${APP_NAME}/`)) ? undefined : `not one ${APP_NAME} at its top`),
    vetZip: async (zip) => ((await quarantined(c, zip)) ? words.quarantined(zip) : undefined),
  });
  if (typeof got === "string") return s.end("failed", got, 1);

  s.step("Mac app check");
  const fresh = join(got.tree, APP_NAME);
  if (await quarantined(c, fresh)) return s.end("failed", words.quarantined(fresh), 1);
  if ((await plistValue(c, fresh, "CFBundleIdentifier")) !== APP_BUNDLE_ID) return s.end("failed", words.archiveBad(what, `the bundle is not ${APP_BUNDLE_ID}`), 1);
  const found = await plistValue(c, fresh, "CFBundleShortVersionString");
  if (found !== c.running) return s.end("failed", words.wrongVersion(what, found ?? "(none)", c.running), 1);

  // Is the app running? Its own vetted record, and every process that runs the bundle's main executable
  // (a helper such as the Safari extension runs from the old files until its host starts it again).
  s.step("Mac app quit");
  const app = recorded && recorded.bundle_path === bundle && appAlive(c, recorded) ? recorded : undefined;
  const pids = await pidsFrom(c, bundle);
  if (!pids) return s.end("failed", words.appCannotTell(bundle), 1);
  if (pids.some((pid) => pid !== app?.pid)) return s.end("failed", words.appRunningUnrecorded(bundle), 1);
  // Everything that can refuse refuses while the app still runs: the new bundle moves next to the app first.
  const swap = prepareSwap(bundle, fresh);
  if (typeof swap === "string") return s.end("failed", swap, 1);
  if (app) {
    await c.exec("osascript", ["-e", "ignoring application responses", "-e", `tell application id "${APP_BUNDLE_ID}" to quit`, "-e", "end ignoring"], { timeoutMs: QUIT_WAIT_MS });
    if (!(await waitFor(c, QUIT_WAIT_MS, () => !appAlive(c, app)))) return swap.discard(), s.end("failed", words.appDidNotQuit(app.pid), 1);
  }

  s.step("Mac app swap");
  const stopped = swap.run(app !== undefined);
  if (stopped) {
    // The earlier app quit for the swap: it opens again where it is.
    if (app) await c.exec("open", [bundle], { timeoutMs: QUICK_MS });
    return s.end("failed", stopped, 1);
  }

  s.step("Mac app relaunch");
  const proven = app
    ? (await c.exec("open", [bundle], { timeoutMs: QUICK_MS }),
      await waitFor(c, REPORT_WAIT_MS, () => {
        const rec = readAppProcess(c);
        return rec !== undefined && rec.pid !== app.pid && rec.bundle_path === bundle && rec.version === c.running && appAlive(c, rec);
      }))
    : (await plistValue(c, bundle, "CFBundleShortVersionString")) === c.running;
  if (!proven) {
    // A bundle that a process runs from is never removed: the new app may run and only not have reported.
    const still = app ? await pidsFrom(c, bundle) : [];
    if (still === undefined || still.length > 0) return s.end("failed", words.appUnproven(c.running, bundle, `${bundle}.prev`), 1);
    const back = swap.undo();
    if (back) return s.end("failed", back, 1);
    if (app) await c.exec("open", [bundle], { timeoutMs: QUICK_MS });
    return s.end("rolled_back", words.appRestored(c.running, bundle, app !== undefined), 1);
  }
  swap.settle();
  return s.end("done", words.appUpdated(c.running, bundle, `${bundle}.prev`, app !== undefined), 0);
}

interface Swap {
  /** Remove the staged bundle: nothing else moved. */
  discard: () => void;
  /** `<app>.prev -> .<app>.older`, `<app> -> <app>.prev`, the staged bundle -> `<app>`; undefined, or the sentence of a swap that stopped (the earlier bundle in place again, and open again when `reopens`). */
  run: (reopens: boolean) => string | undefined;
  /** Put the earlier bundle back; undefined, or the sentence when that failed too. */
  undo: () => string | undefined;
  /** Remove the backup before the earlier bundle: the new bundle is proven. A failure leaves it for the next update. */
  settle: () => void;
}

/**
 * Move the new bundle next to the app (`.<app>.update`), so a second disk or
 * a folder the user cannot write stops the update before the app quits.
 * A `.<app>.older` left by an update that stopped is the backup before the
 * backup: it becomes the backup when there is none, else it goes. Returns
 * the swap, or the sentence of the step that failed (nothing replaced).
 */
function prepareSwap(bundle: string, fresh: string): Swap | string {
  const dir = dirname(bundle);
  const name = basename(bundle);
  const stage = join(dir, `.${name}.update`);
  const prev = `${bundle}.prev`;
  const older = join(dir, `.${name}.older`);
  try {
    if (existsSync(older)) {
      if (existsSync(prev)) rmSync(older, { recursive: true, force: true });
      else renameSync(older, prev);
    }
    rmSync(stage, { recursive: true, force: true });
    renameSync(fresh, stage);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    return words.appStageFailed(err.code === "EXDEV" ? "the Tidegap home and the app are on two disks" : err.message, dir);
  }
  const moved: [string, string][] = [];
  const move = (from: string, to: string) => {
    renameSync(from, to);
    moved.push([from, to]);
  };
  const undo = (): string | undefined => {
    for (const [from, to] of moved.splice(0).reverse()) {
      try {
        // The new bundle goes; every other move is renamed back.
        if (from === stage) rmSync(to, { recursive: true, force: true });
        else renameSync(to, from);
      } catch (e) {
        return words.appSwapBroken((e as Error).message, bundle, existsSync(prev) ? prev : older);
      }
    }
    removeQuietly(stage);
    return undefined;
  };
  const run = (reopens: boolean): string | undefined => {
    try {
      if (existsSync(prev)) move(prev, older);
      move(bundle, prev);
      move(stage, bundle);
      return undefined;
    } catch (e) {
      return undo() ?? words.appSwapFailed((e as Error).message, bundle, reopens);
    }
  };
  return { discard: () => removeQuietly(stage), run, undo, settle: () => removeQuietly(older) };
}
