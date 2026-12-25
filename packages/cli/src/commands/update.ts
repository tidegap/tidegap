/**
 * `tidegap update [--check | --rollback | --repair]`. The program loads this
 * code only when the command runs (`entries/update.js`, its own bundle); the
 * ledger and tick code it needs come from the program's bundle at run time
 * (`updateHost`).
 */

import { resolveTidegapHome } from "@tidegap/core";

import { runUpdate, runUpdateCheck, type UpdateContext } from "../update/run.js";
import { runRuntimeCommand, runtimeUpdate } from "../update/runtime-swap.js";
import { words } from "../update/words.js";

export interface UpdateCommandOptions {
  check?: boolean;
  /** Swap the runtime folder's kept earlier version (`cli.prev`) back in. */
  rollback?: boolean;
  /** Finish or undo an interrupted runtime folder swap. */
  repair?: boolean;
}

/** The command's action; leaves its exit code for Node to use. */
export async function updateAction(opts: UpdateCommandOptions, cliVersion: string, ctx: Partial<UpdateContext> = {}): Promise<void> {
  if ([opts.check, opts.rollback, opts.repair].filter(Boolean).length > 1) {
    process.stderr.write("Use one of --check, --rollback and --repair.\n");
    process.exitCode = 1;
    return;
  }
  const host = ctx.host ?? (await import("../program.js")).updateHost;
  const full: UpdateContext = { running: cliVersion, tidegapHome: resolveTidegapHome(), updateRuntime: runtimeUpdate, ...ctx, host };
  try {
    if (opts.rollback || opts.repair) process.exitCode = await runRuntimeCommand(full, opts.rollback ? "rollback" : "repair");
    else process.exitCode = await (opts.check ? runUpdateCheck(full) : runUpdate(full));
  } catch (e) {
    // A file system error mid-update: one sentence with the way out, no stack trace.
    process.stderr.write(`${words.crashed((e as Error)?.message ?? String(e))}\n`);
    process.exitCode = 1;
  }
}
