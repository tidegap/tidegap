/** The thread that ends a tick process which hangs (`run/watchdog.ts`). Its own bundle: it loads none of the program's code. */

import { workerData } from "node:worker_threads";

import { guard, type WatchdogData } from "../run/watchdog.js";

guard(workerData as WatchdogData);
