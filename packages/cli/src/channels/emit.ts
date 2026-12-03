/**
 * Channel events from a tick and from readiness (coherence U14, KTD12):
 * turn what the host observed into events, drop the ones already sent
 * (ledger meta), plan the jobs and send them. A send failure is one log
 * line; it never throws into the tick. `tidegap tick` calls {@link emitEvents};
 * the listener calls {@link notReadyEvent} for the ticker codes.
 */

import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";

import {
  buildDigest,
  DIGEST_AT_META_KEY,
  DIGEST_LAST_META_KEY,
  DIGEST_SENT_META_KEY,
  digestAt,
  digestDue,
  eventMessage,
  foldIntoDigest,
  headWithin,
  JOB_FINAL_FAILURES_META_KEY,
  jobAutoPauseReason,
  jobFinalFailureIds,
  jobLastRun,
  queueJobFinalFailure,
  KIND_DESCRIPTORS,
  payloadFor,
  planNotifications,
  telegramChatId,
  TICK_BY_META_KEY,
  TICKER_CODES,
  type Channel,
  type ChannelEvent,
  type CleanWindowEvent,
  type EventKind,
  type NotificationPayload,
  type OutgoingFiles,
  type TaskAttachment,
  type OutgoingMessage,
  type Readiness,
  type ReadinessCode,
  type ReadinessProblem,
  type SendJob,
  type TaskEvent,
  type TaskEventKind,
  type TaskRecord,
  type TaskStatus,
  ATTACHMENT_TYPES,
  TelegramError,
  type TelegramClient,
  type TickResultEntry,
  validateFields,
  jobNextLabel,
  runVerdict,
  noticeStatus,
  stripControlChars,
  zoneTimeLabel,
  type JobDigestLine,
  type JobRecord,
  type JobStatus,
} from "@tidegap/core";

import { attachmentPath } from "../jobs/attachments.js";
import { DRIVERS, type ChannelDriver, type DriverContext, type DriverKind } from "./drivers/index.js";
import { DeliveryError } from "./http.js";
import { readSecrets } from "./secrets.js";
import { uiPortsFor } from "./url-policy.js";

/** Meta key holding the last-sent not-ready problem keys (KTD12). */
export const NOT_READY_META_KEY = "notified:not_ready";

/** Meta key prefix of a sent clean window: `notified:clean_window:<start>`. */
export const CLEAN_WINDOW_META_PREFIX = "notified:clean_window:";

/**
 * Ticker problems only a process outside the tick can see: the listener
 * raises these (KTD11). The tick shares them only to send "running again"
 * after a sent alert, since a unit tick proves the ticker runs.
 */
export { TICKER_CODES };

/** Problems the tick raises; it passes these plus {@link TICKER_CODES} as its scope. */
export const RUNNER_CODES: readonly ReadinessCode[] = ["no_runner"];

/**
 * The job calls emit needs (`TaskStore` has them). Optional: a store
 * without them sends task events with no job titles, notify levels or
 * pause notices.
 */
export interface EmitJobStore {
  getJob?(jobId: string): JobRecord | undefined;
  listJobs?(filter?: { status?: JobStatus | readonly JobStatus[]; updatedSince?: string }): JobRecord[];
  updateJobIf?(next: JobRecord, expectedRevision: number): boolean;
  /** A job's runs, for the last finished run of an ended job. */
  list?(filter?: { jobId?: string; status?: TaskStatus | readonly TaskStatus[]; newestFirst?: boolean; limit?: number }): TaskRecord<unknown>[];
}

/** The ledger calls emit needs. */
export interface EmitStore extends EmitJobStore {
  get(taskId: string): TaskRecord<unknown> | undefined;
  getMeta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
  deleteMeta(key: string): void;
  /** Compare-and-set: write `next` (undefined deletes) only while the value is `expected`; whether it wrote. */
  setMetaIf(key: string, expected: string | undefined, next: string | undefined): boolean;
  listChannels(): Channel[];
}

/** The ledger calls the daily summary needs (`TaskStore` has them). */
export interface DigestStore extends Pick<EmitStore, "get" | "getMeta" | "setMeta" | "deleteMeta" | "getJob"> {
  listFinishedSince(since: string, until: string): TaskRecord<unknown>[];
  listEventsSince(since: string, until: string, kinds?: readonly TaskEventKind[]): TaskEvent[];
  list(filter?: { status?: TaskStatus }): TaskRecord<unknown>[];
}

/** Sends one message to one channel; throws on failure. `event` is what the message was built from. */
export type ChannelSender = (channel: Channel, message: OutgoingMessage, event: ChannelEvent) => Promise<void>;

/** Meta key prefix of a channel's last delivery: `channel_last:<id>` = {@link LastDelivery} (KTD11). */
export const CHANNEL_LAST_META_PREFIX = "channel_last:";

/** The last delivery to a channel: no secret and no response body, only a mapped code. */
export interface LastDelivery {
  at: string;
  ok: boolean;
  code?: string;
  /** Failed event sends in a row (a failed run counts once); absent after a success. */
  fails?: number;
  /** ISO time before which events skip this channel (backoff after a failed event send). */
  retry_at?: string;
}

/** The first wait after a failed send; it doubles per failed run up to {@link BACKOFF_CAP_MS}. */
const BACKOFF_FIRST_MS = 60_000;
const BACKOFF_CAP_MS = 60 * 60_000;

/** The wait after `fails` failed runs in a row: 1 min, 2, 4 … at most 1 h. */
export function backoffMs(fails: number): number {
  return Math.min(BACKOFF_FIRST_MS * 2 ** Math.max(0, Math.min(fails, 32) - 1), BACKOFF_CAP_MS);
}

/** The `channel_last:<id>` record, or undefined when absent or malformed. */
export function readLast(store: Pick<EmitStore, "getMeta">, id: string): LastDelivery | undefined {
  try {
    const v = JSON.parse(store.getMeta(`${CHANNEL_LAST_META_PREFIX}${id}`) ?? "null") as Partial<LastDelivery> | null;
    if (!v || typeof v.at !== "string" || typeof v.ok !== "boolean") return undefined;
    return {
      at: v.at,
      ok: v.ok,
      ...(typeof v.code === "string" ? { code: v.code } : {}),
      ...(!v.ok && typeof v.fails === "number" && v.fails > 0 ? { fails: v.fails } : {}),
      ...(!v.ok && typeof v.retry_at === "string" && Number.isFinite(Date.parse(v.retry_at)) ? { retry_at: v.retry_at } : {}),
    };
  } catch {
    return undefined;
  }
}

/** True while a channel's last event send failed and its backoff has not run out. */
export function backingOff(store: Pick<EmitStore, "getMeta">, channel: Channel, now: Date): boolean {
  if (channel.kind === "os") return false;
  const retryAt = readLast(store, channel.id)?.retry_at;
  return retryAt !== undefined && Date.parse(retryAt) > now.getTime();
}

/** The channels split by {@link backingOff}: `ready` get this run's events, `waiting` get none. */
export function splitBackoff(store: Pick<EmitStore, "getMeta">, channels: readonly Channel[], now: Date): { ready: Channel[]; waiting: Channel[] } {
  const ready: Channel[] = [];
  const waiting: Channel[] = [];
  for (const c of channels) (backingOff(store, c, now) ? waiting : ready).push(c);
  return { ready, waiting };
}

/**
 * Event kinds to treat as unsent: those quiet hours kept from a `ready`
 * channel ({@link quietHeldKinds}) and those a backing-off channel would
 * have got (quiet hours ignored). Their "sent" mark is undone unless another
 * channel got them, so a waiting channel gets them when its wait ends.
 */
export function heldKinds(events: readonly ChannelEvent[], ready: readonly Channel[], waiting: readonly Channel[], planned: readonly SendJob[], now: Date): Set<EventKind> {
  const held = quietHeldKinds(events, ready, planned, now);
  // A waiting channel gets no summary either, so the alerts folded into it are held too.
  const fold = awakeFold(events, waiting, now);
  for (const j of [...fold.jobs, ...fold.dropped]) held.add(j.event.kind);
  return held;
}

/** Longest payload text a registry kind sends; the host-built digest text has no other bound. */
export const MAX_PAYLOAD_TEXT = 4000;

/** Longest payload title a registry kind sends. */
export const MAX_PAYLOAD_TITLE = 256;

/** At most `n` UTF-16 units, the last an ellipsis when cut; the cut falls between grapheme clusters. */
const clip = (s: string, n: number) => (s.length > n ? `${headWithin(s, n - 1, true)}…` : s);

/** The payload with its title and text cut to the transport caps. */
export function capPayload(p: NotificationPayload): NotificationPayload {
  return { ...p, title: clip(p.title, MAX_PAYLOAD_TITLE), text: clip(p.text, MAX_PAYLOAD_TEXT) };
}

export interface ChannelSenderDeps {
  telegram?: TelegramClient;
  /** The attachment store (`attachmentsRoot`); absent, Telegram sends the text only. */
  attachmentsRoot?: string;
  /** Where a file that was not sent is reported; default stderr. */
  log?: (line: string) => void;
  os?: (message: OutgoingMessage, event: ChannelEvent) => void | Promise<void>;
  /** The secrets of a registry channel (`readSecrets`). Absent: registry kinds fail `not_configured`. */
  secrets?: (channelId: string) => Readonly<Record<string, string>> | undefined;
  /**
   * What the registry drivers need (the URL policy's UI ports), or a function
   * that builds it per send, so a long-running listener sees a `tidegap ui`
   * started after it. Absent: registry kinds fail `not_configured`.
   */
  driver?: DriverContext | (() => DriverContext);
  /** Tests: drivers instead of {@link DRIVERS}. */
  drivers?: Readonly<Record<DriverKind, ChannelDriver>>;
  now?: () => Date;
}

/**
 * The registry-kind deps of a host process: secrets read from `secretsFile`
 * and the URL policy's UI ports from the Tidegap home that holds the ledger
 * (the UI discovery file lives next to it), both on every send.
 */
export function registryDeps(opts: { dbPath: string; secretsFile: string; log?: (line: string) => void }): Pick<ChannelSenderDeps, "secrets" | "driver"> {
  return {
    secrets: (id) => readSecrets(id, opts.secretsFile, opts.log),
    driver: () => ({ http: { uiPorts: uiPortsFor(dirname(opts.dbPath)) } }),
  };
}

/**
 * A sender over the host's side effects: the Telegram client, the OS toast
 * (which formats from the event), and the registry drivers (KTD3), which
 * format the event's payload with the kind's descriptor, the row's
 * non-secret config and the channel's secrets.
 */
export function channelSender(deps: ChannelSenderDeps): ChannelSender {
  return async (channel, message, event) => {
    if (channel.kind === "telegram") {
      const chatId = telegramChatId(channel);
      if (!deps.telegram || chatId === undefined) throw new Error(`channel ${channel.id}: no Telegram client or chat id`);
      await deps.telegram.sendMessage(chatId, message.text, { buttons: message.buttons });
      await sendTelegramFiles(deps.telegram, chatId, message.files, { root: deps.attachmentsRoot, channelId: channel.id, log: deps.log });
    } else if (channel.kind === "os") {
      if (deps.os) await deps.os(message, event);
    } else {
      await sendRegistry(channel, event, deps);
    }
  };
}

/**
 * Send a message's files after its text, each as a photo (PNG, JPEG, WebP)
 * or a document (the rest). A photo Telegram refuses with HTTP 400 (a size
 * ratio it does not take) is sent once more as a document. A file that is
 * gone or still fails is logged as `tidegap: <channel id>: attachment <n>
 * not sent: <why>` and the rest still go: the text has arrived and names
 * the files, so the send counts as delivered.
 */
export async function sendTelegramFiles(
  client: TelegramClient,
  chatId: number | string,
  files: OutgoingFiles | undefined,
  opts: { root: string | undefined; channelId: string; log?: (line: string) => void },
): Promise<void> {
  if (!files || files.attachments.length === 0) return;
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  for (const a of files.attachments) {
    const why = await sendTelegramFile(client, chatId, files.taskId, a, opts.root);
    if (why) log(`tidegap: ${opts.channelId}: attachment ${a.index} not sent: ${why}`);
  }
}

/** The status or kind of a failed upload, for the log line. */
const uploadStatus = (err: unknown): string | number => (err instanceof TelegramError ? (err.status ?? err.kind) : "error");

/** Send one stored file; returns why it was not sent, or undefined. */
async function sendTelegramFile(client: TelegramClient, chatId: number | string, taskId: string, a: TaskAttachment, root: string | undefined): Promise<string | undefined> {
  let bytes: Buffer;
  try {
    if (!root) return "expired";
    bytes = await readFile(attachmentPath(root, taskId, a.file));
  } catch {
    return "expired";
  }
  const upload = { bytes, type: a.type, filename: a.name };
  const method = ATTACHMENT_TYPES[a.type].photo ? "sendPhoto" : "sendDocument";
  try {
    await client.sendFile(method, chatId, upload, a.name);
    return undefined;
  } catch (err) {
    if (method !== "sendPhoto" || !(err instanceof TelegramError) || err.status !== 400) return `${method} ${uploadStatus(err)}`;
  }
  try {
    await client.sendFile("sendDocument", chatId, upload, a.name);
    return undefined;
  } catch (err) {
    return `sendDocument ${uploadStatus(err)}`;
  }
}

/** One registry-kind send of a ledger row: its config plus its secrets. */
async function sendRegistry(channel: Channel, event: ChannelEvent, deps: ChannelSenderDeps): Promise<void> {
  if (!deps.secrets || !deps.driver) throw new DeliveryError("not_configured");
  const ctx = typeof deps.driver === "function" ? deps.driver() : deps.driver;
  const fields = { ...channel.config, ...deps.secrets(channel.id) };
  await deliverPayload(channel.kind as DriverKind, fields, payloadFor(event, deps.now?.() ?? new Date()), ctx, deps.drivers);
}

/**
 * Format `payload` for a registry kind with its field values (non-secret and
 * secret together) and send it through the kind's driver. The send path of
 * the tick and of `ChannelSetup` (connect and test). Any failure becomes a
 * {@link DeliveryError}, so no exception text (a URL) reaches a log or answer.
 */
export async function deliverPayload(
  kind: DriverKind,
  fields: Readonly<Record<string, unknown>>,
  payload: NotificationPayload,
  ctx: DriverContext,
  drivers: Readonly<Record<DriverKind, ChannelDriver>> = DRIVERS,
): Promise<void> {
  try {
    const descriptor = KIND_DESCRIPTORS[kind];
    if (!descriptor.ready || !descriptor.format) throw new DeliveryError("not_ready");
    const checked = validateFields(descriptor, fields);
    if (!checked.ok) throw new DeliveryError("invalid_config");
    const values = { ...checked.values, ...checked.secrets };
    if (descriptor.validate?.(values)) throw new DeliveryError("invalid_config");
    const spec = descriptor.format(capPayload(payload), values);
    await drivers[kind].send(spec, ctx);
  } catch (err) {
    throw err instanceof DeliveryError ? err : new DeliveryError("error");
  }
}

/**
 * Done and failed events for the tasks this tick finished (KTD12: only
 * those). A job occurrence carries the job's current title and follows the
 * job's notify level (jobs KTD10): `failures` drops the done event,
 * `summary` drops both; the daily summary still lists the run. A failed
 * job run whose retry is planned sends nothing: the retry's final outcome
 * notifies. A done event of a job carries its next run: the tick sweeps the
 * jobs first, so the job's pending occurrence (or the retry) is already
 * the next one.
 */
export function tickResultEvents(store: Pick<EmitStore, "get" | "getJob">, results: readonly TickResultEntry[], now: Date): ChannelEvent[] {
  const out: ChannelEvent[] = [];
  for (const r of results) {
    if (r.status !== "completed" && r.status !== "failed") continue;
    const task = store.get(r.taskId);
    if (!task || (task.status !== "completed" && task.status !== "failed")) continue;
    const job = task.jobId ? store.getJob?.(task.jobId) : undefined;
    if (job?.notify === "summary" || (job?.notify === "failures" && task.status === "completed")) continue;
    const jobTitle = job ? { jobTitle: job.title } : {};
    if (task.status === "failed") {
      if (job && (isRetryOf(job.pendingTaskId, task.taskId) || isRetryOf(job.extraTaskId, task.taskId))) continue;
      out.push({ kind: "task_failed", task, ...jobTitle });
      continue;
    }
    const jobNext = job?.pendingTaskId ? jobNextLabel(job, store.get(job.pendingTaskId), now) : undefined;
    out.push({ kind: "task_done", task, ...jobTitle, ...(jobNext ? { jobNext } : {}) });
  }
  return out;
}

/**
 * True when occurrence `next` is a later retry of the slot or extra run of
 * `failed`: ids `<job>~<seq>` or `<job>~<seq>x`, then `r`, `r2`, `r3`, ...
 */
function isRetryOf(next: string | undefined, failed: string): boolean {
  return next !== undefined && retryBase(next) === retryBase(failed) && retryOrdinal(next) > retryOrdinal(failed);
}

/** An occurrence id without its retry suffix. */
const retryBase = (id: string) => id.replace(/r\d*$/, "");

/** Which retry an occurrence id is: 0 for none, 1 for `r`, k for `rk`. */
function retryOrdinal(id: string): number {
  const m = /r(\d*)$/.exec(id);
  return m ? Number(m[1] || 1) : 0;
}

/** A job paused by its third failed slot (and maybe removed since) whose notice has not gone out (`pause_notified_at` unset). */
function needsPauseNotice(job: JobRecord): boolean {
  return (job.status === "paused" || job.status === "removed") && jobAutoPauseReason(job.pauseReason) !== undefined && job.pauseNotifiedAt === undefined;
}

/**
 * How long after its last write a removed job is still read for its final
 * notice. A removed job never changes again, so the list stays short; a
 * notice no channel could take for a week is not sent.
 */
const REMOVED_JOB_NOTICE_MS = 7 * 86_400_000;

/** The final notice of a job, and its mark field: the pause notice, the end notice, or none. */
function finalNotice(
  store: Pick<EmitStore, "get" | "list">,
  job: JobRecord,
): { event?: ChannelEvent; mark: "pauseNotifiedAt" | "endNotifiedAt" } | undefined {
  if (needsPauseNotice(job)) {
    const task = job.lastTaskId ? store.get(job.lastTaskId) : undefined;
    if (!task) return undefined;
    const reason = jobAutoPauseReason(job.pauseReason) ?? "";
    return { mark: "pauseNotifiedAt", event: { kind: "task_failed", task, jobTitle: job.title, jobPaused: { jobId: job.jobId, title: job.title, reason } } };
  }
  const ended = job.status === "ended" || (job.status === "removed" && job.endReason !== undefined);
  if (!ended || job.endNotifiedAt !== undefined) return undefined;
  // A job that ended before its first run has no run to name: it is marked with no event.
  const task = jobLastRun(store, job);
  if (!task) return { mark: "endNotifiedAt" };
  const failed = task.status === "failed";
  const jobEnded = { jobId: job.jobId, title: job.title, reason: job.endReason ?? "count", until: job.until, lastOutcome: failed ? "failed" : "ok" } as const;
  return {
    mark: "endNotifiedAt",
    event: failed ? { kind: "task_failed", task, jobTitle: job.title, jobEnded } : { kind: "task_done", task, jobTitle: job.title, jobEnded },
  };
}

/**
 * The final notices of jobs: one event per job that paused
 * itself (`task_failed`) or ended (`task_done` or `task_failed`, as its last
 * run went), also when it was removed since, whatever its notify level,
 * whoever paused or ended it. The
 * notice is claimed with a compare-and-set on the job's `pause_notified_at`
 * or `end_notified_at`, so two emitters never both send it. Also the
 * failure of each run whose planned retry was cancelled (the job sweep
 * queues it under {@link JOB_FINAL_FAILURES_META_KEY}): a `task_failed` that
 * follows the job's notify level, claimed by taking it off that list. `when` says
 * whether a notice can reach a channel in this run: `later` (every
 * subscribed channel is in quiet hours or backing off) leaves the job
 * untouched for a later run, `never` (no channel subscribes) marks it
 * notified with no event. Each claim carries its own `undo`, which puts the
 * mark back for a notice that reached no channel; `undo` puts every claimed
 * mark back.
 */
export function jobFinalEvents(
  store: Pick<EmitStore, "get" | "getJob" | "list" | "listJobs" | "updateJobIf" | "getMeta" | "setMetaIf">,
  now: Date,
  when: (event: ChannelEvent) => "now" | "later" | "never" = () => "now",
): { events: ChannelEvent[]; claims: Array<{ event: ChannelEvent; undo: () => void }>; undo: () => void } {
  const claims: Array<{ event: ChannelEvent; undo: () => void }> = [];
  const all = () => {
    for (const c of claims) c.undo();
  };
  if (!store.listJobs || !store.updateJobIf) return { events: [], claims, undo: all };
  try {
    const removed = store.listJobs({ status: "removed", updatedSince: new Date(now.getTime() - REMOVED_JOB_NOTICE_MS).toISOString() });
    for (const job of [...store.listJobs({ status: ["paused", "ended"] }), ...removed]) {
      const notice = finalNotice(store, job);
      if (!notice) continue;
      const reach = notice.event ? when(notice.event) : "never";
      if (reach === "later") continue;
      const marked: JobRecord = { ...job, [notice.mark]: now.toISOString(), revision: job.revision + 1 };
      if (!store.updateJobIf(marked, job.revision) || reach === "never" || !notice.event) continue;
      const unmarked: JobRecord = { ...marked, [notice.mark]: undefined, revision: marked.revision + 1 };
      claims.push({ event: notice.event, undo: () => void store.updateJobIf!(unmarked, marked.revision) });
    }
    // The end notice of a job names its last run: a queued failure of that run goes with it, not beside it.
    const named = new Set(claims.map((c) => (c.event.kind === "task_done" || c.event.kind === "task_failed" ? c.event.task.taskId : "")));
    claims.push(...finalFailureClaims(store, when, named));
  } catch (err) {
    // A ledger error midway: the notices already claimed go out on a later run.
    all();
    throw err;
  }
  return { events: claims.map((c) => c.event), claims, undo: all };
}

/**
 * The queued final failures that can reach a channel now, each taken off the
 * list with one compare-and-set; the undo of each puts its id back. An id
 * whose row is gone or not failed, whose job's notify level is `summary`,
 * that a job notice of this run already names (`named`), or that no channel
 * subscribes to, is taken off with no event; one every subscribed channel
 * holds (quiet hours, backoff) stays for a later run.
 */
function finalFailureClaims(
  store: Pick<EmitStore, "get" | "getJob" | "getMeta" | "setMetaIf">,
  when: (event: ChannelEvent) => "now" | "later" | "never",
  named: ReadonlySet<string>,
): Array<{ event: ChannelEvent; undo: () => void }> {
  const raw = store.getMeta(JOB_FINAL_FAILURES_META_KEY);
  const queued = jobFinalFailureIds(raw);
  const kept: string[] = [];
  const out: Array<{ event: ChannelEvent; undo: () => void }> = [];
  for (const id of queued) {
    const task = store.get(id);
    const job = task?.jobId ? store.getJob?.(task.jobId) : undefined;
    if (!task || task.status !== "failed" || job?.notify === "summary" || named.has(id)) continue;
    const event: ChannelEvent = { kind: "task_failed", task, ...(job ? { jobTitle: job.title } : {}) };
    const reach = when(event);
    if (reach === "later") kept.push(id);
    else if (reach === "now") out.push({ event, undo: () => void queueJobFinalFailure(store, id) });
  }
  if (kept.length === queued.length) return [];
  // Another process changed the list meanwhile: it is read again on the next run.
  if (!store.setMetaIf(JOB_FINAL_FAILURES_META_KEY, raw, kept.length > 0 ? JSON.stringify(kept) : undefined)) return [];
  return out;
}


function problemKey(p: ReadinessProblem): string {
  return p.provider ? `${p.code}:${p.provider}` : p.code;
}

function readKeys(raw: string | undefined): string[] {
  try {
    const v = JSON.parse(raw ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * The not-ready event for the problems in `scope`, once per change (KTD12):
 * sent when the current non-empty set differs from the last sent one,
 * forgotten when the scope turns ready, so a problem that clears and
 * returns is sent again. The tick and the listener share one meta key;
 * each touches only the codes in its scope. When a ticker problem was sent
 * and the ticker is fine now, the event is `recovered` ("running again"),
 * once: the mark is only there when the alert went out. While the last tick
 * was a manual `tick --once` (`last_tick_by`), a sent ticker mark is kept and
 * nothing is sent: that tick says nothing about the unit.
 *
 * The tick and the listener are two processes, so the mark is written by
 * compare-and-set against the value read here. When another process changed
 * it first, this one reads it again and decides from the new value (a few
 * times at most): for the same change the other process owns the event and
 * this one returns null; a change only this scope sees is still sent. `undo`
 * puts this scope's part of the mark back for a send that reached no
 * channel, and keeps the other scope's part as it is now; when another
 * process changed this scope's part since, it leaves the mark alone. Each
 * write of a scope's problems adds a stamp (`@<code>=<time><random>`), so a
 * mark another process wrote later with the same problems still counts as
 * changed: the undo never takes back an alert that process delivered.
 */
export function notReadyEvent(
  store: Pick<EmitStore, "getMeta" | "setMetaIf">,
  readiness: Readiness,
  scope: readonly ReadinessCode[],
): { event: ChannelEvent; undo: () => void } | null {
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const out = notReadyAttempt(store, readiness, scope);
    if (out !== "lost") return out;
  }
  return null;
}

/** Compare-and-set tries before a not-ready check or its undo gives up for this run. */
const CAS_ATTEMPTS = 3;

/** The write stamp of a scope in the not-ready mark, `@<code>=<time><random>`; an older reader keeps it as another scope's key. */
const STAMP = /^@([a-z_]+)=/;

function notReadyAttempt(
  store: Pick<EmitStore, "getMeta" | "setMetaIf">,
  readiness: Readiness,
  scope: readonly ReadinessCode[],
): { event: ChannelEvent; undo: () => void } | null | "lost" {
  const inScope = (key: string) => scope.includes((STAMP.exec(key)?.[1] ?? key.split(":")[0]) as ReadinessCode);
  const raw = store.getMeta(NOT_READY_META_KEY);
  const stored = readKeys(raw);
  const others = stored.filter((k) => !inScope(k));
  const problems = readiness.problems.filter((p) => scope.includes(p.code));
  const current = [...new Set(problems.map(problemKey))].sort();
  const beforeScope = stored.filter(inScope);
  const before = beforeScope.filter((k) => !STAMP.test(k)).sort();
  const ticker = (key: string) => TICKER_CODES.includes(key.split(":")[0] as ReadinessCode);
  const sentTicker = before.filter(ticker);
  const tickerFine = sentTicker.length > 0 && !current.some(ticker);
  const manual = tickerFine && store.getMeta(TICK_BY_META_KEY) === "manual";
  const recovered = tickerFine && !manual;
  const keys = manual ? [...current, ...sentTicker].sort() : current;
  const encode = (list: string[]) => (list.length > 0 ? JSON.stringify(list) : undefined);
  const written = keys.length > 0 ? [...keys, `@${scope[0]}=${Date.now().toString(36)}${randomBytes(4).toString("hex")}`] : [];
  const writtenSorted = [...written].sort().join("\n");
  const undo = () => {
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const now = store.getMeta(NOT_READY_META_KEY);
      const nowKeys = readKeys(now);
      // Another process changed this scope's part: the mark is its own now.
      if (nowKeys.filter(inScope).sort().join("\n") !== writtenSorted) return;
      const nowOthers = nowKeys.filter((k) => !inScope(k));
      const back = nowOthers.join("\n") === others.join("\n") ? raw : encode([...nowOthers, ...beforeScope]);
      if (store.setMetaIf(NOT_READY_META_KEY, now, back)) return;
    }
  };
  const event = (list: ReadinessProblem[]) => ({
    event: { kind: "not_ready", problems: list, ...(recovered ? { recovered: true as const } : {}) } satisfies ChannelEvent,
    undo,
  });
  if (keys.length === 0) {
    if (before.length > 0 && !store.setMetaIf(NOT_READY_META_KEY, raw, encode(others))) return "lost";
    return recovered ? event([]) : null;
  }
  if (keys.join("\n") === before.join("\n")) return null;
  if (!store.setMetaIf(NOT_READY_META_KEY, raw, encode([...others, ...written]))) return "lost";
  return event(problems);
}

/** The clean-window event once per window start; null when the window has not started or was sent. */
export function cleanWindowEvent(
  store: Pick<EmitStore, "getMeta" | "setMeta">,
  window: CleanWindowEvent | null | undefined,
  now: Date,
): ChannelEvent | null {
  if (!window) return null;
  const start = Date.parse(window.start);
  const end = Date.parse(window.end);
  if (!(start <= now.getTime() && now.getTime() < end)) return null;
  const key = `${CLEAN_WINDOW_META_PREFIX}${window.start}`;
  if (store.getMeta(key)) return null;
  store.setMeta(key, now.toISOString());
  return { kind: "clean_window", window };
}

/**
 * The daily summary when it is due (U15): null when no enabled channel
 * subscribes to `digest` (and then the ledger is not touched), before the
 * send time, after today's summary, or on an empty day. An empty day still
 * moves `notified:digest`, so tomorrow's window starts here. A built summary
 * sets `notified:digest` too; `undo` puts the old value back.
 */
export async function digestEvent(
  store: DigestStore,
  channels: readonly Channel[],
  opts: { now: Date; problems?: readonly ReadinessProblem[]; nextWindow?: () => Promise<CleanWindowEvent | null> },
): Promise<{ event: ChannelEvent; undo: () => void } | null> {
  if (!channels.some((c) => c.enabled && c.events.includes("digest"))) return null;
  const { now } = opts;
  const before = store.getMeta(DIGEST_LAST_META_KEY);
  const { due, since } = digestDue(now, before, digestAt(store.getMeta(DIGEST_AT_META_KEY)));
  if (!due) return null;
  const [from, until] = [since.toISOString(), now.toISOString()];
  const all = store.listFinishedSince(from, until);
  const jobs = jobDigestLines(store, all, now);
  const grouped = new Set(jobs.flatMap((j) => j.coveredTaskIds));
  const finished = all.filter((t) => !grouped.has(t.taskId));
  const postponedIds = [...new Set(store.listEventsSince(from, until, ["postponed"]).map((e) => e.taskId))];
  const queued = store.list({ status: "queued" }).length + store.list({ status: "scheduled" }).length;
  const event = buildDigest({
    since,
    now,
    jobs,
    done: finished.filter((t) => t.status === "completed"),
    failed: finished.filter((t) => t.status === "failed"),
    postponed: postponedIds.map((id) => store.get(id)).filter((t): t is TaskRecord<unknown> => t !== undefined),
    problems: opts.problems ?? [],
    queued,
    window: queued > 0 && opts.nextWindow ? await opts.nextWindow().catch(() => null) : null,
  });
  store.setMeta(DIGEST_LAST_META_KEY, until);
  return event ? { event, undo: restoreMeta(store, DIGEST_LAST_META_KEY, before) } : null;
}

/**
 * The summary's job lines (jobs KTD11): the finished runs in the window
 * grouped by job, in the order each job first finished. A run whose job row
 * is gone stays in the flat sections.
 */
export function jobDigestLines(store: Pick<DigestStore, "get" | "getJob">, finished: readonly TaskRecord<unknown>[], now: Date): JobDigestLine[] {
  if (!store.getJob) return [];
  const byJob = new Map<string, { job: JobRecord; runs: TaskRecord<unknown>[] }>();
  for (const t of finished) {
    if (!t.jobId) continue;
    let entry = byJob.get(t.jobId);
    if (!entry) {
      const job = store.getJob(t.jobId);
      if (!job) continue;
      entry = { job, runs: [] };
      byJob.set(t.jobId, entry);
    }
    entry.runs.push(t);
  }
  return [...byJob.values()].map(({ job, runs }) => {
    const last = runs[runs.length - 1]!;
    const finishedAt = new Date(last.completedAt ?? now.toISOString());
    const pending = job.status === "active" && job.pendingTaskId ? store.get(job.pendingTaskId) : undefined;
    const next = jobNextLabel(job, pending, now);
    const okRuns = runs.filter((r) => r.status === "completed");
    const grams = okRuns.reduce((n, r) => n + (r.receipt?.actualCarbonGCo2 ?? r.receipt?.estimatedCarbonGCo2 ?? 0), 0);
    const preview = runVerdict(last);
    return {
      title: stripControlChars(job.title).trim() || job.jobId,
      status: noticeStatus(last),
      runs: runs.length,
      failed: runs.length - okRuns.length,
      last: {
        outcome: last.status === "completed" ? ("ok" as const) : ("failed" as const),
        at: zoneTimeLabel(finishedAt, now, job.timeZone),
        late: last.deadline !== undefined && Date.parse(last.deadline) < finishedAt.getTime(),
        ...(preview ? { preview } : {}),
      },
      ...(next ? { next } : {}),
      ...(grams > 0 ? { grams } : {}),
      coveredTaskIds: runs.map((r) => r.taskId),
    };
  });
}

export interface EmitInput {
  store: EmitStore;
  send: ChannelSender;
  /** Entries of the tick that just ran. */
  results?: readonly TickResultEntry[];
  /** The tick's readiness; only problems in `readinessScope` are reported. */
  readiness?: Readiness;
  /** Default {@link RUNNER_CODES}; the CLI tick passes these plus {@link TICKER_CODES}. */
  readinessScope?: readonly ReadinessCode[];
  /** The clean window the host computed, if any (`tidegap ui` summary `nextCleanWindow`, without fallback). */
  cleanWindow?: CleanWindowEvent | null;
  /**
   * The daily summary's ledger reads and the next clean window it names.
   * Absent: no summary this run.
   */
  digest?: { store: DigestStore; nextWindow?: () => Promise<CleanWindowEvent | null> };
  /** Channels besides the ledger rows, e.g. `osChannel(...)`. */
  extraChannels?: readonly Channel[];
  log?: (line: string) => void;
  now?: Date;
}

/** Plan and send this run's events. Returns the counts; never throws. */
export async function emitEvents(input: EmitInput): Promise<{ sent: number; failed: number }> {
  const now = input.now ?? new Date();
  const log = input.log ?? (() => {});
  let jobs: SendJob[];
  let dropped: SendJob[];
  let held: Set<EventKind>;
  let folded: Set<EventKind>;
  const undo = new Map<EventKind, () => void>();
  let notices: ReturnType<typeof jobFinalEvents> | undefined;
  let noticeTarget: (c: Channel, event: ChannelEvent) => boolean = () => true;
  try {
    const events: ChannelEvent[] = [...tickResultEvents(input.store, input.results ?? [], now)];
    const window = cleanWindowEvent(input.store, input.cleanWindow, now);
    if (window) {
      events.push(window);
      const key = `${CLEAN_WINDOW_META_PREFIX}${input.cleanWindow!.start}`;
      undo.set("clean_window", () => input.store.deleteMeta(key));
    }
    if (input.readiness) {
      const nr = notReadyEvent(input.store, input.readiness, input.readinessScope ?? RUNNER_CODES);
      if (nr) {
        events.push(nr.event);
        undo.set("not_ready", nr.undo);
      }
    }
    // A channel in backoff gets nothing this run, and its summary is not built (no forecast fetch).
    const { ready: channels, waiting } = splitBackoff(input.store, [...(input.extraChannels ?? []), ...input.store.listChannels()], now);
    // A final notice is claimed only when a channel can get it in this run (not held by quiet hours or backoff).
    // The OS toast is always ready and never quiet, so it settles the notice only when no other channel subscribes to its kind.
    const subscribers = (e: ChannelEvent) => [...channels, ...waiting].filter((c) => c.enabled && c.events.includes(e.kind));
    noticeTarget = (c, e) => c.kind !== "os" || !subscribers(e).some((s) => s.kind !== "os");
    notices = jobFinalEvents(input.store, now, (e) =>
      planNotifications([e], channels.filter((c) => noticeTarget(c, e)), now).length > 0 ? "now" : subscribers(e).length > 0 ? "later" : "never",
    );
    if (notices.events.length > 0) {
      // The notice replaces the plain done or failed event of the run it names.
      const noticed = new Set(notices.events.map((e) => (e.kind === "task_done" || e.kind === "task_failed" ? e.task.taskId : "")));
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i]!;
        if ((e.kind === "task_done" || e.kind === "task_failed") && noticed.has(e.task.taskId)) events.splice(i, 1);
      }
      events.push(...notices.events);
    }
    if (input.digest) {
      // A summary error costs the summary only, never this run's other alerts.
      try {
        const digest = await digestEvent(input.digest.store, channels, { now, problems: input.readiness?.problems, nextWindow: input.digest.nextWindow });
        if (digest) {
          events.push(digest.event);
          undo.set("digest", digest.undo);
        }
      } catch (err) {
        log(`tidegap: daily summary skipped: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const planned = planNotifications(events, channels, now);
    held = heldKinds(events, channels, waiting, planned, now);
    ({ jobs, dropped } = foldIntoDigest(planned));
    // Also the kinds quiet hours kept from a channel whose summary lists them.
    folded = awakeFold(events, channels, now).folded;
  } catch (err) {
    log(`tidegap: channel events skipped: ${err instanceof Error ? err.message : String(err)}`);
    // Nothing was sent: every mark this run set goes back, so the next run sends it.
    for (const [kind, fn] of undo) {
      try {
        fn();
      } catch (e) {
        log(`tidegap: ${kind} will not be resent: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    undoNoticeClaims(notices?.claims ?? [], () => false, log);
    return { sent: 0, failed: 0 };
  }
  const res = await sendJobs(jobs, input.send, log, now, input.store);
  if (!res.sentKinds.has("digest")) {
    // The summary reached no channel: it and the alerts folded into it are sent again next run.
    for (const k of folded) held.add(k);
  } else {
    recordDigestSent(input.store, now, log);
    // A channel whose summary failed gets the alerts the fold removed for it, in this run.
    const missed = new Set(res.failedJobs.filter((j) => j.event.kind === "digest").map((j) => j.channel.id));
    const resend = dropped.filter((j) => missed.has(j.channel.id));
    // An alert a delivered summary carried reached that channel: it is sent, so a waiting channel's hold cannot resend it to it.
    for (const j of dropped) if (!missed.has(j.channel.id)) res.sentKinds.add(j.event.kind);
    if (resend.length > 0) addResult(res, await sendJobs(resend, input.send, log, now, input.store));
  }
  undoUnsent(res, undo, log, held);
  // Per notice, not per kind: another task_failed that got through says nothing about this notice.
  const failedJob = new Set(res.failedJobs);
  undoNoticeClaims(notices?.claims ?? [], (event) => jobs.some((j) => j.event === event && noticeTarget(j.channel, event) && !failedJob.has(j)), log);
  return { sent: res.sent, failed: res.failed };
}

/** Put back the claim of each final notice that `delivered` says reached no target channel, so the next run sends it again. */
function undoNoticeClaims(claims: ReadonlyArray<{ event: ChannelEvent; undo: () => void }>, delivered: (event: ChannelEvent) => boolean, log: (line: string) => void): void {
  for (const c of claims) {
    if (delivered(c.event)) continue;
    try {
      c.undo();
    } catch (err) {
      log(`tidegap: job notice will not be resent: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** Write {@link DIGEST_SENT_META_KEY}; a ledger error is one log line. */
function recordDigestSent(store: Pick<EmitStore, "setMeta">, at: Date, log: (line: string) => void): void {
  try {
    store.setMeta(DIGEST_SENT_META_KEY, at.toISOString());
  } catch (err) {
    log(`tidegap: summary send time not recorded: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Add the result of a second {@link sendJobs} call to `into`. */
function addResult(into: SendResult, more: SendResult): void {
  into.sent += more.sent;
  into.failed += more.failed;
  for (const k of more.sentKinds) into.sentKinds.add(k);
  for (const k of more.failedKinds) into.failedKinds.add(k);
  into.failedJobs.push(...more.failedJobs);
}

/** The plan with quiet hours off, folded into the summary: what each channel gets when it is awake. */
function awakeFold(events: readonly ChannelEvent[], channels: readonly Channel[], now: Date): ReturnType<typeof foldIntoDigest> {
  const awake = channels.map((c) => ({ ...c, config: { ...c.config, quiet: "off" } }));
  return foldIntoDigest(planNotifications(events, awake, now));
}

/**
 * Event kinds that quiet hours kept from a subscribed channel and that got
 * no job at all: their "sent" mark is undone like a failed send, so a
 * daemon-down or not-ready alert held at night still arrives after 09:00.
 * An alert that the same channel's summary lists is not held: the summary
 * carries it.
 */
export function quietHeldKinds(events: readonly ChannelEvent[], channels: readonly Channel[], jobs: readonly SendJob[], now: Date): Set<EventKind> {
  const planned = new Set(jobs.map((j) => j.event.kind));
  return new Set(awakeFold(events, channels, now).jobs.map((j) => j.event.kind).filter((k) => !planned.has(k)));
}

/** A function that puts meta `key` back to `before` (deleted when it was absent). */
export function restoreMeta(store: Pick<EmitStore, "setMeta" | "deleteMeta">, key: string, before: string | undefined): () => void {
  return () => (before === undefined ? store.deleteMeta(key) : store.setMeta(key, before));
}

/**
 * Forget the "sent" mark of an event kind that reached no channel, because
 * every send failed, or quiet hours or a channel's backoff held it
 * ({@link heldKinds}), so the next run sends it again.
 */
export function undoUnsent(res: SendResult, undo: ReadonlyMap<EventKind, () => void>, log: (line: string) => void, held: ReadonlySet<EventKind> = new Set()): void {
  for (const [kind, fn] of undo) {
    if (!(res.failedKinds.has(kind) || held.has(kind)) || res.sentKinds.has(kind)) continue;
    try {
      fn();
    } catch (err) {
      log(`tidegap: ${kind} will not be resent: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** What {@link sendJobs} did, with the event kinds that reached at least one channel and those that failed somewhere. */
export interface SendResult {
  sent: number;
  failed: number;
  /** Also `not_ready` when a channel may have taken a ticker alert or its "running again" ({@link countsAsSentWhenMaybeDelivered}). */
  sentKinds: Set<EventKind>;
  failedKinds: Set<EventKind>;
  /** The jobs whose send failed, in send order. */
  failedJobs: SendJob[];
}

/**
 * The "tick daemon is not running" alert and its "running again": a
 * `not_ready` event with ticker problems only (none for "running again").
 * They only inform, so a send of them that may have arrived
 * ({@link maybeDelivered}) counts as sent: one alert per outage, not two.
 * Every other event, task and job notices first, is sent again: a
 * duplicate is better than a missing failure notice.
 */
function countsAsSentWhenMaybeDelivered(event: ChannelEvent): boolean {
  return event.kind === "not_ready" && event.problems.every((p) => TICKER_CODES.includes(p.code));
}

/** A failed send the receiver may have taken: Telegram's or an HTTP channel's call ended after the request went out, or an email's after the message did. */
function maybeDelivered(err: unknown): boolean {
  return (err instanceof TelegramError || err instanceof DeliveryError) && err.maybeDelivered;
}

/**
 * Send planned jobs; a failure is one log line naming the channel and the
 * error (a `DeliveryError` carries its code only). With `store`, each job's
 * result is written to `channel_last:<id>` (KTD11; not for the implicit `os`):
 * a failure starts or extends the channel's backoff, a success ends it.
 * A ticker alert or "running again" that a channel may have taken counts as
 * sent for the marks, and still starts the backoff
 * ({@link countsAsSentWhenMaybeDelivered}).
 */
export async function sendJobs(
  jobs: readonly SendJob[],
  send: ChannelSender,
  log: (line: string) => void,
  now: Date = new Date(),
  store?: Pick<EmitStore, "getMeta" | "setMeta">,
): Promise<SendResult> {
  let sent = 0;
  let failed = 0;
  const sentKinds = new Set<EventKind>();
  const failedKinds = new Set<EventKind>();
  const failedJobs: SendJob[] = [];
  for (const job of jobs) {
    try {
      await send(job.channel, eventMessage(job.event, now), job.event);
      sent++;
      sentKinds.add(job.event.kind);
      recordLast(store, job.channel, now, { ok: true }, log);
    } catch (err) {
      failed++;
      const why = err instanceof Error ? err.message : String(err);
      if (maybeDelivered(err) && countsAsSentWhenMaybeDelivered(job.event)) {
        sentKinds.add(job.event.kind);
        log(`tidegap: ${job.channel.id}: ${job.event.kind} may have arrived, not sent again: ${why}`);
      } else {
        failedKinds.add(job.event.kind);
        failedJobs.push(job);
        log(`tidegap: ${job.channel.id}: ${job.event.kind} not sent: ${why}`);
      }
      recordLast(store, job.channel, now, { ok: false, code: err instanceof DeliveryError ? err.code : "error" }, log);
    }
  }
  return { sent, failed, sentKinds, failedKinds, failedJobs };
}

/** {@link writeLast} for an event send; the implicit `os` has no record, and a ledger error is one log line. */
function recordLast(store: Pick<EmitStore, "getMeta" | "setMeta"> | undefined, channel: Channel, at: Date, result: Pick<LastDelivery, "ok" | "code">, log: (line: string) => void): void {
  if (!store || channel.kind === "os") return;
  try {
    writeLast(store, channel.id, at, result);
  } catch (err) {
    log(`tidegap: ${channel.id}: last delivery not recorded: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Write `channel_last:<id>`, the one writer of that record, so every path
 * follows one backoff rule: a success ends the backoff. A failed event send
 * (`failure: "extend"`) counts one more failed run (two failed jobs of one
 * run count once) and sets `retry_at` by {@link backoffMs}. A failed manual
 * test (`"keep"`) records its code and keeps the current `fails`/`retry_at`.
 * Throws on a ledger error.
 */
export function writeLast(store: Pick<EmitStore, "getMeta" | "setMeta">, id: string, at: Date, result: Pick<LastDelivery, "ok" | "code">, failure: "extend" | "keep" = "extend"): void {
  const record: LastDelivery = { at: at.toISOString(), ...result };
  if (!result.ok) {
    const prev = readLast(store, id);
    if (failure === "keep") {
      if (prev?.fails !== undefined) record.fails = prev.fails;
      if (prev?.retry_at !== undefined) record.retry_at = prev.retry_at;
    } else {
      const prevFails = prev && !prev.ok ? (prev.fails ?? 1) : 0;
      record.fails = prev && !prev.ok && prev.at === record.at && prev.fails ? prev.fails : prevFails + 1;
      record.retry_at = new Date(at.getTime() + backoffMs(record.fails)).toISOString();
    }
  }
  store.setMeta(`${CHANNEL_LAST_META_PREFIX}${id}`, JSON.stringify(record));
}
