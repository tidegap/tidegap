# Perf harness

`pnpm perf` measures what Tidegap costs on the paths that run most often: CLI start-up, the plugin wrapper and hooks, the wake waiter, the idle tick, the OpenClaw sweep, the MCP server, the page server, the channels daemon, the packages and the always-loaded plugin text. It runs every workload in an isolated HOME (`scripts/qa/env.mjs`) on synthetic ledgers of 0, 1,000 and 20,000 tasks, writes a JSON file under `perf-results/` (gitignored) and prints a short table.

```
pnpm build
pnpm perf                                   # every workload, 7 timed runs each
pnpm perf --only tick-idle,mcp --ledgers 20k
pnpm perf --compare scripts/perf/baseline/0.29.1.json   # before → after
pnpm perf --check                           # the budgets: PASS or one line per failure
pnpm perf --check --process-only            # only the process-level budgets (a daemon in another language)
pnpm perf --schema 0.29.1                   # the first open of a 0.29.1 ledger
pnpm perf --clean                           # remove the cached seeded ledgers
```

It needs Node 22.15 or later (`node:sqlite` and `module.registerHooks`); CI runs it on Node 24. Ctrl-C or a CI cancel kills the processes it started and removes its temp dir.

Options: `--runs <n>` (timed runs, default 7), `--out <file>`, `--label <name>`, `--keep` (keep the temp homes and traces), `--budgets <dir>`, `--cache-dir <dir>`. `--only` takes ids; an id that ends in `*` is a prefix (`cron-guard*`).

## What is measured

Each workload runs once with the probes on, then `--runs` times with the probes off under `/usr/bin/time`.

- **Counts** (probes on), which do not depend on the machine's load:
  - Any program: programs started, `node` starts, `ps` calls that name more than one pid (PATH shims, `probes/path-shims.mjs`); stdout and stderr bytes.
  - Node only (preload, `probes/node-preload.mjs`): file modules and their bytes, built-in modules, SQL statements, rows returned, ledger connections, child processes, network requests. A program that writes no trace line gets `n/a`.
- **Wall numbers** (probes off): wall time median with min–max, CPU with children, peak RSS. They depend on load, so they are reported and never enforced. The result file records the machine, Node and the 1-minute load at the start and end.
- **Hot query plans**: the statements the counting runs recorded that match a shape in `hot-queries.mjs`, explained on each ledger. `hotQueryScans` counts the shapes whose plan reads the whole `tasks` table.

A workload names its process by command line, so a daemon in another language is judged by the same workloads: `TIDEGAP_PERF_TICK_CMD`, `TIDEGAP_PERF_UI_CMD`, `TIDEGAP_PERF_CHANNELS_CMD` and `TIDEGAP_PERF_MCP_CMD` replace the command lines (words split on spaces). Such a daemon gets the Node-only counts by writing the trace lines that `node-preload.mjs` describes to `$TIDEGAP_PERF_TRACE`; until it does they print `n/a`, and `--check` fails on them. `--check --process-only` leaves out every Node trace budget (modules and bytes, SQL statements, rows and ledger opens, hot query plans: `NODE_TRACE_METRICS` in `report.mjs`) and checks the rest, so such a daemon is checked without editing a budget file.

## Ledgers

`seed.mjs` queues one task through the built CLI, runs it with the fake `claude`, adds one daily prompt job, and clones both with SQL into a ledger the CLI created: 85 % completed, 8 % failed, 2 % cancelled, 5 % scheduled 2 to 41 h ahead (nothing is due), every 10th finished task unread, a 2,000-character result, 4 events per finished task; at 20,000 also 50 daily jobs with one future occurrence each. Seeded ledgers are cached under the temp dir per schema hash for 50 minutes. `fixtures/schema-0.29.1.sql` is the schema of a ledger created by 0.29.1.

The harness never reads or writes the real HOME: every process gets a temp HOME, a PATH of the QA shims, the harness's `tidegap`, `node` and fake `claude`, and the system folders, and no provider keys. Region `US-MIDA-PJM` without a key uses the mock forecast, so no workload reaches the network.
