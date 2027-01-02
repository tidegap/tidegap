/**
 * The finish step: what the host does once a run has ended and its outcome
 * is in the ledger. {@link FinishQueue} takes the ended runs one by one and,
 * at the end, the tick itself.
 */

import {
  assessReadiness,
  eventTitle,
  isDefaultLedger,
  jobEndedBody,
  jobPausedTitle,
  NOTICE_EMOJI,
  noticeStatus,
  osChannel,
  osNotifyCommand,
  runnersFromSnapshot,
  runVerdict,
  sweepJobs,
  taskNotificationContent,
  TaskStore,
  TelegramClient,
  TICKER_CODES,
  type ChannelEvent,
  type CleanWindowEvent,
  type GridFeed,
  type Scheduler,
  type TaskRecord,
  type TickResultEntry,
} from "@tidegap/core";
import { spawn, type SpawnOptions } from "node:child_process";
import { platform as osPlatform } from "node:os";

import {
  channelSender,
  digestWaits,
  emitEvents,
  newEmitRound,
  registryDeps,
  RUNNER_CODES,
  splitBackoff,
  type EmitInput,
  type EmitRound,
  type SendQueue,
} from "../channels/emit.js";
import { channelSecretsPath } from "../channels/secrets.js";
import { envFileTelegramToken } from "../commands/env-file.js";
import type { TickCommandOptions } from "../commands/tick.js";
import { refreshDeliveryScripts } from "../delivery/scripts.js";
import { readTelegramEnv, underTest } from "../env.js";
import { sweepDeliveryLocks } from "../handoff/delivery-lock.js";
import { noticeSweep, wakeSweep } from "../handoff/notices.js";
import { resultFileSweep } from "../handoff/results.js";
import { ATTACHMENTS_SWEPT_META_KEY, attachmentsRoot, attachmentSweepDue, sweepAttachments } from "../jobs/attachments.js";
import { nextCleanWindow } from "../ui/summary.js";
import { EIA_NOTICE_META_KEY, type PassSetup } from "./setup.js";

/** How long the queue waits for one step; then it logs the step and goes on without it. */
export const FINISH_STEP_MS = 60_000;

/** How long the next message to a channel waits for the one before it; then it goes out beside that one. */
export const CHANNEL_SEND_MS = 60_000;

/** How long a tick with nothing else to do waits for its queue before it ends without it; a tick that is not stopped, from the last piece that ended. */
export const LEFT_STEPS_MS = 5 * 60_000;

/**
 * Reports each ended run by itself, once, in the order the runs end: its
 * job's sweep; its result file, session notice and wake; the carbon budget
 * check; the channel events of the run and its job. {@link endTick} does
 * what belongs to the tick. The messages of one channel go out one after the
 * other, in the order they were queued; no other channel, and no other step,
 * waits for them. Nothing that starts work waits for the queue. It
 * takes no lock: the caller holds the tick lock, and keeps it and the
 * scheduler until {@link busy} is false.
 *
 * Each step has {@link FINISH_STEP_MS}. A step over it goes on beside the
 * queue and settles its own marks. What it has not done when the process
 * ends, a later tick does from the ledger, except what {@link lost} names.
 */
export class FinishQueue {
  private tail: Promise<void> = Promise.resolve();
  /** Completed runs the carbon budget was not checked for, in the order they ended. */
  private unchecked: string[] = [];
  /** Runs that {@link endTick} reports: with the daily summary, or after one more sweep of a job that had not recorded them. */
  private withSummary: TickResultEntry[] = [];
  private round = newEmitRound();
  /** Pieces of work that are queued or under way, the steps over their time too. */
  private open = 0;
  private onIdle: Array<() => void> = [];
  private tickQueued = false;
  /** What cannot be sent by a later tick, from its run's end until it is sent. */
  private readonly unsent: string[] = [];
  /** The turn of each channel: settles when its last queued message has ended or is given up. */
  private readonly channels = new Map<string, Promise<void>>();

  /**
   * `setup` gives the setup of the last pass, `log` takes what the job sweeps
   * did and what went wrong, one line each. `scheduler` is absent when the
   * tick has nothing to run.
   */
  constructor(
    private readonly opts: TickCommandOptions,
    private readonly dbPath: string,
    private readonly setup: () => PassSetup,
    private readonly log: (line: string) => void,
    private readonly scheduler?: Scheduler,
  ) {}

  /** Queue the report of a run that completed or failed. */
  add(entry: TickResultEntry): void {
    if (entry.status === "completed") this.unchecked.push(entry.taskId);
    this.unsent.push(messageOf(entry));
    void this.queue(() => this.finish(entry));
  }

  /**
   * Queue the part of the tick itself: sweep every job, send the events of the
   * tick and do the housekeeping. A process that stays does it again and again;
   * one that is still queued stands for the next. Settles with {@link settled}.
   */
  endTick(): Promise<void> {
    if (!this.tickQueued) {
      this.tickQueued = true;
      void this.queue(() => this.tickPart());
    }
    return this.settled();
  }

  private async tickPart(): Promise<void> {
    this.tickQueued = false;
    await this.step("the job sweep", () => this.sweepJobs());
    await this.step("the channel events", () => {
      const event = "the events of the tick";
      this.unsent.push(event);
      return new Promise<void>((queued) => {
        void this.emit(this.withSummary.splice(0), undefined, queued).finally(() => {
          this.sent(event);
          queued();
        });
      });
    });
    await this.step("the housekeeping", async () => sweepHousekeeping(this.dbPath, this.setup().eiaNoticeDay()));
    this.round = newEmitRound();
  }

  /** How many pieces of work are queued or under way, a step that the queue went on without too. */
  get left(): number {
    return this.open;
  }

  /** Whether something is {@link left}. */
  get busy(): boolean {
    return this.open > 0;
  }

  /** Settles when the queue is not {@link busy}. */
  settled(): Promise<void> {
    return this.busy ? new Promise((resolve) => this.onIdle.push(resolve)) : Promise.resolve();
  }

  /** The messages that nobody sends when the process ends now. */
  lost(): string[] {
    return [...new Set(this.unsent)];
  }

  private sent(what: string): void {
    const at = this.unsent.indexOf(what);
    if (at >= 0) this.unsent.splice(at, 1);
  }

  private queue(work: () => Promise<void>): Promise<void> {
    this.tail = this.tail.then(work);
    return this.during(this.tail);
  }

  /** Count `work`, which never rejects, as {@link busy} until it settles. */
  private during(work: Promise<void>): Promise<void> {
    this.open++;
    return work.finally(() => {
      if (--this.open === 0) for (const idle of this.onIdle.splice(0)) idle();
    });
  }

  private async finish(entry: TickResultEntry): Promise<void> {
    const of = (what: string) => `${what} of ${entry.taskId}`;
    let jobId: string | undefined;
    await this.step(of("the job sweep"), async () => {
      jobId = this.scheduler?.ledger()?.get(entry.taskId)?.jobId;
      if (jobId !== undefined) await this.sweepJobs(jobId);
    });
    await this.step(of("the result file and the notice"), async () => reportSweep(this.dbPath, this.scheduler?.ledger()));
    await this.step(of("the carbon budget check"), async () => this.scheduler?.checkCarbonBudget(this.unchecked.splice(0)));
    if (this.undecided(entry.taskId)) {
      this.withSummary.push(entry);
      return;
    }
    void this.emit([entry], new Set(jobId !== undefined ? [jobId] : []));
  }

  /**
   * Whether the run's job has not recorded it yet, because the sweep failed,
   * lost the job row to another writer or is still on its way. Its message
   * depends on that record: a plain failure, a pause, or nothing before a
   * retry. A job that cannot be read counts as undecided.
   */
  private undecided(taskId: string): boolean {
    try {
      const store = this.scheduler?.ledger();
      const jobId = store?.get(taskId)?.jobId;
      const job = jobId !== undefined ? store?.getJob(jobId) : undefined;
      return job?.pendingTaskId === taskId || job?.extraTaskId === taskId;
    } catch {
      return true;
    }
  }

  private async sweepJobs(jobId?: string): Promise<void> {
    if (!this.scheduler) return;
    const swept = await sweepJobs(this.scheduler, new Date(), { sleepNow: this.setup().sleepNow(), jobId });
    for (const line of swept.messages) this.log(line);
  }

  /** Send the events of ended runs, or of the tick; a run's are in the queues of their channels when this returns. Never rejects. */
  private emit(results: readonly TickResultEntry[], jobs?: ReadonlySet<string>, onQueued?: () => void): Promise<void> {
    const ended = async (): Promise<void> => {
      const sent = await emitTickEvents(this.opts, this.dbPath, this.setup(), { results, jobs, round: this.round, log: this.log, queue: this.inTurn, onQueued });
      if (sent) for (const entry of results) this.sent(messageOf(entry));
      else this.withSummary.push(...results);
    };
    return this.during(ended().catch((err: unknown) => this.log(`tidegap: the channel events failed: ${errText(err)}`)));
  }

  /** One message to a channel at a time. One over {@link CHANNEL_SEND_MS} is given up: it goes on and settles its own marks. */
  private readonly inTurn: SendQueue = (job, send) => {
    const { id } = job.channel;
    const before = this.channels.get(id);
    const ended = before ? before.then(send) : send();
    const turn = (before ?? Promise.resolve()).then(async () => {
      if (await endsWithin(ended, CHANNEL_SEND_MS)) return;
      this.log(`tidegap: ${id}: ${job.event.kind} took more than ${CHANNEL_SEND_MS / 1000} s; the next message to it does not wait for it`);
    });
    this.channels.set(id, turn);
    return ended;
  };

  /** Run `work` for at most {@link FINISH_STEP_MS}; its error is one line, never a throw. */
  private async step(what: string, work: () => Promise<void>): Promise<void> {
    const ended = (async () => work())().catch((err: unknown) => {
      this.log(`tidegap: ${what} failed: ${errText(err)}`);
    });
    if (await endsWithin(ended, FINISH_STEP_MS)) return;
    this.log(`tidegap: ${what} took more than ${FINISH_STEP_MS / 1000} s; the tick went on without waiting for it`);
    void this.during(ended);
  }
}

export const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const messageOf = (entry: TickResultEntry) => `the message of ${entry.taskId}`;

/** Whether `work` settles within `ms`. */
export async function endsWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  // Not unref'd: with nothing else alive, node would exit before the limit.
  const over = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms)));
  try {
    return await Promise.race([work.then(() => true), over]);
  } finally {
    clearTimeout(timer);
  }
}

/** Starts a notification process; the tick never waits on it. */
export type NotifySpawner = (cmd: string, args: string[], opts: SpawnOptions) => void;

const NOTIFY_TIMEOUT_MS = 5_000;

const defaultSpawnNotify: NotifySpawner = (cmd, args, opts) => {
  // A test that reaches the default spawner must not post a real notification.
  if (underTest()) return;
  const child = spawn(cmd, args, opts);
  // A missing binary (no notify-send) or a failed toast is not a tick error.
  child.on("error", () => {});
  child.unref();
};

/**
 * A job run's toast: `<status emoji> <job title>`, then its verdict and the
 * last line of the one-off task toast (the grams and the show command).
 */
function jobRunToast(task: TaskRecord<unknown>, jobTitle: string): { title: string; body: string } {
  const plain = taskNotificationContent(task);
  const verdict = runVerdict(task) ?? (task.status === "failed" ? "failed" : "done");
  return { title: `${NOTICE_EMOJI[noticeStatus(task)]} ${eventTitle(task, jobTitle)}`, body: `${verdict}\n${plain.body.split("\n").pop()}` };
}

/**
 * The OS toast for a done or failed event, the `os` channel's sender.
 * Best-effort: an unknown platform or a spawner that throws posts nothing.
 */
function osToast(event: ChannelEvent, opts: TickCommandOptions): void {
  if (event.kind !== "task_done" && event.kind !== "task_failed") return;
  const { title, body } = event.jobEnded
    ? { title: `${NOTICE_EMOJI.ended} Tidegap: job ended`, body: jobEndedBody(event.jobEnded, event.task) }
    : event.kind === "task_failed" && event.jobPaused
      ? { title: `${NOTICE_EMOJI.failed} Tidegap: job paused`, body: `${jobPausedTitle(event.jobPaused)}\ntidegap jobs resume ${event.jobPaused.jobId}` }
      : event.jobTitle !== undefined
        ? jobRunToast(event.task, event.jobTitle)
        : taskNotificationContent(event.task);
  const command = osNotifyCommand(opts.platform ?? osPlatform(), title, body);
  if (!command) return;
  try {
    (opts.spawnNotify ?? defaultSpawnNotify)(command.cmd, command.args, {
      stdio: "ignore",
      timeout: NOTIFY_TIMEOUT_MS,
      ...(command.env ? { env: { ...process.env, ...command.env } } : {}),
    });
  } catch {
    // ignore: a notification never changes the tick outcome
  }
}

/** The next clean window from a live forecast (never the mock, never the fallback hour), with whether it is running now. */
async function forecastCleanWindow(feed: GridFeed, region: string, now: Date): Promise<(CleanWindowEvent & { now: boolean }) | null> {
  try {
    const f = await feed.fetchForecast(region, 24);
    if (f.source === "mock") return null;
    const w = nextCleanWindow(
      f.entries.map((e) => ({ t: e.datetime, g: e.carbonIntensityGCo2PerKwh, band: e.band })),
      now,
    );
    return w && !w.fallback ? { start: w.start, end: w.end, g: w.g, now: w.now } : null;
  } catch {
    return null;
  }
}

/** The clean window that is running now. */
async function currentCleanWindow(feed: GridFeed, region: string, now: Date): Promise<CleanWindowEvent | null> {
  const w = await forecastCleanWindow(feed, region, now);
  return w?.now ? { start: w.start, end: w.end, g: w.g } : null;
}

/** The next clean window, running or not, for the daily summary. */
async function upcomingCleanWindow(feed: GridFeed, region: string, now: Date): Promise<CleanWindowEvent | null> {
  const w = await forecastCleanWindow(feed, region, now);
  return w ? { start: w.start, end: w.end, g: w.g } : null;
}

/** What {@link emitTickEvents} reports: one ended run with its job, or the tick itself. */
interface EmitScope {
  results: readonly TickResultEntry[];
  /** Set for one run: only the final notices of these jobs, and no readiness, clean window or summary. */
  jobs?: ReadonlySet<string>;
  round: EmitRound;
  log: (line: string) => void;
  queue: SendQueue;
  onQueued?: () => void;
}

/**
 * Channel events of this tick (coherence U15): done and failed tasks, a
 * clean window that started, the `no_runner` problems, "running again"
 * after a sent daemon alert and, once a day, the
 * daily summary (integrations U15). With `scope.jobs`, only those of one
 * ended run and its job. The OS toast is
 * the implicit `os` channel. It opens its own ledger handle, so it can go on
 * after the tick that started it. False when the run has to wait for the
 * daily summary of this tick. Never throws.
 */
async function emitTickEvents(opts: TickCommandOptions, dbPath: string, setup: PassSetup, scope: EmitScope): Promise<boolean> {
  const { log, round } = scope;
  let store: TaskStore | undefined;
  try {
    store = new TaskStore({ dbPath });
    const now = new Date();
    if (scope.jobs && digestWaits(store, now, round)) return false;
    let send = opts.channelSend;
    if (!send) {
      // The env file first, read on every tick: a `tick --daemon` started by
      // the page inherits a process env that keeps an old token (KTD4).
      const tg = readTelegramEnv();
      const token = envFileTelegramToken(opts.envFile) ?? tg.token;
      send = channelSender({
        telegram: token ? new TelegramClient({ token, baseUrl: tg.apiBase }) : undefined,
        attachmentsRoot: attachmentsRoot(dbPath),
        log,
        os: (_message, event) => osToast(event, opts),
        // Secrets are read on every send and never enter `process.env` (KTD4, AE6).
        ...registryDeps({ dbPath, secretsFile: opts.secretsFile ?? channelSecretsPath(), log }),
        now: () => now,
      });
    }
    await emitEvents({
      store,
      send,
      results: scope.results,
      jobs: scope.jobs,
      round,
      queue: scope.queue,
      onQueued: scope.onQueued,
      ...(scope.jobs ? {} : await tickOnlyEvents(store, setup, round, now)),
      extraChannels: [osChannel(setup.osEnabled)],
      log,
      now,
    });
  } catch (err) {
    log(`tidegap: channel events skipped: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    store?.close();
  }
  return true;
}

/** The events that belong to the tick and not to one of its runs: readiness, the clean window and the daily summary. */
async function tickOnlyEvents(
  store: TaskStore,
  { feed, region, snapshot }: PassSetup,
  round: EmitRound,
  now: Date,
): Promise<Pick<EmitInput, "readiness" | "readinessScope" | "cleanWindow" | "digest">> {
  // A channel in backoff does not count: no forecast fetch for it (emit skips it too).
  const channels = splitBackoff(store, store.listChannels(), now, round).ready;
  const wantsWindow = channels.some((c) => c.enabled && c.events.includes("clean_window"));
  return {
    readiness: assessReadiness({
      daemon: "unknown",
      lastTickAt: now,
      runners: runnersFromSnapshot(snapshot),
      pendingByProvider: store.pendingProviderCounts(),
      now,
    }),
    readinessScope: [...RUNNER_CODES, ...TICKER_CODES],
    cleanWindow: wantsWindow ? await currentCleanWindow(feed, region, now) : null,
    digest: { store, nextWindow: () => upcomingCleanWindow(feed, region, now) },
  };
}

/** The result files, the session notice markers and the wake markers that the ledger has due, in this order, so a notice can name a written file. */
function reportSweep(dbPath: string, store: TaskStore | undefined): void {
  if (dbPath === ":memory:") return;
  if (store) resultFileSweep(store);
  if (!isDefaultLedger(dbPath)) return;
  try {
    if (store) noticeSweep(store);
    wakeSweep(store);
  } catch {
    // old wake markers still go
    wakeSweep(undefined);
  }
}

/**
 * The tick's housekeeping after a pass, also on the no-adapter return (it
 * covers tasks another writer, the Python core, finished), on one ledger
 * handle, best-effort, in this order:
 * - result files (`handoff/results.ts`), before the notice markers, so a
 *   notice can name a written file; skipped while no task or event changed
 *   since a sweep that left nothing to retry;
 * - the session notice markers: one per session with a finished task it was
 *   not told about yet (`handoff/notices.ts`), and the wake markers with
 *   nothing left to wait for; only for the default ledger, whose markers
 *   they are;
 * - the delivery scripts `tidegap delivery on` copied (`delivery/scripts.ts`),
 *   replaced when they came from another CLI version; also only for the
 *   default ledger, so a tick on a test ledger never writes the home;
 * - the attachment store: a run's files go 30 days after their folder was
 *   last written; at most once an hour, so a folder goes up to an hour late.
 *
 * First it records the day of an EIA line this tick printed
 * ({@link EIA_NOTICE_META_KEY}); unwritten, the next tick prints it again.
 * A tick whose EIA forecast had the key forgets the day.
 */
function sweepHousekeeping(dbPath: string, eiaNoticeDay?: string | null): void {
  if (dbPath === ":memory:") return;
  let store: TaskStore | undefined;
  try {
    store = new TaskStore({ dbPath });
  } catch {
    // unreadable ledger: the tick reports it; the file sweeps below still run
  }
  try {
    if (store && eiaNoticeDay !== undefined) {
      try {
        if (eiaNoticeDay !== null) store.setMeta(EIA_NOTICE_META_KEY, eiaNoticeDay);
        else if (store.getMeta(EIA_NOTICE_META_KEY) !== undefined) store.deleteMeta(EIA_NOTICE_META_KEY);
      } catch {
        // the next tick prints the line again
      }
    }
    reportSweep(dbPath, store);
    if (isDefaultLedger(dbPath)) {
      sweepDeliveryLocks();
      // The copies `tidegap delivery on` made follow this CLI's version.
      refreshDeliveryScripts();
    }
    sweepAttachmentStore(dbPath, store);
  } finally {
    store?.close();
  }
}

/** The attachment store's sweep, when {@link attachmentSweepDue}; every time without a ledger to record it in. */
function sweepAttachmentStore(dbPath: string, store: TaskStore | undefined): void {
  const root = attachmentsRoot(dbPath);
  if (!root) return;
  const now = new Date();
  let last: string | undefined;
  try {
    last = store?.getMeta(ATTACHMENTS_SWEPT_META_KEY);
  } catch {
    last = undefined;
  }
  if (!attachmentSweepDue(last, now)) return;
  sweepAttachments(root, now);
  try {
    store?.setMeta(ATTACHMENTS_SWEPT_META_KEY, now.toISOString());
  } catch {
    // unwritable meta: the next tick sweeps again
  }
}
