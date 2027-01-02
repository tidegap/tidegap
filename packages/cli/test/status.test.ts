/**
 * `tidegap status` (coherence U4): the readiness lines and exit code over a
 * temp HOME and ledger. No real `launchctl` or `systemctl` runs.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LAST_TICK_META_KEY, TaskStore, writeTickRunners, writeTickSleep } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runStatus } from "../src/commands/status.js";
import { UPDATE_WORDS } from "../src/update/sentence.js";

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

// Updates plan U6 (KTD14): status prints the summary's `lines.update` after its
// last line, from the cache only. The cache is a file in the temp home.
describe("tidegap status and the release check", () => {
  const installed = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
  const cache = (latest: string | null) => {
    mkdirSync(join(home, ".tidegap"), { recursive: true });
    writeFileSync(join(home, ".tidegap", "update-check.json"), JSON.stringify({ checked_at: "2026-10-20T11:00:00.000Z", latest, error_at: null, error: null }));
  };
  const run = async (update: Record<string, unknown> = {}) => {
    const text = (await runStatus(opts({ update: { env: {}, ...update } }))).rendered;
    const json = JSON.parse((await runStatus(opts({ json: true, update: { env: {}, ...update } }))).rendered) as { update: Record<string, unknown> | null };
    return { text, last: text.split("\n").slice(-2), field: json.update };
  };

  it("status with each state: newer prints the sentence last; current, off and unknown print no line; --json carries the field", async () => {
    cache("99.0.0");
    const newer = await run({ kind: "npm-global" });
    expect(newer.last).toEqual(["", `Tidegap 99.0.0 is out. You have ${installed}. Run tidegap update.`]);
    expect(newer.field).toMatchObject({ state: "newer", latest: "99.0.0", installed, command: "tidegap update", restart_needed: false });
    // A copy with no one-step update: the sentence names no command.
    expect((await run({ kind: "source" })).last).toEqual(["", `Tidegap 99.0.0 is out. You have ${installed}. Update it the way you installed it.`]);

    const quiet = async (state: string, update: Record<string, unknown>) => {
      const r = await run({ kind: "npm-global", ...update });
      expect(r.field).toMatchObject({ state });
      expect(r.text, state).not.toMatch(/Tidegap \S+ is out|release check|npm registry|newest release/);
    };
    await quiet("off", { env: { TIDEGAP_UPDATE_CHECK: "off" } });
    cache(installed);
    await quiet("current", {});
    rmSync(join(home, ".tidegap", "update-check.json"));
    await quiet("unknown", {});
  });

  it("status with restart_needed prints the restart sentence (the page's words)", async () => {
    const r = await run({ running: "0.1.0", installed: () => "0.2.0" });
    expect(r.last).toEqual(["", UPDATE_WORDS.restart.replace("{installed}", "0.2.0").replace("{running}", "0.1.0")]);
  });

  it("an off key in the env file under the home also turns it off", async () => {
    cache("99.0.0");
    mkdirSync(join(home, ".config", "tidegap"), { recursive: true });
    writeFileSync(join(home, ".config", "tidegap", "env"), "DO_NOT_TRACK=1\n");
    const res = await runStatus(opts({ json: true }));
    expect((JSON.parse(res.rendered) as { update: { state: string } }).update.state).toBe("off");
  });
});

describe("runs that hold back another one", () => {
  const db = () => join(home, "q.db");
  const row = (taskId: string) =>
    ({ taskId, status: "scheduled", enqueuedAt: NOW.toISOString(), scheduledFor: NOW.toISOString(), deadline: "2026-10-21T12:00:00.000Z", region: "DE", bodyJson: JSON.stringify({ type: "provider_call", provider: "anthropic", model: "m", prompt: "p" }) }) as never;

  it("names a running row no tick is recorded for, and the command that ends it; --json has the same fact", async () => {
    const store = new TaskStore({ dbPath: db() });
    store.upsert(row("t-old"));
    expect(store.claimScheduled("t-old")).toBe(true);
    store.close();
    const res = await runStatus(opts({ db: db() }));
    expect(res.rendered).toContain("Held run:   t-old is running, but no tick is recorded for it. If nothing runs it any more, run `tidegap queue cancel t-old`.");
    const json = JSON.parse((await runStatus(opts({ db: db(), json: true }))).rendered) as { held_runs: unknown };
    expect(json.held_runs).toEqual([{ task_id: "t-old", state: "no_owner" }]);
  });

  it("says nothing about a run that its tick or no child holds", async () => {
    const store = new TaskStore({ dbPath: db() });
    store.upsert(row("t-run"));
    const owner = { id: "tick-a", pid: 99_999_999, started_at: NOW.toISOString() };
    expect(store.claimRun("t-run", { owner, now: NOW.getTime(), describe: () => ({ long: false, event: { kind: "dispatched", details: { tick: owner } } }) }).claimed).toBe(true);
    store.close();
    expect((await runStatus(opts({ db: db() }))).rendered).not.toContain("Held run:");
  });

  it("a list of running tasks that cannot be read: tasks will not run, the command that clears it, exit 1; --json says the same", async () => {
    const store = new TaskStore({ dbPath: db() });
    store.setMeta(LAST_TICK_META_KEY, new Date(NOW.getTime() - 30_000).toISOString());
    writeTickRunners(store, { at: new Date(NOW.getTime() - 30_000).toISOString(), providers: ["anthropic"], claude_lookup: "done" });
    store.setMeta("run_register", "{ cut");
    store.close();
    const why = "Tasks will not run: the list of running tasks in the ledger cannot be read, so no task starts; when no earlier task runs any more, `tidegap queue cancel --release` clears the list.";
    const res = await runStatus(opts({ db: db() }));
    expect(res.exitCode).toBe(1);
    expect(res.rendered).toContain(why);
    expect(res.rendered).not.toContain("Tasks will run.");
    expect(JSON.parse((await runStatus(opts({ db: db(), json: true }))).rendered)).toMatchObject({ ready: false, line: why, run_register_error: why, held_runs: [] });
  });
});
