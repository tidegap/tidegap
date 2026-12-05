---
description: Send a follow-up to a completed Tidegap task's result, as a new queued task with the earlier turns as history. For a failed task, /tidegap:retry runs it again instead.
allowed-tools: Bash(sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue reply:*)
---

Continue a finished Tidegap task's conversation. The follow-up is queued as
a new task: it carries the earlier turns as history, uses the same provider
and model, and runs at its own clean window before its deadline (one hour
from now unless the user names one). Only valid when the task's current
status is `completed` and it ran a model or Claude Code: a command run has
no conversation to continue. The text is at most 32000 characters.

Do not use it for:
- A failed task: `/tidegap:retry` runs it again.
- An unrelated new task: `/tidegap:defer` queues it.

## Arguments

`$ARGUMENTS`

Expected: a `task_id`, then the follow-up text, and optionally
`--by <when>`. If the task id is missing, run `/tidegap:check` with no
arguments, pick out the completed tasks that are not command runs, then
ask which one to continue. If the text is missing, ask for it.

## What to do

1. Run one Bash call. The text goes on stdin through a quoted heredoc, so
   the shell expands nothing in it; if the text holds a line that starts
   with `TIDEGAP_TEXT`, use another delimiter word, such as
   `TIDEGAP_TEXT_7Q2`, in both the `<<'...'` and the closing line. Add `--by <when>` (a
   duration or an ISO-8601 time with its offset) only when the user gave
   one.

   ```bash
   sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue reply <task_id> [--by <when>] - <<'TIDEGAP_TEXT'
   <the follow-up text, verbatim>
   TIDEGAP_TEXT
   ```

2. Show the new task id (the reply's first line), its parent, `status` and
   `scheduled_for`. On an error (the task is not completed, or is unknown),
   show the error line verbatim.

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
/tidegap:reply t-7f3a2b9e Now cut it to 3 bullets
/tidegap:reply t-7f3a2b9e Add a table of the dates --by 8h
```

What those run, text on stdin as above:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue reply t-7f3a2b9e - <<'TIDEGAP_TEXT'
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue reply t-7f3a2b9e --by 8h - <<'TIDEGAP_TEXT'
```
