/**
 * The page server's read-only view reads (redesign KTD5): bounded reads of
 * the ledger that only the new page's views make (the Agenda's waiting
 * rows, Needs you's failures, the jobs views' runs, the Journal's pages and
 * counts, the Timeline's deadlines). They live outside {@link TaskStore} so
 * the processes that stay up without the page (the channels daemon, the
 * tick, the CLI program) never load them; each takes the store whose handle
 * it reads. Each has a parity test against the full read
 * (`storage-view-reads.test.ts`). TypeScript only: no schema change, and
 * the Python core has no consumer.
 */

import type { JobRecord, TaskRecord, TaskStatus, TitleSource } from "../types.js";
import { isTaskEventKind, type TaskEvent, type TaskEventKind } from "../task-events.js";
import { isoBeyondSql, rowToEvent, rowToJob, rowToRecord, TaskStore } from "./sqlite.js";

export type FinishedStatus = "completed" | "failed" | "cancelled";

/**
 * What the Journal narrows its finished tasks on (redesign KTD5); every
 * given field must match. Exact in SQL: the time order and the date bounds
 * are applied only to rows whose `completed_at` is in both cores' form
 * ({@link listFinishedPage}); the other rows are read whole
 * ({@link listFinishedOdd}) and JavaScript places them.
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

/**
 * The unread failed tasks, in `list()` order, with only what the
 * "Needs you" groups read (redesign KTD5): the id, the title and its
 * source (the body only for a row without one, to derive it), the error, the job and the
 * finish time. The rows `list({ status: "failed", unread: true })` returns,
 * without their result, receipt or events. With `limit`, only the last
 * `limit` of them (the newest queued), still in `list()` order; the count
 * of all of them is `countUnread({ status: "failed" })`.
 */
export function listUnreadFailures(store: TaskStore, limit?: number): TaskRecord<unknown>[] {
  const bounded = limit !== undefined && Number.isFinite(limit);
  const rows = TaskStore.handleOf(store)
    .prepare(
      `SELECT task_id, enqueued_at, region, title, title_source, CASE WHEN title IS NULL THEN body_json END AS body_json,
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
      ...(r.title_source !== null && r.title_source !== undefined ? { titleSource: r.title_source as TitleSource } : {}),
      ...(r.body_json !== null && r.body_json !== undefined ? { bodyJson: r.body_json as string } : {}),
      ...(r.error !== null && r.error !== undefined ? { error: r.error as string } : {}),
      ...(r.completed_at !== null && r.completed_at !== undefined ? { completedAt: r.completed_at as string } : {}),
      ...(r.job_id !== null && r.job_id !== undefined ? { jobId: r.job_id as string } : {}),
    }));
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
export function listWaitingAfter(store: TaskStore, after: string, opts: { cursor?: { at: string; id: string }; limit: number }): TaskRecord<unknown>[] {
  const params: unknown[] = [after];
  let page = "";
  if (opts.cursor) {
    page = ` AND (scheduled_for > ? OR (scheduled_for = ? AND task_id > ?))`;
    params.push(opts.cursor.at, opts.cursor.at, opts.cursor.id);
  }
  params.push(Math.max(0, Math.floor(opts.limit)));
  return TaskStore.handleOf(store)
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
export function countWaitingAfter(store: TaskStore, after: string): { at: string; count: number }[] {
  return TaskStore.handleOf(store)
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
export function listWaitingOddAfter(store: TaskStore, after: string): TaskRecord<unknown>[] {
  return TaskStore.handleOf(store)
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
export function listUnreadCompleted(store: TaskStore, opts: { before?: { at: string; id: string }; limit: number }): TaskRecord<unknown>[] {
  const params: unknown[] = [];
  let page = "";
  if (opts.before) {
    page = ` AND (COALESCE(completed_at, '') < ? OR (COALESCE(completed_at, '') = ? AND task_id < ?))`;
    params.push(opts.before.at, opts.before.at, opts.before.id);
  }
  params.push(Math.max(0, Math.floor(opts.limit)));
  return TaskStore.handleOf(store)
    .prepare(
      `SELECT * FROM tasks WHERE status = 'completed' AND read_at IS NULL${page}
        ORDER BY COALESCE(completed_at, '') DESC, task_id DESC LIMIT ?`,
    )
    .all(...params)
    .map(rowToRecord);
}

/** The ids of {@link listUnreadCompleted}'s first `limit` rows, without the rows. */
export function unreadCompletedIds(store: TaskStore, limit: number): string[] {
  return TaskStore.handleOf(store)
    .prepare(`SELECT task_id FROM tasks WHERE status = 'completed' AND read_at IS NULL ORDER BY COALESCE(completed_at, '') DESC, task_id DESC LIMIT ?`)
    .all(Math.max(0, Math.floor(limit)))
    .map((r) => r.task_id as string);
}

/**
 * The events of `kinds` of each task in `taskIds`, in one statement: per
 * task, what {@link TaskStore.listTaskEvents} returns with the other kinds left out.
 */
export function listTaskEventsOf(store: TaskStore, taskIds: readonly string[], kinds: readonly TaskEventKind[]): Map<string, TaskEvent[]> {
  const ids = [...new Set(taskIds)];
  const out = new Map<string, TaskEvent[]>();
  if (ids.length === 0 || kinds.length === 0) return out;
  const rows = TaskStore.handleOf(store)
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
export function listJobRuns(store: TaskStore, jobId: string, opts: { before?: { at: string; id: string }; limit: number }): TaskRecord<unknown>[] {
  const { page, params } = jobRunsPage(opts.before);
  return TaskStore.handleOf(store)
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
export function listFinishedPage(store: TaskStore, filter: FinishedFilter, opts: { from?: string; to?: string; before?: { at: string; id: string }; limit: number }): TaskRecord<unknown>[] {
  const db = TaskStore.handleOf(store);
  const limit = Math.max(0, Math.floor(opts.limit));
  // The keys of each status's newest rows, walking its `(status, completed_at)` index from the top: a page reads its own rows, not every
  // finished row (one statement over several statuses sorts them all). `completed_at IS NOT NULL` keeps the planner on that index.
  // A search reads the text of nearly every row it passes, and the index order reads them out of the file's order: there one
  // statement over the statuses, in the file's order, is faster.
  const keys: { r: number; at: string; id: string }[] = [];
  for (const status of filter.text ? [undefined] : finishedStatuses(filter)) {
    const { terms, params } = finishedWhere(filter, status);
    terms.push(`completed_at IS NOT NULL`, CANONICAL_DONE_SQL);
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
    const rows = db.prepare(`SELECT rowid AS r, completed_at AS at, task_id AS id FROM tasks WHERE ${terms.join(" AND ")} ORDER BY completed_at DESC, task_id DESC LIMIT ?`).all(...params, limit);
    for (const row of rows) keys.push({ r: Number(row.r), at: String(row.at), id: String(row.id) });
  }
  const page = keys.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id < b.id ? 1 : a.id > b.id ? -1 : 0)).slice(0, limit);
  if (page.length === 0) return [];
  // Then the columns of the page's rows: sorting whole rows costs more than reading them.
  const columns = finishedColumns(filter);
  return db
    .prepare(`SELECT ${columns.sql} FROM tasks WHERE rowid IN (${page.map(() => "?").join(", ")}) ORDER BY completed_at DESC, task_id DESC`)
    .all(...columns.params, ...page.map((k) => k.r))
    .map(rowToRecord);
}

/**
 * How many runs {@link listJobRuns} holds (after `before` when given),
 * the one count of a job's runs every view says, and the grams of CO₂e
 * of every attempt in that span, retries included: per attempt its
 * receipt's actual grams, else its estimate, when that is a number; one
 * statement.
 */
export function jobRunTotals(store: TaskStore, jobId: string, opts: { before?: { at: string; id: string } } = {}): { count: number; grams: number } {
  const { page, params } = jobRunsPage(opts.before);
  const row = TaskStore.handleOf(store)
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
export function listFinishedOdd(store: TaskStore, filter: FinishedFilter): TaskRecord<unknown>[] {
  const { terms, params } = finishedWhere(filter);
  const columns = finishedColumns(filter);
  return TaskStore.handleOf(store)
    .prepare(`SELECT ${columns.sql} FROM tasks WHERE ${terms.join(" AND ")} AND (completed_at IS NULL OR NOT ${CANONICAL_DONE_SQL}) ORDER BY task_id`)
    .all(...columns.params, ...params)
    .map(rowToRecord);
}

/**
 * The Journal's counts: every finished task and the unread completed ones
 * (new results), one statement on the `(status, read_at)` index; with
 * `matches`, the rows {@link listFinishedPage} holds for `filter` within
 * `[from, to)` (one statement over every finished row: the view asks only
 * under a filter, as without one every finished task matches); and the
 * same in each of `spans` (`[from, to)`, either end open), one statement
 * each on the `(status, completed_at)` index, reading only the span's rows.
 * The last two count only rows in both cores' form; the caller adds
 * {@link listFinishedOdd}'s.
 */
export function countFinished(
  store: TaskStore,
  filter: FinishedFilter,
  opts: { from?: string; to?: string; matches?: boolean; spans?: readonly { from?: string; to?: string }[] } = {},
): { total: number; newResults: number; matches: number; spans: number[] } {
  const db = TaskStore.handleOf(store);
  const bounded = (from: string | undefined, to: string | undefined): number => {
    const { terms, params } = finishedWhere(filter);
    terms.push(`completed_at IS NOT NULL`, CANONICAL_DONE_SQL);
    if (from !== undefined) {
      terms.push(`completed_at >= ?`);
      params.push(from);
    }
    if (to !== undefined) {
      terms.push(`completed_at < ?`);
      params.push(to);
    }
    return Number(db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE ${terms.join(" AND ")}`).get(...params)?.n ?? 0);
  };
  const row = db
    .prepare(`SELECT COUNT(*) AS total, TOTAL(status = 'completed' AND read_at IS NULL) AS fresh FROM tasks WHERE status IN ('completed', 'failed', 'cancelled')`)
    .get();
  return {
    total: Number(row?.total ?? 0),
    newResults: Number(row?.fresh ?? 0),
    matches: opts.matches === false ? 0 : bounded(opts.from, opts.to),
    spans: (opts.spans ?? []).map((sp) => bounded(sp.from, sp.to)),
  };
}

/**
 * The waiting tasks (`queued`, `scheduled`) with a deadline of a time
 * (not "before the limit resets"), counted per stored deadline in one
 * statement, every stored form: the Timeline places the ticks in
 * JavaScript by `Date.parse`.
 */
export function countWaitingByDeadline(store: TaskStore): { at: string; count: number }[] {
  return TaskStore.handleOf(store)
    .prepare(
      `SELECT deadline AS at, COUNT(*) AS n FROM tasks
        WHERE status IN ('queued', 'scheduled') AND deadline IS NOT NULL AND (deadline_kind IS NULL OR deadline_kind = 'absolute')
        GROUP BY deadline`,
    )
    .all()
    .map((r) => ({ at: String(r.at), count: Number(r.n) }));
}

/** The tasks of `ids` that exist, in one statement, in the order of `ids`. */
export function getMany(store: TaskStore, ids: readonly string[]): TaskRecord<unknown>[] {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  const byId = new Map<string, TaskRecord<unknown>>();
  for (const row of TaskStore.handleOf(store).prepare(`SELECT * FROM tasks WHERE task_id IN (${unique.map(() => "?").join(", ")})`).all(...unique)) {
    const r = rowToRecord(row);
    byId.set(r.taskId, r);
  }
  return unique.flatMap((id) => byId.get(id) ?? []);
}

/** What `GET /api/summary` reads of the rows it does not return: the times its rules compare. */
export type TaskTimes = Pick<TaskRecord<unknown>, "taskId" | "status" | "scheduledFor" | "notBefore" | "completedAt">;

const TIMES_COLUMNS = "task_id, status, scheduled_for, not_before, completed_at";

function rowToTimes(r: Record<string, unknown>): TaskTimes {
  return {
    taskId: r.task_id as string,
    status: r.status as TaskStatus,
    scheduledFor: (r.scheduled_for as string | null) ?? undefined,
    notBefore: (r.not_before as string | null) ?? undefined,
    completedAt: (r.completed_at as string | null) ?? undefined,
  };
}

/**
 * The rows `list({ status, completedSince })` returns, in its order, with
 * only their times; `planned`: only the rows with a planned time.
 */
export function listTaskTimes(store: TaskStore, filter: { status: TaskStatus; completedSince?: string; planned?: boolean }): TaskTimes[] {
  const where = ["status = ?"];
  const params: unknown[] = [filter.status];
  if (filter.completedSince !== undefined) {
    where.push("completed_at >= ?");
    params.push(filter.completedSince);
  }
  if (filter.planned) where.push("scheduled_for IS NOT NULL");
  return TaskStore.handleOf(store)
    .prepare(`SELECT ${TIMES_COLUMNS} FROM tasks WHERE ${where.join(" AND ")} ORDER BY enqueued_at ASC, rowid ASC`)
    .all(...params)
    .map(rowToTimes);
}

/** The times of the tasks in `ids` that exist, in the order of `ids`, in one statement. */
export function getTaskTimes(store: TaskStore, ids: readonly string[]): TaskTimes[] {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  const byId = new Map<string, TaskTimes>();
  for (const row of TaskStore.handleOf(store).prepare(`SELECT ${TIMES_COLUMNS} FROM tasks WHERE task_id IN (${unique.map(() => "?").join(", ")})`).all(...unique)) {
    byId.set(row.task_id as string, rowToTimes(row));
  }
  return unique.flatMap((id) => byId.get(id) ?? []);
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
export function listJobsThatMayNeedYou(store: TaskStore): JobRecord[] {
  return TaskStore.handleOf(store).prepare(`SELECT * FROM jobs WHERE status IN ('active', 'paused') AND (${JOBS_MAY_NEED_YOU_SQL}) ORDER BY created_at ASC, job_id ASC`).all().map(rowToJob);
}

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

/** The statuses a {@link FinishedFilter} keeps: new results are completed tasks. */
function finishedStatuses(filter: FinishedFilter): readonly FinishedStatus[] {
  const statuses = filter.statuses && filter.statuses.length > 0 ? filter.statuses : FINISHED;
  return filter.newResults ? statuses.filter((s) => s === "completed") : statuses;
}

/** The WHERE terms (without `WHERE`) and parameters of a {@link FinishedFilter}; `status` narrows it to one of its statuses. */
function finishedWhere(filter: FinishedFilter, status?: FinishedStatus): { terms: string[]; params: unknown[] } {
  const statuses = status ? [status] : finishedStatuses(filter);
  // No status left (new results among failed tasks only): a term no row meets.
  const terms = [statuses.length === 0 ? "0" : statuses.length === 1 ? `status = ?` : `status IN (${statuses.map(() => "?").join(", ")})`];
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
  "deadline_kind", "quota_provider", "series_id", "repeat", "origin_session_id", "not_before", "job_id", "title_source",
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

/**
 * The condition of {@link listJobsThatMayNeedYou}. Each JSON read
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

/** The page condition after one run of {@link listJobRuns}'s order (finish time, then task id, both descending). */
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
