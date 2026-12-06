/**
 * The page's theme (System, Light or Dark), stored by the server so the Mac
 * window, which keeps no storage, and every browser paint the same one from
 * the first frame. Kept as `TIDEGAP_UI_THEME` in `~/.tidegap/config`,
 * beside the grid region, under the same rules: the page token or a `macos`
 * client token, never an extension; a config file in or linked into a folder
 * macOS guards answers 409 and is never opened; at most 30 writes a minute
 * per server. An older Tidegap ignores the key.
 *
 * `GET|POST /api/settings/appearance`. The new page's `index.html` is served
 * with `data-theme` already set (see the server).
 */

import { readFileSync } from "node:fs";

import { carbonBudgetConfigPath, parseKeyValues } from "@tidegap/core";

import { setEnvFileKey } from "../commands/env-file.js";
import { guardedFolderResponse, guardedLinkError, type GuardOptions } from "../providers/macos-privacy.js";
import type { ApiResponse } from "./api.js";
import { rateLimited, SlidingWindowLimiter } from "./rate-limit.js";
import { machine } from "./views/words.js";

export const THEMES = ["system", "light", "dark"] as const;
export type Theme = (typeof THEMES)[number];

/** The config key of the theme. */
export const THEME_SETTING_KEY = "TIDEGAP_UI_THEME";
/** Most theme writes per minute, per server. */
export const THEME_WRITES_PER_MINUTE = 30;

const LABELS: Readonly<Record<Theme, string>> = { system: "System", light: "Light", dark: "Dark" };

function isTheme(value: unknown): value is Theme {
  return typeof value === "string" && (THEMES as readonly string[]).includes(value);
}

/** The stored theme; `system` when none is stored, the value is unknown, or the file cannot be read. */
export function readTheme(configPath: string = carbonBudgetConfigPath(), guard?: GuardOptions): Theme {
  try {
    if (guard && guardedLinkError([configPath], guard)) return "system";
    const value = parseKeyValues(readFileSync(configPath, "utf8"))[THEME_SETTING_KEY]?.trim().toLowerCase();
    return isTheme(value) ? value : "system";
  } catch {
    return "system";
  }
}

/** The answer of both methods: the stored theme, its choices, and the words around it. */
function body(theme: Theme): Record<string, unknown> {
  const where = machine();
  return {
    theme,
    choices: THEMES.map((value) => ({ value, label: LABELS[value] })),
    note: `Saved in Tidegap, so the ${where} window and every browser use it.`,
    system_now: {
      light: `System follows the ${where}: now light.`,
      dark: `System follows the ${where}: now dark.`,
    },
  };
}

export interface AppearanceOptions {
  configPath?: string;
  guard?: GuardOptions;
  /** Called after a stored change, with the new theme (the server sends the `appearance` event). */
  onChange?: (theme: Theme) => void;
}

/** One server's `/api/settings/appearance`. */
export class Appearance {
  private readonly writes = new SlidingWindowLimiter(THEME_WRITES_PER_MINUTE, 60_000);

  constructor(private readonly opts: AppearanceOptions = {}) {}

  private get configPath(): string {
    return this.opts.configPath ?? carbonBudgetConfigPath();
  }

  /** The stored theme. */
  theme(): Theme {
    return readTheme(this.configPath, this.opts.guard);
  }

  handle(method: string, payload: Record<string, unknown>, now: number = Date.now()): ApiResponse {
    const refused = this.opts.guard && guardedLinkError([this.configPath], this.opts.guard);
    if (refused) return guardedFolderResponse(refused);
    if (method === "GET") return { status: 200, body: body(readTheme(this.configPath)) };
    if (method !== "POST") return { status: 405, body: { error: "method not allowed" } };
    const theme = payload.theme;
    if (Object.keys(payload).some((k) => k !== "theme") || !isTheme(theme)) {
      return { status: 400, body: { error: 'The theme must be "system", "light" or "dark".', code: "invalid" } };
    }
    const wait = this.writes.check("theme", now);
    if (wait !== undefined) return rateLimited(wait);
    const before = readTheme(this.configPath);
    try {
      setEnvFileKey(this.configPath, THEME_SETTING_KEY, theme === "system" ? undefined : theme);
    } catch {
      // A file error can name a path; the page needs only the fact.
      return { status: 500, body: { error: "Tidegap could not save the change. Try again.", code: "internal" } };
    }
    if (theme !== before) this.opts.onChange?.(theme);
    return { status: 200, body: body(theme) };
  }
}
