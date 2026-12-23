---
description: Queue a task that can wait — one run of one runner at the cleanest grid hour before the deadline, through the Anthropic/OpenAI Batch APIs (50% of sync list price, projected) when the runner and deadline allow, with a signed carbon receipt; --repeat makes a recurring job. Invoke this command automatically whenever the user signals a task is not time-critical — phrases like "do this later", "by tomorrow", "tonight", "overnight", "by EOD", "sometime this week", "when you have a moment", "remind me to", "queue this up", "schedule this", "no rush", "not urgent". Don't run the task inline; route it through /tidegap:defer with the user's wording converted to an ISO-8601 deadline. Use /tidegap:plan to preview without queueing.
allowed-tools: Bash(sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue add:*), Bash(sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" jobs add:*)
---

The user wants to defer the following task to a cleaner-grid window. This
command queues it with the `tidegap` CLI, through the plugin's wrapper
`sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap"`: one Bash call, and nothing keeps running after it. This is the
central UX of the Tidegap Claude Code plugin: take a "do it later" request
and route it to a real scheduler.

## When to invoke automatically (without the user explicitly typing /tidegap:defer)

Any of these signals means the user has implicitly opted into deferral.
Convert their wording to a deadline (a duration such as `24h`, or an
ISO-8601 time with its offset) and run the command below with `--by`:

| User phrase                  | Implied deadline                        |
| ---------------------------- | --------------------------------------- |
| "by tomorrow"                | tomorrow, end of working day (18:00)    |
| "tonight" / "overnight"      | tomorrow, 06:00 local                   |
| "by EOD"                     | today, 18:00 local                      |
| "this week"                  | Friday, 18:00 local                     |
| "next week"                  | next Friday, 18:00 local                |
| "when you have a moment"     | +24 h                                   |
| "remind me to X"             | +24 h, unless a time is named           |
| "no rush" / "not urgent"     | +48 h                                   |
| "schedule this for X"        | parse X explicitly                      |
| "queue this up"              | +12 h                                   |
| "before my weekly limit resets" / "before the quota resets" | `--by quota-reset` |

If the user does NOT signal "later" (e.g. "summarize this", "write a
function", "what does X do"), do not auto-defer. Run inline.

If the user explicitly typed `/tidegap:defer ...`, follow the explicit
args. The auto-invocation above is for the unprompted case only.

## Arguments

`$ARGUMENTS`

Parse `$ARGUMENTS` into:

- **Prompt** — everything before the first `--` flag, or the whole argument
  string if no flags are present. Required. If empty, ask the user what task
  they want to defer.
- **`--by <when>`** — deadline: a duration (`30m`, `2h`, `24h`, `3d`, `1w`)
  or an ISO-8601 time with its offset. **Default: `24h`.** It must be in
  the future. `--by quota-reset` (or `--by quota-reset:<label>`, e.g.
  `quota-reset:claude`) means "before the next weekly subscription-quota
  reset": pass `--by quota-reset`, plus `--quota-provider <label>` when a
  label is named. The CLI reads the reset from `TIDEGAP_QUOTA_RESET_<LABEL>`
  in `~/.tidegap/config`; if it answers that no quota reset is configured,
  relay its message.
- **`--title <text>`** — optional short title. Default: the first line of
  the prompt.
- **`--carbon-budget <grams>`** (also accept `--budget <grams>`) — optional
  hard cap on grams CO2-equivalent, for a one-off task. If no window inside
  the deadline stays under it, nothing is queued and the CLI exits 1.
- **`--region <zone>`** — optional Electricity Maps zone code (e.g.
  `US-CAL-CISO`, `GB`, `FR`). **Default: leave it out** — the CLI resolves
  its own default (`TIDEGAP_DEFAULT_REGION` if configured, then the stored
  setting from `tidegap region set`, then a guess from the machine's time
  zone, falling back to `GB`). The `region` and `region_source` lines of
  the reply say what it picked and why; relay them to the user.
- **`--model <name>`** — optional vendor model id (e.g.
  `claude-sonnet-5`). Without it the runner's default model is used. The
  `created` event (`/tidegap:check <task_id>`) names the model.
- **`--output <abs-path>`** — optional absolute file path, for a one-off
  task. When the task completes, Tidegap writes `{ taskId, result, receipt }`
  as JSON to this path. Useful if the user wants the result to land in a
  watched folder (so `tail -f` or a file-watcher surfaces it) rather
  than polling `/tidegap:check` by hand. The path must be in this
  project or the temp folder; `~/.tidegap`, `~/.config` and the other
  protected folders are refused. Recommend `/tmp/tidegap-<name>.json`
  when the user is unsure where to put it.
- **`--provider <anthropic|openai|gemini|ollama|claude-code>`** — optional.
  Default: `claude-code` when queued from a Claude Code session, else
  `anthropic`. A one-off task passes it as `--runner`, a job as
  `--provider`. Never pass `command`: see the shell-command note below.
- **`--repeat <none|daily|weekdays|weekly|every_n_hours>`** — optional.
  Default `none`: the task runs once, also with `--by quota-reset`.
  `daily`, `weekdays`, `weekly` and `every_n_hours` create a **job**: each
  run is a new task with this prompt, started fresh at the cleanest hour of
  its period ("every night" is `daily` with `--window 22:00-08:00`). A job
  runs in this session's project folder. A job takes no `--region`,
  `--carbon-budget` or `--output`: if the user gave one with a job repeat,
  tell them it is not supported for jobs and ask whether to drop it; never
  send it. A job takes no deadline either: do not pass `--by`, and tell the
  user that the first run takes the cleanest hour of its first period.
  `--by quota-reset --repeat weekly` keeps the older series that repeats
  before every weekly reset (`queue add --repeat quota-reset`); any other
  repeat with `--by quota-reset` is a job, which takes no deadline.
  End a job or series with `/tidegap:cancel <task_id> --series`.
- **`--every <N>h`** — hours between runs for `--repeat every_n_hours`
  (2 to 168). Required with it; omit otherwise.
- **`--days <mon,thu>`** — weekdays for `--repeat weekly`. Default: today.
- **`--window <HH:MM-HH:MM>`** — local hours a job may run in, for `daily`,
  `weekdays` or `weekly`, e.g. `22:00-08:00` for "at night". When the user
  says "every night" with no hours, ask once; offer `22:00-08:00`.
- **`--tz <zone>`** — IANA time zone for `--window` and `--days`. Default:
  the machine's zone.
- **`--until <YYYY-MM-DD>`** / **`--count <N>`** — end a job after that
  local day, or after N runs ("for 5 days", "10 times").
- **`--llm-timeout <duration>`** — time limit of the run, or of each job run:
  `90s`, `45m`, `2h`, up to `7d`, or `none` for no limit. Default: the user's
  setting (`tidegap limits`), else 30 minutes for `claude-code` and
  10 minutes for an API provider. A run stopped at the limit fails. See
  [Run limits](https://www.tidegap.com/docs#limits).
- **`--retries <n>`** — automatic retries of a failed run, or of each job
  run: `0` to `10`; `0` runs it once. Default: the user's setting, else 1.
  Only the final outcome sends a notice. See
  [Retries](https://www.tidegap.com/docs#retries).
- **`--retry-delay <duration>`** — wait before the first retry, e.g. `10m`;
  each later retry waits twice as long. Default: the user's setting, else
  30 minutes.
- **`--wake`** — wake this session when the task finishes, if it is idle
  (up to 23 days after its last turn). A wake spends a model turn: pass it
  only when the user asks for the result to be acted on at once. A one-off
  task passes `--wake`. A job passes `--wake failures` (a run that failed
  after its retries), or `--wake 'match=<regex>'` when the user names a
  pattern the output should match.

A task or job here runs a prompt only. If the task needs a shell command
(ssh, a script, a CLI), do not try to pass it and never use `--runner
command` or `--command`: show the user
`tidegap jobs add --command '<cmd>' --summarize '<what to report>' --daily --window 22:00-08:00`
(or `tidegap queue add --runner command --by <when> '<cmd>'` for one run)
to run themselves.

## What to do

1. Decide: a one-off task (no `--repeat`, or `--by quota-reset` with
   `--repeat weekly`) or a job (`--repeat daily|weekdays|weekly|every_n_hours`).
2. Write the prompt to stdin with a quoted heredoc, so the shell expands
   nothing in it, and pass `-` in its place. Write every flag value the user
   gave (`--title`, `--output`, `--region` and the others) in single quotes,
   each `'` in it as `'\''`. If the prompt holds a line that starts with
   `TIDEGAP_TEXT`, use another delimiter word, such as `TIDEGAP_TEXT_7Q2`,
   in both the `<<'...'` and the closing line. Leave out every bracketed
   part the user did not give.

   A one-off task, in one Bash call:

   ```bash
   sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue add --by <when> [--title '<title>'] [--region <zone>] [--carbon-budget <grams>] [--model <id>] [--output <file>] [--runner <provider>] [--llm-timeout <duration>] [--retries <n>] [--retry-delay <duration>] [--wake] - <<'TIDEGAP_TEXT'
   <the prompt, verbatim>
   TIDEGAP_TEXT
   ```

   For `--by quota-reset[:<label>]`, write `--by quota-reset` and add
   `--quota-provider <label>` when a label is named; for the weekly series
   also add `--repeat quota-reset`.

   A job, in one Bash call, with exactly one cadence flag: `--daily`,
   `--weekdays`, `--weekly <days>` (`--days`, default today, e.g. `fri`) or
   `--every <N>h`:

   ```bash
   sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" jobs add <cadence> [--window <HH:MM-HH:MM>] [--tz <zone>] [--until <day>] [--count <N>] [--title '<title>'] [--provider <provider>] [--model <id>] [--llm-timeout <duration>] [--retries <n>] [--retry-delay <duration>] [--wake failures] --prompt - <<'TIDEGAP_TEXT'
   <the prompt, verbatim>
   TIDEGAP_TEXT
   ```

   This session is found by the CLI itself: pass no session id. Outside a
   Claude Code session the reply says `notices: off`, and `--wake` is
   refused with exit 2 before anything is queued; relay either line.

3. On exit 0, a one-off task prints its task id on the first line, then `key: value`
   lines. Report back in this shape, with each value copied from the reply
   (do not invent numbers the reply does not carry, e.g. savings % or band;
   those come from `/tidegap:plan`):

   ```
   Deferred ✓
     task id        <first line>
     title          <title>
     scheduled for  <scheduled_for as relative + absolute, e.g. "in 3h, 22:15 UTC">
     deadline       <deadline>
     est. carbon    <estimated_carbon_g_co2> g CO2e
     region         <region> (<region_source>)
     grid source    <grid_source>
     persisted to   <persisted_to>
     repeat         <repeat line, only when the reply has one>
     session        <origin_session line, or the notices: off line>
     wake           <wake line, only when the reply has one>
     check status   /tidegap:check <task_id>
     cancel         /tidegap:cancel <task_id>
   ```

   A job prints `created <job id>`, its cadence, prompt, folder and
   `next run: planned <time>, deadline <time> (<run id>)`: report the job
   id, the cadence and the next run, and that `/tidegap:cancel <run id>
   --series` ends it.

   If the reply carries the "SYNTHETIC (mock) grid data" warning
   (`grid_source: mock`), repeat it prominently — the carbon numbers are
   illustrative, not measured. If the reply mentions `tidegap tick` or the
   daemon, surface that line verbatim — the user needs to know whether the
   task will actually dispatch or just sit in the queue.

4. If the CLI exits 1 with "No window inside the deadline keeps the task
   under …" (`--carbon-budget`), nothing was queued. Do NOT silently fall
   back. Tell the user the budget could not be met, quote the cheapest
   reachable window's grams from that message, and ask if they want to relax
   the budget or extend `--by`.

5. Do **not** dispatch the task synchronously. The whole point of `/tidegap:defer`
   is to hand off to the Tidegap scheduler. If the user wanted a sync call, they
   would have just made one.

## When the wrapper fails

On a non-zero exit, show the CLI's output (stdout and stderr) to the user
verbatim and stop: do not retry with other flags.

- `queue add: task <id> was not queued: <reason>` (exit 1): nothing was
  queued. Say that the task was not deferred and why; never report it as
  deferred and never offer that id to `/tidegap:check`.
- `jobs add` with `job <job-id> is in the ledger` (exit 1): the create failed
  after the job was written, and the job stays and runs. Tell the user the
  job exists, with its id and the line's commands to check and end it;
  never run `jobs add` for it again.
- `no tidegap CLI found` (exit 127): the CLI is not installed or not on the
  `PATH` that starts `claude`; the line names the fix
  (`npm install -g @tidegap/cli`).
- `older than the ... the /tidegap commands need`, `unknown option` or
  `unknown command`: the CLI is older than this plugin. Tell the user to
  run `npm install -g @tidegap/cli@latest`.
- A write under `~/.tidegap` refused (`EPERM`, `EACCES`, `read-only`,
  `Operation not permitted`): the Bash tool runs in a sandbox. Tell the user
  to allow `~/.tidegap` in the sandbox settings, or to use the opt-in MCP
  server that the plugin README describes.

## Examples

```
/tidegap:defer summarize today's GitHub notifications --by 4h
/tidegap:defer translate the README to Russian --by 24h --carbon-budget 0.5 --region GB
/tidegap:defer regenerate the test fixtures --by 24h --model claude-haiku-4-5
/tidegap:defer overnight log triage --by 8h --region US-MIDA-PJM --output /tmp/tidegap-log-triage.json
/tidegap:defer refactor the test helpers --by quota-reset:claude
/tidegap:defer check my weekly limit list --by quota-reset --repeat weekly
/tidegap:defer summarize new issues in this repo --repeat daily --window 22:00-08:00
/tidegap:defer check the dependency advisories --repeat every_n_hours --every 6h
/tidegap:defer review the open PRs --by 3h --wake
```

What those run, prompt on stdin as above:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue add --by 4h - <<'TIDEGAP_TEXT'
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue add --by 24h --carbon-budget 0.5 --region GB - <<'TIDEGAP_TEXT'
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue add --by 24h --model claude-haiku-4-5 - <<'TIDEGAP_TEXT'
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue add --by 8h --region US-MIDA-PJM --output /tmp/tidegap-log-triage.json - <<'TIDEGAP_TEXT'
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue add --by quota-reset --quota-provider claude - <<'TIDEGAP_TEXT'
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue add --by quota-reset --repeat quota-reset - <<'TIDEGAP_TEXT'
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" jobs add --daily --window 22:00-08:00 --prompt - <<'TIDEGAP_TEXT'
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" jobs add --every 6h --prompt - <<'TIDEGAP_TEXT'
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue add --by 3h --wake - <<'TIDEGAP_TEXT'
```

`tidegap ui` and `tidegap queue show` print the `claude --resume` command of
the session a task came from.

## Related commands

- `/tidegap:check [<task_id>]` — list / get status of deferred tasks
- `/tidegap:plan <task> --by <when>` — preview window without committing
- `/tidegap:cancel <task_id>` — drop a queued/scheduled task
- `/tidegap:expedite <task_id>` — run it on the next tick, bypassing the carbon window
- `/tidegap:reschedule <task_id> --by <new>` — change the deadline
- `/tidegap:retry <task_id>` — re-dispatch a failed task
- `/tidegap:grid <zone>` — look at the grid, no task involved
