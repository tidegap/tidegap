---
id: faq
label: FAQ
---

Short answers. Each one names the file it rests on.

### Is it safe for my agent to install?

<!-- source: apps/web/public/install.md ("What this is", "What the install does", "Which path to use") -->
Yes. Tidegap is open source (Apache-2.0), and install.md is plain text that the agent can read before it runs anything. In Claude Code, the install adds the plugin and the `tidegap` CLI. In another host whose agent has a shell, it adds the CLI and a rules block in the agent's rules file. In a host with no shell, it adds one MCP server entry to the host's config. To run tasks on time, every host also needs the tick daemon, which `tidegap install` adds as a launchd job (macOS) or a systemd user timer (Linux).

### CLI or MCP?

<!-- source: apps/web/public/install.md ("Which path to use") -->
Use the CLI wherever the agent can run shell commands. Use the MCP server where it cannot: a chat client with no shell, or a shell sandbox that cannot write `~/.tidegap`. A CLI call is one short-lived process; an MCP server is a resident process in every session. Claude Code gets the CLI through the plugin. In another host with a shell, install the CLI and add the block from `tidegap jobs snippet --cli` to the agent's rules file. The table for each host is in [Which path to use](#which-path-to-use).

### Why does the plugin not start an MCP server any more?

<!-- source: packages/claude-code-plugin/scripts/tidegap, packages/claude-code-plugin/hooks/session-wake.sh, packages/claude-code-plugin/README.md ("MCP server (opt-in)") -->
Since 0.29.0, the Claude Code plugin runs in CLI mode. Each `/tidegap` command runs the `tidegap` CLI once, and the process ends with the call. Before, each open session kept its own MCP server running, started through `npx`, which leaves an `npm` process beside the server. That server was idle almost all the time: the tick daemon runs the tasks, not the server. In CLI mode, the only Tidegap process a session keeps is the Stop hook's waiter, while the session waits for a task or job queued with `--wake`. The MCP tools are still available as the MCP opt-in: see the next question.

### Can I still use the MCP tools in Claude Code?

<!-- source: packages/claude-code-plugin/README.md ("MCP server (opt-in)"), packages/mcp-server/README.md -->
Yes, but we recommend the plugin and the CLI. Each `/tidegap` command runs the CLI once, and no server process stays running per session, so it uses less memory. The MCP server is a full product for hosts that cannot run shell commands, such as Claude Desktop. If you want the MCP tools in Claude Code anyway, for example because the Bash tool's sandbox cannot write `~/.tidegap`, install the server, then register it as one `node` process, with no `npx`:

```bash
npm install -g @tidegap/mcp
claude mcp add --scope user tidegap -- "$(command -v node)" "$(npm root -g)/@tidegap/mcp/dist/server.js"
```

The absolute paths work when Claude Code starts without your login shell's `PATH`. After a Node or Tidegap upgrade, run both lines again, and update the CLI and the server together. `--scope local` limits the server to one project. `claude mcp remove --scope user tidegap` removes it. The `/tidegap` commands keep using the CLI.

### Does it send my data anywhere?

<!-- source: apps/web/public/install.md; apps/web/src/app/docs/page.tsx v2 paths ("telemetry.key ... never sent") -->
Nothing goes to Tidegap's authors. Tasks and receipts stay in `~/.tidegap/queue.db` on your machine. Tidegap fetches grid forecasts from public grid feeds, and a task's prompt goes only to the AI provider you configured, when the task runs. `tidegap update --app` and `tidegap update --extension` download a release archive from GitHub Releases, only when you run them.

### Do I need an account?

<!-- source: apps/web/public/install.md ("does not require an account") -->
No. There is no Tidegap account. Provider and grid API keys are optional and stay in your own config.

### Do tasks run while my computer sleeps?

<!-- source: packages/cli/src/program.ts (install --laptop, register-wake), QUICKSTART.md step 3 -->
Not while it is asleep. On macOS, `tidegap install --laptop` adds a wake event 30 s before a task's window. Otherwise the tick runs every due task on its first pass after the computer wakes.

### How much carbon does it save?

<!-- source: docs/claims.md rows 22 and 31; docs/examples/2026-09-30-GB-tick -->
It depends on the region, the hour and the deadline. In one real GB run the forecast peak was 183 gCO2/kWh and the chosen window 88 gCO2/kWh. Every receipt records the intensity at dispatch, and the per-model energy estimates may be off by ±50%.

### Which providers and grid feeds does it use?

<!-- source: apps/web/src/app/docs/page.tsx v2 ENVS; docs/claims.md row 10 -->
Tasks go to Anthropic, OpenAI, Google Gemini or a local Ollama server. Grid data comes from National Grid ESO (GB, no key), EIA, WattTime, ENTSO-E and Electricity Maps. A region with no live feed uses a deterministic mock curve.

### What if the deadline is too close?

<!-- source: packages/core-ts/src/scheduler.ts (no usable window: dispatch immediately), packages/core-ts/src/recommend.ts -->
When no forecast hour fits between now and the deadline, Tidegap runs the task at once rather than miss the deadline. If you set a carbon budget that no hour meets, the task fails with a budget error instead.
