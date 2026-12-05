---
description: Run a queued Tidegap task now, outside its carbon window. Use it only when the user wants the result before the planned time; /tidegap:later moves a task later instead.
allowed-tools: Bash(sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue run-now:*)
---

Run a deferred Tidegap task now instead of waiting for the cleanest grid
window the scheduler picked. The CLI marks the task due, and the tick
daemon runs it on its next tick (within a minute by default). The dispatch
decision is then the caller's, not the scheduler's.

Use this when:
- The user changed their mind and wants the result before the deadline.
- An upstream dependency landed early and downstream work is blocked.
- You're debugging a task and want to see it run end-to-end.

Do **not** use this just because the user is impatient — the whole
point of `/tidegap:defer` is to defer. If they want sync calls, they
shouldn't have deferred.

## Arguments

`$ARGUMENTS`

Expected: a single `task_id`. If empty, list candidates first with
`/tidegap:check` and ask which to expedite.

## What to do

1. Run one Bash call:

   ```bash
   sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue run-now <task_id>
   ```

2. Report the reply: `<id>: marked to run now`, its `status` and
   `scheduled_for`, and the last line, which says whether a tick will run
   it (`runs on the next tick`, with when the last tick ran). Relay that
   line verbatim: when the tick daemon does not run, the task waits until
   it does (`tidegap install`, or `tidegap tick --once` by hand).
3. To show the user the actual LLM response and the carbon receipt, follow
   up with `/tidegap:check <task_id>` after the tick — the detail view
   carries the `Result:` block once the dispatch completed.
4. Remind the user that this run bypassed the carbon-aware window.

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
/tidegap:expedite t-7f3a2b9e
```

What it runs:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue run-now t-7f3a2b9e
```
