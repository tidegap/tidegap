/**
 * `POST /api/update`, the page's and the Mac app's Update button (updates
 * plan U10, KTD4). The server lets through only the page token or a `macos`
 * client token, never an extension origin, and only with the confirm header
 * (`server.ts`); this route then refuses while a run is live (409), allows
 * {@link UPDATE_STARTS_PER_WINDOW} attempts per {@link UPDATE_START_WINDOW_MS}
 * (429), takes the update lock (409 while a terminal or another page holds
 * it), and asks the update code what a click does. The body names no
 * version, package, path or command: the code of `tidegap update` decides.
 *
 * - A task or a tick runs: 409, and nothing starts.
 * - A kind `tidegap update` only explains: 200 with its sentence and step.
 * - An app or extension files with nothing to install: 200 with the sentence.
 * - An install: `tidegap update --worker` with the services' copy, an argv
 *   (no shell), detached in its own session, its output in
 *   `logs/update.log`, an environment without the provider and Tidegap keys.
 *   The route writes the first state of `update-run.json` with the worker's
 *   pid and start time, releases the lock (the worker takes it), and answers
 *   202 with the run.
 *
 * The update code loads on the first click (`entries/update.js`, its own
 * bundle), so the page server's bundle carries no copy of it.
 */

import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";

import { holderStaleness, tryFileLock } from "../atomic-file.js";
import { underTest } from "../env.js";
import type { UpdateRun } from "../update/cache.js";
import type { UpdateContext } from "../update/run.js";
import type { ProcessProbe } from "../update/services.js";
import { readUpdateRun, UPDATE_LOCK_FILE, UPDATE_LOCK_STALE_MS, writeUpdateRunFile, type UpdateTarget } from "../update/run-file.js";
import { NOT_FOR_TOOLS } from "../update/tool-env.js";
import type { PagePlan } from "../update/worker.js";
import { pageWords as words } from "../update/page-words.js";
import type { ApiResponse } from "./api.js";
import { rateLimited, SlidingWindowLimiter } from "./rate-limit.js";

/** The header a click sends; a cross-site form cannot send a custom header, and a cross-site fetch with one needs a preflight that gets no CORS answer. */
export const UPDATE_CONFIRM_HEADER = "x-tidegap-confirm";
export const UPDATE_CONFIRM_VALUE = "update";

/** Attempts (each reaches the update code) per window, per page server. */
export const UPDATE_STARTS_PER_WINDOW = 3;
export const UPDATE_START_WINDOW_MS = 10 * 60_000;

/** The plan touches the lock this often while it asks npm and the service manager. */
const LOCK_TOUCH_MS = 5_000;

/**
 * The Tidegap keys a worker keeps from the deny list: the release check's
 * off switch and where the runtime folder is. Never the QA service manager:
 * the update code does not read it, and a worker runs real launchctl.
 */
const KEPT = new Set(["TIDEGAP_UPDATE_CHECK", "TIDEGAP_RUNTIME_DIR"]);

/** The worker's environment: this server's (the user's, never a request's) without the provider and Tidegap keys. */
export function workerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => KEPT.has(k) || !NOT_FOR_TOOLS.test(k)));
}

/** Starts `argv` detached with `env`, output to `logPath`; returns the pid. */
export type WorkerSpawner = (argv: string[], env: NodeJS.ProcessEnv, logPath: string) => number;

/** The real spawner: its own session, no shell, no stdin. Under a test runner it never spawns. */
export const defaultWorkerSpawner: WorkerSpawner = (argv, env, logPath) => {
  if (underTest()) throw new Error("not run under a test runner");
  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
  const fd = openSync(logPath, "a", 0o600);
  try {
    const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: ["ignore", fd, fd], env, windowsHide: true });
    child.on("error", () => {});
    child.unref();
    if (!child.pid) throw new Error(`${argv[0]} did not start`);
    return child.pid;
  } finally {
    closeSync(fd);
  }
};

export interface PageUpdaterOptions {
  /** The version this server runs. */
  running: () => string;
  tidegapHome: string;
  /** The plan of a target: default the update code's, loaded on the first click. */
  plan?: (target: UpdateTarget) => Promise<PagePlan>;
  /** Test seams of the update code (host, exec, the service reader). */
  update?: Partial<UpdateContext>;
  spawn?: WorkerSpawner;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  /** How a worker's pid is vetted; default `ps`. */
  probe?: ProcessProbe;
}

/** One server's Update button. */
export class PageUpdater {
  private readonly limiter = new SlidingWindowLimiter(UPDATE_STARTS_PER_WINDOW, UPDATE_START_WINDOW_MS);

  constructor(private readonly opts: PageUpdaterOptions) {}

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  /** The field's run (null, or a run whose dead worker reads as failed). */
  run(): UpdateRun | null {
    return readUpdateRun(this.opts.tidegapHome, { now: () => this.now(), ...(this.opts.probe ? { probe: this.opts.probe } : {}) });
  }

  private plan(target: UpdateTarget): Promise<PagePlan> {
    if (this.opts.plan) return this.opts.plan(target);
    return import("../entries/update.js").then((m) => m.pageUpdatePlan(this.opts.running(), { tidegapHome: this.opts.tidegapHome, ...this.opts.update }, target));
  }

  /** One click on the Update of `target`. */
  async start(target: UpdateTarget = "cli"): Promise<ApiResponse> {
    const home = this.opts.tidegapHome;
    const live = this.run();
    if (live?.state === "running") return { status: 409, body: { error: words.updateBusy, code: "busy", run: live } };
    const wait = this.limiter.check("update", this.now().getTime());
    if (wait !== undefined) return rateLimited(wait);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const lock = tryFileLock(join(home, UPDATE_LOCK_FILE), UPDATE_LOCK_STALE_MS, holderStaleness(UPDATE_LOCK_STALE_MS));
    if (!lock) return { status: 409, body: { error: words.updateBusy, code: "busy" } };
    const timer = setInterval(() => lock.touch(), LOCK_TOUCH_MS);
    timer.unref();
    try {
      const plan = await this.plan(target);
      switch (plan.kind) {
        case "busy":
          return { status: 409, body: { error: words.pageBusy, code: "task_running" } };
        case "printed":
          return { status: 200, body: { state: "printed", line: plan.line, command: plan.command } };
        case "refused":
          return { status: 409, body: { error: plan.line, code: "refused", command: plan.command } };
        case "worker": {
          const pid = (this.opts.spawn ?? defaultWorkerSpawner)(plan.argv, workerEnv(this.opts.env ?? process.env), join(home, "logs", "update.log"));
          // The worker's start as the clock reads it, for the vetting by `ps` (not the test clock).
          const worker = { pid, at: new Date().toISOString() };
          // Written while the lock is held, before the worker can take it: the worker's own writes come after this one.
          const run: UpdateRun = { state: "running", target: "", step: "starting", line: words.pageStarting, started_at: this.now().toISOString(), ended_at: null };
          writeUpdateRunFile(home, { ...run, worker });
          return { status: 202, body: { run } };
        }
      }
    } catch {
      // The error can name paths; the page needs the fact and the command.
      return { status: 500, body: { error: words.pageInternal, code: "internal", command: "tidegap update" } };
    } finally {
      clearInterval(timer);
      lock.release();
    }
  }
}
