// Hot SQL shapes: statements on the paths that run most often (the idle
// tick, the OpenClaw sweep, the waiter check, the session hooks, the MCP
// status). A shape is an id and a regex over the statement text the
// preload recorded; its query plan on a seeded ledger must not read the
// whole tasks table ("SCAN tasks", with or without an index). A shape with
// `noSort` must not sort either ("USE TEMP B-TREE"): its index gives the order.
//
// `explainHot` runs EXPLAIN QUERY PLAN for every recorded statement that
// matches a shape, on the ledger it ran against. Parameters stay unbound
// (NULL), which does not change the plan's access path.

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");

export const HOT_QUERIES = [
  { id: "full-list", match: /^SELECT \* FROM tasks ORDER BY enqueued_at\b/i, why: "every row of the ledger, on the idle tick and the OpenClaw sweep" },
  { id: "unread", match: /\bread_at IS NULL\b/i, why: "unread finished tasks (session start)" },
  { id: "result-files-due", match: /json_type\(\s*(?:\w+\.)?body_json/i, why: "due result files (the tick and the waiter check)" },
  { id: "session-notices", match: /\bFROM tasks t\b[\s\S]*\borigin_session_id\b/i, why: "session notices (every prompt with a marker, the tick)" },
  { id: "job-runs-page", match: /\bjob_id = \?[^;]*ORDER BY completed_at DESC, task_id DESC\b/i, noSort: true, why: "one page of a job's finished runs (the job pane)" },
  { id: "job-tasks", match: /\bFROM tasks WHERE\b[^;]*\bjob_id = \?/i, why: "a job's occurrences (the job sweep, twice per tick per job)" },
  { id: "newest-status", match: /^SELECT \* FROM tasks WHERE status = \? ORDER BY enqueued_at\b/i, noSort: true, why: "rows of one status in enqueue order (pending providers, newest finished)" },
  { id: "status-list", match: /^SELECT \* FROM tasks WHERE status (?:=|IN)\b/i, why: "rows of one status set" },
  { id: "completed-since", match: /\bcompleted_at\s*>=?\s*\?/i, why: "finished since a time" },
];

/** The shape a statement text matches, or undefined. */
function shapeOf(sql) {
  return HOT_QUERIES.find((q) => q.match.test(sql));
}

/** The shape id a statement text matches, or undefined. */
export function hotShape(sql) {
  return shapeOf(sql)?.id;
}

/**
 * `[{ id, sql, plan, scansTasks }]` (`scansTasks` also when a `noSort` shape sorts) for every statement in `statements`
 * (texts) that matches a shape and reads `tasks`, explained on `dbPath`.
 */
export function explainHot(dbPath, statements) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const out = [];
  try {
    for (const sql of statements) {
      const shape = shapeOf(sql);
      if (!shape || !/\btasks\b/i.test(sql)) continue;
      let plan;
      try {
        plan = db
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all()
          .map((r) => r.detail)
          .join("; ");
      } catch (err) {
        plan = `unexplainable: ${String(err?.message ?? err).split("\n")[0]}`;
      }
      const scansTasks = /\bSCAN tasks\b/.test(plan) || (!!shape.noSort && /\bTEMP B-TREE\b/.test(plan));
      out.push({ id: shape.id, sql: sql.slice(0, 200), plan, scansTasks });
    }
  } finally {
    db.close();
  }
  return out;
}

/** Number of distinct hot shapes with at least one statement whose plan scans `tasks` (or sorts, for a `noSort` shape). */
export function scanCount(explained) {
  return new Set(explained.filter((e) => e.scansTasks).map((e) => e.id)).size;
}
