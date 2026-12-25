/**
 * The copy the services run (KTD5): the launcher of the tick unit, read from
 * the launchd plist's `ProgramArguments` or the systemd unit's `ExecStart`.
 * Only files are read here; nothing runs.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** The tick unit's launcher: the tokens before `tick`, and the ledger it ticks. */
export interface ServiceLaunch {
  /** Where it was read: the plist or the systemd unit. */
  unit: string;
  /** The `node` that runs the copy, or undefined for a one-token launcher (a wrapper binary). */
  node: string | undefined;
  /** The entry script (or the wrapper binary), links resolved. */
  script: string;
  /** The `--db` the unit passes, or undefined. */
  db: string | undefined;
}

export interface ServiceReadOptions {
  platform?: NodeJS.Platform;
  home?: string;
  /** Default: `readFileSync(path, "utf8")`; undefined or a throw = no file. */
  readFile?: (path: string) => string | undefined;
  exists?: (path: string) => boolean;
  realpath?: (path: string) => string;
}

const TICK_PLIST = join("Library", "LaunchAgents", "com.tidegap.tick.plist");
const TICK_SERVICE = join(".config", "systemd", "user", "tidegap-tick.service");

const XML: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescapeXml = (s: string): string => s.replace(/&(amp|lt|gt|quot|apos);/g, (_, n: string) => XML[n]!);

/** The `ProgramArguments` strings of a launchd plist, or undefined when it has none. */
export function plistArguments(text: string): string[] | undefined {
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1];
  if (array === undefined) return undefined;
  return [...array.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => unescapeXml(m[1]!));
}

/** The `ExecStart=` line of a systemd unit, or undefined. */
export function execStartLine(text: string): string | undefined {
  return /^ExecStart=(.*)$/m.exec(text)?.[1]?.trim() || undefined;
}

/**
 * Split a launcher line that `tidegap install` joined with spaces and no
 * quoting (systemd `ExecStart`): one token, or two whose split point leaves
 * both halves existing absolute paths. Undefined when no split fits.
 */
export function splitLauncher(line: string, exists: (p: string) => boolean): string[] | undefined {
  if (!line) return undefined;
  if (exists(line)) return [line];
  // Every space is a candidate split point; the loop ends at the last one.
  for (let i = line.indexOf(" "); i !== -1; i = line.indexOf(" ", i + 1)) {
    const [a, b] = [line.slice(0, i), line.slice(i + 1)];
    if (isAbsolute(a) && isAbsolute(b) && exists(a) && exists(b)) return [a, b];
  }
  return undefined;
}

/** The launcher and `--db` from a unit's argv (launcher tokens, then `tick ...`). */
function fromArgv(argv: readonly string[], unit: string, realpath: (p: string) => string): ServiceLaunch | undefined {
  const tick = argv.indexOf("tick");
  if (tick < 1 || tick > 2) return undefined;
  const launcher = argv.slice(0, tick);
  const dbAt = argv.indexOf("--db", tick);
  const db = dbAt !== -1 ? argv[dbAt + 1] : undefined;
  const real = (p: string) => {
    try {
      return realpath(p);
    } catch {
      return p;
    }
  };
  return {
    unit,
    node: launcher.length === 2 ? launcher[0] : undefined,
    script: real(launcher[launcher.length - 1]!),
    db,
  };
}

/**
 * The tick unit's launcher on macOS or Linux, or undefined when no unit is
 * on disk or it cannot be read. Windows has no unit file to read: there
 * `tidegap install` prints a schtasks line, so the running copy is the target.
 */
export function readServiceLaunch(opts: ServiceReadOptions = {}): ServiceLaunch | undefined {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homedir();
  const exists = opts.exists ?? existsSync;
  const realpath = opts.realpath ?? realpathSync;
  const read = (path: string): string | undefined => {
    try {
      return opts.readFile ? opts.readFile(path) : readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  };
  if (platform === "darwin") {
    const unit = join(home, TICK_PLIST);
    const text = read(unit);
    const argv = text === undefined ? undefined : plistArguments(text);
    return argv ? fromArgv(argv, unit, realpath) : undefined;
  }
  if (platform === "win32") return undefined;
  const unit = join(home, TICK_SERVICE);
  const text = read(unit);
  const line = text === undefined ? undefined : execStartLine(text);
  const at = line?.indexOf(" tick ") ?? -1;
  if (!line || at === -1) return undefined;
  const launcher = splitLauncher(line.slice(0, at), exists);
  return launcher ? fromArgv([...launcher, ...line.slice(at + 1).split(" ")], unit, realpath) : undefined;
}

/**
 * The launcher in a dispatcher's command line (`ps -o args=`): the text
 * before ` tick --daemon`, split as {@link splitLauncher} does. Undefined
 * when the line is not a dispatcher's.
 */
export function dispatcherLauncher(args: string, exists: (p: string) => boolean): string[] | undefined {
  const at = args.indexOf(" tick --daemon");
  return at === -1 ? undefined : splitLauncher(args.slice(0, at).trim(), exists);
}
