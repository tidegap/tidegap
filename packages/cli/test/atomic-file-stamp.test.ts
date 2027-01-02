/**
 * A lock holder's stamp ("<pid> <monotonic ms>\n") is never empty on disk,
 * not even for a holder killed in the middle of a touch: a reader that finds
 * an empty lock cannot tell a dead holder from a live one and falls back to
 * the mtime rule, so a killed holder's lock would block for the whole stale
 * time instead of being taken over at once. A failed write stands in for the
 * kill between the touch's two syscalls.
 */

import * as fs from "node:fs";
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, writeSync: vi.fn(actual.writeSync) };
});

import { holderStaleness, tryFileLock } from "../src/atomic-file.js";

const STAMP = new RegExp(`^${process.pid} \\d+\\n$`);

describe("atomic-file: the holder's stamp", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-stamp-"));
  });
  afterEach(() => {
    vi.mocked(fs.writeSync).mockClear();
    rmSync(dir, { recursive: true, force: true });
  });

  it("a touch whose write never lands leaves the previous stamp, not an empty lock", () => {
    const target = join(dir, "session");
    const lock = tryFileLock(target, 10_000, holderStaleness(10_000))!;
    expect(lock).toBeDefined();
    const before = readFileSync(`${target}.lock`, "utf8");
    expect(before).toMatch(STAMP);
    vi.mocked(fs.writeSync).mockImplementationOnce(() => {
      throw new Error("killed between the touch's syscalls");
    });
    lock.touch();
    expect(readFileSync(`${target}.lock`, "utf8")).toBe(before);
    lock.release();
  });

  it("a touch replaces a longer text in full and still moves the mtime", () => {
    const target = join(dir, "session");
    const lock = tryFileLock(target, 10_000, holderStaleness(10_000))!;
    writeFileSync(`${target}.lock`, `${"9".repeat(40)} ${"9".repeat(40)}\n`);
    const hourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(`${target}.lock`, hourAgo, hourAgo);
    lock.touch();
    expect(readFileSync(`${target}.lock`, "utf8")).toMatch(STAMP);
    expect(statSync(`${target}.lock`).mtimeMs).toBeGreaterThan(hourAgo.getTime() + 3_000_000);
    lock.release();
  });

  it("a half-way lock never names a wrong holder: a stamp over a longer old text, or a cut first stamp, falls back to the mtime", () => {
    const { stamp, isStale } = holderStaleness(10_000);
    const fresh = stamp();
    const old = `${"9".repeat(12)} ${"9".repeat(15)}\n`;
    // Between the write and the cut: the new stamp, then the old text's tail.
    expect(isStale(fresh + old.slice(fresh.length), 0)).toBeUndefined();
    // A first stamp cut inside the pid or before the clock.
    expect(isStale(fresh.slice(0, 3), 0)).toBeUndefined();
    expect(isStale(`${process.pid} `, 0)).toBeUndefined();
    // One holder's stamps never get shorter, so its own touch never leaves a tail.
    expect(stamp().length).toBeGreaterThanOrEqual(fresh.length);
  });
});
