/**
 * The agent block and per-host snippets (jobs U15, R33-R35, KTD15): one
 * source for `tidegap jobs snippet`, `tidegap install` and the site tab.
 */

import { describe, expect, it } from "vitest";

import { AGENT_HOSTS, AGENTS_BLOCK, agentSnippet, CLI_AGENTS_BLOCK, isAgentHost, renderAgentSnippet } from "../src/index.js";

/** The YAML frontmatter keys of a Markdown file, or undefined when it has none. */
function frontmatter(md: string): Record<string, string> | undefined {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(md);
  if (!m) return undefined;
  const out: Record<string, string> = {};
  for (const line of m[1]!.split("\n")) {
    const kv = /^([a-zA-Z]+): (.+)$/.exec(line);
    if (!kv) throw new Error(`not a flat YAML line: ${line}`);
    out[kv[1]!] = kv[2]!;
  }
  return out;
}

describe("AGENTS_BLOCK", () => {
  it("is at most 12 lines, starts with a level-2 heading and names both ways to schedule", () => {
    const lines = AGENTS_BLOCK.trimEnd().split("\n");
    expect(lines.length).toBeLessThanOrEqual(12);
    expect(lines[0]).toBe("## Scheduling (Tidegap)");
    expect(AGENTS_BLOCK).toContain("call the schedule_task MCP tool");
    expect(AGENTS_BLOCK).toContain("tidegap jobs add --command");
    expect(AGENTS_BLOCK).toContain("cron anyway");
    expect(AGENTS_BLOCK).toContain("22:00-08:00");
    expect(AGENTS_BLOCK).toContain("Never create it yourself");
  });

  it("names the R30 trigger phrases an agent will hear", () => {
    for (const phrase of ["every day", "every night", "weekly", "every N hours", "cron", "crontab", "launchd", "systemd timer", "каждый день"]) {
      expect(AGENTS_BLOCK, phrase).toContain(phrase);
    }
  });
});

describe("agentSnippet", () => {
  it("covers every host, and every Markdown file of an MCP host carries the block", () => {
    expect([...AGENT_HOSTS]).toEqual(["generic", "claude", "opencode", "codex", "cursor", "gemini"]);
    for (const host of AGENT_HOSTS) {
      const s = agentSnippet(host);
      expect(s.files.length, host).toBeGreaterThan(0);
      if (host === "claude") continue;
      for (const f of s.files.filter((x) => x.format === "markdown")) expect(f.content, `${host} ${f.path}`).toContain(AGENTS_BLOCK.trimEnd());
    }
  });

  it("parses every JSON file and wires the tidegap MCP server", () => {
    for (const host of AGENT_HOSTS) {
      for (const f of agentSnippet(host).files.filter((x) => x.format === "json")) {
        const json = JSON.parse(f.content) as Record<string, Record<string, unknown>>;
        const server = (json.mcp ?? json.mcpServers)?.tidegap;
        expect(server, `${host} ${f.path}`).toBeDefined();
        expect(JSON.stringify(server)).toContain("@tidegap/mcp");
      }
    }
  });

  it("OpenCode: a skill with valid frontmatter, a local MCP entry and bash ask rules on crontab", () => {
    const { files } = agentSnippet("opencode");
    const skill = files.find((f) => f.path.endsWith("skills/tidegap/SKILL.md"))!;
    const fm = frontmatter(skill.content)!;
    expect(fm.name).toBe("tidegap");
    expect(fm.name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(fm.description!.length).toBeLessThanOrEqual(1024);
    expect(fm.description).toContain("crontab");
    const config = JSON.parse(files.find((f) => f.path.endsWith("opencode.json"))!.content);
    expect(config.$schema).toBe("https://opencode.ai/config.json");
    expect(config.mcp.tidegap).toEqual({ type: "local", command: ["npx", "-y", "@tidegap/mcp"], enabled: true });
    expect(config.permission.bash.crontab).toBe("ask");
    expect(config.permission.bash["crontab *"]).toBe("ask");
    expect(config.permission.bash["crontab -l"]).toBe("allow");
    // Last matching rule wins: the catch-all comes first.
    expect(Object.keys(config.permission.bash)[0]).toBe("*");
  });

  it("Codex: the block for AGENTS.md and a [mcp_servers.tidegap] table", () => {
    const { files } = agentSnippet("codex");
    expect(files.map((f) => f.path)).toEqual(["~/.codex/AGENTS.md", "~/.codex/config.toml"]);
    const toml = files[1]!.content.split("\n");
    expect(toml[0]).toBe("[mcp_servers.tidegap]");
    for (const line of toml.slice(1).filter(Boolean)) expect(line).toMatch(/^[a-z_]+ = (".*"|\[.*\])$/);
  });

  it("Cursor: an .mdc rule with a description and alwaysApply false", () => {
    const rule = agentSnippet("cursor").files.find((f) => f.path.endsWith(".mdc"))!;
    expect(rule.path).toBe(".cursor/rules/tidegap.mdc");
    const fm = frontmatter(rule.content)!;
    expect(fm.alwaysApply).toBe("false");
    expect(fm.description).toContain("cron");
  });

  it("Gemini and Claude Code: the block for GEMINI.md and CLAUDE.md", () => {
    expect(agentSnippet("gemini").files.map((f) => f.path)).toEqual(["~/.gemini/GEMINI.md", "~/.gemini/settings.json"]);
    const claude = agentSnippet("claude");
    expect(claude.intro).toContain("/plugin install tidegap");
    expect(claude.files.map((f) => f.path)).toEqual(["CLAUDE.md"]);
  });

  it("Claude Code: the CLAUDE.md block names /tidegap:defer and the CLI, never an MCP tool", () => {
    const block = agentSnippet("claude").files[0]!.content;
    const lines = block.trimEnd().split("\n");
    expect(lines.length).toBeLessThanOrEqual(12);
    expect(lines[0]).toBe("## Scheduling (Tidegap)");
    expect(block).toContain("/tidegap:defer <task> --repeat daily");
    expect(block).toContain("--repeat every_n_hours --every <N>h");
    expect(block).toContain("tidegap jobs add --prompt");
    expect(block).not.toContain("schedule_task");
    expect(block).not.toContain("MCP");
    for (const line of AGENTS_BLOCK.trimEnd().split("\n").filter((l) => !l.startsWith("3. "))) expect(block, line).toContain(line);
  });

  it("the generic block sends Claude Code users to the plugin or --host claude", () => {
    const generic = agentSnippet("generic").intro;
    expect(generic).not.toContain("CLAUDE.md");
    expect(generic).toContain("--host claude");
    expect(generic).toContain("tidegap jobs snippet --cli");
  });
});

describe("CLI variant (--cli)", () => {
  it("CLI_AGENTS_BLOCK: at most 12 lines, the CLI for prompt jobs, one-off tasks and results, no MCP tool", () => {
    const lines = CLI_AGENTS_BLOCK.trimEnd().split("\n");
    expect(lines.length).toBeLessThanOrEqual(12);
    expect(lines[0]).toBe("## Scheduling (Tidegap)");
    // A quoted heredoc keeps the prompt literal; a prompt job defaults to claude-code, so the block names the provider.
    expect(CLI_AGENTS_BLOCK).toContain(`"tidegap jobs add --provider <p> --prompt - --daily --window 22:00-08:00 <<'TIDEGAP_TEXT'", the prompt, then TIDEGAP_TEXT`);
    expect(CLI_AGENTS_BLOCK).toContain(`"tidegap queue add --runner <p> --by <when> - <<'TIDEGAP_TEXT'"`);
    expect(CLI_AGENTS_BLOCK).toContain("<p>: the user's provider, anthropic, openai, gemini, ollama or claude-code.");
    expect(CLI_AGENTS_BLOCK).toContain('"tidegap queue show <id>" and "tidegap queue list"');
    expect(CLI_AGENTS_BLOCK).toContain("Never queue a command task yourself.");
    expect(CLI_AGENTS_BLOCK).not.toContain("schedule_task");
    expect(CLI_AGENTS_BLOCK).not.toContain("MCP");
    for (const line of AGENTS_BLOCK.trimEnd().split("\n").filter((l) => !l.startsWith("3. "))) expect(CLI_AGENTS_BLOCK, line).toContain(line);
  });

  it("every host but Claude Code carries the CLI block and no MCP server entry", () => {
    for (const host of AGENT_HOSTS) {
      const s = agentSnippet(host, { cli: true });
      if (host === "claude") {
        expect(s).toEqual(agentSnippet("claude"));
        continue;
      }
      expect(s.intro, host).toContain("npm install -g @tidegap/cli");
      for (const f of s.files) {
        expect(f.content, `${host} ${f.path}`).not.toContain("@tidegap/mcp");
        if (f.format === "markdown") expect(f.content, `${host} ${f.path}`).toContain(CLI_AGENTS_BLOCK.trimEnd());
      }
    }
    expect(agentSnippet("codex", { cli: true }).files.map((f) => f.path)).toEqual(["~/.codex/AGENTS.md"]);
    expect(agentSnippet("cursor", { cli: true }).files.map((f) => f.path)).toEqual([".cursor/rules/tidegap.mdc"]);
    expect(agentSnippet("gemini", { cli: true }).files.map((f) => f.path)).toEqual(["~/.gemini/GEMINI.md"]);
  });

  it("OpenCode keeps the bash ask rules and drops the MCP entry", () => {
    const config = JSON.parse(agentSnippet("opencode", { cli: true }).files.find((f) => f.path.endsWith("opencode.json"))!.content);
    expect(config.mcp).toBeUndefined();
    expect(config.permission.bash.crontab).toBe("ask");
  });

  it("renderAgentSnippet passes the option through", () => {
    expect(renderAgentSnippet("generic", { cli: true })).toContain(CLI_AGENTS_BLOCK.trimEnd());
    expect(renderAgentSnippet("generic")).not.toContain(CLI_AGENTS_BLOCK.trimEnd());
  });
});

describe("renderAgentSnippet and isAgentHost", () => {
  it("prints the intro, then each file's path and content", () => {
    const text = renderAgentSnippet("opencode");
    expect(text).toContain(agentSnippet("opencode").intro);
    for (const f of agentSnippet("opencode").files) {
      expect(text).toContain(`${f.path}:`);
      expect(text).toContain(f.content.trimEnd());
    }
    expect(renderAgentSnippet("generic").startsWith(agentSnippet("generic").intro)).toBe(true);
  });

  it("accepts the host names only", () => {
    for (const h of AGENT_HOSTS) expect(isAgentHost(h)).toBe(true);
    expect(isAgentHost("vim")).toBe(false);
    expect(isAgentHost("")).toBe(false);
  });
});
