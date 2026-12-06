# Tidegap for Claude Code

Claude Code uses the Tidegap plugin and the `tidegap` CLI. This is the
recommended way: each `/tidegap` command runs the CLI once, and no
server process stays running per session. Use it to defer expensive
coding tasks to the cleanest grid window: long codebase analyses, large
refactors, batch test generation.

## Install

```bash
npm install -g @tidegap/cli
tidegap install
claude plugin marketplace add tidegap/tidegap
claude plugin install tidegap
```

`tidegap install` adds the tick daemon, which runs the queued tasks at
their window. Restart the Claude Code session. The plugin adds eleven
`/tidegap:*` slash commands, a skill and the session hooks. Without the
CLI, a command prints one line that says how to install it.

Full reference: [`packages/claude-code-plugin/README.md`](../../packages/claude-code-plugin/README.md).

## Commands

| Command | Purpose |
|---|---|
| `/tidegap:defer <task> --by <when>` | Queue a task at the cleanest grid hour before the deadline. `--repeat daily` makes a job. |
| `/tidegap:plan <task> --by <when>` | Preview the chosen window without queueing. |
| `/tidegap:check [<id>\|--all]` | List the tasks, or show one with its carbon receipt. |
| `/tidegap:cancel <id> \| --all` | Cancel a queued or scheduled task. |
| `/tidegap:expedite <id>` | Run on the next tick, without waiting for the window. |
| `/tidegap:reschedule <id> --by <new>` | Change the deadline and choose the window again. |
| `/tidegap:retry <id>` | Run a failed task again. |
| `/tidegap:reply <id> <text>` | Follow up on a completed task's result, as a new queued task. |
| `/tidegap:grid <zone>` | Show the current intensity and the 24-hour forecast. |
| `/tidegap:later <id> <preset\|time>` | Run a queued task later. |
| `/tidegap:usage [--spend]` | Show the Claude Code 5-hour and weekly limit use. |

Example:

```
> /tidegap:defer "Summarize today's GitHub notifications" --by 4h
```

The skill also routes a task through `/tidegap:defer` when you say it
can wait ("by tomorrow", "tonight", "no rush").

## Use cases

| Task | Defer because |
|---|---|
| "Run a full codebase audit and produce a report" | Long-running, no immediate consumer. |
| "Generate 50 unit tests for `src/api/*.ts`" | Parallel work, deadline at the next work session. |
| "Summarize every issue closed this month" | Batch, low urgency. |
| "Re-run agentic refactor with thinking budget 32k" | High token cost; an off-peak window and the Batch API lower it. |

## MCP instead (hosts without a shell)

The MCP server `@tidegap/mcp` is for hosts that cannot run shell
commands, such as Claude Desktop. In Claude Code, add it only if you
want the MCP tools as well, for example when the Bash tool's sandbox
cannot write `~/.tidegap`. See "MCP server (opt-in)" in the
[plugin README](../../packages/claude-code-plugin/README.md#mcp-server-opt-in)
and the [`@tidegap/mcp` README](../../packages/mcp-server/README.md).
