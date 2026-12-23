/**
 * The ledger change counter: nine triggers that add one to the meta key
 * `ledger_change_count` on every row write to `tasks`, `task_events` and
 * `jobs`. Ledgers created by 0.29.1 and 0.30.0 and a fresh one end with the
 * same schema and keep their rows; the open is idempotent; writers that do
 * not know the triggers (older versions, a hand-written statement) still
 * work and still move the counter; meta writes and reads never move it; two
 * processes writing at once lose no increment.
 */

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DEFAULT_JOB_CAPS, TaskStore } from "../src/index.js";
import type { JobRecord, TaskRecord } from "../src/index.js";

interface RawStatement {
  all(...a: unknown[]): Array<Record<string, unknown>>;
  get(...a: unknown[]): Record<string, unknown> | undefined;
  run(...a: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
}
interface RawDb {
  exec(sql: string): void;
  prepare(sql: string): RawStatement;
  close(): void;
}

const requireFn = createRequire(import.meta.url);

/** A raw handle with TaskStore's backend order: node:sqlite, else better-sqlite3 (CI's Node 20). */
function openRawDb(path: string): RawDb {
  try {
    const { DatabaseSync } = requireFn("node:sqlite") as { DatabaseSync: new (p: string) => RawDb };
    return new DatabaseSync(path);
  } catch {
    const Database = requireFn("better-sqlite3") as new (p: string) => RawDb;
    return new Database(path);
  }
}

const HERE = dirname(fileURLToPath(import.meta.url));
const fixture = (version: string) => readFileSync(join(HERE, `../../../scripts/perf/fixtures/schema-${version}.sql`), "utf8");

/** A fixture's statements in an order that applies (tables, indexes, triggers), optionally as its own open runs them. */
function fixtureDdl(version: string, ifNotExists = false): string {
  const rank = (stmt: string) => ["TABLE", "INDEX", "TRIGGER"].findIndex((k) => stmt.startsWith(`CREATE ${k} `));
  return fixture(version)
    .split(/;\n(?=CREATE |$)/)
    .map((stmt) => stmt.replace(/^(--[^\n]*\n)+/, "").trim())
    .filter((stmt) => stmt.startsWith("CREATE "))
    .sort((a, b) => rank(a) - rank(b))
    .map((stmt) => (ifNotExists ? stmt.replace(/^CREATE (TABLE|INDEX|TRIGGER) /, "CREATE $1 IF NOT EXISTS ") : stmt))
    .map((stmt) => `${stmt};`)
    .join("\n");
}

/** Whitespace collapsed and dropped around punctuation, so DDL written with other indentation compares equal. */
const normalize = (sql: string) => sql.replace(/\s+/g, " ").replace(/\s*([(),;])\s*/g, "$1").trim();

const KEY = "ledger_change_count";
const TABLES = ["tasks", "task_events", "jobs"] as const;
const OPS = ["INSERT", "UPDATE", "DELETE"] as const;
const TRIGGERS = TABLES.flatMap((t) => OPS.map((op) => `ledger_change_count_${t}_${op.toLowerCase()}`));

/**
 * The schema every open must end with, written out here (not taken from the
 * code under test): a 0.30.0 ledger plus the `title_source` columns of `tasks` and `jobs`, the
 * `(status, enqueued_at)` index and the nine triggers. The Python core's test holds the same text.
 */
function expectedSchema(): string[] {
  const bump = `UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = '${KEY}'; INSERT INTO meta (key, value) SELECT '${KEY}', 1 WHERE NOT EXISTS (SELECT 1 FROM meta WHERE key = '${KEY}');`;
  const added = [
    "index tasks_status_enqueued_idx: CREATE INDEX tasks_status_enqueued_idx ON tasks(status, enqueued_at)",
    "index tasks_job_completed_idx: CREATE INDEX tasks_job_completed_idx ON tasks(job_id, completed_at, task_id)",
    ...TABLES.flatMap((t) =>
      OPS.map((op) => `trigger ledger_change_count_${t}_${op.toLowerCase()}: CREATE TRIGGER ledger_change_count_${t}_${op.toLowerCase()} AFTER ${op} ON ${t} BEGIN ${bump} END`),
    ),
  ];
  const base = fixtureDdl("0.30.0")
    .split(/;\n(?=CREATE )/)
    .map((stmt) => {
      const [, type, name] = /^CREATE (TABLE|INDEX|TRIGGER) (\w+)/.exec(stmt)!;
      const sql = stmt.replace(/;$/, "");
      // `ALTER TABLE ... ADD COLUMN` appends the column to the stored DDL.
      return `${type!.toLowerCase()} ${name}: ${name === "tasks" || name === "jobs" ? sql.replace(/\)\s*$/, ", title_source TEXT)") : sql}`;
    });
  return [...base, ...added].map((line) => {
    const at = line.indexOf(": ");
    return `${line.slice(0, at)}: ${normalize(line.slice(at + 2))}`;
  }).sort();
}

/** `type name: normalized sql` of every object with DDL (autoindexes have none). */
function schemaOf(path: string): string[] {
  const raw = openRawDb(path);
  try {
    return raw
      .prepare(`SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL`)
      .all()
      .map((r) => `${r.type} ${r.name}: ${normalize(r.sql as string)}`)
      .sort();
  } finally {
    raw.close();
  }
}

/** Every row of the four data tables, the counter's own meta row left out. */
function dataOf(path: string): Record<string, string> {
  const raw = openRawDb(path);
  try {
    const all = (sql: string) => JSON.stringify(raw.prepare(sql).all());
    // A NULL `title_source` (the column a migration adds) reads as a row without it.
    const rows = (sql: string) =>
      JSON.stringify(raw.prepare(sql).all().map(({ title_source, ...row }) => (title_source === null ? row : { ...row, title_source })));
    return {
      tasks: rows(`SELECT * FROM tasks ORDER BY task_id`),
      events: all(`SELECT * FROM task_events ORDER BY id`),
      jobs: rows(`SELECT * FROM jobs ORDER BY job_id`),
      meta: all(`SELECT * FROM meta WHERE key <> '${KEY}' ORDER BY key`),
    };
  } finally {
    raw.close();
  }
}

function counterOf(path: string): number | undefined {
  const raw = openRawDb(path);
  try {
    const row = raw.prepare(`SELECT value FROM meta WHERE key = ?`).get(KEY);
    return row === undefined ? undefined : Number(row.value);
  } finally {
    raw.close();
  }
}

/** A ledger as `version` created it, with 50 tasks (every status), 2 events each, 2 jobs and a meta row. */
function seedLedger(path: string, version: string): void {
  const raw = openRawDb(path);
  raw.exec(fixtureDdl(version));
  const statuses = ["queued", "scheduled", "running", "submitted", "completed", "failed", "cancelled"];
  const insert = raw.prepare(
    `INSERT INTO tasks (task_id, status, enqueued_at, completed_at, region, result_json, read_at, job_id, origin_session_id, body_json)
     VALUES (?, ?, ?, ?, 'FR', ?, ?, ?, ?, '{"type":"provider_call","provider":"anthropic"}')`,
  );
  const event = raw.prepare(`INSERT INTO task_events (task_id, at, kind, actor, details) VALUES (?, ?, ?, 'tick', '{}')`);
  for (let i = 0; i < 50; i++) {
    const id = `t${String(i).padStart(3, "0")}`;
    const status = statuses[i % statuses.length]!;
    const finished = ["completed", "failed", "cancelled"].includes(status);
    const at = new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString();
    insert.run(id, status, at, finished ? at : null, finished ? `{"text":"r${i}"}` : null, finished && i % 3 === 0 ? at : null, i % 5 === 0 ? "job-0000000a" : null, i % 2 === 0 ? "sess-1" : null);
    event.run(id, at, "queued");
    event.run(id, at, "dispatched");
  }
  for (const id of ["job-0000000a", "job-0000000b"]) {
    raw
      .prepare(
        `INSERT INTO jobs (job_id, title, status, cadence, time_zone, runner, template_json, caps_json, created_at, updated_at)
         VALUES (?, 'Digest', 'active', 'daily', 'UTC', 'prompt', '{}', '{}', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`,
      )
      .run(id);
  }
  raw.prepare(`INSERT INTO meta (key, value) VALUES ('last_tick_at', '2026-11-01T01:00:00.000Z')`).run();
  raw.close();
}

function job(jobId: string, extra: Partial<JobRecord> = {}): JobRecord {
  return {
    jobId,
    title: "Mail digest",
    status: "active",
    cadence: { kind: "daily" },
    timeZone: "UTC",
    template: { runner: "prompt", prompt: "summarize my mail", provider: "claude-code", tools: "files" },
    caps: { ...DEFAULT_JOB_CAPS },
    notify: "every_run",
    originHost: "cli",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    revision: 1,
    nextSeq: 1,
    consecutiveFailures: 0,
    retryUsed: 0,
    ...extra,
  };
}

function task(taskId: string, extra: Partial<TaskRecord> = {}): TaskRecord {
  return { taskId, status: "scheduled", enqueuedAt: "2026-11-02T00:00:00.000Z", region: "FR", ...extra };
}

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-change-count-"));
  dbPath = join(dir, "queue.db");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("the change counter's schema", () => {
  it("a fresh ledger has the 0.30.0 schema plus the two indexes and the nine triggers", () => {
    new TaskStore({ dbPath }).close();
    expect(schemaOf(dbPath)).toEqual(expectedSchema());
  });

  for (const version of ["0.29.1", "0.30.0"]) {
    it(`a ${version} ledger migrates to the same schema, keeps every row, and a second open changes nothing`, () => {
      seedLedger(dbPath, version);
      const before = dataOf(dbPath);
      for (const name of TRIGGERS) expect(schemaOf(dbPath).some((l) => l.startsWith(`trigger ${name}:`))).toBe(false);

      new TaskStore({ dbPath }).close();
      const schema = schemaOf(dbPath);
      expect(schema).toEqual(expectedSchema());
      expect(dataOf(dbPath)).toEqual(before);
      // The migration writes no row, so the counter has not started.
      expect(counterOf(dbPath)).toBeUndefined();

      new TaskStore({ dbPath }).close();
      expect(schemaOf(dbPath)).toEqual(schema);
      expect(dataOf(dbPath)).toEqual(before);
      expect(counterOf(dbPath)).toBeUndefined();
    });

    it(`the ${version} DDL, as that version's open runs it, still applies to the migrated file`, () => {
      seedLedger(dbPath, version);
      new TaskStore({ dbPath }).close();
      const schema = schemaOf(dbPath);
      const data = dataOf(dbPath);
      const raw = openRawDb(dbPath);
      raw.exec(fixtureDdl(version, true));
      raw.close();
      expect(schemaOf(dbPath)).toEqual(schema);
      expect(dataOf(dbPath)).toEqual(data);
    });
  }

  it("a store that opens a migrated ledger reads 0 until the first row write", () => {
    seedLedger(dbPath, "0.30.0");
    const store = new TaskStore({ dbPath });
    expect(store.ledgerChangeCount()).toBe(0);
    store.upsert(task("new-1"));
    expect(store.ledgerChangeCount()).toBe(1);
    store.close();
  });

  it("changeCountAndMeta reads the counter and the asked meta values as ledgerChangeCount and getMeta do", () => {
    const store = new TaskStore({ dbPath });
    const read = () => store.changeCountAndMeta(["last_tick_at", "tick_runners"]);
    expect(read()).toEqual({ count: 0, meta: new Map() });
    store.setMeta("last_tick_at", "2026-12-06T10:00:00.000Z");
    store.upsert(task("meta-1"));
    store.upsert(task("meta-2"));
    expect(read()).toEqual({ count: store.ledgerChangeCount(), meta: new Map([["last_tick_at", "2026-12-06T10:00:00.000Z"]]) });
    expect(read().count).toBeGreaterThan(0);
    store.setMeta("tick_runners", "{}");
    expect(read().meta.get("tick_runners")).toBe(store.getMeta("tick_runners"));
    expect(store.changeCountAndMeta([]).meta.size).toBe(0);
    store.close();
  });

  it("the store keeps temp files in memory, so a triggered write's statement journal never reaches disk", () => {
    const store = new TaskStore({ dbPath });
    const db = (store as unknown as { db: RawDb }).db;
    expect(db.prepare("PRAGMA temp_store").get()).toEqual({ temp_store: 2 });
    store.close();
  });
});

describe("what moves the counter", () => {
  /** Run `fn` on `store` and return how far the counter moved. */
  const delta = (store: TaskStore, fn: () => unknown): number => {
    const before = store.ledgerChangeCount();
    fn();
    return store.ledgerChangeCount() - before;
  };

  it("every task, event and job write through the store, one per row", () => {
    const store = new TaskStore({ dbPath });
    expect(delta(store, () => store.upsert(task("a")))).toBe(1);
    expect(delta(store, () => store.upsert(task("a", { status: "queued" })))).toBe(1);
    expect(delta(store, () => store.upsert(task("b"), { kind: "created", actor: "cli" }))).toBe(2);
    expect(delta(store, () => store.insertIfAbsent(task("c")))).toBe(1);
    expect(delta(store, () => store.insertIfAbsent(task("c")))).toBe(0);
    expect(delta(store, () => store.recordEvent("a", { kind: "progress", details: { line: "x" } }))).toBe(1);
    expect(delta(store, () => store.annotateEvent("a", "progress", { more: 1 }))).toBe(1);
    expect(delta(store, () => store.transitionIf(task("a", { status: "running" }), ["queued"]))).toBe(1);
    expect(delta(store, () => store.transitionIf(task("a", { status: "running" }), ["queued"]))).toBe(0);
    store.upsert(task("a", { status: "completed", completedAt: "2026-11-02T01:00:00.000Z" }));
    expect(delta(store, () => store.markRead("a"))).toBe(1);
    expect(delta(store, () => store.markRead("a"))).toBe(0);
    expect(delta(store, () => store.markUnread("a"))).toBe(1);
    expect(delta(store, () => store.updateIfPending(task("b", { title: "renamed" })))).toBe(1);
    expect(delta(store, () => store.insertJob(job("job-0000000a")))).toBe(1);
    expect(delta(store, () => store.updateJobIf(job("job-0000000a", { title: "Other", revision: 2 }), 1))).toBe(1);
    expect(delta(store, () => store.updateJobIf(job("job-0000000a", { title: "Stale", revision: 2 }), 1))).toBe(0);
    store.upsert(task("job-0000000a~1", { jobId: "job-0000000a" }));
    expect(delta(store, () => store.claimScheduled("job-0000000a~1"))).toBe(1);
    store.close();
  });

  it("a hand-written statement on another connection (an older writer) moves it, per row, inside a transaction too", () => {
    const store = new TaskStore({ dbPath });
    store.insertJob(job("job-0000000a"));
    for (const id of ["a", "b", "c"]) store.upsert(task(id, { status: "completed", completedAt: "2026-11-02T01:00:00.000Z" }), { kind: "completed", actor: "tick" });
    const raw = openRawDb(dbPath);
    const moved = (sql: string): number => delta(store, () => raw.exec(sql));
    expect(moved(`UPDATE tasks SET read_at = '2026-11-03T00:00:00.000Z'`)).toBe(3);
    expect(moved(`UPDATE task_events SET actor = 'cli' WHERE task_id = 'a'`)).toBe(1);
    expect(moved(`UPDATE jobs SET title = 'Hand' WHERE job_id = 'job-0000000a'`)).toBe(1);
    expect(moved(`INSERT INTO task_events (task_id, at, kind, actor, details) VALUES ('a', 'x', 'progress', 'tick', '{}')`)).toBe(1);
    expect(moved(`DELETE FROM task_events WHERE kind = 'progress'`)).toBe(1);
    expect(moved(`BEGIN; UPDATE tasks SET title = 'x' WHERE task_id IN ('a', 'b'); INSERT INTO task_events (task_id, at, kind, actor, details) VALUES ('b', 'x', 'progress', 'tick', '{}'); COMMIT;`)).toBe(3);
    // A task delete also deletes its two events (the retention trigger): three rows.
    expect(moved(`DELETE FROM tasks WHERE task_id = 'b'`)).toBe(3);
    expect(moved(`DELETE FROM jobs WHERE job_id = 'job-0000000a'`)).toBe(1);
    expect(moved(`INSERT INTO tasks (task_id, status, enqueued_at, region) VALUES ('d', 'queued', 'x', 'FR')`)).toBe(1);
    raw.close();
    store.close();
  });

  it("a statement with its own conflict policy (upsert, OR IGNORE, OR REPLACE) still succeeds and moves it once per row written", () => {
    // SQLite runs a trigger's statements under the firing statement's conflict
    // policy: a counter body that can conflict fails inside an upsert (and
    // does nothing inside OR IGNORE) once the counter's row exists.
    const store = new TaskStore({ dbPath });
    store.upsert(task("a"));
    store.insertJob(job("job-0000000a"));
    const raw = openRawDb(dbPath);
    const moved = (sql: string): number => delta(store, () => raw.exec(sql));
    const row = (id: string) => `('${id}', 'queued', '2026-11-02T00:00:00.000Z', 'FR')`;
    expect(moved(`INSERT INTO tasks (task_id, status, enqueued_at, region) VALUES ${row("a")} ON CONFLICT(task_id) DO UPDATE SET status = excluded.status`)).toBe(1);
    expect(moved(`INSERT INTO tasks (task_id, status, enqueued_at, region) VALUES ${row("b")} ON CONFLICT(task_id) DO UPDATE SET status = excluded.status`)).toBe(1);
    expect(moved(`INSERT INTO tasks (task_id, status, enqueued_at, region) VALUES ${row("a")} ON CONFLICT(task_id) DO NOTHING`)).toBe(0);
    expect(moved(`INSERT OR IGNORE INTO tasks (task_id, status, enqueued_at, region) VALUES ${row("a")}`)).toBe(0);
    expect(moved(`INSERT OR IGNORE INTO tasks (task_id, status, enqueued_at, region) VALUES ${row("c")}`)).toBe(1);
    expect(moved(`INSERT OR REPLACE INTO tasks (task_id, status, enqueued_at, region) VALUES ${row("c")}`)).toBe(1);
    expect(moved(`UPDATE OR REPLACE tasks SET title = 't' WHERE task_id = 'c'`)).toBe(1);
    expect(moved(`UPDATE OR IGNORE tasks SET title = 'u' WHERE task_id IN ('a', 'b')`)).toBe(2);
    expect(moved(`INSERT OR ROLLBACK INTO task_events (task_id, at, kind, actor, details) VALUES ('a', 'x', 'progress', 'tick', '{}')`)).toBe(1);
    expect(moved(`INSERT OR FAIL INTO jobs (job_id, title, status, cadence, time_zone, runner, template_json, caps_json, created_at, updated_at) VALUES ('job-b', 't', 'active', 'daily', 'UTC', 'prompt', '{}', '{}', 'x', 'x')`)).toBe(1);
    expect(moved(`INSERT OR ABORT INTO jobs (job_id, title, status, cadence, time_zone, runner, template_json, caps_json, created_at, updated_at) VALUES ('job-c', 't', 'active', 'daily', 'UTC', 'prompt', '{}', '{}', 'x', 'x') ON CONFLICT(job_id) DO UPDATE SET title = excluded.title`)).toBe(1);
    raw.close();
    // Through the store too: its upsert of an existing row is an `ON CONFLICT DO UPDATE`.
    expect(delta(store, () => store.upsert(task("a", { status: "scheduled" }), { kind: "rescheduled", actor: "tick" }))).toBe(2);
    store.close();
  });

  it("reads, meta writes, other tables, a write that matches no row and a rolled-back write do not move it", () => {
    const store = new TaskStore({ dbPath });
    store.upsert(task("a", { status: "completed", completedAt: "2026-11-02T01:00:00.000Z", bodyJson: '{"provider":"openai"}' }));
    store.insertJob(job("job-0000000a"));
    const before = store.ledgerChangeCount();
    store.list();
    store.get("a");
    store.countByStatus();
    store.listJobs();
    store.listTaskEvents("a");
    store.taskFingerprints();
    store.pendingProviderCounts();
    store.countUnread();
    store.listUnreadForSession("s");
    store.newestCutoff(["completed"], 1);
    store.setMeta("last_tick_at", "2026-11-02T00:00:00.000Z");
    store.setMetaIf("lock", undefined, "1");
    store.deleteMeta("lock");
    store.startSessionNotices(new Date("2026-11-02T00:00:00.000Z"));
    store.insertChannel({ id: "ch-1", kind: "telegram", enabled: true, events: ["completed"], config: {}, createdAt: "2026-11-02T00:00:00.000Z" } as never);
    store.removeChannel("ch-1");
    const raw = openRawDb(dbPath);
    raw.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('channels_heartbeat', 'x')`);
    raw.exec(`UPDATE tasks SET title = 'x' WHERE 0`);
    raw.exec(`DELETE FROM jobs WHERE job_id = 'none'`);
    raw.exec(`INSERT INTO carbon_budget_alerts (window_kind, window_start, threshold_g, actual_g, alerted_at) VALUES ('daily', 'x', 1, 2, 'x')`);
    raw.exec(`BEGIN; UPDATE tasks SET title = 'gone'; ROLLBACK;`);
    raw.close();
    expect(store.ledgerChangeCount()).toBe(before);
    store.close();
  });

  it("each trigger is the one that counts its write: without it, that write does not move the counter", () => {
    const writes: Record<string, string> = {
      ledger_change_count_tasks_insert: `INSERT INTO tasks (task_id, status, enqueued_at, region) VALUES ('m', 'queued', 'x', 'FR')`,
      ledger_change_count_tasks_update: `UPDATE tasks SET title = 'm' WHERE task_id = 'a'`,
      ledger_change_count_tasks_delete: `DELETE FROM tasks WHERE task_id = 'z'`,
      ledger_change_count_task_events_insert: `INSERT INTO task_events (task_id, at, kind, actor, details) VALUES ('a', 'x', 'progress', 'tick', '{}')`,
      ledger_change_count_task_events_update: `UPDATE task_events SET actor = 'cli' WHERE task_id = 'a'`,
      ledger_change_count_task_events_delete: `DELETE FROM task_events WHERE task_id = 'a'`,
      ledger_change_count_jobs_insert: `INSERT INTO jobs (job_id, title, status, cadence, time_zone, runner, template_json, caps_json, created_at, updated_at) VALUES ('job-m', 't', 'active', 'daily', 'UTC', 'prompt', '{}', '{}', 'x', 'x')`,
      ledger_change_count_jobs_update: `UPDATE jobs SET title = 'm'`,
      ledger_change_count_jobs_delete: `DELETE FROM jobs`,
    };
    expect(Object.keys(writes).sort()).toEqual([...TRIGGERS].sort());
    for (const [trigger, sql] of Object.entries(writes)) {
      rmSync(dbPath, { force: true });
      const store = new TaskStore({ dbPath });
      store.upsert(task("a"), { kind: "created", actor: "cli" });
      store.upsert(task("z"));
      store.insertJob(job("job-0000000a"));
      store.close();
      const raw = openRawDb(dbPath);
      const count = () => Number(raw.prepare(`SELECT value FROM meta WHERE key = ?`).get(KEY)?.value ?? 0);
      const start = count();
      raw.exec(`DROP TRIGGER ${trigger}`);
      raw.exec(sql);
      // A task delete still deletes its events through the retention trigger, which their own trigger counts.
      expect(count() - start, trigger).toBe(0);
      raw.close();
    }
  });
});

describe("writers that do not know the counter", () => {
  it("see the change counts and row ids they saw before: the triggers' own writes are not counted", () => {
    seedLedger(dbPath, "0.30.0");
    new TaskStore({ dbPath }).close();
    const raw = openRawDb(dbPath);
    // An older version's open, then its writes, statement by statement.
    raw.exec(fixtureDdl("0.29.1", true));
    const insertTask = raw.prepare(`INSERT INTO tasks (task_id, status, enqueued_at, region) VALUES (?, 'scheduled', '2026-11-02T00:00:00.000Z', 'FR')`);
    expect(Number(insertTask.run("old-1").changes)).toBe(1);
    const insertEvent = raw.prepare(`INSERT INTO task_events (task_id, at, kind, actor, details) VALUES (?, 'x', 'created', 'cli', '{}')`);
    const ev = insertEvent.run("old-1");
    expect(Number(ev.changes)).toBe(1);
    const maxId = Number(raw.prepare(`SELECT MAX(id) AS id FROM task_events`).get()!.id);
    expect(Number(ev.lastInsertRowid)).toBe(maxId);
    // The compare-and-set shapes an older store relies on: changes is 1 for the winner, 0 for the loser.
    const cas = raw.prepare(`UPDATE tasks SET status = 'running' WHERE task_id = ? AND status IN ('queued', 'scheduled')`);
    expect(Number(cas.run("old-1").changes)).toBe(1);
    expect(Number(cas.run("old-1").changes)).toBe(0);
    const job = raw.prepare(`UPDATE jobs SET revision = revision + 1 WHERE job_id = ? AND revision = ?`);
    expect(Number(job.run("job-0000000a", 1).changes)).toBe(1);
    expect(Number(job.run("job-0000000a", 1).changes)).toBe(0);
    expect(Number(raw.prepare(`UPDATE tasks SET read_at = 'x' WHERE status = 'completed' AND read_at IS NULL`).run().changes)).toBe(5);
    raw.close();
    expect(counterOf(dbPath)).toBe(1 + 1 + 1 + 1 + 5);
    const store = new TaskStore({ dbPath });
    expect(store.get("old-1")!.status).toBe("running");
    expect(store.list()).toHaveLength(51);
    store.close();
  });
});

/** A child process that makes `n` single-row commits to `path`, each its own transaction. */
function writer(path: string, prefix: string, n: number): Promise<void> {
  const script = `
    const { createRequire } = require("node:module");
    const req = createRequire(process.argv[1]);
    let db;
    try { db = new (req("node:sqlite").DatabaseSync)(process.argv[2]); } catch { db = new (req("better-sqlite3"))(process.argv[2]); }
    db.exec("PRAGMA busy_timeout = 10000");
    const ins = db.prepare("INSERT INTO task_events (task_id, at, kind, actor, details) VALUES (?, 'x', 'progress', 'tick', '{}')");
    const upd = db.prepare("UPDATE tasks SET title = ? WHERE task_id = 'shared'");
    for (let i = 0; i < Number(process.argv[4]); i++) {
      db.exec("BEGIN IMMEDIATE");
      if (i % 2) ins.run(process.argv[3] + i); else upd.run(process.argv[3] + i);
      db.exec("COMMIT");
    }
    db.close();
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script, join(HERE, "../package.json"), path, prefix, String(n)], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`writer ${prefix} exited ${code}: ${err}`))));
  });
}

describe("two processes writing at once", () => {
  it("lose no increment", async () => {
    const store = new TaskStore({ dbPath });
    store.upsert(task("shared"));
    const start = store.ledgerChangeCount();
    store.close();
    const n = 300;
    await Promise.all([writer(dbPath, "p1-", n), writer(dbPath, "p2-", n)]);
    expect(counterOf(dbPath)).toBe(start + 2 * n);
  }, 60_000);
});
