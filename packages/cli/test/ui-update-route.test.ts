/**
 * The page's Update button (updates plan U10): `POST /api/update` through a
 * real server in a temp home, with the update code's plan over a fake world
 * (a fake npm global copy or source checkout, a fake host) and a fake
 * spawner. One test starts a real detached fake worker (a node script this
 * test wrote) to stop the server under it; it is the only process a test
 * starts, and the only one it may signal. No real install, no network.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockGridFeed } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { holderStaleness, tryFileLock } from "../src/atomic-file.js";
import { RESTART_NEEDED } from "../src/ui/api.js";
import { ClientRegistry } from "../src/ui/clients.js";
import { startUiServer, type UiServer } from "../src/ui/server.js";
import { PageUpdater, UPDATE_STARTS_PER_WINDOW, workerEnv, type PageUpdaterOptions, type WorkerSpawner } from "../src/ui/update-route.js";
import { defaultAppPath } from "../src/update/app.js";
import { updateSource, type UpdateView } from "../src/update/cache.js";
import { extensionDir } from "../src/update/extension.js";
import type { UpdateHost } from "../src/update/host.js";
import { interruptedLine, readUpdateRun, UPDATE_LOCK_FILE, UPDATE_LOCK_STALE_MS, UPDATE_RUN_FILE } from "../src/update/run-file.js";
import type { UpdateContext, UpdateExec } from "../src/update/run.js";
import type { ProcessProbe } from "../src/update/services.js";
import type { PagePlan } from "../src/update/worker.js";
import { words } from "../src/update/words.js";

const PAGE = "page-token-update-0123456789";
const EXT_ORIGIN = "chrome-extension://abcdefghijklmnop";
const CONFIRM = { "x-tidegap-confirm": "update" };
const INSTALLED = "1.0.0";

let root: string;
let home: string;
let tidegapHome: string;
let ui: UiServer | undefined;
let mac: string;
let ext: string;
let taskRunning: boolean;
let spawned: { argv: string[]; env: NodeJS.ProcessEnv; log: string }[];
/** Pids of the processes this file started, the only ones it may signal. */
const ours: number[] = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(process.env.TIDEGAP_TEST_TMP_ROOT || tmpdir(), "ui-update-")));
  home = join(root, "home");
  tidegapHome = join(home, ".tidegap");
  mkdirSync(tidegapHome, { recursive: true });
  taskRunning = false;
  spawned = [];
  const registry = new ClientRegistry(tidegapHome);
  mac = registry.add({ name: "Mac", kind: "macos" }).token;
  ext = registry.add({ name: "Chrome", kind: "extension" }).token;
});
afterEach(async () => {
  vi.useRealTimers();
  await ui?.close();
  ui = undefined;
  for (const pid of ours.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already ended
    }
  }
  rmSync(root, { recursive: true, force: true });
});

/** A copy of the CLI at `dir` (its package.json and entry script). */
function copyAt(dir: string): string {
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: INSTALLED }));
  writeFileSync(join(dir, "dist", "index.js"), "");
  return join(dir, "dist", "index.js");
}

/** An npm global copy: `<prefix>/bin/node` and `<prefix>/lib/node_modules/@tidegap/cli`. */
function npmGlobal(): { node: string; script: string } {
  const node = join(root, "prefix", "bin", "node");
  mkdirSync(join(root, "prefix", "bin"), { recursive: true });
  writeFileSync(node, "");
  return { node, script: copyAt(join(root, "prefix", "lib", "node_modules", "@tidegap", "cli")) };
}

/** A source checkout. */
function sourceCheckout(): string {
  const repo = join(root, "src", "tidegap");
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(repo, "pnpm-workspace.yaml"), "");
  return copyAt(join(repo, "packages", "cli"));
}

const host = (): UpdateHost => ({
  liveWork: () => (taskRunning ? { why: "runs", ids: ["t-1"] } : undefined),
  holdWork: () => expect.unreachable(),
  defaultDbPath: () => join(root, "data", "queue.db"),
  reloadPendingFile: "reload-pending",
  dispatcher: () => undefined,
  startedAt: () => undefined,
  args: () => undefined,
});

const fakeSpawn: WorkerSpawner = (argv, env, log) => {
  spawned.push({ argv, env, log });
  return 4242;
};

/** The update code's plan over the fake world of a copy at `script` run by `node`. */
function updater(copy: { node: string; script: string }, extra: Partial<PageUpdaterOptions> = {}, update: Partial<UpdateContext> = {}): PageUpdater {
  return new PageUpdater({
    running: () => INSTALLED,
    tidegapHome,
    update: {
      home,
      platform: "darwin",
      env: { PATH: "/usr/bin:/bin" },
      envFile: null,
      argv1: copy.script,
      execPath: copy.node,
      exec: async () => ({ status: null, stdout: "", stderr: "not faked" }),
      kill: () => {
        throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      },
      tmpDir: root,
      readService: () => undefined,
      host: host(),
      ...update,
    },
    spawn: fakeSpawn,
    env: { PATH: "/usr/bin:/bin", HOME: home, ANTHROPIC_API_KEY: "sk-test-x", TIDEGAP_TELEGRAM_BOT_TOKEN: "1:x", TIDEGAP_UPDATE_CHECK: "on", NPM_TOKEN: "kept-for-npmrc" },
    ...extra,
  });
}

/** A server over this temp home whose `update` field reads the real run file. */
async function serve(opts: { updater?: PageUpdater; view?: Partial<UpdateView> } = {}): Promise<UiServer> {
  const source = updateSource({ running: INSTALLED, installed: () => INSTALLED, kind: "npm-global", cachePath: join(tidegapHome, "update-check.json"), env: {}, envFile: null });
  ui = await startUiServer({
    token: PAGE,
    dbPath: join(root, "data", "queue.db"),
    stateDir: tidegapHome,
    assetDir: root,
    feed: mockGridFeed(),
    defaultRegion: "FR",
    quota: () => ({}),
    daemonStatus: () => "unknown",
    pollMs: 50,
    update: () => ({ ...source(), ...opts.view }),
    ...(opts.updater ? { updater: opts.updater } : {}),
  });
  return ui;
}

interface Call {
  token?: string;
  origin?: string;
  headers?: Record<string, string>;
  body?: string;
}
async function click(call: Call = {}): Promise<{ status: number; body: Record<string, any> }> {
  const headers: Record<string, string> = { authorization: `Bearer ${call.token ?? PAGE}`, "content-type": "application/json", ...(call.headers ?? CONFIRM) };
  if (call.origin) headers.origin = call.origin;
  const res = await fetch(`${ui!.url}api/update`, { method: "POST", headers, body: call.body ?? JSON.stringify({ target: "cli" }) });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, any>) : {} };
}
async function summaryRun(): Promise<Record<string, any> | undefined> {
  const res = await fetch(`${ui!.url}api/summary`, { headers: { authorization: `Bearer ${PAGE}` } });
  return ((await res.json()) as { update?: { run?: Record<string, any> } }).update?.run;
}
const runFile = () => JSON.parse(readFileSync(join(tidegapHome, UPDATE_RUN_FILE), "utf8")) as Record<string, any>;

describe("POST /api/update: who may click", () => {
  it("scenario 1: an extension origin gets 403 whatever the token, and an extension token gets 403; nothing is planned", async () => {
    const plan = vi.fn(async (): Promise<PagePlan> => ({ kind: "busy" }));
    await serve({ updater: new PageUpdater({ running: () => INSTALLED, tidegapHome, plan, spawn: fakeSpawn }) });
    for (const call of [{ origin: EXT_ORIGIN }, { token: mac, origin: EXT_ORIGIN }, { token: ext, origin: EXT_ORIGIN }, { token: ext }]) {
      expect((await click(call)).status).toBe(403);
    }
    expect(plan).not.toHaveBeenCalled();
    expect(spawned).toEqual([]);
  });

  it("scenario 2: no confirm header, or another value, gets 403 for the page and the Mac app; nothing is planned", async () => {
    const plan = vi.fn(async (): Promise<PagePlan> => ({ kind: "busy" }));
    await serve({ updater: new PageUpdater({ running: () => INSTALLED, tidegapHome, plan, spawn: fakeSpawn }) });
    for (const token of [PAGE, mac]) {
      for (const headers of [{}, { "x-tidegap-confirm": "yes" }] as Record<string, string>[]) {
        expect(await click({ token, headers })).toEqual({ status: 403, body: { error: "missing confirm header", code: "confirm_header" } });
      }
    }
    expect(plan).not.toHaveBeenCalled();
    // With the header, the Mac app's token reaches the plan.
    expect((await click({ token: mac })).status).toBe(409);
    expect(plan).toHaveBeenCalledTimes(1);
  });

  it("the body names nothing but the target: a version, a package, a path or a command is 400; {} is the CLI; app and extension reach their plan", async () => {
    const plan = vi.fn(async (): Promise<PagePlan> => ({ kind: "busy" }));
    await serve({ updater: new PageUpdater({ running: () => INSTALLED, tidegapHome, plan, spawn: fakeSpawn }) });
    for (const key of ["version", "package", "path", "command", "argv"]) {
      expect(await click({ body: JSON.stringify({ target: "cli", [key]: "x" }) })).toEqual({ status: 400, body: { error: `unknown field ${key}` } });
    }
    expect((await click({ body: JSON.stringify({ target: "daemon" }) })).status).toBe(400);
    expect(plan).not.toHaveBeenCalled();
    expect((await click({ body: "{}" })).status).toBe(409);
    for (const target of ["app", "extension"]) expect((await click({ body: JSON.stringify({ target }) })).status).toBe(409);
    expect(plan.mock.calls.map((c) => (c as unknown[])[0])).toEqual(["cli", "app", "extension"]);
  });
});

describe("POST /api/update: what a click does", () => {
  it("scenario 3: a running task (or a held tick lock) gets 409 with a sentence true for both, and nothing starts", async () => {
    taskRunning = true;
    await serve({ updater: updater(npmGlobal()) });
    expect(await click()).toEqual({ status: 409, body: { error: words.pageBusy, code: "task_running" } });
    expect(spawned).toEqual([]);
  });

  it("scenario 4: a source checkout gets 200 with its sentence and step, and nothing spawns", async () => {
    const script = sourceCheckout();
    await serve({ updater: updater({ node: process.execPath, script }) });
    const res = await click();
    expect(res).toEqual({ status: 200, body: { state: "printed", line: words.source(join(root, "src", "tidegap", "packages", "cli", "dist", "index.js")), command: "Run git pull && pnpm build in the checkout." } });
    expect(spawned).toEqual([]);
  });

  it("an npm global copy: the worker starts with the copy's node and script, no shell, a scrubbed environment; 202 with the run", async () => {
    const copy = npmGlobal();
    await serve({ updater: updater(copy) });
    const res = await click();
    expect(res.status).toBe(202);
    expect(res.body.run).toMatchObject({ state: "running", target: "", step: "starting", line: words.pageStarting, ended_at: null });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.argv).toEqual([copy.node, copy.script, "update", "--worker"]);
    expect(spawned[0]!.log).toBe(join(tidegapHome, "logs", "update.log"));
    expect(spawned[0]!.env).toEqual({ PATH: "/usr/bin:/bin", HOME: home, TIDEGAP_UPDATE_CHECK: "on", NPM_TOKEN: "kept-for-npmrc" });
    expect(runFile()).toMatchObject({ state: "running", worker: { pid: 4242, at: expect.any(String) } });
    // The answer never carries the pid, and the lock is released for the worker.
    expect(JSON.stringify(res.body)).not.toContain("4242");
    const lock = tryFileLock(join(tidegapHome, UPDATE_LOCK_FILE), UPDATE_LOCK_STALE_MS, holderStaleness(UPDATE_LOCK_STALE_MS));
    expect(lock).toBeDefined();
    lock!.release();
  });

  it("scenario 6: a second click while the update lock is held (a terminal update) gets 409 busy, and nothing is planned", async () => {
    const plan = vi.fn(async (): Promise<PagePlan> => ({ kind: "busy" }));
    await serve({ updater: new PageUpdater({ running: () => INSTALLED, tidegapHome, plan, spawn: fakeSpawn }) });
    const lock = tryFileLock(join(tidegapHome, UPDATE_LOCK_FILE), UPDATE_LOCK_STALE_MS, holderStaleness(UPDATE_LOCK_STALE_MS));
    try {
      expect(await click()).toEqual({ status: 409, body: { error: words.updateBusy, code: "busy" } });
      expect(plan).not.toHaveBeenCalled();
    } finally {
      lock!.release();
    }
  });

  it("a second click while the page's worker runs gets 409 with the run, and nothing starts again", async () => {
    // The worker 4242 is alive, started when recorded, and runs `update --worker`.
    const probe: ProcessProbe = { alive: (pid) => pid === 4242, startedAt: () => runFile().worker.at, args: () => "node /x/dist/index.js update --worker" };
    await serve({ updater: updater(npmGlobal(), { probe }) });
    expect((await click()).status).toBe(202);
    const second = await click();
    expect(second.status).toBe(409);
    expect(second.body).toMatchObject({ error: words.updateBusy, code: "busy", run: { state: "running", step: "starting" } });
    expect(spawned).toHaveLength(1);
  });

  it("app and extension targets: the worker starts with a constant argv, 202; a second click while it runs gets 409; the extension token gets 403", async () => {
    const copy = npmGlobal();
    for (const [target, flag] of [["app", "--app"], ["extension", "--extension"]] as const) {
      const probe: ProcessProbe = { alive: (pid) => pid === 4242, startedAt: () => runFile().worker.at, args: () => `node /x/dist/index.js update --worker ${flag}` };
      await serve({ updater: updater(copy, { probe }) });
      expect((await click({ token: ext, body: JSON.stringify({ target }) })).status).toBe(403);
      // A running task holds back the CLI, not the archives.
      taskRunning = true;
      const res = await click({ body: JSON.stringify({ target }) });
      taskRunning = false;
      expect(res.status).toBe(202);
      expect(spawned.at(-1)!.argv).toEqual([copy.node, copy.script, "update", "--worker", flag]);
      const second = await click({ token: mac, body: JSON.stringify({ target }) });
      expect(second.status).toBe(409);
      expect(second.body).toMatchObject({ code: "busy", run: { state: "running" } });
      await ui?.close();
      ui = undefined;
      rmSync(join(tidegapHome, UPDATE_RUN_FILE), { force: true });
    }
    expect(spawned).toHaveLength(2);
  });

  it("app and extension targets already at the service copy's version: 200 with the sentence, and no worker starts; an older one starts it", async () => {
    const bundle = defaultAppPath(home);
    const chrome = extensionDir(tidegapHome, "chrome");
    mkdirSync(join(bundle, "Contents"), { recursive: true });
    mkdirSync(chrome, { recursive: true });
    const place = (version: string) => {
      writeFileSync(join(bundle, "Contents", "Info.plist"), JSON.stringify({ CFBundleIdentifier: "com.tidegap.mac", CFBundleShortVersionString: version }));
      writeFileSync(join(chrome, "manifest.json"), JSON.stringify({ version }));
    };
    const exec: UpdateExec = async (cmd, args) =>
      cmd === "plutil" ? { status: 0, stdout: `${JSON.parse(readFileSync(args[5]!, "utf8"))[args[1]!]}\n`, stderr: "" } : { status: 1, stdout: "", stderr: `unexpected ${cmd}` };
    // The server runs another version than the copy on disk: the copy's counts, as the worker runs it.
    await serve({ updater: updater(npmGlobal(), { running: () => "0.9.0" }, { exec }) });
    place(INSTALLED);
    expect(await click({ token: mac, body: JSON.stringify({ target: "app" }) })).toEqual({ status: 200, body: { state: "printed", line: words.appCurrent(INSTALLED, bundle, INSTALLED, undefined), command: "" } });
    expect(await click({ body: JSON.stringify({ target: "extension" }) })).toEqual({ status: 200, body: { state: "printed", line: words.extensionCurrent("Chrome", INSTALLED, chrome, INSTALLED), command: "" } });
    expect(spawned).toEqual([]);
    expect(existsSync(join(tidegapHome, UPDATE_RUN_FILE))).toBe(false);
    place("0.9.0");
    expect((await click({ token: mac, body: JSON.stringify({ target: "app" }) })).status).toBe(202);
    expect(spawned).toHaveLength(1);
  });

  it(`at most ${UPDATE_STARTS_PER_WINDOW} attempts per 10 minutes reach the update code; the next gets 429 until the window moves`, async () => {
    let now = Date.parse("2026-12-25T10:00:00Z");
    const plan = vi.fn(async (): Promise<PagePlan> => ({ kind: "printed", line: "x", command: "y" }));
    await serve({ updater: new PageUpdater({ running: () => INSTALLED, tidegapHome, plan, spawn: fakeSpawn, now: () => new Date(now) }) });
    for (let i = 0; i < UPDATE_STARTS_PER_WINDOW; i++) expect((await click()).status).toBe(200);
    const limited = await click();
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ code: "rate_limited", retry_after_s: 600 });
    expect(plan).toHaveBeenCalledTimes(UPDATE_STARTS_PER_WINDOW);
    now += 10 * 60_000;
    expect((await click()).status).toBe(200);
  });

  it("scenario 7: restart_needed refuses the Update route and POST /api/service/install with the restart sentence", async () => {
    const plan = vi.fn(async (): Promise<PagePlan> => ({ kind: "busy" }));
    await serve({ updater: new PageUpdater({ running: () => INSTALLED, tidegapHome, plan, spawn: fakeSpawn }), view: { installed: "1.1.0", restart_needed: true } });
    expect(await click()).toEqual({ status: 409, body: { error: RESTART_NEEDED, code: "restart_needed" } });
    const res = await fetch(`${ui!.url}api/service/install`, { method: "POST", headers: { authorization: `Bearer ${PAGE}` } });
    expect([res.status, await res.json()]).toEqual([409, { error: RESTART_NEEDED, code: "restart_needed" }]);
    expect(plan).not.toHaveBeenCalled();
  });

  it("a plan that throws answers 500 with the command, names no path, and leaves the lock free", async () => {
    await serve({ updater: new PageUpdater({ running: () => INSTALLED, tidegapHome, plan: async () => Promise.reject(new Error(`EACCES ${root}`)), spawn: fakeSpawn }) });
    const res = await click();
    expect(res).toEqual({ status: 500, body: { error: words.pageInternal, code: "internal", command: "tidegap update" } });
    const lock = tryFileLock(join(tidegapHome, UPDATE_LOCK_FILE), UPDATE_LOCK_STALE_MS, holderStaleness(UPDATE_LOCK_STALE_MS));
    expect(lock).toBeDefined();
    lock!.release();
  });
});

describe("the run file: a running file is running only while a live process continues it", () => {
  const write = (run: Record<string, unknown>) => writeFileSync(join(tidegapHome, UPDATE_RUN_FILE), JSON.stringify(run));
  const RUNNING = { state: "running", target: "1.1.0", step: "install", line: "", started_at: new Date().toISOString(), ended_at: null };

  it("a stale file (no lock, the worker's pid gone) reads as failed with the step it stopped at", async () => {
    const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    ours.push(gone.pid!);
    await new Promise((resolve) => gone.on("exit", resolve));
    write({ ...RUNNING, worker: { pid: gone.pid, at: new Date().toISOString() } });
    expect(readUpdateRun(tidegapHome)).toEqual({ ...RUNNING, state: "failed", line: interruptedLine("install") });
  });

  it("a worker pid that another process has now (another start time and command) reads as failed", () => {
    write({ ...RUNNING, worker: { pid: process.pid, at: new Date().toISOString() } });
    expect(readUpdateRun(tidegapHome)?.state).toBe("failed");
  });

  it("a pid another process holds is looked up once: later reads of the same file run no ps", () => {
    const calls: string[] = [];
    const probe = { alive: () => true, startedAt: (pid: number) => (calls.push(`lstart ${pid}`), "2026-12-01T00:00:00.000Z"), args: (pid: number) => (calls.push(`args ${pid}`), "node other.js") };
    write({ ...RUNNING, worker: { pid: 4242, at: new Date().toISOString() } });
    expect(readUpdateRun(tidegapHome, { probe })?.state).toBe("failed");
    const first = calls.length;
    expect(first).toBeGreaterThan(0);
    expect(readUpdateRun(tidegapHome, { probe })?.state).toBe("failed");
    expect(readUpdateRun(tidegapHome, { probe })?.state).toBe("failed");
    expect(calls.length).toBe(first);
  });

  it("a file left by a killed terminal update (no worker, no lock) reads as failed; a held lock reads as running", () => {
    write(RUNNING);
    expect(readUpdateRun(tidegapHome)?.state).toBe("failed");
    const lock = tryFileLock(join(tidegapHome, UPDATE_LOCK_FILE), UPDATE_LOCK_STALE_MS, holderStaleness(UPDATE_LOCK_STALE_MS));
    try {
      expect(readUpdateRun(tidegapHome)).toEqual(RUNNING);
    } finally {
      lock!.release();
    }
  });

  it("a run that ended is shown for 24 hours, then the field's run is null; the worker's pid is never in it", () => {
    const ended = Date.parse("2026-12-25T10:00:00Z");
    write({ ...RUNNING, state: "done", line: "Updated.", ended_at: new Date(ended).toISOString(), worker: { pid: 4242, at: "x" } });
    expect(readUpdateRun(tidegapHome, { now: () => new Date(ended + 3_600_000) })).toEqual({ ...RUNNING, state: "done", line: "Updated.", ended_at: new Date(ended).toISOString() });
    expect(readUpdateRun(tidegapHome, { now: () => new Date(ended + 25 * 3_600_000) })).toBeNull();
  });

  it("the worker's environment keeps the user's and npm's keys and drops the provider and Tidegap keys", () => {
    expect(workerEnv({ PATH: "/bin", OPENAI_API_KEY: "x", AWS_SECRET_ACCESS_KEY: "x", TIDEGAP_DEFAULT_MODEL: "x", TIDEGAP_RUNTIME_DIR: "/r", TIDEGAP_QA_SERVICE_MANAGER: "700", npm_config_prefix: "/p" })).toEqual({ PATH: "/bin", TIDEGAP_RUNTIME_DIR: "/r", npm_config_prefix: "/p" });
  });
});

describe("scenario 5: the page server stops during the run", () => {
  it("the detached worker ends on its own, and a new server reports its run from update-run.json", async () => {
    // The fake worker: waits for the go file, then writes the end as the real one does (a temp file and a rename) and exits.
    const worker = join(root, "fake-worker.mjs");
    const go = join(root, "go");
    writeFileSync(
      worker,
      `import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
const [file, go] = [${JSON.stringify(join(tidegapHome, UPDATE_RUN_FILE))}, ${JSON.stringify(go)}];
const timer = setInterval(() => {
  if (!existsSync(go)) return;
  clearInterval(timer);
  const run = JSON.parse(readFileSync(file, "utf8"));
  delete run.worker;
  writeFileSync(file + ".tmp", JSON.stringify({ ...run, state: "done", target: "1.1.0", step: "restart", line: "Updated to 1.1.0.", ended_at: new Date().toISOString() }));
  renameSync(file + ".tmp", file);
}, 20);
setTimeout(() => process.exit(3), 20000).unref();
`,
    );
    const realSpawn: WorkerSpawner = (argv, env) => {
      const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: "ignore", env });
      child.unref();
      ours.push(child.pid!);
      return child.pid!;
    };
    const plan = async (): Promise<PagePlan> => ({ kind: "worker", argv: [process.execPath, worker, "update", "--worker"] });
    await serve({ updater: new PageUpdater({ running: () => INSTALLED, tidegapHome, plan, spawn: realSpawn, env: { PATH: process.env.PATH ?? "" } }) });
    expect((await click()).status).toBe(202);
    const pid = ours[ours.length - 1]!;
    // The real probe vets the live worker: its pid, its start time and `update --worker`.
    expect(await summaryRun()).toMatchObject({ state: "running", step: "starting" });
    await ui!.close();
    ui = undefined;
    writeFileSync(go, "");
    await vi.waitFor(
      () => {
        expect(() => process.kill(pid, 0)).toThrow();
      },
      { timeout: 10_000, interval: 50 },
    );
    await serve();
    expect(await summaryRun()).toMatchObject({ state: "done", target: "1.1.0", line: "Updated to 1.1.0." });
  });
});
