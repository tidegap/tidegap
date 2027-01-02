/** The shared lock and atomic write of the env file and `channel-secrets.json` (S2 review follow-up). */

import { chmodSync, existsSync, lstatSync, mkdirSync, lutimesSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { fileLockHeld, setLockWaitMs, sweepStaleTemps, tryFileLock, withFileLock, writeFileAtomic, type LockStaleness } from "../src/atomic-file.js";
import { readSecrets, writeSecrets } from "../src/channels/secrets.js";
import { setEnvFileKey } from "../src/commands/env-file.js";

describe("atomic-file", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-atomic-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // A stale lock in a folder this user may not write cannot be moved: the takeover used to retry forever.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("tryFileLock: a stale lock that cannot be moved gives up, it never spins", () => {
    const ro = join(dir, "ro");
    mkdirSync(ro);
    const target = join(ro, "update-check.json");
    writeFileSync(`${target}.lock`, "");
    const old = new Date(Date.now() - 70_000);
    utimesSync(`${target}.lock`, old, old);
    chmodSync(ro, 0o500);
    try {
      expect(tryFileLock(target, 60_000)).toBeUndefined();
    } finally {
      chmodSync(ro, 0o700);
    }
  });

  it("tryFileLock: a touched lock stays fresh past staleMs; an untouched one is taken over; release deletes it", () => {
    const target = join(dir, "queue.db.tick");
    const lock = `${target}.lock`;
    const backdate = () => {
      const old = new Date(Date.now() - 70_000);
      utimesSync(lock, old, old);
    };
    const held = tryFileLock(target, 60_000)!;
    expect(held).toBeDefined();
    backdate();
    held.touch();
    expect(tryFileLock(target, 60_000)).toBeUndefined();
    backdate();
    const taker = tryFileLock(target, 60_000);
    expect(taker).toBeDefined();
    held.release();
    expect(existsSync(lock)).toBe(true);
    taker!.release();
    expect(existsSync(lock)).toBe(false);
    taker!.touch();
    expect(existsSync(lock)).toBe(false);
  });

  it("both writers take and release the same lock file", () => {
    const secrets = join(dir, "channel-secrets.json");
    const env = join(dir, "env");
    writeSecrets("webhook", { url: "https://example.com/h" }, secrets);
    setEnvFileKey(env, "TIDEGAP_X", "1");
    expect(existsSync(`${secrets}.lock`)).toBe(false);
    expect(existsSync(`${env}.lock`)).toBe(false);
    withFileLock(secrets, () => expect(existsSync(`${secrets}.lock`)).toBe(true));
  });

  it("a stale lock left by a crashed writer is taken over", () => {
    const secrets = join(dir, "channel-secrets.json");
    writeFileSync(`${secrets}.lock`, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${secrets}.lock`, old, old);
    writeSecrets("webhook", { url: "https://example.com/h" }, secrets);
    expect(readSecrets("webhook", secrets)).toEqual({ url: "https://example.com/h" });
    expect(existsSync(`${secrets}.lock`)).toBe(false);
  });

  it("a writer whose lock was taken over leaves the new holder's lock alone", () => {
    const target = join(dir, "env");
    withFileLock(target, () => {
      // Another writer took the lock over and holds a new one.
      unlinkSync(`${target}.lock`);
      writeFileSync(`${target}.lock`, "");
    });
    expect(existsSync(`${target}.lock`)).toBe(true);
  });

  it("the rule of the holder's text gets the age of the lock, and decides before the mtime", () => {
    const target = join(dir, "env");
    writeFileSync(`${target}.lock`, "me");
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${target}.lock`, old, old);
    const rule = (isStale: LockStaleness["isStale"]): LockStaleness => ({ stamp: () => "x", isStale });
    const ages: number[] = [];
    expect(fileLockHeld(target, 1_000, rule((text, age) => (ages.push(age), text !== "me")))).toBe(true);
    expect(tryFileLock(target, 1_000, rule(() => false))).toBeUndefined();
    expect(fileLockHeld(target, 1_000, rule(() => undefined))).toBe(false);
    expect(ages[0]).toBeGreaterThanOrEqual(60_000);
    expect(ages[0]).toBeLessThan(120_000);
  });

  it("a stale takeover leaves no moved lock behind; a throwing write releases the lock", () => {
    const target = join(dir, "channel-secrets.json");
    writeFileSync(`${target}.lock`, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${target}.lock`, old, old);
    expect(() =>
      withFileLock(target, () => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(readdirSync(dir)).toEqual([]);
  });

  /** Hold `<target>.lock` as a live writer would: its mtime in the future, so it never turns stale here. */
  const holdLock = (target: string) => {
    writeFileSync(`${target}.lock`, "");
    const later = new Date(Date.now() + 60_000);
    utimesSync(`${target}.lock`, later, later);
  };

  it("with a 250 ms wait budget, a held lock fails the write after 250 to 400 ms", () => {
    const env = join(dir, "env");
    holdLock(env);
    setLockWaitMs(250);
    try {
      const started = Date.now();
      expect(() => withFileLock(env, () => "written")).toThrow("another Tidegap process is writing this file; try again");
      const took = Date.now() - started;
      expect(took).toBeGreaterThanOrEqual(250);
      expect(took).toBeLessThan(400);
    } finally {
      setLockWaitMs();
    }
  });

  it("a short wait budget still takes over a stale lock at once", () => {
    const secrets = join(dir, "channel-secrets.json");
    writeFileSync(`${secrets}.lock`, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${secrets}.lock`, old, old);
    setLockWaitMs(250);
    try {
      expect(withFileLock(secrets, () => "written")).toBe("written");
    } finally {
      setLockWaitMs();
    }
  });

  it("a fresh lock held by another writer makes the write fail, not overwrite", () => {
    const env = join(dir, "env");
    writeFileSync(env, "A=1\n");
    writeFileSync(`${env}.lock`, "");
    // A holder that is still alive: the lock never turns stale while it waits.
    const later = new Date(Date.now() + 60_000);
    utimesSync(`${env}.lock`, later, later);
    const started = Date.now();
    expect(() => setEnvFileKey(env, "A", "2")).toThrow(/another Tidegap process/);
    // The default budget is 5 s: longer than a stale lock's 3 s.
    expect(Date.now() - started).toBeGreaterThanOrEqual(4_900);
    expect(readFileSync(env, "utf8")).toBe("A=1\n");
  }, 10_000);

  describe("stale temp files", () => {
    const HOUR = 3_600_000;
    const make = (name: string, ageMs: number) => {
      const p = join(dir, name);
      writeFileSync(p, "");
      const at = new Date(Date.now() - ageMs);
      utimesSync(p, at, at);
      return p;
    };

    it("writeFileAtomic removes its own stale temp siblings, not fresh ones or other files", () => {
      const target = join(dir, "channel-secrets.json");
      const old = make("channel-secrets.json.123.ab12cd34.tmp", HOUR);
      const fresh = make("channel-secrets.json.456.ef56ab78.tmp", 10_000);
      const other = make("other.json.1.2.tmp", HOUR);
      const bak = make("channel-secrets.json.bak", HOUR);
      const outside = mkdtempSync(join(tmpdir(), "tidegap-atomic-outside-"));
      try {
        const linked = join(outside, "keep.txt");
        writeFileSync(linked, "keep");
        const link = join(dir, "channel-secrets.json.9.deadbeef.tmp");
        symlinkSync(linked, link);
        const at = new Date(Date.now() - HOUR);
        utimesSync(linked, at, at);
        lutimesSync(link, at, at);
        writeFileAtomic(target, "{}\n");
        expect(readFileSync(target, "utf8")).toBe("{}\n");
        expect(existsSync(old)).toBe(false);
        expect(existsSync(fresh)).toBe(true);
        expect(existsSync(other)).toBe(true);
        expect(existsSync(bak)).toBe(true);
        expect(lstatSync(link).isSymbolicLink()).toBe(true);
        expect(readFileSync(linked, "utf8")).toBe("keep");
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });

    it("never throws: a folder read or an unlink that fails leaves the write intact", () => {
      const target = join(dir, "usage.json");
      const old = make("usage.json.1.2.tmp", HOUR);
      const real = { readdir: (d: string) => readdirSync(d), lstat: (p: string) => lstatSync(p) };
      expect(() =>
        sweepStaleTemps(target, Date.now(), { ...real, readdir: () => { throw new Error("EACCES"); }, unlink: () => {} }),
      ).not.toThrow();
      expect(() =>
        sweepStaleTemps(target, Date.now(), { ...real, unlink: () => { throw new Error("EPERM"); } }),
      ).not.toThrow();
      expect(existsSync(old)).toBe(true);
      sweepStaleTemps(target);
      expect(existsSync(old)).toBe(false);
    });
  });
});
