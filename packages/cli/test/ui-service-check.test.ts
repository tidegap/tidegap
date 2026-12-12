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

import { mockGridFeed } from "@tidegap/core";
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
    const drawn = (await view.json()) as { dialog: { notes: string[] } };
    expect(drawn.dialog.notes).toContain("Checking whether the background service is running…");
    expect(((await summary.json()) as { readiness: ServerReadiness }).readiness.service_check).toMatchObject({ state: "checking" });
    expect(((await status.json()) as { readiness: ServerReadiness }).readiness.service_check).toMatchObject({ state: "checking" });
    expect(m.state.calls).toBe(1);
    m.release();
    await settle();
    const after = (await (await get("api/status")).json()) as { readiness: ServerReadiness };
    expect(after.readiness.ticker.daemon).toBe("loaded");
    expect(after.readiness.service_check).toMatchObject({ state: "answered", line: null });
    const redrawn = (await (await get("api/view/status")).json()) as { dialog: { notes: string[] } };
    expect(redrawn.dialog.notes).not.toContain("Checking whether the background service is running…");
  });
});
