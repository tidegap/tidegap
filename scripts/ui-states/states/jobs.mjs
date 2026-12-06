// Mockup ids of the jobs group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

import { sql } from "../scenarios.mjs";

const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms) => new Date(ms).toISOString();
/** What the command runner stores when calsync exits 1 (providers/command.ts). */
const CALSYNC_ERROR = "command exited with code 1; stderr: calsync: token expired";

/** Inserts `row` into `table` with its own columns. */
function insert(d, table, row) {
  const cols = Object.keys(row);
  d.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => row[c]));
}

/** A failed attempt as the scheduler writes it: the row, then its `failed` event. */
function failedAttempt(d, from, id, startMs, error, failureClass) {
  insert(d, "tasks", { ...from, task_id: id, status: "failed", scheduled_for: iso(startMs), completed_at: iso(startMs + MIN), error, estimated_carbon_g: null });
  insert(d, "task_events", { task_id: id, at: iso(startMs + MIN), kind: "failed", actor: "tick", details: JSON.stringify({ steps: ["command"], attempts: 1, failure_class: failureClass }) });
}

/** The event the scheduler writes when it starts a run (the Next run cell reads "running since" from it). */
function dispatched(d, id, atMs) {
  insert(d, "task_events", { task_id: id, at: iso(atMs), kind: "dispatched", actor: "tick", details: "{}" });
}

/**
 * The day scenario's jobs as the runner stores them (the scenario's own rows
 * are loose): a job's run in progress is its tracked occurrence, a run is
 * one occurrence whose retry is its own row (`~Nr`), and a failure counted
 * in a row is an occurrence whose retry failed too. Calendar sync failed
 * Thursday and Friday at 05:11 (each retried at 05:41); its next run is a
 * window the forecast does not cover yet. Inbox summary's next run is
 * planned at Sunday's cleanest hour.
 */
function realJobs({ db, now, built }) {
  const { "job-calsync": calsync, "job-digest": digest, "job-inbox": inbox } = built.ids;
  sql(db, (d) => {
    const pendingOf = (jobId) => d.prepare("SELECT t.* FROM jobs j JOIN tasks t ON t.task_id = j.pending_task_id WHERE j.job_id = ?").get(jobId);
    d.exec("BEGIN");
    // Grid digest: its run started 4 minutes ago and is the occurrence the job tracks.
    d.prepare("DELETE FROM tasks WHERE task_id = 'day-digest-run'").run();
    const run = pendingOf(digest);
    d.prepare("UPDATE tasks SET status = 'running', scheduled_for = ? WHERE task_id = ?").run(iso(now - 4 * MIN), run.task_id);
    dispatched(d, run.task_id, now - 4 * MIN);
    d.prepare("UPDATE jobs SET last_task_id = NULL, last_run_started_at = ? WHERE job_id = ?").run(iso(now - 4 * MIN), digest);
    // Calendar sync: occurrences 1 and 2 failed with their retries; 3 waits for Monday's window.
    d.prepare("DELETE FROM tasks WHERE task_id = 'day-calsync-run'").run();
    const next = pendingOf(calsync);
    d.prepare("DELETE FROM tasks WHERE task_id = ?").run(next.task_id);
    const notBefore = Date.parse(next.not_before);
    insert(d, "tasks", { ...next, task_id: `${calsync}~3`, scheduled_for: iso(notBefore + MIN), estimated_carbon_g: null });
    const thu = Date.parse("2026-12-03T04:11:00Z");
    for (const [n, start] of [
      [1, thu],
      [2, thu + 24 * HOUR],
    ]) {
      const from = { ...next, enqueued_at: iso(start - 20 * HOUR), not_before: iso(start - 11 * MIN), deadline: iso(start + 109 * MIN) };
      failedAttempt(d, from, `${calsync}~${n}`, start, CALSYNC_ERROR, "exit");
      failedAttempt(d, from, `${calsync}~${n}r`, start + 30 * MIN, CALSYNC_ERROR, "exit");
    }
    d.prepare("UPDATE jobs SET pending_task_id = ?, last_task_id = ?, last_outcome = 'failed', consecutive_failures = 2, retry_used = 0, last_run_started_at = ?, created_at = ? WHERE job_id = ?").run(
      `${calsync}~3`,
      `${calsync}~2r`,
      iso(thu + 24 * HOUR + 30 * MIN),
      iso(thu - 24 * HOUR),
      calsync,
    );
    // Inbox summary: planned at 07:00 on Sunday, inside its 06:00–09:00 window.
    const morning = pendingOf(inbox);
    d.prepare("UPDATE tasks SET scheduled_for = ?, estimated_carbon_g = 1.9 WHERE task_id = ?").run(iso(Date.parse(morning.not_before) + HOUR), morning.task_id);
    d.exec("COMMIT");
  });
  return { ids: { ...built.ids, "job-run": `${calsync}~2` } };
}

/** Jobs at 200 with the mockup's mix: 6 need you (two failed runs in a row each), 2 run now. */
function manyJobs({ db, now }) {
  const FAILING = [3, 14, 52, 88, 131, 170];
  const RUNNING = [5, 66];
  sql(db, (d) => {
    const job = (i) => d.prepare("SELECT * FROM jobs WHERE job_id = ?").get(`job-${String(i + 1).padStart(3, "0")}`);
    d.exec("BEGIN");
    for (const i of FAILING) {
      const j = job(i);
      const pending = d.prepare("SELECT * FROM tasks WHERE task_id = ?").get(j.pending_task_id);
      d.prepare("DELETE FROM tasks WHERE task_id = ?").run(pending.task_id);
      insert(d, "tasks", { ...pending, task_id: `${j.job_id}~3` });
      for (const [n, start] of [
        [1, now - 30 * HOUR],
        [2, now - 6 * HOUR],
      ]) {
        const from = { ...pending, enqueued_at: iso(start - HOUR), not_before: iso(start), deadline: iso(start + 2 * HOUR) };
        failedAttempt(d, from, `${j.job_id}~${n}`, start, "claude-code: timed out after 600s", "timeout");
        failedAttempt(d, from, `${j.job_id}~${n}r`, start + 30 * MIN, "claude-code: timed out after 600s", "timeout");
      }
      d.prepare("UPDATE jobs SET pending_task_id = ?, last_task_id = ?, last_outcome = 'failed', consecutive_failures = 2, last_run_started_at = ? WHERE job_id = ?").run(
        `${j.job_id}~3`,
        `${j.job_id}~2r`,
        iso(now - 6 * HOUR + 30 * MIN),
        j.job_id,
      );
    }
    for (const i of RUNNING) {
      const j = job(i);
      d.prepare("UPDATE tasks SET status = 'running', scheduled_for = ? WHERE task_id = ?").run(iso(now - (12 + i) * MIN), j.pending_task_id);
      dispatched(d, j.pending_task_id, now - (12 + i) * MIN);
      d.prepare("UPDATE jobs SET last_run_started_at = ? WHERE job_id = ?").run(iso(now - (12 + i) * MIN), j.job_id);
    }
    d.exec("COMMIT");
  });
}

/** Waits until the Jobs list drew its answer: a row, or the empty block. */
const listDrawn = (page) => page.waitForSelector("#content .jb, #content .jem", { timeout: 15_000 });
/** Waits until the job pane drew its answer: the heading of a job, of a job not here, or of a load that failed. */
const paneDrawn = (page) => page.waitForSelector("#pane .pnb h2", { timeout: 15_000 });

export default [
  {
    id: "jobs",
    surface: "page",
    scenario: "day",
    route: "#/jobs",
    viewport: ["wide", "narrow"],
    chrome: "browser bar",
    note: "Jobs in each state",
    prepare: realJobs,
    steps: ({ page }) => listDrawn(page),
    ready: true,
  },
  {
    id: "jobs-many",
    surface: "page",
    scenario: "jobs200",
    route: "#/jobs",
    viewport: "window",
    chrome: "title bar",
    note: "Jobs at 200, filtered by \"inbox\"",
    prepare: manyJobs,
    steps: async ({ page }) => {
      await listDrawn(page);
      await page.fill("#content .jf .inp", "inbox");
      await page.waitForSelector("#content .jfm:not(:empty)", { timeout: 15_000 });
    },
    ready: true,
  },
  {
    id: "jobs-empty",
    surface: "page",
    scenario: "fresh",
    route: "#/jobs",
    viewport: "window",
    chrome: "title bar",
    note: "no jobs: the templates",
    steps: ({ page }) => listDrawn(page),
    ready: true,
  },
  {
    id: "job-history",
    surface: "page",
    scenario: "day",
    route: "#/jobs/job/{job-calsync}",
    viewport: ["window", "wide", "narrow"],
    chrome: "title bar",
    variants: [
      { name: "pane", window: 0 },
      { name: "remove", window: 0 },
    ],
    note: "the job pane with its runs; Remove job… asks first",
    prepare: realJobs,
    steps: async ({ page, variant }) => {
      await paneDrawn(page);
      if (variant !== "remove") return;
      await page.click("#pane .jpa .more");
      await page.click(".pop .mi >> text=Remove…");
      await page.waitForSelector(".scrim .dlg");
    },
    ready: true,
  },
  {
    id: "job-run-now",
    surface: "page",
    scenario: "day",
    route: "#/jobs",
    viewport: "wide",
    note: "Run now on an idle job (the toast) beside one whose run runs now (grey, its reason)",
    prepare: realJobs,
    steps: async ({ page, ids }) => {
      await listDrawn(page);
      await page.click(`#content .jr[data-id="${ids["job-inbox"]}"] .jac .btn >> text=Run now`);
      await page.waitForSelector(".toast", { timeout: 15_000 });
    },
    ready: true,
  },
];
