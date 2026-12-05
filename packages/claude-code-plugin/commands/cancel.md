---
description: Cancel a queued or scheduled Tidegap task by id, or every pending task with --all. Use it when the work is no longer wanted; to run it later, use /tidegap:later. On a repeating task it skips one run; --series ends the series.
allowed-tools: Bash(sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue cancel:*)
---

Cancel a queued or scheduled Tidegap task. Calling it on a task that is
already completed, failed or cancelled changes nothing and says so.

## Arguments

`$ARGUMENTS`

Expected: a single `task_id` (the id `/tidegap:defer` printed), optionally
followed by `--series`.

Cancelling one occurrence of a repeating task skips it; the next
occurrence is queued. `--series` (or "stop the series") also ends the
series; on a run of a job it ends the job.

If `$ARGUMENTS` is empty, ask the user which task they want to cancel
(suggest running `/tidegap:check` first to list candidates).

If `$ARGUMENTS` is `--all` or `all`, cancel every queued and scheduled
task instead. Confirm with the user first; this takes no task id.

## What to do

1. Run one Bash call:
   - one task: `sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue cancel <task_id>`, with `--series` when given
   - every pending task: `sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue cancel --all`
2. Show the resulting status in one short line: the reply's first line
   (`<id>: cancelled`), plus `job <id>: ended` when a job ended. For
   `--all`, relay `Cancelled N of M queued or scheduled tasks.` and each
   `<id>: it is <status> now, not cancelled` line (the CLI then exits 1;
   that is not a failure of the other tasks).

## When the wrapper fails

On a non-zero exit, show the CLI's output (stdout and stderr) to the user
verbatim and stop: do not retry with other flags.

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
/tidegap:cancel t-7f3a2b9e
/tidegap:cancel job-1a2b3c4d~3 --series
/tidegap:cancel --all
```

What those run:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue cancel t-7f3a2b9e
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue cancel job-1a2b3c4d~3 --series
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue cancel --all
```
