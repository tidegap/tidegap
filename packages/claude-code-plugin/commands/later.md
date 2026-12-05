---
description: Postpone a queued Tidegap task by 1h, to tonight, tomorrow_morning, after_limit_reset or a later time; it never moves earlier. Use it to delay the start; /tidegap:reschedule changes the deadline, /tidegap:expedite runs it now.
allowed-tools: Bash(sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue later:*)
---

Run a queued or scheduled Tidegap task later. The task never moves earlier.

## Arguments

`$ARGUMENTS`

Expected: a `task_id`, then one of:

- a preset: `1h`, `tonight`, `tomorrow_morning` or `after_limit_reset`
- an exact later time (ISO-8601, or wording like "at 15:00" converted to ISO-8601)
- a delay in minutes (1 to 10080)

If the task id or the target is missing, ask the user. Suggest
`/tidegap:check` to list candidates.

## What to do

1. Run one Bash call with exactly one target:
   - a preset: `sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue later <task_id> --preset <preset>`
   - an exact time: `sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue later <task_id> --until <iso-time>`
   - a delay: `sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue later <task_id> --delay <minutes>`
2. For `after_limit_reset`, add `--reset-at <when>` (HH:MM or ISO-8601)
   only when the user gave the reset time.
3. Show the new earliest start and the planned run time. One short line.
   If the CLI refuses (target not later than the planned start, or "needs
   the reset time"), repeat the reason.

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
/tidegap:later t-7f3a2b9e tonight
/tidegap:later t-7f3a2b9e tomorrow_morning
/tidegap:later t-7f3a2b9e after_limit_reset
/tidegap:later t-7f3a2b9e 90
```

What those run:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue later t-7f3a2b9e --preset tonight
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue later t-7f3a2b9e --preset tomorrow_morning
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue later t-7f3a2b9e --preset after_limit_reset
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue later t-7f3a2b9e --delay 90
```
