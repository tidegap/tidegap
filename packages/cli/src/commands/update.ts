/**
 * `tidegap update [--check | --rollback | --repair | --app | --extension]`,
 * and the page's Update button: its plan and its worker (`--worker`,
 * hidden, with `--app` or `--extension` for those targets). The program and the
 * page's route load this code only when they run it (`entries/update.js`,
 * its own bundle); the ledger and tick code it needs come from the program's
 * bundle at run time (`updateHost`).
 */

import { existsSync } from "node:fs";

import { resolveTidegapHome } from "@tidegap/core";

import { defaultAppPath, readAppProcess, runAppUpdate } from "../update/app.js";
import { extensionDir, runExtensionUpdate } from "../update/extension.js";
import type { UpdateTarget } from "../update/run-file.js";
import { resolveContext, runUpdate, runUpdateCheck, type UpdateContext } from "../update/run.js";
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
  /** Replace the Mac app with the release archive of this version (macOS). */
  app?: boolean;
  /** Replace the unpacked extension files in the Tidegap home with the release archive of this version. */
  extension?: boolean;
}

/** The context every caller gets: this version, the Tidegap home, the runtime folder's update and the program's host. */
async function fullContext(cliVersion: string, ctx: Partial<UpdateContext>): Promise<UpdateContext> {
  const host = ctx.host ?? (await import("../program.js")).updateHost;
  return { running: cliVersion, tidegapHome: resolveTidegapHome(), updateRuntime: runtimeUpdate, ...ctx, host };
}

/** What the page's Update button does (the route, `ui/update-route.ts`). */
export async function pageUpdatePlan(cliVersion: string, ctx: Partial<UpdateContext> = {}, target: UpdateTarget = "cli"): Promise<PagePlan> {
  return planPageUpdate(await fullContext(cliVersion, ctx), target);
}

/**
 * After a plain `tidegap update`: the Mac app and the extension files are
 * named as the next step when they are installed, never installed here
 * (each has its own flag and its own download).
 */
function archiveNextSteps(ctx: UpdateContext): void {
  const c = resolveContext(ctx);
  if (c.platform === "darwin" && existsSync(readAppProcess(c)?.bundle_path ?? defaultAppPath(c.home))) c.out(words.appNext);
  if (existsSync(extensionDir(c.tidegapHome, "chrome"))) c.out(words.extensionNext);
}

/** The command's action; leaves its exit code for Node to use. */
export async function updateAction(opts: UpdateCommandOptions, cliVersion: string, ctx: Partial<UpdateContext> = {}): Promise<void> {
  if ([opts.check, opts.rollback, opts.repair, opts.worker].filter(Boolean).length > 1 || [opts.check, opts.rollback, opts.repair, opts.app, opts.extension].filter(Boolean).length > 1) {
    process.stderr.write("Use one of --check, --rollback, --repair, --app and --extension.\n");
    process.exitCode = 1;
    return;
  }
  const full = await fullContext(cliVersion, ctx);
  const target: UpdateTarget = opts.app ? "app" : opts.extension ? "extension" : "cli";
  if (opts.worker) {
    process.exitCode = await runUpdateWorker(full, target);
    return;
  }
  try {
    if (opts.rollback || opts.repair) process.exitCode = await runRuntimeCommand(full, opts.rollback ? "rollback" : "repair");
    else if (target !== "cli") process.exitCode = await (target === "app" ? runAppUpdate(full) : runExtensionUpdate(full));
    else if (opts.check) process.exitCode = await runUpdateCheck(full);
    else {
      process.exitCode = await runUpdate(full);
      if (process.exitCode === 0) archiveNextSteps(full);
    }
  } catch (e) {
    // A file system error mid-update: one sentence with the way out, no stack trace.
    process.stderr.write(`${words.crashed((e as Error)?.message ?? String(e))}\n`);
    process.exitCode = 1;
  }
}
