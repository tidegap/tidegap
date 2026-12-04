---
id: hosts
label: Hosts
---

<!-- source: apps/web/public/install.md (rendered from its host sections) -->
Claude Code uses the plugin, whose commands run the `tidegap` CLI; the MCP server is an opt-in there, started by `node` without `npx`. Every other MCP host runs the same server, `@tidegap/mcp`, through `npx`. Only the config file differs per host.

<!-- embed:install-hosts -->
