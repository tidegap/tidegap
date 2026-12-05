// Perf trace preload: `NODE_OPTIONS=--import=<this file>` with
// TIDEGAP_PERF_TRACE=<file>. Without TIDEGAP_PERF_TRACE it does nothing.
//
// Each Node process appends JSON lines to the trace file, one per flush
// (every 250 ms while something changed, and at exit). Every line holds the
// process's running totals, so a reader keeps the last line per pid:
//
//   {"v":1,"pid":…,"ppid":…,"argv":[…],"seq":n,
//    "modules":…,"moduleBytes":…,"builtins":…,
//    "statements":…,"rows":…,"ledgerOpens":…,
//    "childProcesses":…,"children":["ps",…],"fetches":…,
//    "sql":{"<statement text>":<executions>,…}}
//
// This line format is the contract: a daemon in another language that
// writes the same lines gets the same metrics; one that writes none gets
// `n/a` for them, never a pass.
//
// - modules / moduleBytes: distinct file modules (own code and dependencies)
//   and their source bytes; builtins: distinct `node:` modules.
// - statements: SQL executions (`run`, `get`, `all`, `iterate` of a prepared
//   statement, and each `exec`); rows: rows returned to the process;
//   ledgerOpens: database connections that ran at least one statement.
//   node:sqlite exposes no per-statement scan counter, so full scans are
//   caught by query plans (scripts/perf/hot-queries.mjs), not here.
// - childProcesses: child_process calls; fetches: undici and node:http
//   requests (diagnostics channels).
//
// It only counts: it never changes what a call returns or throws.

import { appendFileSync, statSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as nodeModule from "node:module";
import diagnostics from "node:diagnostics_channel";
import { fileURLToPath } from "node:url";

const TRACE = process.env.TIDEGAP_PERF_TRACE;
const COUNTERS = Symbol.for("tidegap.perf.counters");

if (TRACE) install(TRACE);

function install(tracePath) {
  const require = createRequire(import.meta.url);
  const files = new Set();
  const builtins = new Set();
  const c = { moduleBytes: 0, statements: 0, rows: 0, childProcesses: 0, fetches: 0 };
  const connections = new WeakSet();
  let ledgerOpens = 0;
  const children = [];
  const sql = new Map();
  let modulesKnown = typeof nodeModule.registerHooks === "function";
  let seq = 0;
  let dirty = true;

  const SQL_TEXTS = 300;
  const noteSql = (text) => {
    if (typeof text !== "string") return;
    const key = text.replace(/\s+/g, " ").trim().slice(0, 4000);
    if (sql.has(key)) sql.set(key, sql.get(key) + 1);
    else if (sql.size < SQL_TEXTS) sql.set(key, 1);
  };

  // --- modules -----------------------------------------------------------
  const noteModule = (url, source) => {
    if (url.startsWith("node:")) {
      builtins.add(url);
      return;
    }
    if (!url.startsWith("file:") || files.has(url)) return;
    files.add(url);
    dirty = true;
    let bytes = 0;
    if (typeof source === "string") bytes = Buffer.byteLength(source);
    else if (source && typeof source.byteLength === "number") bytes = source.byteLength;
    else {
      try {
        bytes = statSync(fileURLToPath(url)).size;
      } catch {
        bytes = 0;
      }
    }
    c.moduleBytes += bytes;
  };
  if (modulesKnown) {
    try {
      nodeModule.registerHooks({
        load(url, context, nextLoad) {
          const out = nextLoad(url, context);
          noteModule(url, out?.source);
          if (url === "node:sqlite") patchSqlite(process.getBuiltinModule?.("node:sqlite"));
          return out;
        },
      });
    } catch {
      modulesKnown = false;
    }
  }

  // --- SQL ---------------------------------------------------------------
  const patchedStatements = new WeakSet();
  const statementSql = new WeakMap();
  const countRows = (r) => (Array.isArray(r) ? r.length : r === undefined || r === null ? 0 : 1);
  function patchStatementProto(proto) {
    if (!proto || patchedStatements.has(proto)) return;
    patchedStatements.add(proto);
    for (const name of ["run", "get", "all", "iterate"]) {
      const orig = proto[name];
      if (typeof orig !== "function") continue;
      Object.defineProperty(proto, name, {
        configurable: true,
        writable: true,
        value: function (...args) {
          c.statements++;
          dirty = true;
          noteSql(statementSql.get(this) ?? this.sourceSQL ?? this.source);
          const out = orig.apply(this, args);
          if (name === "get" || name === "all") c.rows += countRows(out);
          if (name === "iterate" && out && typeof out[Symbol.iterator] === "function") return countIter(out);
          return out;
        },
      });
    }
  }
  function* countIter(it) {
    for (const row of it) {
      c.rows++;
      yield row;
    }
  }
  const noteConnection = (db) => {
    if (db && typeof db === "object" && !connections.has(db)) {
      connections.add(db);
      ledgerOpens++;
    }
  };
  const patchedDbs = new WeakSet();
  function patchDatabaseProto(proto) {
    if (!proto || patchedDbs.has(proto)) return;
    patchedDbs.add(proto);
    const prepare = proto.prepare;
    if (typeof prepare === "function") {
      Object.defineProperty(proto, "prepare", {
        configurable: true,
        writable: true,
        value: function (text, ...rest) {
          noteConnection(this);
          const stmt = prepare.call(this, text, ...rest);
          if (stmt && typeof stmt === "object") {
            statementSql.set(stmt, text);
            patchStatementProto(Object.getPrototypeOf(stmt));
          }
          return stmt;
        },
      });
    }
    const exec = proto.exec;
    if (typeof exec === "function") {
      Object.defineProperty(proto, "exec", {
        configurable: true,
        writable: true,
        value: function (text, ...rest) {
          noteConnection(this);
          c.statements++;
          dirty = true;
          noteSql(text);
          return exec.call(this, text, ...rest);
        },
      });
    }
  }
  function patchSqlite(mod) {
    patchDatabaseProto(mod?.DatabaseSync?.prototype);
  }
  function patchBetterSqlite(mod) {
    patchDatabaseProto((mod?.default ?? mod)?.prototype);
  }
  // CommonJS loads (createRequire, which the core uses) and getBuiltinModule.
  const Module = require("node:module");
  const load = Module._load;
  if (typeof load === "function") {
    Module._load = function (request, ...rest) {
      const out = load.call(this, request, ...rest);
      if (request === "node:sqlite") patchSqlite(out);
      else if (request === "better-sqlite3") patchBetterSqlite(out);
      return out;
    };
  }
  if (typeof process.getBuiltinModule === "function") {
    const getBuiltin = process.getBuiltinModule.bind(process);
    process.getBuiltinModule = (id) => {
      const out = getBuiltin(id);
      if (id === "node:sqlite" || id === "sqlite") patchSqlite(out);
      return out;
    };
  }

  // --- child processes ---------------------------------------------------
  const cp = require("node:child_process");
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]) {
    const orig = cp[name];
    if (typeof orig !== "function") continue;
    const count = (fn) =>
      function (file, ...rest) {
        c.childProcesses++;
        dirty = true;
        if (children.length < 200) children.push(String(file).split(/[\s/]/).filter(Boolean).pop() ?? String(file));
        return fn.call(this, file, ...rest);
      };
    const counted = count(orig);
    // Keep util.promisify.custom, so promisify(exec) still resolves { stdout, stderr }.
    for (const sym of Object.getOwnPropertySymbols(orig)) {
      const d = Object.getOwnPropertyDescriptor(orig, sym);
      Object.defineProperty(counted, sym, typeof d.value === "function" ? { ...d, value: count(d.value) } : d);
    }
    cp[name] = counted;
  }
  syncBuiltinESMExports();

  // --- network -----------------------------------------------------------
  const onRequest = () => {
    c.fetches++;
    dirty = true;
  };
  diagnostics.subscribe("undici:request:create", onRequest);
  diagnostics.subscribe("http.client.request.start", onRequest);

  // --- output ------------------------------------------------------------
  const snapshot = () => ({
    modules: modulesKnown ? files.size : null,
    moduleBytes: modulesKnown ? c.moduleBytes : null,
    builtins: modulesKnown ? builtins.size : null,
    statements: c.statements,
    rows: c.rows,
    ledgerOpens,
    childProcesses: c.childProcesses,
    fetches: c.fetches,
  });
  globalThis[COUNTERS] = snapshot;
  const flush = () => {
    if (!dirty) return;
    dirty = false;
    const line = {
      v: 1,
      pid: process.pid,
      ppid: process.ppid,
      argv: process.argv.slice(1, 6).map((a) => String(a).slice(0, 200)),
      seq: ++seq,
      ...snapshot(),
      children: [...children],
      sql: Object.fromEntries(sql),
    };
    try {
      appendFileSync(tracePath, `${JSON.stringify(line)}\n`);
    } catch {
      // A trace that cannot be written leaves the metrics n/a.
    }
  };
  setInterval(flush, 250).unref();
  process.on("exit", flush);
}
