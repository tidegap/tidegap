/**
 * The batch 46 read indexes: created on open of a ledger made by 0.29.1,
 * idempotent, rows untouched, and used by the hot statements (the plan of
 * each must name its index, so a later schema change cannot fall back to a
 * full scan unnoticed).
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { TaskStore } from "../src/index.js";
import type { TaskRecord, TaskStatus } from "../src/index.js";
import { getTaskTimes, listJobRuns, listTaskTimes } from "../src/storage/view-reads.js";

interface RawStatement {
  all(...a: unknown[]): Array<Record<string, unknown>>;
  get(...a: unknown[]): Record<string, unknown> | undefined;
  run(...a: unknown[]): unknown;
}
interface RawDb {
  exec(sql: string): void;
  prepare(sql: string): RawStatement;
  close(): void;
}

/** A raw handle with TaskStore's backend order: node:sqlite, else better-sqlite3 (CI's Node 20). */
function openRawDb(path: string): RawDb {
  const req = createRequire(import.meta.url);
  try {
    const { DatabaseSync } = req("node:sqlite") as { DatabaseSync: new (p: string) => RawDb };
    return new DatabaseSync(path);
  } catch {
    const Database = req("better-sqlite3") as new (p: string) => RawDb;
    return new Database(path);
  }
}

/** The DDL of a ledger created by 0.29.1 (`.schema`), shared with the perf harness. */
const SCHEMA_0_29_1 = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../../../scripts/perf/fixtures/schema-0.29.1.sql"),
  "utf8",
);

/**
 * The fixture's statements in an order that applies (sqlite_master lists
 * the trigger before its table): tables, then indexes, then the trigger.
 */
function ddl0291(ifNotExists = false): string {
  const rank = (stmt: string) => ["TABLE", "INDEX", "TRIGGER"].findIndex((k) => stmt.startsWith(`CREATE ${k} `));
  return SCHEMA_0_29_1.split(/;\n(?=CREATE |$)/)
    .map((stmt) => stmt.replace(/^(--[^\n]*\n)+/, "").trim())
    .filter((stmt) => stmt.startsWith("CREATE "))
    .sort((a, b) => rank(a) - rank(b))
    .map((stmt) => (ifNotExists ? stmt.replace(/^CREATE (TABLE|INDEX|TRIGGER) /, "CREATE $1 IF NOT EXISTS ") : stmt))
    .map((stmt) => `${stmt};`)
    .join("\n");
}

const NEW_INDEXES = {
  tasks_status_enqueued_idx: ["status", "enqueued_at"],
  tasks_status_read_idx: ["status", "read_at"],
  tasks_status_completed_idx: ["status", "completed_at"],
  tasks_job_status_idx: ["job_id", "status"],
  tasks_job_completed_idx: ["job_id", "completed_at", "task_id"],
};

const STATUSES: TaskStatus[] = ["queued", "scheduled", "running", "submitted", "completed", "failed", "cancelled"];

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-indexes-"));
  dbPath = join(dir, "queue.db");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A 0.29.1 ledger with 50 tasks (every status, some job runs) and 2 events each. */
function seed0291(path: string): void {
  const raw = openRawDb(path);
  raw.exec(ddl0291());
  const insert = raw.prepare(
    `INSERT INTO tasks (task_id, status, enqueued_at, completed_at, region, result_json, read_at, job_id, origin_session_id, body_json)
     VALUES (?, ?, ?, ?, 'FR', ?, ?, ?, ?, '{"type":"provider_call"}')`,
  );
  const event = raw.prepare(`INSERT INTO task_events (task_id, at, kind, actor, details) VALUES (?, ?, ?, 'tick', '{}')`);
  for (let i = 0; i < 50; i++) {
    const id = `t${String(i).padStart(3, "0")}`;
    const status = STATUSES[i % STATUSES.length]!;
    const finished = status === "completed" || status === "failed" || status === "cancelled";
    const at = new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString();
    insert.run(
      id,
      status,
      at,
      finished ? at : null,
      finished ? `{"text":"result ${i}"}` : null,
      finished && i % 3 === 0 ? at : null,
      i % 5 === 0 ? "job-0000000a" : null,
      i % 2 === 0 ? "sess-aaaa1111" : null,
    );
    event.run(id, at, "queued");
    event.run(id, at, "dispatched");
  }
  raw.close();
}

function snapshot(path: string): { tasks: string; events: string; schemaRows: number } {
  const raw = openRawDb(path);
  try {
    return {
      // A NULL `title_source` (the column a migration adds) reads as a row without it.
      tasks: JSON.stringify(
        raw
          .prepare(`SELECT * FROM tasks ORDER BY task_id`)
          .all()
          .map(({ title_source, ...row }) => (title_source === null ? row : { ...row, title_source })),
      ),
      events: JSON.stringify(raw.prepare(`SELECT * FROM task_events ORDER BY id`).all()),
      schemaRows: (raw.prepare(`SELECT COUNT(*) AS n FROM sqlite_master`).get()!.n as number),
    };
  } finally {
    raw.close();
  }
}

function indexColumns(path: string, name: string): string[] {
  const raw = openRawDb(path);
  try {
    return raw.prepare(`SELECT name FROM pragma_index_info(?) ORDER BY seqno`).all(name).map((r) => r.name as string);
  } finally {
    raw.close();
  }
}

describe("read indexes on a 0.29.1 ledger", () => {
  it("are created on open with the planned columns; rows and events stay unchanged; a reopen is a no-op", () => {
    seed0291(dbPath);
    const before = snapshot(dbPath);
    for (const name of Object.keys(NEW_INDEXES)) expect(indexColumns(dbPath, name)).toEqual([]);

    new TaskStore({ dbPath }).close();
    const migrated = snapshot(dbPath);
    for (const [name, cols] of Object.entries(NEW_INDEXES)) expect(indexColumns(dbPath, name)).toEqual(cols);
    expect(migrated.tasks).toBe(before.tasks);
    expect(migrated.events).toBe(before.events);
    // The five indexes and the change counter's nine triggers.
    expect(migrated.schemaRows).toBe(before.schemaRows + 5 + 9);

    new TaskStore({ dbPath }).close();
    expect(snapshot(dbPath)).toEqual(migrated);
  });

  it("the 0.29.1 DDL, as its own open runs it (IF NOT EXISTS), still applies to the migrated file", () => {
    seed0291(dbPath);
    new TaskStore({ dbPath }).close();
    const migrated = snapshot(dbPath);
    const raw = openRawDb(dbPath);
    raw.exec(ddl0291(true));
    raw.close();
    expect(snapshot(dbPath)).toEqual(migrated);
  });

  it("two stores open the same 0.29.1 file one after the other; both read every row", () => {
    seed0291(dbPath);
    const a = new TaskStore({ dbPath });
    const b = new TaskStore({ dbPath });
    expect(a.list()).toHaveLength(50);
    expect(b.list()).toHaveLength(50);
    a.close();
    b.close();
  });

  it("a ledger the Python core migrated opens and writes here (its statements read from its source)", () => {
    const python = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../../core-py/src/tidegap/scheduler.py"),
      "utf8",
    ).replace(/"\s*\n\s*"/g, "");
    const statements = [...python.matchAll(/CREATE INDEX IF NOT EXISTS (tasks_\w+_idx) ON tasks\(([^)]*)\)/g)].filter(
      (m) => m[1]! in NEW_INDEXES,
    );
    expect(statements.map((m) => [m[1], m[2]!.split(",").map((c) => c.trim())])).toEqual(Object.entries(NEW_INDEXES));
    seed0291(dbPath);
    const raw = openRawDb(dbPath);
    for (const m of statements) raw.exec(m[0]);
    raw.close();
    const store = new TaskStore({ dbPath });
    store.upsert({ taskId: "ts-1", status: "completed", enqueuedAt: "2026-11-02T00:00:00.000Z", completedAt: "2026-11-02T00:01:00.000Z", region: "FR" });
    expect(store.list()).toHaveLength(51);
    expect(store.list({ status: "completed", completedSince: "2026-11-02T00:00:00.000Z" }).map((r) => r.taskId)).toEqual(["ts-1"]);
    store.close();
  });

  it("a fresh ledger gets the same five indexes", () => {
    new TaskStore({ dbPath }).close();
    for (const [name, cols] of Object.entries(NEW_INDEXES)) expect(indexColumns(dbPath, name)).toEqual(cols);
  });
});

/** A store whose statements are recorded, so their plans can be explained. */
function recordingStore(path: string): { store: TaskStore; sql: string[]; explain(sql: string): string } {
  const db = openRawDb(path);
  const sql: string[] = [];
  const prepare = db.prepare.bind(db);
  db.prepare = (text: string) => {
    sql.push(text);
    return prepare(text);
  };
  const store = new TaskStore({ dbPath: path, db: db as never });
  return {
    store,
    sql,
    explain: (text) =>
      prepare(`EXPLAIN QUERY PLAN ${text}`)
        .all(...nullParams(text))
        .map((r) => r.detail as string)
        .join("; "),
  };
}

/** NULL for every parameter of `text`: better-sqlite3 refuses to explain a statement with unbound ones. */
function nullParams(text: string): unknown[] {
  const named = Object.fromEntries([...text.matchAll(/[@:$]([A-Za-z_]\w*)/g)].map((m) => [m[1], null]));
  const positional = (text.match(/\?/g) ?? []).map(() => null);
  return Object.keys(named).length > 0 ? [named, ...positional] : positional;
}

function occurrence(taskId: string, status: TaskStatus): TaskRecord<unknown> {
  return {
    taskId,
    status,
    enqueuedAt: "2026-11-01T00:00:00.000Z",
    region: "FR",
    jobId: "job-0000000a",
    bodyJson: JSON.stringify({ type: "provider_call", provider: "anthropic", model: "m", prompt: "p" }),
  };
}

describe("hot statements use the read indexes", () => {
  /** The plan of the one recorded statement that `match` picks out. */
  function planOf(rec: ReturnType<typeof recordingStore>, run: () => void, match: RegExp): string {
    rec.sql.length = 0;
    run();
    const hits = rec.sql.filter((s) => match.test(s));
    expect(hits.length).toBeGreaterThan(0);
    return rec.explain(hits[0]!);
  }

  it("unread, session notices, finished since, due result files, live job runs and the claim CAS", () => {
    const rec = recordingStore(dbPath);
    const { store } = rec;
    const LIVE: TaskStatus[] = ["queued", "scheduled", "running", "submitted"];
    const cases: Array<[string, () => void, RegExp, string]> = [
      ["unread", () => store.list({ unread: true }), /read_at IS NULL/, "tasks_status_read_idx"],
      ["notices, all sessions", () => store.listSessionNotices(), /FROM tasks t/, "tasks_status_completed_idx"],
      ["notices, one session", () => store.listSessionNotices({ sessionId: "s" }), /FROM tasks t/, "tasks_session_notice_idx"],
      [
        "finished since",
        () => store.list({ status: "completed", completedSince: "2026-11-01T00:00:00.000Z" }),
        /completed_at >= \?/,
        "tasks_status_completed_idx",
      ],
      [
        "due result files, bounded",
        () => store.listResultFilesDue({ completedSince: "2026-11-01T00:00:00.000Z" }),
        /json_type/,
        "tasks_status_completed_idx",
      ],
      ["live job runs", () => store.list({ jobId: "job-0000000a", status: LIVE }), /job_id = \?/, "tasks_job_status_idx"],
      ["claim CAS", () => store.claimScheduled("x"), /^UPDATE tasks/, "tasks_job_status_idx"],
      ["one status, oldest first", () => store.list({ status: "scheduled" }), /^SELECT \* FROM tasks WHERE status = \?/, "tasks_status_enqueued_idx"],
      [
        "one status, newest first",
        () => store.list({ status: "completed", newestFirst: true, limit: 20 }),
        /^SELECT \* FROM tasks WHERE status = \?/,
        "tasks_status_enqueued_idx",
      ],
      ["newest cutoff", () => store.newestCutoff(["completed"], 20), /^SELECT enqueued_at FROM tasks/, "tasks_status_enqueued_idx"],
      ["the summary's planned times", () => listTaskTimes(store, { status: "scheduled", planned: true }), /^SELECT task_id, status, scheduled_for/, "tasks_status_enqueued_idx"],
      [
        "the summary's finished times",
        () => listTaskTimes(store, { status: "completed", completedSince: "2026-11-01T00:00:00.000Z" }),
        /^SELECT task_id, status, scheduled_for/,
        "tasks_status_completed_idx",
      ],
      ["times by id", () => getTaskTimes(store, ["t001", "t002"]), /^SELECT task_id, status, scheduled_for/, "sqlite_autoindex_tasks_1"],
      ["a job's newest runs", () => listJobRuns(store, "job-0000000a", { limit: 20 }), /ORDER BY completed_at DESC/, "tasks_job_completed_idx"],
      [
        "a job's older runs",
        () => listJobRuns(store, "job-0000000a", { before: { at: "2026-11-01T00:30:00.000Z", id: "t030" }, limit: 20 }),
        /ORDER BY completed_at DESC/,
        "tasks_job_completed_idx",
      ],
    ];
    for (const [label, run, match, index] of cases) {
      const plan = planOf(rec, run, match);
      expect(plan, label).toContain(index);
      expect(plan, label).not.toMatch(/\bSCAN (tasks|t)\b(?! USING COVERING)/);
      // The (status, enqueued_at) index gives the order: no sort of the status set.
      if (index === "tasks_status_enqueued_idx" || index === "tasks_job_completed_idx") expect(plan, label).not.toContain("TEMP B-TREE");
    }
    store.close();
  });

  it("the claim CAS still refuses a second run of a job while one is running or submitted", () => {
    const store = new TaskStore({ dbPath });
    for (const busy of ["running", "submitted"] as const) {
      store.upsert(occurrence("job-0000000a~1", busy));
      store.upsert(occurrence("job-0000000a~2", "scheduled"));
      expect(store.claimScheduled("job-0000000a~2")).toBe(false);
      expect(store.get("job-0000000a~2")!.status).toBe("scheduled");
      expect(store.transitionIf({ ...occurrence("job-0000000a~1", "completed"), completedAt: "2026-11-01T01:00:00.000Z" }, [busy])).toBe(true);
      expect(store.claimScheduled("job-0000000a~2")).toBe(true);
      expect(store.get("job-0000000a~2")!.status).toBe("running");
      store.transitionIf({ ...occurrence("job-0000000a~2", "completed"), completedAt: "2026-11-01T02:00:00.000Z" }, ["running"]);
    }
    store.close();
  });
});
