/**
 * The page server's readiness checks (`launchctl print`, `sysctl`) never
 * block a status read: they run in the background through a fake service
 * manager, a read takes the last answer with its age, and a first read with
 * no answer yet says "checking". The CLI's `tidegap status` keeps its
 * blocking probe (readiness tests).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LAST_TICK_META_KEY, mockGridFeed, TaskStore, TICK_SLEEP_META_KEY } from "@tidegap/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { gatherReadiness, type ReadinessCreds, type ServerReadiness } from "../src/readiness.js";
import { startUiServer, type UiServer } from "../src/ui/server.js";
import { serviceChecks, type CheckExec } from "../src/ui/service-check.js";

const NO_KEYS: ReadinessCreds = { claudeCodeDisabled: false };
const MACHINE = process.platform === "darwin" ? "Mac" : "computer";

/** A launchctl whose `print` answers `loaded` when released, or never; every call is counted. */
function manager() {
  let release!: () => void;
  let gate = new Promise<void>((r) => (release = r));
  const state = { calls: 0, loaded: true };
  const exec: CheckExec = async (cmd, args) => {
    state.calls++;
    if (cmd !== "launchctl" || args[0] !== "print") return { status: 0, stdout: "" };
    await gate;
    return state.loaded ? { status: 0, stdout: "last exit code = 0\n" } : { status: 113, stdout: "" };
  };
  return {
    exec,
    state,
    release: () => release(),
    hold: () => {
      gate = new Promise<void>((r) => (release = r));
    },
  };
}

function homeWithPlist(dir: string): string {
  const home = join(dir, "home");
  mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(join(home, "Library", "LaunchAgents", "com.tidegap.tick.plist"), "<plist/>");
  return home;
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("a readiness check in flight claims no state it has not checked", () => {
  const MIN = 60_000;
  const T = Date.parse("2026-12-05T13:08:00.000Z");
  let dir: string;
  let home: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-service-checking-"));
    home = homeWithPlist(dir);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** A ledger whose last tick was `ago` ms before T, with the tick's sleep reading when given. */
  function ledger(name: string, ago: number, sleep?: { boot_at: number; slept_ms: number }): string {
    const dbPath = join(dir, `${name}.db`);
    const store = new TaskStore({ dbPath });
    store.setMeta(LAST_TICK_META_KEY, new Date(T - ago).toISOString());
    if (sleep) store.setMeta(TICK_SLEEP_META_KEY, JSON.stringify({ ...sleep, at: T - ago }));
    store.close();
    return dbPath;
  }

  const read = (live: ReturnType<typeof serviceChecks>, dbPath: string, nowMs = T, extra: { sleepNow?: null; fresh?: boolean } = { sleepNow: null }) =>
    gatherReadiness({ dbPath, platform: "darwin", home, uid: 501, live, now: new Date(nowMs), creds: NO_KEYS, ...extra }) as Promise<ServerReadiness>;

  it("an unloaded service, last tick 20 min ago, on the first read: neither late nor fine, the answer says checking; the answer then says not loaded", async () => {
    const m = manager();
    m.state.loaded = false;
    const live = serviceChecks({ exec: m.exec });
    const db = ledger("stale", 20 * MIN);
    const first = await read(live, db);
    expect(first.problems).toEqual([]);
    expect(first.ready).toBe(true);
    expect(first.line).toBeNull();
    expect(first.checking).toBe("Checking whether the background service is running…");
    m.release();
    await settle();
    const second = await read(live, db, T + 1_000);
    expect(second.problems.map((p) => p.code)).toEqual(["daemon_not_loaded"]);
    expect(second.checking).toBeUndefined();
  });

  it("after Start it or an install (a fresh read), the kept answer is gone: the read says checking, not the old fact", async () => {
    const m = manager();
    const live = serviceChecks({ exec: m.exec });
    const db = ledger("fresh", 20 * MIN);
    await read(live, db);
    m.release();
    await settle();
    expect((await read(live, db, T + 1_000)).problems.map((p) => p.code)).toEqual(["daemon_stale"]);
    m.hold();
    const fresh = await read(live, db, T + 2_000, { sleepNow: null, fresh: true });
    expect(fresh.problems).toEqual([]);
    expect(fresh.checking).toBe("Checking whether the background service is running…");
    m.release();
  });

  it("a service on disk that never ticked: no \"first check within 5 minutes\" while the check runs", async () => {
    const m = manager();
    m.state.loaded = false;
    const r = await read(serviceChecks({ exec: m.exec }), join(dir, "none.db"));
    expect(r.notes).not.toContain("first tick within 5 minutes");
    expect(r.checking).toBe("Checking whether the background service is running…");
    m.release();
  });

  it("a recent tick decides alone: no checking while the check runs", async () => {
    const m = manager();
    const r = await read(serviceChecks({ exec: m.exec }), ledger("recent", 2 * MIN));
    expect(r.ready).toBe(true);
    expect(r.checking).toBeUndefined();
    m.release();
  });

  it("before the first sleep reading, a gap is not called late: the answer says checking; the reading then explains the gap", async () => {
    let releaseSleep!: () => void;
    const sleepGate = new Promise<void>((r) => (releaseSleep = r));
    const bootSec = Math.floor((T - 600 * MIN) / 1000);
    const wokeSec = Math.floor((T - 2 * MIN) / 1000);
    // Awake 600 - 28 min of the 598 min from boot to the wake: asleep 26 min, after the last tick.
    const awakeTicks = (598 - 26) * 60 * 24_000_000;
    const exec: CheckExec = async (cmd) => {
      if (cmd === "launchctl") return { status: 0, stdout: "last exit code = 0\n" };
      await sleepGate;
      return { status: 0, stdout: `{ sec = ${bootSec}, usec = 0 }\n{ sec = ${wokeSec}, usec = 0 }\n${awakeTicks}\n24000000\n` };
    };
    const live = serviceChecks({ exec });
    const db = ledger("slept", 30 * MIN, { boot_at: bootSec * 1000, slept_ms: 0 });
    await read(live, db, T, {});
    await settle();
    const first = await read(live, db, T + 500, {});
    expect(first.ticker.daemon).toBe("loaded");
    expect(first.problems).toEqual([]);
    expect(first.checking).toBe(`Checking whether the ${MACHINE} slept since the last check…`);
    releaseSleep();
    await settle();
    const second = await read(live, db, T + 1_000, {});
    expect(second.checking).toBeUndefined();
    expect(second.problems).toEqual([]);
    expect(second.ticker.recent).toBe(true);
    expect(second.ticker.slept_s).toBeGreaterThan(20 * 60);
  });

  it("no unit on disk is a checked fact: a pending sleep reading does not hide that tasks will not run", async () => {
    let releaseSleep!: () => void;
    const sleepGate = new Promise<void>((r) => (releaseSleep = r));
    const exec: CheckExec = async () => {
      await sleepGate;
      return { status: null };
    };
    const bare = join(dir, "bare-home");
    mkdirSync(bare, { recursive: true });
    const db = ledger("bare", 30 * MIN, { boot_at: T - 600 * MIN, slept_ms: 0 });
    const r = (await gatherReadiness({ dbPath: db, platform: "darwin", home: bare, uid: 501, live: serviceChecks({ exec }), now: new Date(T), creds: NO_KEYS })) as ServerReadiness;
    expect(r.ticker.daemon).toBe("not_installed");
    expect(r.checking).toBeUndefined();
    expect(r.ready).toBe(false);
    releaseSleep();
  });

  it("start() runs both checks before any read", async () => {
    const calls: string[] = [];
    const exec: CheckExec = async (cmd) => {
      calls.push(cmd);
      return { status: 0, stdout: "" };
    };
    serviceChecks({ exec }).start("darwin", home, { nowMs: T, uid: 501 });
    expect(calls.sort()).toEqual(["launchctl", "sysctl"]);
  });
});

describe("serviceChecks", () => {
  let dir: string;
  let home: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-service-check-"));
    home = homeWithPlist(dir);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const read = (live: ReturnType<typeof serviceChecks>, nowMs: number, extra: { fresh?: boolean; onCheckDone?: () => void } = {}) =>
    gatherReadiness({ dbPath: join(dir, "none.db"), platform: "darwin", home, uid: 501, live, now: new Date(nowMs), sleepNow: null, creds: NO_KEYS, ...extra }) as Promise<ServerReadiness>;

  it("a first read does not wait for the check: it says checking, and the check's end is announced", async () => {
    const m = manager();
    const live = serviceChecks({ exec: m.exec });
    let done = 0;
    const first = await read(live, 1_000, { onCheckDone: () => done++ });
    expect(first.ticker.daemon).toBe("installed");
    expect(first.service_check).toEqual({ state: "checking", age_s: null, line: "Checking whether the background service is running…" });
    expect(first.problems.map((p) => p.code)).not.toContain("daemon_not_loaded");
    m.release();
    await settle();
    expect(done).toBe(1);
    const second = await read(live, 3_000);
    expect(second.ticker.daemon).toBe("loaded");
    expect(second.service_check).toEqual({ state: "answered", age_s: 2, line: null });
    expect(m.state.calls).toBe(1);
  });

  it("the answer is reused for 30 s; after that the last answer comes back at once while a new check runs", async () => {
    const m = manager();
    const live = serviceChecks({ exec: m.exec });
    await read(live, 0);
    m.release();
    await settle();
    await read(live, 29_000);
    expect(m.state.calls).toBe(1);
    m.hold();
    m.state.loaded = false;
    const stale = await read(live, 31_000);
    expect(m.state.calls).toBe(2);
    expect(stale.ticker.daemon).toBe("loaded");
    expect(stale.service_check).toMatchObject({ state: "answered", age_s: 31 });
    m.release();
    await settle();
    expect((await read(live, 32_000)).ticker.daemon).toBe("installed_not_loaded");
  });

  it("a check past its timeout: the last answer with its age and the server's sentence; no new check before 30 s", async () => {
    const m = manager();
    const live = serviceChecks({ exec: m.exec, timeoutMs: 20 });
    await read(live, 0);
    m.release();
    await settle();
    m.hold();
    let done = 0;
    await read(live, 40_000, { onCheckDone: () => done++ });
    await new Promise((r) => setTimeout(r, 60));
    expect(done).toBe(1);
    const late = await read(live, 41_000);
    expect(late.ticker.daemon).toBe("loaded");
    expect(late.service_check).toEqual({ state: "no_answer", age_s: 41, line: `The ${MACHINE}'s service manager did not answer, so this is what it said 41 s ago.` });
    await read(live, 60_000);
    expect(m.state.calls).toBe(2);
  });

  it("no answer ever: the service counts as installed and the sentence says Tidegap cannot tell", async () => {
    const m = manager();
    const live = serviceChecks({ exec: m.exec, timeoutMs: 20 });
    await read(live, 0);
    await new Promise((r) => setTimeout(r, 60));
    const r = await read(live, 1_000);
    expect(r.ticker.daemon).toBe("installed");
    expect(r.service_check).toEqual({ state: "no_answer", age_s: null, line: `The ${MACHINE}'s service manager did not answer, so Tidegap cannot tell whether the background service is running.` });
  });

  it("a fresh read (after the server's own install) drops the last answer and checks again", async () => {
    const m = manager();
    const live = serviceChecks({ exec: m.exec });
    await read(live, 0);
    m.release();
    await settle();
    m.hold();
    const r = await read(live, 1_000, { fresh: true });
    expect(m.state.calls).toBe(2);
    expect(r.service_check).toMatchObject({ state: "checking" });
    m.release();
  });

  it("no unit on disk: no check runs and the answer has no service_check", async () => {
    const m = manager();
    const r = (await gatherReadiness({ dbPath: join(dir, "none.db"), platform: "darwin", home: join(dir, "empty"), live: serviceChecks({ exec: m.exec }), sleepNow: null, creds: NO_KEYS })) as ServerReadiness;
    expect(r.ticker.daemon).toBe("not_installed");
    expect(r.service_check).toBeUndefined();
    expect(m.state.calls).toBe(0);
  });
});

describe("the page server while the service manager hangs in a readiness check", () => {
  const TOKEN = "service-check-page-token-0123456789";
  let dir: string;
  let ui: UiServer;
  const m = manager();

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-service-check-srv-"));
    const home = homeWithPlist(dir);
    const assetDir = join(dir, "ui");
    mkdirSync(assetDir);
    writeFileSync(join(assetDir, "index.html"), "<!doctype html><title>tidegap</title>");
    const live = serviceChecks({ exec: m.exec });
    ui = await startUiServer({
      token: TOKEN,
      port: 0,
      dbPath: join(dir, "queue.db"),
      stateDir: dir,
      assetDir,
      feed: mockGridFeed(),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "installed",
      readiness: (r) => gatherReadiness({ dbPath: join(dir, "queue.db"), platform: "darwin", home, uid: 501, live, sleepNow: null, creds: NO_KEYS, ...r }),
    });
  });
  afterAll(async () => {
    m.release();
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const get = (path: string) => fetch(`${ui.url}${path}`, { headers: { authorization: `Bearer ${TOKEN}` } });

  it("the status view and the summary answer at once and say checking; once the manager answers, the next read has it", async () => {
    const started = Date.now();
    const [view, summary, status] = await Promise.all([get("api/view/status"), get("api/summary"), get("api/status")]);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect([view.status, summary.status, status.status]).toEqual([200, 200, 200]);
    const drawn = (await view.json()) as { state: string; tone: string; banner: unknown; dialog: { line: string; notes: string[] } };
    expect(drawn).toMatchObject({ state: "checking", tone: "checking", title: "Will tasks run?", line: "Checking the background service…", banner: null });
    expect(drawn.dialog.line).toBe("Checking whether the background service is running… This updates by itself when it answers.");
    expect(drawn.dialog.notes).toEqual([]);
    expect(((await summary.json()) as { readiness: ServerReadiness }).readiness.service_check).toMatchObject({ state: "checking" });
    expect(((await status.json()) as { readiness: ServerReadiness }).readiness.service_check).toMatchObject({ state: "checking" });
    expect(m.state.calls).toBe(1);
    m.release();
    await settle();
    const after = (await (await get("api/status")).json()) as { readiness: ServerReadiness };
    expect(after.readiness.ticker.daemon).toBe("loaded");
    expect(after.readiness.service_check).toMatchObject({ state: "answered", line: null });
    const redrawn = (await (await get("api/view/status")).json()) as { state: string; dialog: { line: string; notes: string[] } };
    expect(redrawn.state).toBe("run");
    expect(redrawn.dialog.notes).not.toContain("Checking whether the background service is running…");
  });
});
