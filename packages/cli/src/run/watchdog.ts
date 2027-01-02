/**
 * Ends a tick process that hangs. Its event loop can block for good (a system
 * call, a loop in a dependency), and then no timer and no signal handler of
 * the process runs, while it holds the tick lock and the right to start work.
 * A thread has its own event loop, so it still sees that the beats stopped.
 *
 * The thread ({@link guard}, `entries/watchdog.ts`) opens no ledger and
 * signals no process but its own. It counts its own ticks and reads no clock:
 * on macOS each clock of Node goes on while the machine sleeps, and a night of
 * sleep must not look like a hang.
 */

import { writeSync } from "node:fs";

/** How often the thread looks at the beats. */
const LOOK_MS = 15_000;
/** After this much of the thread's own ticks without a beat the process ends. */
const HANG_MS = 10 * 60_000;
/** A first pass longer than this gets the thread, also when it claimed nothing. */
const FIRST_PASS_MS = 5_000;

/** What the thread gets. */
export interface WatchdogData {
  /** One cell: each beat of the process adds to it. */
  beats: SharedArrayBuffer;
  lookMs: number;
  /** So many looks in a row without a beat are a hang. */
  looks: number;
  /** The log of this process has a time in front of each line (`log-stamp.ts`). */
  stamped: boolean;
}

/** One look of the thread, on each of its ticks; true when the process hangs. */
export function hangCounter(beats: () => number, looks: number): () => boolean {
  let seen = beats();
  let still = 0;
  return () => {
    const now = beats();
    still = now === seen ? still + 1 : 0;
    seen = now;
    return still >= looks;
  };
}

/** The work of the thread. `say` writes straight to the descriptor: the streams of a thread go through the event loop that hangs. */
export function guard({ beats, lookMs, looks, stamped }: WatchdogData, say: (line: string) => void = (line) => void writeSync(1, line)): void {
  const cell = new Int32Array(beats);
  const hangs = hangCounter(() => Atomics.load(cell, 0), looks);
  setInterval(() => {
    if (!hangs()) return;
    const minutes = Math.round((lookMs * looks) / 60_000);
    try {
      say(`${stamped ? `${new Date().toISOString()} ` : ""}tick: no pass ended for ${minutes} minutes, so this process hangs and ends itself; the next start goes on with the work\n`);
    } catch {
      // the log is full or closed: the process ends all the same
    }
    process.kill(process.pid, "SIGKILL");
  }, lookMs);
}

export interface WatchdogOptions {
  stamped?: boolean;
  /** The file of the thread, and its times (tests). */
  entry?: URL;
  lookMs?: number;
  hangMs?: number;
  firstPassMs?: number;
}

export class Watchdog {
  private readonly cell = new Int32Array(new SharedArrayBuffer(4));
  private readonly first: NodeJS.Timeout;
  private worker: import("node:worker_threads").Worker | undefined;
  private ended = false;

  private constructor(
    private readonly threads: typeof import("node:worker_threads"),
    private readonly o: WatchdogOptions,
  ) {
    this.first = setTimeout(() => this.start(), o.firstPassMs ?? FIRST_PASS_MS);
    this.first.unref();
  }

  /** Watch from now on: the thread starts with {@link start}, or when no {@link beat} comes in the first 5 s. */
  static async arm(opts: WatchdogOptions = {}): Promise<Watchdog> {
    // Loaded here: a command that runs no tick needs no threads.
    return new Watchdog(await import("node:worker_threads"), opts);
  }

  /** Start the thread, once. Work goes on without it when it cannot start. */
  start(): void {
    if (this.worker || this.ended) return;
    clearTimeout(this.first);
    const lookMs = this.o.lookMs ?? LOOK_MS;
    const workerData: WatchdogData = {
      beats: this.cell.buffer as SharedArrayBuffer,
      lookMs,
      looks: Math.ceil((this.o.hangMs ?? HANG_MS) / lookMs),
      stamped: this.o.stamped ?? false,
    };
    try {
      this.worker = new this.threads.Worker(this.o.entry ?? new URL("../entries/watchdog.js", import.meta.url), { workerData, env: {}, execArgv: [] });
      this.worker.on("error", (err) => this.notWatched(err));
      this.worker.unref();
    } catch (err) {
      this.notWatched(err);
    }
  }

  /** The process is alive: a pass returned, or the work between two passes went on. */
  beat(): void {
    clearTimeout(this.first);
    Atomics.add(this.cell, 0, 1);
  }

  /** The tick is done. */
  stop(): void {
    this.ended = true;
    clearTimeout(this.first);
    void this.worker?.terminate();
    this.worker = undefined;
  }

  private notWatched(err: unknown): void {
    // eslint-disable-next-line no-console
    console.warn(`[tidegap] tick: a hang of this process will not be seen: ${err instanceof Error ? err.message : String(err)}`);
  }
}
