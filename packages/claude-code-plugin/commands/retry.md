---
description: Run a failed Tidegap task again under the same id, a command or claude-code task included, as attempt 1 of a new count. For a task that has not failed, /tidegap:expedite runs it now.
allowed-tools: Bash(sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue retry:*), Bash(sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue list:*)
---

Run a Tidegap task that failed again. Only valid when the task's current
status is `failed`. A failed run has already been tried again by its retry
policy (one retry after 30 minutes by default) unless its failure was
permanent; this command starts a new count. A new receipt overwrites the
old. The deadline does not block it. The CLI marks the task due now, and
the next `tidegap tick` runs it.

Common failure causes worth checking before retry:
- Provider returned a transient error (529 overloaded, 5xx) and its
  retries are used up — retry almost certainly works.
- Carbon budget not met ("No window inside the deadline keeps the task
  under … gCO2e") — a retry runs the task now, at the current grid
  intensity, so the budget does not hold. `/tidegap:reschedule` does not
  take a failed task: to keep the budget, queue it again with
  `/tidegap:defer <task> --by <later deadline> --carbon-budget <grams>`.
- Auth error (401 / 403) — provider key is wrong or expired. Fix the
  key, then retry.
- A command or `claude-code` task: the retry makes it due now and the
  next `tidegap tick` runs it; a shell command then runs again.

## Arguments

`$ARGUMENTS`

Expected: a single `task_id`. If empty, list failed tasks with
`sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue list --status failed`, then ask which to retry.

## What to do

1. Run one Bash call:

   ```bash
   sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue retry <task_id>
   ```

2. Show the resulting status and the line that says when the next tick
   runs it. If the CLI refuses (the task has not failed, or a lost batch
   must not run twice), surface its reason verbatim and propose a likely
   cause from the list above.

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
/tidegap:retry t-7f3a2b9e
```

What it runs:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue retry t-7f3a2b9e
```
