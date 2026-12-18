// Synthetic ledgers for the perf harness.
//
// One real task is queued through the built CLI and run by the tick with the
// fake `claude`; one daily prompt job is added through the CLI. Both are then
// cloned with SQL into a ledger the CLI created fresh. The mix, for a ledger
// of N tasks (task i, counted from 0):
//
//   i % 100 < 85 completed, < 93 failed, < 95 cancelled, else scheduled
//   2-41 h ahead (nothing is due); every 10th finished task is unread;
//   a 2,000-character result text (kept twice, as the adapter does: `text`
//   and `raw.result`); 4 events per finished task, 2 per scheduled task.
//   With jobs (the 20k ledger): 50 daily prompt jobs, each with one future
//   occurrence, and every 40th completed task is a run of one of them.
//
// Ids and the mix are a function of the arguments only, so two seeds with
// the same arguments hold the same rows; times are relative to the seed's
// anchor. Seeded ledgers are cached under the temp dir per schema hash and
// size for CACHE_MAX_AGE_MS (the scheduled rows stay at least 1 h ahead).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");

/** Bump when the seed's rows change, so cached ledgers are rebuilt. */
export const SEED_VERSION = 3;
export const CACHE_DIR = join(tmpdir(), "tidegap-perf-cache");
export const CACHE_MAX_AGE_MS = 50 * 60_000;
export const JOBS = 50;
/** The path the seed writes in place of the seeding HOME, so rows are the same on every machine. */
export const SEED_HOME = "/home/perf";
const RESULT_TEXT = "The build finished with two warnings in the storage layer and one flaky test in the channels suite. ".repeat(25).slice(0, 2000);

/** "0", "1k", "20k" → 0, 1000, 20000. */
export function ledgerSize(label) {
  const m = /^(\d+)(k?)$/.exec(String(label));
  if (!m) throw new Error(`perf: bad ledger size ${label} (use 0, 1k, 20k)`);
  return Number(m[1]) * (m[2] ? 1000 : 1);
}

/** The status of seeded task `i`. */
export function statusOf(i) {
  const b = i % 100;
  return b < 85 ? "completed" : b < 93 ? "failed" : b < 95 ? "cancelled" : "scheduled";
}

function runCli(ctx, args, opts = {}) {
  const r = spawnSync(ctx.node, [ctx.cli, ...args], { env: ctx.env, cwd: opts.cwd ?? ctx.home, encoding: "utf8", input: opts.input ?? "", timeout: 120_000 });
  if (r.status !== 0) throw new Error(`perf seed: tidegap ${args.join(" ")} exit ${r.status}: ${(r.stderr || r.stdout || "").trim().split("\n")[0]}`);
  return r.stdout;
}

/** Creates an empty ledger at `path` through the CLI; returns its schema DDL (sorted, autoindexes left out). */
export function freshLedger(ctx, path) {
  rmSync(path, { force: true });
  runCli(ctx, ["queue", "list", "--json", "--db", path]);
  return schemaOf(path);
}

export function schemaOf(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db
      .prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type DESC, name")
      .all()
      .map((r) => `${r.sql};`)
      .join("\n");
  } finally {
    db.close();
  }
}

/** The index names a schema text creates. */
export function indexNames(ddl) {
  return [...ddl.matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)/gi)].map((m) => m[1]);
}

/** Drops every index of the ledger at `path` that `ddl` does not create (the first open after an upgrade). Returns the names dropped. */
export function applySchema(path, ddl) {
  const keep = new Set(indexNames(ddl));
  const db = new DatabaseSync(path);
  try {
    const extra = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
      .all()
      .map((r) => r.name)
      .filter((n) => !keep.has(n));
    for (const n of extra) db.exec(`DROP INDEX IF EXISTS "${n}"`);
    return extra;
  } finally {
    db.close();
  }
}

/** The real template rows: one finished claude-code task and one daily prompt job, run through the CLI in `ctx.home`. */
export function templateRows(ctx) {
  const work = join(ctx.home, "work");
  mkdirSync(work, { recursive: true });
  const db = join(ctx.home, "template.db");
  rmSync(db, { force: true });
  const id = JSON.parse(runCli(ctx, ["queue", "add", "--db", db, "--runner", "claude-code", "--by", "3h", "--cwd", work, "--title", "perf template", "--json", "Summarize the build log."], { cwd: work })).task_id;
  runCli(ctx, ["queue", "run-now", "--db", db, id]);
  runCli(ctx, ["tick", "--once", "--no-notify", "--db", db]);
  const job = JSON.parse(runCli(ctx, ["jobs", "add", "--db", db, "--daily", "--prompt", "Check the nightly report.", "--title", "perf job", "--cwd", work, "--json"], { cwd: work })).job_id;
  const t = new DatabaseSync(db, { readOnly: true });
  try {
    const task = t.prepare("SELECT * FROM tasks WHERE task_id = ?").get(id);
    if (task?.status !== "completed") throw new Error(`perf seed: the template task ended ${task?.status}, not completed`);
    const events = t.prepare("SELECT kind, actor, details FROM task_events WHERE task_id = ? ORDER BY id").all(id);
    const jobRow = t.prepare("SELECT * FROM jobs WHERE job_id = ?").get(job);
    const occurrence = t.prepare("SELECT * FROM tasks WHERE job_id = ? AND status = 'scheduled'").get(job);
    if (!jobRow || !occurrence) throw new Error("perf seed: the template job has no row or no scheduled occurrence");
    const homes = [...new Set([ctx.home, realpathSync(ctx.home)])];
    return { task: { ...task }, events: events.map((e) => ({ ...e })), job: { ...jobRow }, occurrence: { ...occurrence }, homes };
  } finally {
    t.close();
  }
}

/**
 * The template receipt with the values its run measured (the duration) or
 * took from the seeding hour's forecast set to fixed ones, so the byte length
 * of a seeded row (`rowBytes`) never follows the time a ledger was seeded.
 */
export function stableReceipt(json) {
  const r = JSON.parse(json);
  for (const [k, v] of Object.entries({ durationMs: 10, estimatedCarbonGCo2: 0.8, actualCarbonGCo2: 0.4, deltaPct: -50, intensityGCo2PerKwh: 477 })) if (typeof r[k] === "number") r[k] = v;
  if (Array.isArray(r.models)) for (const m of r.models) if (typeof m.carbonGCo2 === "number") m.carbonGCo2 = 0.1;
  return JSON.stringify(r);
}

/**
 * The template's event details with the machine's values (the sleep counter,
 * the tick's process id) set to fixed ones, so `rowBytes` is the same on
 * every machine and every seeding.
 */
export function stableDetails(json) {
  const d = JSON.parse(json);
  if (d?.sleep && typeof d.sleep === "object") d.sleep = { boot_at: 1_797_000_000_000, slept_ms: 1000 };
  if (d?.tick && typeof d.tick === "object" && "pid" in d.tick) d.tick.pid = 1000;
  return JSON.stringify(d);
}

const inserts = new WeakMap();
function insertRow(db, table, row) {
  const cols = Object.keys(row);
  const key = `${table}(${cols.join(",")})`;
  if (!inserts.has(db)) inserts.set(db, new Map());
  const cache = inserts.get(db);
  if (!cache.has(key)) cache.set(key, db.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`));
  cache.get(key).run(...cols.map((c) => row[c]));
}

/**
 * Seeds `path` (a fresh ledger) with `size` cloned tasks and, with `jobs`,
 * the 50 jobs. `anchor` (ms) is "now" for every relative time.
 */
export function seedInto(path, tpl, size, { jobs = false, anchor = Date.now() } = {}) {
  const at = (ms) => new Date(anchor + ms).toISOString();
  const min = 60_000;
  const hour = 60 * min;
  // Longest home first: a home under a link (/var -> /private/var on a Mac) is a suffix of its real path.
  const homes = [...tpl.homes].sort((x, y) => y.length - x.length);
  const scrub = (v) => (typeof v === "string" ? homes.reduce((s, h) => s.split(h).join(SEED_HOME), v) : v);
  const base = Object.fromEntries(Object.entries(tpl.task).map(([k, v]) => [k, scrub(v)]));
  if (base.receipt_json) base.receipt_json = stableReceipt(base.receipt_json);
  const result = JSON.parse(base.result_json);
  result.text = RESULT_TEXT;
  if (result.raw && typeof result.raw.result === "string") result.raw.result = RESULT_TEXT;
  const resultJson = JSON.stringify(result);
  const events = tpl.events.map((e) => ({ ...e, details: typeof e.details === "string" ? stableDetails(scrub(e.details)) : e.details }));
  while (events.length < 4) events.push(events[events.length - 1]);
  const jobIds = Array.from({ length: jobs ? JOBS : 0 }, (_, j) => `perf-job-${String(j + 1).padStart(2, "0")}`);

  const db = new DatabaseSync(path);
  try {
    db.exec("BEGIN");
    const event = db.prepare("INSERT INTO task_events (task_id, at, kind, actor, details) VALUES (?, ?, ?, ?, ?)");
    let jobRun = 0;
    for (let i = 0; i < size; i++) {
      const status = statusOf(i);
      const taskId = `perf-${String(i).padStart(6, "0")}`;
      const enqueued = -(size - i) * 5 * min - 3 * hour;
      const row = { ...base, task_id: taskId, status, title: `perf task ${i}`, enqueued_at: at(enqueued), job_id: null, parent_task_id: null, series_id: null, origin_session_id: null };
      if (status === "scheduled") {
        const when = (2 + (i % 40)) * hour;
        Object.assign(row, { scheduled_for: at(when), deadline: at(when + hour), not_before: null, completed_at: null, read_at: null, result_json: null, receipt_json: null, error: null, intensity_source: null });
      } else {
        const done = enqueued + 2 * min;
        Object.assign(row, {
          scheduled_for: at(enqueued + min),
          deadline: at(enqueued + 3 * hour),
          completed_at: at(done),
          read_at: i % 10 === 3 ? null : at(done + min),
          result_json: status === "completed" ? resultJson : null,
          receipt_json: status === "completed" ? base.receipt_json : null,
          error: status === "failed" ? "perf seed: a synthetic failure" : null,
        });
        if (status === "completed" && jobIds.length && i % 40 === 7) row.job_id = jobIds[jobRun++ % jobIds.length];
      }
      insertRow(db, "tasks", row);
      const evs = status === "scheduled" ? events.slice(0, 2) : events.slice(0, 4);
      evs.forEach((e, k) => event.run(taskId, at(enqueued + k * min), e.kind, e.actor, e.details));
    }
    jobIds.forEach((jobId, j) => {
      const occId = `${jobId}~1`;
      const when = (2 + (j % 40)) * hour;
      const occ = Object.fromEntries(Object.entries(tpl.occurrence).map(([k, v]) => [k, scrub(typeof v === "string" ? v.split(tpl.job.job_id).join(jobId) : v)]));
      Object.assign(occ, { task_id: occId, job_id: jobId, title: `perf job ${j + 1}`, enqueued_at: at(-hour), scheduled_for: at(when), deadline: at(when + 12 * hour), not_before: at(-hour) });
      insertRow(db, "tasks", occ);
      event.run(occId, at(-hour), "created", "system", scrub(tpl.events[0].details));
      const jobRow = Object.fromEntries(Object.entries(tpl.job).map(([k, v]) => [k, scrub(v)]));
      Object.assign(jobRow, { job_id: jobId, title: `perf job ${j + 1}`, pending_task_id: occId, created_at: at(-30 * 24 * hour), updated_at: at(-hour) });
      insertRow(db, "jobs", jobRow);
    });
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

/** The job the job pane workload opens: added only to that workload's own copy of a ledger, so no other workload's rows change. */
export const PANE_JOB = "perf-pane-job";
/** A second pane job with 5,000 runs: its newest page must read one page of rows plus the counts, not every run. */
export const PANE_JOB_BIG = "perf-pane-job-big";

/**
 * Adds `jobId` ({@link PANE_JOB} by default) to the ledger at `path`: a
 * daily prompt job with `runs` finished runs, one a day back from `anchor`
 * (ms), every 10th failed and retried (the retry completed), each completed
 * run with a receipt of 0.2 g and a short result, and its next run planned
 * 15 h ahead. The rows are a function of the arguments only.
 */
export function seedPaneJob(path, { anchor, runs = 214, jobId = PANE_JOB }) {
  const at = (ms) => new Date(anchor + ms).toISOString();
  const hour = 3_600_000;
  const day = 24 * hour;
  const receipt = JSON.stringify({ taskId: "", actualCarbonGCo2: 0.2, estimatedCarbonGCo2: 0.3, intensityGCo2PerKwh: 120, durationMs: 10 });
  const body = JSON.stringify({ type: "provider_call", provider: "claude-code", model: "default", prompt: "Check the nightly report." });
  const run = (taskId, status, startMs, text) => ({
    task_id: taskId,
    status,
    enqueued_at: at(startMs - hour),
    region: "FR",
    title: "perf pane job",
    job_id: jobId,
    body_json: body,
    scheduled_for: at(startMs),
    deadline: at(startMs + 8 * hour),
    completed_at: status === "scheduled" ? null : at(startMs + 60_000),
    read_at: status === "scheduled" ? null : at(startMs + 2 * 60_000),
    result_json: status === "completed" ? JSON.stringify({ text }) : null,
    receipt_json: status === "completed" ? receipt : null,
    error: status === "failed" ? "perf seed: a synthetic failure" : null,
  });
  const db = new DatabaseSync(path);
  try {
    db.exec("BEGIN");
    let last = null;
    for (let n = 1; n <= runs; n++) {
      const start = -(runs - n + 1) * day + 3 * hour;
      const failed = n % 10 === 0;
      const id = `${jobId}~${n}`;
      insertRow(db, "tasks", run(id, failed ? "failed" : "completed", start, `Run ${n} said this.`));
      last = id;
      if (failed) {
        insertRow(db, "tasks", run(`${id}r`, "completed", start + 1.5 * hour, `Run ${n} said this on its retry.`));
        last = `${id}r`;
      }
    }
    const pending = `${jobId}~${runs + 1}`;
    insertRow(db, "tasks", run(pending, "scheduled", 15 * hour, ""));
    insertRow(db, "jobs", {
      job_id: jobId,
      title: "perf pane job",
      status: "active",
      cadence: "daily",
      window_start: "00:00",
      window_end: "08:00",
      time_zone: "UTC",
      runner: "prompt",
      template_json: JSON.stringify({ runner: "prompt", prompt: "Check the nightly report.", provider: "claude-code", tools: "none" }),
      caps_json: JSON.stringify({ capsVersion: 2, maxBudgetUsd: 1, outputCapBytes: 1_000_000 }),
      notify: "every_run",
      created_at: at(-(runs + 1) * day),
      updated_at: at(-hour),
      revision: 1,
      next_seq: runs + 2,
      pending_task_id: pending,
      last_task_id: last,
      last_outcome: "ok",
      consecutive_failures: 0,
      retry_used: 0,
    });
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

/** Row counts and a content hash of a ledger (ids, statuses, read flags, jobs, results; not the times). */
export function ledgerSummary(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const statuses = Object.fromEntries(db.prepare("SELECT status, COUNT(*) AS n FROM tasks GROUP BY status ORDER BY status").all().map((r) => [r.status, r.n]));
    const unread = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status IN ('completed', 'failed') AND read_at IS NULL").get().n;
    const jobs = db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n;
    const events = db.prepare("SELECT COUNT(*) AS n FROM task_events").get().n;
    const hash = createHash("sha256");
    for (const r of db.prepare("SELECT task_id, status, read_at IS NULL AS unread, job_id, title, result_json, error FROM tasks ORDER BY task_id").iterate()) {
      hash.update(`${r.task_id}|${r.status}|${r.unread}|${r.job_id ?? ""}|${r.title ?? ""}|${r.error ?? ""}|${r.result_json ? createHash("sha256").update(r.result_json).digest("hex") : ""}\n`);
    }
    for (const r of db.prepare("SELECT job_id, title, pending_task_id FROM jobs ORDER BY job_id").iterate()) hash.update(`job|${r.job_id}|${r.title}|${r.pending_task_id}\n`);
    const tasks = Object.values(statuses).reduce((a, b) => a + b, 0);
    return { tasks, statuses, unread, jobs, events, bytes: statSync(path).size, contentHash: hash.digest("hex").slice(0, 16) };
  } finally {
    db.close();
  }
}

/**
 * The cached seeded ledger for `label` ("0", "1k", "20k"); builds it when
 * missing or older than CACHE_MAX_AGE_MS. `ctx`: { node, cli, env, home }.
 * Returns { path, summary, anchor }: `anchor` is the seed's "now" (ms).
 */
export function cachedLedger(ctx, label, { cacheDir = CACHE_DIR, templates = {} } = {}) {
  const size = ledgerSize(label);
  const jobs = size >= 20_000;
  mkdirSync(cacheDir, { recursive: true });
  const fresh = join(ctx.home, `fresh-${label}.db`);
  const ddl = freshLedger(ctx, fresh);
  const schemaHash = createHash("sha256").update(ddl).digest("hex").slice(0, 12);
  const key = `${schemaHash}-v${SEED_VERSION}-${label}${jobs ? "-jobs" : ""}`;
  const path = join(cacheDir, `${key}.db`);
  const meta = join(cacheDir, `${key}.json`);
  if (existsSync(path) && existsSync(meta)) {
    const info = JSON.parse(readFileSync(meta, "utf8"));
    if (Date.now() - info.anchor < CACHE_MAX_AGE_MS) return { path, summary: info.summary, anchor: info.anchor };
  }
  const anchor = Date.now();
  if (size > 0) {
    templates.rows ??= templateRows(ctx);
    seedInto(fresh, templates.rows, size, { jobs, anchor });
  }
  copyFileSync(fresh, path);
  rmSync(fresh, { force: true });
  const summary = ledgerSummary(path);
  writeFileSync(meta, JSON.stringify({ anchor, summary }));
  return { path, summary, anchor };
}

/** Copies a cached ledger to `dest` (a clone where the file system allows it). */
export function copyLedger(src, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  for (const suffix of ["-wal", "-shm"]) rmSync(`${dest}${suffix}`, { force: true });
  copyFileSync(src, dest, constants.COPYFILE_FICLONE);
}
