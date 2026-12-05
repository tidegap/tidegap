import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { InstallBox } from "@/components/install-box";
import { AGENTS_BLOCK } from "@/lib/agent-snippet";
import { HOSTS } from "@/lib/hosts";
import { INSTALL_PROMPT } from "@/lib/install-prompt";

// React escapes text in markup; compare against the decoded text.
function decode(html: string): string {
  return html
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

const html = renderToStaticMarkup(<InstallBox />);
const text = decode(html);
const panels = [...html.matchAll(/<section[^>]*role="tabpanel"[^>]*>/g)].map((m) => m[0]);

describe("InstallBox server markup", () => {
  it("has the install prompt as plain text", () => {
    expect(text).toContain(INSTALL_PROMPT);
    expect(html).toMatch(/<pre[^>]*id="install-prompt"/);
  });

  it("has every host command, so a host with a new installHeading needs a tab", () => {
    for (const host of HOSTS) expect(text, host.id).toContain(host.command);
  });

  it("installs the CLI with the Claude Code plugin, which starts no MCP server", () => {
    const host = HOSTS.find((h) => h.id === "claude-code");
    expect(host?.command).toContain("npm install -g @tidegap/cli");
    expect(host?.command).toContain("claude plugin install tidegap");
    expect(host?.desc).not.toContain("auto-wires");
  });

  it("recommends the CLI first for hosts whose agent runs shell commands, the MCP server second", () => {
    const codex = HOSTS.find((h) => h.id === "codex")!;
    expect(codex.command).toBe("npm install -g @tidegap/cli\ntidegap install\ntidegap jobs snippet --host codex --cli");
    expect(codex.followup).toContain("codex mcp add tidegap -- npx -y @tidegap/mcp");
    const cursor = HOSTS.find((h) => h.id === "cursor")!;
    expect(cursor.desc).toMatch(/^Recommended: the CLI\. Run npm install -g @tidegap\/cli, tidegap install, then tidegap jobs snippet --host cursor --cli/);
    expect(cursor.command).toContain("@tidegap/mcp");
    // The repo's docs do not say these hosts' agents run shell commands, so the MCP server stays first.
    for (const id of ["claude-desktop", "windsurf", "cline", "goose", "continue", "zed", "mcphost-cli"]) {
      expect(HOSTS.find((h) => h.id === id)!.desc, id).not.toContain("Recommended: the CLI");
    }
  });

  it("keeps a data-host id for every non-library host", () => {
    for (const host of HOSTS.filter((h) => h.group !== "lib")) {
      expect(html, host.id).toContain(`data-host="${host.id}"`);
    }
  });

  it("renders seven tab panels with only the prompt panel visible", () => {
    expect(panels).toHaveLength(7);
    const visible = panels.filter((p) => !/\shidden=""/.test(p));
    expect(visible).toHaveLength(1);
    expect(visible[0]).toContain('id="panel-prompt"');
  });

  it("points every tab at a panel that exists", () => {
    const panelIds = new Set(panels.map((p) => p.match(/id="([^"]+)"/)?.[1]));
    const controls = [...html.matchAll(/role="tab"[^>]*aria-controls="([^"]+)"|aria-controls="([^"]+)"[^>]*role="tab"/g)].map(
      (m) => m[1] ?? m[2],
    );
    expect(controls).toHaveLength(7);
    for (const id of controls) expect(panelIds).toContain(id);
  });

  it("renders the agent rules tab server-side and hidden, with the full block and the snippet command (R35)", () => {
    const panel = panels.find((p) => p.includes('id="panel-agents"'));
    expect(panel).toBeDefined();
    expect(panel).toMatch(/\shidden=""/);
    expect(text).toContain(AGENTS_BLOCK);
    expect(text).toContain("tidegap jobs snippet --host <name>");
    expect(text).toContain("Make your agent prefer Tidegap over cron");
    expect(text).toContain("In Claude Code the Tidegap plugin already does this");
    expect(text).toContain("For an agent that runs shell commands, add");
    expect(text).toContain("--cli</code>: the block then uses the tidegap CLI");
    expect(text).not.toContain("AGENTS.md, CLAUDE.md or GEMINI.md");
  });
});
