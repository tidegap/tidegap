/**
 * `POST /api/service/install`, the page's "Start it with the Mac": runs the
 * code of `tidegap install` without a prompt. The click is the person's yes,
 * as Connect Claude Code is. One run at a time, at most 5 a minute per
 * server. The outcome sentence stays for the status view, so every open page
 * and the Mac window show what happened.
 */

import { runInstall, type InstallArtifacts, type InstallOptions } from "../commands/install.js";
import { currentPlatform } from "../platform/index.js";
import type { ApiResponse } from "./api.js";
import { rateLimited, SlidingWindowLimiter } from "./rate-limit.js";
import { machine } from "./views/words.js";

/** Most installs per minute, per server. */
export const SERVICE_INSTALLS_PER_MINUTE = 5;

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
  /** Test seams of the install code: the platform, its home, uid and the service manager's exec. */
  install?: Pick<InstallOptions, "platform" | "home" | "uid" | "exec" | "mode">;
  now?: () => Date;
}

/** The install code's answer in plain words, and whether it worked. */
function outcomeOf(result: InstallArtifacts): { ok: boolean; line: string } {
  const where = machine();
  if (result.exitCode !== 0 || !result.load || !result.load.ok) {
    return { ok: false, line: `The ${where}'s service manager did not start it. Run this in a terminal to see why:` };
  }
  switch (result.load.action) {
    case "unchanged":
      return { ok: true, line: `It was already set to start with the ${where}.` };
    case "deferred":
      return { ok: true, line: `Saved. A task is running; the background service takes the change when it ends.` };
    default:
      return { ok: true, line: `The background service now starts with the ${where}.` };
  }
}

/** One server's "Start it with the Mac": its runs and its last outcome. */
export class ServiceInstaller {
  private outcome: InstallOutcome | null = null;
  private readonly limiter = new SlidingWindowLimiter(SERVICE_INSTALLS_PER_MINUTE, 60_000);

  constructor(private readonly opts: ServiceInstallOptions) {}

  /** False where no service manager can start it (Windows): the button is never drawn. */
  get supported(): boolean {
    return (this.opts.install?.platform ?? currentPlatform()) !== "windows";
  }

  /** The last outcome, or null before the first click. */
  get last(): InstallOutcome | null {
    return this.outcome;
  }

  get running(): boolean {
    return this.outcome?.state === "running";
  }

  private stamp(): string {
    return (this.opts.now?.() ?? new Date()).toISOString();
  }

  /** Run the install once; a second click while one runs is refused. */
  async install(): Promise<ApiResponse> {
    if (!this.supported) return { status: 404, body: { error: "not found" } };
    if (this.running) return { status: 409, body: { error: "Tidegap is setting it up now. Wait a moment.", code: "busy" } };
    const wait = this.limiter.check("install", (this.opts.now?.() ?? new Date()).getTime());
    if (wait !== undefined) return rateLimited(wait);
    this.outcome = { state: "running", line: "Setting it up…", at: this.stamp() };
    let result: InstallArtifacts;
    try {
      result = await runInstall({ launcher: this.opts.launcher, dbPath: this.opts.dbPath, load: true, ...this.opts.install });
    } catch {
      // The error can name paths; the page needs only the fact and the command.
      const line = "Tidegap could not set it up. Run this in a terminal to see why:";
      this.outcome = { state: "failed", line, at: this.stamp() };
      return { status: 500, body: { error: line, code: "internal", command: INSTALL_COMMAND } };
    }
    const { ok, line } = outcomeOf(result);
    this.outcome = { state: ok ? "done" : "failed", line, at: this.stamp() };
    return ok
      ? { status: 200, body: { state: "done", line } }
      : { status: 409, body: { error: line, code: "refused", command: INSTALL_COMMAND } };
  }
}
