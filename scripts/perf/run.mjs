#!/usr/bin/env node
// Perf harness: measures every workload in scripts/perf/workloads.mjs on
// synthetic ledgers in an isolated HOME, writes a JSON file and prints a
// short table.
//
//   pnpm perf [--ledgers 0,1k,20k] [--only <ids>] [--runs <n>] [--out <file>]
//             [--compare <baseline.json>] [--check [--process-only]] [--schema 0.29.1]
//             [--target <dir>] [--profile <ids>] [--long] [--offline]
//             [--label <name>] [--keep] [--clean]
//
// --only     comma-separated workload ids; an id ending in "*" is a prefix
// --runs     timed runs per workload (default 7; 1 with --check)
// --out      the result file (default perf-results/<time>.json)
// --compare  print before → after against a result file (a baseline)
// --check    run what the budget files name and print PASS and the measured
//            value of each byte budget, or one line per failed budget and the
//            result path; exit 1 on a failure
// --process-only  with --check: leave out the Node trace budgets (modules,
//            SQL), for a daemon in another language that writes no trace
// --schema   drop every index that fixtures/schema-<v>.sql does not create
//            before each run: the first open after an upgrade from <v>
// --target   measure another built checkout (its CLI, plugin, MCP server,
//            OpenClaw plugin and packages) with this checkout's workloads
// --profile  run each named workload once under --cpu-prof and print the top
//            functions and module top-levels by self time
// --long     the long windows: channels daemon 600 s, page server marks to 180 s
// --offline  skip the workloads that need the npm registry (SKIP lines);
//            --check then prints "PASS (skipped: <ids>)"
// --clean    remove the cached seeded ledgers and exit
//
// A workload runs once with the probes on (counts: PATH shims and the Node
// preload), then --runs times with the probes off under /usr/bin/time (wall,
// CPU with children, peak RSS). Counts do not depend on the machine's load;
// wall numbers do, so they are reported, never enforced.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { constants as osConstants, cpus, loadavg, platform, release, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createQaEnv, FAKE_CLAUDE, FAKE_TELEGRAM, FAKE_TG_TOKEN } from "../qa/env.mjs";
import { explainHot, scanCount } from "./hot-queries.mjs";
import { createShims, programMetrics, readShimLog } from "./probes/path-shims.mjs";
import { budgetTargets, checkBudgets, compare, isWallMetric, loadBudgets, median, round, summarize, table } from "./report.mjs";
import { applySchema, cachedLedger, CACHE_DIR, copyLedger } from "./seed.mjs";
import { allWorkloads } from "./workloads.mjs";

export const PERF_DIR = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(PERF_DIR, "../..");
const PRELOAD = join(PERF_DIR, "probes", "node-preload.mjs");
const SYSTEM_DIRS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const NODE_METRICS = ["modules", "moduleBytes", "builtins", "statements", "rows", "rowBytes", "prepares", "commits", "ledgerOpens", "fileReads", "childProcesses", "fetches"];

export function parseArgs(argv) {
  const opt = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const list = (v) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);
  const check = argv.includes("--check");
  return {
    ledgers: list(opt("--ledgers")),
    only: list(opt("--only")),
    runs: Number(opt("--runs") ?? (check ? 1 : 7)),
    out: opt("--out"),
    compare: opt("--compare"),
    check,
    processOnly: argv.includes("--process-only"),
    schema: opt("--schema"),
    label: opt("--label"),
    target: opt("--target"),
    profile: list(opt("--profile")),
    long: argv.includes("--long"),
    offline: argv.includes("--offline"),
    keep: argv.includes("--keep"),
    clean: argv.includes("--clean"),
    budgets: opt("--budgets") ?? join(PERF_DIR, "budgets"),
    cacheDir: opt("--cache-dir") ?? CACHE_DIR,
  };
}

/** /usr/bin/time: the flags for one output file and the parser of that file, or null when it is missing. */
export function timeTool() {
  const bin = "/usr/bin/time";
  if (!existsSync(bin)) return null;
  if (platform() === "darwin") {
    return {
      bin,
      args: (file) => ["-l", "-o", file],
      parse: (text) => {
        const m = /([\d.]+)\s+real\s+([\d.]+)\s+user\s+([\d.]+)\s+sys/.exec(text);
        const rss = /(\d+)\s+maximum resident set size/.exec(text);
        if (!m) return null;
        return { realMs: Number(m[1]) * 1000, cpuMs: round((Number(m[2]) + Number(m[3])) * 1000), rssMb: rss ? round(Number(rss[1]) / 1048576) : null };
      },
    };
  }
  return {
    bin,
    args: (file) => ["-f", "%e %U %S %M", "-o", file],
    parse: (text) => {
      const m = /([\d.]+) ([\d.]+) ([\d.]+) (\d+)\s*$/.exec(text.trim());
      if (!m) return null;
      return { realMs: Number(m[1]) * 1000, cpuMs: round((Number(m[2]) + Number(m[3])) * 1000), rssMb: round(Number(m[4]) / 1024) };
    },
  };
}

/** Totals of the Node trace lines in `path`: the last line of each pid, summed. Null metrics when no Node process wrote one. */
export function readTrace(path) {
  const last = new Map();
  if (existsSync(path)) {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        const prev = last.get(rec.pid);
        if (!prev || rec.seq > prev.seq) last.set(rec.pid, rec);
      } catch {
        // a torn line from a killed process
      }
    }
  }
  const recs = [...last.values()];
  const metrics = Object.fromEntries(NODE_METRICS.map((k) => [k, recs.length ? recs.reduce((a, r) => (a === null || r[k] === null || r[k] === undefined ? null : a + r[k]), 0) : null]));
  const sql = new Map();
  for (const r of recs) for (const [text, n] of Object.entries(r.sql ?? {})) sql.set(text, (sql.get(text) ?? 0) + n);
  return { metrics, processes: recs.length, sql };
}

function machine() {
  const c = cpus();
  return { platform: platform(), release: release(), arch: process.arch, cpu: c[0]?.model ?? "unknown", cores: c.length, node: process.version };
}

function gitCommit(dir = ROOT) {
  const r = spawnSync("git", ["-C", dir, "rev-parse", "--short", "HEAD"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * The product a run measures: this checkout, or a built checkout given by
 * --target. Its CLI, plugin, MCP server, OpenClaw plugin and packages come
 * from there; the workloads, probes and fixtures stay this checkout's.
 */
export function resolveTarget(dir = ROOT) {
  const root = resolve(dir);
  let version = null;
  try {
    version = JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8")).version ?? null;
  } catch {
    // not a checkout: the missing CLI is reported by the caller
  }
  return {
    root,
    cli: join(root, "packages/cli/dist/index.js"),
    plugin: join(root, "packages/claude-code-plugin"),
    mcpServer: join(root, "packages/mcp-server/dist/server.js"),
    openclaw: join(root, "packages/openclaw-plugin/dist/index.js"),
    version,
    commit: gitCommit(root),
  };
}

/**
 * The workloads a run measures, with their ledgers, and the ids --offline
 * leaves out: `{ selected: [{ w, ledgers }], skipped: [id] }`.
 */
export function selectWorkloads(args, budgetFiles, all = allWorkloads()) {
  const only = args.profile ?? args.only;
  const want = (id) => only.some((o) => (o.endsWith("*") ? id.startsWith(o.slice(0, -1)) : id === o));
  let chosen;
  let ledgersFor = (w) => w.ledgers;
  if (only) chosen = all.filter((w) => want(w.id));
  else if (args.check) {
    const targets = budgetTargets(budgetFiles);
    chosen = all.filter((w) => targets.has(w.id) && !w.ciSkip);
    ledgersFor = (w) => w.ledgers.filter((l) => targets.get(w.id).has(l));
  } else chosen = all;
  const skipped = args.offline ? chosen.filter((w) => w.network).map((w) => w.id) : [];
  const selected = chosen
    .filter((w) => !skipped.includes(w.id))
    .map((w) => ({ w, ledgers: ledgersFor(w).filter((l) => !args.ledgers || l === "-" || args.ledgers.includes(l)) }))
    .filter((x) => x.ledgers.length > 0);
  return { selected, skipped };
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.clean) {
    rmSync(args.cacheDir, { recursive: true, force: true });
    console.log(`removed ${args.cacheDir}`);
    return 0;
  }
  const product = resolveTarget(args.target ?? ROOT);
  const { cli } = product;
  if (!existsSync(cli)) {
    console.log(`FAIL setup: ${cli} is missing; run pnpm build${args.target ? " in the target" : ""}`);
    return 2;
  }
  const budgetFiles = loadBudgets(args.budgets);
  const { selected, skipped } = selectWorkloads(args, budgetFiles);
  for (const id of skipped) console.log(`SKIP ${id}: needs the network`);
  const schemaDdl = args.schema ? readFileSync(join(PERF_DIR, "fixtures", `schema-${args.schema}.sql`), "utf8") : undefined;

  const runDir = join(tmpdir(), "tidegap-perf", `run-${Date.now()}-${randomBytes(3).toString("hex")}`);
  mkdirSync(runDir, { recursive: true });
  const removeRunDir = () => {
    if (args.keep) return;
    rmSync(runDir, { recursive: true, force: true });
    try {
      rmdirSync(dirname(runDir));
    } catch {
      // another run still uses it
    }
  };
  // Long-lived processes register a kill here; an interrupt (Ctrl-C, a CI
  // cancel) runs them all and removes the run dir before exiting.
  const aborts = new Set();
  const onAbort = (fn) => {
    aborts.add(fn);
    return () => aborts.delete(fn);
  };
  const onSignal = (signal) => {
    for (const fn of aborts) {
      try {
        fn();
      } catch {
        // already gone
      }
    }
    removeRunDir();
    process.exit(128 + (osConstants.signals[signal] ?? 1));
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const s of signals) process.on(s, onSignal);
  const binDir = join(runDir, "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, "tidegap"), `#!/bin/sh\nexec node "${cli}" "$@"\n`, { mode: 0o755 });
  symlinkSync(process.execPath, join(binDir, "node"));
  writeFileSync(join(binDir, "claude"), `#!/bin/sh\nexec "${FAKE_CLAUDE}" "$@"\n`, { mode: 0o755 });
  const claudeDir = join(runDir, "claude-bin");
  mkdirSync(claudeDir);
  symlinkSync(existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh", join(claudeDir, "claude"));
  const claudeNodeDir = join(runDir, "claude-node");
  mkdirSync(claudeNodeDir);
  symlinkSync(process.execPath, join(claudeNodeDir, "claude"));

  const homes = new Map();
  const ledgers = new Map();
  const ctx = {
    root: product.root,
    perfDir: PERF_DIR,
    cli,
    node: process.execPath,
    plugin: product.plugin,
    mcpServer: product.mcpServer,
    openclaw: product.openclaw,
    check: args.check,
    long: args.long,
    sessionFixture: join(ROOT, "packages/cli/test/fixtures/fake-claude-session.mjs"),
    fakeTelegram: FAKE_TELEGRAM,
    fakeTgToken: FAKE_TG_TOKEN,
    claudeSh: join(claudeDir, "claude"),
    claudeNode: join(claudeNodeDir, "claude"),
    python: process.env.TIDEGAP_PERF_PYTHON ?? (existsSync(join(ROOT, "packages/core-py/.venv/bin/python")) ? join(ROOT, "packages/core-py/.venv/bin/python") : undefined),
    time: timeTool(),
    onAbort,
    nextPort: freePort,
    programMetrics: (log) => {
      const m = programMetrics(readShimLog(log));
      return { programs: m.programs, nodeStarts: m.nodeStarts, psMultiPid: m.psMultiPid };
    },
    ledgerFile: (label) => ledgers.get(label).path,
    /** The seed's "now" (ms) of a ledger: relative times in a workload follow it, not the cache's age. */
    ledgerAnchor: (label) => ledgers.get(label === "-" ? "0" : label).anchor,
  };

  let exitCode = 0;
  /** Statement texts seen per ledger label in the counting runs, for the hot query plans. */
  const hotSql = new Map();
  try {
    // Homes: one per ledger label, plus one per workload that changes its own state.
    const makeHome = (name) => {
      if (homes.has(name)) return homes.get(name);
      const qa = createQaEnv({ stream: `perf-${name}`, portBase: 48_000 + homes.size * 2, baseDir: runDir });
      const env = { ...qa.env, TZ: "UTC", PATH: [join(qa.home, ".qa-shims"), binDir, ...SYSTEM_DIRS].join(":") };
      delete env.NODE_OPTIONS;
      // A service manager's marks would make a one-shot tick stamp its lines (a GitHub runner sets INVOCATION_ID); a workload that wants the unit's shape sets them itself.
      for (const k of ["INVOCATION_ID", "JOURNAL_STREAM", "XPC_SERVICE_NAME"]) delete env[k];
      const home = { name, home: qa.home, env, qaShims: join(qa.home, ".qa-shims") };
      const r = spawnSync(process.execPath, [cli, "region", "set", "US-MIDA-PJM"], { env, cwd: qa.home, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`region set in ${name}: ${r.stderr.trim()}`);
      homes.set(name, home);
      return home;
    };
    const seedHome = makeHome("seed");
    const templates = {};
    const needed = new Set(["0"]);
    for (const { ledgers: ls } of selected) for (const l of ls) needed.add(l === "-" ? "0" : l);
    for (const label of ["0", "1k", "20k"].filter((l) => needed.has(l))) {
      ledgers.set(label, cachedLedger({ node: process.execPath, cli, env: seedHome.env, home: seedHome.home }, label, { cacheDir: args.cacheDir, templates }));
    }
    const placeLedger = (home, label) => {
      const dest = join(home.home, ".tidegap", "queue.db");
      copyLedger(ledgers.get(label).path, dest);
      if (schemaDdl) applySchema(dest, schemaDdl);
    };
    const homeFor = (w, label) => {
      const ledger = w.home || label === "-" ? "0" : label;
      const name = w.home ?? ledger;
      const fresh = !homes.has(name);
      const home = makeHome(name);
      if (fresh) placeLedger(home, ledger);
      return home;
    };

    const shimDir = join(runDir, "shims");
    // The shims sit in a bin/ beside the real node's include/, as in its install: the plugin's version gate reads node_version.h there.
    const nodeInclude = join(dirname(realpathSync(process.execPath)), "..", "include");
    const shimPathFor = (home) => {
      const dir = join(shimDir, home.name, "bin");
      if (!existsSync(dir)) {
        createShims(dir, [home.qaShims, binDir, ...SYSTEM_DIRS]);
        if (existsSync(nodeInclude)) symlinkSync(nodeInclude, join(shimDir, home.name, "include"));
      }
      return dir;
    };

    const results = [];
    const loadStart = loadavg().map((x) => round(x, 2));
    for (const { w, ledgers: ls } of selected) {
      for (const label of ls) {
        const reason = w.available?.(ctx);
        const base = { id: w.id, ledger: label, area: w.area, title: w.title, reportOnly: !!w.reportOnly };
        if (reason) {
          results.push({ ...base, metrics: {}, notes: [`skipped: ${reason}`] });
          continue;
        }
        const home = homeFor(w, label);
        let state;
        try {
          state = await w.setup?.(ctx, home, label);
          if (args.profile) {
            const p = await profileOne(w, label, home, state, { ctx, placeLedger });
            console.log(p.text);
            results.push({ ...base, metrics: {}, notes: p.notes });
            continue;
          }
          results.push(await measure(w, label, home, state, { ctx, args, runDir, shimPathFor, base, hotSql, placeLedger }));
        } catch (err) {
          results.push({ ...base, metrics: {}, notes: [`error: ${String(err?.message ?? err).split("\n")[0]}`] });
        } finally {
          await w.teardown?.(ctx, home, label, state);
        }
      }
    }

    // Hot query plans per ledger, from the statements the counting runs recorded.
    for (const [label, sqlSet] of hotSql) {
      const home = homes.get(label);
      if (!home) continue;
      const db = join(home.home, ".tidegap", "queue.db");
      const explained = explainHot(db, [...sqlSet]);
      results.push({
        id: "hot-queries",
        ledger: label,
        area: "ledger",
        title: "hot statements whose plan reads the whole tasks table",
        reportOnly: false,
        metrics: { hotQueryScans: scanCount(explained), hotStatements: explained.length },
        notes: explained.map((e) => `${e.scansTasks ? "SCAN" : "ok  "} ${e.id}: ${e.plan}`),
      });
    }

    const report = {
      v: 1,
      label: args.label ?? null,
      createdAt: new Date().toISOString(),
      commit: product.commit,
      version: product.version,
      // The target as a path under this checkout (a committed baseline names no local folder).
      ...(args.target ? { target: relative(ROOT, product.root).startsWith("..") ? basename(product.root) : relative(ROOT, product.root), harnessCommit: gitCommit() } : {}),
      machine: machine(),
      load: { start: loadStart, end: loadavg().map((x) => round(x, 2)) },
      runs: args.runs,
      schema: args.schema ?? "current",
      ledgers: Object.fromEntries([...ledgers].map(([k, v]) => [k, v.summary])),
      ...(skipped.length ? { skipped } : {}),
      results,
    };
    const out = resolve(args.out ?? join(ROOT, "perf-results", `${report.createdAt.replace(/[:.]/g, "-")}.json`));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);

    if (args.profile) {
      console.log(`\nresults: ${out}`);
    } else if (args.check) {
      // With --only or --ledgers, only the budgets of the workloads and ledgers that ran are checked;
      // with --offline, the budgets of the skipped workloads are left out.
      const ran = new Set(results.map((r) => `${r.id}@${r.ledger}`));
      const narrowed = args.only || args.ledgers;
      const checked = budgetFiles.map((f) => ({ ...f, budgets: f.budgets.filter((b) => (narrowed ? ran.has(`${b.workload}@${b.ledger}`) : !skipped.includes(b.workload))) }));
      const { failures } = checkBudgets(results, checked, { processOnly: args.processOnly });
      if (failures.length) {
        for (const f of failures) console.log(`FAIL ${f} results: ${out}`);
        // The notes of a failed workload (what it printed, a poll that missed a commit) say why on a machine whose result file is gone.
        const failed = new Set(failures.map((f) => /^[^/]+\/(\S+@\S+) /.exec(f)?.[1]).filter(Boolean));
        for (const r of results) if (failed.has(`${r.id}@${r.ledger}`)) for (const n of r.notes ?? []) console.log(`  ${r.id}@${r.ledger}: ${n}`);
        exitCode = 1;
      } else console.log([passLine(args.processOnly, skipped), ...byteLines(results, checked)].join("\n"));
    } else {
      console.log(table(results));
      if (args.compare) {
        console.log("");
        console.log(compare(JSON.parse(readFileSync(resolve(args.compare), "utf8")), report));
      }
      console.log(`\nload ${report.load.start.join(" ")} → ${report.load.end.join(" ")}; results: ${out}`);
    }
  } finally {
    for (const s of signals) process.off(s, onSignal);
    removeRunDir();
  }
  return exitCode;
}

async function measure(w, label, home, state, { ctx, args, runDir, shimPathFor, base, hotSql, placeLedger }) {
  const tag = `${w.id}-${label}`.replace(/[^\w-]/g, "_");
  const trace = join(runDir, `trace-${tag}.jsonl`);
  const shimLog = join(runDir, `shims-${tag}.log`);
  rmSync(trace, { force: true });
  writeFileSync(shimLog, "");
  const countEnv = { ...home.env, PATH: shimPathFor(home), NODE_OPTIONS: `--import=${PRELOAD}`, TIDEGAP_PERF_TRACE: trace, TIDEGAP_PERF_SHIM_LOG: shimLog };
  const timeEnv = { ...home.env };
  // Every run starts from the seeded ledger, so counts never depend on what ran before.
  const resetLedger = () => {
    if (!w.home && label !== "-") placeLedger(home, label);
  };
  const metrics = {};
  const notes = [];
  // --check needs only the counting run; timed runs are for the table.
  const timedRuns = args.check ? 0 : Math.min(w.timedRuns ?? args.runs, args.runs);

  if (w.run) {
    resetLedger();
    const counted = await w.run(ctx, home, label, { mode: "count", env: countEnv, shimLog }, state);
    Object.assign(metrics, counted.metrics);
    notes.push(...counted.notes);
    const tr = readTrace(trace);
    // A sampled workload reports its own windows; the whole-life totals would mix in timer polls.
    if (w.node && !w.sampled) for (const [k, v] of Object.entries(tr.metrics)) if (!(k in metrics) || metrics[k] === undefined) metrics[k] = v;
    // The hot query plans cover the paths that run most often (hot-queries.mjs); the sampled resident workloads stay out.
    if (!w.home && !w.sampled && label !== "-") noteSql(hotSql, label, tr.sql);
    const samples = {};
    for (let i = 0; i < timedRuns; i++) {
      resetLedger();
      const timed = await w.run(ctx, home, label, { mode: "time", env: timeEnv }, state);
      for (const [k, v] of Object.entries(timed.metrics)) (samples[k] ??= []).push(v);
      if (i === 0) notes.push(...timed.notes);
    }
    for (const [k, xs] of Object.entries(samples)) {
      if (isWallMetric(k) && xs.length > 1) Object.assign(metrics, summarize(k, xs));
      else metrics[k] = xs[0];
    }
    return { ...base, metrics, notes };
  }

  // A one-shot command line: one counting run, then the timed runs.
  const argv = w.argv(ctx, home, label, state);
  const input = w.stdin?.(ctx, home, label, state) ?? "";
  const ok = w.okExit ?? [0];
  resetLedger();
  await w.beforeRun?.(ctx, home, label, state);
  const r = spawnSync(argv[0], argv.slice(1), { env: countEnv, input, cwd: home.home, maxBuffer: 512 << 20, timeout: 300_000 });
  if (r.error) throw r.error;
  if (!ok.includes(r.status)) notes.push(`exit ${r.status}: ${String(r.stderr ?? "").trim().split("\n").pop()?.slice(0, 200)}`);
  const stdoutBytes = r.stdout?.length ?? 0;
  const stderrBytes = r.stderr?.length ?? 0;
  Object.assign(metrics, ctx.programMetrics(shimLog), { stdoutBytes, stderrBytes });
  if (w.logBytes) {
    metrics.logBytes = stdoutBytes + stderrBytes;
    notes.push(`log: ${JSON.stringify(`${r.stdout ?? ""}${r.stderr ?? ""}`.slice(0, 400))}`);
  }
  const tr = readTrace(trace);
  for (const k of NODE_METRICS) metrics[k] = tr.metrics[k];
  if (!w.node && tr.processes === 0) notes.push("not a Node program: Node-only metrics are n/a");
  if (!w.home && label !== "-") noteSql(hotSql, label, tr.sql);
  if (w.driverMetrics) {
    try {
      const d = JSON.parse(String(r.stdout).trim().split("\n").pop());
      Object.assign(metrics, { statements: d.statements, rows: d.rows, ledgerOpens: d.ledgerOpens });
      notes.push("statements, rows and ledger opens are those of one sweep in a running gateway");
    } catch {
      notes.push("the driver printed no result line");
    }
  }

  const samples = { wallMs: [], cpuMs: [], rssMb: [], driver: [] };
  const timeFile = join(runDir, `time-${tag}.txt`);
  for (let i = 0; i < timedRuns; i++) {
    resetLedger();
    await w.beforeRun?.(ctx, home, label, state);
    const cmd = ctx.time ? [ctx.time.bin, ...ctx.time.args(timeFile), ...argv] : argv;
    rmSync(timeFile, { force: true });
    const t0 = performance.now();
    const t = spawnSync(cmd[0], cmd.slice(1), { env: timeEnv, input, cwd: home.home, maxBuffer: 512 << 20, timeout: 300_000 });
    samples.wallMs.push(performance.now() - t0);
    const usage = ctx.time && existsSync(timeFile) ? ctx.time.parse(readFileSync(timeFile, "utf8")) : null;
    samples.cpuMs.push(usage?.cpuMs ?? null);
    samples.rssMb.push(usage?.rssMb ?? null);
    if (w.driverMetrics) {
      try {
        samples.driver.push(JSON.parse(String(t.stdout).trim().split("\n").pop()));
      } catch {}
    }
  }
  Object.assign(metrics, summarize("wallMs", samples.wallMs));
  metrics.cpuMs = round(median(samples.cpuMs));
  metrics.rssMb = round(median(samples.rssMb));
  if (w.driverMetrics && samples.driver.length) Object.assign(metrics, summarize("sweepMs", samples.driver.map((d) => d.sweepMs)));
  return { ...base, metrics, notes };
}


/**
 * A loopback port that is free now, from the system (an ephemeral port), so
 * two runs at once, the QA gate's ports (47901–47999) and a developer's own
 * servers never meet.
 */
export function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** The --check line when every budget passed. */
export function passLine(processOnly, skipped = []) {
  const parts = [processOnly ? "process-level budgets only" : "", skipped.length ? `skipped: ${skipped.join(", ")}` : ""].filter(Boolean);
  return parts.length ? `PASS (${parts.join("; ")})` : "PASS";
}

/** After PASS, the measured value of each byte budget: a byte budget is set from CI's value, and CI keeps only this log. */
export function byteLines(results, budgetFiles) {
  const got = new Map(results.map((r) => [`${r.id}@${r.ledger}`, r.metrics]));
  return budgetFiles.flatMap(({ area, budgets }) =>
    budgets
      .filter((b) => b.metric.endsWith("Bytes") && "max" in b && got.get(`${b.workload}@${b.ledger}`)?.[b.metric] != null)
      .map((b) => `  ${area}/${b.workload}@${b.ledger} ${b.metric} ${got.get(`${b.workload}@${b.ledger}`)[b.metric]} (max ${b.max})`),
  );
}

/**
 * --profile: one run of `w` under `--cpu-prof` (every Node process it starts
 * writes a profile), then the top functions and module top-levels by self
 * time over those profiles. A daemon writes its profile when it exits on
 * SIGTERM; one killed harder writes none.
 */
async function profileOne(w, label, home, state, { ctx, placeLedger }) {
  const tag = `${w.id}-${label}`.replace(/[^\w-]/g, "_");
  const dir = join(ROOT, "perf-results", "profiles", `${new Date().toISOString().replace(/[:.]/g, "-")}-${tag}`);
  mkdirSync(dir, { recursive: true });
  const env = { ...home.env, NODE_OPTIONS: `--cpu-prof --cpu-prof-dir=${dir}` };
  if (!w.home && label !== "-") placeLedger(home, label);
  await w.beforeRun?.(ctx, home, label, state);
  if (w.run) await w.run(ctx, home, label, { mode: "time", env }, state);
  else {
    const argv = w.argv(ctx, home, label, state);
    spawnSync(argv[0], argv.slice(1), { env, input: w.stdin?.(ctx, home, label, state) ?? "", cwd: home.home, maxBuffer: 512 << 20, timeout: 300_000 });
  }
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".cpuprofile")) : [];
  const top = topSelfTime(files.map((f) => JSON.parse(readFileSync(join(dir, f), "utf8"))), 15);
  const lines = [`profile ${w.id}@${label}: ${files.length} profile(s) in ${dir}`, ...top.map((t) => `  ${String(t.ms).padStart(8)} ms  ${t.name}`)];
  if (!files.length) lines.push("  no profile written (no Node process exited normally)");
  return { text: lines.join("\n"), notes: [`profiles: ${dir}`] };
}

/** `[{ name, ms }]`: self time per function over cpuprofile objects, largest first; a module's top level is named as such. */
export function topSelfTime(profiles, n = 15) {
  const self = new Map();
  for (const p of profiles) {
    const byId = new Map(p.nodes.map((node) => [node.id, node]));
    (p.samples ?? []).forEach((id, i) => {
      const f = byId.get(id)?.callFrame;
      if (!f || f.functionName === "(idle)") return;
      const where = f.url ? ` ${f.url.replace(/^file:\/\//, "")}:${f.lineNumber + 1}` : "";
      const name = f.functionName === "" && f.lineNumber === 0 && f.columnNumber === 0 ? `(module top-level)${where}` : `${f.functionName || "(anonymous)"}${where}`;
      self.set(name, (self.get(name) ?? 0) + (p.timeDeltas?.[i] ?? 0));
    });
  }
  return [...self]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([name, us]) => ({ name, ms: round(us / 1000) }));
}

function noteSql(hotSql, label, sql) {
  if (!sql.size) return;
  if (!hotSql.has(label)) hotSql.set(label, new Set());
  for (const text of sql.keys()) hotSql.get(label).add(text);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
