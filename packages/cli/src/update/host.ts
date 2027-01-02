/**
 * What `tidegap update` needs from the program's own code: the busy test,
 * the hold on the ledger's ticks, the ledger meta and the process probes. The program
 * re-exports it, and the update's bundle (`entries/update.js`) imports the
 * program at run time, so the ledger and tick code are not bundled twice and
 * the update code stays out of the program's start-up.
 */

import { existsSync } from "node:fs";

import { defaultDbPath, TaskStore } from "@tidegap/core";

import { RELOAD_PENDING_FILE } from "../commands/install.js";
import { defaultExec } from "../platform/probe.js";
import { processStartedAt } from "../run/child-identity.js";
import type { LiveWork } from "../run/live-work.js";
import { holdWork, liveWork, type WorkHold } from "../run/work-hold.js";
import type { DispatcherRecord } from "./services.js";

/** The ledger meta key the page writes for a dispatcher it started (`ui/dispatcher.ts`). */
const UI_DISPATCHER_META_KEY = "ui_dispatcher";

export interface UpdateHost {
  /** What works on the ledger now, or undefined (never creates the ledger). */
  liveWork: (db: string) => LiveWork | undefined;
  /** Keep every tick away from the ledger, or say what works on it. */
  holdWork: (db: string) => WorkHold | LiveWork;
  defaultDbPath: () => string;
  /** The macOS marker of a tick agent reload still owed (`tidegap install`). */
  reloadPendingFile: string;
  /** The `ui_dispatcher` meta of the ledger, or undefined (never creates the ledger). */
  dispatcher: (db: string) => DispatcherRecord | undefined;
  /** A process's start time (ISO) through `ps`. */
  startedAt: (pid: number) => string | undefined;
  /** A process's command line through `ps`. */
  args: (pid: number) => string | undefined;
}

function dispatcher(db: string): DispatcherRecord | undefined {
  if (!existsSync(db)) return undefined;
  let store: TaskStore | undefined;
  try {
    store = new TaskStore({ dbPath: db });
    const m = JSON.parse(store.getMeta(UI_DISPATCHER_META_KEY) ?? "null") as Partial<DispatcherRecord> | null;
    return m && typeof m.pid === "number" && typeof m.started_at === "string" ? { pid: m.pid, started_at: m.started_at } : undefined;
  } catch {
    return undefined;
  } finally {
    store?.close();
  }
}

export const updateHost: UpdateHost = {
  liveWork,
  holdWork: (db) => holdWork(db, "update"),
  defaultDbPath,
  reloadPendingFile: RELOAD_PENDING_FILE,
  dispatcher,
  startedAt: (pid) => processStartedAt(pid),
  args: (pid) => {
    const out = defaultExec("ps", ["-ww", "-o", "args=", "-p", String(pid)]);
    return out.status === 0 ? out.stdout?.trim() || undefined : undefined;
  },
};
