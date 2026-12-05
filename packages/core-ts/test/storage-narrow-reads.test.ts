/**
 * The narrow store reads that the page server, the tick, the hooks and the
 * MCP server will use in place of a full read: each one equals the full read
 * plus the JavaScript its callers run today, on ledgers with odd values in
 * every column it reads (null, empty, unknown), ties on enqueue time, bodies
 * that are not JSON or not the expected shape, and job runs with and without
 * a session notice.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { pendingProvidersFromStore, TaskStore } from "../src/index.js";
import type { TaskListFilter, TaskStatus } from "../src/index.js";

interface RawDb {
  exec(sql: string): void;
  prepare(sql: string): { run(...a: unknown[]): unknown };
  close(): void;
}

const requireFn = createRequire(import.meta.url);

function openRawDb(path: string): RawDb {
  try {
    const { DatabaseSync } = requireFn("node:sqlite") as { DatabaseSync: new (p: string) => RawDb };
    return new DatabaseSync(path);
  } catch {
    const Database = requireFn("better-sqlite3") as new (p: string) => RawDb;
    return new Database(path);
  }
}

const STATUSES: TaskStatus[] = ["queued", "scheduled", "running", "submitted", "completed", "failed", "cancelled"];
const FINISHED: TaskStatus[] = ["completed", "failed", "cancelled"];

/** Bodies as a writer may have left them: what `pendingProvidersFromStore` parses. */
const BODIES: Array<string | null> = [
  '{"type":"provider_call","provider":"anthropic","model":"m"}',
  '{"provider":"openai"}',
  " \n{\"provider\":\"gemini\"} ",
  "not json",
  "",
  null,
  '{"provider":5}',
  '{"provider":null}',
  "[1,2]",
  '"anthropic"',
  "null",
  '{"provider":"command","summarize":{"provider":"openai"}}',
  '{"provider":"command"}',
  '{"provider":"command","summarize":{"provider":7}}',
  '{"provider":"command","summarize":"anthropic"}',
  '{"provider":"command","summarize":[{"provider":"x"}]}',
  '{"provider":"ollama","summarize":{"provider":"anthropic"}}',
  '{"provider":""}',
  '{"provider":"anthr\\u006fpic"}',
  '{"nested":{"provider":"anthropic"}}',
];

/** Values a fingerprint column may hold. */
const ODD = [null, "", "2026-11-05T10:00:00.000Z", "2026-11-05T10:00:00Z", " "];
const REPEATS = [null, "", "daily", "weekly", "none", "quota_reset", "bogus", "DAILY"];

/** Enqueue times with many ties (and two writers' renderings of one instant). */
const enqueuedAt = (i: number) =>
  i % 9 === 8 ? "2026-11-01T00:03:00Z" : new Date(Date.UTC(2026, 10, 1, 0, Math.floor(i / 3))).toISOString();

/**
 * A mixed ledger of `n` tasks written with raw SQL (so every odd value
 * lands as written), plus session notice events for some job runs.
 */
function seedMixed(path: string, n: number): void {
  new TaskStore({ dbPath: path }).close();
  const raw = openRawDb(path);
  const insert = raw.prepare(
    `INSERT INTO tasks (task_id, status, enqueued_at, completed_at, region, scheduled_for, deadline, read_at, repeat, body_json, origin_session_id, job_id, receipt_json, result_json)
     VALUES (?, ?, ?, ?, 'FR', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const event = raw.prepare(`INSERT INTO task_events (task_id, at, kind, actor, details) VALUES (?, 'x', ?, 'tick', ?)`);
  raw.exec("BEGIN");
  for (let i = 0; i < n; i++) {
    const id = `t${String(i).padStart(4, "0")}`;
    const status = STATUSES[(i * 5) % STATUSES.length]!;
    const finished = FINISHED.includes(status);
    // A finished row usually has a completion time; some (hand-edited) have none or an empty one.
    const completedAt = !finished || i % 11 === 0 ? null : i % 13 === 0 ? "" : `2026-11-02T0${i % 10}:00:00.000Z`;
    const session = i % 4 === 0 ? "sess-a" : i % 4 === 1 ? "sess-b" : i % 4 === 2 ? null : "";
    const jobId = i % 3 === 0 ? `job-${String(i % 4).padStart(8, "0")}` : null;
    insert.run(
      id,
      status,
      enqueuedAt(i),
      completedAt,
      ODD[i % ODD.length],
      ODD[(i + 1) % ODD.length],
      // read_at: unread (null) for most finished rows, empty or set for others.
      i % 7 === 0 ? "" : i % 5 === 0 ? "2026-11-03T00:00:00.000Z" : null,
      REPEATS[i % REPEATS.length],
      BODIES[i % BODIES.length],
      session,
      jobId,
      finished ? `{"taskId":"${id}","region":"FR"}` : null,
      finished ? `{"text":"result ${i}"}` : null,
    );
    if (jobId) {
      const details = (reasons: unknown, at: string | null) => JSON.stringify({ completed_at: at, reasons });
      switch (i % 5) {
        case 0:
          event.run(id, "session_notice", details(["failed"], completedAt));
          break;
        case 1:
          event.run(id, "session_notice", details(["unknown-reason"], completedAt));
          break;
        case 2:
          // Valid, then a newer one that is not: the newest decides.
          event.run(id, "session_notice", details(["matched"], completedAt));
          event.run(id, "session_notice", details("matched", completedAt));
          break;
        case 3:
          event.run(id, "session_notice", details(["ended"], "2020-01-01T00:00:00.000Z"));
          break;
        default:
          event.run(id, "result_file", "{}");
      }
    }
  }
  if (n > 0) {
    // A job run with an empty completion time and a notice that names the same
    // empty time: the hook does not count it as a notice.
    insert.run("edge-empty", "completed", enqueuedAt(0), "", null, null, null, null, null, "sess-a", "job-00000000", null, null);
    event.run("edge-empty", "session_notice", JSON.stringify({ completed_at: "", reasons: ["failed"] }));
    // An empty job id is no job for the hook: named without a notice.
    insert.run("edge-empty-job", "failed", enqueuedAt(1), "2026-11-02T00:00:00.000Z", null, null, null, null, null, "sess-a", "", null, null);
  }
  raw.exec("COMMIT");
  raw.close();
}

/** The change feed's fingerprints, as `packages/cli/src/ui/events.ts` builds them from `list()`. */
function feedFingerprints(store: TaskStore): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of store.list()) {
    out.set(r.taskId, `${r.status}|${r.readAt ?? ""}|${r.scheduledFor ?? ""}|${r.deadline ?? ""}|${r.repeat ?? ""}`);
  }
  return out;
}

/** The session-start hook's own rows, as `tidegap queue list --unread --hook` picks them from the full unread list. */
function hookRows(store: TaskStore, session: string) {
  return store
    .list({ unread: true })
    .filter((r) => r.originSessionId === session && (!r.jobId || store.sessionNoticeOf(r) !== undefined));
}

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-narrow-"));
  dbPath = join(dir, "queue.db");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

for (const n of [0, 1, 7, 240]) {
  describe(`narrow reads on a mixed ledger of ${n} tasks`, () => {
    let store: TaskStore;
    beforeEach(() => {
      seedMixed(dbPath, n);
      store = new TaskStore({ dbPath });
    });
    afterEach(() => store.close());

    it("ledgerChangeCount: the counter the seed's writes moved", () => {
      // Every task row and every event row the seed inserted counts once.
      const raw = openRawDb(dbPath) as unknown as { prepare(s: string): { get(): Record<string, unknown> } };
      const rows = raw.prepare(`SELECT (SELECT COUNT(*) FROM tasks) + (SELECT COUNT(*) FROM task_events) AS n`).get();
      (raw as unknown as RawDb).close();
      expect(store.ledgerChangeCount()).toBe(Number(rows.n));
    });

    it("taskFingerprints equals the change feed's fingerprints of every row", () => {
      const narrow = store.taskFingerprints();
      expect([...narrow.entries()]).toEqual([...feedFingerprints(store).entries()]);
    });

    it("pendingProviderCounts equals pendingProvidersFromStore, keys in the same order", () => {
      expect(Object.entries(store.pendingProviderCounts())).toEqual(Object.entries(pendingProvidersFromStore(store)));
    });

    it("countUnread equals the length of the unread list, for every filter shape", () => {
      const filters: TaskListFilter[] = [
        {},
        { originSessionId: "sess-a" },
        { originSessionId: "" },
        { status: "completed" },
        { status: ["failed", "cancelled"] },
        { jobId: "job-00000000" },
        { completedSince: "2026-11-02T05:00:00.000Z" },
        { newestFirst: true, limit: 2 },
      ];
      for (const f of filters) expect(store.countUnread(f), JSON.stringify(f)).toBe(store.list({ ...f, unread: true, newestFirst: undefined, limit: undefined }).length);
    });

    it("listUnreadForSession equals the hook's own rows, whole records, in order, at any limit", () => {
      for (const session of ["sess-a", "sess-b", "", "sess-none"]) {
        const full = hookRows(store, session);
        expect(store.listUnreadForSession(session), session).toEqual(full);
        for (const limit of [0, 1, 3, 10, 1000]) expect(store.listUnreadForSession(session, limit)).toEqual(full.slice(0, limit));
      }
    });

    it("countUnread and listUnreadForSession write nothing: no read mark, no counter move", () => {
      const before = { count: store.ledgerChangeCount(), rows: store.list() };
      store.countUnread();
      for (const session of ["sess-a", "sess-b", ""]) store.listUnreadForSession(session);
      expect(store.ledgerChangeCount()).toBe(before.count);
      expect(store.list()).toEqual(before.rows);
    });

    it("newestCutoff is the enqueue time of the n-th newest row; reading from it returns those rows plus ties", () => {
      const sets: TaskStatus[][] = [["completed"], FINISHED, ["queued", "scheduled"], STATUSES, []];
      for (const statuses of sets) {
        for (const k of [0, 1, 2, 3, 5, 20, 10_000]) {
          const newest = store.list({ status: statuses, newestFirst: true, limit: Math.max(k, 0) });
          const want = k >= 1 && statuses.length > 0 && newest.length === k ? newest[k - 1]!.enqueuedAt : undefined;
          const cutoff = store.newestCutoff(statuses, k);
          expect(cutoff, `${statuses.join(",")} ${k}`).toBe(want);
          if (cutoff === undefined) continue;
          const from = store.list({ status: statuses, enqueuedSince: cutoff });
          expect(from).toEqual(store.list({ status: statuses }).filter((r) => r.enqueuedAt >= cutoff));
          const ids = new Set(from.map((r) => r.taskId));
          for (const r of newest) expect(ids.has(r.taskId)).toBe(true);
        }
      }
    });

    it("newestCutoff with a filter: the n-th newest of the rows the same filter lists", () => {
      const filters = [{ unread: true }, { deadlineKind: "absolute" as const }, { seriesId: "none" }, { originSessionId: "sess-a", unread: true }];
      for (const filter of filters) {
        for (const statuses of [["completed"], FINISHED, STATUSES] as TaskStatus[][]) {
          for (const k of [1, 2, 5, 20]) {
            const newest = store.list({ ...filter, status: statuses, newestFirst: true, limit: k });
            const want = newest.length === k ? newest[k - 1]!.enqueuedAt : undefined;
            const cutoff = store.newestCutoff(statuses, k, filter);
            expect(cutoff, `${JSON.stringify(filter)} ${statuses.join(",")} ${k}`).toBe(want);
            if (cutoff === undefined) continue;
            const ids = new Set(store.list({ ...filter, status: statuses, enqueuedSince: cutoff }).map((r) => r.taskId));
            for (const r of newest) expect(ids.has(r.taskId)).toBe(true);
          }
        }
      }
    });
  });
}

describe("narrow reads read less", () => {
  it("taskFingerprints reads six columns; listUnreadForSession reads only that session's rows", () => {
    seedMixed(dbPath, 240);
    type Stmt = { all(...a: unknown[]): Array<Record<string, unknown>>; get(...a: unknown[]): unknown; run(...a: unknown[]): unknown };
    const db = openRawDb(dbPath) as unknown as { prepare(sql: string): Stmt; close(): void };
    const seen: Array<{ sql: string; rows: Array<Record<string, unknown>> }> = [];
    const prepare = db.prepare.bind(db);
    db.prepare = (sql: string): Stmt => {
      const stmt = prepare(sql);
      return {
        all: (...a) => {
          const rows = stmt.all(...a);
          seen.push({ sql, rows });
          return rows;
        },
        get: (...a) => stmt.get(...a),
        run: (...a) => stmt.run(...a),
      };
    };
    const store = new TaskStore({ dbPath, db: db as never });
    seen.length = 0;
    store.taskFingerprints();
    expect(Object.keys(seen[0]!.rows[0]!).sort()).toEqual(["deadline", "read_at", "repeat", "scheduled_for", "status", "task_id"]);
    seen.length = 0;
    store.listUnreadForSession("sess-a");
    const sessions = new Set(seen[0]!.rows.map((r) => r.origin_session_id));
    expect([...sessions]).toEqual(["sess-a"]);
    store.close();
  });

  it("each helper's statement reads tasks through an index", () => {
    seedMixed(dbPath, 240);
    type Stmt = { all(...a: unknown[]): Array<Record<string, unknown>> };
    const db = openRawDb(dbPath) as unknown as { prepare(sql: string): Stmt; close(): void };
    const prepare = db.prepare.bind(db);
    const seen: string[] = [];
    db.prepare = (sql: string) => {
      seen.push(sql);
      return prepare(sql);
    };
    const store = new TaskStore({ dbPath, db: db as never });
    /** The plan lines of the one statement `fn` prepares. */
    const planOf = (fn: () => unknown): string[] => {
      seen.length = 0;
      fn();
      expect(seen).toHaveLength(1);
      const sql = seen[0]!;
      const params = Array<null>((sql.match(/\?/g) ?? []).length).fill(null);
      return prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((r) => String(r.detail));
    };
    const noTaskScan = (plan: string[]) => expect(plan.filter((l) => /\bSCAN (tasks|t)\b/.test(l)), plan.join(" / ")).toEqual([]);

    expect(planOf(() => store.ledgerChangeCount())).toEqual([expect.stringMatching(/^SEARCH meta USING INDEX /)]);
    // Every row by design, in index order: no sort.
    expect(planOf(() => store.taskFingerprints())).toEqual(["SCAN tasks USING INDEX tasks_enqueued_idx"]);
    noTaskScan(planOf(() => store.pendingProviderCounts()));
    for (const f of [{}, { originSessionId: "sess-a" }, { status: "completed" as const }]) {
      const plan = planOf(() => store.countUnread(f));
      noTaskScan(plan);
      expect(plan.some((l) => /^SEARCH tasks USING (COVERING )?INDEX /.test(l)), plan.join(" / ")).toBe(true);
    }
    const session = planOf(() => store.listUnreadForSession("sess-a"));
    noTaskScan(session);
    expect(session[0]).toMatch(/^SEARCH t USING INDEX /);
    expect(planOf(() => store.newestCutoff(["completed"], 20))).toEqual([expect.stringMatching(/^SEARCH tasks USING COVERING INDEX tasks_status_enqueued_idx /)]);
    const several = planOf(() => store.newestCutoff(FINISHED, 20));
    expect(several[0]).toMatch(/^SEARCH tasks USING COVERING INDEX tasks_status_enqueued_idx /);
    store.close();
  });
});

/**
 * The tick's narrowed reads (`scheduledBy`, `deadlineAfter`, `unplanned`,
 * `mayWake`, `providerNotIn`): SQL narrows, JavaScript decides. Each filter
 * keeps every row the caller's JavaScript acts on, for every stored time
 * form either core or an older CLI writes, at every boundary, in every zone
 * `Date.parse` may read a time without an offset in.
 */
describe("the tick's narrowed reads keep every row the JavaScript acts on", () => {
  const NOW = Date.parse("2026-11-01T09:07:30.000Z");

  /** `t` written as a writer may have: both cores' forms, an older CLI's, a hand edit's. */
  function forms(t: number): string[] {
    const iso = new Date(t).toISOString();
    const at = (offsetMin: number, ms = true) => {
      const local = new Date(t + offsetMin * 60_000).toISOString().slice(0, ms ? 23 : 19);
      const sign = offsetMin < 0 ? "-" : "+";
      const abs = Math.abs(offsetMin);
      return `${local}${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
    };
    return [
      iso, // Node and the Python core (`_iso_utc`)
      iso.replace(/\.\d{3}Z$/, "Z"), // no milliseconds
      `${iso.slice(0, 23)}456+00:00`, // Python `isoformat()` with microseconds
      at(0), // `+00:00`
      at(330), // +05:30
      at(840, false), // +14:00
      at(-720), // -12:00
      at(-150), // -02:30
      iso.slice(0, 19), // no offset: JavaScript reads it as local time
      iso.slice(0, 16), // no seconds, no offset
      `${iso.slice(0, 10)} ${iso.slice(11, 19)}`, // a space: SQLite reads it, JavaScript too
      iso.toLowerCase(), // lower case: SQLite does not read it
      `${iso} `, // trailing space
      iso.slice(0, 10), // a day
    ];
  }
  const OFFSETS_MS = [-86_400_000 * 2, -86_400_000, -3_600_000, -60_001, -1, 0, 1, 59_000, 61_000, 3_600_000, 13 * 3_600_000, 15 * 3_600_000, 86_400_000 + 1, 2 * 86_400_000];
  const ODD_TIMES = [
    ...[null, "", "not a time", "2026-13-01T00:00:00Z", "2026-02-30T00:00:00Z", "2026-01-01T24:00:00Z", "2460000.5", "now", "+002026-11-01T09:07:30.000Z"],
    // SQLite reads these and `Date.parse` does not (an unreadable time is due,
    // and passes the Batch step's deadline check): far past and far future.
    ...["2000-01-01T", "2099-01-01T", "2099-01-01T24:30:00Z", "2000-01-01T24:30:00Z", "2099-01-01T10:00:00.Z", "2099-01-01T10:00:60Z", "2099-01-01T10:00:00+0000", "2099-01-01T10:00:00ZZ"],
  ];

  function times(center: number): Array<string | null> {
    return [...OFFSETS_MS.flatMap((d) => forms(center + d)), ...ODD_TIMES];
  }

  /** One `scheduled` row per stored time in `column`, plus one in every other status; raw SQL, as any writer. */
  function seedTimes(path: string, column: "scheduled_for" | "deadline", center: number): void {
    const store = new TaskStore({ dbPath: path });
    store.close();
    const raw = openRawDb(path);
    const insert = raw.prepare(
      `INSERT INTO tasks (task_id, status, enqueued_at, region, body_json, ${column}) VALUES (?, ?, ?, 'DE', '{"type":"provider_call","provider":"anthropic"}', ?)`,
    );
    let n = 0;
    for (const value of times(center)) {
      for (const status of ["scheduled", ...STATUSES.filter((s) => s !== "scheduled")].slice(0, n % 5 === 0 ? 7 : 1)) {
        insert.run(`t${String(n++).padStart(4, "0")}`, status, enqueuedAt(n % 9), value);
      }
    }
    raw.close();
  }

  /** Runs `fn` in `zone`, then restores the zone. */
  function inZone<T>(zone: string, fn: () => T): T {
    const saved = process.env.TZ;
    process.env.TZ = zone;
    try {
      return fn();
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  }
  const ZONES = ["UTC", "Pacific/Kiritimati", "Etc/GMT+12", "Asia/Kathmandu", "America/St_Johns", "Europe/Berlin"];

  it("scheduledBy keeps every row the due sweep runs, in ledger order, in every zone", () => {
    const path = join(dir, "due.db");
    seedTimes(path, "scheduled_for", NOW);
    const store = new TaskStore({ dbPath: path });
    try {
      // The due sweep's exact check (Scheduler `isDue`): unparseable counts as due.
      const due = (sf: string | undefined) => !!sf && !(Date.parse(sf) > NOW);
      const bound = new Date(NOW).toISOString();
      const narrow = store.list({ status: "scheduled", scheduledBy: bound });
      for (const zone of ZONES) {
        inZone(zone, () => {
          const full = store.list({ status: "scheduled" }).filter((r) => due(r.scheduledFor));
          expect(narrow.filter((r) => due(r.scheduledFor)).map((r) => r.taskId), zone).toEqual(full.map((r) => r.taskId));
        });
      }
      // It narrows: a strict time two days ahead is gone, one without a zone a day ahead stays.
      const ids = new Set(narrow.map((r) => r.scheduledFor));
      expect(ids.has(new Date(NOW + 2 * 86_400_000).toISOString())).toBe(false);
      expect(ids.has(new Date(NOW + 86_400_000 + 1).toISOString().slice(0, 19))).toBe(true);
      expect(narrow.every((r) => r.status === "scheduled")).toBe(true);
    } finally {
      store.close();
    }
  });

  it("deadlineAfter keeps every row the Batch step takes, in every zone", () => {
    const path = join(dir, "batch.db");
    const bound = NOW + 86_400_000;
    seedTimes(path, "deadline", bound);
    const store = new TaskStore({ dbPath: path });
    try {
      // The Batch step's exact check (Scheduler `isBatchCandidate`): a deadline, more than a day ahead; unparseable passes.
      const far = (d: string | undefined) => !!d && !(new Date(d).getTime() - NOW <= 86_400_000);
      const narrow = store.list({ status: "scheduled", deadlineAfter: new Date(bound).toISOString() });
      for (const zone of ZONES) {
        inZone(zone, () => {
          const full = store.list({ status: "scheduled" }).filter((r) => far(r.deadline));
          expect(narrow.filter((r) => far(r.deadline)).map((r) => r.taskId), zone).toEqual(full.map((r) => r.taskId));
        });
      }
      const kept = new Set(narrow.map((r) => r.deadline));
      expect(kept.has(new Date(bound - 2 * 86_400_000).toISOString())).toBe(false);
      expect(kept.has(new Date(bound - 3_600_000).toISOString().slice(0, 19))).toBe(true);
    } finally {
      store.close();
    }
  });

  it("unplanned keeps every row the re-plan sweep plans", () => {
    const path = join(dir, "replan.db");
    const store = new TaskStore({ dbPath: path });
    store.close();
    const raw = openRawDb(path);
    const insert = raw.prepare(
      `INSERT INTO tasks (task_id, status, enqueued_at, region, body_json, not_before, scheduled_for, deadline, estimated_carbon_g) VALUES (?, ?, ?, 'DE', ?, ?, ?, ?, ?)`,
    );
    let n = 0;
    for (const status of STATUSES)
      for (const body of [null, "", "{}"])
        for (const nb of [null, "", "2026-11-01T10:00:00.000Z"])
          for (const sf of [null, "", "2026-11-01T10:00:00.000Z", "2026-11-01T11:00:00.000Z"])
            for (const dl of [null, "", "2026-11-02T10:00:00.000Z"])
              for (const est of [null, 0, 1.5]) insert.run(`u${n++}`, status, enqueuedAt(n % 7), body, nb, sf, dl, est);
    raw.close();
    const s = new TaskStore({ dbPath: path });
    try {
      // `replanSweep`'s JavaScript filter.
      const plans = (t: ReturnType<TaskStore["list"]>[number]) =>
        t.status === "scheduled" && t.bodyJson !== undefined && t.notBefore !== undefined && t.estimatedCarbonGCo2 === undefined && t.scheduledFor !== t.notBefore && t.deadline !== undefined;
      const full = s.list({ status: "scheduled" }).filter(plans).map((r) => r.taskId);
      const narrow = s.list({ status: "scheduled", unplanned: true });
      expect(narrow.filter(plans).map((r) => r.taskId)).toEqual(full);
      expect(narrow.map((r) => r.taskId)).toEqual(full);
      expect(full.length).toBeGreaterThan(10);
    } finally {
      s.close();
    }
  });

  it("mayWake keeps every open wake task; providerNotIn keeps every row whose provider is not certainly listed", () => {
    const path = join(dir, "wake.db");
    const bodies = [
      ...BODIES,
      '{"provider":"anthropic","handoff":{"wake":true}}',
      '{"provider":"anthropic","handoff":{"wake":false}}',
      '{"provider":"command","jobWake":{"session":"s-1","on":"failures"}}',
      '{"provider":"anthropic","handoff":{"\\u0077ake":true}}',
      '{"provider":"anthropic","handoff":{"WAKE":true}}',
      '{"provider":"anthropic","provider":"gemini"}',
      '{"provider":"anthropic","\\u0070rovider":"gemini"}',
      '{"provider":"anthropic","summarize":{"provider":"gemini"}}',
      '{"type":"provider_call","provider":"openai","prompt":"say \\"provider\\""}',
    ];
    const store = new TaskStore({ dbPath: path });
    store.close();
    const raw = openRawDb(path);
    const insert = raw.prepare(`INSERT INTO tasks (task_id, status, enqueued_at, region, body_json, origin_session_id) VALUES (?, ?, ?, 'DE', ?, ?)`);
    let n = 0;
    for (const status of STATUSES) for (const body of bodies) for (const session of [null, "s-1"]) insert.run(`w${n++}`, status, enqueuedAt(n % 5), body, session);
    raw.close();
    const s = new TaskStore({ dbPath: path });
    try {
      const OPEN: TaskStatus[] = ["queued", "scheduled", "running", "submitted"];
      const wakes = (b: string | undefined) => {
        try {
          const spec = JSON.parse(b ?? "") as { handoff?: { wake?: unknown }; jobWake?: { session?: unknown } };
          return spec?.handoff?.wake === true || typeof spec?.jobWake?.session === "string";
        } catch {
          return false;
        }
      };
      for (const f of [{}, { originSessionId: "s-1" }]) {
        const full = s.list({ ...f, status: OPEN }).filter((r) => wakes(r.bodyJson)).map((r) => r.taskId);
        expect(s.list({ ...f, status: OPEN, mayWake: true }).filter((r) => wakes(r.bodyJson)).map((r) => r.taskId)).toEqual(full);
        expect(full.length).toBeGreaterThan(3);
      }
      // The OpenClaw sweep's `providerOf`.
      const providerOf = (b: string | undefined) => {
        try {
          const spec = JSON.parse(b ?? "") as { type?: unknown; provider?: unknown };
          return spec?.type === "provider_call" ? spec.provider : JSON.parse(b ?? "")?.provider;
        } catch {
          return undefined;
        }
      };
      for (const covered of [["anthropic"], ["anthropic", "openai", "gemini"], ["command"]]) {
        const keep = (r: { bodyJson?: string }) => {
          const p = providerOf(r.bodyJson);
          return typeof p === "string" && !covered.includes(p);
        };
        const full = s.list({ status: "scheduled" }).filter(keep).map((r) => r.taskId);
        const narrow = s.list({ status: "scheduled", providerNotIn: covered });
        expect(narrow.filter(keep).map((r) => r.taskId), covered.join()).toEqual(full);
        expect(narrow.length, covered.join()).toBeLessThan(s.list({ status: "scheduled" }).length);
      }
      expect(s.list({ status: "scheduled", providerNotIn: [] })).toEqual(s.list({ status: "scheduled" }));
    } finally {
      s.close();
    }
  });

  it("each new filter reads tasks through the status index, never a scan", () => {
    seedMixed(dbPath, 120);
    type Stmt = { all(...a: unknown[]): Array<Record<string, unknown>> };
    const db = openRawDb(dbPath) as unknown as { prepare(sql: string): Stmt; close(): void };
    const prepare = db.prepare.bind(db);
    const seen: string[] = [];
    db.prepare = (sql: string) => {
      seen.push(sql);
      return prepare(sql);
    };
    const store = new TaskStore({ dbPath, db: db as never });
    const filters: TaskListFilter[] = [
      { status: "scheduled", scheduledBy: "2026-11-01T09:07:30.000Z" },
      { status: "scheduled", deadlineAfter: "2026-11-02T09:07:30.000Z" },
      { status: "scheduled", unplanned: true },
      { status: ["queued", "scheduled", "running", "submitted"], mayWake: true },
      { status: ["queued", "scheduled", "running", "submitted"], mayWake: true, originSessionId: "sess-a" },
      { status: "scheduled", providerNotIn: ["anthropic", "openai"] },
      { status: "scheduled", providerNotIn: ["anthropic"], scheduledBy: "2026-11-01T09:07:30.000Z" },
    ];
    for (const f of filters) {
      seen.length = 0;
      store.list(f);
      const sql = seen.find((q) => /FROM tasks/.test(q))!;
      const params = Array<null>((sql.match(/\?/g) ?? []).length).fill(null);
      const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((r) => String(r.detail));
      expect(plan.filter((l) => /\bSCAN tasks\b/.test(l)), JSON.stringify(f)).toEqual([]);
      expect(plan[0], JSON.stringify(f)).toMatch(/^SEARCH tasks USING INDEX /);
    }
    store.close();
  });
});
