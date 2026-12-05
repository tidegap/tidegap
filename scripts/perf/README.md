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

The harness never reads or writes the real HOME: every process gets a temp HOME, a PATH of the QA shims, the harness's `tidegap`, `node` and fake `claude`, and the system folders, and no provider keys. Region `US-MIDA-PJM` without a key uses the mock forecast, so no workload reaches a feed or a provider. One workload reaches the npm registry: `install-unpacked-cli` packs the core and the CLI, unpacks the CLI and runs `npm install --omit=dev` inside it (the shape of a runtime folder), so npm fetches the third-party packages: npm reads the registry entries of the development dependencies too, even with `--omit=dev`, so the install fails with no network. It names the packages reached through `dependencies` and `peerDependencies`, without the core's optional `better-sqlite3` tree, which npm keeps only where its native build succeeds. The budget is that list of names, exact; it cannot move by itself, because the core pins `undici`, its one third-party dependency, to an exact version. The folder's files and bytes are reported only.

## Budgets

`budgets/<area>.json` holds the enforced maximums, one file per area, so parallel PRs never edit the same file: `cli-start`, `hooks`, `ledger`, `output`, `packages`, `plugin-text`, `install`. A budget names a workload, a ledger (`-` for none), a metric and a maximum:

```json
{ "workload": "tick-idle", "ledger": "20k", "metric": "rows", "max": 46391 }
```

`pnpm perf --check` runs only the workloads the budget files name, once with the probes on, and prints `PASS` or one `FAIL <area>/<workload>@<ledger> <metric>: <value> > <max> results: <path>` line per failed budget (`<value> != <expected>` for a budget with `equals` in place of `max`). A missing result, a missing metric and `n/a` fail too. Only load-independent metrics are enforced: modules and bytes loaded, programs and `node` starts, `ps` calls that name more than one pid, SQL statements, rows and ledger opens, reply and output bytes, tarball bytes and files, the package names of the runtime folder install, plugin text bytes, packages with install scripts. `modules` counts file modules only: built-in `node:` modules (`builtins`) are reported and never budgeted, so a Node release that adds built-ins moves no budget. A budget on a wall metric (`wallMs`, `cpuMs`, `rssMb` and the other times) is ignored with a note; peak RSS is reported only, because it differs between macOS and Linux and between Node versions. CI runs the check on the Node 24 leg of `build + test`, after the build that leg already does.

`baseline/0.29.1.json` is the full run on 0.29.1 (`pnpm perf --runs 7 --label 0.29.1`), with the machine, Node and load next to the wall numbers. Every budget started at its 0.29.1 value (tarball bytes plus 2 %).

### Adding or tightening a budget

1. Make the change, `pnpm build`, then `pnpm perf --only <ids> --compare scripts/perf/baseline/0.29.1.json` and put the before → after table in the PR description.
2. Lower `max` in your area's file to the new measured value; that is the acceptance number. Counts stay exact (`modules`, programs, statements, rows): a count is the precise guard against a new eager import or query. Byte maximums (`moduleBytes`) get 3 % over the measured value, so the next PR that adds a line of code does not fail them; tarball bytes keep their 2 %. Add an entry for a new workload or metric the same way. Edit only your area's file.
3. A new workload goes in `workloads.mjs`; a new shape of hot statement in `hot-queries.mjs` (the plans are budgeted as `{"workload": "hot-queries", "ledger": "20k", "metric": "hotQueryScans", "max": 0}` in `ledger.json`).
4. `pnpm perf --check` must print `PASS`. A budget is raised only with the reason in the PR description.
5. The baseline file is never edited. A release commits its own (`baseline/<version>.json`).
