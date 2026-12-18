# Perf harness

`pnpm perf` measures what Tidegap costs on the paths that run most often: CLI start-up, the plugin wrapper and hooks, the wake waiter, the idle tick, the OpenClaw sweep, the MCP server, the page server and what the page and the Mac app ask of it, the channels daemon, the packages and the always-loaded plugin text. It runs every workload in an isolated HOME (`scripts/qa/env.mjs`) on synthetic ledgers of 0, 1,000 and 20,000 tasks, writes a JSON file under `perf-results/` (gitignored) and prints a short table.

```
pnpm build
pnpm perf                                   # every workload, 7 timed runs each
pnpm perf --only tick-idle,mcp --ledgers 20k
pnpm perf --compare scripts/perf/baseline/0.30.0.json   # before → after
pnpm perf --check                           # the budgets: PASS and the byte values, or one line per failure
pnpm perf --check --offline                 # the same without the npm registry: PASS (skipped: <ids>)
pnpm perf --check --process-only            # only the process-level budgets (a daemon in another language)
pnpm perf --schema 0.30.0                   # the first open of a 0.30.0 ledger
pnpm perf --target .worktrees/<tag build>   # this harness on another built checkout
pnpm perf --profile cli-status,ui           # top functions and module top-levels by self time
pnpm perf --clean                           # remove the cached seeded ledgers
```

It needs Node 22.15 or later (`node:sqlite` and `module.registerHooks`); CI runs it on Node 24. Ctrl-C or a CI cancel kills the processes it started and removes its temp dir.

Options: `--runs <n>` (timed runs, default 7), `--out <file>`, `--label <name>`, `--keep` (keep the temp homes and traces), `--budgets <dir>`, `--cache-dir <dir>`. `--only` takes ids; an id that ends in `*` is a prefix (`cron-guard*`).

- `--target <dir>`: the CLI, the plugin, the MCP server, the OpenClaw plugin and the packages come from another built checkout (a worktree of a tag under `.worktrees/`, `pnpm install && pnpm build` there); the workloads, probes, fixtures and fake services stay this checkout's. The result file records the target's `version` and `commit`, and this harness's `harnessCommit`.
- `--profile <ids>`: each named workload runs once under `--cpu-prof` (every Node process it starts writes a profile under `perf-results/profiles/`) and prints the 15 functions and module top-levels with the most self time. A daemon writes its profile when it exits on the SIGTERM the workload sends.
- `--long`: the long windows, report-only and never in CI: the channels daemon 600 s instead of 60 s, the page server's memory marks at 60 and 180 s.
- `--offline`: leaves out the workloads that need the npm registry (`install-unpacked-cli`), prints `SKIP <id>: needs the network` for each, and `--check` then prints `PASS (skipped: <ids>)`, never a bare `PASS`. CI runs without it.

## What is measured

Each workload runs once with the probes on, then `--runs` times with the probes off under `/usr/bin/time`.

- **Counts** (probes on), which do not depend on the machine's load:
  - Any program: programs started, `node` starts, `ps` calls that name more than one pid (PATH shims, `probes/path-shims.mjs`); stdout and stderr bytes.
  - Node only (preload, `probes/node-preload.mjs`): file modules and their bytes, built-in modules, SQL statements, rows returned and the bytes of their values (`rowBytes`), statements prepared (`prepares`), transactions that wrote (`commits`), ledger connections, file reads (`fileReads`), child processes, network requests. A program that writes no trace line gets `n/a`.
- **Wall numbers** (probes off): wall time median with min–max, CPU with children, peak RSS. They depend on load, so they are reported and never enforced. The result file records the machine, Node and the 1-minute load at the start and end.
- **Hot query plans**: the statements the counting runs recorded that match a shape in `hot-queries.mjs`, explained on each ledger. `hotQueryScans` counts the shapes whose plan reads the whole `tasks` table, and the `noSort` shapes whose plan sorts (`USE TEMP B-TREE`): their index must give the order.

A workload names its process by command line, so a daemon in another language is judged by the same workloads: `TIDEGAP_PERF_TICK_CMD`, `TIDEGAP_PERF_UI_CMD`, `TIDEGAP_PERF_CHANNELS_CMD` and `TIDEGAP_PERF_MCP_CMD` replace the command lines (words split on spaces). Such a daemon gets the Node-only counts by writing the trace lines that `node-preload.mjs` describes to `$TIDEGAP_PERF_TRACE`; until it does they print `n/a`, and `--check` fails on them. `--check --process-only` leaves out every Node trace budget (modules and bytes, SQL statements, rows and ledger opens, hot query plans: `NODE_TRACE_METRICS` in `report.mjs`) and checks the rest, so such a daemon is checked without editing a budget file.

## Resident processes

The page server, the channels daemon, the waiter and the MCP server stay up, so a workload counts a window of their life instead of a whole run: it sends the process `SIGUSR2`, the preload answers with a trace line of its running totals, and the workload reports the difference between the samples at the start and the end of the window. A process that has written no trace line is never signalled, so a daemon in another language that ignores the trace gets `n/a`, not a kill.

A watcher polls `PRAGMA data_version` on a timer (the page server every 2 s, the waiter every 5 s), so the number of polls in a window depends on its length, not on the work. Per-commit counts leave every `data_version` poll out (statements, rows and rowBytes); `taskStatements` are the statements that name `tasks`, `task_events` or `jobs`. A commit by another connection is either meta-only (`INSERT OR REPLACE INTO meta`, as the heartbeat and the tick's readiness write) or a new finished task, and the workload waits for the watcher's next poll after each commit, so every commit is seen on its own. Memory (RSS, and the physical footprint from `footprint` on macOS) and CPU come from the timed run and are reported only.

- `ui-commit` (0, 1k, 20k): the start (`startStatements`, `startRows`, `startRowBytes`, the code loaded as `modules` and `moduleBytes`), then 3 meta-only and 3 task commits without a client (`idleMeta…`, `idleTask…`) and with one SSE client (`clientMeta…`, `clientTask…`, events per commit and `eventBytes` per event). Timed: `startMs`, RSS and footprint at 3 and 60 s (`rssMb3s`, `footprintMb60s`, 180 s with `--long`), `commitCpuMs`.
- `ui-app-poll`: the Mac app's minute, `GET /api/summary?since=<cursor>` and `GET /api/jobs` (`summaryRows`, `summaryRowBytes`, `summaryBytes`, `jobs…`). The cursor is one hour before the seed's "now", so the rows it names do not move with the age of the cached ledger.
- `ui-page-refresh`: the page's refresh (pending list, finished list with `limit=1000`, status) and one task detail (`refresh…`, `detail…`).
- `ui-view-status`, `ui-view-needs-you`, `ui-view-agenda`, `ui-view-task`, `ui-view-jobs`, `ui-view-job`, `ui-view-usage` (0, 1k, 20k; budgets in `budgets/ui-views.json`): one cold request of the new page's status view, needs-you view, Agenda view, task pane view (the newest completed task, looked up in the ledger file before the request), Jobs list, job pane and usage view (`status…`, `needsYou…`, `agenda…`, `task…`, `jobs…`, `job…`, `usage…`: statements, rows, row bytes, answer bytes). The job pane opens a job with 214 runs and 21 retries (`job…`) and one with 5,000 runs and 500 retries (`jobBig…`: its newest page reads one page of rows plus the counts, in index order) that `seedPaneJob` adds to that workload's own copy of each ledger, so no other workload's rows change. The Jobs workload also asks `/api/jobs?states=1` (`jobRoute…`), the Mac menu's and the extension's job lines: what its jobs need is read for all of them at once, and only Remove's counts are one read per job. The Agenda, task, Jobs and job pane views run on the shot clock (`scripts/ui-states/clock.mjs`) with the seeded ledger's times moved to it, so its counts and bytes do not move with the hour of the run. The harness runs no background service, so the status view reads its banner's counts too; limit reads are off, so the usage view reads only the change counter.
- `ui-static`: every file of a page open with `accept-encoding: gzip`, twice (`staticFirst…`, then `staticBytes` and `staticFileReads` for the second open).
- `channels-idle`: the daemon with one paired Telegram chat on the fake Telegram; the code it loaded by 3 s is counted (`modules`, `moduleBytes`), then a 60 s window (600 s with `--long`, skipped by `--check`) reports statements, rows, commits, child processes and fetches, which follow the long-poll timing and are never budgeted.
- `tick-idle-channel` (1k): the second idle tick of a UTC day with a paired Telegram chat (its default events include `clean_window`) in the keyless region; the first tick runs untimed before it. Both run as the LaunchAgent or the systemd timer runs them (`INVOCATION_ID` set), so each line carries the time stamp the real tick log has, on macOS and Linux alike; every other workload runs without the service manager's variables. `logBytes` (the printed text is in the result's notes), `fetches`.
- `waiter-commits`: the wake waiter after its first check, under 5 meta-only commits and 1 task commit (`metaCommit…`, `taskCommit…` per commit).
- `mcp-schedule` (0, 1k, 20k): one `schedule_task` (its reply carries the readiness line) and one `cancel_all` on a copy of the ledger (`schedule…`, `cancelAll…`).

The old `ui` workload (start, RSS, the finished list, a detail and the CPU of a snapshot) stays for the comparison with 0.29.1; it is report-only.

## Ledgers

`seed.mjs` queues one task through the built CLI, runs it with the fake `claude`, adds one daily prompt job, and clones both with SQL into a ledger the CLI created: 85 % completed, 8 % failed, 2 % cancelled, 5 % scheduled 2 to 41 h ahead (nothing is due), every 10th finished task unread, a 2,000-character result, 4 events per finished task; at 20,000 also 50 daily jobs with one future occurrence each. The template receipt's duration and its forecast-derived carbon values are set to fixed ones (`stableReceipt` in `seed.mjs`), so `rowBytes` does not follow the hour or the load at which a ledger was seeded. Nor does it follow the machine: the scrub replaces the longest home first (on macOS the link home `/var/...` is a suffix of the real path `/private/var/...`), and the `dispatched` event's sleep counter and process id are fixed ones (`stableDetails`). Seeded ledgers are cached under the temp dir per schema hash for 50 minutes. `fixtures/schema-0.29.1.sql` and `fixtures/schema-0.30.0.sql` are the schemas of ledgers created by those versions.

The harness never reads or writes the real HOME: every process gets a temp HOME, a PATH of the QA shims, the harness's `tidegap`, `node` and fake `claude`, and the system folders, and no provider keys. Region `US-MIDA-PJM` without a key uses the mock forecast, so no workload reaches a feed or a provider. One workload reaches the npm registry: `install-unpacked-cli` packs the core and the CLI, unpacks the CLI and runs `npm install --omit=dev` inside it (the shape of a runtime folder), so npm fetches the third-party packages: npm reads the registry entries of the development dependencies too, even with `--omit=dev`, so the install fails with no network. It names the packages reached through `dependencies` and `peerDependencies`, without the core's optional `better-sqlite3` tree, which npm keeps only where its native build succeeds. The budget is that list of names, exact; it cannot move by itself, because the core pins `undici`, its one third-party dependency, to an exact version. The folder's files and bytes are reported only.

## Budgets

`budgets/<area>.json` holds the enforced maximums, one file per area, so parallel PRs never edit the same file: `cli-start`, `hooks`, `ledger`, `output`, `packages`, `plugin-text`, `install`, `ui`, `channels`, `mcp`, `logs`. A budget names a workload, a ledger (`-` for none), a metric and a maximum:

```json
{ "workload": "tick-idle", "ledger": "20k", "metric": "rows", "max": 46391 }
```

`pnpm perf --check` runs only the workloads the budget files name, at the ledgers they name, once with the probes on, and prints `PASS` with one `<area>/<workload>@<ledger> <metric> <value> (max <max>)` line per byte budget (CI keeps only its log, and a byte budget is set from CI's value), or one `FAIL <area>/<workload>@<ledger> <metric>: <value> > <max> results: <path>` line per failed budget (`<value> != <expected>` for a budget with `equals` in place of `max`). A missing result, a missing metric and `n/a` fail too. Only load-independent metrics are enforced: modules and bytes loaded, programs and `node` starts, `ps` calls that name more than one pid, SQL statements, rows, rowBytes, commits, file reads and ledger opens (also per commit or per request in a resident window), reply, output, log, event and static bytes, tarball bytes and files, the package names of the runtime folder install, plugin text bytes, packages with install scripts. `modules` counts file modules only: built-in `node:` modules (`builtins`) are reported and never budgeted, so a Node release that adds built-ins moves no budget. A budget on a wall metric (`wallMs`, `cpuMs`, `rssMb`, any name that ends in `Ms` or `Mb`, and `rssMb60s`-style marks) is ignored with a note; peak RSS is reported only, because it differs between macOS and Linux and between Node versions. CI runs the check on the Node 24 leg of `build + test`, after the build that leg already does.

`baseline/0.29.1.json` is the full run on 0.29.1 (`pnpm perf --runs 7 --label 0.29.1`), with the machine, Node and load next to the wall numbers. Every budget of the first seven areas started at its 0.29.1 value (tarball bytes plus 2 %). `baseline/0.30.0.json` is the full run of this harness on a build of tag `v0.30.0` (`pnpm perf --runs 7 --label 0.30.0 --target <v0.30.0 build>`): the "before" of every wave 2 PR. Its `python-import` row is skipped (the tag's build had no core-py venv); `--compare` prints that workload as one `(all)` line with the skip reason on the before side, never as a gap or a 0.

The `ui`, `channels`, `mcp` and `logs` areas started at the values of `main` after 0.30.0 (counts exact, bytes plus 3 %). Each budget file is tightened by the PRs of its area, one at a time:

| File | Who lowers it |
|---|---|
| `ui.json` | the page server's reads, change feed and static files |
| `channels.json` | the resident entries (code loaded by the channels daemon and by the page server, `ui-commit` `modules` and `moduleBytes`) |
| `mcp.json` | the MCP readiness line, `cancel_all` and the bundled server |
| `logs.json` | the EIA line once per day |
| `ledger.json`, `cli-start.json`, `hooks.json`, `packages.json` | as before: the schema, tick, start-up, hooks and packaging PRs |

### Adding or tightening a budget

1. Make the change, `pnpm build`, then `pnpm perf --only <ids> --compare scripts/perf/baseline/0.30.0.json` and put the before → after table in the PR description.
2. Lower `max` in your area's file to the new measured value; that is the acceptance number. Counts stay exact (`modules`, programs, statements, rows): a count is the precise guard against a new eager import or query. Byte maximums (`moduleBytes`, `rowBytes`, reply, event and static bytes) get 3 % over the measured value, so the next PR that adds a line of code does not fail them; tarball bytes keep their 2 %. Add an entry for a new workload or metric the same way. Edit only your area's file.
3. A new workload goes in `workloads.mjs`; a new shape of hot statement in `hot-queries.mjs` (the plans are budgeted as `{"workload": "hot-queries", "ledger": "20k", "metric": "hotQueryScans", "max": 0}` in `ledger.json`).
4. `pnpm perf --check` must print `PASS`. A budget is raised only with the reason in the PR description.
5. The baseline file is never edited. A release commits its own (`baseline/<version>.json`).
