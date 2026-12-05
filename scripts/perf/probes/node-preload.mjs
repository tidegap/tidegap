// Perf trace preload: `NODE_OPTIONS=--import=<this file>` with
// TIDEGAP_PERF_TRACE=<file>. Without TIDEGAP_PERF_TRACE it does nothing.
//
// Each Node process appends JSON lines to the trace file, one per flush
// (every 250 ms while something changed, at exit, and on SIGUSR2 even when
// nothing changed). Every line holds the process's running totals, so a
// reader keeps the last line per pid, and a resident workload samples a
// daemon twice with SIGUSR2 and takes the difference:
//
//   {"v":1,"pid":…,"ppid":…,"argv":[…],"seq":n,
//    "modules":…,"moduleBytes":…,"builtins":…,
//    "statements":…,"rows":…,"rowBytes":…,"prepares":…,"commits":…,
//    "ledgerOpens":…,"fileReads":…,"heapUsedMb":…,
//    "childProcesses":…,"children":["ps",…],"fetches":…,
//    "sql":{"<statement text>":<executions>,…},
//    "sqlRows":{"<statement text>":[<rows>,<rowBytes>],…}}
//
// This line format is the contract: a daemon in another language that
// writes the same lines gets the same metrics; one that writes none gets
// `n/a` for them, never a pass.
//
// - modules / moduleBytes: distinct file modules (own code and dependencies)
//   and their source bytes; builtins: distinct `node:` modules.
// - statements: SQL executions (`run`, `get`, `all`, `iterate` of a prepared
//   statement, and each `exec`); rows: rows returned to the process;
//   rowBytes: bytes of the values in those rows (text as UTF-8, a blob its
//   length, a number 8, NULL 0); prepares: `prepare` calls; commits:
//   transactions that wrote (a `COMMIT` after a write, or a write outside a
//   transaction); ledgerOpens: database connections that ran at least one
//   statement; sql / sqlRows: executions, rows and rowBytes per statement
//   text (the first 300 texts), for attribution.
// - fileReads: `readFile`, `readFileSync` and `createReadStream` calls.
// - heapUsedMb: the V8 heap in use when the line was written (reported only).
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
  const c = { moduleBytes: 0, statements: 0, rows: 0, rowBytes: 0, prepares: 0, commits: 0, fileReads: 0, childProcesses: 0, fetches: 0 };
  const connections = new WeakSet();
  let ledgerOpens = 0;
  const children = [];
  const sql = new Map();
  const sqlRows = new Map();
  let modulesKnown = typeof nodeModule.registerHooks === "function";
  let seq = 0;
  let dirty = true;

  const SQL_TEXTS = 300;
  const sqlKey = (text) => (typeof text === "string" ? text.replace(/\s+/g, " ").trim().slice(0, 4000) : undefined);
  const noteSql = (key) => {
    if (key === undefined) return;
    if (sql.has(key)) sql.set(key, sql.get(key) + 1);
    else if (sql.size < SQL_TEXTS) sql.set(key, 1);
  };
  const noteRows = (key, rows, bytes) => {
    c.rows += rows;
    c.rowBytes += bytes;
    if (key === undefined || !sql.has(key)) return;
    const t = sqlRows.get(key) ?? [0, 0];
    t[0] += rows;
    t[1] += bytes;
    sqlRows.set(key, t);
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
  const statementDb = new WeakMap();
  /** Per connection: an open transaction and whether it wrote. */
  const txns = new WeakMap();
  // A data write by text, for `exec` and `get`/`all` (which report no change count); schema statements are left out.
  const WRITE = /^\s*(?:WITH\b[\s\S]*?\b)?(?:INSERT|UPDATE|DELETE|REPLACE)\b/i;
  const valueBytes = (v) => {
    if (v === null || v === undefined) return 0;
    if (typeof v === "string") return Buffer.byteLength(v);
    if (typeof v === "number" || typeof v === "bigint") return 8;
    if (typeof v.byteLength === "number") return v.byteLength;
    return 0;
  };
  const rowBytes = (row) => {
    if (row === null || typeof row !== "object") return valueBytes(row);
    if (ArrayBuffer.isView(row)) return row.byteLength;
    let n = 0;
    for (const v of Array.isArray(row) ? row : Object.values(row)) n += valueBytes(v);
    return n;
  };
  /** A transaction boundary or a write on `db`: counts a commit when something was written. */
  const noteTxn = (db, text, changed) => {
    if (!db || typeof text !== "string") return;
    const t = txns.get(db) ?? { open: false, wrote: false };
    txns.set(db, t);
    if (/^\s*BEGIN\b/i.test(text)) {
      t.open = true;
      t.wrote = false;
    } else if (/^\s*(?:COMMIT|END)\b/i.test(text)) {
      if (t.open && t.wrote) c.commits++;
      t.open = false;
      t.wrote = false;
    } else if (/^\s*ROLLBACK\b(?!\s+TO\b)/i.test(text)) {
      t.open = false;
      t.wrote = false;
    } else if (changed) {
      if (t.open) t.wrote = true;
      else c.commits++;
    }
  };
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
          const text = statementSql.get(this) ?? this.sourceSQL ?? this.source;
          const key = sqlKey(text);
          noteSql(key);
          const out = orig.apply(this, args);
          if (name === "get") noteRows(key, out === undefined || out === null ? 0 : 1, out === undefined || out === null ? 0 : rowBytes(out));
          else if (name === "all") noteRows(key, Array.isArray(out) ? out.length : 0, Array.isArray(out) ? out.reduce((n, r) => n + rowBytes(r), 0) : 0);
          else if (name === "run") noteTxn(statementDb.get(this), text, Number(out?.changes ?? 0) > 0);
          if (name !== "run" && typeof text === "string" && WRITE.test(text)) noteTxn(statementDb.get(this), text, true);
          if (name === "iterate" && out && typeof out[Symbol.iterator] === "function") return countIter(out, key);
          return out;
        },
      });
    }
  }
  function* countIter(it, key) {
    for (const row of it) {
      noteRows(key, 1, rowBytes(row));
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
          c.prepares++;
          dirty = true;
          const stmt = prepare.call(this, text, ...rest);
          if (stmt && typeof stmt === "object") {
            statementSql.set(stmt, text);
            statementDb.set(stmt, this);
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
          noteSql(sqlKey(text));
          const out = exec.call(this, text, ...rest);
          noteTxn(this, text, typeof text === "string" && WRITE.test(text));
          return out;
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

  // --- file reads ----------------------------------------------------------
  const fs = require("node:fs");
  const countRead = (fn) =>
    function (...args) {
      c.fileReads++;
      dirty = true;
      return fn.apply(this, args);
    };
  for (const name of ["readFile", "readFileSync", "createReadStream"]) {
    const orig = fs[name];
    if (typeof orig !== "function") continue;
    const counted = countRead(orig);
    for (const sym of Object.getOwnPropertySymbols(orig)) Object.defineProperty(counted, sym, Object.getOwnPropertyDescriptor(orig, sym));
    fs[name] = counted;
  }
  if (typeof fs.promises?.readFile === "function") fs.promises.readFile = countRead(fs.promises.readFile);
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
    rowBytes: c.rowBytes,
    prepares: c.prepares,
    commits: c.commits,
    ledgerOpens,
    fileReads: c.fileReads,
    childProcesses: c.childProcesses,
    fetches: c.fetches,
  });
  globalThis[COUNTERS] = snapshot;
  const flush = (force = false) => {
    if (!dirty && !force) return;
    dirty = false;
    const line = {
      v: 1,
      pid: process.pid,
      ppid: process.ppid,
      argv: process.argv.slice(1, 6).map((a) => String(a).slice(0, 200)),
      seq: ++seq,
      ...snapshot(),
      heapUsedMb: Math.round(process.memoryUsage().heapUsed / 104857.6) / 10,
      children: [...children],
      sql: Object.fromEntries(sql),
      sqlRows: Object.fromEntries(sqlRows),
    };
    try {
      appendFileSync(tracePath, `${JSON.stringify(line)}\n`);
    } catch {
      // A trace that cannot be written leaves the metrics n/a.
    }
  };
  setInterval(flush, 250).unref();
  process.on("exit", () => flush());
  // A resident workload's sample: one line now, even when nothing changed.
  process.on("SIGUSR2", () => flush(true));
}
