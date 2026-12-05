/**
 * `tidegap channels serve [--once] [--db <path>]` without the program: the
 * executable tries this entry first for `channels serve`, and it runs only
 * these exact shapes (the listener unit runs `channels serve --db <path>`),
 * so the resident listener loads only its own code. The program's
 * `channels serve` command runs the same action.
 */

import { runListener } from "../channels/listener.js";

export interface ChannelsServeOptions {
  db?: string;
  once?: boolean;
}

/** The command's action: run the listener and leave its exit code for Node to use. */
export async function channelsServeAction(opts: ChannelsServeOptions): Promise<void> {
  process.exitCode = await runListener({ once: opts.once === true, db: opts.db });
}

/**
 * The options of `channels serve` argv the program's parser reads the same
 * way: `--once` and `--db <path>`, each at most once, the path a plain word.
 * Undefined for anything else (`--help`, `--db=x`, another option).
 */
export function parseArgs(args: readonly string[]): ChannelsServeOptions | undefined {
  if (args[0] !== "channels" || args[1] !== "serve") return undefined;
  const opts: ChannelsServeOptions = {};
  for (let i = 2; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--once" && opts.once === undefined) opts.once = true;
    else if (arg === "--db" && opts.db === undefined && /^[^-]/.test(args[i + 1] ?? "")) opts.db = args[++i];
    else return undefined;
  }
  return opts;
}

/** Runs `args` (argv after the executable) when it is an exact `channels serve` shape, as the program would; false to leave it to the program. */
export function runEntry(args: readonly string[]): boolean {
  const opts = parseArgs(args);
  if (!opts) return false;
  channelsServeAction(opts).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(err);
    process.exit(1);
  });
  return true;
}
