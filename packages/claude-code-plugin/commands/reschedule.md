---
description: Change a queued Tidegap task's deadline, earlier or later, and re-score its window. Use it when the deadline moved; /tidegap:later only delays the start.
allowed-tools: Bash(sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue reschedule:*)
---

Re-score and reschedule a queued or scheduled Tidegap task against a new
deadline, earlier or later. Useful when:
- The user's plans shifted and the work can wait longer (extend) — gives
  the scheduler more window to find a clean hour.
- The user pulled in the deadline (compress) — the task is planned again
  inside the shorter window.

The CLI refuses a task that is already running or finished, and a deadline
that is invalid or in the past.

## Arguments

`$ARGUMENTS`

Expected format:

```
<task_id> --by <duration-or-iso8601>
```

- `<task_id>` — required.
- `--by <when>` — the new deadline: a duration (`2h`, `24h`, `3d`) or an
  ISO-8601 time with its offset.

## What to do

1. Run one Bash call; the command's `--by` becomes the CLI's `--deadline`
   (the CLI's `--by` only delays the start):

   ```bash
   sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue reschedule <task_id> --deadline <when>
   ```

2. Show the reply's `deadline moved to …`, `status` and `scheduled_for`
   lines — one line each. (The reply does not carry a carbon estimate; if
   the user wants the re-scored estimate, follow up with
   `/tidegap:check <task_id>`.)

If the CLI refuses, show its reason, and offer to pick a different
deadline or to cancel the task (`/tidegap:cancel`) and queue it again
(`/tidegap:defer`).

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
/tidegap:reschedule t-7f3a2b9e --by 48h
/tidegap:reschedule t-7f3a2b9e --by 4h
```

What those run:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue reschedule t-7f3a2b9e --deadline 48h
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue reschedule t-7f3a2b9e --deadline 4h
```
