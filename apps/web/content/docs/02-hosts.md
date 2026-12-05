---
id: hosts
label: Hosts
---

<!-- source: apps/web/public/install.md (rendered from its host sections) -->
Claude Code uses the plugin in CLI mode: each `/tidegap` command runs the `tidegap` CLI once, and no MCP server stays running. The MCP opt-in adds the server there as one `node` process, without `npx`. Every other MCP host runs the same server, `@tidegap/mcp`, through `npx`. Only the config file differs per host.

<!-- embed:install-hosts -->
