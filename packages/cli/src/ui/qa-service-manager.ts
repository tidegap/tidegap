/**
 * A fake service manager for QA flows, so a flow can press "Start it with
 * the Mac" and read the background service's state without `launchctl` or
 * `systemctl`. Test-only: `scripts/qa/env.mjs` sets
 * {@link QA_SERVICE_MANAGER_ENV} (its value is each command's delay in ms)
 * in an isolated HOME. {@link qaServiceManager} is the guard: a start whose
 * HOME is the account's real home (or a folder that holds it) refuses to run
 * with it, so a production start cannot switch it on, and a value that came
 * from the settings file (`~/.config/tidegap/env`) is ignored: only the
 * process's real environment switches it on. While it is on, the CLI says so
 * and every status answer carries {@link QA_TEST_MODE_LINE}.
 */

import { homedir, userInfo } from "node:os";
import { relative, resolve, isAbsolute } from "node:path";

import { fileSourcedKeys } from "../commands/env-file.js";
import type { ExecResult } from "../platform/index.js";
import type { CheckExec } from "./service-check.js";

/** The test-only seam's variable; its value is the delay of each command in ms. */
export const QA_SERVICE_MANAGER_ENV = "TIDEGAP_QA_SERVICE_MANAGER";

/** What the CLI prints and `test_mode` says while the seam is on. */
export const QA_TEST_MODE_LINE = "Test mode: the background service is simulated. Nothing is installed or started on this machine.";

/** The most a fake command waits, so a typo cannot hang a flow. */
const MAX_DELAY_MS = 30_000;

export interface QaServiceManager {
  /** The install's exec (`launchctl`, `systemctl`, `pmset`). */
  exec: (cmd: string, args: string[]) => Promise<ExecResult>;
  /** The readiness checks' exec. */
  check: CheckExec;
  /** Whether the fake unit is loaded now. */
  readonly loaded: boolean;
}

/** True when `real` is `home` or sits inside it. */
function holds(home: string, real: string): boolean {
  const rel = relative(resolve(home), resolve(real));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * The fake manager when {@link QA_SERVICE_MANAGER_ENV} is set, else null.
 * Throws when it is set but HOME is the account's real home (or a folder
 * that holds it): the seam works only in an isolated HOME.
 */
export function qaServiceManager(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  realHome: string = userInfo().homedir,
): QaServiceManager | null {
  const raw = env[QA_SERVICE_MANAGER_ENV];
  if (raw === undefined || fileSourcedKeys(env).has(QA_SERVICE_MANAGER_ENV)) return null;
  if (holds(home, realHome)) {
    throw new Error(`${QA_SERVICE_MANAGER_ENV} is a QA seam and works only with an isolated HOME; unset it to start Tidegap.`);
  }
  const parsed = Number(raw);
  const delayMs = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, MAX_DELAY_MS) : 0;
  let loaded = false;
  const answer = (cmd: string, args: string[]): ExecResult => {
    const verb = cmd === "systemctl" ? args.find((a) => !a.startsWith("--")) : args[0];
    if (cmd === "launchctl" && verb === "print") return loaded ? { status: 0, stdout: "state = running\nlast exit code = 0\n", stderr: "" } : { status: 113, stdout: "", stderr: "" };
    if (cmd === "systemctl" && verb === "is-active") return { status: loaded ? 0 : 3, stdout: loaded ? "active\n" : "inactive\n", stderr: "" };
    if (verb === "bootstrap" || verb === "enable" || verb === "kickstart" || verb === "start") loaded = true;
    if (verb === "bootout" || verb === "disable" || verb === "stop") loaded = false;
    return { status: 0, stdout: cmd === "pmset" ? "Now drawing from 'AC Power'\n" : "", stderr: "" };
  };
  const exec = (cmd: string, args: string[]): Promise<ExecResult> => new Promise((done) => setTimeout(() => done(answer(cmd, args)), delayMs));
  return {
    exec,
    check: exec,
    get loaded() {
      return loaded;
    },
  };
}
