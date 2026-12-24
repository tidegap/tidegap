---
title: "A performance gate that cannot flake: enforce counts and byte sizes, report time; the probes must not change the process they measure"
date: 2026-12-05
last_updated: 2026-12-24
category: developer-experience
module: scripts/perf (run.mjs, report.mjs, seed.mjs, probes/node-preload.mjs, budgets/*.json), .github/workflows/ci.yml (perf budgets step)
problem_type: developer_experience
component: testing
severity: medium
applies_when:
  - "Adding a performance check to CI, or a budget to scripts/perf/budgets"
  - "Writing a probe (a preload, a PATH shim, a wrapper) that counts what a process does"
  - "A perf budget fails on a PR that did not touch the measured path"
  - "Measuring a daemon written in another language with the same workloads"
  - "A byte budget passes locally and fails on CI's Node 24 leg"
tags: [performance, ci, budgets, flaky-test, preload, promisify, seeded-ledger, signal-handlers, perf-harness, process-only, tarball-bytes, ci-measurement, headroom]
---

# A performance gate that cannot flake

## Context

PR #329 added `pnpm perf` and `pnpm perf --check`, which CI runs on the Node 24 leg of `build + test`. Every later PR of batch 46 lowered a budget in it. A gate that fails on a slow CI runner gets ignored, so the design started from "what can never move by itself". The rest of the rules below came from failures during the batch.

## Rules

- **Enforce counts and byte sizes only; report wall time and RSS.** Programs started, modules and bytes loaded, SQL statements, rows returned, output bytes, tarball files and bytes. Wall time and peak RSS depend on the machine's load and differ between macOS and Linux, so `--check` never enforces them (`checkBudgets` in `report.mjs`; `perf.test.mjs` checks that a wall metric is never enforced). A missing metric or `n/a` fails by name; it never counts as a pass.
- **A probe must not change the measured process.** The Node preload (`scripts/perf/probes/node-preload.mjs`) wraps `child_process` functions to count child processes. The first wrapper dropped `util.promisify.custom`, so `promisify(execFile)` resolved stdout alone instead of `{ stdout, stderr }`, and a caller that read `.stdout` broke under the probe. The wrapper now copies that symbol; `perf.test.mjs` checks that `promisify(execFile)` still resolves `{ stdout, stderr }` under the preload. When you wrap a function, keep its own properties and symbols, and test one real caller through the wrapper.
- **Each workload starts from a fresh copy of the seeded ledger.** A workload that writes (a tick writes `last_tick_at` and may re-plan rows) leaves state for the next one. Statement counts moved by 2 between runs before each run got its own copy (`copyLedger` in `seed.mjs`, a clone where the file system allows it).
- **Clean up on a signal.** `run.mjs` handles `SIGINT`, `SIGTERM` and `SIGHUP`: it kills the long-lived children it started (daemons, the waiter) and removes its run folder. A CI cancel or Ctrl-C otherwise leaves a waiter polling for days.
- **Tag the metrics that only Node writes.** A daemon in another language is measured with the same workloads by replacing its command line (`TIDEGAP_PERF_TICK_CMD` and the others). It writes no Node trace, so its module and SQL metrics read `n/a`. `--check --process-only` leaves out every metric in `NODE_TRACE_METRICS` and checks the rest, without an edit to a budget file.
- **Counts exact, bytes with headroom.** A byte budget equal to the measured value fails the next PR that adds one line: #330 tripped the `cli-start` `moduleBytes` budgets with about 2.6 KB of its own compiled core code, and had to raise them. Since #332: module and other counts stay exact (a count is the precise guard against a new eager import or query), `moduleBytes` gets 3 % over the measured value, tarball bytes 2 %. `scripts/perf/README.md` states the rule.
- **A byte budget comes from CI's number, plus its headroom.** `npm pack` on this Mac and on CI's Linux Node 24 gives different tarball bytes for the same code: CI packs about 4 KB more (#399: 944,194 here, 948,499 on CI). A local `pnpm perf --check` therefore passes a `pack-cli` budget that CI fails. #397, #398 and #399 each failed CI on `pack-cli tarballBytes` after a local pass, and each set the budget to CI's value with no headroom, so the next PR that adds code to the CLI fails again. Take the value from the CI log of the final code, add the 2 % that `budgets/packages.json` states for tarball bytes, and write both numbers in the budget note. Row bytes are different: they must not depend on the machine at all. `ui-view-jobs@20k jobRouteRowBytes` failed on macOS only (465,172 > 464,422) because the seed kept machine values in its rows: a `/private` prefix in every `origin_cwd` (the scrub replaced the link home `/var/...` inside the real path `/private/var/...` first) and the template run's sleep counter and process id in the `dispatched` event. The seed now scrubs the longest home first and fixes those values (`stableDetails`); when a row-byte metric differs between machines, find the machine value in the seeded rows, do not raise the budget. Since #402, `--check` prints the measured value of each byte budget after PASS: a gate that printed only PASS left the next budget a guess, because CI keeps only its log.
- **The same gap holds for every tarball, and a budget near CI's value fails the next PR.** #417 and #419 met it on `pack-core` and `pack-openclaw`: CI's Node 24 packs them about 650 and 370 bytes larger than this Mac. #417 passed `pnpm perf --check` locally and failed CI twice on those two budgets before its trims fit. #419 then set the budgets from CI's numbers (427,333 and 192,084) plus about 0.15 % (428,000 and 192,400), not the 2 % the rule above states, so the next PR that adds a few hundred bytes to the core is likely to fail CI the same way. Before you push a change to a published package, read the byte margin of its budget, not only the local PASS.
- **A ledger column costs rows on every open.** The #423 plan expected no count to move; 44 budget maximums moved, most of them row counts and row bytes. `columnAdder` in `packages/core-ts/src/storage/sqlite.ts` reads `pragma_table_info` once per table at each open, and that read returns one row per column. So the two `title_source` columns added 2 rows and 24 bytes (the names) per open, and every workload that opens the ledger counted them. The budgets were raised only after a statement-by-statement compare with main showed that this was the only cause, and the budget notes name it. Counts stay exact, and a proved cause gets no extra margin: the review set five row-byte budgets back to main's value plus the proved bytes, without the 3 % the first fix had added. A gate on the check (a schema version, or a per-process cache) was measured on a developer Mac and not built: the two `table_info` reads cost about 56 µs per open (377 µs against 321 µs for an open plus one query), about 0.3 ms for a tick with 5 opens. The gate would save that, and it would add a way to skip a migration, which is a crash on a missing column. So the check runs on every open; the row counts are a count, not a cost, and they move by one row per column per table when a column is added.

## How a later PR uses it

Run `pnpm perf --compare scripts/perf/baseline/0.29.1.json` for the before and after table, lower `max` in your own area's budget file to the new measured value, and run `pnpm perf --check`. One file per area, so parallel PRs never edit the same budget file.

## Related

- `../best-practices/measure-the-installed-product-before-optimizing.md`
- `temp-dir-leaks-show-only-in-ci.md`
