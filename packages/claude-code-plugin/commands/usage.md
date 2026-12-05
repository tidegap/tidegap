---
description: Show how much of the Claude Code 5-hour and weekly limits is used and when each resets. Use it when the user asks about limits or wants work to wait for a reset.
allowed-tools: Bash(sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" usage), Bash(sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" usage --spend)
---

Show how much of the Claude Code 5-hour and weekly limits is used, and
when each resets.

## Arguments

`$ARGUMENTS`

Optional: `--spend` (or "with spend") to add token and cost estimates.

## What to do

1. Run one Bash call: `sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" usage`, with `--spend` when it was given.
2. Render a compact summary of the reply: percent used and reset time of
   the 5-hour and weekly windows, the age of the reading, and the Codex
   limits when present.
3. If a window is at 90% or more, suggest
   `/tidegap:defer <task> --by <when>` for work that can wait past the
   reset, or `/tidegap:later <id> after_limit_reset` for a queued task.
4. If the reply says `no reading from Claude Code yet`, tell the user that one
   command connects Claude Code:
   `sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" usage install-hook`. It edits
   `~/.claude/settings.json` and wraps their own status line, which keeps
   working. Ask first, and run it only after their yes; never edit the
   settings file yourself.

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
/tidegap:usage
/tidegap:usage --spend
```

What those run:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" usage
sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" usage --spend
```
