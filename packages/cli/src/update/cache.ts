/**
 * The update check's cache, `update-check.json` in the user's Tidegap home,
 * and the `update` field every surface reads from it. One asker writes the
 * cache (`check.ts`, started by the tick after its work and by the page
 * server's entry at start, only when the cache is stale); the `update` field,
 * the CLI and the clients only read it and never open a network connection.
 */

import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { resolveTidegapHome } from "@tidegap/core";

import { tryFileLock, writeFileAtomic, type FileLock } from "../atomic-file.js";
import { envFilePath } from "../commands/env-file.js";
import type { RegistryFetch } from "./check.js";
import { runningCopy, updateCommand, type InstallKind } from "./install-kind.js";
import { readUpdateRun } from "./run-file.js";
import { CHECK_PERIOD_MS, CHECK_TIMEOUT_MS, ERROR_PERIOD_MS, updateCheckOff, type UpdateCheckInputs } from "./settings.js";

export const UPDATE_CACHE_FILE = "update-check.json";

/** The asker's lock is taken over only after this long: longer than one request may take. */
export const UPDATE_CHECK_LOCK_STALE_MS = 3 * CHECK_TIMEOUT_MS;

export interface UpdateCache {
  /** The last successful check (ISO), or null. */
  checked_at: string | null;
  /** The registry's `latest` at that check, or null. */
  latest: string | null;
  /** The last failed check (ISO), or null. */
  error_at: string | null;
  /** That failure in one fixed word, or null. */
  error: string | null;
}

export type UpdateState = "current" | "newer" | "unknown" | "off";

/** The progress of the last update that began to install (`update-run.json`, read by `run-file.ts`). */
export interface UpdateRun {
  state: "running" | "done" | "failed" | "rolled_back";
  target: string;
  step: string;
  line: string;
  started_at: string;
  ended_at: string | null;
}

export interface UpdateView {
  state: UpdateState;
  /** The version this process runs. */
  running: string;
  /** The version of the package.json on disk now. */
  installed: string;
  latest: string | null;
  checked_at: string | null;
  /** The process runs older code than the copy on disk. */
  restart_needed: boolean;
  /** The one step that updates this copy, or null when its install kind has none. */
  command: "tidegap update" | null;
  run: UpdateRun | null;
}

/** `update-check.json` in the Tidegap home. */
export function updateCachePath(home: string = resolveTidegapHome()): string {
  return join(home, UPDATE_CACHE_FILE);
}

const isoOrNull = (v: unknown): string | null => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? v : null);
const stringOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** The cache, or undefined when it is missing, unreadable or not the cache's shape. Never throws. */
export function readUpdateCache(path: string): UpdateCache | undefined {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const r = raw as Record<string, unknown>;
    return { checked_at: isoOrNull(r.checked_at), latest: stringOrNull(r.latest), error_at: isoOrNull(r.error_at), error: stringOrNull(r.error) };
  } catch {
    return undefined;
  }
}

/**
 * The asker's lock on the cache, or undefined while another asker holds it.
 * Held for the whole check, so two writers never ask at once.
 */
export function tryUpdateCheckLock(path: string): FileLock | undefined {
  return tryFileLock(path, UPDATE_CHECK_LOCK_STALE_MS);
}

/** Replace the cache in one rename: a reader sees the old file or the new one, never a part. */
export function writeUpdateCache(path: string, cache: UpdateCache): void {
  writeFileAtomic(path, `${JSON.stringify(cache)}\n`);
}

/**
 * True when the asker should ask again: no cache, 24 hours after a success,
 * 6 hours after a failure. A time in the future (a clock set back) is stale.
 */
export function updateCacheStale(cache: UpdateCache | undefined, now: Date): boolean {
  if (!cache) return true;
  const t = now.getTime();
  const fresh = (at: string | null, period: number) => {
    if (at === null) return false;
    const ms = Date.parse(at);
    return ms <= t && t - ms < period;
  };
  return !fresh(cache.checked_at, CHECK_PERIOD_MS) && !fresh(cache.error_at, ERROR_PERIOD_MS);
}

export interface UpdateCheckOptions extends UpdateCheckInputs {
  /** Default: the Tidegap home's `update-check.json`. */
  cachePath?: string;
  /** Default: the global `fetch`. */
  fetch?: RegistryFetch;
  now?: () => Date;
  /** Default: {@link CHECK_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Ask even when the cache is fresh (`tidegap update --check`). The off switches and the lock still hold. */
  force?: boolean;
}

/** What one call did: off, fresh (no request), busy (another asker holds the lock), checked or failed. */
export type UpdateCheckOutcome = "off" | "fresh" | "busy" | "checked" | "failed";

/**
 * KTD3, the asker in the tick and the page server's entry. Off in the
 * environment or a fresh cache costs at most one file read and loads no
 * network code; a stale cache reads the env file's off keys, and only then
 * loads the request (`check.ts`), takes the lock (two askers never ask at
 * once), asks once and writes the cache: a success replaces `latest`, a
 * failure keeps it and records `error_at` and one word. Never throws.
 */
export async function checkForUpdateWhenStale(
  opts: UpdateCheckOptions = {},
  load: () => Promise<typeof import("./check.js")> = () => import("./check.js"),
): Promise<UpdateCheckOutcome> {
  try {
    const path = opts.cachePath ?? updateCachePath();
    const now = opts.now ?? (() => new Date());
    if (updateCheckOff({ ...opts, envFile: null })) return "off";
    if (!opts.force && !updateCacheStale(readUpdateCache(path), now())) return "fresh";
    if (updateCheckOff(opts)) return "off";
    const { askRegistry, latestUrl } = await load();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const lock = tryUpdateCheckLock(path);
    if (!lock) return "busy";
    try {
      // Another asker may have written the cache between the read and the lock.
      const cache = readUpdateCache(path);
      if (!opts.force && !updateCacheStale(cache, now())) return "fresh";
      const answer = await askRegistry({
        fetch: opts.fetch ?? globalThis.fetch,
        url: latestUrl(opts.env),
        timeoutMs: opts.timeoutMs ?? CHECK_TIMEOUT_MS,
        valid: (v) => parseSemver(v) !== undefined,
      });
      const at = now().toISOString();
      writeUpdateCache(
        path,
        "latest" in answer
          ? { checked_at: at, latest: answer.latest, error_at: null, error: null }
          : { checked_at: cache?.checked_at ?? null, latest: cache?.latest ?? null, error_at: at, error: answer.error },
      );
      return "latest" in answer ? "checked" : "failed";
    } finally {
      lock.release();
    }
  } catch {
    return "failed";
  }
}

interface Semver {
  core: [number, number, number];
  pre: string[];
}

const SEMVER = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** A semver version, or undefined for any other text. */
export function parseSemver(v: string): Semver | undefined {
  const m = SEMVER.exec(v.trim());
  if (!m) return undefined;
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split(".") : [] };
}

/** Semver order of two parsed versions: negative, 0 or positive. Build metadata is ignored. */
function compare(a: Semver, b: Semver): number {
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i]! - b.core[i]!;
  // A release ranks above its prereleases.
  if (!a.pre.length || !b.pre.length) return b.pre.length - a.pre.length;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const [x, y] = [a.pre[i], b.pre[i]];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const [nx, ny] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (nx && ny) return Number(x) - Number(y);
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** True only when `latest` is a greater semver version than `installed`; any text that is not semver is false. */
export function isNewerVersion(latest: string, installed: string): boolean {
  const [a, b] = [parseSemver(latest), parseSemver(installed)];
  return a !== undefined && b !== undefined && compare(a, b) > 0;
}

export interface UpdateViewInputs {
  cache: UpdateCache | undefined;
  running: string;
  installed: string;
  off: boolean;
  kind: InstallKind;
  run?: UpdateRun | null;
}

/** The `update` field from what the caller read. */
export function updateView(i: UpdateViewInputs): UpdateView {
  const latest = i.cache?.latest != null && parseSemver(i.cache.latest) ? i.cache.latest : null;
  const state: UpdateState = i.off ? "off" : latest === null ? "unknown" : isNewerVersion(latest, i.installed) ? "newer" : "current";
  // `latest` and `checked_at` come as a pair: both null while off or unknown.
  const shown = state === "newer" || state === "current";
  return {
    state,
    running: i.running,
    installed: i.installed,
    latest: shown ? latest : null,
    checked_at: shown ? (i.cache?.checked_at ?? null) : null,
    restart_needed: i.running !== i.installed,
    command: updateCommand(i.kind),
    run: i.run ?? null,
  };
}

/** The version in the running copy's package.json on disk, or undefined when it cannot be read. */
export function packageVersion(): string | undefined {
  try {
    const v = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: unknown }).version;
    return typeof v === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The package.json and the env file are read at most this often. */
export const UPDATE_REREAD_MS = 60_000;

export interface UpdateSourceOptions extends UpdateCheckInputs {
  /** The version this process read when it started. Default: the package.json's version now. */
  running?: string;
  /** Default: the Tidegap home's `update-check.json`. */
  cachePath?: string;
  /** Default: the running copy's kind. */
  kind?: InstallKind;
  /** Default: the running copy's package.json. */
  installed?: () => string | undefined;
  now?: () => Date;
  /** Default: `update-run.json` next to the cache, read on each call. */
  run?: () => UpdateRun | null;
}

/**
 * The `update` field for a long-lived process (the page server): the cache
 * and the run on each call, the installed version and the off switch at most
 * once a minute, and again as soon as the run's state changes: the answer
 * right after an update ends already says to restart, so the routes that
 * load code from disk refuse at once.
 */
export function updateSource(opts: UpdateSourceOptions): () => UpdateView {
  const cachePath = opts.cachePath ?? updateCachePath();
  const kind = opts.kind ?? runningCopy().kind;
  const readInstalled = opts.installed ?? packageVersion;
  const running = opts.running ?? readInstalled() ?? "0.0.0";
  const readRun = opts.run ?? (() => readUpdateRun(dirname(cachePath), opts.now ? { now: opts.now } : {}));
  let kept: { at: number; installed: string; off: boolean; run: string } | undefined;
  return () => {
    const at = (opts.now?.() ?? new Date()).getTime();
    const run = readRun();
    const runKey = run ? `${run.state} ${run.ended_at}` : "";
    if (!kept || at < kept.at || at - kept.at >= UPDATE_REREAD_MS || runKey !== kept.run) {
      kept = { at, installed: readInstalled() ?? running, off: updateCheckOff(opts), run: runKey };
    }
    return updateView({ cache: readUpdateCache(cachePath), running, installed: kept.installed, off: kept.off, kind, run });
  };
}

/**
 * The `update` field for a one-shot command (`tidegap status`, the session
 * hook) of the user whose home is `home`: one read of the cache, the env file
 * and the package.json; never the network. Undefined when it cannot be read.
 */
export function updateFieldOnce(home?: string, opts: UpdateSourceOptions = {}): UpdateView | undefined {
  try {
    return updateSource({ cachePath: updateCachePath(resolveTidegapHome({ home })), envFile: envFilePath(home), ...opts })();
  } catch {
    return undefined;
  }
}
