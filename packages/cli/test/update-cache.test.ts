/**
 * The update check's cache and the `update` field built from it: the four
 * states, the semver order, the stale rule and the off switch. No network.
 */

import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  isNewerVersion,
  readUpdateCache,
  tryUpdateCheckLock,
  updateCachePath,
  updateCacheStale,
  updateSource,
  updateView,
  writeUpdateCache,
  UPDATE_CHECK_LOCK_STALE_MS,
  type UpdateCache,
  type UpdateRun,
} from "../src/update/cache.js";
import { CHECK_TIMEOUT_MS, updateCheckOff } from "../src/update/settings.js";

const H = 3_600_000;
const NOW = new Date("2026-12-24T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const cache = (over: Partial<UpdateCache> = {}): UpdateCache => ({ checked_at: ago(H), latest: "1.2.3", error_at: null, error: null, ...over });

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-update-"));
  path = updateCachePath(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the cache file", () => {
  it("lives in the Tidegap home as update-check.json and round-trips", () => {
    expect(path).toBe(join(dir, "update-check.json"));
    writeUpdateCache(path, cache());
    expect(readUpdateCache(path)).toEqual(cache());
  });

  it("a missing, corrupt or wrong-shaped file reads undefined and never throws", () => {
    expect(readUpdateCache(path)).toBeUndefined();
    for (const text of ["{not json", "[]", "null", "42"]) {
      writeFileSync(path, text);
      expect(readUpdateCache(path)).toBeUndefined();
    }
  });

  it("an empty or truncated file reads undefined and never throws", () => {
    const full = JSON.stringify(cache());
    for (const text of ["", " ", full.slice(0, 10), full.slice(0, -1)]) {
      writeFileSync(path, text);
      expect(readUpdateCache(path)).toBeUndefined();
    }
  });

  it("a cache a newer CLI wrote (extra keys, a later schema number) keeps the four fields", () => {
    writeFileSync(path, JSON.stringify({ ...cache({ latest: "2.0.0" }), schema: 9, channel: "next", nested: { a: 1 } }));
    expect(readUpdateCache(path)).toEqual(cache({ latest: "2.0.0" }));
  });

  it("a write leaves no temp file and has mode 0600, as the other state files", () => {
    writeUpdateCache(path, cache());
    expect(readdirSync(dir)).toEqual(["update-check.json"]);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("drops a field of the wrong type", () => {
    writeFileSync(path, JSON.stringify({ checked_at: "yesterday", latest: 7, error_at: null, error: null }));
    expect(readUpdateCache(path)).toEqual({ checked_at: null, latest: null, error_at: null, error: null });
  });

  it("the asker's lock is exclusive and outlasts one request", () => {
    expect(UPDATE_CHECK_LOCK_STALE_MS).toBeGreaterThan(CHECK_TIMEOUT_MS);
    const lock = tryUpdateCheckLock(path);
    expect(lock).toBeDefined();
    expect(tryUpdateCheckLock(path)).toBeUndefined();
    lock!.release();
    expect(tryUpdateCheckLock(path)).toBeDefined();
  });
});

describe("semver order", () => {
  it.each([
    ["1.2.4", "1.2.3", true],
    ["1.10.0", "1.9.9", true],
    ["2.0.0", "1.99.99", true],
    ["1.2.3", "1.2.3", false],
    ["1.2.2", "1.2.3", false],
    ["1.2.3", "1.2.3-beta.1", true],
    ["1.2.3-beta.2", "1.2.3-beta.10", false],
    ["1.2.3-beta.10", "1.2.3-beta.2", true],
    ["1.2.3-1", "1.2.3-alpha", false],
    ["1.2.3+build.9", "1.2.3", false],
    ["latest", "1.2.3", false],
    ["1.2", "1.0.0", false],
    ["01.2.3", "1.0.0", false],
    ["0.10.0", "0.9.0", true],
    ["0.9.0", "0.10.0", false],
    ["v0.35.0", "0.34.1", true],
    ["0.35.0", "v0.35.0", false],
    ["0.35.0", "0.35.0-rc.1", true],
    ["0.35.0-rc.1", "0.34.9", true],
    ["0.35.0-rc.1", "0.35.0", false],
    ["0.35.0+x", "0.35.0", false],
    ["0.35.1+x", "0.35.0+y", true],
    ["0.35", "0.34.1", false],
    ["1.2.3", "junk", false],
    ["", "1.2.3", false],
    ["  ", "", false],
    ["1.2.3.4", "1.0.0", false],
    ["99999999999999999999.0.0", "1.0.0", true],
  ])("%s newer than %s: %s", (latest, installed, newer) => {
    expect(isNewerVersion(latest, installed)).toBe(newer);
  });
});

describe("the stale rule", () => {
  it("no cache is stale", () => {
    expect(updateCacheStale(undefined, NOW)).toBe(true);
  });

  it("a success is fresh for 24 hours", () => {
    expect(updateCacheStale(cache({ checked_at: ago(23 * H) }), NOW)).toBe(false);
    expect(updateCacheStale(cache({ checked_at: ago(24 * H) }), NOW)).toBe(true);
  });

  it("a failure holds the next ask for 6 hours", () => {
    const failed = cache({ checked_at: ago(30 * H), error_at: ago(5 * H), error: "timeout" });
    expect(updateCacheStale(failed, NOW)).toBe(false);
    expect(updateCacheStale({ ...failed, error_at: ago(6 * H) }, NOW)).toBe(true);
  });

  it("a checked_at or error_at in the future is stale", () => {
    expect(updateCacheStale(cache({ checked_at: ago(-H) }), NOW)).toBe(true);
    expect(updateCacheStale(cache({ checked_at: null, error_at: ago(-H), error: "timeout" }), NOW)).toBe(true);
  });
});

describe("updateView", () => {
  const base = { running: "1.2.3", installed: "1.2.3", off: false, kind: "npm-global" as const };

  it("no cache: unknown, latest and checked_at null", () => {
    expect(updateView({ ...base, cache: undefined })).toEqual({
      state: "unknown",
      running: "1.2.3",
      installed: "1.2.3",
      latest: null,
      checked_at: null,
      restart_needed: false,
      command: "tidegap update",
      run: null,
    });
  });

  it("a newer latest: newer; an equal or lower one: current", () => {
    expect(updateView({ ...base, cache: cache({ latest: "1.3.0" }) }).state).toBe("newer");
    expect(updateView({ ...base, cache: cache({ latest: "1.2.3" }) }).state).toBe("current");
    expect(updateView({ ...base, cache: cache({ latest: "1.0.0" }) }).state).toBe("current");
  });

  it("compares latest with the installed copy, not the running process", () => {
    const v = updateView({ ...base, installed: "1.3.0", cache: cache({ latest: "1.3.0" }) });
    expect(v).toMatchObject({ state: "current", restart_needed: true });
  });

  it("a latest that is not semver reads unknown, with no checked_at", () => {
    expect(updateView({ ...base, cache: cache({ latest: "next" }) })).toMatchObject({ state: "unknown", latest: null, checked_at: null });
  });

  it("a stale cache still shows its latest: staleness only drives the next ask", () => {
    expect(updateView({ ...base, cache: cache({ latest: "2.0.0", checked_at: ago(48 * H) }) })).toMatchObject({ state: "newer", latest: "2.0.0" });
  });

  it("off: state off, no latest and no checked_at, whatever the cache says", () => {
    expect(updateView({ ...base, off: true, cache: cache({ latest: "9.0.0" }) })).toMatchObject({ state: "off", latest: null, checked_at: null });
  });

  it("a kind with no update step has command null", () => {
    expect(updateView({ ...base, kind: "source", cache: undefined }).command).toBeNull();
    expect(updateView({ ...base, kind: "unknown", cache: undefined }).command).toBeNull();
  });
});

describe("the off switch", () => {
  const none = { envFile: null } as const;

  it("is on with no key set", () => {
    expect(updateCheckOff({ env: {}, ...none })).toBe(false);
  });

  it.each([
    ["TIDEGAP_UPDATE_CHECK", "off"],
    ["TIDEGAP_UPDATE_CHECK", "0"],
    ["TIDEGAP_UPDATE_CHECK", "false"],
    ["TIDEGAP_UPDATE_CHECK", "no"],
    ["DO_NOT_TRACK", "1"],
    ["DO_NOT_TRACK", "true"],
  ])("%s=%s in the environment turns it off", (key, value) => {
    expect(updateCheckOff({ env: { [key]: value }, ...none })).toBe(true);
  });

  it("DO_NOT_TRACK=0 leaves it on", () => {
    expect(updateCheckOff({ env: { DO_NOT_TRACK: "0" }, ...none })).toBe(false);
  });

  it("an empty or junk value is no off key: the check stays on", () => {
    for (const value of ["", " ", "maybe", "disabled", "offf"]) {
      expect(updateCheckOff({ env: { TIDEGAP_UPDATE_CHECK: value }, ...none })).toBe(false);
      expect(updateCheckOff({ env: { DO_NOT_TRACK: value }, ...none })).toBe(false);
    }
  });

  it("the values ignore case and surrounding spaces", () => {
    expect(updateCheckOff({ env: { TIDEGAP_UPDATE_CHECK: " OFF " }, ...none })).toBe(true);
    expect(updateCheckOff({ env: { DO_NOT_TRACK: "True" }, ...none })).toBe(true);
  });

  it.each([["TIDEGAP_UPDATE_CHECK=off"], ["DO_NOT_TRACK=1"], ["TIDEGAP_UPDATE_CHECK=\"off\""]])("%s in the env file turns it off", (line) => {
    const envFile = join(dir, "env");
    writeFileSync(envFile, `# settings\n${line}\n`);
    expect(updateCheckOff({ env: {}, envFile })).toBe(true);
  });

  it("an off key in either source wins over an on key in the other", () => {
    const envFile = join(dir, "env");
    writeFileSync(envFile, "TIDEGAP_UPDATE_CHECK=off\n");
    expect(updateCheckOff({ env: { TIDEGAP_UPDATE_CHECK: "on" }, envFile })).toBe(true);
  });

  it("the default env file is ~/.config/tidegap/env under the guard's home", () => {
    mkdirSync(join(dir, ".config", "tidegap"), { recursive: true });
    writeFileSync(join(dir, ".config", "tidegap", "env"), "DO_NOT_TRACK=1\n");
    expect(updateCheckOff({ env: {}, guard: { home: dir, platform: "linux" } })).toBe(true);
  });

  it("on macOS an env file that links into a guarded folder is not opened", () => {
    const docs = join(dir, "Documents");
    mkdirSync(docs);
    writeFileSync(join(docs, "env"), "TIDEGAP_UPDATE_CHECK=off\n");
    const envFile = join(dir, "env-link");
    symlinkSync(join(docs, "env"), envFile);
    expect(updateCheckOff({ env: {}, envFile, guard: { home: dir, platform: "darwin" } })).toBe(false);
  });
});

describe("updateSource", () => {
  it("reads the cache on each call and the installed version at most once a minute", () => {
    let now = NOW;
    let reads = 0;
    let installed = "1.2.3";
    const read = updateSource({
      running: "1.2.3",
      cachePath: path,
      kind: "runtime",
      env: {},
      envFile: null,
      installed: () => (reads++, installed),
      now: () => now,
    });
    expect(read()).toMatchObject({ state: "unknown", restart_needed: false });
    writeUpdateCache(path, cache({ latest: "1.3.0" }));
    installed = "1.3.0";
    expect(read()).toMatchObject({ state: "newer", installed: "1.2.3" });
    now = new Date(NOW.getTime() + 60_000);
    expect(read()).toMatchObject({ state: "current", installed: "1.3.0", restart_needed: true });
    expect(reads).toBe(2);
  });

  it("an update that ends is followed at once: the installed version is read again and the answer asks for a restart", () => {
    let installed = "1.2.3";
    let reads = 0;
    let run: UpdateRun | null = { state: "running", target: "1.3.0", step: "swap", line: "", started_at: NOW.toISOString(), ended_at: null };
    writeUpdateCache(path, cache({ latest: "1.3.0" }));
    const read = updateSource({ running: "1.2.3", cachePath: path, kind: "runtime", env: {}, envFile: null, installed: () => (reads++, installed), now: () => NOW, run: () => run });
    expect(read()).toMatchObject({ state: "newer", restart_needed: false });
    installed = "1.3.0";
    expect(read()).toMatchObject({ restart_needed: false });
    run = { ...run!, state: "done", ended_at: NOW.toISOString() };
    expect(read()).toMatchObject({ state: "current", installed: "1.3.0", restart_needed: true });
    expect(read()).toMatchObject({ restart_needed: true });
    expect(reads).toBe(2);
  });

  it("off in the env file gives state off; a package.json that cannot be read keeps the running version, so no restart is asked", () => {
    const envFile = join(dir, "env");
    writeFileSync(envFile, "DO_NOT_TRACK=1\n");
    writeUpdateCache(path, cache({ latest: "9.0.0" }));
    const read = updateSource({ running: "1.2.3", cachePath: path, kind: "npm-global", env: {}, envFile, installed: () => undefined });
    expect(read()).toMatchObject({ state: "off", installed: "1.2.3", restart_needed: false, latest: null, checked_at: null });
  });

  it("a corrupt cache reads unknown with no throw", () => {
    writeFileSync(path, "{");
    const read = updateSource({ running: "1.2.3", cachePath: path, kind: "npm-global", env: {}, envFile: null, installed: () => "1.2.3" });
    expect(read().state).toBe("unknown");
  });
});
