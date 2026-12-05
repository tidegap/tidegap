---
title: "A Claude Code plugin without an MCP server: slash commands run the CLI through one wrapper, and a live smoke proves it before release"
date: 2026-12-04
category: best-practices
module: packages/claude-code-plugin (scripts/tidegap, hooks/find-cli.sh, commands/*.md)
problem_type: architecture_pattern
component: tooling
severity: medium
applies_when:
  - "Changing how the Claude Code plugin's commands or skill call Tidegap"
  - "Adding a slash command or an allowed-tools pattern to the plugin"
  - "Passing user text (a prompt, a reply, a title) from a slash command to the CLI"
  - "Checking a plugin branch in a real Claude Code session before a release"
tags: [claude-code, plugin, cli-mode, wrapper, allowed-tools, claude-plugin-root, heredoc, version-gate, mcp, memory, live-smoke, plugin-dir, stream-json]
---

# Plugin commands drive the CLI, no MCP server

## Context

Until 0.29 the plugin's `.mcp.json` started `npx -y @tidegap/mcp` in every Claude Code session. Measured on one machine with 46 sessions: about 108 MB per session, 67 MB of it the `npm` process that `npx` leaves running, 41 MB the server, idle in almost every session. #320 removed `.mcp.json`. Each `/tidegap:*` command now runs the CLI once through a wrapper, so an idle session holds no Tidegap process. The MCP server stays an opt-in, started by `node` with the absolute `server.js` path, never `npx`.

## Guidance

- **`${CLAUDE_PLUGIN_ROOT}` is substituted in the command body and in `allowed-tools`.** A command runs `sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" <sub> ...`, and its frontmatter pre-approves exactly that: `allowed-tools: Bash(sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" plan:*)`. The #320 live smoke (default permission mode) ran plan, defer, cancel and check with zero permission prompts. Pre-approve only the command's own subcommands; `usage` is listed exactly, so `usage install-hook` still prompts.
- **One wrapper finds the CLI the way the hooks do.** `packages/claude-code-plugin/scripts/tidegap` sources `packages/claude-code-plugin/hooks/find-cli.sh` (`tidegap` on `PATH`, else the runtime CLI with its `node`). No CLI: one install line on stderr, exit 127. The file name ends in `tidegap`, so the cron guard's word match sees `.../scripts/tidegap queue add` with no new pattern.
- **The wrapper gates on a minimum CLI (`TIDEGAP_MIN_CLI`).** A CLI older than 0.29 reads `-` in `jobs add --prompt -` or `queue reply <id> -` as the literal text and stores a one-character prompt. An unreadable version also refuses. `session-start.sh` reads the same constant and prints the update line once per new session. Raise the constant in the same PR whenever a command file or the skill starts using a CLI flag an older CLI lacks (0.31.0 for `queue list --all`): commander's `unknown option` is otherwise all the user sees. The release version bump never rewrites it.
- **User text goes on stdin through a quoted heredoc.** `... queue add --by 24h - <<'TIDEGAP_TEXT'`: the quoted delimiter stops every expansion, so `$HOME` and backticks are stored as typed (checked live). When the text holds a line equal to the delimiter, the command picks another word (`TIDEGAP_TEXT_7Q2`); `defer.md` says so. A `--title` is single-quoted with each `'` written `'\''`.
- **A drift rule keeps the commands honest.** S7.3 fails when a command file does not call the wrapper or names a CLI command or flag that does not exist; K28 fails on a `.mcp.json`, an `mcpServers` entry or an MCP tool name in a plugin file outside the README opt-in section. See `generated-docs-embed-and-drift-rule-with-vacuous-pass-guards.md`.

### What does not work

- **A `tidegap mcp` subcommand.** `@tidegap/mcp` depends on `@tidegap/cli`, so the CLI cannot import the server without a package cycle, and moving the server into the CLI adds the MCP SDK (about 6 MB) to every install for an opt-in path.
- **A plugin `bin/` folder.** Claude Code puts it on the Bash `PATH`, but `claude plugin validate --strict` fails the plugin and claude.ai refuses it.
- **A resident `npx` wrapper for the opt-in server.** The `npm` process is most of the memory; `node <abs path>/server.js` is one process and works without the login shell's `PATH`.

## Live smoke of a plugin branch

Unit tests and `claude plugin validate` cannot show substitution, the `allowed-tools` match or a prompt. Run the commands in a real headless session before the release:

1. Build the branch. Make a scratch copy of the plugin; in the copy only, lower `TIDEGAP_MIN_CLI` when the release that bumps the CLI is not cut yet. Put a `tidegap` shim first on `PATH` that runs the branch's `packages/cli/dist/index.js`.
2. Before a newer CLI touches a real `~/.tidegap`, check that no ledger migration lies between the installed version and the branch: `git diff v<installed>..HEAD -- packages/core-ts/src/storage/sqlite.ts` shows no new `addColumn` or table. A migration runs on open and the installed build then reads a file it did not write (`shared-sqlite-ledger-migrations.md`). Otherwise use an isolated `HOME`.
3. `claude -p '/tidegap:plan --by 24h' --plugin-dir <copy> --output-format stream-json --verbose --model haiku`. Parse the stream: each `tool_use` (the exact Bash command), its `tool_result`, and the final `permission_denials` list, which must be empty in the default permission mode.
4. Clean up what the smoke queued (`/tidegap:cancel <id>`, then `/tidegap:check <id>` shows `cancelled`), and confirm with `ps` that no MCP process started.

## Why This Matters

The memory cost grows with every open session, and the server did nothing in almost all of them. The wrapper, the version gate and the heredoc each close a failure the plan found before the code: a missing CLI, an old CLI storing `-`, and shell expansion of user text. The plan's open runtime facts (substitution, the pattern syntax) were settled only by the live smoke.

## Related

- `agent-hooks-for-scheduling-intents.md`: the cron guard that also sees the wrapper's calls.
- `wake-an-idle-session-from-a-stop-hook.md`: the interactive live check of a hook change.
- `skill-file-acceptance-by-a-cheap-model.md`: the acceptance check of the skill text.
