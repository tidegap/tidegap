/** `writeUsageCache` removes the stale temp files a killed statusline writer left (batch 43, U4). */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readUsageCache, writeUsageCache } from "../src/usage/cache.js";
import { recordStatusline } from "../src/usage/statusline.js";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "usage");
const SETTINGS = { disabled: false, oauth: false };

describe("usage cache temp sweep", () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-usage-cache-"));
    path = join(dir, "usage.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const temp = (name: string, ageMs: number) => {
    const p = join(dir, name);
    writeFileSync(p, "");
    const at = new Date(Date.now() - ageMs);
    utimesSync(p, at, at);
    return p;
  };

  it("a statusline write removes a temp file 1 hour old and keeps one 10 seconds old (AE5)", () => {
    const old = temp("usage.json.123.1700000000000.tmp", 3_600_000);
    const fresh = temp("usage.json.456.1700000000001.tmp", 10_000);
    const written = recordStatusline(readFileSync(join(FIX, "statusline-input.json"), "utf8"), { settings: SETTINGS, cachePath: path });
    expect(written).toBe(true);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(readUsageCache(path).claude.statusline?.data.five_hour?.pct).toBe(72);
  });

  it("the statusline path that skips the write (same reading within 30 s) removes nothing", () => {
    const input = readFileSync(join(FIX, "statusline-input.json"), "utf8");
    const now = new Date();
    expect(recordStatusline(input, { settings: SETTINGS, cachePath: path, now })).toBe(true);
    const old = temp("usage.json.123.1700000000000.tmp", 3_600_000);
    expect(recordStatusline(input, { settings: SETTINGS, cachePath: path, now: new Date(now.getTime() + 5_000) })).toBe(false);
    expect(existsSync(old)).toBe(true);
  });

  it("40 stale temp files: one write removes 32, the next the rest", () => {
    for (let i = 0; i < 40; i++) temp(`usage.json.1.${1700000000000 + i}.tmp`, 3_600_000);
    const temps = () => readdirSync(dir).filter((n) => n.endsWith(".tmp")).length;
    writeUsageCache({ version: 1, claude: {} }, path);
    expect(temps()).toBe(8);
    writeUsageCache({ version: 1, claude: {} }, path);
    expect(temps()).toBe(0);
  });
});
