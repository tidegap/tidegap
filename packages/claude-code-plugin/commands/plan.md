---
description: Preview when a task would run and its carbon estimate, without queueing it. Use it when the user asks when something would run or what waiting saves; commit with /tidegap:defer.
allowed-tools: Bash(sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" plan:*)
---

Show the scheduler's recommended execution window for a task without
actually queueing anything. Useful when the user wants to see "when
*would* this run, and how much carbon would it save?" before deciding
whether to commit via `/tidegap:defer`.

`tidegap plan` is the planning twin of `tidegap queue add`: the same window
math, and nothing is queued.

## Arguments

`$ARGUMENTS`

Expected format:

```
[task description] --by <duration-or-iso> [--region <zone>] [--carbon-budget <g>] [--model <name>]
```

- **Task description** — informational only; not used in the math but
  helpful for echoing back the recommendation in human terms. It is not
  passed to the CLI.
- **`--by <when>`** — a duration (`2h`, `24h`, `3d`) or an ISO-8601 time
  with its offset, as for `/tidegap:defer`. Default if missing: `24h`.
- **`--region <zone>`** — optional; a supported zone code
  (`tidegap region list`). Without it the CLI uses the region every Tidegap
  surface on this machine uses (`tidegap region show`) and names it in the
  `region` and `region_source` lines; tell the user which zone it used and
  that `tidegap region set <zone>` changes it.
- **`--carbon-budget <grams>`** (also accept `--budget <grams>`) — optional
  grams CO2-equivalent cap. Windows above the budget are dropped before
  selection.
- **`--model <name>`** — optional; the estimate and the Batch API note are
  for this model.

## What to do

1. Run, in one Bash call (leave out each bracketed part the user did not
   give):

   ```bash
   sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" plan --by <when> [--region <zone>] [--carbon-budget <grams>] [--model <id>]
   ```

2. The reply starts with `region:` and `region_source:` lines, then a JSON
   object: `scheduled_for`, `intensity_g_co2_per_kwh`, `band`,
   `estimated_carbon_g_co2`, `estimated_savings_vs_now_pct`,
   `batch_eligible`, `grid_source`, `alternatives` and `reasoning`. Render
   it as a readable plan:

   ```
   Plan (not committed)
     region          <region> (<region_source>)
     scheduled_for   <time, in <Xh>, <band>>
     est. carbon     <g> g CO2e
     savings         <X>% vs running now
     batch eligible  <yes/no>
     grid source     <grid_source>
     reasoning       <one-line>

   Top alternatives:
     1. <time>  <g>g  <savings>%
     2. <time>  <g>g  <savings>%
     3. <time>  <g>g  <savings>%
   ```

   If `grid_source` is `mock`, say so plainly — the plan was scored
   against synthetic data, so the carbon numbers are an illustrative
   baseline, not a measurement.

3. End with a single-line offer:
   "Run `/tidegap:defer "<echoed task>" --by <duration> --region <zone>`
   to actually queue this."

4. If the CLI exits 1 with "No window inside the deadline keeps the task
   under …", the budget cannot be met: quote the cheapest reachable window's
   grams from that line and suggest extending the deadline or raising the
   budget.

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
/tidegap:plan summarize this week's GitHub notifications --by 12h --region GB
/tidegap:plan translate the README --by 24h --carbon-budget 0.5 --region FR
```

What those run:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" plan --by 12h --region GB
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" plan --by 24h --carbon-budget 0.5 --region FR
```
