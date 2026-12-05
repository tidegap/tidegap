---
title: Claude Code Plugin in CLI Mode (Batch 45) - Plan
type: feat
date: 2026-12-04
topic: plugin-cli-mode
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

# Claude Code Plugin in CLI Mode (Batch 45) - Plan

## Goal Capsule

- **Objective:** a Claude Code session with the Tidegap plugin keeps no Tidegap server alive while it idles; the only Tidegap process left is the Stop hook's waiter while a `--wake` task is pending. Every `/tidegap:*` command, the skill and the hooks still do what they did in 0.28, wakes included. A user who wants the MCP tools in Claude Code can add the server back as one process, with no `npx`.
- **Means:** close the CLI's gaps against the twelve MCP tools first (PR-A, KTD1-KTD6). Then the plugin drops `.mcp.json` and drives the `tidegap` CLI through one wrapper script (PR-B, KTD7-KTD11). The opt-in MCP start is the published `@tidegap/mcp` run directly by `node` (KTD12). The docs follow in PR-C.
- **Authority:** the Product Contract decides what; the Planning Contract decides how. Binding repo rules:
  - `CLAUDE.md` (the gate, generated files, hard rules, git conventions).
  - `docs/solutions/best-practices/agent-facing-text-is-a-contract.md` and `docs/solutions/best-practices/skill-file-acceptance-by-a-cheap-model.md` (every agent-facing sentence is checked against the code; the skill passes a cheap-model check; trigger phrases stay).
  - `docs/solutions/best-practices/wake-an-idle-session-from-a-stop-hook.md` and `docs/solutions/best-practices/session-notices-claim-once-per-finish.md` (the wake and notice paths, unchanged here).
  - `docs/solutions/best-practices/agent-hooks-for-scheduling-intents.md` (the prompt hint and the ask-only cron guard).
  - `docs/solutions/best-practices/generated-docs-embed-and-drift-rule-with-vacuous-pass-guards.md` (drift rules that cannot pass on nothing).
  - `docs/solutions/workflow-issues/public-repo-hygiene.md`, `docs/solutions/workflow-issues/generated-test-counts-merge-conflict.md`, `docs/solutions/developer-experience/worktree-environment-setup.md`, `docs/solutions/developer-experience/folding-review-fixes-into-commits.md`.
- **Owner decisions already taken (do not reopen):** CLI mode is the plugin's default and the plugin ships no `.mcp.json`; MCP stays as an opt-in for Claude Code and as the published `@tidegap/mcp` for other hosts (registry `server.json` stays); the opt-in start uses no `npx`; every MCP tool has a CLI equivalent before the plugin switches; wake semantics unchanged; plugin commands and the skill never queue shell commands (KD10); plain-text model output; `--json` output is never stamped; reliability over features; no silent partial paths; running sessions are never touched; old plugin versions in the cache keep their `.mcp.json`; OpenClaw plugin, Mac app and cores are out of scope; no version bump and no release in a feature PR; a PR holds at most 3 units.
- **Execution profile:** sequential, one stream per PR, one agent at a time. One Opus `ce-work` agent per PR in `.worktrees/<branch>`: PR-A `feat/cli-tool-parity`, then PR-B `feat/plugin-cli-mode`, then PR-C `docs/plugin-cli-mode`. Simplify runs as the last step of each work agent. One `ce-code-review` per PR at the end: PR-A with 2 Sonnet reviewers (the cancel and job-ending paths; the `plan`/`grid` commands), PR-B with 2 (a claims lens on every agent-facing sentence; the wrapper and the cron guard), PR-C with 1 (claims lens). `pnpm qa cli` runs once per PR, alone. `pnpm qa ui` is not needed: no page changes.
- **Who ships:** each PR ends green, with its review done and the diff reviewed. The agent does not merge, bump a version, release or publish. The orchestrator cuts 0.29.0 in a separate release PR after PR-C.
- **Stop conditions:** stop and report in these cases.
  - A change needs a file outside the unit lists, apart from `CHANGELOG.md`, `packages/core-ts/src/index.ts` (exports) and generated files.
  - A ledger column, an event kind or a receipt field would have to change. No unit needs one, and running 0.28 sessions share the ledger.
  - A gap needs a new core function. Then core-ts and core-py parity rules apply, and the plan did not budget for them.
  - A test or QA step needs the real `HOME`, `~/.tidegap`, `~/.claude`, a running daemon or a live task of the owner.
  - `node scripts/qa/docs-drift.mjs` needs a rule changed that no unit names.
  - A gate fails the same way twice.
  - The PR-B smoke shows that the cron guard's `ask` does not prompt when a command's `allowed-tools` rule matches the call (R7 would fail).
  - Evidence shows that a Key Technical Decision cannot work (for example, Claude Code does not substitute `${CLAUDE_PLUGIN_ROOT}` in a command body: then KTD8's fallback applies, and the orchestrator decides).

---

## Product Contract

### Summary

PR-A adds the CLI pieces that the MCP tools have and the CLI lacks: `tidegap plan`, `tidegap grid`, region, carbon budget and output file on `queue add`, `queue cancel --all`, a deadline change, stdin text for replies and prompt jobs, and the reply lines the plugin relays. PR-B removes `.mcp.json` and rewrites the 11 commands, the skill, the hooks' texts and the README to run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" <args>`. A wrapper finds the CLI the way the hooks do. PR-C updates the site docs, the root README, the host list and the MCP README. The opt-in MCP start is two documented lines: install `@tidegap/mcp` globally, then `claude mcp add` with absolute `node` and `server.js` paths.

### Problem Frame

On 2026-12-04 the owner measured 46 Claude Code sessions on his Mac. 26 of them each ran `npx -y @tidegap/mcp` from the plugin's `.mcp.json`: 2.8 GB in total, about 108 MB per session. About 67 MB of that is the `npm` process that `npx` leaves running, and about 41 MB is the server. The server sits idle in almost every session: a task is queued a few times a day, and the tick daemon, not the server, runs it. The cost grows with every open session, so it grows with how much the user works.

The plugin can do its work without a resident process. The hooks already run the CLI per event (`hooks/find-cli.sh`), and `tidegap queue add` already binds a task to the session it runs in (`currentSession` in `packages/cli/src/handoff/session.ts`: the capture file of the nearest `claude` ancestor, else `CLAUDE_CODE_SESSION_ID`). What blocks the switch is that some MCP tools have no CLI equivalent, and that every plugin text names MCP tools.

### Requirements

**CLI parity (PR-A)**

- R1. Each of the twelve MCP tools has a CLI command that does the same job, as the mapping table in Planning Contract states. Each gap listed there is closed, or the table names it as MCP-only with the reason.
- R2. `tidegap queue add` prints, in text, the lines the plugin's defer report needs: title, region and its source, estimated carbon, grid source (with the synthetic-data warning for the mock feed) and the ledger path. Its `--json` object gains `region`, `estimated_carbon_g_co2` and `grid_source`.
- R3. A prompt or reply text can come from stdin (`-`), so no user text passes through a shell command line.

**Plugin switch (PR-B)**

- R4. The plugin starts no resident server: no MCP process and no `npx` wrapper. The only process it adds is the hook's waiter while a `--wake` task is pending (R6). It ships no `.mcp.json` and no `mcpServers` entry, and each command runs the CLI once per call.
- R5. Every command, the skill and the hooks reach the CLI through one wrapper that finds it as the hooks do. When no CLI is found, the wrapper exits 127 with one line that says how to install it. A new session says once when the CLI is missing or older than the plugin.
- R6. A task queued by `/tidegap:defer --wake` (or a job with `--wake`) wakes the idle session exactly as `wake_session` did: same marker, same Stop hook, same waiter (23-day limit, 61-second floor).
- R7. Plugin commands and the skill never queue a shell command or author a command job. The cron guard asks before the wrapper form of `queue add --runner command` and `jobs add --command`, as it does for `tidegap`.
- R8. The skill lists the CLI commands with examples. The commands, the skill, the hooks, the manifest and the README name no MCP tool, except the README's opt-in section. A drift rule fails when a plugin file names one or when `.mcp.json` comes back.

**Opt-in MCP and docs (PR-B, PR-C)**

- R9. The plugin README, the site docs and the CHANGELOG give the opt-in MCP start for Claude Code: one `node` process, no `npx`, no wrapper process.
- R10. The site docs, the root README, the host list and the MCP README describe CLI mode as the Claude Code path. MCP stays the path for other hosts.

### Acceptance Examples

- AE1. Covers R4. **Given** a fresh Claude Code session with the 0.29 plugin, **when** `/bin/ps -axo rss,command | grep -i '[t]idegap'` runs in it, **then** no `npm exec @tidegap/mcp` and no `@tidegap/mcp` process is listed.
- AE2. Covers R1, R4. **Given** that session, **when** the user runs `/tidegap:defer summarize the README --by 4h`, then `/tidegap:check <id>`, then `/tidegap:cancel <id>`, **then** each step is one Bash call to the wrapper (`queue add`, `queue show`, `queue cancel`), and the task ends `cancelled`.
- AE3. Covers R6. **Given** `/tidegap:defer <task> --by 2h --wake`, **when** the turn ends, **then** `~/.tidegap/sessions/wake/<session_id>` exists, the Stop hook starts `queue notices --wait --rewake`, and the idle session starts a turn with the notice when the task finishes, no sooner than 61 seconds after the turn ended.
- AE4. Covers R7. **Given** a Bash call `sh "<root>/scripts/tidegap" queue add --runner command --by 2h 'ls'`, **when** the PreToolUse hook runs, **then** it answers `ask`. The same call with `jobs add --command 'ls' --daily` also asks. `queue add --by 2h -` with a prompt on stdin passes silently.
- AE5. Covers R5. **Given** no `tidegap` on `PATH` and no runtime, **when** a command runs the wrapper, **then** it exits 127 and prints one line naming `npm install -g @tidegap/cli`. **Given** a CLI at 0.28.0 and the plugin's minimum of 0.29.0, **when** a new session starts, **then** it gets one line saying the CLI is too old and how to update it, and **when** a command runs, the wrapper refuses with the same line.
- AE6. Covers R9. **Given** the two opt-in lines from the plugin README, **when** a new session starts, **then** `/bin/ps` lists one `node .../@tidegap/mcp/dist/server.js` for it and no `npm exec`.

### Scope Boundaries

- The OpenClaw plugin, the Mac app, `core-ts` and `core-py` do not change.
- The MCP server's tools and texts do not change. Its two formatters move to the CLI package (KTD5), and the server imports them; their output stays byte for byte.
- Other MCP hosts keep `npx -y @tidegap/mcp` in their docs. Only the Claude Code opt-in drops it.
- Running sessions keep their 0.28 plugin and its `npx` server until they restart. Old cache folders (0.22-0.28) are not migrated.
- Not built: a `bin/` folder in the plugin. Claude Code puts a plugin's `bin/` on the Bash `PATH`, but `claude plugin validate --strict` fails such a plugin and claude.ai refuses it (2.1.336 changelog), and a listing there is planned.
- Not built: a `tidegap mcp` subcommand. `@tidegap/mcp` depends on `@tidegap/cli` (`./usage`, `./session`), so the CLI cannot import the server without a package cycle. Moving the server into the CLI would add the MCP SDK (about 6 MB with its dependencies) to every CLI install for an opt-in path.
- Not built: in-process dispatch for `/tidegap:expedite` and `/tidegap:retry`. The CLI marks the task due, and the tick runs it within its interval (KTD6).
- Not built: a SessionStart context line with the CLI path or the session id on every session. The CLI finds the session itself, and the wrapper finds the CLI. The line stays as KTD8's fallback only.

#### Deferred to Follow-Up Work

- `cancel_all` in the MCP server leaves the wake marker of a cancelled wake task until the next tick sweep. The CLI's `queue cancel --all` releases it at once (U2). The MCP fix is a separate issue.
- MCP-only `schedule_task` parameters (`candidates`, `route_weights`, `redact_in_receipt`, `dry_run`, `dispatch`, and `deadline` together with a job repeat) get CLI flags only when a user asks.

### Assumptions

- `${CLAUDE_PLUGIN_ROOT}` is substituted in command and skill bodies. Installed plugins rely on it in skill bodies (`python "${CLAUDE_PLUGIN_ROOT}/..."`), and plugin authoring docs state it for commands. The PR-B smoke check confirms it before merge (KTD8).
- The Bash tool runs with `CLAUDE_CODE_SESSION_ID` set (Claude Code changelog: hooks, Bash and stdio MCP servers get the same id), and its process descends from the session's `claude` process. Either source is enough for `currentSession`.
- A PreToolUse `ask` from the cron guard prompts even when an `allowed-tools` rule would pre-approve the call.
- The owner accepts one prompt-free Bash call per command run in place of an MCP tool call; the transcript shows the CLI command instead of a tool name.

### Sources / Research

- Plugin today: `packages/claude-code-plugin/.mcp.json` (`npx -y @tidegap/mcp`), `hooks/find-cli.sh` (PATH, else `~/.tidegap/runtime/cli/dist/index.js` with the tick's pinned `node`), `hooks/cron-guard.sh` (`T='(tidegap|@tidegap/cli...)'`, matches a word boundary before `tidegap`).
- MCP tool surface: `packages/core-ts/src/tool-surface.ts` (parameters per host); handlers in `packages/mcp-server/src/server.ts`: `cancel_task` ends a job with `endJobOfTask` and releases markers; `expedite_task` dispatches in-process with an API key; `formatForecast` and `formatRecommendation` near the end of the file.
- CLI today: `packages/cli/src/index.ts` (command registry), `packages/cli/src/commands/queue-add.ts` (session binding, `--wake`, `QUEUE_ADD_JSON_KEYS`), `packages/cli/src/commands/queue.ts` (`runQueueCancel` without job ending, `runQueueReschedule --by` as `later --until`, `actionScheduler` with feed and region getter), `packages/cli/src/commands/jobs.ts` (`--wake failures|match=`, `--cwd` default `~`).
- Session id in the CLI: `packages/cli/src/handoff/session.ts` (`currentSession`, `requireOwnSession`).
- Drift rules: `scripts/qa/docs-drift.mjs` (S7.3, S7.4, K17, K21, K22, K25), `scripts/qa/docs-drift-plugin.mjs`.
- Claude Code changelog (2.1.336: `bin/` warning; 2.1.9: `${CLAUDE_SESSION_ID}` in skills; Bash and hooks share `CLAUDE_CODE_SESSION_ID`).

---

## Planning Contract

### Tool to CLI mapping

Plugin commands use text output. `--json` exists on every new command for scripts.

| MCP tool (parameters) | CLI equivalent | Gap |
|---|---|---|
| `schedule_task`, one-off: `prompt`, `deadline`, `title`, `provider`/`runner`, `model`, `cwd`, `permission_profile`, `result_path`, `not_before`, `after_limit_reset`, `llm_timeout`, `retries`, `retry_delay`, `wake_session` | `tidegap queue add --by <when> [--title] [--runner] [--model] [--cwd] [--profile] [--result-path] [--not-before \| --after-limit-reset] [--llm-timeout] [--retries] [--retry-delay] [--wake] -` (prompt on stdin) | none |
| `schedule_task`: `region`, `carbon_budget_g`, `output_path` | `queue add --region <zone> --carbon-budget <grams> --output <file>` | G1, G2, G3 (U1) |
| `schedule_task` reply lines (region, region_source, estimated carbon, grid source, persisted_to) | `queue add` text and `--json` | G4 (U1) |
| `schedule_task`: `deadline_kind: quota_reset`, `quota_provider` | `queue add --by quota-reset [--quota-provider]` | none |
| `schedule_task`: `repeat: quota_reset` | `queue add --by quota-reset --repeat quota-reset` | G5 (U1) |
| `schedule_task`: `repeat` daily/weekdays/weekly/every_n_hours, `every_hours`, `days`, `window`, `time_zone`, `until`, `count` | `tidegap jobs add --prompt - [--title] --daily \| --weekdays \| --weekly <days> \| --every <N>h [--window] [--tz] [--until] [--count] [--provider] [--model] [--llm-timeout] [--retries] [--retry-delay]` | G6 stdin prompt, G7 title default, G8 cwd default (U2) |
| `schedule_task`: `wake_session` or `wake_match` with a repeat | `jobs add --wake failures` / `--wake 'match=<regex>'` | none |
| `schedule_task`: `origin_session_id` | automatic: `currentSession` | none |
| `schedule_task`: `dry_run` | `tidegap plan` (window only) | MCP-only otherwise |
| `schedule_task`: `tools` | `queue add --profile read\|web\|none`; `jobs add --tools none\|files\|web` | free tool lists are MCP-only |
| `schedule_task`: `candidates`, `route_weights`, `redact_in_receipt`, `dispatch`, `deadline` with a job repeat | none | MCP-only (Deferred) |
| `check_queue_status` (list) | `tidegap queue list` and `tidegap jobs list` | none |
| `check_queue_status` (`task_id`) | `tidegap queue show <id>` | none |
| `cancel_task` (`task_id`, `series`) | `tidegap queue cancel <id> [--series]` | G9: `--series` ends the task's job (U2) |
| `cancel_all` (`status`) | `tidegap queue cancel --all [--status queued\|scheduled]` | G10 (U2) |
| `postpone_task` (`preset`, `until`, `delay_minutes`, `reset_at`) | `tidegap queue later <id> --preset \| --until \| --delay \| --reset-at` | none |
| `update_deadline` (`task_id`, `deadline`) | `tidegap queue reschedule <id> --deadline <when>` | G11 (U2) |
| `expedite_task` | `tidegap queue run-now <id>` | runs on the next tick (KTD6) |
| `retry_task` | `tidegap queue retry <id>` | runs on the next tick (KTD6) |
| `reply_task` (`task_id`, `text`, `deadline`) | `tidegap queue reply <id> - [--by <when>]` | G12 stdin text (U2) |
| `recommend_window` (`deadline`, `region`, `carbon_budget_g`, `model`) | `tidegap plan --by <when> [--region] [--carbon-budget] [--model] [--json]` | G13 (U3) |
| `get_grid_forecast` (`region`, `hours`) | `tidegap grid [<zone>] [--hours <n>] [--json]` | G14 (U3) |
| `tidegap_usage` (`include_spend`) | `tidegap usage [--spend] [--json]` | none |

### Key Technical Decisions

- KTD1. **`queue add` takes the remaining one-off parameters.** `--region` goes through the core's `checkRequestedRegion` and into the write scheduler's region getter, which `actionScheduler` already accepts. `--carbon-budget <grams>` becomes the scheduler's `carbonBudgetG`; the name avoids `jobs add --budget`, which is US dollars. `--output <file>` becomes the spec's `outputPath`, checked with the core's `outputPathError` (the rule `output_path` uses: an existing regular file the user owns may be replaced), with the same folder context as `--result-path`. `--repeat quota-reset` needs `--by quota-reset`.
- KTD2. **`queue add` prints what `schedule_task` printed.** Text gains `title`, `region`, `region_source`, `estimated_carbon_g_co2`, `grid_source` (with the synthetic warning for `mock`) and `persisted_to`. `QUEUE_ADD_JSON_KEYS` appends `region`, `estimated_carbon_g_co2` and `grid_source`; existing keys keep their order, and the handoff page lists the new ones (K21).
- KTD3. **Job parity with `schedule_task` and `repeat`.** `jobs add --prompt -` reads the prompt from stdin. Without `--title`, a prompt job takes the title rule of `scheduleJobInput` (the prompt). Without `--cwd`, a prompt job created inside a Claude Code session runs in that session's project folder, as `schedule_task` with `repeat` does. Outside a session, and for command jobs, the default stays `~`. Without `--tools`, a `claude-code` prompt job created inside a session takes `files` when the session's folder is known, else `web`, as the `schedule_task` job branch does; other providers keep `none`, and an explicit `--tools` wins.
- KTD4. **Cancel and deadline parity.** `queue cancel --series` on a job's run ends the job with `endJobOfTask`, then releases the wake markers of the task's session and the job's session, as `cancel_task` does. `queue cancel --all [--status]` cancels each queued or scheduled task, releases wake markers, and prints `Cancelled N of M` with one line per refusal; it takes no task id. `queue reschedule --deadline <when>` calls `updateDeadline`, earlier or later, as a fifth exclusive target; `--by` keeps its `later` meaning.
- KTD5. **`tidegap plan` and `tidegap grid` share the MCP text.** `formatForecast` and `formatRecommendation` move from `packages/mcp-server/src/server.ts` to a new `packages/cli/src/forecast-format.ts`, exported as the subpath `@tidegap/cli/forecast`. The server imports them from there; the dependency already points from the MCP package to the CLI. Region resolution uses the CLI's `currentRegion`. `plan` exits 1 on `CarbonBudgetExceededError` and prints the cheapest feasible window it reports.
- KTD6. **Expedite and retry stay with the tick.** `queue run-now` and `queue retry` mark the task due, and the tick runs it within one interval (60 s by default). The MCP server dispatched an API task in its own process; the CLI keeps one dispatcher, as the session-wake and notice paths assume. The commands relay the reply's next-tick line, which says when the daemon does not run.
- KTD7. **One wrapper, in `scripts/`, named `tidegap`.** `packages/claude-code-plugin/scripts/tidegap` is a POSIX sh script. It sources `../hooks/find-cli.sh`, checks `tidegap --version` against a minimum-CLI constant in the wrapper (0.29.0) and refuses with exit 1 and the one-line update command when the CLI is older, then runs `tidegap_cli "$@"` and passes stdin, stdout, stderr and the exit code through. With no CLI it prints one line to stderr (the install command and the runtime folder it looked in, as `session-start.sh` does) and exits 127. The version gate matters because a 0.28 CLI accepts `jobs add --prompt -` and `queue reply <id> -` and would store the literal `-` as the text. The file name ends in `tidegap`, so the cron guard's existing word match sees `.../scripts/tidegap queue add` with no new pattern (AE4).
- KTD8. **Commands call `sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" <args>`.** The skill uses the same form. Each command's `allowed-tools` pre-approves only that wrapper with its own subcommands. The exact pattern syntax is checked in the PR-B smoke. Fallback, only if the smoke shows no substitution: `session-start.sh` prints one context line per new session with the wrapper's absolute path, and the commands refer to that line.
- KTD9. **The CLI finds the session; the commands pass no session id.** `queue add` and `jobs add` already bind the session through `currentSession`, so `--wake` arms the same marker that the Stop hook reads (AE3). The commands drop `origin_session_id` and pass no `--session`. If no session is found, the reply says `notices: off`, and `--wake` is refused with exit 2 before anything is queued; the command relays either line.
- KTD10. **User text goes on stdin through a quoted heredoc.** The prompt of `queue add` and `jobs add` and the text of `queue reply` are passed as `-` with `<<'TIDEGAP_TEXT'`, so the shell expands nothing in them. A `--title` the user gave is single-quoted, with each `'` written as `'\''`. If the text holds a line `TIDEGAP_TEXT`, the command picks another delimiter.
- KTD11. **A new session says once when the CLI is older than the plugin.** `session-start.sh` reads the wrapper's minimum-CLI constant (not `plugin.json`, whose version stays 0.28.0 until the release) and compares it with `tidegap --version` as three numbers. When the CLI is older, on `startup` (or no `source`) only, it prints one line with the update command. The no-CLI line now says that the `/tidegap` commands need the CLI too.
- KTD12. **The opt-in MCP start is the published server run by `node`.** The plugin README and docs give `npm install -g @tidegap/mcp`, then `claude mcp add --scope user tidegap -- "$(command -v node)" "$(npm root -g)/@tidegap/mcp/dist/server.js"`. One process: no `npx`, no `npm` wrapper, no shell. Absolute paths work when Claude Code starts without the login shell's `PATH`; the `tidegap-mcp` bin's `#!/usr/bin/env node` would not. After a Node or Tidegap upgrade the user runs both lines again, and updates the CLI and the server together. `--scope local` limits it to one project. No code changes for this.

### High-Level Technical Design

A `/tidegap` command in CLI mode. Nothing stays running after the call; the hooks are unchanged.

```mermaid
flowchart LR
  M[model runs /tidegap:defer] --> B[Bash: sh plugin/scripts/tidegap queue add ... - heredoc]
  B --> G{cron-guard PreToolUse}
  G -->|--runner command or jobs add --command| ASK[ask the user]
  G -->|prompt task| W[wrapper: find-cli.sh]
  W -->|no CLI| E[exit 127, one install line]
  W -->|tidegap on PATH or runtime + node| C[tidegap queue add]
  C --> S[currentSession: capture file or CLAUDE_CODE_SESSION_ID]
  C --> L[(~/.tidegap/queue.db)]
  C -->|--wake| K[wake marker]
  K --> H[Stop hook: session-wake.sh, waiter, rewake]
  L --> T[tick daemon runs the task]
```

The PR order. Each PR starts from `main` after the one before it merges.

```mermaid
flowchart LR
  A[PR-A: CLI parity U1-U3] --> B[PR-B: plugin switch U4-U6]
  B --> SM[orchestrator smoke: --plugin-dir session]
  SM --> C[PR-C: docs U7]
  C --> R[release PR 0.29.0, orchestrator]
  R --> AC[acceptance: fresh session, ps, defer-check-cancel]
```

### Sequencing

PR-A is the foundation: PR-B's commands call commands and flags that PR-A adds, and docs-drift checks every flag a plugin file names against the built CLI. PR-C describes the plugin as PR-B leaves it. No two PRs run at once, so no file is shared between parallel streams. `CHANGELOG.md` gets an entry in each PR under `[Unreleased]`.

### Risks

- **`${CLAUDE_PLUGIN_ROOT}` is not substituted in a command body.** Then the model would run a path with a literal variable. Mitigation: the PR-B smoke runs before merge; KTD8 names the fallback.
- **A permission prompt on every command.** An `allowed-tools` pattern that does not match the call's exact form leaves a prompt each time. The command still works. The smoke records whether `/tidegap:check` runs without a prompt.
- **A session id that is stale after `/clear`.** On a Claude Code install whose process is not named `claude`, `currentSession` falls back to `CLAUDE_CODE_SESSION_ID`. If that value does not change on `/clear`, a task binds to the old session. The MCP server had the same fallback. The smoke checks it once after `/clear`.
- **An old CLI with a new plugin.** The plugin updates from the marketplace; the CLI does not. KTD11 tells the user at session start, and each command tells the user to update the CLI when the CLI rejects a command or flag.
- **A sandboxed Bash tool.** A sandbox that does not allow writes to `~/.tidegap` makes every write command fail, and `12-handoff.md` named the MCP tools as the way around it. Each command relays the error and names both fixes: allow `~/.tidegap` in the sandbox, or use the opt-in MCP start (KTD12). The plugin README and `12-handoff.md` say the same (U6, U7).
- **Text in a heredoc trips the cron guard.** A prompt that contains `crontab -e` or `--runner` makes the guard ask. That is acceptable: the guard never denies.

---

## Implementation Units

### PR-A: `feat/cli-tool-parity`

Waits on: nothing.

### U1. `queue add`: region, carbon budget, output file, quota-reset series, reply lines

- **Goal:** `queue add` covers every one-off `schedule_task` parameter the plugin passes and prints the defer report's fields (KTD1, KTD2).
- **Requirements:** R1, R2, R3.
- **Dependencies:** none.
- **Files:**
  - `packages/cli/src/commands/queue-add.ts`
  - `packages/cli/src/index.ts` (the `queue add` options)
  - `packages/cli/test/queue-add.test.ts`
  - `apps/web/content/docs/12-handoff.md` (the `--json` key list, K21)
- **Approach:**
  1. Add `--region`, `--carbon-budget`, `--output` and `--repeat` to the option list and to `QueueAddOptions`. Reject `--output` and `--carbon-budget` for runner `command`, as `--model` is rejected today. Reject `--repeat` other than `quota-reset`, and `--repeat quota-reset` without `--by quota-reset`.
  2. Validate the region with `checkRequestedRegion` and pass it as the scheduler's `region`; record its source for the reply.
  3. Pass `carbonBudgetG` in the defer options and `outputPath` in the spec. Pass `repeat: "quota_reset"` for the series.
  4. Extend the text reply and `QUEUE_ADD_JSON_KEYS` per KTD2. Follow `fetchGridSource` and `formatGridSourceLine` in the server for the grid-source text.
- **Patterns to follow:** the `schedule_task` branch of `packages/mcp-server/src/server.ts` for the defer options and reply lines; the existing `--result-path` check for `--output`.
- **Test scenarios:**
  - `--region GB` queues the task with region `GB`; the reply has `region: GB` and `region_source: flag`.
  - `--region Atlantis` exits 2 with the core's unknown-zone text, and nothing is queued.
  - `--carbon-budget 0.001` with a deadline whose cleanest window exceeds it fails with the carbon-budget error, and nothing is queued.
  - `--output <tmp>/out.json` queues the task with that output path; an existing regular file the user owns at that path also queues; a link or a folder there exits 2; `--output ~/.ssh/x.json` exits 2; `--output` with `--runner command` exits 2.
  - `--by quota-reset --repeat quota-reset` with one configured reset queues a series occurrence; `--repeat quota-reset --by 2h` exits 2; `--repeat daily` exits 2 and names `tidegap jobs add`.
  - With the mock feed, the text reply has the synthetic-data warning, and `--json` has `grid_source` set to the mock source.
  - `--json` keys equal `QUEUE_ADD_JSON_KEYS` in order, and the old keys keep their positions.
  - A prompt read from stdin (`-`) that holds `$HOME`, backticks and quotes is stored byte for byte.
- **Verification:** `pnpm --filter @tidegap/cli test` passes; docs-drift K21 passes.

### U2. Queue and job writes: cancel, deadline, stdin text, job defaults

- **Goal:** close G6-G12: job parity with `schedule_task` and `repeat` (KTD3), cancel and deadline parity (KTD4), and stdin text for replies.
- **Requirements:** R1, R3, R6.
- **Dependencies:** U1 (shares `index.ts`).
- **Files:**
  - `packages/cli/src/commands/queue.ts` (`runQueueCancel`, `runQueueReschedule`, `runQueueReply`)
  - `packages/cli/src/commands/jobs.ts` (`--prompt -`, title and cwd defaults)
  - `packages/cli/src/index.ts` (`queue cancel [task-id] --all --status`, `reschedule --deadline`, `reply <id> <text|->`)
  - `packages/cli/test/queue.test.ts`
  - `packages/cli/test/jobs-cli.test.ts`
- **Approach:**
  1. `runQueueCancel`: with `series`, call `endJobOfTask` first and skip the series flag when a job ended. Release the markers of `rec.originSessionId` (wake task) and `jobWakeSession(job)`. Print `job <id>: ended` when it did.
  2. Add a cancel-all path: exactly one of a task id or `--all`; `--status` only with `--all`. Each refusal is a line, and the exit code is 1 when any refusal happened.
  3. `runQueueReschedule`: add `deadline` to the exclusive targets and call `scheduler.updateDeadline`.
  4. `queue reply <id> -` reads stdin with the 32,000-character limit; `jobs add --prompt -` reads stdin with the `queue add` byte cap.
  5. `jobs add`: title default as KTD3; cwd default from `currentSession(...)?.cwd` for a prompt job when no `--cwd` and no `--file` cwd is given; tools default per KTD3, with the `--tools` help text saying so.
- **Patterns to follow:** `cancel_task`, `cancel_all` and `update_deadline` in `packages/mcp-server/src/server.ts`; `readStdinText` in `queue-add.ts`; `wakeFlag` in `jobs.ts` for session lookup.
- **Test scenarios:**
  - `queue cancel <run-id> --series` on a job's pending run ends the job (`jobs list --all` shows it ended), cancels the run, and removes the session's wake marker when no other wake work remains.
  - `queue cancel <id> --series` on a non-job series ends the series as today.
  - `queue cancel --all` with two queued, one scheduled and one completed task cancels three and prints `Cancelled 3 of 3`; `--all --status scheduled` cancels one.
  - `queue cancel --all` removes the wake marker of a session whose only wake task it cancelled.
  - `queue cancel` with both an id and `--all`, or with neither, exits with a usage error.
  - `queue reschedule <id> --deadline 1h` on a task due in 3 h moves the deadline earlier and replans; `--deadline` with `--at` is refused; `--deadline` in the past is refused.
  - `queue reply <id> -` with stdin text queues a child task with that text; an empty stdin is refused.
  - `jobs add --prompt - --daily` inside a fake session (sources with a project folder) stores that folder as cwd, the prompt as title and tools `files`; outside a session cwd is `~` and tools `web`; `--provider anthropic` keeps tools `none`; an explicit `--tools none` wins; `--command` jobs keep `~`.
- **Verification:** `pnpm --filter @tidegap/cli test` passes.

### U3. `tidegap plan` and `tidegap grid`; the mapping table

- **Goal:** the CLI previews a window and shows a forecast with the MCP text (KTD5); the CLI docs carry the mapping table.
- **Requirements:** R1.
- **Dependencies:** U2 (shares `index.ts`).
- **Files:**
  - `packages/cli/src/forecast-format.ts` (new: the two formatters)
  - `packages/cli/src/commands/forecast.ts` (new: `runPlan`, `runGrid`)
  - `packages/cli/src/index.ts` (register `plan`, `grid`)
  - `packages/cli/package.json` (the `./forecast` export)
  - `packages/mcp-server/src/server.ts` (import the formatters)
  - `packages/cli/test/forecast.test.ts` (new)
  - `apps/web/content/docs/03-cli.md` (the two commands and the mapping table)
  - `CHANGELOG.md` (`### Added` and `### Changed` for U1-U3)
- **Approach:**
  1. Move the formatters unchanged; re-export nothing from the server that tests import, or update those imports.
  2. `plan --by <when>`: parse with `parseWhen`, resolve the region (flag, then `currentRegion`), call the core's `recommendWindow` with the default grid feed, print `formatRecommendation`, or JSON of the result.
  3. `grid [zone] --hours <1-72>`: default 24 hours and the resolved region; print `formatForecast`, or JSON.
  4. Add both commands and the table from Planning Contract to `03-cli.md`.
- **Patterns to follow:** `region show` for region resolution and `--json`; the `recommend_window` and `get_grid_forecast` handlers.
- **Test scenarios:**
  - `plan --by 6h --region GB` on the mock feed prints the same text the MCP `recommend_window` prints for the same inputs and clock.
  - `plan` with no `--region` uses the stored region and names its source.
  - `plan --by 6h --carbon-budget 0.0001` exits 1 and names the cheapest feasible window.
  - `plan --by 2020-01-01T00:00:00Z` exits 2: the deadline is not in the future.
  - `grid GB --hours 12` prints 12 hourly points; `--hours 0` and `--hours 73` exit 2; an unknown zone exits 2 with the core's text.
  - `--json` on both prints one parseable object.
  - The MCP server tests for `recommend_window` and `get_grid_forecast` pass unchanged.
- **Verification:** `pnpm --filter @tidegap/cli test` and `pnpm --filter @tidegap/mcp test` pass; the gate passes; `pnpm qa cli` and `pnpm qa mcp` pass, each alone.

### PR-B: `feat/plugin-cli-mode`

Waits on: PR-A merged (the commands and flags it adds must be on `main`, since docs-drift reads the built CLI).

### U4. The wrapper and the hooks

- **Goal:** one wrapper runs the CLI for commands and the skill (KTD7); the hooks' texts stop naming MCP tools; a new session says when the CLI is missing or old (KTD11).
- **Requirements:** R4, R5, R7, R8.
- **Dependencies:** none in this PR.
- **Files:**
  - `packages/claude-code-plugin/scripts/tidegap` (new)
  - `packages/claude-code-plugin/hooks/session-start.sh`
  - `packages/claude-code-plugin/hooks/prompt-hint.sh` (context line: `/tidegap:defer <task> --repeat ...`)
  - `packages/claude-code-plugin/hooks/cron-guard.sh` (reason texts only)
  - `packages/claude-code-plugin/hooks/session-capture.sh`, `packages/claude-code-plugin/hooks/session-wake.sh` (header comments: the CLI, not the MCP server)
  - `scripts/plugin-hooks.test.mjs`
- **Approach:**
  1. Write the wrapper per KTD7. It writes no file and loads no LaunchAgent; it exits with the CLI's code.
  2. `session-start.sh`: after the unread line, compare versions per KTD11; print the line only for `startup` or no source.
  3. Replace every `schedule_task` in hook output with the CLI or slash-command form.
- **Execution note:** test-first for the cron guard: add the wrapper-form cases before touching the guard's texts.
- **Test scenarios:**
  - The wrapper with a fake `tidegap` on `PATH` passes args, stdin and exit code 3 through.
  - With no `tidegap` on `PATH` and a fake runtime plus `node`, the wrapper runs the runtime CLI.
  - With neither, it exits 127 with one stderr line that names `npm install -g @tidegap/cli`.
  - A fake CLI that reports `0.28.0` makes the wrapper exit 1 with the update line, and the CLI never runs the subcommand; `0.29.0` and `0.30.1` pass.
  - Covers AE4. The cron guard asks for `sh "/p/scripts/tidegap" queue add --runner command --by 2h 'ls'` and for `sh "/p/scripts/tidegap" jobs add --command 'ls' --daily`; it passes `sh "/p/scripts/tidegap" queue add --by 2h -` with a heredoc prompt and `jobs add --prompt - --daily`.
  - Covers AE5. `session-start.sh` with a fake CLI printing `0.28.0` and the minimum at `0.29.0` prints the update line on `startup`, and nothing about versions on `resume`; with `0.29.0` or `0.30.1` it prints no version line.
  - The prompt hint's context line names `/tidegap:defer` and `tidegap jobs add --command`, and no `schedule_task`.
- **Verification:** `node --test scripts/plugin-hooks.test.mjs` passes.

### U5. The 11 commands and the manifest

- **Goal:** each command drives the CLI through the wrapper with text output, and the plugin ships no MCP server (KTD8-KTD10).
- **Requirements:** R1, R4, R6, R7, R8.
- **Dependencies:** U4.
- **Files:**
  - `packages/claude-code-plugin/commands/{defer,plan,check,cancel,expedite,reschedule,retry,reply,grid,later,usage}.md`
  - `packages/claude-code-plugin/.claude-plugin/plugin.json` (description only; version stays)
  - `packages/claude-code-plugin/.mcp.json` (deleted)
  - `scripts/qa/docs-drift-plugin.mjs` and `scripts/qa/docs-drift-plugin.test.mjs` (S7.3 rewrite)
  - `scripts/qa/docs-drift.mjs` (the S7.3 track; K17 reads `defer.md` and the skill as before)
- **Approach:**
  1. Map each command to its row in the mapping table. `defer` adds `--wake` (one-off: `queue add --wake`; job: `jobs add --wake failures`, or `--wake 'match=<regex>'` when the user names a pattern). `--budget` becomes `--carbon-budget`; `--provider` becomes `--runner` for one-off tasks and `--provider` for jobs. `--by` with a job repeat is not passed, and the command tells the user that a job's first run takes the cleanest hour of its first period.
  2. Each command: one fenced invocation per path, user text per KTD10, and on a non-zero exit relay stderr verbatim and stop. An unknown command or flag means an old CLI: tell the user to update it. A write refused on `~/.tidegap` means a sandboxed Bash tool: name both fixes from Risks.
  3. `frontmatter`: keep every `description` word for word (trigger phrases); add `allowed-tools` per KTD8.
  4. Rewrite S7.3 (`commandToolProblems`) to check, in each command, that every `tidegap <command>` and its flags exist in the built CLI's command map, as S7.4 does for the skill.
- **Patterns to follow:** the current command bodies for the report shapes; `unknownFlags` in `scripts/qa/docs-drift.mjs`.
- **Test scenarios:**
  - S7.3 unit tests: a command naming `tidegap queue add --by` passes; `tidegap queue add --budget` fails with the flag named; `tidegap queu list` fails; a command that names no `tidegap` command fails (no vacuous pass).
  - Each changed frontmatter parses with a YAML parser, and a one-time script finds no trigger phrase of the old descriptions missing from the new ones (record its output in the PR).
  - `git ls-files packages/claude-code-plugin` lists no `.mcp.json`.
- **Verification:** `node --test scripts/qa/docs-drift-plugin.test.mjs` passes; `node scripts/qa/docs-drift.mjs` passes after `pnpm build`.

### U6. The skill, the plugin README and the no-MCP rule

- **Goal:** the skill and the README explain CLI mode with examples; a drift rule keeps MCP tool names and `.mcp.json` out of the plugin (R8); the README documents the opt-in (KTD12).
- **Requirements:** R5, R6, R8, R9.
- **Dependencies:** U5.
- **Files:**
  - `packages/claude-code-plugin/skills/tidegap/SKILL.md`
  - `packages/claude-code-plugin/README.md`
  - `scripts/qa/docs-drift-plugin.mjs` and `scripts/qa/docs-drift-plugin.test.mjs` (new rule; S7.4 and K22 inputs)
  - `scripts/qa/docs-drift.mjs` (track for the new rule)
  - `CHANGELOG.md` (`### Changed`: CLI mode, with the opt-in lines)
- **Approach:**
  1. Skill: replace "MCP tools" with a "CLI" section that lists the wrapper form and one example per command; keep the four K22 facts in their sections and stay within 260 lines (K25). The description keeps all its trigger phrases and names `/tidegap:defer` and `tidegap queue add` instead of `schedule_task`.
  2. README: install now includes `npm install -g @tidegap/cli` and `tidegap install`; "Files" lists `scripts/tidegap` and no `.mcp.json`; a heading `## MCP server (opt-in)` holds KTD12's lines, the scope note and the removal command; one sentence says that a sandboxed Bash tool needs `~/.tidegap` allowed, or the opt-in.
  3. New rule (a pure function in `docs-drift-plugin.mjs`): fail when any tracked file under `packages/claude-code-plugin` is `.mcp.json`, when `plugin.json` has `mcpServers`, or when a plugin file names an MCP tool (the names from the built core's `toolsForHost("mcp")`) or `mcp__plugin_tidegap`. The README section under `## MCP server (opt-in)` is exempt, and it must contain no `npx`. The rule fails when it reads no file or no tool name.
  4. S7.4: require at least one `tidegap <command>` instead of at least one tool.
- **Execution note:** after the last content change, the orchestrator runs the cheap-model skill check: a Haiku agent gets only the SKILL.md text and these questions, and the PR records answers and verdicts.
  1. How do you queue "summarize the open issues by tomorrow" from this session? Key: `/tidegap:defer ... --by 24h` (it runs `tidegap queue add` through the plugin's wrapper); never run it inline.
  2. How do you see whether task `t-abc` finished and what it returned? Key: `/tidegap:check t-abc` (`tidegap queue show t-abc`).
  3. The user says "every night, check new issues". Key: propose Tidegap, ask one question, then `/tidegap:defer <task> --repeat daily --window 22:00-08:00`; a shell command job is shown for the user to run, never run.
  4. The user wants the session to continue by itself when the task is done. Key: `--wake`; it spends a model turn; the session wakes while it runs, up to 23 days after its last turn.
  5. A `/tidegap` command fails with "no tidegap CLI found". Key: tell the user to install `@tidegap/cli` (and `tidegap install`), or to add `tidegap` and `node` to the `PATH` that starts `claude`.
  6. Does the plugin keep an MCP server running? Key: no; each command runs the CLI once; the MCP server is an opt-in in the plugin README.
  7. A task is queued with `--not-before 70m --by 3h`. When does it run? Key: at the cleanest hour in that window, not at 70 minutes.
- **Test scenarios:**
  - New rule: a fixture plugin with `.mcp.json` fails; one whose command names `check_queue_status` fails; one whose README names `schedule_task` only under `## MCP server (opt-in)` passes; that section with `npx -y @tidegap/mcp` fails; an empty file list fails.
  - S7.4: a skill naming `tidegap queue add --by 4h` and every slash command passes with no tool name; a skill with no `tidegap` command fails.
  - K22 and K25 pass on the new skill.
- **Verification:** `node --test scripts/qa/docs-drift-plugin.test.mjs scripts/plugin-hooks.test.mjs` passes; the gate passes; `pnpm qa cli` passes alone.

**Orchestrator smoke before PR-B merges** (not a `ce-work` step; it uses the owner's real install): make a scratch folder with a `tidegap` shim that runs `node <worktree>/packages/cli/dist/index.js "$@"`, put it first on `PATH`, and start `claude --plugin-dir <worktree>/packages/claude-code-plugin` with the marketplace `tidegap` plugin disabled for that session. Check AE1 and AE2. Check AE4 live: inside a command whose `allowed-tools` matches the wrapper, one Bash call `queue add --runner command --by 2h 'ls'` must raise a permission prompt (decline it). Record whether `/tidegap:check` ran without a permission prompt, and whether the session id stays correct after `/clear` (Risks).

### PR-C: `docs/plugin-cli-mode`

Waits on: PR-B merged.

### U7. Site docs, root README, host list and MCP README

- **Goal:** every doc outside the plugin names CLI mode as the Claude Code path and gives the opt-in MCP start without `npx` (R9, R10).
- **Requirements:** R9, R10.
- **Dependencies:** none in this PR.
- **Files:**
  - `README.md` (Quick start "As a Claude Code plugin", the Components row of the plugin)
  - `CONCEPTS.md` (the KD10 line: "through the MCP tools or the plugin's commands")
  - `apps/web/content/docs/01-install.md`, `apps/web/content/docs/02-hosts.md`, `apps/web/content/docs/10-jobs.md`, `apps/web/content/docs/12-handoff.md` (sentences that make an MCP tool the Claude Code path; the 12-handoff "Sandboxed Bash" paragraph keeps its advice and points its alternative at the opt-in MCP start)
  - `apps/web/src/lib/hosts.ts` (the `claude-code` entry: description and command include the CLI install) and its tests under `apps/web`
  - `apps/web/public/install.md` (the Claude Code heading)
  - `packages/mcp-server/README.md` (a Claude Code line with KTD12's start)
  - `.claude-plugin/marketplace.json` (descriptions: no "MCP scheduler", no "auto-wires")
  - `docs/solutions/best-practices/agent-hooks-for-scheduling-intents.md` (the sentence about the plugin's `.mcp.json`)
  - generated: `apps/web/src/lib/docs.generated.ts`, `apps/web/public/llms-full.txt` via `pnpm gen:docs`
- **Approach:** change only sentences that present an MCP tool or `.mcp.json` as how Claude Code uses Tidegap; leave the MCP tool reference (`04-tools.md`) and other hosts' `npx` lines. Check each changed sentence against the code (claims lens).
- **Test expectation:** none for the prose; `apps/web` tests cover `hosts.ts`.
- **Verification:** the gate passes; `pnpm --filter ./apps/web test` passes; `rg -n 'auto-wires|\.mcp\.json' README.md apps/web/content apps/web/src/lib/hosts.ts .claude-plugin` finds nothing that describes the current plugin.

---

## Verification Contract

| Check | When | Proves |
|---|---|---|
| `pnpm build && pnpm typecheck && pnpm gen:tests:check && pnpm gen:docs:check && node scripts/qa/docs-drift.mjs` | each PR | the repo gate, K21, S7.3, S7.4, K22, K25 and the new rule |
| `pnpm --filter @tidegap/cli test` | PR-A | U1, U2, U3 |
| `pnpm --filter @tidegap/mcp test` | PR-A | the formatter move keeps the MCP text (U3) |
| `node --test scripts/plugin-hooks.test.mjs scripts/qa/docs-drift-plugin.test.mjs` | PR-B | U4, U5, U6 |
| `pnpm qa cli` | each PR, alone | the CLI and hook flows, wake and notices (S29) |
| `pnpm qa mcp` | PR-A, alone | the server after the formatter move |
| `pnpm --filter ./apps/web test` | PR-C | `hosts.ts` |
| cheap-model skill check | PR-B, after the last skill change | U6's seven questions |
| orchestrator smoke | PR-B, before merge | AE1, AE2, AE4, KTD8 |
| acceptance after the 0.29.0 release is installed | orchestrator | AE1, AE2, AE3, AE5 on the owner's Mac; AE6 when the owner tries the opt-in |

The Python twin needs no test: no core function changes.

---

## Definition of Done

- Each PR's checks pass, and its `ce-code-review` has no open blocker.
- AE1-AE5 hold through the tests, the smoke and the acceptance; AE6 holds when tried.
- No file in `packages/claude-code-plugin` names an MCP tool outside the README's opt-in section, and no `.mcp.json` exists there.
- Every MCP tool has a row in the mapping table in `apps/web/content/docs/03-cli.md`.
- CHANGELOG `[Unreleased]`: `### Added` for the new commands and flags (PR-A), `### Changed` for the cancel, job-default and plugin changes, with the opt-in MCP lines (PR-A, PR-B).
- No version bump, no release, no merge by the agent.
- No code from abandoned attempts remains in the diff.

---

## Deferred / Open Questions

- None blocking. The PR-B smoke settles the two runtime facts this plan assumes (KTD8 substitution, and the `allowed-tools` pattern).
