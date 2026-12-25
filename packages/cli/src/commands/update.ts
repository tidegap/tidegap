/**
 * `tidegap update [--check | --rollback | --repair]`, and the page's Update
 * button: its plan and its worker (`--worker`, hidden). The program and the
 * page's route load this code only when they run it (`entries/update.js`,
 * its own bundle); the ledger and tick code it needs come from the program's
 * bundle at run time (`updateHost`).
 */

import { resolveTidegapHome } from "@tidegap/core";

import { runUpdate, runUpdateCheck, type UpdateContext } from "../update/run.js";
import { runRuntimeCommand, runtimeUpdate } from "../update/runtime-swap.js";
import { planPageUpdate, runUpdateWorker, type PagePlan } from "../update/worker.js";
import { words } from "../update/words.js";

export interface UpdateCommandOptions {
  check?: boolean;
  /** Swap the runtime folder's kept earlier version (`cli.prev`) back in. */
  rollback?: boolean;
  /** Finish or undo an interrupted runtime folder swap. */
  repair?: boolean;
  /** The page's detached update (`tidegap update --worker`, hidden): the update, its end in `update-run.json`. */
  worker?: boolean;
}

/** The context every caller gets: this version, the Tidegap home, the runtime folder's update and the program's host. */
async function fullContext(cliVersion: string, ctx: Partial<UpdateContext>): Promise<UpdateContext> {
  const host = ctx.host ?? (await import("../program.js")).updateHost;
  return { running: cliVersion, tidegapHome: resolveTidegapHome(), updateRuntime: runtimeUpdate, ...ctx, host };
}

/** What the page's Update button does (the route, `ui/update-route.ts`). */
export async function pageUpdatePlan(cliVersion: string, ctx: Partial<UpdateContext> = {}): Promise<PagePlan> {
  return planPageUpdate(await fullContext(cliVersion, ctx));
}

/** The command's action; leaves its exit code for Node to use. */
export async function updateAction(opts: UpdateCommandOptions, cliVersion: string, ctx: Partial<UpdateContext> = {}): Promise<void> {
  if ([opts.check, opts.rollback, opts.repair, opts.worker].filter(Boolean).length > 1) {
    process.stderr.write("Use one of --check, --rollback and --repair.\n");
    process.exitCode = 1;
    return;
  }
  const full = await fullContext(cliVersion, ctx);
  if (opts.worker) {
    process.exitCode = await runUpdateWorker(full);
    return;
  }
  try {
    if (opts.rollback || opts.repair) process.exitCode = await runRuntimeCommand(full, opts.rollback ? "rollback" : "repair");
    else process.exitCode = await (opts.check ? runUpdateCheck(full) : runUpdate(full));
  } catch (e) {
    // A file system error mid-update: one sentence with the way out, no stack trace.
    process.stderr.write(`${words.crashed((e as Error)?.message ?? String(e))}\n`);
    process.exitCode = 1;
  }
}
