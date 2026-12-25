/**
 * `tidegap ui [--no-open] [--port <n>] [--db <path>] [--region <code>]`
 * without the program: the executable tries this entry first for `ui`, and
 * it runs only these exact shapes (the Mac app starts `ui --no-open` with
 * `--port <n>` or without), so the page server loads only its own code. The
 * program's `ui` command runs the same action.
 */

import { runUi } from "../commands/ui.js";
import { checkForUpdateWhenStale } from "../update/cache.js";

export interface UiServerOptions {
  db?: string;
  port?: number;
  region?: string;
  open?: boolean;
}

/**
 * The command's action: serve until SIGINT or SIGTERM, then exit; a start
 * error prints its message and exits 1. A stale update cache is refreshed
 * once, beside the start (KTD3): the server never waits on the registry.
 */
export async function uiAction(
  opts: UiServerOptions,
  cliVersion: string,
  deps: { run?: typeof runUi; updateCheck?: () => Promise<unknown> } = {},
): Promise<void> {
  void (deps.updateCheck ?? (() => checkForUpdateWhenStale({ guard: {} })))();
  try {
    const code = await (deps.run ?? runUi)({ db: opts.db, port: opts.port, region: opts.region, open: opts.open !== false, cliVersion });
    process.exit(code);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error((err as Error).message);
    process.exit(1);
  }
}

/**
 * The options of `ui` argv the program's parser reads the same way:
 * `--no-open`, `--port <digits>`, `--db <path>` and `--region <code>`, each
 * at most once, every value a plain word. Undefined for anything else
 * (`--help`, `--port=0`, another option or argument).
 */
export function parseArgs(args: readonly string[]): UiServerOptions | undefined {
  if (args[0] !== "ui") return undefined;
  const opts: UiServerOptions = {};
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    const value = args[i + 1] ?? "";
    if (arg === "--no-open" && opts.open === undefined) opts.open = false;
    else if (arg === "--port" && opts.port === undefined && /^\d+$/.test(value)) opts.port = parseInt(args[++i]!, 10);
    else if (arg === "--db" && opts.db === undefined && /^[^-]/.test(value)) opts.db = args[++i];
    else if (arg === "--region" && opts.region === undefined && /^[^-]/.test(value)) opts.region = args[++i];
    else return undefined;
  }
  return opts;
}

/** Runs `args` (argv after the executable) when it is an exact `ui` shape, as the program would; false to leave it to the program. */
export function runEntry(args: readonly string[], cliVersion: () => string): boolean {
  const opts = parseArgs(args);
  if (!opts) return false;
  // The action prints its own errors and exits.
  void uiAction(opts, cliVersion());
  return true;
}
