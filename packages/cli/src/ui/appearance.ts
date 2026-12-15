/**
 * The page's theme (System, Light or Dark), stored by the server so the Mac
 * window, which keeps no storage, and every browser paint the same one from
 * the first frame. Kept as `TIDEGAP_UI_THEME` in `~/.tidegap/config`,
 * beside the grid region, under the same rules: the page token or a `macos`
 * client token, never an extension; a config file in or linked into a folder
 * macOS guards answers 409 and is never opened; at most 30 writes a minute
 * per server. An older Tidegap ignores the key.
 *
 * `GET|POST /api/settings/appearance`. The page's `index.html` is served
 * with `data-theme` already set (see the server).
 */

import { readFileSync, statSync, unwatchFile, watchFile } from "node:fs";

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
/** How often an open event stream checks the config file for a theme the CLI or an edit wrote. */
export const THEME_FILE_CHECK_MS = 1000;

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

/** The config file's size, change time and inode, or `none`; a change of the file changes it. */
function fileStamp(path: string): string {
  try {
    const st = statSync(path, { throwIfNoEntry: false });
    return st ? `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}` : "none";
  } catch {
    return "none";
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
  /** How often {@link Appearance.watch} checks the file; {@link THEME_FILE_CHECK_MS} by default. */
  checkMs?: number;
}

/** One server's `/api/settings/appearance`. */
export class Appearance {
  private readonly writes = new SlidingWindowLimiter(THEME_WRITES_PER_MINUTE, 60_000);
  /** Open event streams; the file is checked only while one is open. */
  private readonly streams = new Set<object>();
  /** The theme last announced, so a write and the file check send one event for one change. */
  private last: Theme | undefined;
  /** The theme `/` paints and the file's stamp it was read at: a request stats the file and reads it only when the stamp moved. */
  private kept: { theme: Theme; stamp: string } | undefined;
  private readonly fileChanged = () => {
    this.kept = undefined;
    const theme = readTheme(this.configPath);
    if (theme === this.last) return;
    this.last = theme;
    this.opts.onChange?.(theme);
  };

  constructor(private readonly opts: AppearanceOptions = {}) {}

  private get configPath(): string {
    return this.opts.configPath ?? carbonBudgetConfigPath();
  }

  /** The stored theme, from the kept value while the config file is unchanged (one `stat`, no read). */
  theme(): Theme {
    const stamp = fileStamp(this.configPath);
    if (this.kept?.stamp === stamp) return this.kept.theme;
    const theme = readTheme(this.configPath, this.opts.guard);
    this.kept = { theme, stamp };
    return theme;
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
    this.last = theme;
    this.kept = undefined;
    if (theme !== before) this.opts.onChange?.(theme);
    return { status: 200, body: body(theme) };
  }

  /**
   * While an event stream is open, a theme written outside this server (the
   * CLI, an edit of the config file, another server on the same file) is
   * announced too. The file is stat-checked; a file in a folder macOS guards
   * is never watched. Returns the call that ends this stream's share.
   */
  watch(): () => void {
    if (this.opts.guard && guardedLinkError([this.configPath], this.opts.guard)) return () => {};
    const stream = {};
    this.streams.add(stream);
    if (this.streams.size === 1) {
      this.last = readTheme(this.configPath);
      watchFile(this.configPath, { interval: this.opts.checkMs ?? THEME_FILE_CHECK_MS, persistent: false }, this.fileChanged);
    }
    return () => {
      if (this.streams.delete(stream) && this.streams.size === 0) this.stop();
    };
  }

  /** Stops the file check (the server closes). */
  stop(): void {
    this.streams.clear();
    unwatchFile(this.configPath, this.fileChanged);
  }
}
