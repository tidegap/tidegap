// Perf report: the result JSON, the table, the before → after comparison
// and the budget check.
//
// A result is `{ id, ledger, area, title, reportOnly, metrics, notes }`.
// `metrics` maps a metric name to a number, or null when the probe cannot
// measure it for this workload (printed `n/a`).

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Metrics only the Node trace reports (probes/node-preload.mjs, or a program
 * in another language that writes the same trace lines), and the hot query
 * plans built from the statements it records. Every other enforced metric is
 * process-level: PATH shims, output bytes, package and plugin files.
 */
export const NODE_TRACE_METRICS = new Set(["modules", "moduleBytes", "builtins", "statements", "rows", "rowBytes", "prepares", "commits", "ledgerOpens", "fileReads", "childProcesses", "fetches", "hotQueryScans", "hotStatements"]);

/** A Node trace metric, also under a resident workload's prefix (`idleTaskRows`, `summaryStatements`). */
export const isNodeTraceMetric = (m) => NODE_TRACE_METRICS.has(m) || /(?:Statements|Rows|RowBytes|Prepares|Commits|FileReads|Modules|ModuleBytes|ChildProcesses|Fetches)$/.test(m);

/** Metrics that depend on the machine's load: reported, never enforced. */
export const WALL_METRICS = new Set(["wallMs", "wallMsMin", "wallMsMax", "cpuMs", "cpuMsPerMin", "rssMb", "startMs", "sweepMs", "statusMs", "listMs", "detailMs", "snapshotCpuMs", "rssMbStart", "rssMbIdle", "installMs"]);

/** A load-dependent metric: the set above, or any time or memory reading (`…Ms`, `…Mb`, `rssMb60s`, `footprintMb3s`). */
export const isWallMetric = (m) => WALL_METRICS.has(m) || /(?:Ms|Mb)(?:\d+s)?$/.test(m);

export function median(xs) {
  const v = xs.filter((x) => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/** `{ wallMs, wallMsMin, wallMsMax }` style summary of samples under `name`. */
export function summarize(name, xs) {
  const v = xs.filter((x) => typeof x === "number" && Number.isFinite(x));
  if (v.length === 0) return { [name]: null };
  return { [name]: round(median(v)), [`${name}Min`]: round(Math.min(...v)), [`${name}Max`]: round(Math.max(...v)) };
}

export const round = (x, d = 1) => (x === null || x === undefined ? null : Math.round(x * 10 ** d) / 10 ** d);

const key = (r) => `${r.id}@${r.ledger}`;

const fmt = (v) => {
  if (v === null || v === undefined) return "n/a";
  if (typeof v !== "number") return String(v);
  if (Math.abs(v) >= 100_000) return `${Math.round(v / 1000)}k`;
  return String(round(v));
};

const COLUMNS = [
  ["wall ms", (m) => (m.wallMs === undefined ? (m.startMs ?? m.sweepMs ?? null) : m.wallMs), (m) => (m.wallMsMin !== undefined && m.wallMs !== null ? ` (${fmt(m.wallMsMin)}–${fmt(m.wallMsMax)})` : "")],
  ["cpu ms", (m) => m.cpuMs ?? m.cpuMsPerMin],
  ["rss MB", (m) => m.rssMb],
  ["modules", (m) => m.modules],
  ["programs", (m) => m.programs],
  ["stmts", (m) => m.statements],
  ["rows", (m) => m.rows],
  ["out B", (m) => m.stdoutBytes ?? m.bytes ?? m.tarballBytes ?? m.checkQueueStatusBytes ?? m.listBytes],
  ["other", (m) => other(m)],
];

/** The one metric of a workload that the columns above do not show. */
function other(m) {
  const pick = ["hotQueryScans", "installScriptPackages", "cpuMsPerMin", "psMultiPid", "files", "snapshotCpuMs", "rssMbIdle"].find((k) => m[k] !== undefined && m[k] !== null && !(k === "psMultiPid" && m[k] === 0));
  return pick ? `${pick} ${fmt(m[pick])}` : "";
}

/** The short table: one line per workload and ledger. */
export function table(results) {
  const head = ["workload", "ledger", ...COLUMNS.map((c) => c[0])];
  const rows = results.map((r) => [r.id, r.ledger, ...COLUMNS.map(([, get, extra]) => `${fmt(get(r.metrics))}${extra ? extra(r.metrics) : ""}`)]);
  return align([head, ...rows]);
}

function align(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  return rows.map((r) => r.map((c, i) => String(c).padEnd(widths[i])).join("  ").trimEnd()).join("\n");
}

/** The `skipped: <reason>` note of a result that did not run (no venv, nothing built), or undefined. */
const skipNote = (r) => r.notes?.find((n) => n.startsWith("skipped: "));

/**
 * Before → after lines for every metric both runs have. A workload skipped
 * on either side gets one line that names the skip, never a silent gap.
 */
export function compare(before, after, { all = false } = {}) {
  const old = new Map(before.results.map((r) => [key(r), r]));
  const lines = [["workload", "ledger", "metric", "before", "after", "change"]];
  for (const r of after.results) {
    const b = old.get(key(r));
    if (!b) continue;
    if (skipNote(b) || skipNote(r)) {
      lines.push([r.id, r.ledger, "(all)", skipNote(b) ?? "measured", skipNote(r) ?? "measured", ""]);
      continue;
    }
    for (const [m, v] of Object.entries(r.metrics)) {
      if (/Min$|Max$/.test(m)) continue;
      const w = b.metrics[m];
      if (w === undefined) continue;
      const changed = w !== v;
      if (!all && !changed && !isWallMetric(m)) continue;
      const pct = typeof w === "number" && typeof v === "number" && w !== 0 ? `${v >= w ? "+" : ""}${round(((v - w) / w) * 100)}%` : "";
      lines.push([r.id, r.ledger, m, fmt(w), fmt(v), pct]);
    }
  }
  return align(lines);
}

/** Every budget file in `dir`: `[{ area, file, budgets: [...] }]`. */
export function loadBudgets(dir) {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => {
      const data = JSON.parse(readFileSync(join(dir, f), "utf8"));
      return { area: data.area ?? f.replace(/\.json$/, ""), file: f, budgets: data.budgets ?? [] };
    });
}

/**
 * Checks `results` against the budget files. Returns the failure lines
 * (empty when everything passes) and the notes (wall metrics a budget names,
 * which are never enforced). A budget has a `max`, or an `equals` value the
 * metric must match exactly. A missing result or a missing metric fails, and
 * so does `n/a` on an enforced metric: a probe that cannot measure is no pass.
 * `processOnly` leaves the Node trace metrics out (a note each), for a
 * program in another language that writes no trace.
 */
export function checkBudgets(results, budgetFiles, { processOnly = false } = {}) {
  const byKey = new Map(results.map((r) => [key(r), r]));
  const failures = [];
  const notes = [];
  for (const { area, budgets } of budgetFiles) {
    for (const b of budgets) {
      const name = `${area}/${b.workload}@${b.ledger} ${b.metric}`;
      if (isWallMetric(b.metric)) {
        notes.push(`${name}: a wall metric, reported and never enforced`);
        continue;
      }
      if (processOnly && isNodeTraceMetric(b.metric)) {
        notes.push(`${name}: a Node trace metric, not checked with --process-only`);
        continue;
      }
      const r = byKey.get(`${b.workload}@${b.ledger}`);
      if (!r) {
        failures.push(`${name}: no result (the workload did not run)`);
        continue;
      }
      if (!(b.metric in r.metrics)) {
        failures.push(`${name}: missing metric`);
        continue;
      }
      const v = r.metrics[b.metric];
      if (v === null || v === undefined) failures.push(`${name}: n/a (the probe cannot measure it for this workload)`);
      else if ("equals" in b) {
        if (v !== b.equals) failures.push(`${name}: ${v} != ${b.equals}`);
      } else if (v > b.max) failures.push(`${name}: ${v} > ${b.max}`);
    }
  }
  return { failures, notes };
}

/** The workload ids and ledgers the budget files name. */
export function budgetTargets(budgetFiles) {
  const out = new Map();
  for (const { budgets } of budgetFiles) for (const b of budgets) {
    if (!out.has(b.workload)) out.set(b.workload, new Set());
    out.get(b.workload).add(b.ledger);
  }
  return out;
}
