// Seeded states for the mockup shot harness (`pnpm ui:shot`). Each scenario
// writes its ledger and files into an isolated home built by
// scripts/qa/env.mjs and may start fake services; the page server then runs
// on that home. Rows are the same on every run; times are relative to the
// run's `now`, the fixed shot clock (clock.mjs), so a picture taken today
// equals one taken next month. Invented data only: no real account, path,
// token or session.
//
// Who may change this file: the scenarios are closed after PR1 of the
// redesign plan; no screen PR lists this file. A screen that needs more than
// its scenario seeds (one more row, a file, a setting) adds it in its own
// registry file, scripts/ui-states/states/<group>.mjs, as the entry's
// `prepare(ctx)` hook: it runs after the scenario, on the same clock, before
// the page server starts, with `ctx` = { home, env, db, now, tz, built } and
// the helpers this file exports (runCli, withStore, sql, SESSION). It may
// return { ids } to name what it added for the entry's route. A change every
// screen needs goes to the program's owner, not into a screen PR.
//
//   fresh        an empty ledger
//   day          the ui-seed mix, a fresh check of the background service,
//                a failed command task, a completed task with attachments and
//                six jobs: planned, failing, paused, ended, running, removed
//   volume       20,412 finished tasks, 50 waiting (10 at one hour), 20 unread
//                results, 5 unread failures, 120-character titles, 50 jobs
//                with look-alike names
//   jobs200      200 jobs in every state
//   service-off  the ui-seed mix with no background service and a 3 h old check
//   usage        day, with Claude limits from a statusline reading and Codex logs
//                (the OAuth read, the only one that reaches the Keychain, is off)
//   channels     day, with a fake channel receiver, a webhook and an ntfy channel (off)
//   telegram     day, with the fake Telegram API
//   none         no ledger and no server (gallery, Mac-native and mockup-only ids)

import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { CLI, CORE, FAKE_SINK, FAKE_TELEGRAM, ROOT } from "../qa/env.mjs";
import { freshLedger, seedInto, templateRows } from "../perf/seed.mjs";
import { seedUiLedger } from "../ui-seed.mjs";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");

const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms) => new Date(ms).toISOString();
/** The synthetic Claude Code session of every seeded state. */
export const SESSION = "11111111-2222-4333-8444-555555555555";
const PNG_1PX = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const CSV = "date,grams\n2026-12-01,0.41\n2026-12-02,0.38\n";

/** Runs the built CLI in the scenario's home; throws on a non-zero exit. */
export function runCli(ctx, args, { input = "", env = {} } = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: { ...ctx.env, ...env }, cwd: ctx.home, input, encoding: "utf8", timeout: 120_000 });
  if (r.status !== 0) throw new Error(`ui-states: tidegap ${args[0]} ${args[1] ?? ""} exit ${r.status}: ${(r.stderr || r.stdout || "").trim().split("\n")[0]}`);
  return r.stdout;
}

async function store(db) {
  const { TaskStore, LAST_TICK_META_KEY } = await import(pathToFileURL(CORE).href);
  return { s: new TaskStore({ dbPath: db }), LAST_TICK_META_KEY };
}

/** Runs `fn(store, core)` on the ledger's TaskStore and closes it. */
export async function withStore(db, fn) {
  const core = await import(pathToFileURL(CORE).href);
  const s = new core.TaskStore({ dbPath: db });
  try {
    return await fn(s, core);
  } finally {
    s.close();
  }
}

/** Throws when an id a route may name is neither a task nor a job of the ledger: the picture would show another state. */
export function assertIdsExist(db, ids) {
  const missing = sql(db, (d) => {
    const q = d.prepare("SELECT 1 FROM tasks WHERE task_id = ? UNION ALL SELECT 1 FROM jobs WHERE job_id = ?");
    return Object.entries(ids).filter(([, id]) => !q.get(id, id));
  });
  if (missing.length) throw new Error(`ui-states: the scenario names ${missing.map(([k, id]) => `${k}=${id}`).join(", ")}, not in its ledger`);
}

export function sql(db, fn) {
  const d = new DatabaseSync(db);
  try {
    return fn(d);
  } finally {
    d.close();
  }
}

/** The background service is set up in the home (the unit file only; launchctl is a shim) and checked `agoMs` ago. */
async function serviceChecked(ctx, agoMs) {
  runCli(ctx, ["install", "--no-load", "--server"]);
  const { s, LAST_TICK_META_KEY } = await store(ctx.db);
  s.setMeta(LAST_TICK_META_KEY, iso(ctx.now - agoMs));
  s.close();
}

const job = (ctx, args) => JSON.parse(runCli(ctx, ["jobs", "add", "--db", ctx.db, "--json", "--tz", ctx.tz, ...args])).job_id;

/** The day mix beyond ui-seed: a failed command task, attachments, six jobs. */
async function dayExtras(ctx) {
  const { now } = ctx;
  const work = join(ctx.home, "projects", "site");
  mkdirSync(work, { recursive: true });
  const inbox = job(ctx, ["--daily", "--window", "06:00-09:00", "--title", "Inbox summary", "--prompt", "Summarize my unread mail in five lines.", "--cwd", work]);
  const calsync = job(ctx, ["--weekdays", "--window", "05:00-07:00", "--title", "Calendar sync", "--command", "calsync --quiet", "--cwd", work]);
  const weekly = job(ctx, ["--weekly", "mon", "--title", "Weekly report", "--prompt", "Write the weekly report from the merged pull requests.", "--cwd", work]);
  const release = job(ctx, ["--daily", "--count", "1", "--title", "Release notes", "--prompt", "Draft the release notes for the next version.", "--cwd", work]);
  const digest = job(ctx, ["--every", "6h", "--title", "Grid digest", "--prompt", "Write a short digest of today's grid news.", "--cwd", work]);
  const cleanup = job(ctx, ["--daily", "--title", "Old cleanup", "--command", "cleanup --dry-run", "--cwd", work]);
  runCli(ctx, ["jobs", "pause", "--db", ctx.db, weekly]);
  runCli(ctx, ["jobs", "remove", "--db", ctx.db, cleanup]);

  const { s } = await store(ctx.db);
  const prompt = (text) => JSON.stringify({ type: "provider_call", provider: "claude-code", model: "default", prompt: text, maxTokens: 1024 });
  const command = (run) => JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "", command: { run, cwd: work, secrets: [] } });
  const base = { region: "FR", originHost: "cli", originCwd: work, enqueuedAt: iso(now - 30 * HOUR) };
  s.upsert({ ...base, taskId: "day-calsync-run", jobId: calsync, title: "Calendar sync", status: "failed", scheduledFor: iso(now - 9 * HOUR), completedAt: iso(now - 9 * HOUR + MIN), deadline: iso(now - 7 * HOUR), error: "command exited with status 1: calsync: token expired", bodyJson: command("calsync --quiet") });
  s.upsert({ ...base, taskId: "day-digest-run", jobId: digest, title: "Grid digest", status: "running", scheduledFor: iso(now - 4 * MIN), deadline: iso(now + 2 * HOUR), bodyJson: prompt("Write a short digest of today's grid news.") });
  s.upsert({ ...base, taskId: "day-command-failed", title: "Rebuild the search index", status: "failed", scheduledFor: iso(now - 5 * HOUR), completedAt: iso(now - 5 * HOUR + 2 * MIN), deadline: iso(now - 3 * HOUR), error: "command exited with status 2: index: no such file or directory", bodyJson: JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "", command: { run: "make index", cwd: work, secrets: [], origin: "cli" } }) });
  s.upsert({
    ...base,
    taskId: "day-attachments",
    title: "Chart this week's carbon per task",
    status: "completed",
    originSessionId: SESSION,
    scheduledFor: iso(now - 2 * HOUR),
    completedAt: iso(now - 2 * HOUR + 3 * MIN),
    deadline: iso(now + HOUR),
    result: {
      text: "The chart and the table are attached. Carbon per task fell 9% this week.",
      attachments: [
        { name: "carbon-week.png", type: "image/png", file: "1.png", bytes: PNG_1PX.length },
        { name: "carbon-week.csv", type: "text/csv", file: "2.csv", bytes: Buffer.byteLength(CSV) },
        // Listed, but its file is gone: the retention sweep removed it.
        { name: "report-draft.pdf", type: "application/pdf", file: "3.pdf", bytes: 48_213 },
      ],
      attachmentsSkipped: [{ name: "raw-dump.bin", reason: "unknown type" }],
    },
    receipt: { taskId: "day-attachments", ranAt: iso(now - 2 * HOUR), region: "FR", estimatedCarbonGCo2: 2.3, actualCarbonGCo2: 2.1, deltaPct: -8.7, provider: "claude-code", model: "default", durationMs: 3 * MIN, intensityGCo2PerKwh: 31, gridSource: "entsoe" },
    bodyJson: JSON.stringify({ ...JSON.parse(prompt("Chart this week's carbon per task and attach the table.")), origin: { agent: "claude-code" } }),
  });
  s.close();
  const files = join(dirname(ctx.db), "attachments", "day-attachments");
  mkdirSync(files, { recursive: true });
  writeFileSync(join(files, "1.png"), PNG_1PX);
  writeFileSync(join(files, "2.csv"), CSV);

  sql(ctx.db, (d) => {
    d.prepare("UPDATE jobs SET last_task_id = ?, last_outcome = 'failed', consecutive_failures = 2, last_run_started_at = ? WHERE job_id = ?").run("day-calsync-run", iso(now - 9 * HOUR), calsync);
    d.prepare("UPDATE jobs SET last_task_id = ?, last_run_started_at = ? WHERE job_id = ?").run("day-digest-run", iso(now - 4 * MIN), digest);
    // Release notes ran its one run yesterday and ended.
    const run = d.prepare("SELECT pending_task_id AS id FROM jobs WHERE job_id = ?").get(release).id;
    d.prepare("UPDATE tasks SET status = 'completed', completed_at = ?, scheduled_for = ?, result_json = ? WHERE task_id = ?").run(iso(now - 20 * HOUR), iso(now - 20 * HOUR - 2 * MIN), JSON.stringify({ text: "Release notes drafted: 6 changes, 2 fixes." }), run);
    d.prepare("UPDATE jobs SET status = 'ended', ended_at = ?, end_reason = 'count', runs_left = 0, pending_task_id = NULL, last_task_id = ?, last_outcome = 'completed' WHERE job_id = ?").run(iso(now - 20 * HOUR), run, release);
  });
  return { inbox, calsync, weekly, release, digest, cleanup };
}

/** Task ids of the ui-seed mix the routes of the registry name (`{completed}` and so on). */
const SEED_IDS = {
  waiting: "seed-translate",
  running: "seed-running",
  submitted: "seed-batch",
  completed: "seed-done",
  question: "seed-reply",
  failed: "seed-failed",
  cancelled: "seed-cancelled",
};
/** The day scenario's: the ui-seed mix and its own rows. */
const DAY_IDS = { ...SEED_IDS, "failed-command": "day-command-failed", "job-run": "day-calsync-run", attachments: "day-attachments" };

/** What the OpenAI SDK's rate-limit error says (invented values), and the attempt count the scheduler adds to a final failure. */
const OPENAI_429 = "429 Rate limit reached for gpt-5-mini in organization org-invented on requests per min (RPM): Limit 3, Used 3, Requested 1.";
/** What the Anthropic SDK's refusal of a too-large request says (invented values). */
const ANTHROPIC_400 = '400 {"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: 64000 > 32000, which is the maximum allowed number of output tokens for claude-opus-4-1"}}';

/**
 * The seeded rows as the runners and the scheduler write them, so the
 * pictures and the browser flows read real shapes: a model failure is the
 * provider SDK's message with the attempts before it, a command's is the
 * command runner's `command exited with code N; stderr: …`, and a signed
 * receipt is signed by a key made for this scenario in its own folder (never
 * a made-up signer the verifier cannot read). Receipts of the history read
 * a live grid source, as the mockups draw them ("signed ✓").
 */
async function realShapes(ctx) {
  const { now } = ctx;
  await withStore(ctx.db, (s, core) => {
    const key = core.loadOrCreateSigningKey({ privateKeyPath: join(dirname(ctx.db), "scenario-signing-key") });
    for (const id of ["seed-done", "seed-reply", "seed-old", "day-attachments"]) {
      const r = s.get(id);
      if (!r?.receipt) continue;
      const { signature, signerPublicKey, signedAt, ...rest } = r.receipt;
      s.upsert({ ...r, receipt: core.signReceipt({ ...rest, gridSource: "entsoe" }, key) });
    }
  });
  sql(ctx.db, (d) => {
    const event = d.prepare("INSERT INTO task_events (task_id, at, kind, actor, details) VALUES (?, ?, ?, ?, ?)");
    const error = d.prepare("UPDATE tasks SET error = ? WHERE task_id = ?");
    // Two tries 30 minutes apart, then the final failure (scheduler `failRun`).
    const failedAt = now - 6.5 * HOUR;
    error.run(`${OPENAI_429} (after 2 attempts)`, "seed-failed");
    event.run("seed-failed", iso(failedAt - 30 * MIN), "attempt_failed", "tick", JSON.stringify({ attempt: 1, failure_class: "transient", error: OPENAI_429, retry_at: iso(failedAt - MIN) }));
    event.run("seed-failed", iso(failedAt), "failed", "tick", JSON.stringify({ attempts: 2, failure_class: "transient" }));
    error.run(ANTHROPIC_400, "seed-failed-old");
    error.run("command exited with code 1; stderr: calsync: token expired", "day-calsync-run");
    error.run("command exited with code 2; stderr: index: no such file or directory", "day-command-failed");
  });
}

async function day(ctx) {
  await seedUiLedger(ctx.db, { now: ctx.now });
  await serviceChecked(ctx, 2 * MIN);
  const jobs = await dayExtras(ctx);
  await realShapes(ctx);
  return { ids: { ...DAY_IDS, ...Object.fromEntries(Object.entries(jobs).map(([k, v]) => [`job-${k}`, v])) } };
}

/** Starts a fixture script (`node <file> <port> ...args`); resolves with its printed base URL. */
function fixture(ctx, file, port, args = []) {
  const child = spawn(process.execPath, [file, String(port), ...args], { env: ctx.env, stdio: ["ignore", "pipe", "pipe"] });
  ctx.children.push(child);
  return new Promise((ok, fail) => {
    let out = "";
    const timer = setTimeout(() => fail(new Error(`ui-states: ${file} did not start in 10 s`)), 10_000);
    child.stdout.on("data", (d) => {
      out += d;
      const line = out.split("\n").find((l) => l.startsWith("http://"));
      if (line) {
        clearTimeout(timer);
        ok(line.trim());
      }
    });
    child.once("exit", (code) => fail(new Error(`ui-states: ${file} exited with ${code}`)));
  });
}

/** Look-alike job names of the volume state: near matches for a search, none of them "inbox summary". */
const VOLUME_JOBS = ["Inbox triage", "Inbox triage (work)", "Inbox zero check", "Daily standup notes", "Daily standup notes (team B)", "Dependency audit", "Dependency audit (weekly)", "Docs link check", "Docs link check (staging)", "Release notes draft"];
const VOLUME_TITLES = [
  "Summarize the overnight build failures and group them by package, with the first failing test of each and a likely cause",
  "Translate the onboarding guide into German and keep every code block, link and heading exactly as it is in English",
  "Review the open pull requests that touch the scheduler and list the ones that change the cleanest-hour choice",
  "Check every link in the documentation site and list the broken ones with the page they are on",
  "Draft the weekly customer update",
  "Classify the open issues by area and severity",
];

async function volume(ctx) {
  const cached = ctx.cache.get("volume");
  if (cached) {
    mkdirSync(dirname(ctx.db), { recursive: true });
    cpSync(cached, ctx.db);
    await serviceChecked(ctx, 2 * MIN);
    return {};
  }
  const perf = { node: process.execPath, cli: CLI, env: ctx.env, home: ctx.home };
  mkdirSync(dirname(ctx.db), { recursive: true });
  freshLedger(perf, ctx.db);
  // 214 blocks of 100 plus 82: 20,412 finished; every scheduled clone is removed below.
  seedInto(ctx.db, templateRows(perf), 21_482, { jobs: true, anchor: ctx.now });
  sql(ctx.db, (d) => {
    d.exec("BEGIN");
    d.exec("DELETE FROM task_events WHERE task_id IN (SELECT task_id FROM tasks WHERE status = 'scheduled' AND job_id IS NULL)");
    d.exec("DELETE FROM tasks WHERE status = 'scheduled' AND job_id IS NULL");
    d.exec("UPDATE tasks SET read_at = completed_at WHERE completed_at IS NOT NULL");
    d.exec("UPDATE tasks SET read_at = NULL WHERE task_id IN (SELECT task_id FROM tasks WHERE status = 'completed' ORDER BY completed_at DESC LIMIT 20)");
    d.exec("UPDATE tasks SET read_at = NULL WHERE task_id IN (SELECT task_id FROM tasks WHERE status = 'failed' ORDER BY completed_at DESC LIMIT 5)");
    const title = d.prepare("UPDATE tasks SET title = ? WHERE task_id = ?");
    const ids = d.prepare("SELECT task_id FROM tasks WHERE job_id IS NULL ORDER BY task_id").all().map((r) => r.task_id);
    ids.forEach((id, i) => title.run(`${VOLUME_TITLES[i % VOLUME_TITLES.length]} (${i + 1})`, id));
    // Four finished tasks match "inbox summary".
    const completed = d.prepare("SELECT task_id FROM tasks WHERE status = 'completed' AND job_id IS NULL ORDER BY completed_at DESC LIMIT 4 OFFSET 40").all();
    completed.forEach((r, i) => title.run(["Inbox summary for Monday", "Inbox summary: billing threads", "Weekly inbox summary", "Inbox summary before the holiday"][i], r.task_id));
    const jobs = d.prepare("SELECT job_id FROM jobs ORDER BY job_id").all();
    const jobTitle = d.prepare("UPDATE jobs SET title = ? WHERE job_id = ?");
    const runTitle = d.prepare("UPDATE tasks SET title = ? WHERE job_id = ?");
    jobs.forEach((r, i) => {
      const name = `${VOLUME_JOBS[i % VOLUME_JOBS.length]}${i >= VOLUME_JOBS.length ? ` ${Math.floor(i / VOLUME_JOBS.length) + 1}` : ""}`;
      jobTitle.run(name, r.job_id);
      runTitle.run(name, r.job_id);
    });
    // Ten of the fifty waiting runs share one hour.
    d.prepare("UPDATE tasks SET scheduled_for = ? WHERE task_id IN (SELECT task_id FROM tasks WHERE status = 'scheduled' ORDER BY task_id LIMIT 10)").run(iso(Math.ceil((ctx.now + 3 * HOUR) / HOUR) * HOUR));
    d.exec("COMMIT");
  });
  const copy = join(ctx.cacheDir, "volume.db");
  cpSync(ctx.db, copy);
  ctx.cache.set("volume", copy);
  await serviceChecked(ctx, 2 * MIN);
  return {};
}

async function jobs200(ctx) {
  mkdirSync(dirname(ctx.db), { recursive: true });
  await seedUiLedger(ctx.db, { empty: true });
  await serviceChecked(ctx, 2 * MIN);
  const template = job(ctx, ["--daily", "--title", "template", "--prompt", "Check the nightly report.", "--cwd", ctx.home]);
  sql(ctx.db, (d) => {
    const tplJob = d.prepare("SELECT * FROM jobs WHERE job_id = ?").get(template);
    const tplTask = d.prepare("SELECT * FROM tasks WHERE task_id = ?").get(tplJob.pending_task_id);
    const insert = (table, row) => {
      const cols = Object.keys(row);
      d.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => row[c]));
    };
    d.exec("BEGIN");
    d.prepare("DELETE FROM tasks WHERE job_id = ?").run(template);
    d.prepare("DELETE FROM jobs WHERE job_id = ?").run(template);
    for (let i = 0; i < 200; i++) {
      const jobId = `job-${String(i + 1).padStart(3, "0")}`;
      const title = `${VOLUME_JOBS[i % VOLUME_JOBS.length]} ${i + 1}`;
      // Every 10th paused, every 25th ended, every 40th failing, the rest planned.
      const status = i % 25 === 24 ? "ended" : i % 10 === 9 ? "paused" : "active";
      const pending = status === "active" ? `${jobId}~1` : null;
      if (pending) insert("tasks", { ...tplTask, task_id: pending, job_id: jobId, title, scheduled_for: iso(ctx.now + (2 + (i % 40)) * HOUR), deadline: iso(ctx.now + (14 + (i % 40)) * HOUR) });
      insert("jobs", { ...tplJob, job_id: jobId, title, status, pending_task_id: pending, last_outcome: i % 40 === 39 ? "failed" : null, consecutive_failures: i % 40 === 39 ? 2 : 0, paused_at: status === "paused" ? iso(ctx.now - 26 * HOUR) : null, ended_at: status === "ended" ? iso(ctx.now - 50 * HOUR) : null, end_reason: status === "ended" ? "count" : null });
    }
    d.exec("COMMIT");
  });
  return {};
}

/** Limit readings on (the QA home turns them off), the OAuth read off: it is the one that reads the Keychain. */
export const USAGE_ENV = { TIDEGAP_USAGE: "", TIDEGAP_USAGE_OAUTH: "0" };

async function usage(ctx) {
  const out = await day(ctx);
  const input = JSON.parse(readFileSync(join(ROOT, "packages/cli/test/fixtures/usage/statusline-input.json"), "utf8"));
  input.rate_limits.five_hour.resets_at = Math.floor((ctx.now + 2 * HOUR) / 1000);
  input.rate_limits.seven_day.resets_at = Math.floor((ctx.now + 4 * 24 * HOUR) / 1000);
  input.session_id = SESSION;
  input.workspace.current_dir = ctx.home;
  runCli(ctx, ["usage", "hook"], { input: JSON.stringify(input), env: USAGE_ENV });
  cpSync(join(ROOT, "packages/cli/test/fixtures/usage/codex-home"), join(ctx.home, ".codex"), { recursive: true });
  return { ...out, env: USAGE_ENV };
}

async function channels(ctx) {
  const out = await day(ctx);
  const sink = await fixture(ctx, FAKE_SINK, ctx.ports.sink);
  const add = (kind, secrets, flags = []) => runCli(ctx, ["channels", "add", kind, "--db", ctx.db, "--secrets-stdin", ...flags], { input: JSON.stringify(secrets) });
  add("webhook", { url: `${sink}/hook` });
  // A second channel, set up and then turned off.
  add("ntfy", { topic: "tidegap-shots" }, ["--server", sink]);
  runCli(ctx, ["channels", "disconnect", "--db", ctx.db, "ntfy"]);
  return { ...out, sink };
}

async function telegram(ctx) {
  const out = await day(ctx);
  const api = await fixture(ctx, FAKE_TELEGRAM, ctx.ports.tg, [ctx.fakeTelegramToken]);
  return { ...out, telegram: api };
}

async function serviceOff(ctx) {
  // ui-seed alone: no unit file, the last check 3 h ago.
  await seedUiLedger(ctx.db, { now: ctx.now });
  return { ids: SEED_IDS };
}

export const SCENARIOS = {
  none: { about: "no ledger and no server", build: undefined },
  fresh: { about: "an empty ledger", build: async (ctx) => (await seedUiLedger(ctx.db, { empty: true }), {}) },
  day: { about: "the ui-seed mix, jobs in every state, a healthy background service", build: day },
  volume: { about: "20,412 finished tasks, 50 waiting, 20 unread results, 5 unread failures", build: volume },
  jobs200: { about: "200 jobs", build: jobs200 },
  "service-off": { about: "the ui-seed mix with the background service off", build: serviceOff },
  usage: { about: "day, with Claude and Codex limit readings", build: usage },
  channels: { about: "day, with a fake channel receiver, a webhook and an ntfy channel (off)", build: channels },
  telegram: { about: "day, with the fake Telegram API", build: telegram },
};
