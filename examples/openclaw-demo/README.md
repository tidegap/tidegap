# `examples/openclaw-demo` — placeholder

The complete worked OpenClaw demo (a real end-to-end recording of an
agent deferring a task overnight and seeing the carbon receipt the
next morning) lands once the v0.1 demo recording exists. The plan is
captured in [`ROADMAP.md`](../../ROADMAP.md) section 12, Day 6.

OpenClaw has its own Tidegap plugin, the recommended way:
`openclaw plugins install clawhub:@vitalini/tidegap`
([`packages/openclaw-plugin`](../../packages/openclaw-plugin/)). The MCP
skill below is the alternative.

In the meantime, the OpenClaw skill definition and its installer
live next door at [`../openclaw-skill/`](../openclaw-skill/). That
directory contains:

- `SKILL.md` — the OpenClaw skill metadata, trigger phrases, and
  workflow patterns.
- `scripts/install.sh` — one-shot installer that wires `@tidegap/mcp`
  into `~/.openclaw/mcp.json`.
