/**
 * Change feed for `tidegap ui` (KTD10). Only while a client listens it polls
 * `PRAGMA data_version`, then the ledger change counter, and only a moved
 * counter re-reads the task fingerprints and job revisions. A run that starts
 * or ends changes what every due task waits for, and their rows do not change:
 * the change names them too. The server calls
 * `emit` after its own writes, which `data_version` does not see. A client
 * that read before it subscribed, with a commit in between that nobody told
 * it, gets one `tasks` event with no ids and `jobs`, which every client takes
 * as "reload all".
 */

import { RUN_REGISTER_META_KEY, RunRegisterError, type TaskStore } from "@tidegap/core";

/** `ids`: tasks whose state changed; `jobs`: a job row changed (jobs U7). */
export type TaskChangeListener = (ids: string[], jobs?: boolean) => void;

/** The stored theme changed (`appearance` event); never sent on a ledger commit. */
export type AppearanceListener = (theme: string) => void;

/** A stored setting changed (`settings` event): the Settings section that shows it. Never sent on a ledger commit. */
export type SettingsSection = "region" | "limits" | "notifications" | "extension";
export type SettingsListener = (section: SettingsSection) => void;

/** How long before its subscription a client's own read still counts (a page reads and opens the stream together). */
export const READ_WINDOW_MS = 30_000;

interface Baseline {
  version: number;
  count: number;
  fingerprints: Map<string, string>;
  jobPrints: string;
  /** The dispatch of each live run, by task id. */
  runs: Map<string, number>;
}

/**
 * The lowest change counter the API answers of the last {@link READ_WINDOW_MS}
 * saw (a sliding-window minimum): an older answer leaves it once it is out of
 * the window, so a steady poller never pins an old value.
 */
class RecentReads {
  private queue: { count: number; at: number }[] = [];

  note(count: number, at: number): void {
    this.expire(at);
    while (this.queue.length > 0 && this.queue[this.queue.length - 1]!.count >= count) this.queue.pop();
    this.queue.push({ count, at });
  }

  min(now: number): number | undefined {
    this.expire(now);
    return this.queue[0]?.count;
  }

  private expire(now: number): void {
    while (this.queue.length > 0 && now - this.queue[0]!.at > READ_WINDOW_MS) this.queue.shift();
  }

  clear(): void {
    this.queue = [];
  }
}

/** The tasks whose run started or ended between two reads of the live runs. */
function movedRuns(before: ReadonlyMap<string, number>, after: ReadonlyMap<string, number>): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((id) => before.get(id) !== after.get(id));
}

export class TaskEvents {
  private readonly listeners = new Set<TaskChangeListener>();
  private readonly appearanceListeners = new Set<AppearanceListener>();
  private readonly settingsListeners = new Set<SettingsListener>();
  private base: Baseline | undefined;
  /**
   * The counters the recent API answers saw: the ledger's, read before the
   * answer, while no client listens; the baseline's (what the clients were
   * last told) while one does; -1 when neither could be read.
   */
  private readonly reads = new RecentReads();
  /** Subscribers that must reload everything, told on the next poll, after their hello. */
  private readonly catchUp = new Set<TaskChangeListener>();
  private started = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly store: TaskStore,
    private readonly intervalMs = 2_000,
  ) {}

  start(): void {
    this.started = true;
    this.arm();
  }

  stop(): void {
    this.started = false;
    this.listeners.clear();
    this.appearanceListeners.clear();
    this.settingsListeners.clear();
    this.idle();
    this.reads.clear();
  }

  subscribe(fn: TaskChangeListener): () => void {
    const first = this.listeners.size === 0;
    this.listeners.add(fn);
    // The subscriber may be the caller of a recent answer: if the ledger moved
    // past what that answer saw and nobody told it, the baseline must not absorb that.
    const seen = this.reads.min(Date.now());
    if (first) {
      this.base = this.readBaseline();
      this.arm();
    }
    if (this.base && seen !== undefined && seen !== this.base.count) this.catchUp.add(fn);
    return () => {
      this.catchUp.delete(fn);
      if (this.listeners.delete(fn) && this.listeners.size === 0) this.idle();
    };
  }

  /**
   * Called before the server answers an API request: notes the counter that
   * answer starts from, so a client that subscribes after it can tell whether
   * the ledger moved in between. Reads the counter only while no client listens.
   */
  noteRead(): void {
    let count: number;
    if (this.listeners.size > 0) count = this.base?.count ?? -1;
    else {
      try {
        count = this.store.ledgerChangeCount();
      } catch {
        count = -1;
      }
    }
    this.reads.note(count, Date.now());
  }

  /** Listen for theme changes; the ledger poller neither starts nor reads for them. */
  subscribeAppearance(fn: AppearanceListener): () => void {
    this.appearanceListeners.add(fn);
    return () => void this.appearanceListeners.delete(fn);
  }

  /** Tell every open page and Mac window the stored theme changed. */
  emitAppearance(theme: string): void {
    for (const fn of this.appearanceListeners) fn(theme);
  }

  /** Listen for settings changes; the ledger poller neither starts nor reads for them. */
  subscribeSettings(fn: SettingsListener): () => void {
    this.settingsListeners.add(fn);
    return () => void this.settingsListeners.delete(fn);
  }

  /** Tell every open page and Mac window a stored setting changed, so they read it again. */
  emitSettings(section: SettingsSection): void {
    for (const fn of this.settingsListeners) fn(section);
  }

  /** Push a change the poller cannot see (the server's own write). */
  emit(ids: string[], jobs = false): void {
    // The baseline stays as it is: re-reading it here could absorb a tick
    // commit that landed between the write and the next poll. The next
    // external commit may report these ids once more, which is harmless.
    for (const fn of this.listeners) fn(ids, jobs || undefined);
  }

  /** One poll step; public so tests need not wait on the timer. */
  poll(): void {
    if (this.listeners.size === 0) return;
    if (!this.base) {
      // The baseline failed when the first client came: take it now, and the clients reload everything.
      this.base = this.readBaseline();
      if (!this.base) return;
      for (const fn of this.listeners) this.catchUp.add(fn);
    }
    if (this.catchUp.size > 0) {
      // No ids: reload everything, the jobs included.
      const told = [...this.catchUp];
      this.catchUp.clear();
      for (const fn of told) fn([], true);
    }
    let v: number;
    let count: number;
    let runs: Map<string, number>;
    try {
      v = this.store.dataVersion();
      if (v === this.base.version) return;
      // The counter before the rows: a commit between the two reads is then seen again, never lost.
      ({ count, runs } = this.countAndRuns());
    } catch {
      return;
    }
    let next: Map<string, string>;
    let jobPrints: string;
    let waiting: string[] = [];
    try {
      // The end of a run takes its entry out after the row's own change: the counter does not move then.
      const moved = movedRuns(this.base.runs, runs);
      if (moved.length > 0) waiting = [...moved, ...this.dueIds()];
      if (count === this.base.count && moved.length === 0) {
        this.base.version = v;
        return;
      }
      next = this.store.taskFingerprints();
      jobPrints = this.jobSnapshot();
    } catch {
      // A busy or locked ledger: keep the old version so the next poll retries.
      return;
    }
    const prev = this.base;
    this.base = { version: v, count, fingerprints: next, jobPrints, runs };
    const ids = new Set(waiting);
    for (const [id, fp] of next) if (prev.fingerprints.get(id) !== fp) ids.add(id);
    for (const id of prev.fingerprints.keys()) if (!next.has(id)) ids.add(id);
    const changed = [...ids];
    const jobs = jobPrints !== prev.jobPrints;
    if (changed.length > 0 || jobs) for (const fn of this.listeners) fn(changed, jobs || undefined);
  }

  /** The baseline, read in the poll's order; undefined when the ledger is busy. */
  private readBaseline(): Baseline | undefined {
    try {
      const version = this.store.dataVersion();
      const { count, runs } = this.countAndRuns();
      return { version, count, fingerprints: this.store.taskFingerprints(), jobPrints: this.jobSnapshot(), runs };
    } catch {
      return undefined;
    }
  }

  private arm(): void {
    if (this.timer || !this.started || this.listeners.size === 0) return;
    this.timer = setInterval(() => this.poll(), this.intervalMs);
    this.timer.unref();
  }

  private idle(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.base = undefined;
    this.catchUp.clear();
  }

  /** The change counter and the live runs, in one statement. */
  private countAndRuns(): { count: number; runs: Map<string, number> } {
    const { count, meta } = this.store.changeCountAndMeta([RUN_REGISTER_META_KEY]);
    try {
      return { count, runs: new Map([...this.store.runsIn(meta.get(RUN_REGISTER_META_KEY)).values()].map((run) => [run.taskId, run.dispatchId])) };
    } catch (err) {
      if (err instanceof RunRegisterError) return { count, runs: new Map() };
      throw err;
    }
  }

  /** The tasks whose time has come: each may wait for a run slot. */
  private dueIds(): string[] {
    return this.store.list({ status: "scheduled", scheduledBy: new Date().toISOString() }).map((r) => r.taskId);
  }

  /** Every job row's id and revision (each job write adds one to it), removed jobs included. */
  private jobSnapshot(): string {
    return this.store
      .listJobs()
      .map((j) => `${j.jobId}:${j.revision}`)
      .join(",");
  }
}
