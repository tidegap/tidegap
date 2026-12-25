/**
 * The page's Update button (updates plan U10, KTD4). The route asks
 * {@link planPageUpdate} what a click does, with the same code that decides
 * what `tidegap update` installs; when it installs, the route starts
 * `tidegap update --worker` with the copy the services run, detached in its
 * own session, and {@link runUpdateWorker} runs the update there. The worker
 * outlives the page server that started it (the Mac app replaces its page
 * server during an update), and `update-run.json` carries the result to the
 * next one. No signal handler: a worker that is killed leaves "running",
 * which the next reader reads as interrupted (`run-file.ts`).
 */

import { readUpdateRunFile, writeUpdateRunFile } from "./run-file.js";
import { resolveContext, runUpdate, serviceCopies, type UpdateContext } from "./run.js";
import { stepFor, words } from "./words.js";

/** What a click does. */
export type PagePlan =
  /** A task row runs or a tick holds its lock. */
  | { kind: "busy" }
  /** A kind `tidegap update` only explains: its sentence and the step, nothing starts. */
  | { kind: "printed"; line: string; command: string }
  /** The services run a copy `tidegap update` cannot update. */
  | { kind: "refused"; line: string; command: string }
  /** Start the worker with this argv: the service copy's `node` and script. */
  | { kind: "worker"; argv: string[] };

/** The worker's argv after the copy's `node` and script. */
export const WORKER_ARGS = ["update", "--worker"] as const;

/** The route's decision: the copies and the busy test of `tidegap update`, nothing written. */
export async function planPageUpdate(ctx: UpdateContext): Promise<PagePlan> {
  const c = resolveContext(ctx);
  const { running, service, db } = await serviceCopies(c);
  const target = service ?? running;
  const installs = target.kind === "npm-global" || target.kind === "pnpm-global" || target.kind === "runtime";
  if (!installs) {
    if (service !== undefined && service !== running) return { kind: "refused", line: words.serviceRefused(words.copyLine(target.kind, target.path), stepFor(target.kind)), command: stepFor(target.kind) };
    const line = target.kind === "npx" ? words.npx : target.kind === "source" ? words.source(target.path) : words.unknown(target.path || "(no path)");
    return { kind: "printed", line, command: stepFor(target.kind) };
  }
  if (c.host.taskRunning(db) || c.host.tickRunning(db)) return { kind: "busy" };
  return { kind: "worker", argv: [target.node, target.path, ...WORKER_ARGS] };
}

/**
 * `tidegap update --worker`: the update of `tidegap update`, its lines in
 * the log the route opened. When the update ended before it began to
 * install (another update holds the lock, a task started, nothing newer),
 * the file still holds the route's first state with this pid: the worker
 * writes the end with the last line printed.
 */
export async function runUpdateWorker(ctx: UpdateContext): Promise<number> {
  let last = { out: "", err: "" };
  const out = (l: string) => {
    last = { ...last, out: l };
    (ctx.out ?? ((x: string) => process.stdout.write(`${x}\n`)))(l);
  };
  const err = (l: string) => {
    last = { ...last, err: l };
    (ctx.err ?? ((x: string) => process.stderr.write(`${x}\n`)))(l);
  };
  let code: number;
  try {
    code = await runUpdate({ ...ctx, out, err });
  } catch (e) {
    err(words.crashed((e as Error)?.message ?? String(e)));
    code = 1;
  }
  const file = readUpdateRunFile(ctx.tidegapHome);
  if (file?.state === "running" && file.worker?.pid === process.pid) {
    const line = code === 0 ? last.out || words.workerDone : last.err || words.workerFailed;
    const { worker: _, ...run } = file;
    writeUpdateRunFile(ctx.tidegapHome, { ...run, state: code === 0 ? "done" : "failed", line, ended_at: (ctx.now?.() ?? new Date()).toISOString() });
  }
  return code;
}
