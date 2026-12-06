/**
 * SQLite-backed durable task store.
 *
 * v0.1 of the scheduler kept TaskRecords in a Map; restarting the process
 * lost queued work. v0.2 introduces an opt-in persistent store: pass
 * { dbPath } to the Scheduler and queued / completed records survive
 * a restart and remain auditable as a carbon ledger.
 *
 * The backend is Node's built-in synchronous SQLite (node:sqlite, Node
 * >= 22.5) — no native module to install or compile, which matters in
 * environments that install dependencies without running build scripts.
 * better-sqlite3 is used as a fallback on older Node if it is installed.
 *
 * Schema is intentionally narrow:
 *   - task_id            PRIMARY KEY
 *   - status             queued | scheduled | running | submitted |
 *                        completed | failed | cancelled
 *   - enqueued_at        ISO-8601
 *   - scheduled_for      ISO-8601 (nullable)
 *   - completed_at       ISO-8601 (nullable)
 *   - region             grid region code
 *   - carbon_budget_g    REAL (nullable)
 *   - result_json        text (nullable)
 *   - error              text (nullable)
 *   - receipt_json       text (nullable)
 *   - intensity_source   "scored" | "current" | "expedited" (nullable)
 *   - body_json          persisted provider-call spec (nullable, v0.4)
 *   - estimated_carbon_g REAL, schedule-time projection (nullable, v0.9)
 *   - deadline           ISO-8601 normalized deadline (nullable, v0.12)
 *   - title, origin_host, origin_cwd, parent_task_id
 *                        task identity, written once at insert (v0.17)
 *   - read_at            ISO-8601, set when a surface showed the finished
 *                        task (v0.17); written only by markRead/markUnread
 *   - deadline_kind      "absolute" | "quota_reset" (nullable = absolute, v0.17)
 *   - quota_provider     quota label for a quota_reset deadline (v0.17)
 *   - series_id, origin_session_id
 *                        series membership and the Claude Code session,
 *                        written once at insert (ui v2)
 *   - repeat             "none" | "daily" | "weekly" | "quota_reset"
 *                        (nullable = none, ui v2); written at insert and
 *                        afterwards only by transitionIf ("stop series")
 *   - not_before         ISO-8601 earliest dispatch time (nullable, ui v2)
 *   - job_id             the job this row is an occurrence of (nullable,
 *                        written once at insert)
 *
 * The `jobs` table (TS-only; the Python core never reads it) holds floating
 * recurring jobs. Every job write after the insert is a compare-and-set on
 * `revision` (`updateJobIf`).
 *
 * Writes from separate processes (the UI server, the CLI, a ticker) use
 * compare-and-set: `transitionIf` updates a row only while its status is in
 * an expected list, and `insertIfAbsent` creates a row at most once.
 *
 * `result_json` is serialized via JSON.stringify; values that are not
 * JSON-serializable are stored as `{ "_repr": "<toString>" }` so audit
 * trails survive odd values without crashing the store.
 */

import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import {
  DEFAULT_JOB_CAPS,
  type CarbonReceipt,
  type DeadlineKind,
  type JobCadence,
  type JobEndReason,
  type JobNoticeReason,
  type JobWake,
  type JobNotify,
  type JobOutcome,
  type JobRecord,
  type JobStatus,
  type JobTemplate,
  type RepeatRule,
  type TaskOriginHost,
  type TaskRecord,
  type TaskStatus,
  type Weekday,
} from "../types.js";
import { isChannelKind } from "../channels/kinds/index.js";
import { snakeToCamelKey } from "../sign.js";
import { EVENT_KINDS, type Channel, type EventKind } from "../channels/types.js";
import { isTaskEventKind, normalizeActor, type TaskEvent, type TaskEventActor, type TaskEventInput, type TaskEventKind } from "../task-events.js";

const requireFn = createRequire(import.meta.url);

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqlitePreparedStatement;
  close(): void;
}

interface SqlitePreparedStatement {
  run(...params: unknown[]): {
    changes: number | bigint;
    lastInsertRowid: number | bigint;
  };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

/** The meta key that counts row writes to `tasks`, `task_events` and `jobs`; meta writes never move it. */
const LEDGER_CHANGE_COUNT_META_KEY = "ledger_change_count";

/**
 * The change counter's triggers: every insert, update and delete of a row in
 * `tasks`, `task_events` or `jobs` adds one to {@link LEDGER_CHANGE_COUNT_META_KEY}
 * inside the writer's own transaction, whichever process, version or core
 * wrote it. The Python core creates the same names and the same text.
 *
 * The body never meets a uniqueness conflict (an update, then an insert only
 * when the key is absent): SQLite runs a trigger's statements under the
 * conflict policy of the statement that fired it, so an `INSERT OR REPLACE`
 * here would fail inside an upsert and do nothing inside an `INSERT OR IGNORE`.
 * A migration that rebuilds one of these tables drops its triggers and must
 * create them again.
 */
function changeCountTriggers(): string {
  const key = `'${LEDGER_CHANGE_COUNT_META_KEY}'`;
  return ["tasks", "task_events", "jobs"]
    .flatMap((table) =>
      ["INSERT", "UPDATE", "DELETE"].map(
        (op) => `CREATE TRIGGER IF NOT EXISTS ledger_change_count_${table}_${op.toLowerCase()} AFTER ${op} ON ${table}
BEGIN
  UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = ${key};
  INSERT INTO meta (key, value) SELECT ${key}, 1 WHERE NOT EXISTS (SELECT 1 FROM meta WHERE key = ${key});
END;
`,
      ),
    )
    .join("");
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  task_id           TEXT PRIMARY KEY,
  status            TEXT NOT NULL,
  enqueued_at       TEXT NOT NULL,
  scheduled_for     TEXT,
  completed_at      TEXT,
  region            TEXT NOT NULL,
  carbon_budget_g   REAL,
  result_json       TEXT,
  error             TEXT,
  receipt_json      TEXT,
  intensity_source  TEXT,
  body_json         TEXT,
  estimated_carbon_g REAL,
  deadline          TEXT,
  batch_id          TEXT,
  routing_decision  TEXT,
  title             TEXT,
  origin_host       TEXT,
  origin_cwd        TEXT,
  read_at           TEXT,
  parent_task_id    TEXT,
  deadline_kind     TEXT,
  quota_provider    TEXT,
  series_id         TEXT,
  repeat            TEXT,
  origin_session_id TEXT,
  not_before        TEXT
);
CREATE INDEX IF NOT EXISTS tasks_status_idx ON tasks(status);
CREATE INDEX IF NOT EXISTS tasks_enqueued_idx ON tasks(enqueued_at);
CREATE INDEX IF NOT EXISTS tasks_status_enqueued_idx ON tasks(status, enqueued_at);

-- Carbon-budget alert markers (ROADMAP item 4). One row per
-- (window_kind, window_start, threshold_g) records that the aggregate
-- carbon budget for that rolling window has already fired an alert. The
-- composite PRIMARY KEY is what makes an alert idempotent across restarts
-- and safe under a multi-process double-fire: a second INSERT with the
-- same key is a no-op (0 rows changed), so only the first crosser fires.
-- Derived state — never signed, never part of the receipt ledger proper.
CREATE TABLE IF NOT EXISTS carbon_budget_alerts (
  window_kind   TEXT NOT NULL,
  window_start  TEXT NOT NULL,
  threshold_g   REAL NOT NULL,
  actual_g      REAL NOT NULL,
  task_id       TEXT,
  alerted_at    TEXT NOT NULL,
  PRIMARY KEY (window_kind, window_start, threshold_g)
);

-- Small key/value table for ledger-wide facts that are not tasks, e.g.
-- last_tick_at (when a ticker last ran). Derived state, never signed.
CREATE TABLE IF NOT EXISTS meta (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

-- Notification channels (coherence KTD10): a paired Telegram chat, etc.
-- TS-only; the Python core never reads it. Secrets (the bot token) are
-- never stored here.
CREATE TABLE IF NOT EXISTS channels (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,
  enabled      INTEGER NOT NULL DEFAULT 1,
  events_json  TEXT NOT NULL,
  config_json  TEXT NOT NULL,
  created_at   TEXT NOT NULL
);

-- Task events (audit trail): one row per change of a task, written in the
-- same transaction as the task write. Shared with the Python core (same
-- DDL). The trigger keeps events exactly as long as their task row.
CREATE TABLE IF NOT EXISTS task_events (
  id       INTEGER PRIMARY KEY,
  task_id  TEXT NOT NULL,
  at       TEXT NOT NULL,
  kind     TEXT NOT NULL,
  actor    TEXT NOT NULL,
  details  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS task_events_task_idx ON task_events(task_id, at);
CREATE TRIGGER IF NOT EXISTS task_events_retention AFTER DELETE ON tasks
BEGIN
  DELETE FROM task_events WHERE task_id = OLD.task_id;
END;

-- Floating recurring jobs. TS-only; the Python core never reads it. Each
-- job keeps one live occurrence in tasks (tasks.job_id). The run template
-- and caps are JSON, read whole; cadence, window and status are columns.
CREATE TABLE IF NOT EXISTS jobs (
  job_id               TEXT PRIMARY KEY,
  title                TEXT NOT NULL,
  status               TEXT NOT NULL,
  cadence              TEXT NOT NULL,
  cadence_hours        INTEGER,
  cadence_days         TEXT,
  window_start         TEXT,
  window_end           TEXT,
  time_zone            TEXT NOT NULL,
  runner               TEXT NOT NULL,
  template_json        TEXT NOT NULL,
  caps_json            TEXT NOT NULL,
  notify               TEXT NOT NULL DEFAULT 'every_run',
  origin_host          TEXT,
  origin_cwd           TEXT,
  created_by           TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  revision             INTEGER NOT NULL DEFAULT 1,
  next_seq             INTEGER NOT NULL DEFAULT 1,
  pending_task_id      TEXT,
  last_task_id         TEXT,
  last_run_started_at  TEXT,
  last_outcome         TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  retry_used           INTEGER NOT NULL DEFAULT 0,
  pause_reason         TEXT,
  paused_at            TEXT,
  pause_notified_at    TEXT,
  until                TEXT,
  runs_left            INTEGER,
  ended_at             TEXT,
  end_reason           TEXT,
  end_notified_at      TEXT,
  wake_json            TEXT,
  origin_session_id    TEXT,
  extra_task_id        TEXT
);
CREATE INDEX IF NOT EXISTS jobs_status_idx ON jobs(status);
${changeCountTriggers()}`;

/**
 * Idempotent column migrations. SQLite allows `ADD COLUMN` on a
 * non-empty table because each new column is nullable. We check
 * `pragma_table_info` first so re-running on an already-migrated DB
 * (including a freshly created DB) is a no-op. The check-then-ALTER is
 * racy when two processes open the same DB simultaneously (TOCTOU), so
 * a concurrent "duplicate column name" error is swallowed — the column
 * exists either way.
 *   - body_json          (v0.4) persistent provider-call task bodies
 *   - estimated_carbon_g (v0.9) schedule-time carbon projection, so the
 *                        receipt can report actual-vs-estimated delta
 *   - deadline           (v0.12) normalized ISO deadline captured at
 *                        enqueue, for dispatch-time batch decisions
 *   - batch_id           (v0.12) provider batch id set when a task is
 *                        routed through the Batch API (status "submitted")
 */
function ensureColumns(db: SqliteDatabase): void {
  const addColumn = columnAdder(db, "tasks");
  addColumn("body_json", "TEXT");
  addColumn("estimated_carbon_g", "REAL");
  addColumn("deadline", "TEXT");
  addColumn("batch_id", "TEXT");
  // routing_decision (ROADMAP item 1): the scored cross-provider routing
  // decision, persisted at schedule time and folded into the receipt.
  addColumn("routing_decision", "TEXT");
  // v0.17 task visibility: identity, read marker, deadline kind.
  addColumn("title", "TEXT");
  addColumn("origin_host", "TEXT");
  addColumn("origin_cwd", "TEXT");
  addColumn("parent_task_id", "TEXT");
  addColumn("deadline_kind", "TEXT");
  addColumn("quota_provider", "TEXT");
  if (addColumn("read_at", "TEXT")) {
    // One-time backfill, only in the process that added the column: tasks
    // that finished before read markers existed count as read, so an
    // upgrade does not flood the inbox with history. The Python port runs
    // the same backfill; whichever process migrates first does it.
    db.exec(
      `UPDATE tasks SET read_at = COALESCE(completed_at, enqueued_at)
        WHERE status IN ('completed', 'failed') AND read_at IS NULL`,
    );
  }
  // ui v2: repeating series, Claude Code session, pinned earliest start.
  addColumn("series_id", "TEXT");
  addColumn("repeat", "TEXT");
  addColumn("origin_session_id", "TEXT");
  addColumn("not_before", "TEXT");
  // Floating recurring jobs: the job a row is an occurrence of. No backfill:
  // NULL means "not a job occurrence".
  addColumn("job_id", "TEXT");
  // Every index on an added column, in one call. Additive: older readers
  // ignore the ones they do not know; the Python core creates the same set.
  // `tasks_session_notice_idx` serves `listSessionNotices` (KTD9). The next
  // three serve the unread query, the reads of tasks finished since a time,
  // and the live-job reads (the one-run-per-job CAS among them); the last
  // one the pages of a job's finished runs in their order (`listJobRuns`).
  db.exec(
    `CREATE INDEX IF NOT EXISTS tasks_parent_idx ON tasks(parent_task_id);
     CREATE INDEX IF NOT EXISTS tasks_series_idx ON tasks(series_id);
     CREATE INDEX IF NOT EXISTS tasks_session_notice_idx ON tasks(origin_session_id, completed_at);
     CREATE INDEX IF NOT EXISTS tasks_job_idx ON tasks(job_id);
     CREATE INDEX IF NOT EXISTS tasks_status_read_idx ON tasks(status, read_at);
     CREATE INDEX IF NOT EXISTS tasks_status_completed_idx ON tasks(status, completed_at);
     CREATE INDEX IF NOT EXISTS tasks_job_status_idx ON tasks(job_id, status);
     CREATE INDEX IF NOT EXISTS tasks_job_completed_idx ON tasks(job_id, completed_at, task_id);`,
  );
}

/**
 * The `addColumn(name, type)` of one table's migrations: adds the column
 * when the table lacks it, and returns true iff THIS call added it.
 */
function columnAdder(db: SqliteDatabase, table: "tasks" | "jobs"): (name: string, type: string) => boolean {
  const rows = db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as Array<{ name: string }>;
  const have = new Set(rows.map((r) => r.name));
  return (name, type) => {
    if (have.has(name)) return false;
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Another process migrated between our pragma check and the ALTER.
      if (!/duplicate column name/i.test(msg)) throw err;
      return false;
    }
  };
}

/** The `jobs` columns added after the table first shipped: the job lifetime, the wake binding, then the extra run. */
function ensureJobColumns(db: SqliteDatabase): void {
  const addColumn = columnAdder(db, "jobs");
  addColumn("until", "TEXT");
  addColumn("runs_left", "INTEGER");
  addColumn("ended_at", "TEXT");
  addColumn("end_reason", "TEXT");
  addColumn("end_notified_at", "TEXT");
  addColumn("wake_json", "TEXT");
  addColumn("origin_session_id", "TEXT");
  addColumn("extra_task_id", "TEXT");
}

const REPEAT_RULES: ReadonlySet<string> = new Set(["none", "daily", "weekly", "quota_reset"]);

/** Every column of the tasks table, in INSERT order. */
const INSERT_COLUMNS = [
  "task_id", "status", "enqueued_at", "scheduled_for", "completed_at",
  "region", "carbon_budget_g", "result_json", "error", "receipt_json", "intensity_source",
  "body_json", "estimated_carbon_g", "deadline", "batch_id", "routing_decision",
  "title", "origin_host", "origin_cwd", "parent_task_id", "deadline_kind", "quota_provider",
  "series_id", "repeat", "origin_session_id", "not_before", "job_id",
] as const;

const INSERT_SQL = `INSERT INTO tasks (${INSERT_COLUMNS.join(", ")})
  VALUES (${INSERT_COLUMNS.map((c) => `@${c}`).join(", ")})`;

/** Timing columns `transitionIf(..., unchangedSince)` compares with an earlier read. */
const TIMING_GUARD_COLUMNS = ["scheduled_for", "not_before", "deadline", "intensity_source"] as const;

/**
 * The other runs of the outer `tasks` row's job that are `running`, or
 * `submitted` to a Batch API (the provider may be running it). None for a
 * row with no `job_id`.
 */
const ACTIVE_JOB_RUNS_SQL = `SELECT other.task_id FROM tasks AS other
  WHERE other.job_id = tasks.job_id AND other.task_id <> tasks.task_id AND other.status IN ('running', 'submitted')`;

/** Columns `transitionIf` binds: the mutable ones plus the key. */
const TRANSITION_COLUMNS = [
  "task_id", "status", "scheduled_for", "completed_at", "result_json", "error",
  "receipt_json", "intensity_source", "body_json", "estimated_carbon_g", "deadline",
  "batch_id", "routing_decision", "not_before", "repeat", "deadline_kind", "quota_provider",
] as const;

function recordParams(record: TaskRecord<unknown>): Record<string, unknown> {
  return {
    task_id: record.taskId,
    status: record.status,
    enqueued_at: record.enqueuedAt,
    scheduled_for: record.scheduledFor ?? null,
    completed_at: record.completedAt ?? null,
    region: record.region,
    carbon_budget_g: record.carbonBudgetG ?? null,
    result_json: safeStringify(record.result),
    error: record.error ?? null,
    receipt_json: receiptJson(record.receipt),
    intensity_source: record.intensitySource ?? null,
    body_json: record.bodyJson ?? null,
    estimated_carbon_g: record.estimatedCarbonGCo2 ?? null,
    deadline: record.deadline ?? null,
    batch_id: record.batchId ?? null,
    routing_decision: safeStringify(record.routingDecision),
    title: record.title ?? null,
    origin_host: record.originHost ?? null,
    origin_cwd: record.originCwd ?? null,
    parent_task_id: record.parentTaskId ?? null,
    deadline_kind: record.deadlineKind ?? null,
    quota_provider: record.quotaProvider ?? null,
    series_id: record.seriesId ?? null,
    repeat: record.repeat ?? null,
    origin_session_id: record.originSessionId ?? null,
    not_before: record.notBefore ?? null,
    // NULL, never '': the dispatch guard (`claimScheduled`) holds back rows with an equal job_id.
    job_id: record.jobId || null,
  };
}

/**
 * The stored `receipt_json` text of each receipt {@link readerReceipt}
 * returned (KTD1). A write of the same receipt, unchanged, puts that text
 * back, so a Node write never rewrites a receipt the Python core stored.
 */
const storedReceiptText = new WeakMap<object, string>();

/**
 * A stored receipt as Node readers expect it. The Python core stores
 * `CarbonReceipt.to_dict()`: snake_case keys and `null` for an absent
 * field. Top-level `null` values are dropped, and each top-level key is
 * renamed by `snakeToCamelKey`, the rule `verifyReceipt` normalizes with.
 * A key keeps its stored name when another non-null key renames to the
 * same name (two renderings of one field), or when its new name would
 * rename again: so the copy carries two renderings exactly when the
 * stored receipt does, and verification of either reports the same.
 * Nested values are kept: Python stores `routing` and `models` in camelCase.
 */
function readerReceipt(text: string | null | undefined): CarbonReceipt | undefined {
  const parsed = safeParse(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return parsed as CarbonReceipt | undefined;
  const entries = Object.entries(parsed as Record<string, unknown>).filter(([, value]) => value !== null);
  const renderings = new Map<string, number>();
  for (const [key] of entries) {
    const name = snakeToCamelKey(key);
    renderings.set(name, (renderings.get(name) ?? 0) + 1);
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    const name = snakeToCamelKey(key);
    out[renderings.get(name) === 1 && snakeToCamelKey(name) === name ? name : key] = value;
  }
  storedReceiptText.set(out, text!);
  return out as unknown as CarbonReceipt;
}

/** `receipt_json` for a write: the stored text when `receipt` is a read copy nobody changed, else its JSON. */
function receiptJson(receipt: CarbonReceipt | undefined): string | null {
  const json = safeStringify(receipt);
  const stored = receipt ? storedReceiptText.get(receipt) : undefined;
  if (stored === undefined) return json;
  return safeStringify(readerReceipt(stored)) === json ? stored : json;
}

function safeStringify(value: unknown): string | null {
  if (value === undefined) return null;
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify({ _repr: String(value) });
  }
}

function safeParse(s: string | null | undefined): unknown {
  if (s == null) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

export type FinishedStatus = "completed" | "failed" | "cancelled";

/**
 * What the Journal narrows its finished tasks on (redesign KTD5); every
 * given field must match. Exact in SQL: the time order and the date bounds
 * are applied only to rows whose `completed_at` is in both cores' form
 * ({@link TaskStore.listFinishedPage}); the other rows are read whole
 * ({@link TaskStore.listFinishedOdd}) and JavaScript places them.
 */
export interface FinishedFilter {
  /** Any of these statuses (default all three). */
  statuses?: readonly FinishedStatus[];
  /** Only unread completed tasks: the new results. */
  newResults?: boolean;
  jobId?: string;
  /** The runner the stored body names (`provider`). */
  provider?: string;
  /**
   * `query` as written, anywhere (`LIKE`, A to Z without case). `first`: in
   * the title, the prompt or the title of a job in `jobIds`; `result`: in
   * the result text, the summary or the error, and not `first`; `any`: either.
   */
  text?: { query: string; jobIds: readonly string[]; pass: "first" | "result" | "any" };
}

/** Filters for {@link TaskStore.list}; all given filters must match. */
export interface TaskListFilter {
  /** One status, or any of several. */
  status?: TaskStatus | readonly TaskStatus[];
  /** Only finished (`completed` / `failed`) tasks with no read marker. */
  unread?: boolean;
  /** `absolute` also matches legacy rows with no stored kind. */
  deadlineKind?: DeadlineKind;
  /** Only occurrences of this series (ui v2). */
  seriesId?: string;
  /** Only occurrences of this job. */
  jobId?: string;
  /** Only the tasks queued from this Claude Code session (`origin_session_id`). */
  originSessionId?: string;
  /** Only the children of this task (`parent_task_id`). */
  parentTaskId?: string;
  /** Only tasks that finished at or after this ISO time (`completed_at`; a row with none never matches). */
  completedSince?: string;
  /** Only tasks enqueued at or after this ISO time (`enqueued_at`). */
  enqueuedSince?: string;
  /*
   * The tick's narrowing filters. Rule: SQL widens, JavaScript decides. Each
   * returns a superset of the rows its caller's JavaScript check acts on, and
   * the caller still runs that check on every row: a filter may only leave
   * out a row the check would certainly drop, never a row it might keep (a
   * row the tick does not read is a task that never runs). The two time
   * filters leave out a row only by {@link isoBeyondSql}'s rule.
   */
  /**
   * `scheduled_for` may be at or before this ISO time: leaves out NULL and a
   * time certainly after it (the due sweep's `isDue`, which counts an
   * unreadable time as due, so such a row stays).
   */
  scheduledBy?: string;
  /**
   * A `deadline` that may be after this ISO time: leaves out NULL, `''` and
   * a time certainly before it (the Batch step's `isBatchCandidate`).
   */
  deadlineAfter?: string;
  /**
   * Rows the re-plan sweep may plan: the column half of its JavaScript
   * filter, exactly (`body_json`, `not_before` and `deadline` set, no
   * `estimated_carbon_g`, `scheduled_for` not equal to `not_before`).
   */
  unplanned?: boolean;
  /**
   * Bodies that may make wake tasks: `wake` in any case (`handoff.wake`,
   * `jobWake`), or any `\u` escape, which may spell either key.
   */
  mayWake?: boolean;
  /**
   * Leave out a body that certainly names one of these providers: valid
   * JSON, no `\u` escape, `"provider"` exactly once, at the top level, as
   * a string in the list. Every other body is read. Values are bound.
   */
  providerNotIn?: readonly string[];
  /** Newest first (default oldest first). */
  newestFirst?: boolean;
  /** At most this many rows. */
  limit?: number;
}

export interface TaskStoreOptions {
  /** Absolute path to a SQLite file. Use ":memory:" for ephemeral storage (tests). */
  dbPath: string;
  /** Inject a pre-opened SQLite database — node:sqlite or better-sqlite3 (useful for tests). */
  db?: SqliteDatabase;
  /**
   * How long a write waits for another writer before it fails, in ms.
   * Default 5000. A prompt hook passes a short one, so a busy daemon cannot
   * hold the user's prompt.
   */
  busyTimeoutMs?: number;
}

/**
 * Ledger meta key: a session notice covers only tasks that finished at or
 * after this ISO time. Set once, by the first notice query, so an upgrade
 * does not replay the history of every session.
 */
export const SESSION_NOTICES_SINCE_META_KEY = "session_notices_since";

/** A finished task stays a session notice for this long. */
export const SESSION_NOTICE_MAX_AGE_MS = 7 * 86_400_000;

/**
 * How far below its exact time bound a reader sets `completedSince` when the
 * SQL filter only narrows a read whose JS filter keeps the exact bound: the
 * text comparison then still sees a row whose `completed_at` has another ISO
 * form or was written by a clock stepped back.
 */
export const COMPLETED_SINCE_SLACK_MS = 86_400_000;

/**
 * The job sweep's decision on one run of a bound job (`session_notice`
 * event): why the run is a session notice, and whether it wakes the session.
 */
export interface JobNotice {
  reasons: JobNoticeReason[];
  wake: boolean;
}

const JOB_NOTICE_REASONS: ReadonlySet<string> = new Set(["failed", "matched", "ended"]);

/** A `session_notice` event's details as a {@link JobNotice}, or undefined when they are not one. */
function jobNoticeOf(raw: unknown): JobNotice | undefined {
  const d = typeof raw === "string" ? safeParse(raw) : raw;
  if (!d || typeof d !== "object" || Array.isArray(d)) return undefined;
  const { reasons, wake } = d as { reasons?: unknown; wake?: unknown };
  if (!Array.isArray(reasons)) return undefined;
  const known = reasons.filter((r): r is JobNoticeReason => typeof r === "string" && JOB_NOTICE_REASONS.has(r));
  return known.length > 0 ? { reasons: known, wake: wake === true } : undefined;
}

/** One finished task a Claude Code session has not been told about. */
export interface SessionNotice {
  record: TaskRecord<unknown>;
  /** For a run of a job: the sweep's decision, which a job row needs to be a notice at all. */
  jobNotice?: JobNotice;
  /** The result file the task asked for (`handoff.resultPath` of its body). */
  resultPath?: string;
  /** Details of the newest `result_file` event, when one was recorded. */
  resultFile?: Record<string, unknown>;
}

/**
 * What a notice needs from a task body: a checked Claude Code origin (or,
 * on a run of a bound job, its `jobWake`) and the result file path.
 */
function noticeBody(bodyJson: unknown): { checked: boolean; resultPath?: string } {
  if (typeof bodyJson !== "string") return { checked: false };
  try {
    const body = JSON.parse(bodyJson) as { origin?: { agent?: unknown }; jobWake?: unknown; handoff?: { resultPath?: unknown } };
    const resultPath = body?.handoff?.resultPath;
    const jobWake = body?.jobWake;
    return {
      checked: body?.origin?.agent === "claude-code" || (typeof jobWake === "object" && jobWake !== null),
      ...(typeof resultPath === "string" && resultPath !== "" ? { resultPath } : {}),
    };
  } catch {
    return { checked: false };
  }
}

export class TaskStore {
  private readonly db: SqliteDatabase;
  private txDepth = 0;

  constructor(opts: TaskStoreOptions) {
    if (opts.db) {
      this.db = opts.db;
    } else {
      // A fresh home has no ~/.tidegap until `tidegap install`; every
      // command opens the ledger here, so create its directory (0700, like
      // the chmod below) instead of failing with "unable to open database
      // file". recursive: an existing directory is left as it is.
      if (opts.dbPath !== ":memory:") mkdirSync(dirname(opts.dbPath), { recursive: true, mode: 0o700 });
      this.db = openSqliteSync(opts.dbPath);
    }
    // v0.11: enable WAL on disk-backed stores. WAL lifts SQLite's
    // single-writer-per-DB-file pessimism so the `tidegap tick` daemon and
    // an interactive process can hold separate `TaskStore` handles
    // against `~/.tidegap/queue.db`. Writers can still collide briefly
    // (one writer at a time even under WAL), so busy_timeout makes a
    // colliding writer queue for up to 5s instead of throwing
    // SQLITE_BUSY immediately — node:sqlite defaults to 0ms,
    // better-sqlite3 to 5s; the explicit pragma pins both backends to
    // the same behavior. The WAL PRAGMA is persistent in the DB header
    // so running once on first open is enough; busy_timeout is
    // per-connection and must be set on every open. In-memory DBs
    // (`:memory:`) intentionally skip — WAL on ephemeral stores adds
    // no value.
    if (opts.dbPath !== ":memory:") {
      try {
        // busy_timeout first: switching a new file to WAL waits for a
        // second process opening it at the same moment instead of failing.
        const busy = opts.busyTimeoutMs;
        const busyMs = typeof busy === "number" && Number.isFinite(busy) && busy >= 0 ? Math.floor(busy) : 5000;
        this.db.exec(`PRAGMA busy_timeout = ${busyMs}`);
        this.db.exec("PRAGMA journal_mode = WAL");
        // synchronous=NORMAL is the standard WAL companion — durable
        // across app crashes, faster than FULL, only loses the very
        // last transaction on a hard power loss. Tidegap dispatch is
        // idempotent over `task_id`, so the worst case re-runs one task.
        this.db.exec("PRAGMA synchronous = NORMAL");
      } catch {
        // Some drivers (or read-only filesystems) refuse the pragma.
        // The store still works, just without WAL — fall through.
      }
    }
    // temp_store: a write to a table with triggers keeps a statement journal
    // inside a transaction; on disk it costs a temp file per statement (~50 µs).
    this.db.exec(`PRAGMA temp_store = MEMORY;\n${SCHEMA}`);
    ensureColumns(this.db);
    ensureJobColumns(this.db);
    // The ledger stores prompts (redacted only at terminal transitions)
    // next to a 0600 signing key — keep the DB and its WAL side-files
    // out of reach of other local users. Best-effort: never fail open
    // over a chmod error (e.g. exotic filesystems, Windows).
    if (!opts.db && opts.dbPath !== ":memory:") {
      try {
        chmodSync(dirname(opts.dbPath), 0o700);
      } catch {
        // best-effort
      }
      for (const suffix of ["", "-wal", "-shm"]) {
        try {
          const p = `${opts.dbPath}${suffix}`;
          if (existsSync(p)) chmodSync(p, 0o600);
        } catch {
          // best-effort
        }
      }
    }
  }

  upsert(record: TaskRecord<unknown>, event?: TaskEventInput): void {
    const stmt = this.db.prepare(`
      ${INSERT_SQL}
      ON CONFLICT(task_id) DO UPDATE SET
        status             = excluded.status,
        scheduled_for      = excluded.scheduled_for,
        completed_at       = excluded.completed_at,
        region             = excluded.region,
        carbon_budget_g    = excluded.carbon_budget_g,
        result_json        = excluded.result_json,
        error              = excluded.error,
        receipt_json       = excluded.receipt_json,
        intensity_source   = excluded.intensity_source,
        body_json          = excluded.body_json,
        estimated_carbon_g = excluded.estimated_carbon_g,
        deadline           = excluded.deadline,
        batch_id           = excluded.batch_id,
        routing_decision   = excluded.routing_decision,
        not_before         = excluded.not_before,
        deadline_kind      = COALESCE(excluded.deadline_kind, tasks.deadline_kind),
        quota_provider     = CASE
          WHEN excluded.deadline_kind = 'absolute' THEN NULL
          ELSE COALESCE(excluded.quota_provider, tasks.quota_provider)
        END
    `);
    // Identity columns (title, origin_*, parent_task_id, series_id,
    // origin_session_id, job_id) and repeat are written on insert only and are
    // deliberately absent from DO UPDATE: a stale in-memory copy must not
    // undo a "stop series" another process wrote (transitionIf owns repeat).
    // read_at is never written here: the tick and the UI are separate
    // processes, and an in-memory record without readAt must not clear a
    // mark another process set. Use markRead / markUnread.
    this.tx(() => {
      stmt.run(recordParams(record));
      if (event) this.insertEvent(record.taskId, event);
    });
  }

  /**
   * Insert a row only if no row with this id exists (ui v2). Returns true iff
   * this call inserted it. Series rollover uses it with a deterministic
   * successor id, so two dispatchers finishing the same occurrence create
   * exactly one successor.
   */
  insertIfAbsent(record: TaskRecord<unknown>, event?: TaskEventInput): boolean {
    return this.tx(() => {
      const res = this.db
        .prepare(`${INSERT_SQL} ON CONFLICT(task_id) DO NOTHING`)
        .run(recordParams(record));
      const inserted = Number(res.changes) === 1;
      if (inserted && event) this.insertEvent(record.taskId, event);
      return inserted;
    });
  }

  /**
   * Compare-and-set write (ui v2): store the mutable columns of `record`, but
   * only while the row's status is one of `expectedStatuses`. Returns false,
   * writing nothing, when another process moved the row on meanwhile. Every
   * cross-process write path (cancel, run now, reschedule, the dispatcher's
   * terminal writes) goes through this instead of an unconditional upsert.
   *
   * `unchangedSince`, when given, also requires the row's timing columns
   * (`scheduled_for`, `not_before`, `deadline`, `intensity_source`) to equal
   * that earlier read: a write computed from a stale read (a forecast fetch
   * that awaited while the UI ran a task now or pinned it) then misses
   * instead of overwriting the newer timing.
   *
   * `event`, when given, is written to `task_events` in the same
   * transaction, and only when the update hit.
   */
  transitionIf(
    record: TaskRecord<unknown>,
    expectedStatuses: readonly TaskStatus[],
    unchangedSince?: TaskRecord<unknown>,
    event?: TaskEventInput,
  ): boolean {
    if (expectedStatuses.length === 0) return false;
    const placeholders = expectedStatuses.map((_, i) => `@expected_${i}`).join(", ");
    // Bind only the columns this UPDATE names: node:sqlite rejects unknown
    // named parameters. Identity columns stay out (insert-only).
    const all = recordParams(record);
    const params: Record<string, unknown> = {};
    for (const key of TRANSITION_COLUMNS) params[key] = all[key];
    expectedStatuses.forEach((status, i) => {
      params[`expected_${i}`] = status;
    });
    if (record.repeat !== undefined && !REPEAT_RULES.has(record.repeat)) {
      throw new Error(`transitionIf: invalid repeat ${JSON.stringify(record.repeat)}`);
    }
    let guard = "";
    if (unchangedSince) {
      const prev = recordParams(unchangedSince);
      for (const col of TIMING_GUARD_COLUMNS) params[`was_${col}`] = prev[col];
      guard = TIMING_GUARD_COLUMNS.map((col) => ` AND ${col} IS @was_${col}`).join("");
    }
    const update = this.db
      .prepare(
        `UPDATE tasks SET
           status             = @status,
           scheduled_for      = @scheduled_for,
           completed_at       = @completed_at,
           result_json        = @result_json,
           error              = @error,
           receipt_json       = @receipt_json,
           intensity_source   = @intensity_source,
           body_json          = @body_json,
           estimated_carbon_g = @estimated_carbon_g,
           deadline           = @deadline,
           batch_id           = @batch_id,
           routing_decision   = @routing_decision,
           not_before         = @not_before,
           repeat             = @repeat,
           deadline_kind      = COALESCE(@deadline_kind, deadline_kind),
           quota_provider     = CASE
             -- A quota_reset series keeps its label on a moved (absolute)
             -- occurrence: rollover reads it back for the next one.
             WHEN @deadline_kind = 'absolute' AND COALESCE(@repeat, 'none') <> 'quota_reset'
               THEN NULL
             ELSE COALESCE(@quota_provider, quota_provider)
           END
         WHERE task_id = @task_id AND status IN (${placeholders})${guard}`,
      );
    return this.tx(() => {
      const hit = Number(update.run(params).changes) === 1;
      if (hit && event) this.insertEvent(record.taskId, event);
      return hit;
    });
  }

  /**
   * Append one event to a task's log in its own transaction. `busyMs` bounds
   * the wait for another writer's lock for this write only (a progress line
   * of a running command must not hold the tick for seconds): past it the
   * write throws SQLITE_BUSY. The connection's own busy timeout is restored
   * in `finally`, so no other write gets the short wait. It only shortens
   * the wait: a connection whose own timeout is already shorter (or cannot
   * be read) keeps it.
   */
  recordEvent(taskId: string, event: TaskEventInput, opts: { busyMs?: number } = {}): void {
    const bound = opts.busyMs === undefined || this.txDepth > 0 ? undefined : Math.max(0, Math.floor(opts.busyMs));
    const own = bound === undefined ? NaN : Number(this.db.prepare("PRAGMA busy_timeout").get()?.["timeout"]);
    if (bound === undefined || !Number.isFinite(own) || own <= bound) {
      this.tx(() => this.insertEvent(taskId, event));
      return;
    }
    this.db.exec(`PRAGMA busy_timeout = ${bound}`);
    let failed = false;
    try {
      this.tx(() => this.insertEvent(taskId, event));
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      // Its own try: a failing restore must not replace the write's error (SQLITE_BUSY).
      try {
        this.db.exec(`PRAGMA busy_timeout = ${own}`);
      } catch (restoreErr) {
        if (!failed) throw restoreErr;
      }
    }
  }

  /**
   * The `seq` a progress recorder continues after (P37): the highest `seq`
   * of the task's progress events, or their count when that is higher (an
   * event without a number). A dropped line leaves a gap, so the count alone
   * would repeat a stored `seq` after a tick restart. 0 for none.
   */
  lastProgressSeq(taskId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n,
                MAX(CASE WHEN json_valid(details) THEN CAST(json_extract(details, '$.seq') AS INTEGER) END) AS seq
           FROM task_events WHERE task_id = ? AND kind = 'progress'`,
      )
      .get(taskId);
    return Math.max(Number(row?.["n"] ?? 0), Number(row?.["seq"] ?? 0));
  }

  /** How many events of `kind` a task has: one `COUNT(*)`, no rows read. */
  countTaskEvents(taskId: string, kind: TaskEventKind): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM task_events WHERE task_id = ? AND kind = ?").get(taskId, kind);
    return Number(row?.["n"] ?? 0);
  }

  /**
   * Merge `details` into the newest `kind` event of a task: a fact learned
   * after another writer recorded the event (the tick that stopped a
   * cancelled run adds `stopped_run`). Returns false when the task has no
   * such event.
   */
  annotateEvent(taskId: string, kind: TaskEventKind, details: Record<string, unknown>): boolean {
    const res = this.db
      .prepare(
        `UPDATE task_events SET details = json_patch(details, ?)
          WHERE id = (SELECT id FROM task_events WHERE task_id = ? AND kind = ? ORDER BY id DESC LIMIT 1)`,
      )
      .run(safeStringify(details) ?? "{}", taskId, kind);
    return Number(res.changes) === 1;
  }

  /**
   * A task's events, oldest first. `limit` keeps the newest `limit` rows.
   * Rows with an unknown kind (a newer writer) are skipped.
   */
  listTaskEvents(taskId: string, opts: { limit?: number } = {}): TaskEvent[] {
    const limit = opts.limit !== undefined && opts.limit > 0 ? Math.floor(opts.limit) : -1;
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT id, task_id, at, kind, actor, details FROM task_events
            WHERE task_id = ? ORDER BY at DESC, id DESC LIMIT ?
         ) ORDER BY at ASC, id ASC`,
      )
      .all(taskId, limit);
    const out: TaskEvent[] = [];
    for (const row of rows) {
      if (!isTaskEventKind(row.kind)) continue;
      out.push(rowToEvent(row, row.kind));
    }
    return out;
  }

  /**
   * Events of every task with `at` in (`since`, `until`], oldest first,
   * optionally of the given kinds only. Rows with an unknown kind are skipped.
   */
  listEventsSince(since: string, until: string, kinds?: readonly TaskEventKind[]): TaskEvent[] {
    const byKind = kinds ? ` AND kind IN (${kinds.map(() => "?").join(", ") || "NULL"})` : "";
    const rows = this.db
      .prepare(`SELECT id, task_id, at, kind, actor, details FROM task_events WHERE at > ? AND at <= ?${byKind} ORDER BY at ASC, id ASC`)
      .all(since, until, ...(kinds ?? []));
    const out: TaskEvent[] = [];
    for (const row of rows) {
      if (!isTaskEventKind(row.kind)) continue;
      out.push(rowToEvent(row, row.kind));
    }
    return out;
  }

  /**
   * A task's events with an `id` greater than `afterId`, oldest first: the
   * cursor of `queue events --after`, since `id` grows with each insert.
   * Rows with an unknown kind are skipped.
   */
  listTaskEventsAfter(taskId: string, afterId: number): TaskEvent[] {
    const after = Number.isFinite(afterId) ? Math.floor(afterId) : 0;
    const rows = this.db
      .prepare(`SELECT id, task_id, at, kind, actor, details FROM task_events WHERE task_id = ? AND id > ? ORDER BY id ASC`)
      .all(taskId, after);
    const out: TaskEvent[] = [];
    for (const row of rows) {
      if (!isTaskEventKind(row.kind)) continue;
      out.push(rowToEvent(row, row.kind));
    }
    return out;
  }

  /**
   * Finished tasks a Claude Code session has not been told about, oldest
   * first: `completed`, `failed` or `cancelled`, queued from `sessionId`
   * (every session when absent) with a checked origin in the body, no
   * `notified` event for this finish (its `completed_at`; a retried task
   * that finishes again is a new notice), and finished at or after
   * {@link SESSION_NOTICES_SINCE_META_KEY} and within
   * {@link SESSION_NOTICE_MAX_AGE_MS}. A completed task that asked for a
   * result file waits until its `result_file` event exists. A run of a job
   * (`job_id` set) is a notice only when the job sweep wrote a
   * `session_notice` event for this finish; its details come back as
   * {@link SessionNotice.jobNotice}. A person's read marker does not matter here.
   */
  listSessionNotices(opts: { sessionId?: string; now?: Date } = {}): SessionNotice[] {
    const now = opts.now ?? new Date();
    const since = this.noticesSince(now);
    const oldest = new Date(now.getTime() - SESSION_NOTICE_MAX_AGE_MS).toISOString();
    const bySession = opts.sessionId !== undefined ? ` AND t.origin_session_id = ?` : ` AND t.origin_session_id IS NOT NULL`;
    const rows = this.db
      .prepare(
        `SELECT t.*,
           (SELECT e.details FROM task_events e
             WHERE e.task_id = t.task_id AND e.kind = 'result_file'
             ORDER BY e.id DESC LIMIT 1) AS notice_result_file,
           (SELECT e.details FROM task_events e
             WHERE e.task_id = t.task_id AND e.kind = 'session_notice'
               AND json_extract(e.details, '$.completed_at') IS t.completed_at
             ORDER BY e.id DESC LIMIT 1) AS notice_job
           FROM tasks t
          WHERE t.status IN ('completed', 'failed', 'cancelled')${bySession}
            AND t.completed_at >= ? AND t.completed_at >= ?
            AND NOT EXISTS (SELECT 1 FROM task_events n
                             WHERE n.task_id = t.task_id AND n.kind = 'notified'
                               AND json_extract(n.details, '$.completed_at') IS t.completed_at)
          ORDER BY t.completed_at ASC, t.rowid ASC`,
      )
      .all(...(opts.sessionId !== undefined ? [opts.sessionId] : []), since, oldest);
    const out: SessionNotice[] = [];
    for (const row of rows) {
      const body = noticeBody(row.body_json);
      if (!body.checked) continue;
      const fileEvent = safeParse(row.notice_result_file as string | null);
      const resultFile =
        fileEvent && typeof fileEvent === "object" && !Array.isArray(fileEvent) ? (fileEvent as Record<string, unknown>) : undefined;
      if (body.resultPath && row.status === "completed" && !resultFile) continue;
      const jobNotice = row.job_id != null ? jobNoticeOf(row.notice_job) : undefined;
      if (row.job_id != null && !jobNotice) continue;
      out.push({
        record: rowToRecord(row),
        ...(jobNotice ? { jobNotice } : {}),
        ...(body.resultPath ? { resultPath: body.resultPath } : {}),
        ...(resultFile ? { resultFile } : {}),
      });
    }
    return out;
  }

  /**
   * Record that a session was told about a task's current finish: a
   * `notified` event whose details carry the task's `completed_at`, written
   * only when no `notified` event has that `completed_at` yet. Returns true
   * iff this call wrote it, so the prompt hook, `queue wait` and a wake never
   * claim the same finish twice, and a retried task that finishes again is
   * claimed again. A task that does not exist is never claimed.
   */
  claimNotice(taskId: string, details: { via: string; session_id: string }, actor: TaskEventActor = "system"): boolean {
    return this.tx(() => {
      const res = this.db
        .prepare(
          `INSERT INTO task_events (task_id, at, kind, actor, details)
           SELECT t.task_id, ?, 'notified', ?, json_set(?, '$.completed_at', t.completed_at)
             FROM tasks t
            WHERE t.task_id = ?
              AND NOT EXISTS (SELECT 1 FROM task_events n
                               WHERE n.task_id = t.task_id AND n.kind = 'notified'
                                 AND json_extract(n.details, '$.completed_at') IS t.completed_at)`,
        )
        .run(new Date().toISOString(), normalizeActor(actor), JSON.stringify(details), taskId);
      return Number(res.changes) === 1;
    });
  }

  /**
   * Record the job sweep's decision on a run of a bound job: a
   * `session_notice` event (actor `tick`) whose details carry the run's
   * `completed_at`, written only when the run has none for this finish.
   * Returns true iff this call wrote it.
   */
  recordSessionNotice(taskId: string, notice: JobNotice): boolean {
    return this.tx(() => {
      const res = this.db
        .prepare(
          `INSERT INTO task_events (task_id, at, kind, actor, details)
           SELECT t.task_id, ?, 'session_notice', 'tick', json_set(?, '$.completed_at', t.completed_at)
             FROM tasks t
            WHERE t.task_id = ? AND t.completed_at IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM task_events n
                               WHERE n.task_id = t.task_id AND n.kind = 'session_notice'
                                 AND json_extract(n.details, '$.completed_at') IS t.completed_at)`,
        )
        .run(new Date().toISOString(), JSON.stringify({ reasons: notice.reasons, wake: notice.wake }), taskId);
      return Number(res.changes) === 1;
    });
  }

  /** The job sweep's decision on a run's current finish, or undefined when it wrote none. */
  sessionNoticeOf(record: Pick<TaskRecord<unknown>, "taskId" | "completedAt">): JobNotice | undefined {
    if (!record.completedAt) return undefined;
    const row = this.db
      .prepare(
        `SELECT details FROM task_events
          WHERE task_id = ? AND kind = 'session_notice' AND json_extract(details, '$.completed_at') = ?
          ORDER BY id DESC LIMIT 1`,
      )
      .get(record.taskId, record.completedAt);
    return row ? jobNoticeOf(row.details) : undefined;
  }

  /**
   * Completed tasks that asked for a result file (`handoff.resultPath` in
   * the body) and have no `result_file` event yet, oldest first, whichever
   * core finished them. A body that is not valid JSON is skipped.
   */
  listResultFilesDue(opts: { completedSince?: string } = {}): TaskRecord<unknown>[] {
    const since = opts.completedSince;
    const params = since !== undefined ? [since] : [];
    return this.db
      .prepare(
        `SELECT t.* FROM tasks t
          WHERE t.status = 'completed'${since !== undefined ? " AND t.completed_at >= ?" : ""}
            AND (CASE WHEN json_valid(t.body_json) THEN json_type(t.body_json, '$.handoff.resultPath') END) = 'text'
            AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id = t.task_id AND e.kind = 'result_file')
          ORDER BY t.completed_at ASC, t.rowid ASC`,
      )
      .all(...params)
      .map(rowToRecord);
  }

  /**
   * Record the outcome of a task's result file: a `result_file` event
   * (actor `tick`), written only when the task has none yet. Returns true
   * iff this call wrote it.
   */
  recordResultFile(taskId: string, details: Record<string, unknown>): boolean {
    return this.tx(() => {
      const res = this.db
        .prepare(
          `INSERT INTO task_events (task_id, at, kind, actor, details)
           SELECT t.task_id, ?, 'result_file', 'tick', ? FROM tasks t
            WHERE t.task_id = ?
              AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id = t.task_id AND e.kind = 'result_file')`,
        )
        .run(new Date().toISOString(), safeStringify(details) ?? "{}", taskId);
      return Number(res.changes) === 1;
    });
  }

  /**
   * Set {@link SESSION_NOTICES_SINCE_META_KEY} to `at` unless it is set. The
   * scheduler calls it when it queues a task from a session, so that task's
   * notice is not lost when the first notice query runs only after it
   * finished. Best-effort: a read-only ledger is left alone.
   */
  startSessionNotices(at: Date = new Date()): void {
    if (this.getMeta(SESSION_NOTICES_SINCE_META_KEY) !== undefined) return;
    try {
      this.db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING`).run(SESSION_NOTICES_SINCE_META_KEY, at.toISOString());
    } catch {
      // read-only ledger
    }
  }

  /**
   * {@link SESSION_NOTICES_SINCE_META_KEY}, set to `now` on first use; `now`
   * when the ledger cannot be written. Read first, so a set key costs no
   * write lock (the prompt hook runs this on every delivery).
   */
  private noticesSince(now: Date): string {
    const set = this.getMeta(SESSION_NOTICES_SINCE_META_KEY);
    if (set !== undefined) return set;
    try {
      this.db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING`).run(SESSION_NOTICES_SINCE_META_KEY, now.toISOString());
    } catch {
      // A read-only ledger: an unset key then means nothing is a notice yet.
    }
    return this.getMeta(SESSION_NOTICES_SINCE_META_KEY) ?? now.toISOString();
  }

  /** Completed and failed tasks with `completed_at` in (`since`, `until`], oldest first (both cores write `completed_at`). */
  listFinishedSince(since: string, until: string): TaskRecord<unknown>[] {
    return this.db
      .prepare(
        `SELECT * FROM tasks WHERE status IN ('completed', 'failed') AND completed_at > ? AND completed_at <= ? ORDER BY completed_at ASC`,
      )
      .all(since, until)
      .map(rowToRecord);
  }

  private insertEvent(taskId: string, event: TaskEventInput): void {
    this.db
      .prepare(`INSERT INTO task_events (task_id, at, kind, actor, details) VALUES (?, ?, ?, ?, ?)`)
      .run(taskId, new Date().toISOString(), event.kind, normalizeActor(event.actor), safeStringify(event.details ?? {}) ?? "{}");
  }

  /**
   * Run `fn` in one write transaction (`BEGIN IMMEDIATE`), rolled back when
   * it throws. Re-entrant: a nested call joins the open transaction.
   */
  private tx<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.txDepth++;
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // already rolled back by SQLite
      }
      throw err;
    } finally {
      this.txDepth--;
    }
  }

  /**
   * Run the reads of `fn` in one read transaction (`BEGIN`, which takes no
   * write lock), so they all see the ledger as it was at the first read
   * while other processes write. Inside a write transaction it just runs `fn`.
   */
  snapshot<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.db.exec("BEGIN");
    try {
      return fn();
    } finally {
      this.db.exec("COMMIT");
    }
  }

  /**
   * The receipt of `taskId` exactly as stored, in either key rendering, or
   * undefined. Signature checks read it: a Python receipt signed by v0.11 or
   * older verifies only against its original snake_case keys, which
   * {@link get} renames.
   */
  storedReceipt(taskId: string): Record<string, unknown> | undefined {
    const row = this.db.prepare(`SELECT receipt_json FROM tasks WHERE task_id = ?`).get(taskId);
    const parsed = safeParse(row?.receipt_json as string | null | undefined);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  }

  get(taskId: string): TaskRecord<unknown> | undefined {
    const row = this.db
      .prepare(`SELECT * FROM tasks WHERE task_id = ?`)
      .get(taskId);
    return row ? rowToRecord(row) : undefined;
  }

  list(filter?: TaskListFilter): TaskRecord<unknown>[] {
    const { clause, params } = listWhere(filter);
    const order = filter?.newestFirst ? "enqueued_at DESC, rowid DESC" : "enqueued_at ASC, rowid ASC";
    let limit = "";
    if (filter?.limit !== undefined) {
      limit = " LIMIT ?";
      params.push(Math.max(0, Math.floor(filter.limit)));
    }
    return this.db
      .prepare(`SELECT * FROM tasks${clause} ORDER BY ${order}${limit}`)
      .all(...params)
      .map(rowToRecord);
  }

  /**
   * How many tasks match `filter` (its `newestFirst` and `limit` ignored),
   * per status; a status no task has is absent.
   */
  countByStatus(filter?: TaskListFilter): Partial<Record<TaskStatus, number>> {
    const { clause, params } = listWhere(filter);
    const out: Partial<Record<TaskStatus, number>> = {};
    for (const row of this.db.prepare(`SELECT status, COUNT(*) AS n FROM tasks${clause} GROUP BY status`).all(...params)) {
      out[row.status as TaskStatus] = Number(row.n);
    }
    return out;
  }

  /**
   * Mark a finished task read. Only `completed` / `failed` rows that are
   * still unread change; returns true iff this call set the marker, so a
   * second call never moves the first timestamp.
   */
  markRead(taskId: string, at: Date | string = new Date()): boolean {
    const iso = typeof at === "string" ? at : at.toISOString();
    const res = this.db
      .prepare(
        `UPDATE tasks SET read_at = ?
          WHERE task_id = ? AND read_at IS NULL
            AND status IN ('completed', 'failed')`,
      )
      .run(iso, taskId);
    return Number(res.changes) === 1;
  }

  /**
   * Mark the tasks of `ids` read in one write transaction: only rows still
   * unread and in `status` change. Returns the ids it marked, in the order
   * of `ids`; the check and the write see the same rows, so the count is
   * what was written.
   */
  markReadMany(ids: readonly string[], status: "completed" | "failed", at: Date | string = new Date()): string[] {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const iso = typeof at === "string" ? at : at.toISOString();
    return this.tx(() => {
      const hit = new Set(
        this.db
          .prepare(`SELECT task_id FROM tasks WHERE task_id IN (${unique.map(() => "?").join(", ")}) AND read_at IS NULL AND status = ?`)
          .all(...unique, status)
          .map((r) => r.task_id as string),
      );
      const marked = unique.filter((id) => hit.has(id));
      if (marked.length > 0) this.db.prepare(`UPDATE tasks SET read_at = ? WHERE task_id IN (${marked.map(() => "?").join(", ")})`).run(iso, ...marked);
      return marked;
    });
  }

  /** Clear a task's read marker. Returns true iff the marker was set. */
  markUnread(taskId: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE tasks SET read_at = NULL WHERE task_id = ? AND read_at IS NOT NULL`,
      )
      .run(taskId);
    return Number(res.changes) === 1;
  }

  /**
   * SQLite's `PRAGMA data_version`: changes whenever ANOTHER connection
   * commits to this database file. Cheap change detector for pollers.
   */
  dataVersion(): number {
    const row = this.db.prepare(`PRAGMA data_version`).get() as
      | { data_version: number | bigint }
      | undefined;
    return Number(row?.data_version ?? 0);
  }

  /**
   * The ledger's change counter: it moves on every row write to `tasks`,
   * `task_events` or `jobs` by any process, and never on a meta write. 0
   * before the first such write. A watcher reads it after
   * {@link dataVersion} moved and re-reads the ledger only when it moved too.
   */
  ledgerChangeCount(): number {
    const row = this.db
      .prepare(`SELECT CAST(value AS INTEGER) AS n FROM meta WHERE key = ?`)
      .get(LEDGER_CHANGE_COUNT_META_KEY);
    return Number(row?.n ?? 0);
  }

  /**
   * Every task's change fingerprint, keyed by task id: what the page
   * server's change feed builds from `list()` records
   * (`status|readAt|scheduledFor|deadline|repeat`, empty for none), read from
   * those six columns only.
   */
  taskFingerprints(): Map<string, string> {
    const out = new Map<string, string>();
    const rows = this.db
      .prepare(`SELECT task_id, status, read_at, scheduled_for, deadline, repeat FROM tasks ORDER BY enqueued_at ASC, rowid ASC`)
      .all();
    for (const r of rows) {
      const repeat = REPEAT_RULES.has(r.repeat as string) ? (r.repeat as string) : "";
      out.set(r.task_id as string, `${r.status}|${r.read_at ?? ""}|${r.scheduled_for ?? ""}|${r.deadline ?? ""}|${repeat}`);
    }
    return out;
  }

  /**
   * Pending tasks (queued, scheduled, submitted) per provider, in one
   * statement: what `pendingProvidersFromStore` counts from the full rows. A
   * body that is not valid JSON is skipped, a provider that is not a string
   * is ignored, and a `command` body's `summarize.provider` counts too. Keys
   * come in the order that function first meets them. Differences, only for
   * bodies no Tidegap writer produces: with a repeated JSON key SQLite reads
   * the first value and `JSON.parse` the last; a lone surrogate becomes
   * U+FFFD; a body nested over 1,000 levels is skipped; a provider named like
   * an `Object` method (`constructor`) counts from 1, not from the function.
   */
  pendingProviderCounts(): Record<string, number> {
    const rows = this.db
      .prepare(
        `WITH pending AS (
           SELECT CASE status WHEN 'queued' THEN 0 WHEN 'scheduled' THEN 1 ELSE 2 END AS rank,
                  enqueued_at, rowid AS rid, body_json
             FROM tasks
            WHERE status IN ('queued', 'scheduled', 'submitted') AND json_valid(body_json)
              AND json_type(body_json, '$.provider') = 'text'
         ), named AS (
           SELECT rank, enqueued_at, rid, 0 AS sub, json_extract(body_json, '$.provider') AS provider FROM pending
           UNION ALL
           SELECT rank, enqueued_at, rid, 1, json_extract(body_json, '$.summarize.provider') FROM pending
            WHERE json_extract(body_json, '$.provider') = 'command'
              AND json_type(body_json, '$.summarize.provider') = 'text'
         ), seen AS (
           SELECT provider, ROW_NUMBER() OVER (ORDER BY rank, enqueued_at, rid, sub) AS seq FROM named
         )
         SELECT provider, COUNT(*) AS n FROM seen GROUP BY provider ORDER BY MIN(seq)`,
      )
      .all();
    const out: Record<string, number> = {};
    for (const r of rows) out[r.provider as string] = Number(r.n);
    return out;
  }

  /** How many tasks `list({ ...filter, unread: true })` returns, counted in SQL (`newestFirst` and `limit` ignored). */
  countUnread(filter: TaskListFilter = {}): number {
    const { clause, params } = listWhere({ ...filter, unread: true });
    return Number(this.db.prepare(`SELECT COUNT(*) AS n FROM tasks${clause}`).get(...params)?.n ?? 0);
  }

  /**
   * The unread failed tasks, in `list()` order, with only what the
   * "Needs you" groups read (redesign KTD5): the id, the title (the body
   * only for a row without one, to derive it), the error, the job and the
   * finish time. The rows `list({ status: "failed", unread: true })` returns,
   * without their result, receipt or events. With `limit`, only the last
   * `limit` of them (the newest queued), still in `list()` order; the count
   * of all of them is `countUnread({ status: "failed" })`.
   */
  listUnreadFailures(limit?: number): TaskRecord<unknown>[] {
    const bounded = limit !== undefined && Number.isFinite(limit);
    const rows = this.db
      .prepare(
        `SELECT task_id, enqueued_at, region, title, CASE WHEN title IS NULL THEN body_json END AS body_json,
                error, completed_at, job_id
           FROM tasks
          WHERE status = 'failed' AND read_at IS NULL
          ORDER BY enqueued_at ${bounded ? "DESC" : "ASC"}, rowid ${bounded ? "DESC" : "ASC"}${bounded ? " LIMIT ?" : ""}`,
      )
      .all(...(bounded ? [Math.max(0, Math.floor(limit))] : []));
    return (bounded ? rows.reverse() : rows)
      .map((r) => ({
        taskId: r.task_id as string,
        status: "failed" as const,
        enqueuedAt: r.enqueued_at as string,
        region: r.region as string,
        ...(r.title !== null && r.title !== undefined ? { title: r.title as string } : {}),
        ...(r.body_json !== null && r.body_json !== undefined ? { bodyJson: r.body_json as string } : {}),
        ...(r.error !== null && r.error !== undefined ? { error: r.error as string } : {}),
        ...(r.completed_at !== null && r.completed_at !== undefined ? { completedAt: r.completed_at as string } : {}),
        ...(r.job_id !== null && r.job_id !== undefined ? { jobId: r.job_id as string } : {}),
      }));
  }

  /**
   * The finished unread tasks queued from `sessionId` that the session-start
   * hook names one by one, in its order (the ledger's): a run of a job only
   * when the job sweep made it a notice of its session. Reads that session's
   * rows only. `limit`: at most this many (default all; the hook's count of
   * the session's tasks is the length without a limit).
   */
  listUnreadForSession(sessionId: string, limit?: number): TaskRecord<unknown>[] {
    const rows = this.db
      .prepare(
        `SELECT t.*,
           (SELECT e.details FROM task_events e
             WHERE e.task_id = t.task_id AND e.kind = 'session_notice'
               AND json_extract(e.details, '$.completed_at') = t.completed_at || ''
             ORDER BY e.id DESC LIMIT 1) AS notice_job
           FROM tasks t
          WHERE t.status IN ('completed', 'failed') AND t.read_at IS NULL AND t.origin_session_id = ?
          ORDER BY t.enqueued_at ASC, t.rowid ASC`,
      )
      .all(sessionId);
    const out: TaskRecord<unknown>[] = [];
    const max = limit === undefined ? Infinity : Math.max(0, Math.floor(limit));
    for (const row of rows) {
      if (out.length >= max) break;
      if (row.job_id && (!row.completed_at || jobNoticeOf(row.notice_job) === undefined)) continue;
      out.push(rowToRecord(row));
    }
    return out;
  }

  /**
   * The `enqueued_at` of the `n`-th newest task with one of `statuses` that
   * `filter` also keeps (undefined when fewer match), so a caller reads every
   * row at or after it (`enqueuedSince`), ties included, instead of the
   * whole set. Without a filter it reads the `(status, enqueued_at)` index
   * only; with several statuses it sorts their index entries.
   */
  newestCutoff(
    statuses: readonly TaskStatus[],
    n: number,
    filter: Omit<TaskListFilter, "status" | "newestFirst" | "limit"> = {},
  ): string | undefined {
    if (statuses.length === 0 || !(n >= 1)) return undefined;
    const { clause, params } = listWhere({ ...filter, status: statuses });
    const row = this.db
      .prepare(`SELECT enqueued_at FROM tasks${clause} ORDER BY enqueued_at DESC LIMIT 1 OFFSET ?`)
      .get(...params, Math.floor(n) - 1);
    return row?.enqueued_at as string | undefined;
  }

  /**
   * The waiting rows (`queued`, `scheduled`) that the due read
   * `list({ status, scheduledBy: after })` leaves out, split in two reads
   * (redesign KTD5: the Agenda's days). This one holds the rows whose
   * planned time is in the form both cores write
   * (`YYYY-MM-DDTHH:MM:SS.sssZ`, a real time: SQLite writes it back the
   * same) and certainly after `after`: for these, the stored text sorts as
   * the time does, so the order is exact and pages by the stored text.
   * {@link listWaitingOddAfter} holds the rest: no planned time, or any
   * other form. The due read and the two hold every waiting row once.
   * Ordered by the planned time, then the task id; `cursor` starts after
   * one row of that order (`at` is its stored planned time).
   */
  listWaitingAfter(after: string, opts: { cursor?: { at: string; id: string }; limit: number }): TaskRecord<unknown>[] {
    const params: unknown[] = [after];
    let page = "";
    if (opts.cursor) {
      page = ` AND (scheduled_for > ? OR (scheduled_for = ? AND task_id > ?))`;
      params.push(opts.cursor.at, opts.cursor.at, opts.cursor.id);
    }
    params.push(Math.max(0, Math.floor(opts.limit)));
    return this.db
      .prepare(
        `SELECT * FROM tasks
          WHERE status IN ('queued', 'scheduled') AND ${isoBeyondSql("scheduled_for", 1)} AND ${CANONICAL_ISO_SQL}${page}
          ORDER BY scheduled_for ASC, task_id ASC LIMIT ?`,
      )
      .all(...params)
      .map(rowToRecord);
  }

  /**
   * How many rows {@link listWaitingAfter} holds without a cursor or a
   * limit, per stored planned time, in one statement: the Agenda counts its
   * days and hours from it without reading the rows.
   */
  countWaitingAfter(after: string): { at: string; count: number }[] {
    return this.db
      .prepare(
        `SELECT scheduled_for AS at, COUNT(*) AS n FROM tasks
          WHERE status IN ('queued', 'scheduled') AND ${isoBeyondSql("scheduled_for", 1)} AND ${CANONICAL_ISO_SQL}
          GROUP BY scheduled_for`,
      )
      .all(after)
      .map((r) => ({ at: r.at as string, count: Number(r.n) }));
  }

  /**
   * The other waiting rows the due read leaves out: no planned time, or a
   * time certainly after `after` in a form other than both cores' (a hand
   * edit, an older writer). No current writer makes them, so they are read
   * whole and JavaScript places them by `Date.parse`.
   */
  listWaitingOddAfter(after: string): TaskRecord<unknown>[] {
    return this.db
      .prepare(
        `SELECT * FROM tasks
          WHERE status IN ('queued', 'scheduled') AND (scheduled_for IS NULL OR (${isoBeyondSql("scheduled_for", 1)} AND NOT ${CANONICAL_ISO_SQL}))
          ORDER BY task_id`,
      )
      .all(after)
      .map(rowToRecord);
  }

  /**
   * Unread completed tasks, the newest finish first (then the task id,
   * descending; a row without a finish time last), at most `limit`;
   * `before` starts after one row of that order (`at` is its finish time,
   * `''` for none). The count of all of them is `countUnread({ status: "completed" })`.
   */
  listUnreadCompleted(opts: { before?: { at: string; id: string }; limit: number }): TaskRecord<unknown>[] {
    const params: unknown[] = [];
    let page = "";
    if (opts.before) {
      page = ` AND (COALESCE(completed_at, '') < ? OR (COALESCE(completed_at, '') = ? AND task_id < ?))`;
      params.push(opts.before.at, opts.before.at, opts.before.id);
    }
    params.push(Math.max(0, Math.floor(opts.limit)));
    return this.db
      .prepare(
        `SELECT * FROM tasks WHERE status = 'completed' AND read_at IS NULL${page}
          ORDER BY COALESCE(completed_at, '') DESC, task_id DESC LIMIT ?`,
      )
      .all(...params)
      .map(rowToRecord);
  }

  /** The ids of {@link listUnreadCompleted}'s first `limit` rows, without the rows. */
  unreadCompletedIds(limit: number): string[] {
    return this.db
      .prepare(`SELECT task_id FROM tasks WHERE status = 'completed' AND read_at IS NULL ORDER BY COALESCE(completed_at, '') DESC, task_id DESC LIMIT ?`)
      .all(Math.max(0, Math.floor(limit)))
      .map((r) => r.task_id as string);
  }

  /**
   * The events of `kinds` of each task in `taskIds`, in one statement: per
   * task, what {@link listTaskEvents} returns with the other kinds left out.
   */
  listTaskEventsOf(taskIds: readonly string[], kinds: readonly TaskEventKind[]): Map<string, TaskEvent[]> {
    const ids = [...new Set(taskIds)];
    const out = new Map<string, TaskEvent[]>();
    if (ids.length === 0 || kinds.length === 0) return out;
    const rows = this.db
      .prepare(
        `SELECT id, task_id, at, kind, actor, details FROM task_events
          WHERE task_id IN (${ids.map(() => "?").join(", ")}) AND kind IN (${kinds.map(() => "?").join(", ")})
          ORDER BY task_id, at ASC, id ASC`,
      )
      .all(...ids, ...kinds);
    for (const row of rows) {
      if (!isTaskEventKind(row.kind)) continue;
      const id = row.task_id as string;
      out.set(id, [...(out.get(id) ?? []), rowToEvent(row, row.kind)]);
    }
    return out;
  }

  /**
   * A job's runs that finished (completed, failed, cancelled): one row per
   * occurrence, its retries left out (the caller reads those by id),
   * the newest finish first (then the task id, descending), at most
   * `limit`; `before` starts after one row of that order (`at` is its
   * finish time). Read in index order (`tasks_job_completed_idx`): a page
   * reads its own rows, not every run of the job.
   */
  listJobRuns(jobId: string, opts: { before?: { at: string; id: string }; limit: number }): TaskRecord<unknown>[] {
    const { page, params } = jobRunsPage(opts.before);
    return this.db
      .prepare(`SELECT * FROM tasks WHERE ${JOB_RUNS_WHERE} AND NOT ${RETRY_ID_SQL}${page} ORDER BY completed_at DESC, task_id DESC LIMIT ?`)
      .all(jobId, ...params, Math.max(0, Math.floor(opts.limit)))
      .map(rowToRecord);
  }

  /**
   * One page of the Journal's finished tasks (redesign KTD5): the rows of
   * `filter` whose `completed_at` is in both cores' form (for these the
   * stored text sorts as the time, and `Date.parse` reads the time SQLite
   * reads), the newest finish first, then the task id descending; `before`
   * starts after one row of that order (`at` is its stored finish time).
   * `from` and `to` bound the finish time `[from, to)`, as the same form.
   * {@link listFinishedOdd} holds the rest of the filter's rows. The rows
   * are lean: the body names only the runner (whole when the title comes
   * from the prompt); the result holds the start of its text and summary,
   * and in a `result` pass the words around the match.
   */
  listFinishedPage(filter: FinishedFilter, opts: { from?: string; to?: string; before?: { at: string; id: string }; limit: number }): TaskRecord<unknown>[] {
    const { terms, params } = finishedWhere(filter);
    terms.push(CANONICAL_DONE_SQL);
    if (opts.from !== undefined) {
      terms.push(`completed_at >= ?`);
      params.push(opts.from);
    }
    if (opts.to !== undefined) {
      terms.push(`completed_at < ?`);
      params.push(opts.to);
    }
    if (opts.before) {
      terms.push(`(completed_at < ? OR (completed_at = ? AND task_id < ?))`);
      params.push(opts.before.at, opts.before.at, opts.before.id);
    }
    params.push(Math.max(0, Math.floor(opts.limit)));
    const columns = finishedColumns(filter);
    // The order and the limit on the keys alone, then the columns of the page's rows: sorting whole rows costs more than reading them.
    return this.db
      .prepare(
        `SELECT ${columns.sql} FROM tasks WHERE rowid IN (SELECT rowid FROM tasks WHERE ${terms.join(" AND ")} ORDER BY completed_at DESC, task_id DESC LIMIT ?)
          ORDER BY completed_at DESC, task_id DESC`,
      )
      .all(...columns.params, ...params)
      .map(rowToRecord);
  }

  /**
   * How many runs {@link listJobRuns} holds (after `before` when given),
   * the one count of a job's runs every view says, and the grams of CO₂e
   * of every attempt in that span, retries included: per attempt its
   * receipt's actual grams, else its estimate, when that is a number; one
   * statement.
   */
  jobRunTotals(jobId: string, opts: { before?: { at: string; id: string } } = {}): { count: number; grams: number } {
    const { page, params } = jobRunsPage(opts.before);
    const row = this.db
      .prepare(`SELECT TOTAL(NOT ${RETRY_ID_SQL}) AS n, TOTAL(${RECEIPT_GRAMS_SQL}) AS g FROM tasks WHERE ${JOB_RUNS_WHERE}${page}`)
      .get(jobId, ...params);
    return { count: Number(row?.n ?? 0), grams: Number(row?.g ?? 0) };
  }

  /**
   * The finished rows of `filter` that {@link listFinishedPage} leaves out:
   * no finish time, or one in another form (a hand edit, an older writer).
   * No current writer makes them, so they are read whole, in task id order,
   * and JavaScript places them by `Date.parse`.
   */
  listFinishedOdd(filter: FinishedFilter): TaskRecord<unknown>[] {
    const { terms, params } = finishedWhere(filter);
    const columns = finishedColumns(filter);
    return this.db
      .prepare(`SELECT ${columns.sql} FROM tasks WHERE ${terms.join(" AND ")} AND (completed_at IS NULL OR NOT ${CANONICAL_DONE_SQL}) ORDER BY task_id`)
      .all(...columns.params, ...params)
      .map(rowToRecord);
  }

  /**
   * The Journal's counts in one statement: every finished task, the unread
   * completed ones (new results), the rows {@link listFinishedPage} holds
   * for `filter` within `[from, to)`, and the same in each of `spans`
   * (`[from, to)`, either end open). The last two count only rows in both
   * cores' form; the caller adds {@link listFinishedOdd}'s.
   */
  countFinished(filter: FinishedFilter, opts: { from?: string; to?: string; spans?: readonly { from?: string; to?: string }[] } = {}): { total: number; newResults: number; matches: number; spans: number[] } {
    const { terms, params } = finishedWhere(filter);
    terms.push(CANONICAL_DONE_SQL);
    const bound = (from: string | undefined, to: string | undefined, out: unknown[]): string => {
      const parts: string[] = [];
      if (from !== undefined) {
        parts.push(`completed_at >= ?`);
        out.push(from);
      }
      if (to !== undefined) {
        parts.push(`completed_at < ?`);
        out.push(to);
      }
      return parts.join(" AND ");
    };
    const matchParams: unknown[] = [...params];
    const range = bound(opts.from, opts.to, matchParams);
    const match = [...terms, ...(range ? [range] : [])].join(" AND ");
    const spans = opts.spans ?? [];
    const spanParams: unknown[] = [];
    const spanSql = spans.map((sp, i) => {
      const p: unknown[] = [...params];
      const b = bound(sp.from, sp.to, p);
      spanParams.push(...p);
      return `, SUM(CASE WHEN ${[...terms, ...(b ? [b] : [])].join(" AND ")} THEN 1 ELSE 0 END) AS s${i}`;
    });
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status = 'completed' AND read_at IS NULL THEN 1 ELSE 0 END) AS fresh,
                SUM(CASE WHEN ${match} THEN 1 ELSE 0 END) AS matches${spanSql.join("")}
           FROM tasks WHERE status IN ('completed', 'failed', 'cancelled')`,
      )
      .get(...matchParams, ...spanParams);
    return {
      total: Number(row?.total ?? 0),
      newResults: Number(row?.fresh ?? 0),
      matches: Number(row?.matches ?? 0),
      spans: spans.map((_, i) => Number(row?.[`s${i}`] ?? 0)),
    };
  }

  /**
   * The waiting tasks (`queued`, `scheduled`) with a deadline of a time
   * (not "before the limit resets"), counted per stored deadline in one
   * statement, every stored form: the Timeline places the ticks in
   * JavaScript by `Date.parse`.
   */
  countWaitingByDeadline(): { at: string; count: number }[] {
    return this.db
      .prepare(
        `SELECT deadline AS at, COUNT(*) AS n FROM tasks
          WHERE status IN ('queued', 'scheduled') AND deadline IS NOT NULL AND (deadline_kind IS NULL OR deadline_kind = 'absolute')
          GROUP BY deadline`,
      )
      .all()
      .map((r) => ({ at: String(r.at), count: Number(r.n) }));
  }

  /** The tasks of `ids` that exist, in one statement, in the order of `ids`. */
  getMany(ids: readonly string[]): TaskRecord<unknown>[] {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const byId = new Map<string, TaskRecord<unknown>>();
    for (const row of this.db.prepare(`SELECT * FROM tasks WHERE task_id IN (${unique.map(() => "?").join(", ")})`).all(...unique)) {
      const r = rowToRecord(row);
      byId.set(r.taskId, r);
    }
    return unique.flatMap((id) => byId.get(id) ?? []);
  }

  /**
   * The ledger's change counter (as {@link ledgerChangeCount}, 0 before the
   * first write) and the values of `keys`, in one statement, so they come
   * from one snapshot of the file: a key without a row is absent.
   */
  changeCountAndMeta(keys: readonly string[]): { count: number; meta: Map<string, string> } {
    const rows = this.db
      .prepare(`SELECT key, value FROM meta WHERE key IN (${[LEDGER_CHANGE_COUNT_META_KEY, ...keys].map(() => "?").join(", ")})`)
      .all(LEDGER_CHANGE_COUNT_META_KEY, ...keys) as { key: string; value: string }[];
    const meta = new Map(rows.map((r) => [r.key, r.value] as const));
    const count = Number.parseInt(meta.get(LEDGER_CHANGE_COUNT_META_KEY) ?? "0", 10);
    if (!keys.includes(LEDGER_CHANGE_COUNT_META_KEY)) meta.delete(LEDGER_CHANGE_COUNT_META_KEY);
    return { count: Number.isFinite(count) ? count : 0, meta };
  }

  /** Read one ledger-wide meta value (e.g. `last_tick_at`). */
  getMeta(key: string): string | undefined {
    const row = this.db
      .prepare(`SELECT value FROM meta WHERE key = ?`)
      .get(key) as { value: string } | undefined;
    return row?.value;
  }

  /** Write one ledger-wide meta value. */
  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  /** Remove one meta value; a missing key is a no-op. */
  deleteMeta(key: string): void {
    this.db.prepare(`DELETE FROM meta WHERE key = ?`).run(key);
  }

  /**
   * Compare-and-set one meta value across processes: write `next` (delete
   * the key when `next` is undefined) only while the stored value is still
   * `expected` (undefined: the key is absent). Returns whether it wrote. Two
   * processes that read the same value cannot both win.
   */
  setMetaIf(key: string, expected: string | undefined, next: string | undefined): boolean {
    return this.tx(() => {
      if (this.getMeta(key) !== expected) return false;
      if (next === undefined) this.deleteMeta(key);
      else this.setMeta(key, next);
      return true;
    });
  }

  /** Every channel row, oldest first; a row with an unknown kind or bad JSON is skipped. */
  listChannels(): Channel[] {
    const rows = this.db.prepare(`SELECT * FROM channels ORDER BY created_at, id`).all();
    const out: Channel[] = [];
    for (const row of rows) {
      const kind = row.kind as string;
      const events = safeParse(row.events_json as string);
      const config = safeParse(row.config_json as string);
      if (!isChannelKind(kind) || !Array.isArray(events) || !config || typeof config !== "object") continue;
      out.push({
        id: row.id as string,
        kind,
        enabled: Number(row.enabled) === 1,
        events: events.filter((e): e is EventKind => (EVENT_KINDS as readonly unknown[]).includes(e)),
        config: config as Record<string, unknown>,
        createdAt: row.created_at as string,
      });
    }
    return out;
  }

  /** Insert or replace a channel row (pairing the same chat again replaces it). */
  insertChannel(channel: Channel): void {
    this.db
      .prepare(
        `INSERT INTO channels (id, kind, enabled, events_json, config_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, enabled = excluded.enabled,
           events_json = excluded.events_json, config_json = excluded.config_json`,
      )
      .run(channel.id, channel.kind, channel.enabled ? 1 : 0, JSON.stringify(channel.events), JSON.stringify(channel.config), channel.createdAt);
  }

  /** Remove a channel; false when no row had that id. */
  removeChannel(id: string): boolean {
    return Number(this.db.prepare(`DELETE FROM channels WHERE id = ?`).run(id).changes) > 0;
  }

  /**
   * Conditional write for the quota sweep: store the columns a reschedule
   * (or a budget failure) changes, but only while the row is still pending
   * (`queued` / `scheduled`). Returns false when another process moved the
   * row on (claimed, submitted, finished) in the meantime; nothing is written.
   */
  updateIfPending(record: TaskRecord<unknown>): boolean {
    const res = this.db
      .prepare(
        `UPDATE tasks SET
           status             = @status,
           scheduled_for      = @scheduled_for,
           completed_at       = @completed_at,
           error              = @error,
           body_json          = @body_json,
           estimated_carbon_g = @estimated_carbon_g,
           deadline           = @deadline,
           routing_decision   = @routing_decision,
           not_before         = @not_before
         WHERE task_id = @task_id AND status IN ('queued', 'scheduled')`,
      )
      .run({
        task_id: record.taskId,
        status: record.status,
        scheduled_for: record.scheduledFor ?? null,
        completed_at: record.completedAt ?? null,
        error: record.error ?? null,
        body_json: record.bodyJson ?? null,
        estimated_carbon_g: record.estimatedCarbonGCo2 ?? null,
        deadline: record.deadline ?? null,
        routing_decision: safeStringify(record.routingDecision),
        not_before: record.notBefore ?? null,
      });
    return Number(res.changes) === 1;
  }

  /**
   * Atomic row-level claim used by `Scheduler.tick` to prevent two
   * concurrent ticks from dispatching the same task. Returns true if
   * the row was claimed (status changed from "scheduled" to "running"
   * in this call); false if the row had already moved on.
   *
   * With WAL + busy_timeout (v0.11+) two processes can hold writable
   * handles on the same DB file; this row-level claim is what makes a
   * dispatch exactly-once across them (e.g. an interactive `tidegap tick`
   * racing the launchd cron, or `expedite_task` racing a cron tick).
   *
   * A run of a job is claimed only while no other run of that job is
   * running or submitted: the check is part of the one UPDATE, so two
   * tickers on one ledger cannot both start a run of the same job. A row
   * held back this way stays `scheduled` ({@link activeJobRun} names the
   * run it waits for).
   */
  claimScheduled(taskId: string): boolean {
    const stmt = this.db.prepare(
      `UPDATE tasks SET status = 'running'
         WHERE task_id = ? AND status = 'scheduled' AND NOT EXISTS (${ACTIVE_JOB_RUNS_SQL})`,
    );
    const res = stmt.run(taskId);
    return Number(res.changes) === 1;
  }

  /** Another run of this row's job that is running or submitted and so holds its claim back: its task id, or undefined. */
  activeJobRun(taskId: string): string | undefined {
    const row = this.db
      .prepare(`SELECT (${ACTIVE_JOB_RUNS_SQL} LIMIT 1) AS active FROM tasks WHERE task_id = ?`)
      .get(taskId) as { active: string | null } | undefined;
    return row?.active ?? undefined;
  }

  /**
   * Atomic row-level claim for the polling side of the Batch API path
   * (v0.12): flips a row from "submitted" to "running" so two racing
   * ticks (or an interactive `tidegap tick` + the launchd cron) cannot both
   * complete the same submitted batch. Mirrors `claimScheduled`. Returns
   * true iff this call performed the transition.
   */
  claimSubmitted(taskId: string): boolean {
    const stmt = this.db.prepare(
      `UPDATE tasks SET status = 'running' WHERE task_id = ? AND status = 'submitted'`,
    );
    const res = stmt.run(taskId);
    return Number(res.changes) === 1;
  }

  /**
   * Record a carbon-budget alert marker for a (windowKind, windowStart,
   * thresholdG) triple, returning true iff THIS call inserted the row.
   *
   * The composite PRIMARY KEY makes the write idempotent: a second call for
   * the same window+threshold conflicts and changes 0 rows, so exactly one
   * caller — the first crosser, in this process or any other pointed at the
   * same DB file — gets `true` and fires the alert. This is the multi-process
   * double-fire guard (mirrors the row-level dispatch claim).
   */
  recordBudgetAlert(
    windowKind: string,
    windowStart: string,
    thresholdG: number,
    actualG: number,
    taskId: string | undefined,
    alertedAt: string,
  ): boolean {
    const stmt = this.db.prepare(`
      INSERT INTO carbon_budget_alerts (
        window_kind, window_start, threshold_g, actual_g, task_id, alerted_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(window_kind, window_start, threshold_g) DO NOTHING
    `);
    const res = stmt.run(
      windowKind,
      windowStart,
      thresholdG,
      actualG,
      taskId ?? null,
      alertedAt,
    );
    return Number(res.changes) === 1;
  }

  /** True if an alert has already fired for this (windowKind, windowStart, thresholdG). */
  hasBudgetAlert(
    windowKind: string,
    windowStart: string,
    thresholdG: number,
  ): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM carbon_budget_alerts
          WHERE window_kind = ? AND window_start = ? AND threshold_g = ? LIMIT 1`,
      )
      .get(windowKind, windowStart, thresholdG);
    return row !== undefined;
  }

  /** Insert a new job row. Throws when the id exists. */
  insertJob(job: JobRecord): void {
    this.db.prepare(`INSERT INTO jobs (${JOB_COLUMNS.join(", ")}) VALUES (${JOB_COLUMNS.map((c) => `@${c}`).join(", ")})`).run(jobParams(job));
  }

  getJob(jobId: string): JobRecord | undefined {
    const row = this.db.prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(jobId);
    return row ? rowToJob(row) : undefined;
  }

  /** Jobs, oldest first; `status` limits the list to one or several statuses, `updatedSince` to jobs written at or after that instant. */
  listJobs(filter: { status?: JobStatus | readonly JobStatus[]; updatedSince?: string } = {}): JobRecord[] {
    const statuses = filter.status === undefined ? [] : typeof filter.status === "string" ? [filter.status] : [...filter.status];
    const where: string[] = [];
    if (statuses.length > 0) where.push(`status IN (${statuses.map(() => "?").join(", ")})`);
    if (filter.updatedSince !== undefined) where.push("updated_at >= ?");
    const clause = where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "";
    return this.db
      .prepare(`SELECT * FROM jobs${clause} ORDER BY created_at ASC, job_id ASC`)
      .all(...statuses, ...(filter.updatedSince !== undefined ? [filter.updatedSince] : []))
      .map(rowToJob);
  }

  /**
   * The active and paused jobs that may need you, in one statement: a
   * superset of the page's "Needs you" rule that leaves out every healthy
   * job. A row whose template or cadence {@link rowToJob} cannot read (it
   * reads as a corrupt template), a job that paused itself (pause reason
   * `auto: …`), and of the active ones: one whose last run failed, a command
   * job with secrets, and one whose pending or extra run has a `deferred`
   * event. The caller's rule decides on these rows; a healthy ledger returns
   * none, so the count costs one statement and no row.
   */
  listJobsThatMayNeedYou(): JobRecord[] {
    return this.db.prepare(`SELECT * FROM jobs WHERE status IN ('active', 'paused') AND (${JOBS_MAY_NEED_YOU_SQL}) ORDER BY created_at ASC, job_id ASC`).all().map(rowToJob);
  }

  /**
   * Compare-and-set job write: store the mutable columns of `next` only while
   * the row's revision is `expectedRevision`, and add one to the revision.
   * Returns false, writing nothing, when another writer got there first.
   * `job_id`, `created_at`, `created_by` and the origin columns never change.
   */
  updateJobIf(next: JobRecord, expectedRevision: number): boolean {
    const all = jobParams(next);
    const params: Record<string, unknown> = { expected_revision: expectedRevision };
    for (const col of JOB_MUTABLE_COLUMNS) params[col] = all[col];
    params.job_id = all.job_id;
    const res = this.db
      .prepare(
        `UPDATE jobs SET ${JOB_MUTABLE_COLUMNS.map((c) => `${c} = @${c}`).join(", ")}, revision = revision + 1
          WHERE job_id = @job_id AND revision = @expected_revision`,
      )
      .run(params);
    return Number(res.changes) === 1;
  }

  close(): void {
    this.db.close();
  }
}

/** Columns of the jobs table, in INSERT order. */
const JOB_COLUMNS = [
  "job_id", "title", "status", "cadence", "cadence_hours", "cadence_days", "window_start", "window_end",
  "time_zone", "runner", "template_json", "caps_json", "notify", "origin_host", "origin_cwd", "created_by",
  "created_at", "updated_at", "revision", "next_seq", "pending_task_id", "last_task_id", "last_run_started_at",
  "last_outcome", "consecutive_failures", "retry_used", "pause_reason", "paused_at", "pause_notified_at",
  "until", "runs_left", "ended_at", "end_reason", "end_notified_at", "wake_json", "origin_session_id", "extra_task_id",
] as const;

/** Columns `updateJobIf` writes: everything except the identity and the revision. */
const JOB_MUTABLE_COLUMNS = JOB_COLUMNS.filter(
  (c) => !["job_id", "created_at", "created_by", "origin_host", "origin_cwd", "revision"].includes(c),
);

const JOB_STATUSES: ReadonlySet<string> = new Set(["active", "paused", "removed", "ended"]);
const JOB_END_REASONS: ReadonlySet<string> = new Set(["until", "count"]);
const JOB_NOTIFY: ReadonlySet<string> = new Set(["every_run", "failures", "summary"]);
const JOB_OUTCOMES: ReadonlySet<string> = new Set(["ok", "failed", "skipped"]);

function jobParams(job: JobRecord): Record<string, unknown> {
  const c = job.cadence;
  return {
    job_id: job.jobId,
    title: job.title,
    status: job.status,
    cadence: c.kind,
    cadence_hours: c.kind === "hours" ? c.every : null,
    cadence_days: c.kind === "weekly" ? c.days.join(",") : null,
    window_start: job.window?.start ?? null,
    window_end: job.window?.end ?? null,
    time_zone: job.timeZone,
    runner: job.template.runner,
    template_json: JSON.stringify(job.template),
    caps_json: JSON.stringify(job.caps),
    notify: job.notify,
    origin_host: job.originHost ?? null,
    origin_cwd: job.originCwd ?? null,
    created_by: job.createdBy ?? null,
    created_at: job.createdAt,
    updated_at: job.updatedAt,
    revision: job.revision,
    next_seq: job.nextSeq,
    pending_task_id: job.pendingTaskId ?? null,
    last_task_id: job.lastTaskId ?? null,
    last_run_started_at: job.lastRunStartedAt ?? null,
    last_outcome: job.lastOutcome ?? null,
    consecutive_failures: job.consecutiveFailures,
    retry_used: job.retryUsed,
    pause_reason: job.pauseReason ?? null,
    paused_at: job.pausedAt ?? null,
    pause_notified_at: job.pauseNotifiedAt ?? null,
    until: job.until ?? null,
    runs_left: job.runsLeft ?? null,
    ended_at: job.endedAt ?? null,
    end_reason: job.endReason ?? null,
    end_notified_at: job.endNotifiedAt ?? null,
    wake_json: job.wake ? JSON.stringify(job.wake) : null,
    origin_session_id: job.originSessionId ?? null,
    extra_task_id: job.extraTaskId ?? null,
  };
}

/** A job row's wake rule and session, both or neither: a rule that does not parse binds nothing. */
function wakeBinding(row: Record<string, unknown>): Pick<JobRecord, "wake" | "originSessionId"> {
  const w = safeParse(row.wake_json as string | null) as Partial<JobWake> | undefined;
  const session = row.origin_session_id;
  if (!w || typeof w !== "object" || typeof session !== "string" || session === "" || typeof w.boundAt !== "string") return {};
  if (w.on === "failures") return { wake: { on: "failures", boundAt: w.boundAt }, originSessionId: session };
  if (w.on === "match" && typeof w.pattern === "string") return { wake: { on: "match", pattern: w.pattern, boundAt: w.boundAt }, originSessionId: session };
  return {};
}

/** The template stored for a job, or undefined when it is not a template object. */
function parseTemplate(raw: unknown, runner: unknown): JobTemplate | undefined {
  const t = safeParse(raw as string | null);
  if (!t || typeof t !== "object" || Array.isArray(t)) return undefined;
  const tpl = t as JobTemplate;
  if (tpl.runner !== runner) return undefined;
  if (tpl.runner === "prompt" && typeof tpl.prompt === "string" && typeof tpl.provider === "string") return tpl;
  if (tpl.runner === "command" && typeof tpl.command === "string" && Array.isArray(tpl.secrets)) return tpl;
  return undefined;
}

function rowToCadence(row: Record<string, unknown>): JobCadence | undefined {
  switch (row.cadence) {
    case "daily":
      return { kind: "daily" };
    case "weekdays":
      return { kind: "weekdays" };
    case "weekly": {
      const days = String(row.cadence_days ?? "").split(",").filter((d) => d !== "") as Weekday[];
      return { kind: "weekly", days };
    }
    case "hours":
      return { kind: "hours", every: Number(row.cadence_hours) };
    default:
      return undefined;
  }
}

/** The `retry_used` column as a count: a row from before held 0 or 1 (true), which reads as that many retries. */
function retryCount(raw: unknown): number {
  const n = Number(raw ?? 0);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/**
 * A job row as a record. A row whose template (or cadence) does not parse
 * reads as `paused` with reason `corrupt template` instead of throwing, so
 * one bad row never stops the sweep or a list.
 */
function rowToJob(row: Record<string, unknown>): JobRecord {
  const str = (v: unknown) => (v === null || v === undefined ? undefined : String(v));
  const template = parseTemplate(row.template_json, row.runner);
  const cadence = rowToCadence(row);
  const caps = safeParse(row.caps_json as string | null);
  const status = JOB_STATUSES.has(row.status as string) ? (row.status as JobStatus) : "paused";
  const job: JobRecord = {
    jobId: String(row.job_id),
    title: String(row.title),
    status,
    cadence: cadence ?? { kind: "daily" },
    window:
      row.window_start != null && row.window_end != null
        ? { start: String(row.window_start), end: String(row.window_end) }
        : undefined,
    timeZone: String(row.time_zone),
    template: template ?? (row.runner === "command"
      ? { runner: "command", command: "", secrets: [] }
      : { runner: "prompt", prompt: "", provider: "claude-code", tools: "none" }),
    caps: { ...DEFAULT_JOB_CAPS, ...(caps && typeof caps === "object" && !Array.isArray(caps) ? caps : {}) },
    notify: JOB_NOTIFY.has(row.notify as string) ? (row.notify as JobNotify) : "every_run",
    originHost: str(row.origin_host),
    originCwd: str(row.origin_cwd),
    createdBy: str(row.created_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    revision: Number(row.revision),
    nextSeq: Number(row.next_seq),
    pendingTaskId: str(row.pending_task_id),
    extraTaskId: str(row.extra_task_id),
    lastTaskId: str(row.last_task_id),
    lastRunStartedAt: str(row.last_run_started_at),
    lastOutcome: JOB_OUTCOMES.has(row.last_outcome as string) ? (row.last_outcome as JobOutcome) : undefined,
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    retryUsed: retryCount(row.retry_used),
    pauseReason: str(row.pause_reason),
    pausedAt: str(row.paused_at),
    pauseNotifiedAt: str(row.pause_notified_at),
    until: str(row.until),
    runsLeft: row.runs_left === null || row.runs_left === undefined ? undefined : Number(row.runs_left),
    endedAt: str(row.ended_at),
    endReason: JOB_END_REASONS.has(row.end_reason as string) ? (row.end_reason as JobEndReason) : undefined,
    endNotifiedAt: str(row.end_notified_at),
    ...wakeBinding(row),
  };
  if ((!template || !cadence) && job.status !== "removed" && job.status !== "ended") {
    job.status = "paused";
    job.pauseReason = "corrupt template";
  }
  return job;
}

function rowToEvent(row: Record<string, unknown>, kind: TaskEventKind): TaskEvent {
  const details = safeParse(row.details as string | null);
  return {
    id: Number(row.id),
    taskId: String(row.task_id),
    at: String(row.at),
    kind,
    actor: normalizeActor(row.actor),
    details: details && typeof details === "object" && !Array.isArray(details) ? (details as Record<string, unknown>) : {},
  };
}

/**
 * SQL true only for a stored time certainly beyond the bound `?`: after it
 * when `sign` is 1, before it when -1. A row is left out only when this is
 * true, so every doubt keeps the row and JavaScript decides:
 * - the value must look like a strict ISO time (`YYYY-MM-DDTHH:MM`, hours
 *   00-23, minutes and seconds 00-59, then digits and `T Z : . + -` only):
 *   no space, no lower case, no other character, for which SQLite and
 *   `Date.parse` may disagree (the SQLite of better-sqlite3 on Node 20 reads `24:30`, which
 *   `Date.parse` does not);
 * - SQLite must read it (`julianday` not NULL; NULL keeps the row);
 * - it must be past the bound by more than a slack: one minute when the
 *   value names its zone (`Z` or `±hh:mm`), which covers a second's
 *   rounding; one day when it does not, because SQLite reads such a time as
 *   UTC and `Date.parse` as local time, and no zone is a day from UTC.
 * The bound is the same `now` the caller's JavaScript check uses.
 */
/**
 * SQL true for a `scheduled_for` in the exact form both cores write
 * (`2026-12-05T10:40:00.000Z`) that names a real time: SQLite writes it back
 * unchanged. For these values the text order is the time order, and
 * `Date.parse` reads the time SQLite reads.
 */
const canonicalIsoSql = (column: string): string =>
  `(${column} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z' AND COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', ${column}) = ${column}, 0))`;
const CANONICAL_ISO_SQL = canonicalIsoSql("scheduled_for");
/** The same for `completed_at`: the Journal pages these by the stored text. */
const CANONICAL_DONE_SQL = canonicalIsoSql("completed_at");

/** `text` as a LIKE pattern that matches it anywhere: `%`, `_` and the backslash taken as written (the pattern's ESCAPE is the backslash). */
function likeAnywhere(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** A JSON field of a column, or NULL when the column is not valid JSON (`json_extract` throws on it). */
const jsonField = (column: string, path: string): string => `(CASE WHEN json_valid(${column}) THEN json_extract(${column}, '${path}') END)`;

/** The WHERE terms (without `WHERE`) and parameters of a {@link FinishedFilter}. */
function finishedWhere(filter: FinishedFilter): { terms: string[]; params: unknown[] } {
  const statuses = filter.statuses && filter.statuses.length > 0 ? filter.statuses : FINISHED;
  const terms = [`status IN (${statuses.map(() => "?").join(", ")})`];
  const params: unknown[] = [...statuses];
  if (filter.newResults) terms.push(`status = 'completed' AND read_at IS NULL`);
  if (filter.jobId !== undefined) {
    terms.push(`job_id = ?`);
    params.push(filter.jobId);
  }
  if (filter.provider !== undefined) {
    terms.push(`${jsonField("body_json", "$.provider")} = ?`);
    params.push(filter.provider);
  }
  if (filter.text) {
    const like = likeAnywhere(filter.text.query);
    // A JSON column's raw text holds every match of its decoded text when the search has no character a
    // writer may escape (quotes, the backslash, `<>&`, anything outside printable ASCII): a byte scan
    // first, and the JSON is parsed only for the rows it keeps (the result of a finished task is kilobytes).
    const raw = /^[\x20-\x7e]*$/.test(filter.text.query) && !/["\\<>&]/.test(filter.text.query);
    const json = (column: string, paths: readonly string[]): { sql: string; params: unknown[] } => {
      const parsed = paths.map((path) => `${jsonField(column, path)} LIKE ? ESCAPE '\\'`).join(" OR ");
      return raw
        ? // CASE, not AND: SQLite evaluates both sides of an AND inside an expression; CASE stops at the byte scan.
          { sql: `(CASE WHEN ${column} LIKE ? ESCAPE '\\' THEN COALESCE(${parsed}, 0) ELSE 0 END)`, params: [like, ...paths.map(() => like)] }
        : { sql: `COALESCE(${parsed}, 0)`, params: paths.map(() => like) };
    };
    const jobs = filter.text.jobIds;
    const prompt = json("body_json", ["$.prompt"]);
    const first = `(COALESCE(title LIKE ? ESCAPE '\\', 0) OR ${prompt.sql}${jobs.length > 0 ? ` OR COALESCE(job_id IN (${jobs.map(() => "?").join(", ")}), 0)` : ""})`;
    const firstParams = [like, ...prompt.params, ...jobs];
    const texts = json("result_json", ["$.text", "$.summary"]);
    const result = `(${texts.sql} OR COALESCE(error LIKE ? ESCAPE '\\', 0))`;
    const resultParams = [...texts.params, like];
    if (filter.text.pass === "first") {
      terms.push(first);
      params.push(...firstParams);
    } else if (filter.text.pass === "result") {
      terms.push(`NOT ${first} AND ${result}`);
      params.push(...firstParams, ...resultParams);
    } else {
      terms.push(`(${first} OR ${result})`);
      params.push(...firstParams, ...resultParams);
    }
  }
  return { terms, params };
}

const FINISHED: readonly FinishedStatus[] = ["completed", "failed", "cancelled"];

/** The task columns a Journal row reads as stored: every column but the body, the result and the error. */
const JOURNAL_PLAIN_COLUMNS = [
  "task_id", "status", "enqueued_at", "scheduled_for", "completed_at", "region", "carbon_budget_g", "receipt_json", "intensity_source",
  "estimated_carbon_g", "deadline", "batch_id", "routing_decision", "title", "origin_host", "origin_cwd", "read_at", "parent_task_id",
  "deadline_kind", "quota_provider", "series_id", "repeat", "origin_session_id", "not_before", "job_id",
] as const;

/** Characters of a result text, a summary or an error a Journal row reads: its first line, or the words around a match. */
const JOURNAL_TEXT_MAX = 800;

/**
 * The columns of a Journal row, lean: the body only for the runner (whole
 * when the title must be derived from the prompt), the start of the result
 * text and summary, and in a `result` pass the words around the first
 * match in the text, the summary or the error (`lower` folds A to Z, as
 * `LIKE` does). A finished row's result can be kilobytes; a page reads
 * 1,000 of them.
 */
function finishedColumns(filter: FinishedFilter): { sql: string; params: unknown[] } {
  const others = JOURNAL_PLAIN_COLUMNS.join(", ");
  const params: unknown[] = [];
  const query = filter.text?.pass === "result" ? filter.text.query : undefined;
  const around = (expr: string, head: number): string => {
    if (query === undefined) return `substr(${expr}, 1, ${head})`;
    params.push(query, query);
    return `CASE WHEN instr(lower(${expr}), lower(?)) > 0 THEN substr(${expr}, max(1, instr(lower(${expr}), lower(?)) - 200), ${JOURNAL_TEXT_MAX}) ELSE substr(${expr}, 1, ${head}) END`;
  };
  const field = (path: string) => `(CASE WHEN json_valid(result_json) AND json_type(result_json, '${path}') = 'text' THEN json_extract(result_json, '${path}') END)`;
  const text = around(field("$.text"), JOURNAL_TEXT_MAX);
  const summary = around(field("$.summary"), JOURNAL_TEXT_MAX);
  const error = around("error", 2 * JOURNAL_TEXT_MAX);
  return {
    sql: `${others},
      CASE WHEN body_json IS NULL THEN NULL WHEN title IS NULL OR NOT json_valid(body_json) THEN body_json ELSE json_object('provider', json_extract(body_json, '$.provider')) END AS body_json,
      CASE WHEN json_valid(result_json) THEN json_object('text', ${text}, 'summary', ${summary}) END AS result_json,
      ${error} AS error`,
    params,
  };
}

const isoBeyondSql = (column: string, sign: 1 | -1): string =>
  `(${column} GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]*' AND substr(${column}, 12, 2) < '24' AND (substr(${column}, 17, 1) <> ':' OR substr(${column}, 18, 2) GLOB '[0-5][0-9]') AND ${column} NOT GLOB '*[^0-9TZ:.+-]*' AND COALESCE(${sign} * (julianday(${column}) - julianday(?)) > CASE WHEN ${column} GLOB '*Z' OR ${column} GLOB '*[+-][0-9][0-9]:[0-9][0-9]' THEN 1.0 / 1440 ELSE 1 END, 0))`;

/**
 * The condition of {@link TaskStore.listJobsThatMayNeedYou}. Each JSON read
 * sits behind a CASE on `json_valid`, which SQLite evaluates in order, so a
 * template that is not JSON never reaches a JSON function (they raise on it).
 * The template shape mirrors `parseTemplate`; the cadences `rowToCadence`;
 * `auto: ` is core's `JOB_AUTO_PAUSE_PREFIX`.
 */
const JOBS_MAY_NEED_YOU_SQL = `CASE
    WHEN cadence NOT IN ('daily', 'weekdays', 'weekly', 'hours') THEN 1
    WHEN COALESCE(json_valid(template_json), 0) = 0 THEN 1
    WHEN json_type(template_json) <> 'object' THEN 1
    WHEN json_extract(template_json, '$.runner') IS NOT runner THEN 1
    WHEN runner = 'prompt' AND json_type(template_json, '$.prompt') IS 'text' AND json_type(template_json, '$.provider') IS 'text' THEN 0
    WHEN runner = 'command' AND json_type(template_json, '$.command') IS 'text' AND json_type(template_json, '$.secrets') IS 'array' THEN 0
    ELSE 1
  END = 1
  OR (status = 'paused' AND substr(pause_reason, 1, 6) = 'auto: ')
  OR (status = 'active' AND (
    (consecutive_failures > 0 AND last_outcome = 'failed')
    OR CASE WHEN runner = 'command' AND COALESCE(json_valid(template_json), 0) = 1 AND json_type(template_json, '$.secrets') IS 'array'
         THEN json_array_length(template_json, '$.secrets') > 0 ELSE 0 END
    OR EXISTS (SELECT 1 FROM task_events e WHERE e.task_id IN (jobs.pending_task_id, jobs.extra_task_id) AND e.kind = 'deferred')
  ))`;

/**
 * A job's finished attempts: what the job pane lists, counts and adds up.
 * Both cores write the finish time with the finished status, so every such
 * row has one, and the order by it loses no row.
 */
const JOB_RUNS_WHERE = "job_id = ? AND status IN ('completed', 'failed', 'cancelled') AND completed_at IS NOT NULL";

/**
 * A retry's id: `<job>~<seq>r`, `...r2`, `...xr` (core's occurrence ids).
 * A job id is `job-` and hex digits, so an `r` after the `~` marks a retry.
 */
const RETRY_ID_SQL = "task_id GLOB '*~*r*'";

/** The page condition after one run of {@link TaskStore.listJobRuns}'s order (finish time, then task id, both descending). */
function jobRunsPage(before: { at: string; id: string } | undefined): { page: string; params: unknown[] } {
  if (!before) return { page: "", params: [] };
  return { page: " AND (completed_at, task_id) < (?, ?)", params: [before.at, before.id] };
}

/**
 * The grams a run's receipt reports, as a Node reader reads them: the actual
 * grams when the receipt has them (camelCase first, then the Python core's
 * snake_case), else the estimate; NULL when that value is not a number or
 * the receipt is not valid JSON (`readerReceipt`, `runView`).
 */
const RECEIPT_GRAMS_SQL = (() => {
  const has = (key: string) => `COALESCE(json_type(receipt_json, '$.${key}') NOT IN ('null'), 0)`;
  const num = (key: string) => `CASE WHEN json_type(receipt_json, '$.${key}') IN ('integer', 'real') THEN json_extract(receipt_json, '$.${key}') END`;
  const field = (camel: string, snake: string) => `CASE WHEN ${has(camel)} THEN ${num(camel)} ELSE ${num(snake)} END`;
  const actual = field("actualCarbonGCo2", "actual_carbon_g_co2");
  const estimate = field("estimatedCarbonGCo2", "estimated_carbon_g_co2");
  return `CASE WHEN COALESCE(json_valid(receipt_json), 0) = 0 THEN NULL WHEN ${has("actualCarbonGCo2")} OR ${has("actual_carbon_g_co2")} THEN ${actual} ELSE ${estimate} END`;
})();

/** The WHERE clause (with its leading space) and parameters of a {@link TaskListFilter}. */
function listWhere(filter: TaskListFilter | undefined): { clause: string; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];
  if (typeof filter?.status === "string") {
    where.push(`status = ?`);
    params.push(filter.status);
  } else if (filter?.status) {
    where.push(`status IN (${filter.status.map(() => "?").join(", ") || "NULL"})`);
    params.push(...filter.status);
  }
  if (filter?.unread) {
    where.push(`status IN ('completed', 'failed') AND read_at IS NULL`);
  }
  if (filter?.deadlineKind === "absolute") {
    where.push(`(deadline_kind IS NULL OR deadline_kind = 'absolute')`);
  } else if (filter?.deadlineKind) {
    where.push(`deadline_kind = ?`);
    params.push(filter.deadlineKind);
  }
  if (filter?.seriesId) {
    where.push(`series_id = ?`);
    params.push(filter.seriesId);
  }
  if (filter?.jobId) {
    where.push(`job_id = ?`);
    params.push(filter.jobId);
  }
  if (filter?.originSessionId) {
    where.push(`origin_session_id = ?`);
    params.push(filter.originSessionId);
  }
  if (filter?.parentTaskId) {
    where.push(`parent_task_id = ?`);
    params.push(filter.parentTaskId);
  }
  if (filter?.completedSince !== undefined) {
    where.push(`completed_at >= ?`);
    params.push(filter.completedSince);
  }
  if (filter?.enqueuedSince !== undefined) {
    where.push(`enqueued_at >= ?`);
    params.push(filter.enqueuedSince);
  }
  if (filter?.scheduledBy !== undefined) {
    where.push(`scheduled_for IS NOT NULL AND NOT ${isoBeyondSql("scheduled_for", 1)}`);
    params.push(filter.scheduledBy);
  }
  if (filter?.deadlineAfter !== undefined) {
    where.push(`deadline <> '' AND NOT ${isoBeyondSql("deadline", -1)}`);
    params.push(filter.deadlineAfter);
  }
  if (filter?.mayWake) {
    where.push(`(body_json LIKE '%wake%' OR instr(body_json, '\\u') > 0)`);
  }
  if (filter?.providerNotIn && filter.providerNotIn.length > 0) {
    where.push(
      `NOT COALESCE(CASE WHEN json_valid(body_json) AND instr(body_json, '\\u') = 0 AND length(body_json) - length(replace(body_json, '"provider"', '')) = 10` +
        ` THEN json_type(body_json, '$.provider') = 'text' AND json_extract(body_json, '$.provider') IN (${filter.providerNotIn.map(() => "?").join(", ")}) END, 0)`,
    );
    params.push(...filter.providerNotIn);
  }
  if (filter?.unplanned) {
    where.push(
      `body_json IS NOT NULL AND not_before IS NOT NULL AND deadline IS NOT NULL AND estimated_carbon_g IS NULL AND scheduled_for IS NOT not_before`,
    );
  }
  return { clause: where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "", params };
}

function rowToRecord(row: Record<string, unknown>): TaskRecord<unknown> {
  const receipt = readerReceipt(row.receipt_json as string | null);
  const result = safeParse(row.result_json as string | null);
  return {
    taskId: row.task_id as string,
    status: row.status as TaskStatus,
    enqueuedAt: row.enqueued_at as string,
    scheduledFor: (row.scheduled_for as string | null) ?? undefined,
    completedAt: (row.completed_at as string | null) ?? undefined,
    region: row.region as string,
    carbonBudgetG: (row.carbon_budget_g as number | null) ?? undefined,
    result,
    error: (row.error as string | null) ?? undefined,
    receipt,
    intensitySource:
      ((row.intensity_source as string | null) as
        | "scored"
        | "current"
        | "expedited"
        | null) ?? undefined,
    bodyJson: (row.body_json as string | null) ?? undefined,
    estimatedCarbonGCo2:
      (row.estimated_carbon_g as number | null) ?? undefined,
    deadline: (row.deadline as string | null) ?? undefined,
    batchId: (row.batch_id as string | null) ?? undefined,
    routingDecision: safeParse(row.routing_decision as string | null) as
      | TaskRecord["routingDecision"]
      | undefined,
    title: (row.title as string | null | undefined) ?? undefined,
    originHost:
      ((row.origin_host as string | null | undefined) as TaskOriginHost | null) ??
      undefined,
    originCwd: (row.origin_cwd as string | null | undefined) ?? undefined,
    readAt: (row.read_at as string | null | undefined) ?? undefined,
    parentTaskId: (row.parent_task_id as string | null | undefined) ?? undefined,
    deadlineKind:
      (row.deadline_kind as string | null | undefined) === "quota_reset"
        ? "quota_reset"
        : "absolute",
    quotaProvider: (row.quota_provider as string | null | undefined) ?? undefined,
    seriesId: (row.series_id as string | null | undefined) ?? undefined,
    repeat: REPEAT_RULES.has(row.repeat as string)
      ? (row.repeat as RepeatRule)
      : undefined,
    originSessionId: (row.origin_session_id as string | null | undefined) ?? undefined,
    notBefore: (row.not_before as string | null | undefined) ?? undefined,
    jobId: (row.job_id as string | null | undefined) ?? undefined,
  };
}

type SqliteCtor = new (path: string) => SqliteDatabase;

/** Load Node's built-in SQLite (node:sqlite, Node >= 22.5), if available. */
function loadNodeSqlite(): SqliteCtor | undefined {
  try {
    const mod = requireFn("node:sqlite") as { DatabaseSync: SqliteCtor };
    return mod.DatabaseSync;
  } catch {
    return undefined;
  }
}

/** Load the optional better-sqlite3 fallback, if it is installed. */
function loadBetterSqlite(): SqliteCtor | undefined {
  try {
    return requireFn("better-sqlite3") as SqliteCtor;
  } catch {
    return undefined;
  }
}

function openSqliteSync(path: string): SqliteDatabase {
  // Prefer Node's built-in SQLite — no native module to install or compile,
  // which matters where dependencies are installed without build scripts
  // (e.g. OpenClaw plugin installs). better-sqlite3 stays as a fallback for
  // Node < 22.5. createRequire gives a working `require` from ESM emit.
  const Ctor = loadNodeSqlite() ?? loadBetterSqlite();
  if (!Ctor) {
    throw new Error(
      "TaskStore: no SQLite backend available. This build uses Node's " +
        "built-in node:sqlite (Node >= 22.5). Upgrade Node, or install the " +
        "optional better-sqlite3 dependency as a fallback.",
    );
  }
  return new Ctor(path);
}
