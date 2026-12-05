---
description: Show Tidegap tasks — the list, or one task's status, result and carbon receipt. Use it when the user asks whether a task finished or what it returned; it changes no task's status, and marks a finished task read.
argument-hint: "[task_id | --all: every task]"
allowed-tools: Bash(sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue list:*), Bash(sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue show:*), Bash(sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" jobs list:*)
---

Check the status of one or all Tidegap deferred tasks.

## Arguments

`$ARGUMENTS`

- If `$ARGUMENTS` looks like a single task id (letters, digits, `-`, `_`
  and `~` only, e.g. `t-1a2b…` or `job-1a2b3c4d~3`), check that one task.
  `queue show` finds any task, however old, also one the list leaves out.
- If `$ARGUMENTS` is empty, list the tasks of this and earlier sessions:
  every open task (queued, scheduled, running, submitted) and the 20 newest
  finished ones (completed, failed, cancelled). When older finished tasks
  were left out, the list ends with a counts line and a line that says how
  many and names `--all`.
- `--all` / `all` lists every task: `queue list --all`. Use it also when
  the user asks about an older task whose id you do not have and the list
  left finished tasks out.

## What to do

1. Run one Bash call:
   - one task: `sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue show <task_id>`
   - the list: `sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue list` (add `--all` for `--all` / `all`), and also `sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" jobs list` when the user asks
     about recurring jobs.
2. Render the result compactly — never paste a wide table as it is. For the
   list, per task:
   - `task_id` (last 8 chars suffice)
   - `title`
   - `status` — `queued`, `scheduled`, `running`, `submitted`, `completed`,
     `failed`, `cancelled`
   - `scheduled_for` — relative time ("in 2h", "yesterday 14:30")
   - `region`
3. If exactly one task is requested, show its `title`, `status`, `origin`,
   `scheduled_for`, `deadline` (for a quota reset: its label) and the
   `Prompt:` block. For a `completed` task, add the **carbon receipt** from
   its `Receipt:` block (fields as they appear, when present):
   - `estimated_carbon_g` (what the scheduler projected)
   - `actual_carbon_g` (what was billed against the actual grid intensity
     at dispatch time)
   - `grid_source` — which feed produced the intensity. If it reads
     `mock (SYNTHETIC grid data, not a measurement)`, repeat that caveat
     instead of presenting the grams as measured.
   - `energy_source` — confidence tier of the per-model energy
     coefficients (`measured` / `estimated` / `fallback`)

   If the reply carries a `Result:` block (the LLM response), include it
   verbatim. For `failed`: the `error:` line's first line, and its next step
   when the error has one (the line after a Files & Folders hint). Viewing a
   completed or failed task marks it read; the user can undo that with
   `tidegap queue unread <task_id>`.
4. For the list view, relay the `last tick:` line: it shows when the
   dispatcher last ran ("never recorded" means nothing has dispatched yet).
   Relay the counts line and the "older finished tasks not shown" line under
   it when they are there.
5. End with a short hint line:
   - If anything is `queued` or `scheduled`: "The next tick runs due tasks
     (if the `tidegap tick` daemon is installed — `tidegap status` says;
     otherwise run `tidegap tick --once`)."
   - If everything is `completed`: nothing.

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
/tidegap:check
/tidegap:check t-7f3a2b9e
/tidegap:check --all
```

What those run:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue list
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue show t-7f3a2b9e
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue list --all
```
