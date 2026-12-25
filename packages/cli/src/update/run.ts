/**
 * `tidegap update` and `tidegap update --check` (KTD5, KTD6, KTD9). The
 * update targets the copy the services run. npm and pnpm global copies
 * install under the update lock, the tick lock and the busy test, with a
 * packed backup, a staging install checked by `npm audit signatures`, a
 * self-test with the service's `node` and a rollback from the backup with
 * no network. Every other kind prints its step and spawns nothing.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";

import { holderStaleness, tryFileLock, writeFileAtomic, type FileLock } from "../atomic-file.js";
import { underTest } from "../env.js";
import type { ExecResult } from "../platform/index.js";
import { checkForUpdateWhenStale, isNewerVersion, readUpdateCache, updateCachePath, type UpdateRun } from "./cache.js";
import type { RegistryFetch } from "./check.js";
import type { UpdateHost } from "./host.js";
import { installKindOf, npmGlobalRoot, npmRootFromBinLink, pnpmGlobalDir, type InstallKind, type InstallKindRoots } from "./install-kind.js";
import { dispatcherLauncher, readServiceLaunch, type ServiceLaunch } from "./service-copy.js";
import { restartListener, stopDispatcher, vetDispatcher, type ProcessProbe } from "./services.js";
import { updateCheckOff } from "./settings.js";
import { stepFor, words } from "./words.js";

/** The progress of the update, in the Tidegap home; the page reads it (KTD4). */
export const UPDATE_RUN_FILE = "update-run.json";
/** `update.lock` in the Tidegap home, with the `install.lock` rules: the holder's pid and clock, touched while held. */
export const UPDATE_LOCK_FILE = "update";
const UPDATE_LOCK_STALE_MS = 60_000;
const UPDATE_LOCK_TOUCH_MS = 5_000;
/** As the tick touches its own lock (`commands/tick.ts`). */
const TICK_LOCK_TOUCH_MS = 10_000;

const CLI = "@tidegap/cli";
const CORE = "@tidegap/core";
const MCP = "@tidegap/mcp";
/** A registry answer or a short npm command. */
export const QUICK_MS = 120_000;
/** An install of the CLI and its dependencies. */
export const INSTALL_MS = 15 * 60_000;
/** One run of the new copy in the self-test. */
const SELF_TEST_MS = 60_000;

export interface ExecOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs?: number;
}

/** Runs a program with no shell; `status` null = it could not run. */
export type UpdateExec = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

/** The real exec: no shell, a time limit, SIGKILL at the limit. Under a test runner it never spawns. */
export const defaultUpdateExec: UpdateExec = (cmd, args, opts = {}) => {
  if (underTest()) return Promise.resolve({ status: null, stdout: "", stderr: "not run under a test runner" });
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { env: opts.env, cwd: opts.cwd, timeout: opts.timeoutMs ?? QUICK_MS, killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024, encoding: "utf8", windowsHide: true },
      (err, stdout, stderr) => {
        if (!err) return resolve({ status: 0, stdout, stderr });
        const code = (err as { code?: unknown }).code;
        resolve({ status: typeof code === "number" ? code : null, stdout: stdout ?? "", stderr: stderr || err.message });
      },
    );
  });
};

export interface UpdateContext {
  /** The version this process runs. */
  running: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** The env file with the check's off keys; `null` reads none. Default: `~/.config/tidegap/env`. */
  envFile?: string | null;
  /** The user's home. */
  home?: string;
  /** The Tidegap home (`~/.tidegap`). */
  tidegapHome: string;
  uid?: number;
  /** `process.argv[1]`. */
  argv1?: string;
  /** `process.execPath`. */
  execPath?: string;
  exec?: UpdateExec;
  fetch?: RegistryFetch;
  now?: () => Date;
  out?: (line: string) => void;
  err?: (line: string) => void;
  host: UpdateHost;
  /** Signal 0 is the probe. */
  kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
  exists?: (path: string) => boolean;
  readFile?: (path: string) => string;
  realpath?: (path: string) => string;
  /** Where the staging folder and the self-test home are made. */
  tmpDir?: string;
  /** Default: the tick unit's launcher on disk. */
  readService?: () => ServiceLaunch | undefined;
  /** The runtime folder's update (`runtime-swap.ts`; the command sets it). Default: print the manual step, exit 0. */
  updateRuntime?: (copy: Copy, ctx: Resolved, db: string) => Promise<number>;
}

/** One copy of the CLI: its kind, its entry script (real path) and the `node` that runs it. */
export interface Copy {
  kind: InstallKind;
  path: string;
  node: string;
}

/** The context with every default filled. */
export type Resolved = Required<Omit<UpdateContext, "fetch" | "envFile" | "updateRuntime">> &
  Pick<UpdateContext, "fetch" | "envFile" | "updateRuntime">;

/** Fill every default of the context. */
export function resolveContext(ctx: UpdateContext): Resolved {
  const realpath = ctx.realpath ?? realpathSync;
  return {
    platform: process.platform,
    env: process.env,
    home: homedir(),
    uid: process.getuid?.() ?? 0,
    argv1: process.argv[1] ?? "",
    execPath: process.execPath,
    exec: defaultUpdateExec,
    now: () => new Date(),
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    kill: (pid, signal) => process.kill(pid, signal),
    exists: existsSync,
    readFile: (path) => readFileSync(path, "utf8"),
    tmpDir: tmpdir(),
    readService: () => readServiceLaunch({ ...(ctx.platform ? { platform: ctx.platform } : {}), ...(ctx.home ? { home: ctx.home } : {}) }),
    ...ctx,
    realpath,
  };
}

export const realOr = (c: Resolved, p: string): string => {
  try {
    return c.realpath(p);
  } catch {
    return p;
  }
};

/** True when `path` is `parent` or lies under it. */
function inside(path: string, parent: string): boolean {
  const rel = relative(parent, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** The last non-empty line of a command's output (a version manager may print a warning first). */
export const lastLine = (text: string): string => text.trim().split(/\r?\n/).pop()?.trim() ?? "";
/** npm's error lines that say nothing about the cause: the code, the errno, the log path, an empty line. */
const NPM_NOISE = /^npm (?:error|ERR!)(?:\s*$| code | errno | A complete log of this run)/;
/** npm's first error line that names the cause, or undefined. */
const npmCause = (text: string): string | undefined =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => /^npm (?:error|ERR!) /.test(line) && !NPM_NOISE.test(line));
/** One line of why a command failed. */
export const why = (r: ExecResult): string =>
  npmCause(r.stderr) ?? (lastLine(r.stderr) || lastLine(r.stdout) || (r.status === null ? "did not run" : `exit ${r.status}`));

/**
 * Why `npm audit signatures` did not pass, or undefined when it did: exit 0
 * and the "verified registry signatures" line. An npm older than 8.13 has no
 * `signatures` subcommand and runs a plain `npm audit`, which can exit 0.
 */
export function auditFailure(r: ExecResult): string | undefined {
  if (r.status !== 0) return why(r);
  return /verified registry signatures?/.test(r.stdout) ? undefined : "npm printed no verified registry signatures; npm 8.13 or newer checks them";
}

/** The package folder of `@tidegap/cli` in a script's path (`.../node_modules/@tidegap/cli`), or undefined. */
export function cliPackageRoot(path: string): string | undefined {
  const norm = path.replace(/\\/g, "/");
  const marker = "/node_modules/@tidegap/cli/";
  const at = norm.lastIndexOf(marker);
  return at === -1 ? undefined : path.slice(0, at + marker.length - 1);
}

/** The `version` of the package.json in `dir`, or undefined. */
export function versionIn(c: Resolved, dir: string): string | undefined {
  try {
    const v = (JSON.parse(c.readFile(join(dir, "package.json"))) as { version?: unknown }).version;
    return typeof v === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** How to run the `npm` next to a `node`: `[node, npm-cli.js]`, or undefined when there is none. */
export function npmNextTo(c: Resolved, node: string): string[] | undefined {
  const cli =
    c.platform === "win32" ? join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js") : realOr(c, join(dirname(node), "npm"));
  return isAbsolute(node) && c.exists(node) && c.exists(cli) ? [node, cli] : undefined;
}

/**
 * The provider and Tidegap keys a package manager never needs: the keys the
 * CLI reads (`env.ts`, `claude-code.ts`) and the usual key and secret names.
 * A deny list, not an allow list: an `.npmrc` may read any variable (a
 * registry token as `${NPM_TOKEN}`), and npm reads its settings, the proxy
 * and the CA file from the environment. Install scripts of third-party
 * packages run with this environment, so these keys stay out.
 */
const NOT_FOR_TOOLS =
  /^(TIDEGAP_|ANTHROPIC_|OPENAI_|GEMINI_|CLAUDE_CODE_|TELEGRAM_|WATTTIME_|ENTSOE_|ELECTRICITY_MAPS_|EIA_)|_API_KEY$|_SECRET(_ACCESS)?(_KEY)?$|_PASSWORD$/;

/** The environment of a package manager run: the user's without the provider and Tidegap keys, with the service's `node` first on PATH. */
export const toolEnv = (c: Resolved, node: string): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(c.env).filter(([k]) => !NOT_FOR_TOOLS.test(k))),
  PATH: `${dirname(node)}${delimiter}${c.env.PATH ?? ""}`,
});

/** The folders the path rule places a copy by, for a copy run by `node`. */
function rootsFor(c: Resolved, node: string, linkRoot: string | undefined): InstallKindRoots {
  const npmRoots = [realOr(c, npmGlobalRoot(c.env, node, c.platform)), ...(linkRoot ? [realOr(c, linkRoot)] : [])];
  return { tidegapHome: realOr(c, c.tidegapHome), npmGlobalRoot: npmRoots, pnpmGlobalDir: realOr(c, pnpmGlobalDir(c.env, c.home, c.platform)), exists: c.exists };
}

/**
 * The kind of the copy at `path` run by `node`. A path in npm's global shape
 * that the path rule cannot place (a `node` whose prefix is not npm's, as
 * Homebrew's `Cellar`) asks `npm prefix -g` of the `npm` next to that `node`.
 */
async function kindOf(c: Resolved, path: string, node: string, linkRoot?: string): Promise<InstallKind> {
  const roots = rootsFor(c, node, linkRoot);
  const kind = installKindOf(path, roots);
  if (kind !== "unknown" || !cliPackageRoot(path)) return kind;
  const npm = npmNextTo(c, node);
  if (!npm) return kind;
  const r = await c.exec(npm[0]!, [...npm.slice(1), "prefix", "-g"], { env: toolEnv(c, node), timeoutMs: QUICK_MS });
  const prefix = r.status === 0 ? lastLine(r.stdout) : "";
  if (!isAbsolute(prefix)) return kind;
  const root = c.platform === "win32" ? join(prefix, "node_modules") : join(prefix, "lib", "node_modules");
  return installKindOf(path, { ...roots, npmGlobalRoot: [realOr(c, root)] });
}

/** The probes the dispatcher's vetting reads. */
const probe = (c: Resolved): ProcessProbe => ({
  alive: (pid) => {
    try {
      c.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  startedAt: c.host.startedAt,
  args: c.host.args,
});

/**
 * The running copy and the copy the services run: the tick unit's launcher,
 * else a vetted page-started dispatcher's. Undefined service = no service.
 */
export async function serviceCopies(c: Resolved): Promise<{ running: Copy; service: Copy | undefined; db: string }> {
  const runPath = c.argv1 ? realOr(c, c.argv1) : "";
  const running: Copy = { kind: await kindOf(c, runPath, c.execPath, npmRootFromBinLink(c.argv1)), path: runPath, node: c.execPath };
  const launch = c.readService();
  const db = launch?.db ?? c.host.defaultDbPath();
  let launcher: { node: string | undefined; script: string } | undefined = launch;
  if (!launcher) {
    const record = c.host.dispatcher(db);
    const args = record ? c.host.args(record.pid) : undefined;
    const tokens = record && args && vetDispatcher(record, db, probe(c)) ? dispatcherLauncher(args, c.exists) : undefined;
    if (tokens) launcher = { node: tokens.length === 2 ? tokens[0] : undefined, script: realOr(c, tokens[tokens.length - 1]!) };
  }
  if (!launcher) return { running, service: undefined, db };
  const node = launcher.node ?? c.execPath;
  // A `node` link (Homebrew's `bin/node`) and its real file are one `node`.
  if (launcher.script === running.path && realOr(c, node) === realOr(c, running.node)) return { running, service: running, db };
  return { running, service: { kind: await kindOf(c, launcher.script, node), path: launcher.script, node }, db };
}

/** The off switches' inputs: the environment and the env file. */
const checkInputs = (c: Resolved) => ({ env: c.env, ...(c.envFile !== undefined ? { envFile: c.envFile } : {}) });

/** Ask the registry now, even on a fresh cache; the off switches and the lock still hold. */
const forcedCheck = (c: Resolved) =>
  checkForUpdateWhenStale({ ...checkInputs(c), force: true, cachePath: updateCachePath(c.tidegapHome), now: c.now, ...(c.fetch ? { fetch: c.fetch } : {}) });

/** `tidegap update --check`: ask the registry now, write the cache, print the answer. */
export async function runUpdateCheck(ctx: UpdateContext): Promise<number> {
  const c = resolveContext(ctx);
  const outcome = await forcedCheck(c);
  const cache = readUpdateCache(updateCachePath(c.tidegapHome));
  if (outcome === "off") return c.out(words.checkOff), 0;
  if (outcome === "busy") return c.err(words.checkBusy), 1;
  if (outcome !== "checked" || !cache?.latest) return c.err(words.checkFailed(cache?.error ?? "network")), 1;
  const runPath = c.argv1 ? realOr(c, c.argv1) : "";
  const kind = installKindOf(runPath, rootsFor(c, c.execPath, npmRootFromBinLink(c.argv1)));
  c.out(isNewerVersion(cache.latest, c.running) ? words.newer(cache.latest, c.running, stepFor(kind)) : words.current(c.running));
  return 0;
}

/** `tidegap update`. Returns the exit code. */
export async function runUpdate(ctx: UpdateContext): Promise<number> {
  const c = resolveContext(ctx);
  const { running, service, db } = await serviceCopies(c);
  const target = service ?? running;
  const differ = service !== undefined && service !== running;
  if (differ) c.out(words.copies(words.copyLine(running.kind, running.path), words.copyLine(service.kind, service.path)));

  if (target.kind === "runtime") return (c.updateRuntime ?? printRuntime)(target, c, db);
  if (target.kind !== "npm-global" && target.kind !== "pnpm-global") {
    if (differ) return c.err(words.serviceRefused(words.copyLine(target.kind, target.path), stepFor(target.kind))), 1;
    c.out(target.kind === "npx" ? words.npx : target.kind === "source" ? words.source(target.path) : words.unknown(target.path || "(no path)"));
    for (const hint of words.hints) c.out(hint);
    return 0;
  }
  return installGlobal(c, target, db, service !== undefined);
}

/** The runtime folder without its update code: the manual step. */
async function printRuntime(copy: Copy, c: Resolved): Promise<number> {
  c.out(words.runtime(copy.path));
  for (const hint of words.hints) c.out(hint);
  return 0;
}

/** How to run the package manager of a global kind. */
interface Tool {
  npm: string[];
  env: NodeJS.ProcessEnv;
  /** `npm install -g` or `pnpm add -g`, before the specs. */
  install: (specs: string[], offline: boolean) => [string, string[]];
  /** The global `node_modules` the CLI lives in. */
  root: string;
  /** npm's `--prefix` of that folder (npm only). */
  prefixArgs: string[];
}

/** `--prefix <prefix>` of npm's global folder `root` (`<prefix>/lib/node_modules`; on Windows `<prefix>/node_modules`), else nothing. */
export function globalPrefixArgs(platform: NodeJS.Platform, root: string): string[] {
  const parts = root.replace(/\\/g, "/").split("/");
  const shape = platform === "win32" ? ["node_modules"] : ["lib", "node_modules"];
  const tail = parts.slice(-shape.length);
  if (parts.length <= shape.length || tail.join("/") !== shape.join("/")) return [];
  return ["--prefix", platform === "win32" ? dirname(root) : dirname(dirname(root))];
}

async function toolFor(c: Resolved, copy: Copy, pkgRoot: string): Promise<Tool | string> {
  const npm = npmNextTo(c, copy.node);
  if (!npm) return words.noNpm(copy.node);
  const env = toolEnv(c, copy.node);
  if (copy.kind === "npm-global") {
    const root = dirname(dirname(pkgRoot));
    // The copy's own prefix: an npm started by npx sets npm_config_prefix to the prefix of the npx's node.
    const prefixArgs = globalPrefixArgs(c.platform, root);
    return {
      npm,
      env,
      install: (specs, offline) => [npm[0]!, [...npm.slice(1), "install", "-g", ...prefixArgs, "--no-audit", "--no-fund", ...(offline ? ["--offline"] : []), ...specs]],
      root,
      prefixArgs,
    };
  }
  const r = await c.exec("pnpm", ["root", "-g"], { env, timeoutMs: QUICK_MS });
  const root = r.status === 0 ? lastLine(r.stdout) : "";
  if (!isAbsolute(root)) return words.noPnpm;
  return { npm, env, install: (specs, offline) => ["pnpm", ["add", "-g", ...(offline ? ["--offline"] : []), ...specs]], root, prefixArgs: [] };
}

/** The update lock, the run file and the tick lock of one installing update. */
export interface UpdateSession {
  /** A task row runs or a tick holds its lock. */
  busy: () => boolean;
  /** Start the run file for the target version. */
  begin: (target: string, step: string) => void;
  /** The run file's step. */
  step: (s: string, line?: string) => void;
  /** The run file's end state; prints the line; returns the code. */
  end: (state: UpdateRun["state"], line: string, code: number) => number;
  /** Take the tick lock (touched while held), then the busy test; false = a tick holds it or a task runs. */
  takeTickLock: () => boolean;
  /** Release the tick lock (before the listener restarts). */
  releaseTickLock: () => void;
}

/**
 * Run `body` under the update lock. Every lock it takes is touched while
 * held and released at the end (LIFO), also when `body` throws.
 */
export async function withUpdateSession(c: Resolved, db: string, body: (s: UpdateSession) => Promise<number>): Promise<number> {
  mkdirSync(c.tidegapHome, { recursive: true, mode: 0o700 });
  const updateLock = tryFileLock(join(c.tidegapHome, UPDATE_LOCK_FILE), UPDATE_LOCK_STALE_MS, holderStaleness(UPDATE_LOCK_STALE_MS));
  if (!updateLock) return c.err(words.updateBusy), 1;
  const held: { lock: FileLock; timer: NodeJS.Timeout }[] = [];
  const hold = (lock: FileLock, every: number) => {
    const timer = setInterval(() => lock.touch(), every);
    timer.unref();
    held.push({ lock, timer });
  };
  const releaseLast = () => {
    const h = held.pop();
    if (h) {
      clearInterval(h.timer);
      h.lock.release();
    }
  };
  hold(updateLock, UPDATE_LOCK_TOUCH_MS);
  let run: UpdateRun | undefined;
  const write = (next: UpdateRun) => {
    run = next;
    writeFileAtomic(join(c.tidegapHome, UPDATE_RUN_FILE), `${JSON.stringify(run)}\n`);
  };
  const session: UpdateSession = {
    busy: () => c.host.taskRunning(db) || c.host.tickRunning(db),
    begin: (target, step) => write({ state: "running", target, step, line: "", started_at: c.now().toISOString(), ended_at: null }),
    step: (s, line = "") => {
      if (run) write({ ...run, step: s, line });
    },
    end: (state, line, code) => {
      if (run) write({ ...run, state, line, ended_at: c.now().toISOString() });
      (code === 0 ? c.out : c.err)(line);
      return code;
    },
    takeTickLock: () => {
      mkdirSync(dirname(db), { recursive: true, mode: 0o700 });
      const tickLock = tryFileLock(`${db}.tick`, c.host.tickLockStaleMs);
      if (!tickLock) return false;
      hold(tickLock, TICK_LOCK_TOUCH_MS);
      return !c.host.taskRunning(db);
    },
    releaseTickLock: () => {
      if (held.length > 1) releaseLast();
    },
  };
  try {
    return await body(session);
  } catch (e) {
    // The page must not show a run that no process continues.
    if (run?.state === "running") write({ ...run, state: "failed", line: words.stopped(run.step, (e as Error)?.message ?? String(e)), ended_at: c.now().toISOString() });
    throw e;
  } finally {
    while (held.length) releaseLast();
  }
}

/**
 * The version to install: the forced check, else (check off, or it failed)
 * npm itself; it must be newer than `installed` and visible to the user's
 * npm. Returns the version, or the exit code after the sentence is printed.
 */
export async function targetVersion(c: Resolved, installed: string, npm: (args: string[]) => Promise<ExecResult>): Promise<string | number> {
  let latest: string | undefined;
  if (!updateCheckOff(checkInputs(c)) && (await forcedCheck(c)) === "checked") latest = readUpdateCache(updateCachePath(c.tidegapHome))?.latest ?? undefined;
  if (!latest) {
    const r = await npm(["view", CLI, "version"]);
    latest = r.status === 0 ? lastLine(r.stdout) : "";
    if (!latest) return c.err(words.noTarget(why(r))), 1;
  }
  if (!isNewerVersion(latest, installed)) return c.out(words.notNewer(installed, latest)), 0;
  const seen = await npm(["view", `${CLI}@${latest}`, "version"]);
  if (seen.status !== 0 || lastLine(seen.stdout) !== latest) return c.err(words.notVisible(latest)), 1;
  return latest;
}

/**
 * KTD9, called while the tick lock is held: the dispatcher is stopped (it is
 * between ticks), the tick lock released, the listener restarted. Returns the
 * lines about the services; the reload marker is read, never cleared.
 */
export async function restartServices(c: Resolved, s: UpdateSession, db: string, withMcp: boolean): Promise<string[]> {
  const lines = [words.tickNext];
  const dispatcherLine = stopDispatcher(c.host.dispatcher(db), db, probe(c), c.kill);
  s.releaseTickLock();
  const listener = await restartListener({ platform: c.platform, home: c.home, uid: c.uid, exec: (cm, a) => c.exec(cm, a, { env: c.env, timeoutMs: QUICK_MS }), exists: c.exists });
  for (const line of [listener, dispatcherLine]) if (line) lines.push(line);
  if (c.exists(join(c.tidegapHome, "ui.json"))) lines.push(words.uiRestart);
  if (withMcp) lines.push(words.mcpRestart);
  if (c.platform === "win32") lines.push(words.windowsServices);
  if (c.platform === "darwin" && c.exists(join(c.tidegapHome, c.host.reloadPendingFile))) lines.push(words.reloadPending);
  return lines;
}

/** npm and pnpm global copies (KTD6). */
async function installGlobal(c: Resolved, copy: Copy, db: string, hasService: boolean): Promise<number> {
  const pkgRoot = cliPackageRoot(copy.path);
  if (!pkgRoot) return c.out(words.unknown(copy.path)), 0;
  const entry = relative(pkgRoot, copy.path);
  const tool = await toolFor(c, copy, pkgRoot);
  if (typeof tool === "string") return c.err(tool), 1;
  const npm = (args: string[], timeoutMs = QUICK_MS) => c.exec(tool.npm[0]!, [...tool.npm.slice(1), ...args], { env: tool.env, timeoutMs });

  let stage: string | undefined;
  try {
    return await withUpdateSession(c, db, async (s) => {
      // A running task refuses before anything is asked or written (AE4).
      if (s.busy()) return c.err(words.taskRunning), 1;
      const installed = versionIn(c, pkgRoot) ?? c.running;
      const latest = await targetVersion(c, installed, npm);
      if (typeof latest === "number") return latest;
      if (s.busy()) return c.err(words.taskRunning), 1;

      s.begin(latest, "backup");
      // The MCP server is packed at its own installed version: it may lag behind the CLI.
      const mcpVersion = versionIn(c, join(tool.root, "@tidegap", "mcp"));
      const withMcp = mcpVersion !== undefined;
      const coreVersion = versionIn(c, join(pkgRoot, "node_modules", "@tidegap", "core")) ?? versionIn(c, join(tool.root, "@tidegap", "core")) ?? installed;
      const backup = join(c.tidegapHome, "update-backup");
      rmSync(backup, { recursive: true, force: true });
      mkdirSync(backup, { recursive: true, mode: 0o700 });
      // The core is packed too: that puts it in npm's cache, which the rollback's offline install reads.
      const packs = [`${CLI}@${installed}`, `${CORE}@${coreVersion}`, ...(withMcp ? [`${MCP}@${mcpVersion}`] : [])];
      const packed = await npm(["pack", ...packs, "--pack-destination", backup, "--ignore-scripts"]);
      const tarball = (name: string, v: string) => join(backup, `${name.slice(1).replace("/", "-")}-${v}.tgz`);
      const rollbackFiles = [tarball(CLI, installed), ...(withMcp ? [tarball(MCP, mcpVersion)] : [])];
      if (packed.status !== 0 || !rollbackFiles.every((f) => c.exists(f))) return s.end("failed", words.packFailed(installed, why(packed)), 1);
      const byHand = manualReinstall(c.platform, copy.kind, rollbackFiles, tool.prefixArgs);

      s.step("staging");
      const specs = [`${CLI}@${latest}`, ...(withMcp ? [`${MCP}@${latest}`] : [])];
      stage = mkdtempSync(join(c.tmpDir, "tidegap-update-"));
      const staged = await npm(["install", "--prefix", stage, "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", ...specs], INSTALL_MS);
      if (staged.status !== 0) return s.end("failed", words.stageFailed(why(staged)), 1);
      s.step("audit");
      const audit = auditFailure(await npm(["audit", "signatures", "--prefix", stage]));
      if (audit) return s.end("failed", words.auditFailed(audit), 1);

      if (!s.takeTickLock()) return s.end("failed", words.taskRunning, 1);

      s.step("install");
      // A global install stopped halfway can leave no working copy; the line names the way back first.
      c.out(words.backupKept(installed, byHand));
      const [cmd, args] = tool.install(specs, false);
      const done = await c.exec(cmd, args, { env: tool.env, timeoutMs: INSTALL_MS });
      const newPath = realOr(c, join(tool.root, "@tidegap", "cli", entry));
      const failure = done.status !== 0 ? words.installFailed(why(done)) : await selfTest(c, copy.node, newPath, latest);
      if (failure) {
        s.step("rollback", failure);
        c.err(failure);
        const [rcmd, rargs] = tool.install(rollbackFiles, true);
        const back = await c.exec(rcmd, rargs, { env: tool.env, timeoutMs: INSTALL_MS });
        const oldPath = realOr(c, join(tool.root, "@tidegap", "cli", entry));
        const version = back.status === 0 ? await versionOf(c, copy.node, oldPath) : undefined;
        return version === installed ? s.end("rolled_back", words.rolledBack(installed), 1) : s.end("failed", words.rollbackFailed(installed, byHand), 1);
      }

      s.step("services");
      const lines = [words.installed(latest, withMcp ? `${CLI} and ${MCP}` : CLI), ...(await restartServices(c, s, db, withMcp))];
      const moved = hasService && newPath !== copy.path;
      // end() prints the headline once when the update is done.
      const ended = moved ? 1 : s.end("done", lines[0]!, 0);
      for (const line of moved ? lines : lines.slice(1)) c.out(line);
      for (const hint of words.hints) c.out(hint);
      return moved ? s.end("failed", words.servicesMoved(copy.path, newPath), 1) : ended;
    });
  } finally {
    if (stage) rmSync(stage, { recursive: true, force: true });
  }
}

/** The command that reinstalls the backup tarballs by hand, each word quoted for the platform's shell when it needs it. */
export function manualReinstall(platform: NodeJS.Platform, kind: InstallKind, files: string[], prefixArgs: string[] = []): string {
  const quote = (a: string) =>
    platform === "win32" ? (/^[\w@%+=:,./\\-]+$/.test(a) ? a : `"${a}"`) : /^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`;
  const tool = kind === "pnpm-global" ? ["pnpm", "add", "-g"] : ["npm", "install", "-g", ...prefixArgs];
  return [...tool, ...files].map(quote).join(" ");
}

/** The version a copy prints, with that `node`, or undefined. */
export async function versionOf(c: Resolved, node: string, script: string): Promise<string | undefined> {
  const r = await c.exec(node, [script, "--version"], { env: selfTestEnv(c, node, c.tmpDir), timeoutMs: SELF_TEST_MS });
  return r.status === 0 ? lastLine(r.stdout) : undefined;
}

/** A minimal environment with an empty home: the self-test never reads the user's ledger or settings. */
export function selfTestEnv(c: Resolved, node: string, home: string): NodeJS.ProcessEnv {
  const keep = ["TMPDIR", "TEMP", "TMP", "LANG", "SYSTEMROOT"].filter((k) => c.env[k] !== undefined);
  return {
    ...Object.fromEntries(keep.map((k) => [k, c.env[k]])),
    PATH: `${dirname(node)}${delimiter}${c.env.PATH ?? ""}`,
    HOME: home,
    USERPROFILE: home,
    TIDEGAP_UPDATE_CHECK: "off",
  };
}

/**
 * KTD7 step 3 for a global copy: `--version` prints the target, and
 * `queue add` then `queue list --json` write and read a ledger in an empty
 * home, which loads the SQLite backend. Returns the failure, or undefined.
 */
export async function selfTest(c: Resolved, node: string, script: string, version: string): Promise<string | undefined> {
  const home = mkdtempSync(join(c.tmpDir, "tidegap-selftest-"));
  try {
    const env = selfTestEnv(c, node, home);
    const v = await c.exec(node, [script, "--version"], { env, timeoutMs: SELF_TEST_MS });
    if (v.status !== 0 || lastLine(v.stdout) !== version) return words.selfTestFailed("--version", v.status === 0 ? `printed ${lastLine(v.stdout) || "nothing"}` : why(v));
    const db = join(home, "self-test.db");
    const add = await c.exec(node, [script, "queue", "add", "update self-test", "--runner", "command", "--by", "1h", "--db", db], { env, timeoutMs: SELF_TEST_MS });
    if (add.status !== 0) return words.selfTestFailed("queue add", why(add));
    const list = await c.exec(node, [script, "queue", "list", "--json", "--db", db], { env, timeoutMs: SELF_TEST_MS });
    let rows = 0;
    try {
      rows = ((JSON.parse(list.stdout) as { tasks?: unknown[] }).tasks ?? []).length;
    } catch {
      rows = 0;
    }
    if (list.status !== 0 || rows < 1) return words.selfTestFailed("queue list", list.status === 0 ? "the task was not in the ledger" : why(list));
    return undefined;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

