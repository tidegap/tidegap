// Tests for scripts/qa/docs-drift-plugin.mjs (node --test): the pass and failure paths of the
// S7.3, S7.4, K22, K24, K25 and K28 plugin drift rules, with each exemption, on small fixture texts
// and a fake core.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cliCalls, commandCliProblems, examplePathProblems, mcpFreeProblems, WRAPPER, listProblems, sentences, SKILL_MAX_LINES, skillFactProblems, skillLengthProblems, skillNameProblems } from "./docs-drift-plugin.mjs";

// TOOL_SURFACE cut down to what K22 reads (the repeat values of schedule_task).
const CORE = {
  TOOL_SURFACE: [
    { name: "schedule_task", params: [{ name: "prompt" }, { name: "deadline" }, { name: "retry_delay" }, { name: "repeat", values: ["none", "daily", "weekly", "quota_reset"] }] },
    { name: "check_queue_status", params: [{ name: "task_id" }] },
  ],
};
const COMMANDS = new Map([
  ["queue add", ["--by", "--runner"]],
  ["queue wait", ["--timeout"]],
  ["status", []],
]);
const SLASH = ["defer", "check"];
const skill = (text, slashCommands = SLASH) => skillNameProblems({ text, commands: COMMANDS, slashCommands });
const GOOD_SKILL = 'Use `/tidegap:defer` or `/tidegap:check`.\n\n```bash\nsh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap" queue add --by 4h -  # /tidegap:defer\n```\n\n`tidegap status` says more.';

test("S7.4 passes a skill that names real commands, flags and every slash command, with no tool name", () => {
  assert.deepEqual(skill(GOOD_SKILL), []);
});

test("S7.4 fails an unknown tidegap command and a flag the CLI lacks, with the line", () => {
  assert.deepEqual(skill(`${GOOD_SKILL}\nRun \`tidegap frobnicate\` or \`tidegap queue add --nope\`.`), ["line 8 unknown command tidegap frobnicate", "line 8 tidegap queue add --nope"]);
});

test("S7.4 fails an unknown slash command", () => {
  assert.deepEqual(skill(`${GOOD_SKILL} Or \`/tidegap:teleport\`.`), ["unknown slash command /tidegap:teleport"]);
});

test("S7.4 fails a skill that leaves out a slash command of the plugin", () => {
  assert.deepEqual(skill(GOOD_SKILL, [...SLASH, "reply"]), ["the skill does not name /tidegap:reply"]);
});

test("S7.4 fails a skill that names no tidegap command or no slash command", () => {
  assert.deepEqual(skill("Run `/tidegap:defer` or `/tidegap:check`; `tidegap` alone is no command."), ["the skill names no tidegap command"]);
  assert.deepEqual(skill("Run `tidegap status`."), ["the skill names no /tidegap: slash command"]);
});

// K28: a plugin with no MCP server; each test adds one way back.
const TOOLS = ["schedule_task", "check_queue_status"];
const README = "# Plugin\n\nRun `/tidegap:defer`.\n\n## MCP server (opt-in)\n\n```bash\nnpm install -g @tidegap/mcp\nclaude mcp add --scope user tidegap -- \"$(command -v node)\" \"$(npm root -g)/@tidegap/mcp/dist/server.js\"\n```\n\nIt adds `schedule_task` and `check_queue_status`.\n\n## Files\n\n- `scripts/tidegap`\n";
const PLUGIN_FILES = [
  { name: ".claude-plugin/plugin.json", text: '{ "name": "tidegap" }' },
  { name: "commands/check.md", text: "Run the wrapper." },
  { name: "README.md", text: README },
];
const mcp = (files, toolNames = TOOLS) => mcpFreeProblems({ files, toolNames });

test("K28 passes a plugin whose README names the tools only under the opt-in heading", () => {
  assert.deepEqual(mcp(PLUGIN_FILES), []);
});

test("K28 fails a .mcp.json and an mcpServers entry", () => {
  assert.deepEqual(mcp([...PLUGIN_FILES, { name: ".mcp.json", text: "{}" }]), [".mcp.json: the plugin ships an MCP server config"]);
  assert.deepEqual(mcp([{ name: ".claude-plugin/plugin.json", text: '{ "mcpServers": {} }' }, ...PLUGIN_FILES.slice(1)]), [".claude-plugin/plugin.json: has mcpServers"]);
});

test("K28 fails a command or a README line outside the opt-in section that names a tool or a tool id", () => {
  assert.deepEqual(mcp([...PLUGIN_FILES, { name: "commands/x.md", text: "ok\nCall `check_queue_status`." }]), ["commands/x.md:2 names the MCP tool check_queue_status"]);
  const readme = README.replace("- `scripts/tidegap`", "- `scripts/tidegap`, or mcp__plugin_tidegap_tidegap__schedule_task");
  assert.deepEqual(mcp([...PLUGIN_FILES.slice(0, 2), { name: "README.md", text: readme }]), ["README.md:16 names the MCP tool mcp__plugin_tidegap_tidegap__schedule_task"]);
});

test("K28 fails an opt-in section that starts the server with npx, or a README without the section", () => {
  const npx = README.replace("npm install -g @tidegap/mcp", "claude mcp add tidegap npx -- -y @tidegap/mcp");
  assert.deepEqual(mcp([...PLUGIN_FILES.slice(0, 2), { name: "README.md", text: npx }]), ['README.md "## MCP server (opt-in)" starts the server with npx']);
  const none = README.replace("## MCP server (opt-in)", "## MCP server");
  assert.deepEqual(mcp([...PLUGIN_FILES.slice(0, 2), { name: "README.md", text: none }]), ['README.md has no "## MCP server (opt-in)" section', "README.md:12 names the MCP tool schedule_task"]);
});

test("K28 fails on no file or no tool name, so it never passes on nothing", () => {
  assert.deepEqual(mcp([]), ["no plugin file found"]);
  assert.deepEqual(mcp(PLUGIN_FILES, []), ["no MCP tool name found in the code"]);
});

const WRAP = WRAPPER;
const commandFile = (text) => commandCliProblems({ files: [{ name: "commands/x.md", text }], commands: COMMANDS });

test("S7.3 passes a command that runs real commands and flags through the wrapper", () => {
  const text = `Run:\n\n\`\`\`bash\n${WRAP} queue add --by <when> [--runner <name>] - <<'TIDEGAP_TEXT'\n<prompt>\nTIDEGAP_TEXT\n\`\`\`\n\nThen \`tidegap queue wait <id> --timeout 1m\` or \`tidegap status\`.`;
  assert.deepEqual(commandFile(text), []);
});

test("S7.3 fails a flag the command lacks, with its line and the flag named", () => {
  assert.deepEqual(commandFile(`ok\n\`${WRAP} queue add --budget 1 --by 2h -\``), ["commands/x.md:2 tidegap queue add --budget"]);
  assert.deepEqual(commandFile(`\`${WRAP} queue add --by 2h [--nope <x>] -\``), ["commands/x.md:1 tidegap queue add --nope"]);
});

test("S7.3 fails an unknown command", () => {
  assert.deepEqual(commandFile(`\`${WRAP} queue add --by 2h -\` and \`tidegap queu list\``), ["commands/x.md:1 unknown command tidegap queu list"]);
});

test("S7.3 fails a command that never calls the wrapper (no vacuous pass), and no file at all", () => {
  assert.deepEqual(commandFile("Run `tidegap queue add --by 2h -`."), [`commands/x.md: no call of the wrapper ${WRAP}`]);
  assert.deepEqual(commandCliProblems({ files: [], commands: COMMANDS }), ["no plugin command file found"]);
});

test("CLI calls end at a pipe, a redirect, a heredoc or an em dash; a group alone and other words named tidegap are no call", () => {
  const calls = (t) => cliCalls(t).map((c) => [c.words.join(" "), c.flags.join(" ")]);
  assert.deepEqual(calls("`tidegap queue add --by 2h - <<'X' --nope`"), [["queue add --by 2h -", "--by"]]);
  assert.deepEqual(calls("`tidegap status --json | grep --nope`"), [["status --json", "--json"]]);
  assert.deepEqual(calls("```\ntidegap queue wait t-1 — prose --nope\n```"), [["queue wait t-1", ""]]);
  assert.deepEqual(calls("`/tidegap:defer x --by 2h`, `npm install -g @tidegap/cli`, `/tmp/tidegap-x.json`, `TIDEGAP_TEXT`, `the /tidegap commands need`"), []);
  assert.deepEqual(commandFile(`\`${WRAP} status\`, \`tidegap queue\`, \`tidegap queue --help\`, \`tidegap --version\``), []);
  assert.deepEqual(calls("```python\nfrom tidegap import recommend_window\nimport tidegap\n```"), []);
  assert.deepEqual(calls("```\nrun tidegap queue list` on (tidegap status)\n```"), [["queue list", ""], ["status", ""]]);
});

// K22: a skill with the four facts in their sections; each test breaks one.
const NOTICE = "Tidegap: 1 task queued from this session finished:";
const renderNoticeBlock = (items) => ({ text: items.length ? `${NOTICE}\n- t-1 completed stub` : "" });
const RUNNERS = ["anthropic", "command"];
const FACTS = `# Skill

## What Tidegap is

A queue. One task is one run of one runner: \`anthropic\` or \`command\`, e.g. a shell
command; never more.

## Recurring work: use Tidegap, not cron

Pass \`--repeat\` with \`daily\` or \`weekly\`.

## How the result comes back

### Claude Code with the Tidegap plugin

The notice starts \`${NOTICE}\`. Use \`--wake\`, \`tidegap queue wait <id>\` or
\`tidegap queue events <id>\`.

### OpenClaw

The gateway sends it.

## When a task runs

\`--not-before\` is the earliest start, not a run time.
`;
const facts = (text) => skillFactProblems({ text, file: "SKILL.md", runners: RUNNERS, renderNoticeBlock, core: CORE });

test("K22 passes a skill with the four facts in their sections", () => {
  assert.deepEqual(facts(FACTS), []);
});

test("K22 sentences: e.g., i.e. and a semicolon do not end a sentence; a capital or a backtick after a stop does", () => {
  assert.deepEqual(sentences("Use e.g. `x`; then go. Next, i.e. `y` vs. z. `tidegap` runs"), ["Use e.g. `x`; then go.", "Next, i.e. `y` vs. z.", "`tidegap` runs"]);
});

test("K22 keeps the runner sentence whole across e.g. and a semicolon", () => {
  const text = FACTS.replace("e.g. a shell\ncommand; never more.", "e.g. a shell; or `ollama`.");
  assert.deepEqual(facts(text), ['"## What Tidegap is" runner sentence: on the page but not in QUEUE_ADD_RUNNERS: ollama']);
});

test("K22 fails a notice line and commands outside the Claude Code sub-section and names it", () => {
  const moved = FACTS.replace(/(### Claude Code with the Tidegap plugin\n\n)[\s\S]*?(### OpenClaw\n\n)/, "$1Automatic.\n\n$2").replace("The gateway sends it.", `The notice starts \`${NOTICE}\`. Use \`--wake\`, \`tidegap queue wait <id>\` or \`tidegap queue events <id>\`.`);
  assert.deepEqual(facts(moved), [
    `"### Claude Code with the Tidegap plugin" does not quote the notice line \`${NOTICE}\``,
    '"### Claude Code with the Tidegap plugin" has no `--wake…` span',
    '"### Claude Code with the Tidegap plugin" has no `tidegap queue wait…` span',
    '"### Claude Code with the Tidegap plugin" has no `tidegap queue events…` span',
  ]);
});

test("K22 fails a missing sub-section, a missing earliest-start fact and a missing repeat value", () => {
  const text = FACTS.replace("### Claude Code with the Tidegap plugin", "### Claude Code").replace("not a run time", "a run time").replace(" or `weekly`", "");
  assert.deepEqual(facts(text), [
    '"## When a task runs" has no sentence that says `--not-before` is "not a run time"',
    '"## How the result comes back" has no "### Claude Code with the Tidegap plugin" section',
    '"## Recurring work: use Tidegap, not cron" has no `weekly` span',
  ]);
});

const paths = (text) => examplePathProblems({ files: [{ name: "commands/x.md", text }], protectedDirs: [".tidegap", "Library"] });

test("K24 fails an example output path under a protected home folder", () => {
  assert.deepEqual(paths("/tidegap:defer x --output ~/.tidegap/inbox/x.json"), ["commands/x.md:1 example path ~/.tidegap/inbox/x.json is under a protected folder"]);
  assert.deepEqual(paths('result_path: "/Users/someone/library/out.md"'), ["commands/x.md:1 example path /Users/someone/library/out.md is under a protected folder"]);
  assert.deepEqual(paths('--output "$HOME/.tidegap/a.json"\noutput_path=${HOME}/Library/b.json'), [
    "commands/x.md:1 example path $HOME/.tidegap/a.json is under a protected folder",
    "commands/x.md:2 example path ${HOME}/Library/b.json is under a protected folder",
  ]);
});

test("K24 passes a temp path and skips placeholders and prose", () => {
  assert.deepEqual(paths("--output /tmp/tidegap-x.json, --result-path <abs-path>, `output_path` names a JSON file, --output ~/.tidegapx/a.json"), []);
});

test("K24 fails when it reads no concrete example path", () => {
  assert.deepEqual(paths("--output <path>"), ["no concrete example output path found in the plugin files and READMEs"]);
});

test("K25 passes the cap and fails one line over it", () => {
  const lines = (n) => `${Array.from({ length: n }, (_, i) => `line ${i}`).join("\n")}\n`;
  assert.deepEqual(skillLengthProblems({ text: lines(SKILL_MAX_LINES), file: "SKILL.md" }), []);
  assert.deepEqual(skillLengthProblems({ text: lines(261), file: "SKILL.md" }), ["SKILL.md has 261 lines, the cap is 260"]);
});

test("K20 and K21 lists: the same items in another order fail only when the order counts", () => {
  assert.deepEqual(listProblems("page", ["b", "a"], ["a", "b"], "CODE"), []);
  assert.deepEqual(listProblems("page", ["b", "a"], ["a", "b"], "CODE", { ordered: true }), ["page: not in the order of CODE: a b"]);
  assert.deepEqual(listProblems("page", ["a", "b"], ["a", "b"], "CODE", { ordered: true }), []);
  assert.deepEqual(listProblems("page", ["a"], ["a", "b"], "CODE", { ordered: true }), ["page: in CODE but not on the page: b"]);
});
