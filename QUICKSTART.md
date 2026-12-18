# Quick start

**Carbon-aware AI scheduling for your agent: the CLI where the agent has a shell, the MCP server where it has none.**

---

## Step 1 — Install in your AI host

Use the CLI wherever the agent can run shell commands. Use the MCP
server where it cannot: a chat client with no shell, or a shell
sandbox that cannot write `~/.tidegap`. The table for each host is in
[Which path to use](https://www.tidegap.com/docs#which-path-to-use).

### Claude Code

```
npm install -g @tidegap/cli
tidegap install
claude plugin marketplace add tidegap/tidegap
claude plugin install tidegap
```

The plugin adds eleven `/tidegap:*` slash commands and runs in CLI
mode: each command runs the `tidegap` CLI once, and no MCP server
stays running.

### Codex CLI · Cursor · Gemini CLI · OpenCode · another agent with a shell

```bash
npm install -g @tidegap/cli
tidegap install                 # the tick daemon (Step 3)
tidegap jobs snippet --cli      # the agent rules block
```

Add the printed block to the agent's rules file, such as `AGENTS.md`.
For Codex, Cursor, Gemini CLI and OpenCode,
`tidegap jobs snippet --host <codex|cursor|gemini|opencode> --cli`
names the file.

### Claude Desktop · another host with no shell (MCP server)

Add the MCP server to your host's config:

```json
{
  "mcpServers": {
    "tidegap": {
      "command": "npx",
      "args": ["-y", "@tidegap/mcp"]
    }
  }
}
```

Locations:
- **Claude Desktop:** `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) · `%APPDATA%\Claude\claude_desktop_config.json` (Windows)
- **Windsurf / Cline / Zed / Continue / Goose / OpenClaw:** see the host-specific snippets at <https://www.tidegap.com/docs#install>

`npx` is the quick way to try it. For daily use, start the server as
one `node` process: [MCP server for daily use](https://www.tidegap.com/docs#mcp-server-for-daily-use).

### Python library (no MCP)

```bash
pip install tidegap
```

Use the `tidegap.Scheduler` API directly.

### TypeScript / Node library (no MCP)

```bash
pnpm add @tidegap/core
```

Import `createScheduler`, `recommendWindow`, `TaskStore` from `@tidegap/core`.

---

## Step 2 — Try it

In any chat session with the host you installed it in, type a request
with deferral phrasing:

```
defer "summarize my GitHub notifications" by tomorrow 6pm
```

The agent picks up the trigger automatically and queues the task at
the cleanest electricity-grid hour inside the deadline. You get a
`task_id` immediately; the actual LLM call fires later.

Equivalent explicit form in Claude Code:

```
/tidegap:defer "summarize my GitHub notifications" --by tomorrow 6pm
```

---

## Step 3 — Run the tick daemon (for actual dispatch)

The plugin, the CLI and the MCP server **queue** tasks but run no clock. To actually
dispatch at the chosen window, install the CLI's tick daemon once:

```bash
npm install -g @tidegap/cli
tidegap install      # writes and loads the launchd agent (macOS) or systemd timer (Linux)
tidegap status       # will queued tasks run? exit 0 = yes
```

`tidegap install` picks `--laptop` on a Mac with a battery and `--server`
elsewhere, and says which. It loads the daemon itself and ends with the
`tidegap status` lines; `--no-load` only writes the files. When
`tidegap status` says "Tasks will not run", the line names the fix.

To push a queued task later (it never runs earlier than planned):

```bash
tidegap queue later <id> --until tonight       # or +2h, tomorrow, 9:00, an ISO time
tidegap queue later <id> --until after-limit-reset --reset-at 18:00
```

Without the daemon, tasks sit queued; you can dispatch manually with
`tidegap tick --once`.

---

## Step 4 — (Optional) live grid data for more regions

GB is always live via UK National Grid ESO with no API key. To unlock
live data for the US and EU regions, set any of:

```bash
export TIDEGAP_EIA_API_KEY="..."              # US ISOs (free at eia.gov)
export TIDEGAP_ENTSOE_SECURITY_TOKEN="..."    # Europe (free at transparency.entsoe.eu)
export TIDEGAP_ELECTRICITY_MAPS_API_KEY="..." # universal fallback (free at electricitymaps.com)
```

Without any of these, Tidegap uses a deterministic mock curve so the
stack still works end-to-end (useful for demos and CI).

---

## Where to go next

- **Live carbon map + planner:** <https://www.tidegap.com/>
- **Full docs (11 slash commands + 12 MCP tools + install matrix):** <https://www.tidegap.com/docs>
- **Why it exists:** <https://www.tidegap.com/about>
- **Architecture:** <https://www.tidegap.com/architecture>
- **Source / issues / CHANGELOG:** <https://github.com/tidegap/tidegap>

---

## Developer setup (only if hacking on Tidegap itself)

```bash
git clone https://github.com/tidegap/tidegap
cd Tidegap
pnpm install
pnpm -r build       # build every package in the workspace
pnpm -r test        # full TS + Python suite (current count: README.md badge)
```

Requirements: **Node 20.19+ or 22.12+** (the test runner needs it), **pnpm 9+**, **Python 3.11+** for the
Python port.

Then:

```bash
pnpm --filter @tidegap/web dev   # local dashboard at :3000
```

See `apps/web/README.md` for dashboard-specific details.
