/**
 * What ends a tick process that hangs (`run/watchdog.ts`), in a bundle of its
 * own. The tick loads it at run time, so no other command carries it; the
 * thread runs this same file, and loads none of the program's code.
 */

import { workerData } from "node:worker_threads";

import { guard, type WatchdogData } from "../run/watchdog.js";

export { Watchdog } from "../run/watchdog.js";

const data = workerData as Partial<WatchdogData> | null;
if (data?.beats) guard(data as WatchdogData);
