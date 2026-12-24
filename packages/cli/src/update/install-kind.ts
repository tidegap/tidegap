/**
 * How the running copy of the CLI was installed, told from its real path.
 * Only the path is read: no package manager runs, nothing is installed.
 */

import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";

import { resolveTidegapHome } from "@tidegap/core";

export type InstallKind = "npm-global" | "pnpm-global" | "npx" | "runtime" | "source" | "unknown";

export interface InstallKindRoots {
  /** The user's Tidegap home; its `runtime/cli` is the runtime folder. */
  tidegapHome: string;
  /** npm's global `node_modules`, or each folder that may be it. */
  npmGlobalRoot?: string | readonly string[];
  /** pnpm's global folder (`$PNPM_HOME/global`). */
  pnpmGlobalDir?: string;
  /** Default: `existsSync`. */
  exists?: (path: string) => boolean;
}

/** True when `path` is `parent` or lies under it. */
function inside(path: string, parent: string): boolean {
  const rel = relative(parent, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** The nearest folder above `path` that holds both a `pnpm-workspace.yaml` and a `.git`, else undefined. */
function sourceCheckout(path: string, exists: (p: string) => boolean): string | undefined {
  // Only an absolute path is walked; the walk ends where dirname stops moving (a root, or "." for any other text).
  if (!isAbsolute(path)) return undefined;
  for (let dir = dirname(path); dirname(dir) !== dir; dir = dirname(dir)) {
    if (exists(join(dir, "pnpm-workspace.yaml")) && exists(join(dir, ".git"))) return dir;
  }
  return undefined;
}

/**
 * The kind of the copy whose entry script is at `scriptPath` (a real path,
 * links resolved). A path that is not absolute reads `unknown`: `relative()`
 * would resolve it against the working folder.
 */
export function installKindOf(scriptPath: string, roots: InstallKindRoots): InstallKind {
  if (!isAbsolute(scriptPath)) return "unknown";
  const exists = roots.exists ?? existsSync;
  if (inside(scriptPath, join(roots.tidegapHome, "runtime", "cli"))) return "runtime";
  if (scriptPath.split(/[\\/]/).includes("_npx")) return "npx";
  if (roots.pnpmGlobalDir && inside(scriptPath, roots.pnpmGlobalDir)) return "pnpm-global";
  const npmRoots = typeof roots.npmGlobalRoot === "string" ? [roots.npmGlobalRoot] : (roots.npmGlobalRoot ?? []);
  if (npmRoots.some((root) => inside(scriptPath, join(root, "@tidegap", "cli")))) return "npm-global";
  if (sourceCheckout(scriptPath, exists)) return "source";
  return "unknown";
}

/**
 * npm's global `node_modules` for the `node` that runs this process:
 * `npm_config_prefix` when set, else npm's default prefix next to that
 * `node`. A prefix set only in an `.npmrc` is not read, so such a copy
 * reads `unknown`.
 */
export function npmGlobalRoot(env: NodeJS.ProcessEnv = process.env, execPath: string = process.execPath, platform: NodeJS.Platform = process.platform): string {
  const prefix = env.npm_config_prefix || (platform === "win32" ? dirname(execPath) : dirname(dirname(execPath)));
  return platform === "win32" ? join(prefix, "node_modules") : join(prefix, "lib", "node_modules");
}

/** pnpm's global folder: `$PNPM_HOME/global`, else under pnpm's default home on this platform. */
export function pnpmGlobalDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir(), platform: NodeJS.Platform = process.platform): string {
  const pnpmHome =
    env.PNPM_HOME ||
    (platform === "darwin"
      ? join(home, "Library", "pnpm")
      : platform === "win32"
        ? join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "pnpm")
        : join(env.XDG_DATA_HOME || join(home, ".local", "share"), "pnpm"));
  return join(pnpmHome, "global");
}

export interface RunningCopy {
  kind: InstallKind;
  /** The entry script's real path. */
  path: string;
}

/** `realpath(path)`, or `path` itself when it does not resolve. */
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * npm's global `node_modules` told from the bin link the copy started from:
 * `<prefix>/bin/tidegap` gives `<prefix>/lib/node_modules`. It covers a
 * `node` whose real path lies elsewhere (Homebrew's `Cellar`), where the
 * prefix next to `process.execPath` is not npm's. Undefined for any other path.
 */
export function npmRootFromBinLink(argv1: string | undefined): string | undefined {
  if (!argv1 || !isAbsolute(argv1)) return undefined;
  const bin = dirname(argv1);
  return basename(bin) === "bin" && dirname(bin) !== bin ? join(dirname(bin), "lib", "node_modules") : undefined;
}

/** The running copy: `realpath(process.argv[1])` and its kind. The roots are resolved too, so a linked home still matches. */
export function runningCopy(argv1: string | undefined = process.argv[1], tidegapHome: string = resolveTidegapHome(), home: string = homedir()): RunningCopy {
  const path = argv1 ? real(argv1) : "";
  const linkRoot = npmRootFromBinLink(argv1);
  const npmRoots = [real(npmGlobalRoot()), ...(linkRoot ? [real(linkRoot)] : [])];
  const kind = installKindOf(path, { tidegapHome: real(tidegapHome), npmGlobalRoot: npmRoots, pnpmGlobalDir: real(pnpmGlobalDir(process.env, home)) });
  return { kind, path };
}

/** The one command that updates this kind of copy, or null when there is none. */
export function updateCommand(kind: InstallKind): "tidegap update" | null {
  return kind === "npm-global" || kind === "pnpm-global" || kind === "runtime" ? "tidegap update" : null;
}
