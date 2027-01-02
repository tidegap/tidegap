/** A live run of this version in a test ledger: claimed as a tick claims it, so it has its entry in the run register. */

import { runKey, type TaskStore } from "@tidegap/core";

const TICK = { id: "tick-a", pid: 4242 };

/** Start the run of a due scheduled row. */
export function startRun(store: TaskStore, taskId: string, opts: { project?: string; long?: boolean; now?: number } = {}): void {
  const { now = Date.now(), long = false, project } = opts;
  const claim = store.claimRun(taskId, {
    owner: TICK,
    now,
    describe: () => ({ ...(project ? { project } : {}), long, event: { kind: "dispatched", actor: "tick", details: { tick: TICK } } }),
  });
  if (!claim.claimed) throw new Error(`no run of ${taskId}: ${JSON.stringify(claim)}`);
}

/** Free the slot, as the tick does when the process of the run is gone. */
export function freeSlot(store: TaskStore, taskId: string): void {
  const entry = store.runRegister().get(taskId);
  if (!entry || !store.endRun(taskId, runKey(entry))) throw new Error(`${taskId} has no entry`);
}
