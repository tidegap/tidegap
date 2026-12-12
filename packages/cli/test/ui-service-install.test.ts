/**
 * `POST /api/service/install`, the page's "Start it with the Mac": the code
 * of `tidegap install` with the service manager stubbed (as the install
 * tests do), one run at a time, the outcome kept for the status view, and
 * never for an extension.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { mockGridFeed, TaskStore } from "@tidegap/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { handleApi, postBodyKind, type ApiContext } from "../src/ui/api.js";
import { ClientRegistry } from "../src/ui/clients.js";
import { startUiServer, type UiServer } from "../src/ui/server.js";
import { tryFileLock } from "../src/atomic-file.js";
import { SERVICE_INSTALLS_PER_MINUTE, ServiceInstaller } from "../src/ui/service-install.js";
import type { PlatformExec } from "../src/platform/index.js";

const MACHINE = process.platform === "darwin" ? "Mac" : "computer";
/** A launcher whose files exist: this node and this test file. */
const LAUNCHER = [process.execPath, fileURLToPath(import.meta.url)];

/** A launchctl that answers `print` with `loaded` and `bootstrap` with `boot`; every call is recorded. */
function launchctl(state: { loaded: boolean; boot: number }, calls: string[][]): PlatformExec {
  return (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "launchctl" && args[0] === "print") return { status: state.loaded ? 0 : 113, stdout: "", stderr: "" };
    if (cmd === "launchctl" && args[0] === "bootstrap") {
      if (state.boot === 0) state.loaded = true;
      return { status: state.boot, stdout: "", stderr: state.boot === 0 ? "" : "Bootstrap failed: 5: Input/output error" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
}

/** `exec` with `launchctl <on>` held until `release()`: a service manager that answers late, or never. `held` once a call waits. */
function gated(exec: PlatformExec, on = "bootstrap"): { exec: PlatformExec; release: () => void; held: () => boolean } {
  let release!: () => void;
  let waiting = false;
  const gate = new Promise<void>((r) => (release = r));
  return {
    release,
    held: () => waiting,
    exec: async (cmd, args) => {
      if (args[0] === on) {
        waiting = true;
        await gate;
      }
      return exec(cmd, args);
    },
  };
}

const tick = () => new Promise((r) => setImmediate(r));

describe("ServiceInstaller", () => {
  let dir: string;
  let store: TaskStore;
  let ctx: ApiContext;
  let calls: string[][];
  let state: { loaded: boolean; boot: number };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-service-install-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    calls = [];
    state = { loaded: false, boot: 0 };
    const installer = new ServiceInstaller({
      launcher: LAUNCHER,
      dbPath: join(dir, "queue.db"),
      install: { platform: "macos", home: join(dir, "home"), uid: 501, mode: "server", exec: launchctl(state, calls) },
    });
    ctx = { store, dbPath: join(dir, "queue.db"), feed: mockGridFeed(), defaultRegion: "FR", quota: () => ({}), daemonStatus: () => "not_installed", serviceInstall: installer };
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const install = () => handleApi(ctx, "POST", "/api/service/install", new URLSearchParams());
  const statusInstall = async () => ((await handleApi(ctx, "GET", "/api/view/status", new URLSearchParams())).body as { install: unknown }).install;

  it("the route takes no body and answers POST only", async () => {
    expect(postBodyKind("/api/service/install")).toBe("none");
    expect((await handleApi(ctx, "GET", "/api/service/install", new URLSearchParams())).status).toBe(405);
  });

  it("installs and loads the background service with the page's launcher; the outcome reaches the status view", async () => {
    expect(await statusInstall()).toBeNull();
    const res = await install();
    expect(res).toEqual({ status: 200, body: { state: "done", line: `The background service now starts with the ${MACHINE}.` } });
    const plist = join(dir, "home", "Library", "LaunchAgents", "com.tidegap.tick.plist");
    expect(existsSync(plist)).toBe(true);
    expect(calls.some((c) => c[0] === "launchctl" && c[1] === "bootstrap" && c[2] === "gui/501")).toBe(true);
    expect(await statusInstall()).toEqual({ state: "done", line: `The background service now starts with the ${MACHINE}.` });
  });

  it("already installed: says so and changes nothing", async () => {
    await install();
    calls.length = 0;
    const res = await install();
    expect(res).toEqual({ status: 200, body: { state: "done", line: `It was already set to start with the ${MACHINE}.` } });
    expect(calls.some((c) => c[1] === "bootstrap")).toBe(false);
  });

  it("refused by the service manager: 409 with one sentence and the command, no path or launchctl text", async () => {
    state.boot = 5;
    const res = await install();
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: `The background service is written but the ${MACHINE}'s service manager did not start it. Run this in a terminal to see why:`, code: "refused", command: "tidegap install" });
    expect(await statusInstall()).toMatchObject({ state: "failed", command: "tidegap install" });
  });

  it("a second click while one runs is refused; the first finishes", async () => {
    const first = install();
    const second = await install();
    expect(second).toEqual({ status: 409, body: { error: "Tidegap is setting it up now. Wait a moment.", code: "busy" } });
    expect((await first).status).toBe(200);
  });

  it("the status view greys the button while it runs", async () => {
    ctx.readiness = async () => ({
      ready: false,
      problems: [{ code: "no_daemon", message: "m", fix: "tidegap install" }],
      line: "l",
      notes: [],
      ticker: { daemon: "not_installed", last_tick_at: null, interval_s: 60, recent: false, slept_s: 0, last_exit: null },
      runners: { source: "unknown", providers: [], unknown: [] },
    });
    const first = install();
    const view = (await handleApi(ctx, "GET", "/api/view/status", new URLSearchParams())).body as { dialog: { problems: { fixes: { kind: string; state?: unknown }[] }[] } };
    expect(view.dialog.problems[0]!.fixes.find((f) => f.kind === "install")!.state).toEqual({ allowed: false, reason: "Tidegap is setting it up now." });
    await first;
  });

  it("a service manager that answers late holds up nothing: other routes answer meanwhile, the status view shows it running, the click ends done", async () => {
    const slow = gated(launchctl(state, calls));
    const installer = new ServiceInstaller({ launcher: LAUNCHER, dbPath: ctx.dbPath, install: { platform: "macos", home: join(dir, "home"), uid: 501, mode: "server", exec: slow.exec } });
    ctx.serviceInstall = installer;
    const first = install();
    await tick();
    expect(installer.running).toBe(true);
    expect(await statusInstall()).toEqual({ state: "running", line: "Setting it up…" });
    expect((await handleApi(ctx, "GET", "/api/summary", new URLSearchParams())).status).toBe(200);
    slow.release();
    expect((await first).status).toBe(200);
    expect(installer.running).toBe(false);
    expect(await statusInstall()).toEqual({ state: "done", line: `The background service now starts with the ${MACHINE}.` });
  });

  it("a service manager that never answers: the click answers 504 after its timeout; the button stays grey until the run ends, which then writes the real outcome", async () => {
    const hung = gated(launchctl(state, calls));
    const installer = new ServiceInstaller({ launcher: LAUNCHER, dbPath: ctx.dbPath, timeoutMs: 20, install: { platform: "macos", home: join(dir, "home"), uid: 501, mode: "server", exec: hung.exec } });
    ctx.serviceInstall = installer;
    const res = await install();
    const line = `The ${MACHINE}'s service manager did not answer in time. This shows the result when it does; to finish it yourself, run this in a terminal:`;
    expect(res).toEqual({ status: 504, body: { error: line, code: "timeout", command: "tidegap install" } });
    expect(await statusInstall()).toEqual({ state: "failed", line, command: "tidegap install" });
    expect(installer.running).toBe(true);
    expect((await install()).body).toMatchObject({ code: "busy" });
    hung.release();
    await vi.waitFor(() => expect(installer.running).toBe(false));
    expect(await statusInstall()).toEqual({ state: "done", line: `The background service now starts with the ${MACHINE}.` });
  });

  it("another installer (a terminal, another page server) holds the install lock: busy, the last outcome stays, nothing written, launchctl never called", async () => {
    const data = join(dir, "home", ".tidegap");
    mkdirSync(data, { recursive: true });
    const held = tryFileLock(join(data, "install"))!;
    try {
      expect(await install()).toEqual({ status: 409, body: { error: "Tidegap is setting it up now. Wait a moment.", code: "busy" } });
      expect(await statusInstall()).toBeNull();
      expect(existsSync(join(dir, "home", "Library", "LaunchAgents"))).toBe(false);
      expect(calls).toEqual([]);
    } finally {
      held.release();
    }
    expect((await install()).status).toBe(200);
  });

  it("two page servers click at once: one installs, the other is busy, launchd gets one bootstrap", async () => {
    const slow = gated(launchctl(state, calls));
    const make = () => new ServiceInstaller({ launcher: LAUNCHER, dbPath: ctx.dbPath, install: { platform: "macos", home: join(dir, "home"), uid: 501, mode: "server", exec: slow.exec } });
    const [a, b] = [make(), make()];
    const first = a.install();
    await vi.waitFor(() => expect(existsSync(join(dir, "home", ".tidegap", "install.lock"))).toBe(true));
    expect((await b.install()).body).toMatchObject({ code: "busy" });
    slow.release();
    expect((await first).status).toBe(200);
    expect(calls.filter((c) => c[1] === "bootstrap")).toHaveLength(1);
  });

  it("at most 5 a minute", async () => {
    for (let i = 0; i < SERVICE_INSTALLS_PER_MINUTE; i++) expect((await install()).status).toBe(200);
    const res = await install();
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ code: "rate_limited" });
  });

  it("a launcher the service could not run is refused before anything is written", async () => {
    const home = join(dir, "home");
    const refused = async (launcher: string[]) => {
      ctx.serviceInstall = new ServiceInstaller({ launcher, dbPath: ctx.dbPath, install: { platform: "macos", home, uid: 501, mode: "server", exec: launchctl(state, calls) } });
      return install();
    };
    expect(await refused([process.execPath, join(dir, "gone", "index.js")])).toEqual({
      status: 409,
      body: { error: "Tidegap cannot find the program it runs from, so the background service could not start it. Run this in a terminal to see why:", code: "refused", command: "tidegap install" },
    });
    expect(await refused(["tidegap"])).toMatchObject({ status: 409, body: { code: "refused" } });
    const documents = join(home, "Documents", "tidegap");
    mkdirSync(documents, { recursive: true });
    writeFileSync(join(documents, "index.js"), "");
    const guarded = await refused([process.execPath, join(documents, "index.js")]);
    expect(guarded).toMatchObject({ status: 409, body: { code: "refused", command: "tidegap install" } });
    expect((guarded.body as { error: string }).error).toMatch(/^Tidegap runs from a folder macOS guards/);
    expect(existsSync(join(home, "Library", "LaunchAgents"))).toBe(false);
    expect(calls).toEqual([]);
    expect(await statusInstall()).toMatchObject({ state: "failed", command: "tidegap install" });
  });

  it("a key file linked into a folder macOS guards: the install neither opens nor creates it, and the answer says so", async () => {
    const home = join(dir, "home");
    const envFile = join(home, ".config", "tidegap", "env");
    mkdirSync(join(home, ".config", "tidegap"), { recursive: true });
    mkdirSync(join(home, "Documents"), { recursive: true });
    symlinkSync(join(home, "Documents", "tidegap-env"), envFile);
    ctx.serviceInstall = new ServiceInstaller({
      launcher: LAUNCHER,
      dbPath: ctx.dbPath,
      guard: { home, platform: "darwin" },
      install: { platform: "macos", home, uid: 501, mode: "server", exec: launchctl(state, calls) },
    });
    const res = await install();
    expect(res.status).toBe(200);
    const line = (res.body as { line: string }).line;
    expect(line).toMatch(new RegExp(`^The background service now starts with the ${MACHINE}\\. Tidegap did not create its key file: ~/\\.config/tidegap/env links into ~/Documents, a folder macOS guards`));
    expect(readdirSync(join(home, "Documents"))).toEqual([]);
    expect(await statusInstall()).toEqual({ state: "done", line });
  });

  it("without the page's guard (the CLI), the install creates the key file template 0600", async () => {
    await install();
    const envFile = join(dir, "home", ".config", "tidegap", "env");
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
  });

  it("where no service manager can start it, the route is not there", async () => {
    ctx.serviceInstall = new ServiceInstaller({ launcher: LAUNCHER, dbPath: ctx.dbPath, install: { platform: "windows" } });
    expect((await install()).status).toBe(404);
  });
});

describe("the install route through the server", () => {
  const TOKEN = "service-install-page-token-0123456789";
  let dir: string;
  let ui: UiServer;
  let ext: string;
  let mac: string;
  const calls: string[][] = [];
  const manager = launchctl({ loaded: false, boot: 0 }, calls);
  let hold: ReturnType<typeof gated> | undefined;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-service-install-srv-"));
    const assetDir = join(dir, "ui");
    mkdirSync(assetDir);
    writeFileSync(join(assetDir, "index.html"), "<!doctype html><title>tidegap</title>");
    const registry = new ClientRegistry(dir);
    ext = registry.add({ name: "Chrome", kind: "extension" }).token;
    mac = registry.add({ name: "Mac", kind: "macos" }).token;
    const serviceInstall = new ServiceInstaller({
      launcher: LAUNCHER,
      dbPath: join(dir, "queue.db"),
      install: { platform: "macos", home: join(dir, "home"), uid: 501, mode: "server", exec: (cmd, args) => (hold ? hold.exec(cmd, args) : manager(cmd, args)) },
    });
    ui = await startUiServer({ token: TOKEN, port: 0, dbPath: join(dir, "queue.db"), stateDir: dir, assetDir, feed: mockGridFeed(), defaultRegion: "FR", quota: () => ({}), daemonStatus: () => "unknown", serviceInstall });
  });
  afterAll(async () => {
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const get = (path: string) => fetch(`${ui.url}${path}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const post = (token: string, origin?: string, body?: string) =>
    fetch(`${ui.url}api/service/install`, { method: "POST", headers: { authorization: `Bearer ${token}`, ...(origin ? { origin } : {}) }, ...(body ? { body } : {}) });

  it("an extension token gets 403 and nothing runs; a body gets 400; the page and the Mac app may install", async () => {
    expect((await post(ext, "chrome-extension://abcdefghijklmnop")).status).toBe(403);
    expect((await post(ext)).status).toBe(403);
    expect((await post(mac, "chrome-extension://abcdefghijklmnop")).status).toBe(403);
    expect(calls).toEqual([]);
    expect((await post(TOKEN, undefined, "{}")).status).toBe(400);
    expect((await post(TOKEN)).status).toBe(200);
    expect((await post(mac)).status).toBe(200);
  });

  it("while launchctl hangs inside an install, the server answers the status view and the summary at once", async () => {
    hold = gated(manager, "print");
    try {
      const first = post(TOKEN);
      await vi.waitFor(() => expect(hold!.held()).toBe(true));
      const started = Date.now();
      const [status, summary] = await Promise.all([get("api/view/status"), get("api/summary")]);
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(status.status).toBe(200);
      expect(summary.status).toBe(200);
      expect(((await status.json()) as { install: unknown }).install).toEqual({ state: "running", line: "Setting it up…" });
      hold.release();
      expect((await first).status).toBe(200);
    } finally {
      hold?.release();
      hold = undefined;
    }
  });
});
