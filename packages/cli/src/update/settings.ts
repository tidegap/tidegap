/**
 * The update check's switch and its timing. The check is on by default and
 * stops with `TIDEGAP_UPDATE_CHECK=off` or `DO_NOT_TRACK=1`, in the
 * environment or in the env file (`~/.config/tidegap/env`). A shell export
 * does not reach the background service; the env file does.
 */

import { existsSync, readFileSync } from "node:fs";

import { envFilePath, parseEnvFile } from "../commands/env-file.js";
import { openable, type GuardOptions } from "../providers/macos-privacy.js";

/** The check's default with no key set. `"off"` makes it opt-in. */
export const UPDATE_CHECK_DEFAULT: "on" | "off" = "on";

export const UPDATE_CHECK_KEY = "TIDEGAP_UPDATE_CHECK";
export const DO_NOT_TRACK_KEY = "DO_NOT_TRACK";

/** The registry request gives up after this long. */
export const CHECK_TIMEOUT_MS = 5_000;
/** The next check after a success. */
export const CHECK_PERIOD_MS = 24 * 3_600_000;
/** The next check after a failed one. */
export const ERROR_PERIOD_MS = 6 * 3_600_000;

const OFF = /^(0|false|off|no)$/i;
const ON = /^(1|true|on|yes)$/i;

export interface UpdateCheckInputs {
  /** Default: this process's environment. */
  env?: NodeJS.ProcessEnv;
  /** The env file; `null` reads none. Default: `~/.config/tidegap/env` under `guard.home`. */
  envFile?: string | null;
  /** The page server's folder guard: an env file in a folder macOS guards is not opened. */
  guard?: GuardOptions;
}

function envFileValues(path: string | null, guard: GuardOptions | undefined): Record<string, string> {
  if (path === null || !openable(path, guard)) return {};
  try {
    return existsSync(path) ? parseEnvFile(readFileSync(path, "utf8")) : {};
  } catch {
    return {};
  }
}

/** True when the update check must not run: an off key in either source wins over an on key in the other. */
export function updateCheckOff(inputs: UpdateCheckInputs = {}): boolean {
  const file = envFileValues(inputs.envFile === undefined ? envFilePath(inputs.guard?.home) : inputs.envFile, inputs.guard);
  const sources = [inputs.env ?? process.env, file];
  const values = (key: string) => sources.map((s) => s[key]?.trim() ?? "").filter(Boolean);
  if (values(DO_NOT_TRACK_KEY).some((v) => ON.test(v))) return true;
  const check = values(UPDATE_CHECK_KEY);
  if (check.some((v) => OFF.test(v))) return true;
  return UPDATE_CHECK_DEFAULT === "off" && !check.some((v) => ON.test(v));
}
