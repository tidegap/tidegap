/**
 * `POST /api/service/install`, the page's "Start it with the Mac": runs the
 * code of `tidegap install` without a prompt. The click is the person's yes,
 * as Connect Claude Code is. One run at a time, at most 5 a minute per
 * server, and one install at a time on this machine: a second page, the Mac
 * app or `tidegap install` in a terminal holds the install lock, and the click
 * answers busy. The install never blocks the event loop, so every other
 * route keeps answering; past {@link SERVICE_INSTALL_TIMEOUT_MS} the
 * click answers that it did not finish, and the outcome takes the real result
 * when the run ends. The outcome sentence stays for the status view, so every
 * open page and the Mac window show what happened. A launcher the service could not
 * run (missing, or in a folder macOS guards) is refused, where the command
 * warns. The install code is the program's: it loads on the first click,
 * so the page server's bundle carries no copy of it.
 */

import { homedir } from "node:os";

import type { InstallArtifacts, InstallOptions } from "../commands/install.js";
import type { GuardOptions } from "../providers/macos-privacy.js";
import { currentPlatform } from "../platform/index.js";
import type { ApiResponse } from "./api.js";
import { rateLimited, SlidingWindowLimiter } from "./rate-limit.js";
import { machine } from "./views/words.js";

/** Most installs per minute, per server. */
export const SERVICE_INSTALLS_PER_MINUTE = 5;

/** How long the click waits for the install before it answers that the service manager did not answer. */
export const SERVICE_INSTALL_TIMEOUT_MS = 60_000;

/** The answer while another install (a page, the Mac app or a terminal) runs. */
const BUSY_LINE = "Tidegap is setting it up now. Wait a moment.";

/** The command a person runs when the page cannot do it. */
export const INSTALL_COMMAND = "tidegap install";

/** What the last install from this server did. */
export interface InstallOutcome {
  state: "running" | "done" | "failed";
  /** One sentence for the person. */
  line: string;
  at: string;
}

export interface ServiceInstallOptions {
  /** The `tidegap` launcher the background service runs (the one Start it uses). */
  launcher: string[];
  dbPath: string;
  /** The page server's guard: a key file in or linked into a folder macOS guards is left alone. */
  guard?: GuardOptions;
  /** Test seams of the install code: the platform, its home, uid and the service manager's exec. */
  install?: Pick<InstallOptions, "platform" | "home" | "uid" | "exec" | "mode">;
  now?: () => Date;
  /** Default {@link SERVICE_INSTALL_TIMEOUT_MS} (tests). */
  timeoutMs?: number;
}

/** Why the page does not set up a launcher the service could not run. */
const LAUNCHER_LINES: Readonly<Record<"missing" | "guarded", string>> = {
  missing: "Tidegap cannot find the program it runs from, so the background service could not start it. Run this in a terminal to see why:",
  guarded:
    "Tidegap runs from a folder macOS guards (Documents, Desktop, Downloads or iCloud Drive), where the background service would stop. Run this in a terminal to see how to move it:",
};

/** One run's answer: whether it worked, its sentence, and whether the cause is Tidegap's own (500). */
interface Answer {
  ok: boolean;
  line: string;
  internal?: boolean;
}

/** The install code's answer in plain words, and whether it worked. */
function outcomeOf(result: InstallArtifacts): Answer {
  const where = machine();
  if (result.exitCode !== 0 || !result.load || !result.load.ok) {
    return { ok: false, line: `The background service is written but the ${where}'s service manager did not start it. Run this in a terminal to see why:` };
  }
  switch (result.load.action) {
    case "unchanged":
      return { ok: true, line: `It was already set to start with the ${where}.` };
    case "deferred":
      return { ok: true, line: "Saved. Tidegap is at work now, so the background service keeps its earlier settings. Do this again when no task runs." };
    default:
      return { ok: true, line: `The background service now starts with the ${where}.` };
  }
}

/** {@link outcomeOf}; a run that worked also names why the guard kept it from the key file (a failed one ends on its command). */
function answerOf(result: InstallArtifacts): Answer {
  const answer = outcomeOf(result);
  return answer.ok && result.envFileGuarded ? { ...answer, line: `${answer.line} Tidegap did not create its key file: ${result.envFileGuarded}` } : answer;
}

/** One server's "Start it with the Mac": its runs and its last outcome. */
export class ServiceInstaller {
  private outcome: InstallOutcome | null = null;
  private inFlight = false;
  private readonly limiter = new SlidingWindowLimiter(SERVICE_INSTALLS_PER_MINUTE, 60_000);

  constructor(private readonly opts: ServiceInstallOptions) {}

  private get platform() {
    return this.opts.install?.platform ?? currentPlatform();
  }

  /** False where no service manager can start it (Windows): the button is never drawn. */
  get supported(): boolean {
    return this.platform !== "windows";
  }

  /** The last outcome, or null before the first click. */
  get last(): InstallOutcome | null {
    return this.outcome;
  }

  /** True from the click until the install code returns, also after the click stopped waiting for it. */
  get running(): boolean {
    return this.inFlight;
  }

  private stamp(): string {
    return (this.opts.now?.() ?? new Date()).toISOString();
  }

  /** Run the install once; a second click while one runs, here or in another installer, is refused. */
  async install(): Promise<ApiResponse> {
    if (!this.supported) return { status: 404, body: { error: "not found" } };
    if (this.inFlight) return BUSY;
    const wait = this.limiter.check("install", (this.opts.now?.() ?? new Date()).getTime());
    if (wait !== undefined) return rateLimited(wait);
    const before = this.outcome;
    this.inFlight = true;
    this.outcome = { state: "running", line: "Setting it up…", at: this.stamp() };
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), this.opts.timeoutMs ?? SERVICE_INSTALL_TIMEOUT_MS);
    });
    const run = this.run().finally(() => (this.inFlight = false));
    const end = await Promise.race([run, timedOut]);
    clearTimeout(timer);
    if (end === "timeout") {
      const line = `The ${machine()}'s service manager did not answer in time. This shows the result when it does; to finish it yourself, run this in a terminal:`;
      // The run keeps going and writes the real outcome over this one when it ends.
      this.outcome = { state: "failed", line, at: this.stamp() };
      return { status: 504, body: { error: line, code: "timeout", command: INSTALL_COMMAND } };
    }
    if (end === "busy") {
      this.outcome = before;
      return BUSY;
    }
    if (end.ok) return { status: 200, body: { state: "done", line: end.line } };
    return end.internal
      ? { status: 500, body: { error: end.line, code: "internal", command: INSTALL_COMMAND } }
      : { status: 409, body: { error: end.line, code: "refused", command: INSTALL_COMMAND } };
  }

  /** The install code's run; sets the outcome when it ends. "busy" when another installer holds the lock (outcome untouched). */
  private async run(): Promise<Answer | "busy"> {
    let answer: Answer;
    try {
      const { launcherProblem, runInstall } = await import("../program.js");
      const problem = launcherProblem(this.opts.launcher, this.platform, this.opts.install?.home ?? homedir());
      answer = problem
        ? { ok: false, line: LAUNCHER_LINES[problem] }
        : answerOf(
            await runInstall({
              launcher: this.opts.launcher,
              dbPath: this.opts.dbPath,
              load: true,
              ...(this.opts.guard ? { guard: this.opts.guard } : {}),
              ...this.opts.install,
            }),
          );
    } catch (err) {
      if (err instanceof Error && err.name === "InstallBusyError") return "busy";
      // The error can name paths; the page needs only the fact and the command.
      answer = { ok: false, line: "Tidegap could not set it up. Run this in a terminal to see why:", internal: true };
    }
    this.outcome = { state: answer.ok ? "done" : "failed", line: answer.line, at: this.stamp() };
    return answer;
  }
}

const BUSY: ApiResponse = { status: 409, body: { error: BUSY_LINE, code: "busy" } };
