<img src="https://www.tidegap.com/icon-192.png" alt="Tidegap" width="48" height="48">

# Claude Code plugin — Tidegap

A one-command install that turns any Claude Code session into a
carbon-aware AI scheduler. Defer non-urgent LLM tasks (overnight
summaries, batch analyses, scheduled compliance scans) to cheap
off-peak windows — ~50 % cost savings via Anthropic / OpenAI Batch
APIs (projected, provider list price), lower carbon than running
immediately (the saving depends on region and day — see
[docs/claims.md](../../docs/claims.md)), an auditable carbon receipt for every dispatch.

This package is **not** published to npm. It's the plugin tree that
Claude Code's marketplace clones into
`~/.claude/plugins/marketplaces/`. The marketplace listing at the repo
root (`.claude-plugin/marketplace.json`) points to this folder via
`"source": "./packages/claude-code-plugin/"`.

## Install

```bash
# 1. Add the marketplace (this repo).
/plugin marketplace add tidegap/tidegap

# 2. Install the plugin.
/plugin install tidegap
```

The commands run the `tidegap` CLI, so install it too (0.31.0 or later), with
the tick daemon that runs the queued tasks:

```bash
npm install -g @tidegap/cli
tidegap install
```

On Claude Code 2.1.275 or later, one step does both:
`/plugin install tidegap --marketplace tidegap/tidegap`.

Upgrading from the 0.17 `ebb-ai` plugin: there is no in-place update,
because the marketplace and plugin names changed. Run
`/plugin uninstall ebb-ai` and `/plugin marketplace remove ebb-ai` first,
then the steps above. The commands are now `/tidegap:*`.

Restart the Claude Code session — the plugin is live.

The plugin starts no server. Each `/tidegap:*` command runs the CLI once,
in one Bash call, through the plugin's wrapper
`sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" <command>`, and nothing keeps
running after it. The wrapper finds the CLI as the hooks do (see "Where the
hooks find the CLI"). With no CLI it exits 127 with one line that names
`npm install -g @tidegap/cli`; with a CLI older than 0.31.0 it prints the
update command and exits 1 before the command runs. A new session says the
same once. The only Tidegap process a session keeps is the Stop hook's
waiter, and only while a task queued with `--wake` is pending.

A Bash tool that runs in a sandbox must be allowed to write `~/.tidegap`,
where the queue lives; otherwise use the opt-in MCP server below.

## Slash commands (11)

| Command                              | Purpose                                                |
|--------------------------------------|--------------------------------------------------------|
| `/tidegap:defer <task> --by <when>`   | Queue a deferrable LLM task at the cleanest grid hour. `--llm-timeout <duration\|none>` sets its time limit ([run limits](https://www.tidegap.com/docs#limits)). |
| `/tidegap:plan <task> --by <when>`    | Preview the chosen window without queueing.            |
| `/tidegap:check [<id>\|--all]`        | List all tasks or detail one (with carbon receipt).    |
| `/tidegap:cancel <id> \| --all`       | Cancel a queued/scheduled task. Idempotent.            |
| `/tidegap:expedite <id>`              | Run on the next tick, bypassing the chosen window.     |
| `/tidegap:reschedule <id> --by <new>` | Change the deadline and re-score the window.           |
| `/tidegap:retry <id>`                 | Run a failed task again, as attempt 1 of a new count.  |
| `/tidegap:reply <id> <text>`          | Follow up on a completed task's result, as a new queued task. |
| `/tidegap:grid <zone>`                | Show current intensity + 24-hour forecast, no task.    |
| `/tidegap:later <id> <preset\|time>`  | Run a queued task later: 1h, tonight, tomorrow_morning, after_limit_reset, or a time. |
| `/tidegap:usage [--spend]`            | Show Claude Code 5-hour and weekly limit use.          |

Recurring work runs as a job: `/tidegap:defer <task> --repeat daily` creates one (`tidegap jobs add`), and the hooks below steer agents away from cron.

## Auto-invocation skill

`skills/tidegap/SKILL.md` is the agent contract: what a task is, when to
defer, recurring jobs, how results come back, when a task runs, hand-offs,
and every command with the CLI call it runs. Docs-drift K22 keeps its four
core facts in place.

The skill tells the agent **when** to reach for `/tidegap:defer`
automatically — for example when the user says any of: "do this later",
"by tomorrow", "tonight", "overnight", "by EOD", "sometime this week",
"when you have a moment", "remind me to", "queue this up", "schedule
this", "no rush", "not urgent". Convert that phrasing to a deadline and route the
task through Tidegap instead of dispatching synchronously.

## Session hooks

`hooks/hooks.json` registers six things:

- **At session start:** `hooks/session-start.sh` prints one line about
  finished tasks nobody has read. For the tasks this session queued, it
  names their ids, status, whether they ran in a copy of the session or
  fresh, and the command that opens the copy. It never prints a task's
  title, prompt or reply. Silent when nothing is unread. When a newer
  Tidegap release is out, a new session also gets the update sentence of
  `tidegap status`, read from the CLI's cached check (no network call). When no CLI is
  found (see "Where the hooks find the CLI"), a new session gets one line
  that says task notices and wakes are off and how to fix it.
- **At session start and end:** `hooks/session-capture.sh` keeps
  `~/.tidegap/sessions/claude-<pid>.json` current for the running Claude
  Code process (`<pid>` is that process). The file (mode 0600, directory
  0700) holds the hook input Claude Code sends (`session_id`,
  `transcript_path`, `cwd`, `source`), `CLAUDE_PROJECT_DIR` and the time.
  The CLI reads it when a command queues a task, so the task runs later in
  a copy of this session, in its project directory. The script needs only
  `sh` and `ps`, prints nothing and always exits 0. At session end it
  deletes the file; a file left by a process that no longer runs is
  removed at the next session start.
- **When you send a prompt:** `hooks/prompt-hint.sh` checks the prompt for
  recurring-work phrases ("every night", "daily", "every 6 hours", "set up
  a cron", "crontab", "launchd", "systemd timer", "каждый день", "по
  расписанию", "крон"). On a match it adds one context line: propose
  Tidegap, ask one question (cadence, window, what the job needs), then
  `/tidegap:defer <task> --repeat <cadence>` for a prompt job or show
  `tidegap jobs add --command ...` for a command job; no cron unless you
  say "cron anyway". It prints nothing otherwise.
- **When you send a prompt, after a task finished:** `hooks/session-notice.sh`
  adds one notice when tasks this session queued have finished, such as
  `Tidegap: 1 task queued from this session finished:` and a line per task
  with its id, status, quoted title and result file, never its result or
  error. It then records that the session saw the task (a `notified` event)
  and marks it read, so each finish is told once. A notice can repeat when
  the ledger is busy or the hook is slow, because it is recorded only when
  there was time to deliver it. A retried task that finishes again gets a
  new notice. The tidegap tick keeps
  `~/.tidegap/sessions/notices/<session_id>` while there is something to say;
  without that file the script exits without starting `tidegap`. With an
  older `tidegap` it prints nothing.
- **When a turn ends, for a task queued with a wake:** `hooks/session-wake.sh`
  (a `Stop` hook that runs in the background, `asyncRewake`, timeout 23
  days) wakes this session when such a task finishes while the session
  sits idle. A task gets a wake from `/tidegap:defer --wake`
  (`tidegap queue add --wake`, or `tidegap jobs add --wake` for a job), which also writes
  `~/.tidegap/sessions/wake/<session_id>`. Without that file the script
  exits at once without starting `tidegap`. With it, it runs
  `tidegap queue notices --wait --rewake`, which waits (while this
  session's `claude` process runs, up to 23 days after its last turn) and, when a wake
  task finished, prints the notice to stderr, records it (`via: "rewake"`)
  and exits 2, so the session starts a turn with the notice. Every other
  outcome exits 0 without output, and the notice comes with the next
  prompt. A wake spends a model turn, so it is off unless asked for.
- **Before a Bash call:** `hooks/cron-guard.sh` asks you first (it never
  blocks) when the command edits a crontab (`crontab -e`, `-r`, a file or
  stdin), runs `launchctl load` or `bootstrap`, runs
  `systemctl --user enable`, or authors a Tidegap command job
  (`tidegap jobs add` or `edit` with `--command` or `--file`,
  `tidegap jobs secrets set`), or queues a one-off task with
  `tidegap queue add` and a `--runner` that is not plainly an LLM runner
  (`--runner command`, and also a quoted, variable or substituted value):
  shell commands are your decision, not the agent's, and they run
  unattended in the daemon. `crontab -l` and everything else pass
  untouched. The wrapper form (`sh ".../scripts/tidegap" queue add ...`)
  counts as `tidegap`. Text the shell does not run (a heredoc body, a `#`
  comment, the quoted text of `echo "..."` or `-m '...'`) never makes it
  ask; text a shell runs still counts (`sh -c '...'`, a heredoc fed to
  `sh`, `echo '...' | bash`). In a session with `--permission-mode bypassPermissions`
  the guard asks nothing: it is a reminder, not a sandbox. A command that
  names none of `crontab`, `launchctl`, `systemctl`, `tidegap`, `jobs` or
  `queue` passes after a short text check; `TIDEGAP_GUARD_FULL=1` in the
  environment that starts `claude` runs the full check on every command.

The scripts are POSIX `sh`, read only the prompt, the command, the
permission mode or the session id from the hook input, use no network,
write no files and exit 0, except a wake: `session-wake.sh` exits 2 to wake the session, and only
with a notice. The ledger write of a notice is the CLI's
(`tidegap queue notices --hook` or `--wait --rewake`), never the script's.

### Where the hooks find the CLI

Claude Code often starts without the login shell's `PATH`, so the hooks
that run the CLI (`session-start.sh`, `session-notice.sh`,
`session-wake.sh`) and the commands' wrapper `scripts/tidegap` find it
through `hooks/find-cli.sh`: `tidegap` on
`PATH`, else the runtime CLI
`~/.tidegap/runtime/cli/dist/index.js` (the Mac app's install;
`TIDEGAP_RUNTIME_DIR` names another runtime folder) run on macOS with the
`node` that `tidegap install` pinned in
`~/Library/LaunchAgents/com.tidegap.tick.plist` (read only; the node the
tick runs), else with `node` on `PATH`. With neither, the commands,
notices and wakes are off, and a new session starts with one line (with
the runtime folder it looked in; the wrapper prints the same line and
exits 127):

```
Tidegap: no tidegap CLI found (not on this session's PATH, and no runtime at ~/.tidegap/runtime with a node to run it), so the /tidegap commands, task notices and wakes are off. Install it (npm install -g @tidegap/cli) or add the folders of tidegap and node to the PATH that starts claude.
```

Resume, clear and compact do not repeat it. A new session that finds a CLI
older than the wrapper's minimum (0.31.0; a pre-release such as
`0.31.0-rc.1` counts as 0.31.0) gets this line instead, and the wrapper
refuses with it and exits 1:

```
Tidegap: the tidegap CLI is 0.30.0, older than the 0.31.0 the /tidegap commands need. Update it: npm install -g @tidegap/cli@latest
```

See "Run in the session that asked" in the main README.

## Persistence

Tasks queued via `/tidegap:defer` are persisted to `~/.tidegap/queue.db`
(SQLite) by default. The queue survives Claude Code restarts and is
shared by every host (Claude Code, Claude Desktop, Cursor, OpenClaw,
etc.) — defer on one host, check on another.

Inspect from the CLI:

```bash
tidegap stats
tidegap queue list
```

The commands and the hooks use this default queue. (`TIDEGAP_DB_PATH`
moves the queue of the MCP server only.)

## Actually dispatching tasks

The commands **queue** tasks; they do not run a clock. Actual
dispatch at the chosen window requires the **`tidegap tick` daemon**:

```bash
npm install -g @tidegap/cli
tidegap install      # registers launchd (macOS) / systemd (Linux) cron-tick
tidegap queue list   # confirm tasks are visible and dispatching
```

Until the daemon is installed, tasks sit queued and can be dispatched
manually with `tidegap tick --once`. The plugin-install path does not
auto-install the daemon (it would create system-level state without
explicit opt-in).

## Session start line

The plugin registers a `SessionStart` hook (`hooks/hooks.json`). When
finished tasks are waiting unread, a new session starts with one line
such as ``2 unread Tidegap tasks, run `tidegap ui` to read them.`` It prints
nothing when nothing is unread. When the hooks find no CLI, a new session
gets the "no tidegap CLI found" line instead (see "Where the hooks find
the CLI").
The line holds only the count, never task text.

## Result delivery

When a task this session queued finishes, the next prompt carries the
session notice (see "Session hooks"), and a task queued with `--wake`
wakes an idle session. The notice names the task,
never its result. Three options to get the result itself:

1. **Poll.** `/tidegap:check <task_id>` shows the LLM response under
   `Result:` once the run completed.
2. **File output.** Pass `--output <abs-path>` at defer time. The
   dispatcher writes `{ taskId, result, receipt }` as JSON to that
   path on completion. Pair with `tail -f` or a file-watcher. Or pass
   `--result-path <new file>` to `tidegap queue add`: Tidegap writes the
   result text to that new file.
3. **Watched folder.** Point `--output` at a file in this project or the
   temp folder (`~/.tidegap` and other protected folders are refused) and
   wire a tiny `fswatch` / `entr` loop to forward to Telegram, email,
   macOS notifications — your choice.

### With the plugin off

The notice and the wake come from four of the plugin's hooks. To keep
them where the plugin is off, without its commands, skill, prompt hint
and cron guard, run `tidegap delivery on`: it copies the same delivery
scripts to `~/.tidegap/hooks` and adds their four hooks to your Claude
Code user settings. `tidegap delivery off` removes them, and
`tidegap delivery` says whether delivery works and why not. With the
plugin on as well, each result still comes once. A session that is
already open gets the change after `/clear` or a restart. See
"Delivery without the plugin" on the site (`/docs#handoff-delivery`).

## Example

```
> /tidegap:defer "Summarize today's GitHub notifications" --by 4h --region US-CAL-CISO
Deferred ✓
  task id        7f3a2b9e
  scheduled for  in 3h, 22:15 UTC
  band           clean
  check status   /tidegap:check 7f3a2b9e
```

Three hours later:

```
> /tidegap:check 7f3a2b9e
status     completed
region     US-CAL-CISO
scheduled  22:15 UTC (4h ago)
completed  22:15:08 UTC
result     <the summary>
```

(Illustrative CLI output — carbon and savings figures are omitted
here; see a real captured run in
[`docs/examples/2026-09-30-GB-tick/`](../../docs/examples/2026-09-30-GB-tick/).)

## MCP server (opt-in)

The plugin does not start the MCP server. To have the twelve MCP tools
(`schedule_task`, `recommend_window`, `check_queue_status`, `cancel_task`,
`cancel_all`, `update_deadline`, `postpone_task`, `expedite_task`,
`retry_task`, `reply_task`, `get_grid_forecast`, `tidegap_usage`) in
Claude Code as well, for example when the Bash tool's sandbox cannot write
`~/.tidegap`, add the published server as one `node` process:

```bash
npm install -g @tidegap/mcp
claude mcp add --scope user tidegap -- "$(command -v node)" "$(npm root -g)/@tidegap/mcp/dist/server.js"
```

Claude Code then starts one `node .../@tidegap/mcp/dist/server.js` per
session: no package runner and no wrapper process. The two absolute paths
work when Claude Code starts without the login shell's `PATH`. After a Node
or Tidegap upgrade, run both lines again, and update `@tidegap/cli` and
`@tidegap/mcp` together. `--scope local` adds it to the current project
only. `claude mcp remove --scope user tidegap` removes it.

A host with no shell, such as Claude Desktop, starts the same server; an agent
with a shell, such as Codex CLI or Cursor, uses the CLI instead. See
the `@tidegap/mcp` README.

## Files

- `.claude-plugin/plugin.json` — plugin manifest (name, description,
  version, auto-invocation trigger language)
- `scripts/tidegap` — the wrapper the commands and the skill run the CLI
  through (finds it, checks its version, passes everything through)
- `commands/*.md` — the eleven slash commands
- `skills/tidegap/SKILL.md` — the agent contract and when-to-auto-invoke skill
- `hooks/find-cli.sh` — the CLI finder the hooks share (`PATH`, else the
  runtime)
- `hooks/hooks.json` — the SessionStart unread line, session capture, the
  recurring-work prompt hint, the session notice, the session wake and the
  cron guard

The CLI finds the session a command runs in, so a deferred task remembers
the conversation it came from; `tidegap ui` and `tidegap queue show` print
the `claude --resume` command for it. `--repeat
daily|weekdays|weekly|every_n_hours` makes a job (default: a one-off).

## Related packages

- `@tidegap/core` — scheduling logic, grid feeds, SQLite ledger
- `@tidegap/mcp` — MCP server for other hosts, and the opt-in above
- `@tidegap/cli` — `tidegap stats`, `tidegap tick`, `tidegap install`, `tidegap queue`
- `@vitalini/tidegap` (OpenClaw plugin) — same surface, native OpenClaw tools

## License

Apache-2.0. See [`../../LICENSE`](../../LICENSE).
