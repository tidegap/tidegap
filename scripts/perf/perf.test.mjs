// Tests for the perf harness: seeds, probes, the budget check and the
// isolation. Run: node --test scripts/perf/perf.test.mjs (after pnpm build).

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";

import { createQaEnv } from "../qa/env.mjs";
import { createShims, programMetrics, readShimLog } from "./probes/path-shims.mjs";
import { checkBudgets, compare, isNodeTraceMetric, isWallMetric } from "./report.mjs";
import { byteLines, passLine, readTrace, resolveTarget, selectWorkloads, topSelfTime } from "./run.mjs";
import { sampleTrace, traceDiff } from "./workloads.mjs";
import { SEED_HOME, freshLedger, ledgerSummary, seedInto, stableDetails, stableReceipt, templateRows } from "./seed.mjs";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, "../..");
const CLI = join(ROOT, "packages/cli/dist/index.js");
const PRELOAD = join(here, "probes/node-preload.mjs");
const RUN = join(here, "run.mjs");

let work;
before(() => {
  if (!existsSync(CLI)) throw new Error(`build first: ${CLI} is missing`);
  work = mkdtempSync(join(tmpdir(), "tidegap-perf-test-"));
});
after(() => rmSync(work, { recursive: true, force: true }));

test("seeding twice with the same arguments gives the same counts and content hash", () => {
  const qa = createQaEnv({ stream: "perf-seed-test", portBase: 48_500, baseDir: work });
  const ctx = { node: process.execPath, cli: CLI, env: { ...qa.env, TZ: "UTC" }, home: qa.home };
  const tpl = templateRows(ctx);
  const anchor = Date.parse("2026-12-05T12:00:00Z");
  const summaries = ["a", "b"].map((n) => {
    const path = join(work, `seed-${n}.db`);
    freshLedger(ctx, path);
    seedInto(path, tpl, 400, { jobs: true, anchor });
    return ledgerSummary(path);
  });
  assert.deepEqual(summaries[0].statuses, { cancelled: 8, completed: 340, failed: 32, scheduled: 70 });
  assert.equal(summaries[0].unread, 36);
  assert.equal(summaries[0].jobs, 50);
  for (const k of ["tasks", "statuses", "unread", "jobs", "events", "contentHash"]) assert.deepEqual(summaries[1][k], summaries[0][k], k);
  // A home under a link (/var -> /private/var on a Mac): the template holds the real path, and its link path is a suffix of it.
  const linked = join(work, "seed-linked.db");
  freshLedger(ctx, linked);
  seedInto(linked, { ...tpl, homes: ["/var/h", "/private/var/h"], task: { ...tpl.task, origin_cwd: "/private/var/h/work" } }, 400, { jobs: true, anchor });
  const db = new DatabaseSync(linked, { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT DISTINCT origin_cwd FROM tasks WHERE job_id IS NULL").all().map((r) => r.origin_cwd), [`${SEED_HOME}/work`]);
  } finally {
    db.close();
  }
});

test("the preload counts exactly 3 statements and 2 returned rows for a scripted 3-statement run", () => {
  const trace = join(work, "trace-3.jsonl");
  const script = [
    "const { DatabaseSync } = require('node:sqlite');",
    "const db = new DatabaseSync(':memory:');",
    "db.exec('CREATE TABLE t (x INTEGER)');",
    "db.prepare('INSERT INTO t (x) VALUES (1), (2)').run();",
    "db.prepare('SELECT x FROM t').all();",
  ].join("\n");
  const r = spawnSync(process.execPath, ["--import", PRELOAD, "-e", script], { env: { ...process.env, TIDEGAP_PERF_TRACE: trace }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const { metrics, processes } = readTrace(trace);
  assert.equal(processes, 1);
  assert.equal(metrics.statements, 3);
  assert.equal(metrics.rows, 2);
  assert.equal(metrics.ledgerOpens, 1);
});

/** Runs `script` (CommonJS) under the preload with a trace file; returns the trace path and the result. */
function traced(name, script, env = {}) {
  const trace = join(work, `trace-${name}.jsonl`);
  const r = spawnSync(process.execPath, ["--import", PRELOAD, "-e", script], { env: { ...process.env, TIDEGAP_PERF_TRACE: trace, ...env }, encoding: "utf8" });
  return { trace, r };
}

test("rowBytes of a scripted SELECT 'abc', 5, x'0102' is 3 + 8 + 2; prepares count one per prepare call", () => {
  const { trace, r } = traced("rowbytes", "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(':memory:'); const s = db.prepare(\"SELECT 'abc', 5, x'0102'\"); s.get(); db.prepare('SELECT 1');");
  assert.equal(r.status, 0, r.stderr);
  const { metrics } = readTrace(trace);
  assert.equal(metrics.rowBytes, 13);
  assert.equal(metrics.rows, 1);
  assert.equal(metrics.prepares, 2);
});

test("commits count transactions that wrote: an auto-committed write and a written BEGIN…COMMIT, never a read transaction", () => {
  const script = [
    "const { DatabaseSync } = require('node:sqlite');",
    "const db = new DatabaseSync(':memory:');",
    "db.exec('CREATE TABLE t (x INTEGER)');",
    "db.prepare('INSERT INTO t (x) VALUES (1)').run();",
    "db.exec('BEGIN'); db.prepare('INSERT INTO t (x) VALUES (2)').run(); db.prepare('UPDATE t SET x = 3 WHERE x = 2').run(); db.exec('COMMIT');",
    "db.exec('BEGIN'); db.prepare('SELECT * FROM t').all(); db.exec('COMMIT');",
    "db.prepare('UPDATE t SET x = 9 WHERE x = 100').run();",
  ].join("\n");
  const { trace, r } = traced("commits", script);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readTrace(trace).metrics.commits, 2);
});

test("a SIGUSR2 sample of a running process gives the counts of the statements run before it, and the end line the rest", async () => {
  const trace = join(work, "trace-sample.jsonl");
  const script = [
    "const { DatabaseSync } = require('node:sqlite');",
    "const db = new DatabaseSync(':memory:');",
    "db.prepare('SELECT 1').get(); db.prepare('SELECT 2').get();",
    "process.stdout.write('ready\\n');",
    "process.stdin.once('data', () => { db.prepare('SELECT 3').get(); process.exit(0); });",
  ].join("\n");
  const child = spawn(process.execPath, ["--import", PRELOAD, "-e", script], { env: { ...process.env, TIDEGAP_PERF_TRACE: trace }, stdio: ["pipe", "pipe", "inherit"] });
  await new Promise((r) => child.stdout.once("data", r));
  // The first line comes from the 250 ms flush; only then is the process sampled.
  for (let i = 0; i < 100 && !existsSync(trace); i++) await new Promise((r) => setTimeout(r, 50));
  const sample = await sampleTrace(trace, child.pid);
  assert.equal(sample.statements, 2);
  assert.equal(sample.rows, 2);
  const exited = new Promise((r) => child.once("exit", r));
  child.stdin.write("go\n");
  await exited;
  assert.equal(readTrace(trace).metrics.statements, 3);
});

test("the preload adds no SIGUSR2 handler without TIDEGAP_PERF_TRACE, and one with it", () => {
  const count = (env) => spawnSync(process.execPath, ["--import", PRELOAD, "-e", "process.stdout.write(String(process.listenerCount('SIGUSR2')))"], { env, encoding: "utf8" }).stdout;
  const { TIDEGAP_PERF_TRACE: _unset, ...plain } = process.env;
  assert.equal(count(plain), "0");
  assert.equal(count({ ...plain, TIDEGAP_PERF_TRACE: join(work, "trace-handler.jsonl") }), "1");
});

test("traceDiff leaves the data_version polls out and names the statements on tasks, task_events and jobs", () => {
  const a = { statements: 10, rows: 10, rowBytes: 80, commits: 0, sql: { "PRAGMA data_version": 10 }, sqlRows: { "PRAGMA data_version": [10, 80] } };
  const b = {
    statements: 15,
    rows: 1015,
    rowBytes: 9040,
    commits: 1,
    sql: { "PRAGMA data_version": 13, "SELECT * FROM tasks ORDER BY enqueued_at": 1, "SELECT value FROM meta WHERE key = ?": 1 },
    sqlRows: { "PRAGMA data_version": [13, 104], "SELECT * FROM tasks ORDER BY enqueued_at": [1000, 8000], "SELECT value FROM meta WHERE key = ?": [2, 16] },
  };
  const d = traceDiff(a, b);
  assert.equal(d.polls, 3);
  assert.equal(d.statements, 2);
  assert.equal(d.taskStatements, 1);
  assert.equal(d.rows, 1002);
  assert.equal(d.rowBytes, 8936);
  assert.equal(d.commits, 1);
  assert.equal(traceDiff(undefined, b).statements, null);
});

test("--offline leaves out the workloads that need the network; without it they run", () => {
  const all = [
    { id: "install-unpacked-cli", network: true, ledgers: ["-"] },
    { id: "cli-version", ledgers: ["-"] },
  ];
  const budgets = [{ area: "x", budgets: [{ workload: "install-unpacked-cli", ledger: "-", metric: "m", max: 1 }, { workload: "cli-version", ledger: "-", metric: "m", max: 1 }] }];
  const offline = selectWorkloads({ check: true, offline: true }, budgets, all);
  assert.deepEqual(offline.skipped, ["install-unpacked-cli"]);
  assert.deepEqual(offline.selected.map((x) => x.w.id), ["cli-version"]);
  const online = selectWorkloads({ check: true }, budgets, all);
  assert.deepEqual(online.skipped, []);
  assert.deepEqual(online.selected.map((x) => x.w.id), ["install-unpacked-cli", "cli-version"]);
  assert.equal(passLine(false, ["install-unpacked-cli"]), "PASS (skipped: install-unpacked-cli)");
  assert.equal(passLine(false), "PASS");
});

test("after PASS, --check prints the measured value of each byte budget, and nothing for counts, equals and n/a", () => {
  const results = [
    { id: "pack-cli", ledger: "-", metrics: { tarballBytes: 952000, files: 104 } },
    { id: "cli-plan", ledger: "-", metrics: { moduleBytes: null } },
  ];
  const files = [
    { area: "packages", budgets: [{ workload: "pack-cli", ledger: "-", metric: "tarballBytes", max: 971974 }, { workload: "pack-cli", ledger: "-", metric: "files", equals: 104 }] },
    { area: "cli-start", budgets: [{ workload: "cli-plan", ledger: "-", metric: "moduleBytes", max: 997358 }] },
  ];
  assert.deepEqual(byteLines(results, files), ["  packages/pack-cli@- tarballBytes 952000 (max 971974)"]);
});

test("--target takes the product paths and the version from another tree", () => {
  const tree = join(work, "target-tree");
  mkdirSync(join(tree, "packages/cli/dist"), { recursive: true });
  writeFileSync(join(tree, "packages/cli/package.json"), JSON.stringify({ name: "@tidegap/cli", version: "9.8.7" }));
  const t = resolveTarget(tree);
  assert.equal(t.version, "9.8.7");
  assert.equal(t.cli, join(tree, "packages/cli/dist/index.js"));
  assert.equal(t.mcpServer, join(tree, "packages/mcp-server/dist/server.js"));
  assert.equal(t.plugin, join(tree, "packages/claude-code-plugin"));
});

test("--profile ranks self time per function and names a module's top level", () => {
  const profile = {
    nodes: [
      { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: -1, columnNumber: -1 } },
      { id: 2, callFrame: { functionName: "", url: "file:///p/program.js", lineNumber: 0, columnNumber: 0 } },
      { id: 3, callFrame: { functionName: "listTasks", url: "file:///p/program.js", lineNumber: 41, columnNumber: 2 } },
      { id: 4, callFrame: { functionName: "(idle)", url: "", lineNumber: -1, columnNumber: -1 } },
    ],
    samples: [2, 3, 3, 4],
    timeDeltas: [1000, 2000, 3000, 9000],
  };
  assert.deepEqual(topSelfTime([profile], 2), [
    { name: "listTasks /p/program.js:42", ms: 5 },
    { name: "(module top-level) /p/program.js:1", ms: 1 },
  ]);
});

test("time and memory readings are never enforced; prefixed trace counts are left out by --process-only", () => {
  for (const m of ["summaryCpuMs", "commitCpuMs", "rssMb60s", "footprintMb3s", "heapUsedMb", "refreshMs"]) assert.ok(isWallMetric(m), m);
  for (const m of ["idleTaskRows", "summaryRowBytes", "staticFileReads", "rowBytes", "commits"]) assert.ok(!isWallMetric(m) && isNodeTraceMetric(m), m);
  for (const m of ["staticBytes", "clientTaskEvents", "eventBytes", "logBytes"]) assert.ok(!isWallMetric(m) && !isNodeTraceMetric(m), m);
  const results = [{ id: "w", ledger: "0", metrics: { idleTaskRows: 9, rssMb60s: 900 } }];
  const budgets = [{ area: "ui", budgets: [{ workload: "w", ledger: "0", metric: "idleTaskRows", max: 1 }, { workload: "w", ledger: "0", metric: "rssMb60s", max: 1 }] }];
  assert.equal(checkBudgets(results, budgets).failures.length, 1);
  assert.deepEqual(checkBudgets(results, budgets, { processOnly: true }).failures, []);
});

test("--compare names a workload skipped on one side (python-import without a venv) instead of leaving it out", () => {
  const before = { results: [{ id: "python-import", ledger: "-", metrics: {}, notes: ["skipped: no core-py venv"] }, { id: "cli-version", ledger: "-", metrics: { modules: 3 }, notes: [] }] };
  const after = { results: [{ id: "python-import", ledger: "-", metrics: { modules: 40 }, notes: [] }, { id: "cli-version", ledger: "-", metrics: { modules: 2 }, notes: [] }] };
  const out = compare(before, after);
  assert.match(out, /^python-import\s+-\s+\(all\)\s+skipped: no core-py venv\s+measured$/m);
  assert.doesNotMatch(out, /python-import\s+-\s+modules/);
  assert.match(out, /^cli-version\s+-\s+modules\s+3\s+2\s+-33\.3%$/m);
});

test("the seeded receipt carries no value that follows the seeding time: two template runs give rows of the same bytes", () => {
  const a = { taskId: "t-1", durationMs: 9, estimatedCarbonGCo2: 0.7, actualCarbonGCo2: 0.4, deltaPct: -42.9, intensityGCo2PerKwh: 512, models: [{ model: "m", carbonGCo2: 0.34 }], signature: "x" };
  const b = { ...a, durationMs: 120, estimatedCarbonGCo2: 0.8, deltaPct: -50, intensityGCo2PerKwh: 477, models: [{ model: "m", carbonGCo2: 0.2 }] };
  assert.equal(stableReceipt(JSON.stringify(a)), stableReceipt(JSON.stringify(b)));
  assert.equal("durationMs" in JSON.parse(stableReceipt(JSON.stringify({ signature: "x" }))), false);
});

test("the seeded dispatched event carries no value of the machine: two sleep counters and process ids give details of the same bytes", () => {
  const a = { cwd: "/home/perf/work", sleep: { boot_at: 1797006109830, slept_ms: 8678088.20979172 }, tick: { id: "t", pid: 50034, started_at: "x" } };
  const b = { ...a, sleep: { boot_at: 1797000000001, slept_ms: 12.5 }, tick: { ...a.tick, pid: 812 } };
  assert.equal(stableDetails(JSON.stringify(a)), stableDetails(JSON.stringify(b)));
  assert.equal(stableDetails('{"provider":"claude-code"}'), '{"provider":"claude-code"}');
});

test("the preload keeps what child_process calls return: promisify(execFile) still resolves { stdout, stderr }", () => {
  const trace = join(work, "trace-cp.jsonl");
  const script = "require('node:util').promisify(require('node:child_process').execFile)('/bin/echo', ['hi']).then((r) => process.stdout.write(JSON.stringify(r)));";
  const r = spawnSync(process.execPath, ["--import", PRELOAD, "-e", script], { env: { ...process.env, TIDEGAP_PERF_TRACE: trace }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { stdout: "hi\n", stderr: "" });
  assert.equal(readTrace(trace).metrics.childProcesses, 1);
});

test("the PATH shims count 4 programs for a scripted sh -c 'tr | sed | grep'", () => {
  const dir = join(work, "shims");
  const log = join(work, "shims.log");
  writeFileSync(log, "");
  createShims(dir, ["/usr/bin", "/bin"]);
  const r = spawnSync("sh", ["-c", "printf 'a\\n' | tr a b | sed s/b/c/ | grep c"], { env: { PATH: dir, TIDEGAP_PERF_SHIM_LOG: log }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "c\n");
  const m = programMetrics(readShimLog(log));
  assert.equal(m.programs, 4);
  assert.deepEqual(m.byName, { sh: 1, tr: 1, sed: 1, grep: 1 });
});

test("ps calls that name more than one pid are counted apart", () => {
  const m = programMetrics([
    { name: "ps", args: "-o pid=,ppid= -p 100 -p 200" },
    { name: "ps", args: "-o uid=,ppid=,comm= -p 100" },
    { name: "node", args: "cli.js" },
  ]);
  assert.equal(m.psMultiPid, 1);
  assert.equal(m.nodeStarts, 1);
});

test("the budget check: above the maximum, a missing metric and n/a fail by name; a wall metric is never enforced", () => {
  const results = [{ id: "w", ledger: "0", metrics: { programs: 5, modules: null, wallMs: 900 } }];
  const budget = (metric, max, workload = "w") => [{ area: "hooks", budgets: [{ workload, ledger: "0", metric, max }] }];
  assert.deepEqual(checkBudgets(results, budget("programs", 5)).failures, []);
  assert.match(checkBudgets(results, budget("programs", 4)).failures[0], /hooks\/w@0 programs: 5 > 4/);
  assert.match(checkBudgets(results, budget("statements", 10)).failures[0], /statements: missing metric/);
  assert.match(checkBudgets(results, budget("modules", 10)).failures[0], /modules: n\/a/);
  assert.match(checkBudgets(results, budget("programs", 5, "gone")).failures[0], /gone@0 programs: no result/);
  // An `equals` budget matches exactly: a list of names, not a maximum.
  const named = [{ id: "w", ledger: "0", metrics: { names: "a, b" } }];
  const equals = (value) => [{ area: "packages", budgets: [{ workload: "w", ledger: "0", metric: "names", equals: value }] }];
  assert.deepEqual(checkBudgets(named, equals("a, b")).failures, []);
  assert.match(checkBudgets(named, equals("a")).failures[0], /packages\/w@0 names: a, b != a/);
  const wall = checkBudgets(results, budget("wallMs", 1));
  assert.deepEqual(wall.failures, []);
  assert.match(wall.notes[0], /never enforced/);
  // --process-only leaves the Node trace metrics out, for a program that writes no trace.
  const processOnly = checkBudgets(results, [{ area: "cli-start", budgets: [{ workload: "w", ledger: "0", metric: "modules", max: 10 }, { workload: "w", ledger: "0", metric: "programs", max: 4 }] }], { processOnly: true });
  assert.equal(processOnly.failures.length, 1);
  assert.match(processOnly.failures[0], /programs: 5 > 4/);
  assert.match(processOnly.notes[0], /modules: a Node trace metric, not checked/);
});

/** Every file under `dir` with its size, mtime and content hash. */
function fingerprint(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else out.push(`${p} ${st.size} ${st.mtimeMs} ${createHash("sha256").update(readFileSync(p)).digest("hex")}`);
    }
  };
  walk(dir);
  return out.join("\n");
}

test("a run against a non-Node program prints n/a for Node-only metrics; --check fails on an enforced n/a by name; HOME stays untouched", () => {
  const sentinel = join(work, "sentinel-home");
  mkdirSync(join(sentinel, ".tidegap"), { recursive: true });
  mkdirSync(join(sentinel, ".claude"), { recursive: true });
  writeFileSync(join(sentinel, ".tidegap", "queue.db"), "not a ledger");
  writeFileSync(join(sentinel, ".claude", "settings.json"), "{}");
  const budgets = join(work, "budgets");
  mkdirSync(budgets, { recursive: true });
  writeFileSync(join(budgets, "hooks.json"), JSON.stringify({ area: "hooks", budgets: [{ workload: "cron-guard-167b", ledger: "-", metric: "modules", max: 100 }] }));
  // The resident workloads too: the page server, the MCP server and the channels daemon (it installs and pairs).
  const roomy = (workload, ledger, metric) => ({ workload, ledger, metric, max: 1e12 });
  writeFileSync(
    join(budgets, "resident.json"),
    JSON.stringify({ area: "resident", budgets: [roomy("ui-static", "0", "staticBytes"), roomy("ui-app-poll", "0", "summaryRows"), roomy("mcp-schedule", "0", "scheduleRows"), roomy("channels-idle", "-", "moduleBytes")] }),
  );
  const beforeRun = fingerprint(sentinel);
  const out = join(work, "check.json");
  const r = spawnSync(process.execPath, [RUN, "--check", "--budgets", budgets, "--cache-dir", join(work, "cache"), "--out", out], {
    env: { ...process.env, HOME: sentinel, USERPROFILE: sentinel },
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^FAIL hooks\/cron-guard-167b@- modules: n\/a .* results: /m);
  assert.doesNotMatch(r.stdout, /FAIL resident\//);
  const report = JSON.parse(readFileSync(out, "utf8"));
  const res = report.results.find((x) => x.id === "cron-guard-167b");
  assert.equal(res.metrics.modules, null);
  assert.ok(res.metrics.programs > 0);
  assert.equal(fingerprint(sentinel), beforeRun);
});

test("--check --offline skips a workload that needs the network, says so, and passes", () => {
  const budgets = join(work, "budgets-offline");
  mkdirSync(budgets, { recursive: true });
  writeFileSync(join(budgets, "packages.json"), JSON.stringify({ area: "packages", budgets: [{ workload: "install-unpacked-cli", ledger: "-", metric: "installPackages", max: 1 }] }));
  const r = spawnSync(process.execPath, [RUN, "--check", "--offline", "--budgets", budgets, "--cache-dir", join(work, "cache"), "--out", join(work, "offline.json")], { encoding: "utf8", timeout: 120_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^SKIP install-unpacked-cli: needs the network$/m);
  assert.match(r.stdout, /^PASS \(skipped: install-unpacked-cli\)$/m);
});
