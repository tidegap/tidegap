/**
 * The scripts of the delivery only mode (KTD6). The build copies the
 * plugin's own delivery scripts into the package (`dist/hooks/`,
 * `scripts/bundle.mjs`); `tidegap delivery on` copies them into
 * `~/.tidegap/hooks/` with a manifest naming the CLI version, and the
 * user's Claude Code settings run them from there. The tick replaces the
 * copies when the manifest names another version, so an upgrade needs no
 * settings write.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveTidegapHome } from "@tidegap/core";

import { writeFileAtomic } from "../atomic-file.js";

/** The scripts the mode runs; `find-cli.sh` is sourced by the others from their own folder. */
export const DELIVERY_SCRIPTS = ["find-cli.sh", "session-capture.sh", "session-notice.sh", "session-wake.sh"] as const;

export type DeliveryScript = (typeof DELIVERY_SCRIPTS)[number];

export type DeliveryEvent = "SessionStart" | "SessionEnd" | "Stop" | "UserPromptSubmit";

/** One settings hook of the mode: the plugin's handler for the same script (`hooks/hooks.json`, a test keeps them equal). */
export interface DeliveryHandler {
  event: DeliveryEvent;
  script: DeliveryScript;
  args: readonly string[];
  timeout: number;
  /** The `Stop` waiter: runs in the background and wakes the session on exit code 2, so its code is not masked. */
  asyncRewake?: true;
}

export const DELIVERY_HANDLERS: readonly DeliveryHandler[] = [
  // `delivery`: the no-CLI line on a new session, which the plugin's session-start.sh prints otherwise (KTD7).
  { event: "SessionStart", script: "session-capture.sh", args: ["start", "delivery"], timeout: 5 },
  { event: "SessionEnd", script: "session-capture.sh", args: ["end"], timeout: 5 },
  { event: "Stop", script: "session-wake.sh", args: [], timeout: 1_987_200, asyncRewake: true },
  { event: "UserPromptSubmit", script: "session-notice.sh", args: [], timeout: 10 },
];

/** `~/.tidegap/hooks`, the folder the settings hooks run the copies from. */
export function deliveryHooksDir(home: string = resolveTidegapHome()): string {
  return join(home, "hooks");
}

/** The scripts this package ships (`dist/hooks/`; from `src/delivery/` too, once built). */
export function shippedScriptsDir(): string {
  return fileURLToPath(new URL("../../dist/hooks/", import.meta.url));
}

const shellQuote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/** The settings `command` of `handler`, in the plugin's form with the copy's path; the waiter's exit code passes through. */
export function deliveryHookCommand(handler: DeliveryHandler, dir: string = deliveryHooksDir()): string {
  const run = ["sh", shellQuote(join(dir, handler.script)), ...handler.args].join(" ");
  return handler.asyncRewake ? run : `${run}; exit 0`;
}

/** Written last by a copy, so a folder without it is an unfinished copy. */
export const SCRIPTS_MANIFEST = "manifest.json";

let cliVersion: string | undefined;

/** This package's version, the copies' marker (`src/delivery/` and `dist/delivery/` sit two levels below the package). */
export function deliveryCliVersion(): string {
  cliVersion ??= (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
  return cliVersion;
}

/** The CLI version the copies in `dir` came from; undefined when the manifest is missing or unreadable. */
export function readScriptsManifest(dir: string = deliveryHooksDir()): string | undefined {
  try {
    const m = JSON.parse(readFileSync(join(dir, SCRIPTS_MANIFEST), "utf8")) as { cli?: unknown };
    return typeof m.cli === "string" ? m.cli : undefined;
  } catch {
    return undefined;
  }
}

export interface CopyOptions {
  /** The scripts to copy; default {@link shippedScriptsDir}. */
  from?: string;
  /** The version the manifest names; default {@link deliveryCliVersion}. */
  version?: string;
}

/**
 * Copy the scripts into `dir`, each file atomically, the manifest last.
 * Every source is read before the first write, so a missing one writes
 * nothing. Throws on a failure; the caller reports it.
 */
export function installDeliveryScripts(dir: string = deliveryHooksDir(), opts: CopyOptions = {}): void {
  const from = opts.from ?? shippedScriptsDir();
  const texts = DELIVERY_SCRIPTS.map((name) => [name, readFileSync(join(from, name), "utf8")] as const);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [name, text] of texts) writeFileAtomic(join(dir, name), text, 0o644);
  writeFileAtomic(join(dir, SCRIPTS_MANIFEST), `${JSON.stringify({ cli: opts.version ?? deliveryCliVersion() })}\n`, 0o644);
}

/** True when version `a` is older than `b` (x.y.z; a pre-release is older than its release); an unreadable `a` is older. */
export function versionOlder(a: string, b: string): boolean {
  const parse = (v: string): number[] | undefined => /^(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1, 4).map(Number);
  const x = parse(a);
  const y = parse(b);
  if (!x) return true;
  if (!y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! < y[i]!;
  return a.includes("-") && !b.includes("-");
}

/**
 * `absent`: no folder (the mode was never switched on); `missing`: a script
 * or the manifest is gone; `stale`: copies of an older version. Copies of a
 * newer version (another, newer CLI wrote them) count as current.
 */
export type DeliveryScriptsState = "absent" | "missing" | "stale" | "current";

export function deliveryScriptsState(dir: string = deliveryHooksDir(), version: string = deliveryCliVersion()): DeliveryScriptsState {
  if (!existsSync(dir)) return "absent";
  const marker = readScriptsManifest(dir);
  if (marker === undefined || DELIVERY_SCRIPTS.some((name) => !existsSync(join(dir, name)))) return "missing";
  return versionOlder(marker, version) ? "stale" : "current";
}

/**
 * The tick's step: replace the copies when their manifest names an older
 * version, or is missing while a script is there (a copy cut short). Never
 * a downgrade: a tick of an older CLI leaves newer copies alone. One small
 * file read when they are current; nothing when no copy is there (`off`
 * leaves a folder that holds other files). Never throws.
 */
export function refreshDeliveryScripts(dir: string = deliveryHooksDir(), opts: CopyOptions = {}): "absent" | "current" | "refreshed" | "failed" {
  try {
    const version = opts.version ?? deliveryCliVersion();
    const marker = readScriptsManifest(dir);
    if (marker === undefined && !DELIVERY_SCRIPTS.some((name) => existsSync(join(dir, name)))) return "absent";
    if (marker !== undefined && !versionOlder(marker, version)) return "current";
    installDeliveryScripts(dir, { ...opts, version });
    return "refreshed";
  } catch {
    return "failed";
  }
}
