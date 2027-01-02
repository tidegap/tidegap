/**
 * The process that works on a ledger. {@link Coordinator.run} makes short
 * passes (`Scheduler.pass`) beside the runs they started, and returns when
 * nothing is left: no run, no child that is being ended, no batch call, no
 * outcome that the ledger refused, no finish work, and no row that became due
 * meanwhile. A row for a later time and a batch that waits at its provider do
 * not keep it: the next start of the tick finds them.
 *
 * A pass begins when a run ends, and {@link PASS_EVERY_MS} after the last one.
 * Passes never overlap. Only forecasts make one wait, for a limited time;
 * the end of leftover children and the finish queue go on beside them.
 */

import {
  LAST_PASS_META_KEY,
  loadRunLimitSettings,
  Scheduler,
  stripControlChars,
  type CarbonAlert,
  type LockedTick,
  type PassResult,
  type StartedRun,
  type TickResultEntry,
} from "@tidegap/core";

import type { TickCommandOptions } from "../commands/tick.js";
import { clockLabel } from "../usage/index.js";
import { errText, FinishQueue, LEFT_STEPS_MS } from "./finish.js";
import { endLeftovers, hostChildReads } from "./leftovers.js";
import type { PassSetup } from "./setup.js";
import type { Watchdog } from "./watchdog.js";

/** How many runs work at the same time. */
const TOTAL_RUNS = 1;
/** The longest time between the end of a pass and the next one. */
const PASS_EVERY_MS = 30_000;
/** While other runs work, runs that end within this time share one pass. */
const SHARE_MS = 1_000;
/** How often a process that stays does the part of the tick itself: its evidence, the sweep of every job, the events, the housekeeping. */
const TICK_PART_MS = 60_000;
/** After passes failed for this long, the log says it, and a process without a live run leaves. */
const FAILING_MS = 10 * 60_000;
/** Two passes in a row count for at most this much of {@link FAILING_MS}: the machine can sleep between them. */
const FAILING_STEP_MS = 60_000;

/**
 * Takes a line of the log as it happens. `run` marks the lines that follow
 * one run; the summary counts those runs.
 */
export type TickLog = (line: string, run?: boolean) => void;

export interface CoordinatorOptions {
  opts: TickCommandOptions;
  dbPath: string;
  lockedTick: LockedTick;
  /** The setup of the first pass. */
  setup: PassSetup;
  /** Reads the setup of a later pass: the settings and the runners it works with. */
  setUp: (before: PassSetup, evidence: boolean) => Promise<PassSetup>;
  log: TickLog;
  /** Done with each part of the tick itself while the process stays. */
  housekeeping?: () => void;
  /** Default {@link TOTAL_RUNS}. */
  total?: number;
  /** The version whose code this process runs; undefined when it cannot be read, and then no pass compares it. */
  version?: string;
  /** Reads the version that is installed now. */
  installed?: () => string | undefined;
  /** Ends this process when it hangs. */
  watchdog?: Pick<Watchdog, "start" | "beat">;
}

export interface CoordinatorResult {
  exitCode: number;
  message: string;
  /** Another version is installed: this process starts nothing more. */
  outdated: boolean;
}

/** The clock of every wait and every age here: a step of the wall clock neither stops the passes nor makes one due. */
const clock = () => performance.now();

export class Coordinator {
  readonly scheduler: Scheduler;
  private readonly finish: FinishQueue;
  private setup: PassSetup;
  private readonly live = new Set<StartedRun>();
  /** Leftover children are being ended. */
  private ending = false;
  /** Once aborted, nothing new starts: the process leaves when its live work has ended. */
  private readonly leaving = new AbortController();
  private outdated = false;
  /** Another process has the right to start work. */
  private refused = false;

  /** A pass is due now. */
  private wanted = true;
  private passes = 0;
  private passedAt = 0;
  /** When the ledger last got the time of a complete pass. */
  private notedAt = Number.NEGATIVE_INFINITY;
  /** How long no pass was complete, as {@link FAILING_STEP_MS} counts it. */
  private failingFor = 0;
  private endedAt = Number.NEGATIVE_INFINITY;
  private tickPartAt = clock();
  private wake: () => void = () => {};

  private inspected = 0;
  private completed = 0;
  private failed = 0;
  /** The last pass did not reach its end, so what is due may not have started. */
  private incomplete = false;
  /** The last word on each task that waits for another attempt. */
  private readonly postponed = new Map<string, TickResultEntry>();
  /** The setup problems as last said. */
  private told = "";

  constructor(private readonly o: CoordinatorOptions) {
    const { opts, dbPath, lockedTick } = o;
    this.setup = o.setup;
    const setup = () => this.setup;
    this.scheduler = new Scheduler({
      dbPath,
      actor: "tick",
      lockedTick,
      maxRuns: o.total ?? TOTAL_RUNS,
      // A quota_reset series rolls to the label's next reset (ui v2).
      quotaConfig: () => this.setup.quotaConfig,
      defaultRegion: () => this.setup.region,
      // Same feed the MCP server uses, so the receipt's dispatch-time
      // intensity comes from the region's live feed (mock only as fallback).
      feed: {
        get source() {
          return setup().feed.source;
        },
        fetchForecast: (zone, hours) => this.setup.feed.fetchForecast(zone, hours),
      },
      // Stored on each `dispatched` event: the job sweep counts a run's age on awake time.
      sleepCounter: () => this.setup.sleepNow(),
      runLimits: () => loadRunLimitSettings(opts.budgetConfig !== undefined ? { path: opts.budgetConfig } : {}),
      carbonBudget: () => this.setup.carbonBudget,
      // At once: the ledger marks the alert as fired here, so a tick that is stopped would lose it.
      onCarbonAlert: (a: CarbonAlert) => {
        // eslint-disable-next-line no-console
        console.log(
          `!! CARBON BUDGET ALERT: ${a.windowKind} carbon budget crossed — ` +
            `${a.actualG} gCO2e used this window vs ${a.thresholdG} g threshold ` +
            `(crossed by task ${a.taskIdThatCrossed}). ` +
            `Window started ${a.windowStart}.`,
        );
      },
    });
    this.finish = new FinishQueue(opts, dbPath, setup, o.log, this.scheduler);
  }

  async run(): Promise<CoordinatorResult> {
    const { signal } = this.o.opts;
    const stop = () => this.stop();
    if (signal?.aborted) stop();
    signal?.addEventListener("abort", stop, { once: true });
    try {
      await this.work();
    } finally {
      signal?.removeEventListener("abort", stop);
      this.releaseWork();
      this.scheduler.shutdown();
    }
    return { exitCode: this.failed > 0 || this.incomplete ? 1 : 0, message: this.summary(), outdated: this.outdated };
  }

  /**
   * The process exits now: settle the runs that this tick still holds, and
   * give the ledger back. Synchronous. Returns what the exit ends, for the log.
   */
  forceStop(): string[] {
    this.leaving.abort();
    const lost = lostLine(this.finish.lost());
    try {
      const failed = this.scheduler.failHeldRuns().length;
      return [...(failed > 0 ? [`${failed} run(s) in flight failed as interrupted`] : []), ...lost];
    } finally {
      this.releaseWork();
    }
  }

  private async work(): Promise<void> {
    /** The tick's own part was done after the last thing that happened. */
    let reported = false;
    /** The last pass found work, so one more look for due rows is worth it. */
    let fresh = true;
    /** When the process leaves without the finish work that is left, and the least of it so far: each piece that ends gives the others their time again. */
    let leaveBy = Number.POSITIVE_INFINITY;
    let least = 0;
    for (;;) {
      // Not before the first pass: the watchdog starts by itself when that one takes long.
      if (this.passes > 0) this.o.watchdog?.beat();
      const { aborted } = this.leaving.signal;
      if (this.wanted && !this.passesEnded()) {
        if (await this.pass()) {
          reported = false;
          fresh = true;
          leaveBy = Number.POSITIVE_INFINITY;
        }
      } else if (this.live.size > 0 || this.ending) {
        await this.rest();
      } else if (!reported) {
        reported = true;
        // A tick that another one kept from its first start leaves everything to it.
        if (!this.refused || this.inspected > 0) void this.finish.endTick();
      } else if (this.finish.busy) {
        const { left } = this.finish;
        if (leaveBy === Number.POSITIVE_INFINITY || (!aborted && left < least)) {
          leaveBy = clock() + LEFT_STEPS_MS;
          least = left;
        }
        if (clock() >= leaveBy) {
          for (const line of lostLine(this.finish.lost())) this.o.log(`tick: ends before its reports are done; ${line}`);
          return;
        }
        await this.rest(this.finish.settled(), leaveBy);
      } else if (!aborted && fresh && this.newDue()) {
        fresh = false;
        this.wanted = true;
      } else return;
    }
  }

  /** Until a run ends, leftover children are ended, `also` settles, or it is time for a pass (or `until`). */
  private async rest(also?: Promise<void>, until = Number.POSITIVE_INFINITY): Promise<void> {
    await new Promise<void>((resolve) => {
      const passAt = this.passedAt + PASS_EVERY_MS;
      const wait = this.passesEnded() ? PASS_EVERY_MS : passAt - clock();
      const timer = setTimeout(() => {
        if (clock() >= passAt) this.wanted = true;
        resolve();
      }, Math.max(0, Math.min(wait, until - clock())));
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
      void also?.then(this.wake);
    });
    this.wake = () => {};
  }

  /** The process leaves and holds no run, so a pass has nothing to do any more. */
  private passesEnded(): boolean {
    return this.leaving.signal.aborted && this.live.size === 0;
  }

  /** One pass; true when it found or started something. Never rejects. */
  private async pass(): Promise<boolean> {
    // A process that stays is watched, also when it waits for no run.
    if (this.passes > 0) this.o.watchdog?.start();
    const share = this.endedAt + SHARE_MS - clock();
    if (this.live.size > 0 && share > 0) await new Promise((resolve) => setTimeout(resolve, share));
    this.wanted = false;
    let complete = false;
    try {
      if (!this.leaving.signal.aborted) await this.prepare();
      const { signal } = this.leaving;
      this.endLeftovers(signal);
      const { runners } = this.setup;
      // With no LLM adapter at all (a machine kept for command jobs), a due
      // prompt row waits for a host that can run it instead of failing. With
      // some keys, a row for a missing provider still fails loudly.
      const result = await this.scheduler.pass(runners.adapters, { holdUnserved: runners.llmCount === 0, signal, onClaim: () => this.o.watchdog?.start() });
      complete = result.complete;
      return this.take(result);
    } catch (err) {
      this.o.log(`tick: a pass failed: ${errText(err)}; the next one tries again`);
      return false;
    } finally {
      this.judge(complete);
      this.passes++;
      this.passedAt = clock();
    }
  }

  /** Note a complete pass for `tidegap status`; after {@link FAILING_MS} without one say it, and leave unless a run lives. */
  private judge(complete: boolean): void {
    const now = clock();
    this.incomplete = !complete && !this.refused && !this.leaving.signal.aborted;
    if (complete) {
      this.failingFor = 0;
      if (this.leaving.signal.aborted || now - this.notedAt < TICK_PART_MS) return;
      try {
        this.scheduler.ledger()?.setMeta(LAST_PASS_META_KEY, new Date().toISOString());
        this.notedAt = now;
      } catch {
        // the next pass notes it
      }
      return;
    }
    if (this.passes === 0) return;
    const before = this.failingFor;
    this.failingFor += Math.min(Math.max(0, now - this.passedAt), FAILING_STEP_MS);
    if (this.failingFor < FAILING_MS) return;
    const leaves = this.live.size === 0;
    if (before < FAILING_MS) this.o.log(`tick: no pass has succeeded for ${FAILING_MS / 60_000} minutes; ${leaves ? "this process ends, and the next start tries again" : "the live runs go on, and nothing else starts until one succeeds"}`);
    if (leaves) this.leaving.abort();
  }

  /** What comes before the work of a pass: its setup, the version check, and now and then the tick's own part. */
  private async prepare(): Promise<void> {
    if (this.passes > 0) {
      const tickPart = clock() - this.tickPartAt >= TICK_PART_MS;
      try {
        this.setup = await this.o.setUp(this.setup, tickPart);
      } catch (err) {
        this.o.log(`tick: could not read the settings: ${errText(err)}; the last ones stay`);
      }
      if (tickPart) {
        this.tickPartAt = clock();
        this.o.housekeeping?.();
        void this.finish.endTick();
      }
      // Live work keeps the right to start work; a tick that lost it starts nothing more.
      try {
        if (this.live.size > 0 && !this.scheduler.takeWork()) this.leaveToOther();
      } catch {
        // a busy ledger: each claim asks again
      }
    }
    this.setup.runners.ledger.of = () => this.scheduler.ledger();
    this.tellSetup();
    const installed = this.o.version === undefined ? undefined : this.o.installed?.();
    if (installed !== undefined && installed !== this.o.version && !this.leaving.signal.aborted) {
      this.o.log(`tick: version ${installed} is installed and this process runs ${this.o.version}; it starts nothing more, and the next start runs the new version`);
      this.outdated = true;
      this.leaving.abort();
    }
  }

  /** Say the problems of the setup once, and again when they change. */
  private tellSetup(): void {
    const { claudeWarnings, missingKeys } = this.setup;
    const lines = [...claudeWarnings];
    if (missingKeys.length > 0) {
      lines.push(
        `!! WARNING: pending tasks need ${missingKeys.join(" / ")} ` +
          `but that key is not set — those tasks cannot dispatch. ` +
          `Add it to ~/.config/tidegap/env.`,
      );
    }
    const now = lines.join("\n");
    if (now !== this.told) for (const line of lines) this.o.log(line);
    this.told = now;
  }

  /** End the children that dead runs left, beside the passes; a row or a run that one held back gets a pass. */
  private endLeftovers(signal: AbortSignal): void {
    if (this.ending) return;
    this.ending = true;
    void endLeftovers(this.scheduler, hostChildReads(this.o.opts.exec), { signal })
      .catch((err: unknown) => {
        this.o.log(`tick: could not end the processes that earlier runs left: ${errText(err)}; the next pass tries again`);
        return false;
      })
      .then((ended) => {
        this.ending = false;
        if (ended) this.wanted = true;
        this.wake();
      });
  }

  private take(result: PassResult): boolean {
    for (const line of result.messages) this.o.log(line);
    for (const entry of result.entries) {
      this.inspected++;
      this.count(entry);
    }
    for (const run of result.started) this.follow(run);
    if (result.refused) this.leaveToOther();
    return result.entries.length + result.started.length > 0;
  }

  private leaveToOther(): void {
    if (this.leaving.signal.aborted) return;
    this.refused = true;
    this.o.log("tick: another process works on this ledger; this one starts nothing");
    this.leaving.abort();
  }

  private follow(run: StartedRun): void {
    this.inspected++;
    this.live.add(run);
    if (run.phase !== "batch_poll") this.tell(run.taskId, run.phase === "batch_submit" ? "goes to the Batch API" : "started");
    void run.done.then((entry) => {
      this.live.delete(run);
      this.endedAt = clock();
      this.wanted = true;
      // Back in the queue for a direct run, which counts by itself.
      if (!entry) this.inspected--;
      else if (entry.status !== "submitted") this.count(entry);
      else if (run.phase === "batch_submit") this.tell(run.taskId, "waits for the Batch API");
      this.wake();
    });
  }

  private count(entry: TickResultEntry): void {
    const { taskId, status, retryAt } = entry;
    this.postponed.delete(taskId);
    if (status === "deferred" || status === "retrying") {
      this.postponed.set(taskId, entry);
      const from = retryAt ? ` ${clockLabel(new Date(retryAt), new Date())}` : " later";
      this.tell(taskId, status === "deferred" ? `deferred until${from}` : `failed, to retry from${from}`);
      return;
    }
    if (status === "completed") this.completed++;
    else this.failed++;
    this.tell(taskId, status);
    this.finish.add(entry);
  }

  private tell(taskId: string, what: string): void {
    this.o.log(`task ${stripControlChars(taskId)}: ${what}`, true);
  }

  /** The user's stop: nothing new starts, the live runs are ended and settled, and the process leaves. */
  private stop(): void {
    this.leaving.abort();
    // A run with a child process settles when its runner has stopped the child.
    this.scheduler.stopCalls();
    // A run that goes on, as a `claude` run does, must not look like a stop that was not heard.
    if (this.live.size > 0) this.o.log(`tick: stops, and waits for ${[...this.live].map((run) => stripControlChars(run.taskId)).join(", ")} to end; a second signal ends the process at once`);
    // An outcome that the ledger refused is tried again at once.
    this.wanted = true;
    this.wake();
  }

  /** Whether a row became due that the last pass did not look at. A ledger that cannot tell is left to the next start. */
  private newDue(): boolean {
    const { adapters, llmCount } = this.setup.runners;
    try {
      return this.scheduler.hasNewDue(adapters, { holdUnserved: llmCount === 0 });
    } catch {
      return false;
    }
  }

  private releaseWork(): void {
    try {
      this.scheduler.releaseWork();
    } catch {
      // the next tick sees that this process is gone
    }
  }

  private summary(): string {
    let msg = `tick: ${this.inspected} inspected, ${this.completed} dispatched, ${this.failed} failed`;
    const first = (status: TickResultEntry["status"]) => {
      const entries = [...this.postponed.values()].filter((e) => e.status === status);
      const at = Math.min(...entries.filter((e) => e.retryAt).map((e) => Date.parse(e.retryAt!)));
      return entries.length === 0 ? undefined : { n: entries.length, from: clockLabel(new Date(at), new Date()) };
    };
    const deferred = first("deferred");
    if (deferred) msg += `, ${deferred.n} deferred until ${deferred.from}`;
    const retrying = first("retrying");
    if (retrying) msg += `, ${retrying.n} to retry from ${retrying.from}`;
    return msg;
  }
}

const lostLine = (lost: string[]) => (lost.length > 0 ? [`not sent: ${stripControlChars(lost.join(", "))}`] : []);
