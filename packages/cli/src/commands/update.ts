/**
 * `tidegap update [--check]`. The program loads this code only when the
 * command runs (`entries/update.js`, its own bundle); the ledger and tick
 * code it needs come from the program's bundle at run time (`updateHost`).
 */

import { resolveTidegapHome } from "@tidegap/core";

import { runUpdate, runUpdateCheck, type UpdateContext } from "../update/run.js";

export interface UpdateCommandOptions {
  check?: boolean;
}

/** The command's action; leaves its exit code for Node to use. */
export async function updateAction(opts: UpdateCommandOptions, cliVersion: string, ctx: Partial<UpdateContext> = {}): Promise<void> {
  const host = ctx.host ?? (await import("../program.js")).updateHost;
  const full: UpdateContext = { running: cliVersion, tidegapHome: resolveTidegapHome(), ...ctx, host };
  process.exitCode = await (opts.check ? runUpdateCheck(full) : runUpdate(full));
}
