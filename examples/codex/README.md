# Tidegap for OpenAI Codex CLI

OpenAI Codex CLI supports MCP servers via its `mcp_servers` configuration.
Wiring `tidegap` in lets Codex defer long-running coding tasks to clean
grid windows.

We recommend the CLI in Codex, because its agent can run shell
commands: `npm install -g @tidegap/cli`, `tidegap install`, then add the
block from `tidegap jobs snippet --host codex --cli` to the agent's
rules file ([Which path to use](https://www.tidegap.com/docs#which-path-to-use)).
This page is the MCP alternative.

## Install

Build the server (from repo root):

```bash
pnpm install
pnpm build
```

Add an entry to `~/.codex/config.toml`:

```toml
[mcp_servers.tidegap]
command = "node"
args = ["/ABSOLUTE/PATH/TO/tidegap/packages/mcp-server/dist/server.js"]

[mcp_servers.tidegap.env]
TIDEGAP_ELECTRICITY_MAPS_API_KEY = ""
TIDEGAP_DEFAULT_REGION = "US-CAL-CISO"
```

Restart Codex.

## Verify

In a Codex session:

```
list tools that come from Tidegap
```

You should see three: `get_grid_forecast`, `schedule_task`,
`check_queue_status`.

## Use cases

Same as Claude Code — long-running audits, batched test generation,
agentic refactors. Codex's `--background` flag pairs particularly well
with `schedule_task`: kick off the deferred work, close the session,
let the scheduler do its job.

## Limitations

This is a v0.1 integration. The current server and its twelve tools
are in the [`@tidegap/mcp` README](../../packages/mcp-server/README.md).
