---
description: Show a grid region's carbon intensity now and for the next 24 hours, with no task involved. Use it when the user asks how clean the grid is; /tidegap:plan says when a task would run.
allowed-tools: Bash(sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" grid:*)
---

Show current grid carbon intensity plus the next 24-hour forecast so the user
can decide whether to run a workload now or wait.

## Arguments

`$ARGUMENTS`

- Electricity Maps zone code. Common values: `US-CAL-CISO`, `US-TEX-ERCO`,
  `US-NE-ISNE`, `US-MIDA-PJM`, `GB`, `FR`, `DE`.
- With no zone, leave it out: the CLI uses the region every Tidegap surface
  on this machine uses (`TIDEGAP_DEFAULT_REGION`, the stored setting, the
  time-zone guess, else `GB`). Tell the user which zone it used (the
  `Region:` line) and that `tidegap region set <zone>` changes it.
- The zone must be a supported one (`tidegap region list`). An unknown zone
  fails with the closest matches (`Unknown zone UA. Closest: PL. …`): offer
  them, and do not retry with a guess.
- If the user gives a country name (e.g. "France"), translate it to the zone
  code first. Do not pass free-form names to the CLI.

## What to do

1. Run one Bash call:

   ```bash
   sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" grid [<zone>] --hours 24
   ```

2. The reply is a **plain-text report**. Its shape:

   ```
   Region: <zone>
   Source: <source>
   Generated: <iso timestamp>

   Hour | gCO2/kWh | band
   ---  | ---      | ---
   HH:MM |  <n> | <band>
   ... one row per hour ...

   Cleanest hour: <iso> (<n> gCO2/kWh, <band>)
   Dirtiest hour: <iso> (<n> gCO2/kWh, <band>)
   ```

   From it, compute:
   - **Now** — the first table row (intensity + band)
   - **Cleanest / dirtiest hour** — read the summary lines verbatim,
     converted to a time-from-now offset
   - **Average over 24h** — mean of the table rows
3. Render as:

   ```
   <zone> · <data source>
     now         <intensity> g/kWh  (<band>)
     cleanest    <intensity> g/kWh  (in <Xh>, <band>)
     dirtiest    <intensity> g/kWh  (in <Xh>, <band>)
     average     <intensity> g/kWh
   ```

   `<data source>` is the `Source:` line — one of `electricityMaps` /
   `ukCarbonIntensity` / `eia` / `entsoe` / `mock`. Be honest with the
   user: `mock` means synthetic data (no live feed for the zone), so
   present the numbers as an illustrative baseline, not a measurement.
4. End with a one-line recommendation:
   - If `now` is in `clean` or `very_clean` band: "Run now — grid is already
     clean."
   - If `cleanest_hour < now * 0.7`: "Defer if you can — <X>% cleaner in <Yh>."
   - Otherwise: "No meaningful intraday variation — run when convenient."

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
/tidegap:grid
/tidegap:grid GB
/tidegap:grid US-TEX-ERCO
```

What those run:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" grid --hours 24
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" grid GB --hours 24
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" grid US-TEX-ERCO --hours 24
```
