// Perf driver: one OpenClaw dispatch sweep, as the gateway runs it every
// 60 s, with a stub for the OpenClaw SDK the plugin imports.
//
//   node openclaw-sweep.mjs <plugin dist/index.js> <ledger path>
//
// It imports the built plugin, runs one sweep to open the ledger (the
// gateway keeps it open), then measures a second sweep and prints one JSON
// line: sweepMs and cpuMs, and with the perf preload the SQL statements,
// rows and ledger opens of that sweep alone. No adapter is passed, so a due
// task would be skipped, never sent.

import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const [dist, dbPath] = process.argv.slice(2);
if (!dist || !dbPath) {
  process.stderr.write("usage: openclaw-sweep.mjs <plugin dist/index.js> <ledger path>\n");
  process.exit(2);
}

const STUB = `data:text/javascript,${encodeURIComponent("export const defineToolPlugin = (x) => x; export default {};")}`;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("openclaw/")) return { url: STUB, shortCircuit: true };
    return next(specifier, context);
  },
});

const plugin = await import(pathToFileURL(dist).href);
plugin.suppressStartupDispatch?.(true);
const config = { dbPath, disableStartupDispatch: true };
const counters = globalThis[Symbol.for("tidegap.perf.counters")];

await plugin.runDispatchTick(config, {});
const before = counters?.();
const cpu0 = process.cpuUsage();
const t0 = performance.now();
await plugin.runDispatchTick(config, {});
const sweepMs = performance.now() - t0;
const cpu = process.cpuUsage(cpu0);
const after = counters?.();
const delta = (k) => (before && after ? after[k] - before[k] : null);
process.stdout.write(
  `${JSON.stringify({
    sweepMs: Math.round(sweepMs * 10) / 10,
    cpuMs: Math.round((cpu.user + cpu.system) / 100) / 10,
    statements: delta("statements"),
    rows: delta("rows"),
    ledgerOpens: delta("ledgerOpens"),
  })}\n`,
);
process.exit(0);
