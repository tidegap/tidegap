---
id: hosts
label: Hosts
---

<!-- source: apps/web/public/install.md (rendered from its host sections) -->
An agent that can run shell commands uses the `tidegap` CLI. Claude Code uses the plugin in CLI mode: each `/tidegap` command runs the CLI once, and no MCP server stays running. A host with no shell runs the MCP server, `@tidegap/mcp`. The table below gives the recommended path for each host.

<!-- embed:install-hosts -->
