---
title: "Measure the installed product before optimizing: the cost was not where the plan assumed, three times"
date: 2026-12-05
last_updated: 2026-12-06
category: best-practices
module: scripts/perf (harness), packages/cli/src/handoff/waiter.ts, packages/core-ts/src/storage/sqlite.ts, packages/cli/src/index.ts
problem_type: best_practice
component: tooling
severity: medium
applies_when:
  - "Planning a performance change, or ranking where the product spends CPU, memory or start-up time"
  - "A plan names a cost from reading the code, not from a measurement"
  - "Claiming that something is not a cost (\"the tick is cheap\", \"ps is free\")"
  - "A live measurement reports a regression or a defect"
tags: [performance, profiling, attribution, load-independent-counts, synthetic-ledger, ps, sqlite, module-loading, perf-harness, measurement-artifact, counting-shim, interleaved-runs]
---

# Measure the installed product before optimizing

## Context

Batch 46 (PRs #328-#332, plan `docs/plans/2026-12-05-batch-46-performance.md`) set out to make the whole product cheaper. Three attribution passes found that the cost was not where reading the code had put it.

## What the measurements found

- **The always-on cost was one `ps` call (#328).** The wake waiter polls every 5 s while a wake is pending, for up to 23 days. It asked `ps -p <claude> -p <hook shell>` in one call. On macOS a `ps` that names more than one pid reads the whole process table: about 0.1-0.15 s of system CPU per call, against about 0 for a one-pid `ps`. That was 1.3-1.9 CPU-s a minute per waiting session. One `ps` per pid took the waiter from 1.52 to 0.06 CPU-s a minute (start-up subtracted).
- **The idle tick read the whole ledger to keep two statuses (#330).** `sweepQuotaDeadlines` and `replanSweep` each read every row and every column, then kept a few open rows in JS. At 20,000 tasks and 50 jobs an idle tick read 46,391 rows in 936 ms with a 671 MB peak RSS. With status filters in SQL and three indexes: 7,341 rows, 243-311 ms (wall time depends on load), 119 MB.
- **Every CLI start loaded the whole program (#332).** 287 modules (3.07 MB) for any command, `--version` included. After a thin entry, lazy imports and a bundle: 1 module for `--version`, 4 for any other command (`../tooling-decisions/bundling-a-node-cli.md`).

## Method that worked

- **Attribute by counts that do not depend on load.** Rows read, SQL statements, modules and bytes loaded, programs started, `ps` calls that name more than one pid. Wall time and RSS moved by 2-3x with the machine's load (the batch ran at a 1-minute load of 5 to 69); the counts did not move. `pnpm perf` records both and enforces only the counts (`../developer-experience/performance-gate-counts-not-time.md`).
- **Synthetic ledgers at 0, 1,000 and 20,000 tasks.** A cost that scales with the ledger is invisible on a developer's small ledger. `scripts/perf/seed.mjs` runs one real task through the CLI and clones it in SQL, so the rows have the real shape.
- **Measure the installed form.** The plugin wrapper started `node` twice per command (574 modules); only a run through the wrapper showed that.
- **A negative claim needs a profile or a query plan.** "This read uses the index" is proven by `EXPLAIN QUERY PLAN`; "this process is idle" by its CPU-s over a minute. A read of the code is a hypothesis.
- **Rank candidates by the measured cost times how often it runs.** The waiter (every 5 s, for days) and the idle tick (288 a day) beat rarer but slower paths.

## Measurement artifacts read as defects (wave 3 candidates, #359)

Two "regressions" from a live measurement after 0.32.0 were not defects:

- **The counting tool added what it counted.** The live report said the plugin wrapper still started `node` twice per command, after #349 had cut it to one. The count came from a shim named `node` put on `PATH` to count starts. The wrapper's fast path finds the real Node by following `node`'s link chain to the folder with Node's headers; a shell-script shim has no such folder, so the wrapper took its fallback (`--version`, a second start) by design. With the real link layout (Homebrew, nvm, fnm, n, the official installer) it starts `node` once. Measure with a tool that does not change the path it measures: count process starts from outside (a process accounting or trace tool, or the harness's own counters), not by replacing the binary being counted.
- **Wall times from different windows were compared.** The live per-prompt and session-start hook times were higher than an earlier round, but that run was at about five times the machine load, and the hook scripts were byte-identical between the two versions. Run both versions interleaved in one window (A, B, A, B…) before calling a wall-time change a regression; across windows only the counts are comparable.

Rule: before quoting a live number as a defect, re-measure it in the same window as its comparison, and check that the measuring tool is not on the measured path.

## Why it matters

A change aimed at a guessed cost changes code and saves nothing. The counts also make the before and after comparable across machines and days.

## Related

- `../developer-experience/performance-gate-counts-not-time.md`
- `status-filtered-reads-proven-superset.md`
- `../tooling-decisions/native-daemon-spikes-measure-the-query-first.md`
- `vetting-a-process-by-pid-before-signalling.md` (the waiter's per-pid rules)
