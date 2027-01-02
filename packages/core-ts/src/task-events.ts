/**
 * Task events (audit trail): one row per change of a task, in the ledger's
 * `task_events` table, written in the same transaction as the task write.
 * Shared by both cores; the Python core writes `dispatched`, `completed`,
 * `failed`, `attempt_failed` and `cancelled` rows with the same shape.
 */

import { includesWebTool } from "./claude-tools.js";
import { stripControlChars } from "./history.js";
import type { ProviderCallSpec, TaskRecord } from "./types.js";

export const TASK_EVENT_KINDS = [
  "created",
  "rescheduled",
  "postponed",
  "expedited",
  "cancelled",
  "dispatched",
  "completed",
  "failed",
  // A run failed and the retry policy queued another attempt: the task is
  // `scheduled` again. Not terminal: no notice, wake, result file or series
  // roll. Details: `attempt`, `failure_class`, `error` (first line),
  // `retry_at`, and the run's own keys (`steps`, `stopped_by`).
  "attempt_failed",
  "deferred",
  "replied",
  // A Claude Code session was told the task finished (its prompt hook, a
  // `queue wait` that printed the result, or a wake). At most one per finish:
  // details carry the task's `completed_at`.
  "notified",
  // The tick wrote the task's result file, or could not (`written: false`
  // with the error). At most one per task.
  "result_file",
  // The job sweep decided that a run of a job bound to a session is a
  // session notice: `reasons` (failed, matched, ended) and `wake`. At most one
  // per finish: details carry the run's `completed_at`. Node core only.
  "session_notice",
  // A line a long `command` run printed while it ran (`line`, `seq`), within
  // the caps of `createProgressRecorder`.
  "progress",
] as const;

export type TaskEventKind = (typeof TASK_EVENT_KINDS)[number];

/**
 * Who made the change: `agent:<host>`, `page`, `client:<name>`, `cli`,
 * `tick`, `telegram`, `openclaw` or `system`.
 */
export type TaskEventActor = string;

export interface TaskEvent {
  id: number;
  taskId: string;
  /** ISO-8601. */
  at: string;
  kind: TaskEventKind;
  actor: TaskEventActor;
  /** snake_case keys: `from` / `to` timing, `reason`, `preset`, `provider`, `model`, `error`… */
  details: Record<string, unknown>;
}

/** An event to write with a task change; `taskId` and `at` come from the write. */
export interface TaskEventInput {
  kind: TaskEventKind;
  actor?: TaskEventActor;
  details?: Record<string, unknown>;
}

const FIXED_ACTORS: ReadonlySet<string> = new Set(["page", "cli", "tick", "telegram", "openclaw", "system"]);
const NAME_MAX = 64;

/**
 * A valid actor string, or `system`. `agent:` and `client:` names lose
 * control characters and are cut to 64 characters. Never throws: an audit
 * write must not block a task action.
 */
export function normalizeActor(actor: unknown): TaskEventActor {
  if (typeof actor !== "string") return "system";
  if (FIXED_ACTORS.has(actor)) return actor;
  const m = /^(agent|client):(.*)$/s.exec(actor);
  if (!m) return "system";
  // eslint-disable-next-line no-control-regex
  const name = m[2]!.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, NAME_MAX);
  return name ? `${m[1]}:${name}` : "system";
}

export function isTaskEventKind(kind: unknown): kind is TaskEventKind {
  return typeof kind === "string" && (TASK_EVENT_KINDS as readonly string[]).includes(kind);
}

type Timing = { scheduled_for: string | null; not_before: string | null; deadline: string | null };

function timing(r: TaskRecord<unknown>): Timing {
  return { scheduled_for: r.scheduledFor ?? null, not_before: r.notBefore ?? null, deadline: r.deadline ?? null };
}

/**
 * The run facts of a `created` or `dispatched` event. Every `claude-code`
 * row gets its planned mode: `fork` when it can run in a copy of its origin
 * session (a checked origin, which a job occurrence never has, no web
 * tool, and its folder is the session's), else `fresh`; the receipt's `session` records
 * what the run did. A `claude-code` row with handoff fields also gets its
 * profile, tools and folder, and a one-off command its folder. Empty for
 * every other row.
 */
function handoffDetails(r: TaskRecord<unknown>): Record<string, unknown> {
  if (!r.bodyJson) return {};
  let spec: ProviderCallSpec;
  try {
    spec = JSON.parse(r.bodyJson) as ProviderCallSpec;
  } catch {
    return {};
  }
  if (spec?.provider === "command" && spec.command?.origin === "cli") return { cwd: spec.command.cwd ?? null };
  if (spec?.provider !== "claude-code") return {};
  const handoff = spec.handoff && typeof spec.handoff === "object" ? spec.handoff : undefined;
  const tools = Array.isArray(spec.tools) ? spec.tools : null;
  const cwd = typeof handoff?.cwd === "string" ? handoff.cwd : null;
  const fork =
    spec.origin?.agent === "claude-code" &&
    !!r.originSessionId &&
    !!r.originCwd &&
    !(tools && includesWebTool(tools)) &&
    (cwd === null || cwd === r.originCwd);
  const planned_mode = fork ? "fork" : "fresh";
  if (!handoff) return { planned_mode };
  return { profile: handoff.profile ?? null, tools, cwd, planned_mode };
}

function providerModel(bodyJson: string | undefined): Record<string, unknown> {
  if (!bodyJson) return {};
  try {
    const spec = JSON.parse(bodyJson) as { provider?: unknown; model?: unknown };
    return {
      ...(typeof spec.provider === "string" ? { provider: spec.provider } : {}),
      ...(typeof spec.model === "string" ? { model: spec.model } : {}),
    };
  } catch {
    return {};
  }
}

const MOVE_KINDS: ReadonlySet<TaskEventKind> = new Set(["rescheduled", "postponed", "expedited"]);
const SPEC_KINDS: ReadonlySet<TaskEventKind> = new Set(["created", "dispatched", "completed", "failed", "attempt_failed"]);

/**
 * The details of one event: `from` / `to` timing for moves and run-now,
 * provider and model for created / dispatched / completed / failed /
 * attempt_failed, the first line of the error for failed, then `extra`.
 */
export function eventDetails(
  kind: TaskEventKind,
  prev: TaskRecord<unknown> | undefined,
  next: TaskRecord<unknown>,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (MOVE_KINDS.has(kind)) {
    if (prev) out.from = timing(prev);
    out.to = timing(next);
  }
  if (kind === "created") {
    const t = timing(next);
    if (t.deadline) out.deadline = t.deadline;
    if (t.not_before) out.not_before = t.not_before;
  }
  if (SPEC_KINDS.has(kind)) Object.assign(out, providerModel(next.bodyJson));
  if (kind === "created" || kind === "dispatched") Object.assign(out, handoffDetails(next));
  if (kind === "failed" && next.error) out.error = next.error.split("\n")[0]!.slice(0, 300);
  return { ...out, ...extra };
}

/** The newest event `match` accepts, by its id: a clock step can reverse the times a list is ordered by. */
export function newestEvent(events: readonly TaskEvent[], match: (e: TaskEvent) => boolean): TaskEvent | undefined {
  let newest: TaskEvent | undefined;
  for (const e of events) if (match(e) && !(newest && e.id < newest.id)) newest = e;
  return newest;
}

/** The dispatch of the current (or last) run: the one that says who owns it and since when. */
export function newestDispatch(events: readonly TaskEvent[]): TaskEvent | undefined {
  return newestEvent(events, (e) => e.kind === "dispatched");
}

/** The kind a status change implies when the writer named none (terminal moves only). */
export function impliedEventKind(prevStatus: string, nextStatus: string): TaskEventKind | undefined {
  if (prevStatus === nextStatus) return undefined;
  if (nextStatus === "completed" || nextStatus === "failed" || nextStatus === "cancelled") return nextStatus;
  return undefined;
}

function short(iso: unknown): string {
  return typeof iso === "string" ? iso : "none";
}

/** A one-line summary of the details, or "". */
export function eventSummary(e: Pick<TaskEvent, "kind" | "details">): string {
  const d = e.details ?? {};
  const from = (d.from ?? {}) as Partial<Timing>;
  const to = (d.to ?? {}) as Partial<Timing>;
  const parts: string[] = [];
  switch (e.kind) {
    case "expedited":
      parts.push(`not_before was ${short(from.not_before)}`, `scheduled_for ${short(from.scheduled_for)} -> ${short(to.scheduled_for)}`);
      break;
    case "rescheduled":
    case "postponed":
      if (typeof d.preset === "string") parts.push(`preset ${d.preset}`);
      parts.push(`scheduled_for ${short(from.scheduled_for)} -> ${short(to.scheduled_for)}`);
      if (from.not_before !== to.not_before) parts.push(`not_before ${short(from.not_before)} -> ${short(to.not_before)}`);
      break;
    case "deferred":
      parts.push(`retry at ${short(d.retry_at)}`);
      break;
    case "attempt_failed":
      parts.push(`attempt ${typeof d.attempt === "number" ? d.attempt : "?"} (${short(d.failure_class)})`, `retry at ${short(d.retry_at)}`);
      if (typeof d.error === "string") parts.push(d.error);
      break;
    case "replied":
      parts.push(`reply ${short(d.child_task_id)}`);
      break;
    case "notified":
      parts.push(`via ${short(d.via)}`);
      break;
    case "result_file":
      parts.push(d.written === true ? `written ${short(d.path)}` : `not written: ${short(d.error)}`);
      break;
    case "session_notice":
      if (Array.isArray(d.reasons)) parts.push(d.reasons.filter((r): r is string => typeof r === "string").join(", "));
      parts.push(d.wake === true ? "wakes the session" : "no wake");
      break;
    case "progress":
      if (typeof d.line === "string") parts.push(d.line);
      break;
    case "failed":
      if (typeof d.error === "string") parts.push(d.error);
      break;
    default:
      if (typeof d.provider === "string") parts.push(`${d.provider}${typeof d.model === "string" ? `/${d.model}` : ""}`);
  }
  if (typeof d.reason === "string") parts.push(d.reason);
  return parts.join("; ");
}

/**
 * One line per failed attempt the retry policy queued again, since the
 * newest `created` event or manual retry, for the text views: key
 * `attempt_<n>`, text `failed <at> (<class>): <error>; next attempt from
 * <retry_at>`. `events` are oldest first.
 */
export function attemptLines(events: readonly Pick<TaskEvent, "at" | "kind" | "details">[]): { key: string; text: string }[] {
  const out: { key: string; text: string }[] = [];
  for (const e of events) {
    if (e.kind === "created" || (e.kind === "rescheduled" && e.details?.reason === "retry")) out.length = 0;
    if (e.kind !== "attempt_failed") continue;
    const d = e.details ?? {};
    const n = typeof d.attempt === "number" ? d.attempt : out.length + 1;
    const cls = typeof d.failure_class === "string" ? ` (${d.failure_class})` : "";
    const error = typeof d.error === "string" ? `: ${d.error}` : "";
    const next = typeof d.retry_at === "string" ? `; next attempt from ${d.retry_at}` : "";
    out.push({ key: `attempt_${n}`, text: `failed ${e.at}${cls}${error}${next}` });
  }
  return out;
}

/** `<at> <kind> by <actor>[ - <summary>]`, one line. */
export function formatTaskEvent(e: Pick<TaskEvent, "at" | "kind" | "actor" | "details">): string {
  const summary = eventSummary(e);
  return `${e.at} ${e.kind} by ${e.actor}${summary ? ` - ${summary}` : ""}`;
}

/** The API / JSON shape of one event. */
export function taskEventJson(e: TaskEvent): { at: string; kind: TaskEventKind; actor: string; details: Record<string, unknown> } {
  return { at: e.at, kind: e.kind, actor: e.actor, details: e.details };
}

/** A run reports no progress in its first 5 seconds: a fast run writes none. */
export const PROGRESS_QUIET_MS = 5_000;
/** At most one progress event per 15 seconds. */
export const PROGRESS_GAP_MS = 15_000;
/** At most 24 progress events per task, so its `created` event stays inside a page of 50. */
export const PROGRESS_MAX_EVENTS = 24;
/** Longest progress line. */
export const PROGRESS_LINE_MAX_CHARS = 200;
/**
 * Longest wait of one progress write for another writer's lock, in ms. The
 * tick writes progress on its event loop; past this the line is dropped.
 */
export const PROGRESS_BUSY_MS = 100;

/** Terminal escape sequences (CSI, OSC and two-character escapes): removed whole, not only their ESC. */
const TERMINAL_ESCAPES = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[@-Z\\-_]/g;
/** Line and paragraph separators (become a space) and bidirectional controls (removed). */
const LINE_SEPARATORS = /[\u2028\u2029]/g;
const BIDI_CONTROLS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
/** The most of a raw line {@link progressLine} reads, so a huge line costs no more than this. */
const PROGRESS_SCAN_CHARS = 8_192;

/**
 * Untrusted output text without terminal escape sequences, control
 * characters (a tab becomes a space), line separators or bidirectional
 * controls. An adapter cleans a line with this before it scrubs secrets, so
 * a removed character cannot join a secret after the scrub.
 */
export function cleanProgressText(raw: string): string {
  return stripControlChars(raw.replace(TERMINAL_ESCAPES, "").replace(LINE_SEPARATORS, " ").replace(BIDI_CONTROLS, ""));
}

/**
 * One progress line as it is stored: cleaned by {@link cleanProgressText},
 * trailing space trimmed, cut to {@link PROGRESS_LINE_MAX_CHARS}
 * characters. Undefined for a blank line.
 */
export function progressLine(raw: string): string | undefined {
  const clean = cleanProgressText(raw.length > PROGRESS_SCAN_CHARS ? raw.slice(0, PROGRESS_SCAN_CHARS) : raw).trimEnd();
  if (clean.trim() === "") return undefined;
  const chars = Array.from(clean);
  return chars.length > PROGRESS_LINE_MAX_CHARS ? chars.slice(0, PROGRESS_LINE_MAX_CHARS).join("") : clean;
}

/** The `progress` callback of one run and its end. */
export interface ProgressRecorder {
  /** A line the run printed. Lines that come while no slot is open replace each other; the newest is written when one opens. */
  onLine(line: string): void;
  /** The run ended: a line still waiting for its slot is dropped, and nothing is written after this. */
  close(): void;
}

/**
 * The caps of a run's progress events, for every adapter: nothing in the
 * first {@link PROGRESS_QUIET_MS}, then at most one event per
 * {@link PROGRESS_GAP_MS} and {@link PROGRESS_MAX_EVENTS} per task, each line
 * cleaned by {@link progressLine}. A line that comes before its slot waits
 * for it, and a newer line takes its place, so the event shows the newest
 * line. `write` gets the details of each event (`line`, `seq`); `seq`
 * counts the task's progress events from 1, after `existing`, the highest
 * `seq` the task already holds (read once, when the first event is due), so
 * a restarted run never repeats one. The cap counts from it too. The caller scrubs secrets from each
 * line first. Never throws.
 */
export function createProgressRecorder(
  write: (details: { line: string; seq: number }) => void,
  opts: { existing?: () => number } = {},
): ProgressRecorder {
  const started = Date.now();
  let count: number | undefined;
  let lastAt: number | undefined;
  let pending: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const written = (): number => {
    if (count === undefined) {
      try {
        count = Math.max(0, Math.floor(opts.existing?.() ?? 0));
      } catch {
        count = 0;
      }
    }
    return count;
  };
  const flush = (): void => {
    timer = undefined;
    const line = pending;
    pending = undefined;
    if (closed || line === undefined || written() >= PROGRESS_MAX_EVENTS) return;
    const seq = written() + 1;
    count = seq;
    lastAt = Date.now();
    try {
      write({ line, seq });
    } catch {
      // A busy ledger costs this line (at most PROGRESS_BUSY_MS of waiting), not the run.
    }
  };
  return {
    onLine(raw: string): void {
      if (closed || (count !== undefined && count >= PROGRESS_MAX_EVENTS)) return;
      const line = progressLine(raw);
      if (line === undefined) return;
      pending = line;
      if (timer !== undefined) return;
      const due = Math.max(started + PROGRESS_QUIET_MS, lastAt !== undefined ? lastAt + PROGRESS_GAP_MS : 0);
      const wait = due - Date.now();
      if (wait <= 0) return flush();
      timer = setTimeout(flush, wait);
      (timer as { unref?: () => void }).unref?.();
    },
    close(): void {
      closed = true;
      pending = undefined;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}

/*
 * The process that owns a row: its pid and its start time. A closure task
 * (`enqueue`, `defer`) has no body in the ledger, so only the process that
 * queued it can run it; its `created` event names that process, so a later
 * tick can tell whether it still runs. A locked tick's `dispatched` event
 * names its process the same way (`TickDetails`).
 */

/** The `owner` details of a closure row's `created` event. A pid and a time only. */
export interface ProcessOwner {
  pid: number;
  /** ISO-8601, UTC, whole seconds: the form `ps -o lstart=` gives in UTC. */
  started_at: string;
}

/**
 * This process's start time in the form `ps -o lstart=` gives it in UTC
 * (whole seconds), without a child process: the wall clock Node read when
 * this process started (`performance.timeOrigin`), a constant. Not the clock
 * minus `process.uptime()`: the uptime clock stops while the machine sleeps,
 * so after a sleep that start time would be late by the sleep, and a reader
 * would take this live process for a dead one. It lands within the readers'
 * 5 s tolerance (`START_TIME_TOLERANCE_MS`) of what `ps` reports for this pid,
 * or later: `ps` gives the fork time, so a wrapper that ran in this pid before
 * it exec'd node reads earlier, and the readers keep a row whose owner `ps`
 * reads as started earlier (`test/fixtures/closure-owner.json`, `rules`).
 */
export function ownStartedAt(originMs: number = performance.timeOrigin): string {
  return new Date(Math.floor(originMs / 1000) * 1000).toISOString();
}

/** This process as the owner of the closure rows it queues. */
export function ownProcess(): ProcessOwner {
  return { pid: process.pid, started_at: ownStartedAt() };
}

/**
 * How far apart two readings of one process's start time may be. macOS
 * stores the start time; Linux `ps` adds the process's age to a boot time
 * that moves with the wall clock (an NTP step, a resume), in whole seconds.
 */
export const START_TIME_TOLERANCE_MS = 5_000;

/** Platforms whose `ps` reads a start time the kernel stored at fork: a later one proves a reused pid. */
const STORED_START_TIME_PLATFORMS: readonly string[] = ["darwin"];

/** The `owner` of a `created` event's details when it is well formed; else undefined (the row is kept). */
export function readOwner(details: Record<string, unknown> | undefined): ProcessOwner | undefined {
  const owner = details?.owner as Partial<ProcessOwner> | null | undefined;
  if (!owner || typeof owner !== "object") return undefined;
  const { pid, started_at } = owner;
  if (!Number.isInteger(pid) || (pid as number) < 1 || typeof started_at !== "string" || !Number.isFinite(Date.parse(started_at))) return undefined;
  return { pid: pid as number, started_at };
}

/** What a reader sees of a pid: the reader itself, whether a process has it, its start time from `ps`. */
export interface OwnerProbe {
  /** The reader's own process ({@link ownProcess}). */
  self: ProcessOwner;
  platform: string;
  /** False only when no process has the pid (a signal 0 answers ESRCH); another user's process exists. */
  exists(pid: number): boolean;
  /** The pid's start time from `ps`, ISO-8601; undefined when `ps` cannot read it. */
  startedAt(pid: number): string | undefined;
}

/**
 * Whether the process that owns a closure row is gone, by the rules of
 * `test/fixtures/closure-owner.json`, in order. True only on proof: no
 * process has the pid, or the reader's own pid or (where `ps` reads a stored
 * start time) another pid started later than the owner did. A live owner,
 * another user's process and a start time `ps` cannot read keep the row.
 * Reads only: no process is signalled beyond signal 0 by the probe.
 */
export function ownerGone(owner: ProcessOwner, probe: OwnerProbe): boolean {
  const recorded = Date.parse(owner.started_at);
  if (owner.pid === probe.self.pid) return recorded < Date.parse(probe.self.started_at) - START_TIME_TOLERANCE_MS;
  return processGone(owner.pid, recorded, probe) === true;
}

/**
 * Whether the process a locked tick's `tick` fact names is gone, by the same
 * rules as {@link ownerGone}: true when no process has the pid, or (where `ps`
 * reads a stored start time) the pid's process started later than the tick
 * did; false when it started within the tolerance or earlier; undefined when
 * the fact is malformed (a pid below 1 is never signalled) or no start time
 * can be compared. The caller holds the tick lock, so a fact with the
 * caller's own pid is a former tick of this process, which has ended.
 */
export function tickGone(tick: { pid: number; started_at?: string }, probe: OwnerProbe): boolean | undefined {
  if (!Number.isInteger(tick.pid) || tick.pid < 1) return undefined;
  if (tick.pid === probe.self.pid) return true;
  return processGone(tick.pid, Date.parse(tick.started_at ?? ""), probe);
}

/** The rules after the own-pid one: ESRCH gone; then the one-sided start-time compare; undefined when it cannot tell. */
function processGone(pid: number, recorded: number, probe: OwnerProbe): boolean | undefined {
  if (!probe.exists(pid)) return true;
  if (!Number.isFinite(recorded)) return undefined;
  const startedAt = Date.parse(probe.startedAt(pid) ?? "");
  if (!Number.isFinite(startedAt)) return undefined;
  if (startedAt <= recorded + START_TIME_TOLERANCE_MS) return false;
  return STORED_START_TIME_PLATFORMS.includes(probe.platform) ? true : undefined;
}

/**
 * Signal 0 to `pid`: false only for ESRCH (no such process). A pid that is
 * not an integer above 0 is never signalled (0 and -1 address process
 * groups) and counts as existing, so nothing is failed for it.
 */
export function processExists(pid: number): boolean {
  if (!Number.isInteger(pid) || pid < 1) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
