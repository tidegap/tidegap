/**
 * `tidegap status` (coherence U4): the readiness lines and exit code over a
 * temp HOME and ledger. No real `launchctl` or `systemctl` runs.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LAST_TICK_META_KEY, TaskStore, writeTickRunners, writeTickSleep } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runStatus } from "../src/commands/status.js";

const NOW = new Date("2026-10-20T12:00:00.000Z");

let home: string;
let dbPath: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tidegap-status-"));
  dbPath = join(home, ".tidegap", "queue.db");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const opts = (extra: Record<string, unknown> = {}) => ({
  home,
  db: dbPath,
  now: NOW,
  platform: "darwin" as const,
  exec: () => ({ status: null }),
  creds: { claudeCodeDisabled: false },
  claudeLookup: { path: "", isExecutable: () => false, loginShell: async () => undefined },
  ...extra,
});

describe("tidegap status", () => {
  it("in a clean home exits 1, names tidegap install, and creates no ledger", async () => {
    const res = await runStatus(opts());
    expect(res.exitCode).toBe(1);
    expect(res.rendered).toContain("Daemon:     not installed");
    expect(res.rendered).toContain("Last tick:  never");
    expect(res.rendered).toContain("Tasks will not run: no tick daemon. Run `tidegap install`.");
    expect(existsSync(dbPath)).toBe(false);
  });

  it("with a fresh tick and runner snapshot exits 0 and says tasks will run", async () => {
    const store = new TaskStore({ dbPath: join(home, "q.db") });
    store.setMeta(LAST_TICK_META_KEY, new Date(NOW.getTime() - 30_000).toISOString());
    writeTickRunners(store, { at: new Date(NOW.getTime() - 30_000).toISOString(), providers: ["anthropic", "claude-code"], claude_lookup: "done" });
    store.close();
    const res = await runStatus(opts({ db: join(home, "q.db") }));
    expect(res.exitCode).toBe(0);
    expect(res.rendered).toContain("Runners:    anthropic, claude-code (from the last tick)");
    expect(res.rendered).toContain("Tasks will run.");
  });

  it("a gap the Mac slept through: tasks will run, with the sleep note; --json carries slept_s", async () => {
    mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(join(home, "Library", "LaunchAgents", "com.tidegap.tick.plist"), "<plist/>");
    const at = NOW.getTime() - 21 * 60_000;
    const store = new TaskStore({ dbPath: join(home, "q.db") });
    store.setMeta(LAST_TICK_META_KEY, new Date(at).toISOString());
    writeTickSleep(store, { boot_at: 1_000, slept_ms: 0 }, new Date(at));
    store.close();
    const sleepNow = { boot_at: 1_000, slept_ms: 19 * 60_000 };
    const res = await runStatus(opts({ db: join(home, "q.db"), sleepNow }));
    expect(res.rendered).toContain("Note:       the tick daemon paused while the Mac slept (about 19 minutes)");
    expect(res.rendered).toContain("Tasks will run.");
    const json = JSON.parse((await runStatus(opts({ db: join(home, "q.db"), sleepNow, json: true }))).rendered) as { ticker: { slept_s: number } };
    expect(json.ticker.slept_s).toBe(19 * 60);
    // The age counts awake time only, as on the page: 21 minutes minus 19 asleep.
    expect(res.rendered).toContain(`Last tick:  2 min ago (${new Date(at).toISOString()})`);
  });

  it("Last tick reads like the page: just now, N min ago, N h ago, N days ago", async () => {
    const lastTick = async (msAgo: number) => {
      const store = new TaskStore({ dbPath: join(home, "q.db") });
      store.setMeta(LAST_TICK_META_KEY, new Date(NOW.getTime() - msAgo).toISOString());
      store.close();
      return /^Last tick: {2}(.*) \(/m.exec((await runStatus(opts({ db: join(home, "q.db") }))).rendered)?.[1];
    };
    expect(await lastTick(20_000)).toBe("just now");
    expect(await lastTick(59 * 60_000)).toBe("59 min ago");
    expect(await lastTick(90 * 60_000)).toBe("2 h ago");
    expect(await lastTick(47 * 3_600_000)).toBe("47 h ago");
    expect(await lastTick(72 * 3_600_000)).toBe("3 days ago");
  });

  it("--json prints the readiness object", async () => {
    const res = await runStatus(opts({ json: true }));
    const parsed = JSON.parse(res.rendered) as Record<string, unknown>;
    expect(parsed).toHaveProperty("ready", false);
    expect(parsed).toHaveProperty("problems");
    expect(parsed).toHaveProperty("line");
  });
});
