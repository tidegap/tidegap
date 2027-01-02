---
id: cli
label: CLI
---

<!-- source: packages/cli/src/program.ts (command descriptions), packages/cli/src/commands/region.ts, packages/claude-code-plugin/commands/*.md -->
The `tidegap` CLI drains the queue, inspects tasks and receipts, and serves the local UI. Claude Code also gets slash commands for the same actions.

### Slash commands {#commands}

In Claude Code, after `/plugin install tidegap`:

| Command | Arguments | What it does |
| --- | --- | --- |
| `/tidegap:defer` | `<prompt> [--by <when>] [--region <zone>] [--budget <g>]` | Queue a task for the cleanest grid hour inside the deadline. |
| `/tidegap:plan` | `<deadline> [--region <zone>] [--budget <g>]` | Preview the window the scheduler would pick, without queueing. |
| `/tidegap:check` | `[task_id] [--all]` | List the open tasks and the 20 newest finished ones (`--all`: every task), or show one task with its carbon receipt. |
| `/tidegap:cancel` | `<task_id>` | Cancel a queued or scheduled task. |
| `/tidegap:expedite` | `<task_id>` | Send a scheduled task now, skipping its window. |
| `/tidegap:reschedule` | `<task_id> <new_deadline>` | Score a task again against a new deadline. |
| `/tidegap:retry` | `<task_id>` | Run a failed task again, a command task included, as attempt 1 of a new count. |
| `/tidegap:reply` | `<task_id> <text> [--by <when>]` | Follow up on a completed task's result, as a new queued task with the earlier turns as history. |
| `/tidegap:grid` | `<zone> [--hours N]` | Show the carbon intensity now and the forecast for a region. |
| `/tidegap:later` | `<task_id> <preset or time>` | Run a queued task later: `1h`, `tonight`, `tomorrow_morning`, `after_limit_reset`, or an exact time. |
| `/tidegap:usage` | `[--spend]` | Show the Claude Code 5-hour and weekly limit use. |

### Commands {#cli-commands}

| Command | What it does |
| --- | --- |
| `tidegap tick` | Send due tasks to their provider. `--once` (default) or `--daemon --interval <sec>`. One process works on a ledger at a time. It stays while work is left: a run, a message to send, or a task that became due meanwhile. Beside a long run it goes on with schedules, planning and batch work. A second `tidegap tick` says that another one runs and starts nothing. On SIGTERM or SIGINT it starts nothing more and stops its runs; `--once` then exits 143 or 130, and `--daemon` exits 0. A tick process that hangs for 10 minutes writes one line to its log and ends itself, and the next start goes on with the work; time when the machine sleeps does not count. A process whose event loop blocks in its first 5 seconds, before it starts a task, is not watched. When no round of work succeeds for 10 minutes, the log says so: the process ends, or stays until its live tasks have ended. |
| `tidegap install` | Add the OS tick job. `--laptop` adds wake events, `--server` does not. |
| `tidegap status` | Will queued tasks run? Daemon, last tick, runners and pending tasks; exit 1 when not. `Last pass:` is the last time a tick process did all its work of one round, `Running:` names each live run and its start, and `Tick:` names a tick process that gave no sign of life for 2 minutes. `Run slots:` is there while every run slot is in use, and a line under it says how many due tasks wait and for what. That is no error: the status is not ready only when such a task is past its deadline, and it then names the oldest run in the way and the command that cancels it. When a newer release is out, its update sentence comes last. A `Held run:` line names a run that no tick owns any more and that holds back its task or job, with the process and the command that frees it. When the ledger's list of running tasks cannot be read, no task starts: the status says so, names the command that clears the list, and exits 1. `--json` prints the readiness object, with `last_pass_at`, `live_runs` (`task_id`, `started_at`), `silent_tick` (`pid`, `since`, or `null`), `held_runs`, `run_register_error` (that sentence, or `null`), `delivery` and `update` keys; `update` is the update object of the UI API (`state`: `newer`, `current`, `unknown` or `off`; `running`, `installed`, `latest`, `checked_at`, `restart_needed`, `command`, `run`), or `null` when it cannot be read. |
| `tidegap delivery`, `tidegap delivery on` / `off` | Task notices and wakes in sessions where the full plugin is off. `on` copies the plugin's delivery scripts to `~/.tidegap/hooks` and adds their four hooks (`SessionStart`, `SessionEnd`, `Stop`, `UserPromptSubmit`) to your Claude Code user settings, with a `.tidegap.bak` backup; `off` removes exactly those hooks and the copies. Alone, it says whether delivery works and, when not, the first reason and its fix. An open session gets the change after `/clear` or a restart. `--dry-run` with `on` or `off`; `--json`. See [Delivery without the plugin](#handoff-delivery). |
| `tidegap queue list` | List tasks, newest first (`--series` lists its runs in order): every open task and the 20 newest finished ones; `--all` lists every task (see [Long ledgers](#cli-long-ledgers)). Filter with `--status`, `--unread`, `--series <id>`, `--session <id\|current>` (the tasks one Claude Code session queued); `--json` for scripts, oldest first, every task. A due task that may not start yet says why in a `note` column (`waits for a run slot: 1 of 1 in use`), and a cancelled task whose run has not ended yet says `stopping`; in `--json` these are `waits` and `stopping`, each only when it applies. |
| `tidegap queue add <text>` | Queue one task and print its id on the first line: a prompt (`--runner claude-code\|anthropic\|openai\|gemini\|ollama`), or a shell command with `--runner command`. `--by <when>` is required (a duration, an ISO-8601 time or `quota-reset`). Also `--cwd`, `--profile read\|web\|none`, `--model`, `--result-path`, `--not-before`, `--after-limit-reset`, `--command-timeout`, `--llm-timeout` (the run's time limit, or `none`; see [Run limits](#limits)), `--retries` and `--retry-delay` (automatic retries of a failed run; `--retries 0` runs it once), `--wake` (wake this idle session when the task finishes; it needs the default ledger, so `--db` with another file exits 2), `--json`; `-` reads the text from stdin. The LLM runners also take `--carbon-budget <grams>` (when no window inside the deadline stays under it, nothing is queued and it exits 1), `--output <file>` (a JSON file of the result and receipt; a regular file you own there is replaced) and `--repeat quota-reset` with `--by quota-reset` (the task comes back after each reset; other repeats are [jobs](#jobs)). `--region <zone>` picks the grid region; without it the task takes the resolved one. The output names the region and its source, the estimated carbon, the grid source (with a warning when the data is synthetic) and the ledger. Exit 2 on a usage error, an unknown zone or a refused folder or path. See [Agent handoff](#handoff-queue). |
| `tidegap queue show <task-id>` | Show the prompt (or a one-off's command), the runner, folder, profile, tools, result file, the result, the attachments with their local paths and the receipt. Marks a finished task read. |
| `tidegap queue events <task-id>` | Print a task's events, oldest first, each with its id. `--after <event-id>` prints only newer ones; `--json` adds the task's status and timing. See [Agent handoff](#handoff-watch). |
| `tidegap queue wait <task-id>` | Block until the task ends, and its result file is written when it asked for one, and print its result. Exit 0 completed, 1 failed, cancelled or result file not written, 2 usage, unknown id, unreadable ledger or outcome not written to stdout, 3 at `--timeout <when>`. `--events` prints each new event to stderr. |
| `tidegap queue notices` | Print the notice of this session's finished tasks and record that the session saw them. Tidegap's prompt hook (of the plugin or of `tidegap delivery on`) runs it with `--hook`; `--peek` only prints. Its Stop hook runs `--wait --rewake`, which waits for a task queued with `--wake` and exits 2 with the notice on stderr. See [Wake an idle session](#handoff-wake). |
| `tidegap queue cancel <task-id>` | Cancel a pending task. `--series` also ends a repeating series; on a run of a job it ends the job. `--release` is for a run that `tidegap status` cannot prove to have ended: it cancels the run if it is still open and frees its task and job. It signals no process, so check first that nothing of the run works any more. It is refused while a tick runs or stops the work, and while the process is proved to be the run's own (the next tick ends that one). `queue cancel --release` without a task id clears the list of running tasks when `tidegap status` says that it cannot be read; it is refused while a tick runs, and when the list can be read. Check first that no earlier task runs any more. `queue cancel --all` cancels every queued and scheduled task (`--status queued\|scheduled` narrows it) and prints `Cancelled N of M`, with one line on stderr per task it could not cancel (exit 1) and per task another process cancelled first (no exit 1 for that line). A cancel frees the session's wake when nothing else is left for it. |
| `tidegap queue reschedule <task-id>` | Move a task: `--by <when>`, `--at <when>`, `--day <yyyy-mm-dd>`, `--deadline <when>` (a new deadline, earlier or later; the task is planned again inside it) or `--after-limit-reset`. |
| `tidegap queue later <task-id>` | Push a queued or scheduled task later; it never runs earlier than its planned start. `--until <when>` or `--preset <id>`. |
| `tidegap queue run-now <task-id>` | Mark a task due now. The next tick sends it. |
| `tidegap queue retry <task-id>` | Retry a failed task, a command task included: it is due now, the next tick runs it as attempt 1 of a new count, and its deadline does not hold it back. A job run is refused: the job retries its runs itself. |
| `tidegap queue reply <task-id> <text>` | Queue a follow-up with the earlier conversation plus your text (at most 32,000 characters); `-` reads the text from stdin. |
| `tidegap queue unread <task-id>` | Mark a task unread again, so it shows in the inbox. |
| `tidegap plan` | Preview the window a task would get, without queueing it: `--by <when>` (required), `--region <zone>`, `--carbon-budget <grams>` (exit 1 with the cheapest window's cost when no window stays under it), `--model <id>`. Prints the region and its source, then the `recommend_window` object; `--json` prints one object with all three. |
| `tidegap grid [zone]` | The hourly carbon intensity forecast of a zone (default: the resolved region), the `get_grid_forecast` table. `--hours <n>` (1 to 72, default 24); `--json` prints the forecast with `region_source`. An unknown zone exits 2. |
| `tidegap receipts list` | List the receipts of completed tasks. `--since <iso>` filters. |
| `tidegap usage` | Claude subscription limits: 5-hour and weekly percent used and their resets; Codex limits. `--json`, `--spend` adds the current 5-hour window's tokens and cost estimate. |
| `tidegap usage hook [command...]` | Claude Code statusLine command: records `rate_limits` to `~/.tidegap/usage.json`. After `--`, it runs your own statusline command. `usage install-hook` stores it guarded: the guard runs your own command itself with the same input, so a Tidegap that fails, moves or is removed never changes your status line, one that hangs is stopped within 3 seconds, and an input left open is cut after 2 seconds. |
| `tidegap usage install-hook` | Register the usage hook as the Claude Code statusLine in `~/.claude/settings.json`. Your own statusLine is wrapped and keeps working; the old file is kept as `settings.json.tidegap.bak`. `--dry-run` prints the state and the command it would store and writes nothing; `--remove` restores your own command. |
| `tidegap limits show` / `set <setting> <value>` / `reset <setting>` | `tidegap limits` alone shows too. The run limits in `~/.tidegap/config`: `command-timeout`, `llm-timeout`, `retries` and `retry-delay` (`--runner <runner>` for one runner), with each value and its source, and the lines that are ignored. A time limit is a duration from 1s to 7d or `none`; retries are 0 to 10; a retry delay is a duration. See [Run limits](#limits). `--json` on `show`, `set` and `reset`. |
| `tidegap language show` / `set <code>` / `reset` | `tidegap language` alone shows too. The language every job's summarize step writes in, `TIDEGAP_NOTICE_LANGUAGE` in `~/.tidegap/config`: a BCP 47 code such as `ru` or `pt-BR`. Unset, a summary follows the job title's language. See [Notice language](#language). `--json` on `show`, `set` and `reset`. |
| `tidegap region show` / `set <zone>` / `detect` / `list` | The grid region every surface uses. `show` prints the zone, where it came from and its data source; `set` stores a supported zone in `~/.tidegap/config` (`set auto` clears it); `detect` prints the time-zone guess and stores nothing; `list` prints the supported zones. `--json` on each. |
| `tidegap stats` | Show local impact stats from the ledger. |
| `tidegap verify [task-id]` | Check a receipt signature. `--file <path>` for a receipt file. |
| `tidegap register-wake <task-id>` | Add a macOS wake event 30 s before a task's window. |
| `tidegap ui` | Open the local task page on 127.0.0.1. See [UI & apps](#apps). |
| `tidegap update` | Update the copy the tick unit runs (else the copy you ran). An npm or pnpm global install is updated in place: it is refused while a task runs (the message names it) or when the ledger cannot be read, keeps every tick from starting a task until the services are restarted, backs up the installed version, checks the new one with `npm audit signatures`, runs a self-test, and puts the backup back when the self-test fails. Then it restarts the channels listener and stops the page's dispatcher. The runtime folder (`~/.tidegap/runtime/cli`) is built anew next to the old one: the new version and each provider SDK the old folder had (at the version the release was tested with) install in a staging folder, `npm audit signatures` checks them, and a self-test runs with the service's `node`; only then the new folder replaces the old one by two renames, and the old one stays as `cli.prev`. A failed check leaves the old folder in place. Any other install (npx, a source checkout, an unknown one) and the plugins and the Python package get the command to run, and nothing is installed. `--check` asks the registry now and prints whether a newer version exists; it installs nothing. `--rollback` swaps the runtime folder's `cli.prev` back in. `--repair` finishes or undoes a runtime folder update that was cut off (a crash, a power loss) and installs nothing; any later `tidegap update` repairs it first too, and `npx -y @tidegap/cli update --repair` works when the runtime folder cannot start. After an update, it names `--app` and `--extension` as the next step when the Mac app or the extension folder is there, and installs neither. `--app` (macOS) downloads the release's Mac app archive of this version from GitHub, checks it against the SHA-256 this package records, asks the running app to quit, swaps the bundle (the earlier one stays as `Tidegap.app.prev`), opens it and waits for the new version to report itself. When macOS does not open the new app, or it does not run after 30 seconds, the earlier app goes back; one that runs, or may still start, gets up to 90 seconds in total, then it stays. `--extension` does the same for the unpacked extension files in `~/.tidegap/extension/chrome` (and `firefox` when that folder exists): the folder is replaced by renames, the earlier files stay as `chrome.prev`, and the browser is not touched (the popup offers Reload). When the installed app or extension folder already is this version, or a newer one, both say "Nothing to install": nothing is downloaded, the app is not quit, and the backup stays as it is. A hash that does not match, an archive not attached yet, or an app that does not quit in 10 seconds stops the update, and nothing is replaced. `--app` replaces only a Tidegap bundle (bundle id `com.tidegap.mac`) that you own, in a folder you can write. A new app that then has not reported stays in place, and the sentence names the backup. A CLI package with no archive hashes (0.36.1, each release before the first one that attaches the archives, and a source checkout) says so and downloads nothing. |
| `tidegap channels add <kind>` | Set up a notification channel in one step: it checks the values, sends a test message, then saves. Kinds: `webhook`, `slack`, `discord`, `ntfy`, `pushover`, `email`, `shortcuts` (macOS), `command`, and `telegram` (pairs a chat; see [Telegram](/docs#telegram)). Steps and fields per kind: [Notifications](/docs#notifications). Flags mirror the card's fields; secrets come from `--secrets-stdin` (one JSON object) or a hidden prompt, never from flags. |
| `tidegap channels kinds` | List each kind's flags, secrets and presets on this computer. `--json` for JSON. |
| `tidegap channels connect <id>` / `test <id>` / `disconnect <id>` | Connect again with the stored settings, send a test message, or stop sending and keep the settings. |
| `tidegap channels set <id>` | Change the events (`--events task_done,task_failed,digest`; `digest` is the daily summary) and quiet hours (`--quiet night` or `off`). No test message. |
| `tidegap channels digest` | Show the daily summary's send time and the channels that get it. `--at HH:MM` sets the local send time (default `09:00`, the end of quiet hours). |
| `tidegap channels list` / `remove <id>` | List the channels with state, last delivery and target (secrets as hints only; `--json`), or remove one with its secrets. |
| `tidegap channels serve` | Run the Telegram listener (the listener unit runs this). `--once` polls one cycle. |
| `tidegap jobs list` / `show <job-id>` | Recurring jobs: list active and paused jobs (`--all` adds removed and ended ones; `tidegap jobs` alone lists them too), or show one with its guarantee, next and last run. `--json` on each. |
| `tidegap jobs add` / `edit <job-id>` | Create or change a job: a cadence (`--daily`, `--weekdays`, `--weekly mon,thu` or `--every 6h`), an optional `--window 00:00-08:00`, and `--prompt <text>` or `--command <shell>` (with `--summarize [prompt]` for a tool-less LLM step that writes the notice's summary, the default prompt when no text is given, and `--secret <NAME>` per secret; `edit --no-summarize` removes the step; see [Readable notices](#jobs-summary)). `--until <YYYY-MM-DD or instant>` and `--count <N>` end the job by itself (`none` clears either on `edit`; see [Ending a job](#jobs-end)). `--wake failures` or `--wake match=<pattern>` binds the job to this Claude Code session, and `--wake never` unbinds it (see [Waking the session](#jobs-wake)). `--file <job.json>` reads the job from JSON. `edit` changes only the flags given. `--prompt -` reads the prompt from stdin. Without `--title`, `add` takes the prompt's first line as a prompt job's title. Without `--cwd`, a prompt job added in a Claude Code session runs in the session's project folder, else in `~`. Without `--tools`, `add` gives a `claude-code` prompt job the file tools when it runs in the session's project folder, else the web tools; other providers get none. |
| `tidegap jobs pause` / `resume` / `run` / `remove <job-id>` | Stop a job, start it again from now, add one extra run on the next tick (the planned run keeps its time), or remove it (history stays). |
| `tidegap jobs history <job-id>` | Past runs with their receipt ids, newest first. `--limit N`. |
| `tidegap jobs secrets list` / `set <NAME>` / `remove <NAME>` | Secrets for command jobs, by name. `set` reads the value from stdin (a hidden prompt in a terminal); values are never printed. |
| `tidegap jobs snippet [--host <name>] [--cli]` | Print the block that makes a coding agent schedule recurring work through Tidegap instead of cron: the generic `AGENTS.md` block, or with `--host` (`claude`, `opencode`, `codex`, `cursor`, `gemini`) the files that host reads. `--cli` is for an agent that runs shell commands: the block uses the `tidegap` CLI, and no MCP server entry is printed. `tidegap install` prints the generic `--cli` block. |
| `tidegap clients add` / `list` / `revoke <id>` | Manage the tokens of the browser extension and the Mac app. |

Every queue command takes `--db <path>` to use a ledger other than `~/.tidegap/queue.db`.

### Long ledgers {#cli-long-ledgers}

The ledger keeps every task, so the full list grows without end. The `tidegap queue list` table and the MCP `check_queue_status` summary therefore show every open task (queued, scheduled, running, submitted) and the 20 newest finished ones (completed, failed, cancelled), with any filter you give. When they leave finished tasks out, they end with the counts of every matching task and a line that says how many were left out:

```
503 tasks: 3 scheduled, 500 completed
480 older finished tasks not shown; tidegap queue list --all lists every task.
```

`tidegap queue list --all` and `check_queue_status` with `all: true` list every task. `tidegap queue show <task-id>` and `check_queue_status` with a `task_id` find any task, however old. `tidegap queue list --json` always lists every task: its size and memory grow with the ledger.

A command such as `queue add` or `jobs add` prints no warning when a US region uses mock data because `TIDEGAP_EIA_API_KEY` is not set (see [Environment](#env)); its receipt still says `mock`. Set `TIDEGAP_VERBOSE=1` to see the line. The tick prints it in its log once per UTC day and region: on its first tick of the day, and again after a region change. The page server and the MCP server print it once per process in their logs.

The tick and the Telegram listener keep their logs in `~/.tidegap/logs` (`tick.log`, `ui-tick.log`, `channels.log`) under 5 MiB: when one passes it, the process that writes it copies it to the same name with `.1` added (`tick.log.1`, replacing an older `.1`) and empties the log. Only these default files rotate: output you send to a terminal, a pipe or a file of your own never does. A line that another process writes to the same log in the instant between the copy and the emptying can be lost.

### MCP tools in the CLI {#cli-mcp-map}

Each tool of the [MCP server](#tools) has a CLI command that does the same job. Text is the default output; `--json` is for scripts. Inside a Claude Code session the CLI finds the session by itself, so no command takes a session id.

| MCP tool | CLI command | Notes |
| --- | --- | --- |
| `schedule_task`, one-off | `tidegap queue add --by <when> [--title <text>] [--runner <name>] [--model <id>] [--cwd <dir>] [--profile <name>] [--result-path <file>] [--not-before <when>] [--after-limit-reset] [--llm-timeout <dur>] [--retries <n>] [--retry-delay <dur>] [--wake] -` | The prompt comes on stdin. |
| `schedule_task`: `region`, `carbon_budget_g`, `output_path` | `tidegap queue add --region <zone> --carbon-budget <grams> --output <file>` | |
| `schedule_task`: `deadline_kind` `quota_reset`, `quota_provider`, `repeat` `quota_reset` | `tidegap queue add --by quota-reset [--quota-provider <label>] [--repeat quota-reset]` | |
| `schedule_task` with `repeat` `daily`, `weekdays`, `weekly` or `every_n_hours` | `tidegap jobs add --prompt - --daily` (or `--weekdays`, `--weekly <days>`, `--every <N>h`) with `--window`, `--tz`, `--until`, `--count`, `--provider`, `--model`, `--llm-timeout`, `--retries`, `--retry-delay` | Title, folder and tools default as `schedule_task` sets them. |
| `schedule_task`: `wake_session` or `wake_match` with a repeat | `tidegap jobs add --wake failures` or `tidegap jobs add --wake 'match=<regex>'` | |
| `schedule_task`: `dry_run` | `tidegap plan --by <when>` | The window only. |
| `schedule_task`: `tools` | `tidegap queue add --profile <name>`; `tidegap jobs add --tools <tools>` | A free list of tools is MCP-only. |
| `schedule_task`: `candidates`, `route_weights`, `redact_in_receipt`, `dispatch`, `deadline` with a job repeat | none | MCP-only. With `dispatch=false` the task runs only in the MCP server's process; when that process ends first, the next tick fails the task as interrupted. |
| `check_queue_status` | `tidegap queue list`, `tidegap jobs list`; one task: `tidegap queue show <task-id>` | `all: true` is `tidegap queue list --all`. |
| `cancel_task` | `tidegap queue cancel <task-id> [--series]` | On a run of a job, `--series` ends the job. |
| `cancel_all` | `tidegap queue cancel --all [--status <status>]` | |
| `postpone_task` | `tidegap queue later <task-id>` with `--preset <id>`, `--until <when>`, `--delay <minutes>` or `--reset-at <when>` | |
| `update_deadline` | `tidegap queue reschedule <task-id> --deadline <when>` | |
| `expedite_task` | `tidegap queue run-now <task-id>` | The next tick runs it. The MCP tool runs an API task at once when the server has a provider key. |
| `retry_task` | `tidegap queue retry <task-id>` | The next tick runs it. |
| `reply_task` | `tidegap queue reply <task-id> - [--by <when>]` | The text comes on stdin. |
| `recommend_window` | `tidegap plan --by <when> [--region <zone>] [--carbon-budget <grams>] [--model <id>] [--json]` | The same object, after the region lines. |
| `get_grid_forecast` | `tidegap grid [zone] [--hours <n>] [--json]` | The same table. |
| `tidegap_usage` | `tidegap usage [--spend] [--json]` | |

### Grid region {#cli-region}

`tidegap region` shows and sets the grid region that every surface uses. The rules and the zone list are in [Config](#region).

| Command | What it does |
| --- | --- |
| `tidegap region show` | The zone, its name, where it came from (`flag`, `env`, `setting`, `timezone` or `fallback`) and its data source. A stored setting that an override hides is named too. |
| `tidegap region set <zone>` | Store a supported zone in `~/.tidegap/config` as `TIDEGAP_DEFAULT_REGION`. Any case; `UK` stores `GB`. The other lines of the file stay as they are. An unknown zone exits 2 with the closest zones and a request link. |
| `tidegap region set auto` | Remove the stored zone, so the time-zone guess applies again. |
| `tidegap region detect` | The time-zone guess alone. Stores nothing. |
| `tidegap region list` | The supported zones with country, grid operator and data source. |

Each command takes `--json`. `show --json` prints the same object as `GET /api/settings/region`, without `catalog`.

```text
$ tidegap region set ua
Unknown zone ua. Closest: PL. Request a region: https://github.com/tidegap/tidegap/issues/new?template=region_request.md&title=Region+request:+ua
$ tidegap region set fr
Region set to France (FR).
FR France — stored setting (tidegap region set)
Data: ENTSO-E (sample curve: add TIDEGAP_ENTSOE_SECURITY_TOKEN)
```

A running `tidegap ui`, tick daemon or Telegram listener uses the new zone on its next request or tick, with no restart.
